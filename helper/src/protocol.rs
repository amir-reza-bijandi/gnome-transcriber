use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LanguageMode {
    Auto,
    Pinned,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Command {
    LoadModels {
        models_dir: String,
        active_pack: String,
        enable_lid: bool,
        threads: usize,
    },
    StartRecording {
        #[serde(default)]
        device: Option<String>,
        live_preview: bool,
        language_mode: LanguageMode,
        active_pack: String,
        installed_packs: Vec<String>,
    },
    StopRecording,
    CancelRecording,
    ListDevices,
    Shutdown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioDevice {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    Ready {
        loaded_pack: Option<String>,
        lid_loaded: bool,
    },
    Levels {
        bars: Vec<f32>,
    },
    PartialText {
        committed: String,
        draft: String,
    },
    Transcription {
        text: String,
        pack: String,
        detected_language: Option<String>,
        duration_ms: u64,
    },
    Devices {
        devices: Vec<AudioDevice>,
    },
    Error {
        code: String,
        message: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_commands_and_events() {
        let commands = vec![
            (
                Command::LoadModels {
                    models_dir: "/tmp/models".to_string(),
                    active_pack: "en-fa".to_string(),
                    enable_lid: true,
                    threads: 4,
                },
                "load_models",
            ),
            (
                Command::StartRecording {
                    device: Some("alsa_input.mic".to_string()),
                    live_preview: true,
                    language_mode: LanguageMode::Auto,
                    active_pack: "en-fa".to_string(),
                    installed_packs: vec!["en-fa".to_string(), "en-ru-uk".to_string()],
                },
                "start_recording",
            ),
            (
                Command::StartRecording {
                    device: None,
                    live_preview: false,
                    language_mode: LanguageMode::Pinned,
                    active_pack: "en-fa".to_string(),
                    installed_packs: vec!["en-fa".to_string()],
                },
                "start_recording",
            ),
            (Command::StopRecording, "stop_recording"),
            (Command::CancelRecording, "cancel_recording"),
            (Command::ListDevices, "list_devices"),
            (Command::Shutdown, "shutdown"),
        ];

        for (cmd, expected_type) in commands {
            let json = serde_json::to_string(&cmd).expect("serialize command");
            let val: serde_json::Value = serde_json::from_str(&json).expect("parse command json");
            assert_eq!(val["type"], expected_type);
            let decoded: Command = serde_json::from_str(&json).expect("deserialize command");
            assert_eq!(decoded, cmd);
        }

        let events = vec![
            (
                Event::Ready {
                    loaded_pack: Some("en-fa".to_string()),
                    lid_loaded: true,
                },
                "ready",
            ),
            (
                Event::Levels {
                    bars: vec![0.1, 0.5, 1.0],
                },
                "levels",
            ),
            (
                Event::PartialText {
                    committed: "Hello".to_string(),
                    draft: "world".to_string(),
                },
                "partial_text",
            ),
            (
                Event::Transcription {
                    text: "Hello world!".to_string(),
                    pack: "en-fa".to_string(),
                    detected_language: Some("en".to_string()),
                    duration_ms: 1234,
                },
                "transcription",
            ),
            (
                Event::Devices {
                    devices: vec![AudioDevice {
                        id: "alsa_input.mic".to_string(),
                        name: "Built-in Mic".to_string(),
                    }],
                },
                "devices",
            ),
            (
                Event::Error {
                    code: "model_missing".to_string(),
                    message: "Pack not found".to_string(),
                },
                "error",
            ),
        ];

        for (ev, expected_type) in events {
            let json = serde_json::to_string(&ev).expect("serialize event");
            let val: serde_json::Value = serde_json::from_str(&json).expect("parse event json");
            assert_eq!(val["type"], expected_type);
            let decoded: Event = serde_json::from_str(&json).expect("deserialize event");
            assert_eq!(decoded, ev);
        }
    }
}
