use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};

use crate::protocol::AudioDevice;

/// 512 samples at 16 kHz = 32 ms (~31.25 Hz metering rate).
const CHUNK_SAMPLES: usize = 512;
const CHUNK_BYTES: usize = CHUNK_SAMPLES * 2;

pub enum AudioEvent {
    Samples(Vec<f32>),
    Error(String),
}

pub struct AudioCapture {
    child: Child,
    stop_flag: Arc<AtomicBool>,
    reader_thread: Option<JoinHandle<()>>,
}

impl AudioCapture {
    pub fn start<F>(device: Option<&str>, mut on_event: F) -> Result<Self, String>
    where
        F: FnMut(AudioEvent) + Send + 'static,
    {
        let mut child = spawn_capture_process(device)?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| "audio capture process stdout unavailable".to_string())?;

        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_flag);

        let reader_thread = thread::spawn(move || {
            let mut read_buf = [0u8; CHUNK_BYTES];
            let mut leftover: Option<u8> = None;
            let mut sample_buf = Vec::with_capacity(CHUNK_SAMPLES);

            loop {
                match stdout.read(&mut read_buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let mut slice = &read_buf[..n];
                        if let Some(prev) = leftover.take() {
                            let sample = i16::from_le_bytes([prev, slice[0]]) as f32 / 32768.0;
                            sample_buf.push(sample);
                            slice = &slice[1..];
                        }

                        let mut chunks = slice.chunks_exact(2);
                        for pair in &mut chunks {
                            let sample = i16::from_le_bytes([pair[0], pair[1]]) as f32 / 32768.0;
                            sample_buf.push(sample);
                        }
                        if let Some(&rem) = chunks.remainder().first() {
                            leftover = Some(rem);
                        }

                        while sample_buf.len() >= CHUNK_SAMPLES {
                            let chunk: Vec<f32> = sample_buf.drain(..CHUNK_SAMPLES).collect();
                            on_event(AudioEvent::Samples(chunk));
                        }
                    }
                    Err(err) => {
                        if !stop_clone.load(Ordering::Relaxed) {
                            on_event(AudioEvent::Error(format!("audio read error: {err}")));
                        }
                        break;
                    }
                }
            }

            if !sample_buf.is_empty() {
                on_event(AudioEvent::Samples(sample_buf));
            }
        });

        Ok(Self {
            child,
            stop_flag,
            reader_thread: Some(reader_thread),
        })
    }

    pub fn stop(mut self) {
        self.stop_inner();
    }

    fn stop_inner(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(handle) = self.reader_thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for AudioCapture {
    fn drop(&mut self) {
        self.stop_inner();
    }
}

fn spawn_capture_process(device: Option<&str>) -> Result<Child, String> {
    let target = device.filter(|d| !d.trim().is_empty());

    let mut pw = Command::new("pw-record");
    pw.args(["--raw", "--format=s16", "--rate=16000", "--channels=1"]);
    if let Some(dev) = target {
        pw.arg(format!("--target={dev}"));
    }
    pw.arg("-")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    match pw.spawn() {
        Ok(child) => Ok(child),
        Err(pw_err) => {
            let mut pa = Command::new("parec");
            pa.args(["--format=s16le", "--rate=16000", "--channels=1"]);
            if let Some(dev) = target {
                pa.arg(format!("--device={dev}"));
            }
            pa.stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());

            pa.spawn().map_err(|pa_err| {
                format!("failed to start pw-record ({pw_err}) or parec ({pa_err})")
            })
        }
    }
}

pub fn list_devices() -> Result<Vec<AudioDevice>, String> {
    let output = Command::new("pactl")
        .args(["list", "short", "sources"])
        .output()
        .map_err(|err| format!("failed to run pactl: {err}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("pactl exited with error: {}", stderr.trim()));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_pactl_short_sources(&stdout))
}

pub fn parse_pactl_short_sources(output: &str) -> Vec<AudioDevice> {
    output
        .lines()
        .filter_map(|line| {
            let mut cols = line.split('\t');
            let _index = cols.next()?;
            let id = cols.next()?.trim();
            if id.is_empty() || id.ends_with(".monitor") {
                return None;
            }
            Some(AudioDevice {
                id: id.to_string(),
                name: id.to_string(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_pactl_short_sources_excludes_monitors() {
        let sample = "\
42\talsa_output.pci-0000_00_1f.3.analog-stereo.monitor\tPipeWire\ts32le 2ch 48000Hz\tSUSPENDED
43\talsa_input.pci-0000_00_1f.3.analog-stereo\tPipeWire\ts32le 2ch 48000Hz\tRUNNING
44\tbluez_input.11_22_33_44_55_66.0\tPipeWire\ts16le 1ch 16000Hz\tIDLE
";
        let devices = parse_pactl_short_sources(sample);
        assert_eq!(
            devices,
            vec![
                AudioDevice {
                    id: "alsa_input.pci-0000_00_1f.3.analog-stereo".to_string(),
                    name: "alsa_input.pci-0000_00_1f.3.analog-stereo".to_string(),
                },
                AudioDevice {
                    id: "bluez_input.11_22_33_44_55_66.0".to_string(),
                    name: "bluez_input.11_22_33_44_55_66.0".to_string(),
                },
            ]
        );
    }
}
