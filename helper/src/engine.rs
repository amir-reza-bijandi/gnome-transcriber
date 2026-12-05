use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use flate2::read::GzDecoder;

use crate::protocol::LanguageMode;

/// Official tinyasr language packs ordered by preference (e.g. `en-ru-uk` has lower English WER
/// than `en-fa`, so when both are installed and `"en"` is detected, `en-ru-uk` is preferred).
const PACK_CATALOG: &[(&str, &[&str])] = &[
    ("en-ru-uk", &["en", "ru", "uk"]),
    ("en-es-it-pt", &["en", "es", "it", "pt"]),
    ("en-fa", &["en", "fa"]),
    ("en-km", &["en", "km"]),
    ("fr-de", &["fr", "de"]),
    ("ar", &["ar"]),
    ("hi-mr-ur", &["hi", "mr", "ur"]),
    ("id-ms", &["id", "ms"]),
    ("pl-cs-sk", &["pl", "cs", "sk"]),
    ("tr-az", &["tr", "az"]),
    ("uz", &["uz"]),
    ("zh", &["zh"]),
    ("shenava-rizeh-v1.6", &["fa", "en"]),
];

pub fn format_words(words: &[tinyasr::Word]) -> String {
    let mut out = String::new();
    for word in words {
        if word.text.is_empty() {
            continue;
        }
        if !out.is_empty() && !word.join {
            out.push(' ');
        }
        out.push_str(&word.text);
    }
    out
}

pub fn select_pack(
    detected_lang: Option<&str>,
    installed_packs: &[String],
    active_pack: &str,
) -> String {
    let Some(lang) = detected_lang else {
        return active_pack.to_string();
    };

    if lang.eq_ignore_ascii_case("fa")
        && installed_packs.iter().any(|p| p == active_pack)
        && pack_supports_lang(active_pack, "fa")
    {
        return active_pack.to_string();
    }
    for &(pack_id, langs) in PACK_CATALOG {
        if langs.iter().any(|&code| code.eq_ignore_ascii_case(lang))
            && installed_packs.iter().any(|p| p == pack_id)
        {
            return pack_id.to_string();
        }
    }

    // Fallback for any custom/non-catalog pack whose dash-delimited id contains the language code.
    for pack in installed_packs {
        if pack.split('-').any(|part| part.eq_ignore_ascii_case(lang)) {
            return pack.clone();
        }
    }

    active_pack.to_string()
}

fn pack_supports_lang(pack_id: &str, lang: &str) -> bool {
    if let Some(&(_, langs)) = PACK_CATALOG.iter().find(|&&(id, _)| id == pack_id) {
        return langs.iter().any(|&code| code.eq_ignore_ascii_case(lang));
    }
    pack_id
        .split('-')
        .any(|part| part.eq_ignore_ascii_case(lang))
}

fn pack_lang_count(pack_id: &str) -> usize {
    if let Some(&(_, langs)) = PACK_CATALOG.iter().find(|&&(id, _)| id == pack_id) {
        return langs.len();
    }
    pack_id.split('-').filter(|part| !part.is_empty()).count()
}

pub fn resolve_lang_filter<'a>(pack_id: &str, detected_language: Option<&'a str>) -> Vec<&'a str> {
    if pack_lang_count(pack_id) > 1 {
        return Vec::new();
    }
    match detected_language {
        Some(lang) if pack_supports_lang(pack_id, lang) => vec![lang],
        _ => Vec::new(),
    }
}

pub struct RecorderState<'m> {
    live_preview: bool,
    language_mode: LanguageMode,
    active_pack: String,
    installed_packs: Vec<String>,
    pcm: Vec<f32>,
    session: Option<tinyasr::Session<'m>>,
    committed_words: Vec<tinyasr::Word>,
    draft_words: Vec<tinyasr::Word>,
}

impl<'m> RecorderState<'m> {
    pub fn new(
        live_preview: bool,
        language_mode: LanguageMode,
        active_pack: String,
        installed_packs: Vec<String>,
        models: Option<&'m tinyasr::Models>,
    ) -> Self {
        let session = if live_preview {
            models.map(|m| tinyasr::Session::new(m, &[], tinyasr::Options::default()))
        } else {
            None
        };

        Self {
            live_preview,
            language_mode,
            active_pack,
            installed_packs,
            pcm: Vec::with_capacity(tinyasr::SAMPLE_RATE as usize * 15),
            session,
            committed_words: Vec::new(),
            draft_words: Vec::new(),
        }
    }

    #[cfg(test)]
    pub fn has_streaming_session(&self) -> bool {
        self.session.is_some()
    }

    #[cfg(test)]
    pub fn pcm_len(&self) -> usize {
        self.pcm.len()
    }

    pub fn append_pcm(&mut self, samples: &[f32]) {
        self.pcm.extend_from_slice(samples);
    }

    pub fn push_audio(&mut self, samples: &[f32]) -> Option<(String, String)> {
        self.append_pcm(samples);

        if !self.live_preview {
            return None;
        }

        let session = self.session.as_mut()?;
        let events = session.push(samples);
        let mut updated = false;

        for ev in events {
            match ev {
                tinyasr::Event::Commit(words) => {
                    self.committed_words.extend(words);
                    self.draft_words.clear();
                    updated = true;
                }
                tinyasr::Event::Partial { open, tail } => {
                    self.draft_words.clear();
                    self.draft_words.extend(open);
                    self.draft_words.extend(tail);
                    updated = true;
                }
                tinyasr::Event::Language(_) | tinyasr::Event::Eou { .. } => {}
            }
        }

        if updated {
            Some((
                format_words(&self.committed_words),
                format_words(&self.draft_words),
            ))
        } else {
            None
        }
    }

    pub fn into_recording(mut self) -> FinishedRecording {
        let duration_ms = ((self.pcm.len() as u64) * 1000) / u64::from(tinyasr::SAMPLE_RATE);
        let streamed_text = self.session.take().map(|mut session| {
            for ev in session.finish() {
                if let tinyasr::Event::Commit(words) = ev {
                    self.committed_words.extend(words);
                }
            }
            format_words(&self.committed_words)
        });
        FinishedRecording {
            pcm: self.pcm,
            language_mode: self.language_mode,
            active_pack: self.active_pack,
            installed_packs: self.installed_packs,
            duration_ms,
            streamed_text,
        }
    }
}

pub struct FinishedRecording {
    pub pcm: Vec<f32>,
    pub language_mode: LanguageMode,
    pub active_pack: String,
    pub installed_packs: Vec<String>,
    pub duration_ms: u64,
    pub streamed_text: Option<String>,
}

pub struct TranscriptionResult {
    pub text: String,
    pub pack: String,
    pub detected_language: Option<String>,
    pub duration_ms: u64,
}

pub struct Engine {
    models_dir: Option<PathBuf>,
    threads: usize,
    vad_bytes: Option<Vec<u8>>,
    asr_models: HashMap<String, tinyasr::Models>,
    lid_model: Option<tinylid::Model>,
    active_pack: Option<String>,
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

impl Engine {
    pub fn new() -> Self {
        Self {
            models_dir: None,
            threads: 1,
            vad_bytes: None,
            asr_models: HashMap::new(),
            lid_model: None,
            active_pack: None,
        }
    }

    pub fn load_models(
        &mut self,
        models_dir: &str,
        active_pack: &str,
        enable_lid: bool,
        threads: usize,
    ) -> Result<(Option<String>, bool), String> {
        let dir = PathBuf::from(models_dir);
        let dir_changed = self.models_dir.as_deref() != Some(dir.as_path());
        if dir_changed {
            self.models_dir = Some(dir);
            self.vad_bytes = None;
            self.asr_models.clear();
            self.lid_model = None;
            self.active_pack = None;
        }

        self.threads = threads.max(1);
        for model in self.asr_models.values_mut() {
            model.set_threads(self.threads);
        }

        if enable_lid {
            if self.lid_model.is_none()
                && let Some(dir) = self.models_dir.as_deref()
                && let Ok(bytes) = read_model_file(dir, "tinylid.bin")
            {
                let model = tinylid::Model::from_bytes(&bytes)
                    .map_err(|err| format!("failed to load tinylid model: {err}"))?;
                self.lid_model = Some(model);
            }
        } else {
            self.lid_model = None;
        }

        let loaded_pack = if active_pack.is_empty() {
            None
        } else {
            self.ensure_pack_loaded(active_pack)?;
            self.active_pack = Some(active_pack.to_string());
            Some(active_pack.to_string())
        };

        Ok((loaded_pack, self.lid_model.is_some()))
    }

    pub fn ensure_pack_loaded(&mut self, pack_id: &str) -> Result<(), String> {
        if self.asr_models.contains_key(pack_id) {
            return Ok(());
        }

        let dir = self
            .models_dir
            .as_deref()
            .ok_or_else(|| "models directory not configured; call load_models first".to_string())?;

        if self.vad_bytes.is_none() {
            let vad = read_model_file(dir, "silero_vad.onnx")?;
            self.vad_bytes = Some(vad);
        }
        let vad_bytes = self
            .vad_bytes
            .as_deref()
            .ok_or_else(|| "silero_vad.onnx not loaded".to_string())?;

        let asr_bytes = read_model_file(dir, &format!("{pack_id}.tzf"))?;
        let mut models = tinyasr::Models::load(tinyasr::Files {
            asr: &asr_bytes,
            vad: vad_bytes,
        })
        .map_err(|err| format!("failed to load tinyasr pack '{pack_id}': {err}"))?;
        models.set_threads(self.threads);

        self.asr_models.insert(pack_id.to_string(), models);
        Ok(())
    }

    pub fn get_model(&self, pack_id: &str) -> Option<&tinyasr::Models> {
        self.asr_models.get(pack_id)
    }

    pub fn transcribe(&mut self, rec: FinishedRecording) -> Result<TranscriptionResult, String> {
        if rec.pcm.is_empty() {
            return Ok(TranscriptionResult {
                text: String::new(),
                pack: rec.active_pack,
                detected_language: None,
                duration_ms: 0,
            });
        }

        let detected_language = match rec.language_mode {
            LanguageMode::Auto => self.detect_language(&rec.pcm),
            LanguageMode::Pinned => None,
        };

        let target_pack = match rec.language_mode {
            LanguageMode::Auto => select_pack(
                detected_language.as_deref(),
                &rec.installed_packs,
                &rec.active_pack,
            ),
            LanguageMode::Pinned => rec.active_pack.clone(),
        };

        if target_pack == rec.active_pack
            && let Some(text) = rec.streamed_text
        {
            return Ok(TranscriptionResult {
                text,
                pack: target_pack,
                detected_language,
                duration_ms: rec.duration_ms,
            });
        }

        self.ensure_pack_loaded(&target_pack)?;
        let models = self
            .asr_models
            .get(&target_pack)
            .ok_or_else(|| format!("pack '{target_pack}' not loaded"))?;

        let lang_filter = resolve_lang_filter(&target_pack, detected_language.as_deref());

        let mut all_words: Vec<tinyasr::Word> = Vec::new();
        if pack_lang_count(&target_pack) > 1 {
            // Use Session for multilingual packs so mid-utterance language switches preserve
            // earlier words across re-decodes instead of being dropped by single-piece decoding.
            let mut session =
                tinyasr::Session::new(models, &lang_filter, tinyasr::Options::default());
            for chunk in rec.pcm.chunks(5120) {
                for ev in session.push(chunk) {
                    if let tinyasr::Event::Commit(words) = ev {
                        all_words.extend(words);
                    }
                }
            }
            for ev in session.finish() {
                if let tinyasr::Event::Commit(words) = ev {
                    all_words.extend(words);
                }
            }
        } else {
            let transcription =
                tinyasr::Transcription::new(models, &rec.pcm, &lang_filter, tinyasr::DEFAULT_BEAM);
            for piece in transcription {
                all_words.extend(piece);
            }
        }

        Ok(TranscriptionResult {
            text: format_words(&all_words),
            pack: target_pack,
            detected_language,
            duration_ms: rec.duration_ms,
        })
    }

    fn detect_language(&self, pcm: &[f32]) -> Option<String> {
        let model = self.lid_model.as_ref()?;
        let probs = model.predict(pcm, tinylid::Mode::Fast);
        let top = model.top(&probs, 3);
        top.into_iter()
            .find(|&(lang, _)| lang != "other" && lang != "nospeech")
            .map(|(lang, _)| lang.to_string())
    }
}

fn read_model_file(dir: &Path, base_name: &str) -> Result<Vec<u8>, String> {
    let raw_path = dir.join(base_name);
    if raw_path.exists() {
        return std::fs::read(&raw_path)
            .map_err(|err| format!("failed to read {}: {err}", raw_path.display()));
    }

    let gz_path = dir.join(format!("{base_name}.gz"));
    if gz_path.exists() {
        let file = File::open(&gz_path)
            .map_err(|err| format!("failed to open {}: {err}", gz_path.display()))?;
        let mut decoder = GzDecoder::new(file);
        let mut out = Vec::new();
        decoder
            .read_to_end(&mut out)
            .map_err(|err| format!("failed to decompress {}: {err}", gz_path.display()))?;
        return Ok(out);
    }

    Err(format!(
        "model file not found: {} (or .gz)",
        raw_path.display()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_words_respects_join_flag() {
        let words = vec![
            tinyasr::Word {
                text: "Hello".to_string(),
                start: 0.0,
                end: 0.4,
                join: false,
            },
            tinyasr::Word {
                text: "world".to_string(),
                start: 0.5,
                end: 0.9,
                join: false,
            },
            tinyasr::Word {
                text: "!".to_string(),
                start: 0.9,
                end: 1.0,
                join: true,
            },
        ];
        assert_eq!(format_words(&words), "Hello world!");
    }

    #[test]
    fn select_pack_routes_detected_language_and_falls_back() {
        let installed = vec!["en-fa".to_string(), "en-ru-uk".to_string()];
        assert_eq!(select_pack(Some("fa"), &installed, "en-fa"), "en-fa");
        assert_eq!(select_pack(Some("en"), &installed, "en-fa"), "en-ru-uk");
        assert_eq!(select_pack(Some("ja"), &installed, "en-fa"), "en-fa");
        assert_eq!(select_pack(None, &installed, "en-fa"), "en-fa");
    }

    #[test]
    fn live_preview_disabled_does_not_create_streaming_session() {
        let mut recorder = RecorderState::new(
            false,
            crate::protocol::LanguageMode::Pinned,
            "en-fa".to_string(),
            vec!["en-fa".to_string()],
            None,
        );
        assert!(!recorder.has_streaming_session());
        let partial = recorder.push_audio(&[0.1, -0.1, 0.2, -0.2]);
        assert!(partial.is_none());
        assert_eq!(recorder.pcm_len(), 4);
        let finished = recorder.into_recording();
        assert!(finished.streamed_text.is_none());
    }

    #[test]
    fn resolve_lang_filter_leaves_multilingual_packs_unconstrained() {
        assert!(resolve_lang_filter("en-fa", Some("fa")).is_empty());
        assert!(resolve_lang_filter("en-fa", Some("en")).is_empty());
        assert!(resolve_lang_filter("en-ru-uk", Some("ru")).is_empty());
        assert!(resolve_lang_filter("en-fa", None).is_empty());
    }

    #[test]
    fn resolve_lang_filter_constrains_single_language_packs() {
        assert_eq!(resolve_lang_filter("ar", Some("ar")), vec!["ar"]);
        assert_eq!(resolve_lang_filter("zh", Some("zh")), vec!["zh"]);
        assert!(resolve_lang_filter("ar", Some("en")).is_empty());
    }
}
