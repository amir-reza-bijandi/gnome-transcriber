mod audio;
mod engine;
mod meter;
mod protocol;

use std::collections::VecDeque;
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

fn drain_remaining_audio(
    rx: &Receiver<LoopMessage>,
    recorder: &mut RecorderState<'_>,
    pending: &mut VecDeque<LoopMessage>,
) {
    while let Ok(msg) = rx.try_recv() {
        match msg {
            LoopMessage::Audio(AudioEvent::Samples(samples)) => {
                let _ = recorder.push_audio(&samples);
            }
            LoopMessage::Audio(AudioEvent::Error(_)) => {}
            other => pending.push_back(other),
        }
    }
}

fn run_recording(
    engine: &mut Engine,
    params: RecordingParams,
    tx: &Sender<LoopMessage>,
    rx: &Receiver<LoopMessage>,
    pending: &mut VecDeque<LoopMessage>,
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
        let next_msg = pending.pop_front().or_else(|| rx.recv().ok());
        match next_msg {
            Some(LoopMessage::Audio(AudioEvent::Samples(samples))) => {
                let bars = bar_meter.push(&samples);
                emit(out, &Event::Levels { bars });

                if let Some((committed, draft)) = recorder.push_audio(&samples) {
                    emit(out, &Event::PartialText { committed, draft });
                }
            }
            Some(LoopMessage::Audio(AudioEvent::Error(err))) => {
                emit_error(out, "audio_capture_error", err);
            }
            Some(LoopMessage::Command(Command::StopRecording)) => {
                capture.stop();
                // Drain remaining audio into PCM only while preserving pipelined non-audio messages.
                drain_remaining_audio(rx, &mut recorder, pending);
                return RecordingOutcome::Stopped(recorder.into_recording());
            }
            Some(LoopMessage::Command(Command::CancelRecording)) => {
                capture.stop();
                return RecordingOutcome::Cancelled;
            }
            Some(LoopMessage::Command(Command::ListDevices)) => match list_devices() {
                Ok(devices) => emit(out, &Event::Devices { devices }),
                Err(err) => emit_error(out, "list_devices_failed", err),
            },
            Some(LoopMessage::Command(Command::Shutdown))
            | Some(LoopMessage::StdinClosed)
            | None => {
                capture.stop();
                return RecordingOutcome::Shutdown;
            }
            Some(LoopMessage::Command(Command::StartRecording { .. })) => {
                emit_error(out, "already_recording", "recording is already in progress");
            }
            Some(LoopMessage::Command(Command::LoadModels { .. })) => {
                emit_error(
                    out,
                    "busy_recording",
                    "cannot reload models while recording is in progress",
                );
            }
            Some(LoopMessage::CommandParseError(err)) => {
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
    let mut pending: VecDeque<LoopMessage> = VecDeque::new();

    while let Some(msg) = pending.pop_front().or_else(|| rx.recv().ok()) {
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
                    &mut pending,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drain_remaining_audio_preserves_pipelined_messages_and_appends_pcm() {
        let (tx, rx) = mpsc::channel::<LoopMessage>();
        let mut pending = VecDeque::new();
        let mut recorder = RecorderState::new(
            true,
            LanguageMode::Pinned,
            "en-fa".to_string(),
            vec!["en-fa".to_string()],
            None,
        );

        tx.send(LoopMessage::Audio(AudioEvent::Samples(vec![0.1, 0.2])))
            .unwrap();
        tx.send(LoopMessage::Command(Command::ListDevices)).unwrap();
        tx.send(LoopMessage::Audio(AudioEvent::Samples(vec![0.3, 0.4])))
            .unwrap();
        tx.send(LoopMessage::Audio(AudioEvent::Error(
            "late error".to_string(),
        )))
        .unwrap();
        tx.send(LoopMessage::Command(Command::Shutdown)).unwrap();
        tx.send(LoopMessage::StdinClosed).unwrap();

        drain_remaining_audio(&rx, &mut recorder, &mut pending);

        let finished = recorder.into_recording();
        assert_eq!(finished.pcm, vec![0.1, 0.2, 0.3, 0.4]);

        assert_eq!(pending.len(), 3);
        assert!(matches!(
            pending.pop_front(),
            Some(LoopMessage::Command(Command::ListDevices))
        ));
        assert!(matches!(
            pending.pop_front(),
            Some(LoopMessage::Command(Command::Shutdown))
        ));
        assert!(matches!(
            pending.pop_front(),
            Some(LoopMessage::StdinClosed)
        ));
    }
}
