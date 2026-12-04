mod audio;
mod engine;
mod meter;
mod protocol;

use std::io::{self, BufRead, Write};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;

use crate::audio::{AudioCapture, AudioEvent, list_devices};
use crate::engine::{Engine, RecorderState};
use crate::meter::BarMeter;
use crate::protocol::{Command, Event, LanguageMode};

enum LoopMessage {
    Command(Command),
    CommandParseError(String),
    StdinClosed,
    Audio(AudioEvent),
}

fn emit(out: &mut impl Write, event: &Event) {
    if let Ok(line) = serde_json::to_string(event) {
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    }
}

fn emit_error(out: &mut impl Write, code: &str, message: impl Into<String>) {
    emit(
        out,
        &Event::Error {
            code: code.to_string(),
            message: message.into(),
        },
    );
}

struct RecordingParams {
    device: Option<String>,
    live_preview: bool,
    language_mode: LanguageMode,
    active_pack: String,
    installed_packs: Vec<String>,
}

enum RecordingOutcome {
    Stopped(engine::FinishedRecording),
    Cancelled,
    Shutdown,
}

fn run_recording(
    engine: &mut Engine,
    params: RecordingParams,
    tx: &Sender<LoopMessage>,
    rx: &Receiver<LoopMessage>,
    out: &mut impl Write,
) -> RecordingOutcome {
    if params.live_preview
        && let Err(err) = engine.ensure_pack_loaded(&params.active_pack)
    {
        emit_error(out, "model_load_failed", err);
        return RecordingOutcome::Cancelled;
    }

    let models = if params.live_preview {
        engine.get_model(&params.active_pack)
    } else {
        None
    };

    let audio_tx = tx.clone();
    let capture = match AudioCapture::start(params.device.as_deref(), move |ev| {
        let _ = audio_tx.send(LoopMessage::Audio(ev));
    }) {
        Ok(cap) => cap,
        Err(err) => {
            emit_error(out, "audio_capture_failed", err);
            return RecordingOutcome::Cancelled;
        }
    };

    let mut recorder = RecorderState::new(
        params.live_preview,
        params.language_mode,
        params.active_pack,
        params.installed_packs,
        models,
    );
    let mut bar_meter = BarMeter::new();

    loop {
        match rx.recv() {
            Ok(LoopMessage::Audio(AudioEvent::Samples(samples))) => {
                let bars = bar_meter.push(&samples);
                emit(out, &Event::Levels { bars });

                if let Some((committed, draft)) = recorder.push_audio(&samples) {
                    emit(out, &Event::PartialText { committed, draft });
                }
            }
            Ok(LoopMessage::Audio(AudioEvent::Error(err))) => {
                emit_error(out, "audio_capture_error", err);
            }
            Ok(LoopMessage::Command(Command::StopRecording)) => {
                capture.stop();
                // Drain any remaining audio samples queued before capture stopped.
                while let Ok(LoopMessage::Audio(AudioEvent::Samples(samples))) = rx.try_recv() {
                    let _ = recorder.push_audio(&samples);
                }
                return RecordingOutcome::Stopped(recorder.into_recording());
            }
            Ok(LoopMessage::Command(Command::CancelRecording)) => {
                capture.stop();
                return RecordingOutcome::Cancelled;
            }
            Ok(LoopMessage::Command(Command::ListDevices)) => match list_devices() {
                Ok(devices) => emit(out, &Event::Devices { devices }),
                Err(err) => emit_error(out, "list_devices_failed", err),
            },
            Ok(LoopMessage::Command(Command::Shutdown)) | Ok(LoopMessage::StdinClosed) | Err(_) => {
                capture.stop();
                return RecordingOutcome::Shutdown;
            }
            Ok(LoopMessage::Command(Command::StartRecording { .. })) => {
                emit_error(out, "already_recording", "recording is already in progress");
            }
            Ok(LoopMessage::Command(Command::LoadModels { .. })) => {
                emit_error(
                    out,
                    "busy_recording",
                    "cannot reload models while recording is in progress",
                );
            }
            Ok(LoopMessage::CommandParseError(err)) => {
                emit_error(out, "invalid_command", err);
            }
        }
    }
}

fn main() {
    let (tx, rx) = mpsc::channel::<LoopMessage>();
    let stdin_tx = tx.clone();

    thread::spawn(move || {
        let stdin = io::stdin();
        for line_result in stdin.lock().lines() {
            match line_result {
                Ok(line) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let msg = match serde_json::from_str::<Command>(trimmed) {
                        Ok(cmd) => LoopMessage::Command(cmd),
                        Err(err) => {
                            LoopMessage::CommandParseError(format!("invalid JSON command: {err}"))
                        }
                    };
                    if stdin_tx.send(msg).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = stdin_tx.send(LoopMessage::StdinClosed);
    });

    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut engine = Engine::new();

    while let Ok(msg) = rx.recv() {
        match msg {
            LoopMessage::Command(Command::LoadModels {
                models_dir,
                active_pack,
                enable_lid,
                threads,
            }) => match engine.load_models(&models_dir, &active_pack, enable_lid, threads) {
                Ok((loaded_pack, lid_loaded)) => {
                    emit(
                        &mut out,
                        &Event::Ready {
                            loaded_pack,
                            lid_loaded,
                        },
                    );
                }
                Err(err) => emit_error(&mut out, "model_load_failed", err),
            },
            LoopMessage::Command(Command::StartRecording {
                device,
                live_preview,
                language_mode,
                active_pack,
                installed_packs,
            }) => {
                let outcome = run_recording(
                    &mut engine,
                    RecordingParams {
                        device,
                        live_preview,
                        language_mode,
                        active_pack,
                        installed_packs,
                    },
                    &tx,
                    &rx,
                    &mut out,
                );

                match outcome {
                    RecordingOutcome::Stopped(recording) => match engine.transcribe(recording) {
                        Ok(res) => emit(
                            &mut out,
                            &Event::Transcription {
                                text: res.text,
                                pack: res.pack,
                                detected_language: res.detected_language,
                                duration_ms: res.duration_ms,
                            },
                        ),
                        Err(err) => emit_error(&mut out, "transcription_failed", err),
                    },
                    RecordingOutcome::Cancelled => {}
                    RecordingOutcome::Shutdown => break,
                }
            }
            LoopMessage::Command(Command::StopRecording | Command::CancelRecording) => {
                // Idempotent no-op when idle.
            }
            LoopMessage::Command(Command::ListDevices) => match list_devices() {
                Ok(devices) => emit(&mut out, &Event::Devices { devices }),
                Err(err) => emit_error(&mut out, "list_devices_failed", err),
            },
            LoopMessage::Command(Command::Shutdown) | LoopMessage::StdinClosed => break,
            LoopMessage::CommandParseError(err) => emit_error(&mut out, "invalid_command", err),
            LoopMessage::Audio(_) => {
                // Ignore late audio chunks drained after capture stopped.
            }
        }
    }
}
