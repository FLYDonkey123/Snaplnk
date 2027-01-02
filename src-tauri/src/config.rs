use crate::ipc::types::{Action, OcrProfile, Provider, Settings, Shortcut};
use crate::translators::{presets, TranslatorEngineConfig};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    #[serde(flatten)]
    pub provider: Provider,
    #[serde(default)]
    #[serde(alias = "vlmModel")]
    pub vision_model: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Models {
    #[serde(default)]
    pub ocr_profile: OcrProfile,
    #[serde(default = "full_opacity")]
    pub bubble_opacity: u8,
    #[serde(
        default = "annotation_tool_order",
        deserialize_with = "read_annotation_tool_order"
    )]
    pub annotation_tool_order: Vec<String>,
    #[serde(
        default = "capture_tool_order",
        deserialize_with = "read_capture_tool_order"
    )]
    pub capture_tool_order: Vec<String>,
    #[serde(default = "presets")]
    pub engines: Vec<TranslatorEngineConfig>,
    #[serde(default)]
    pub active_translator: Option<ActiveTranslator>,
    pub providers: Vec<Model>,
    pub active_id: Option<String>,
    pub target_language: String,
    #[serde(default)]
    #[serde(alias = "vlmProviderId")]
    pub vision_id: Option<String>,
    #[serde(default)]
    pub system_prompt: String,
}
#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TranslatorKind {
    Llm,
    Traditional,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct ActiveTranslator {
    pub kind: TranslatorKind,
    pub id: String,
}
impl Default for ActiveTranslator {
    fn default() -> Self {
        Self {
            kind: TranslatorKind::Traditional,
            id: "bing".into(),
        }
    }
}
const CAPTURE_TOOLS: &[&str] = &[
    "select",
    "rect",
    "ellipse",
    "line",
    "arrow",
    "pen",
    "highlighter",
    "text",
    "mosaic",
    "blur",
    "spotlight",
    "step",
    "eraser",
    "laser",
];
const ANNOTATION_TOOLS: &[&str] = &[
    "select",
    "pen",
    "laser",
    "highlighter",
    "rect",
    "ellipse",
    "line",
    "arrow",
    "text",
    "eraser",
];

fn tool_order(value: serde_json::Value, defaults: &[&str]) -> Vec<String> {
    let mut result = Vec::with_capacity(defaults.len());
    let ids = value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str());
    for id in ids.chain(defaults.iter().copied()) {
        if defaults.contains(&id) && !result.iter().any(|s| s == id) {
            result.push(id.to_owned());
        }
    }
    result
}

fn capture_tool_order() -> Vec<String> {
    tool_order(serde_json::Value::Null, CAPTURE_TOOLS)
}

fn read_capture_tool_order<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Vec<String>, D::Error> {
    Ok(tool_order(
        serde_json::Value::deserialize(d)?,
        CAPTURE_TOOLS,
    ))
}

fn annotation_tool_order() -> Vec<String> {
    tool_order(serde_json::Value::Null, ANNOTATION_TOOLS)
}

fn read_annotation_tool_order<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Vec<String>, D::Error> {
    Ok(tool_order(
        serde_json::Value::deserialize(d)?,
        ANNOTATION_TOOLS,
    ))
}

fn full_opacity() -> u8 {
    100
}
impl Models {
    pub fn normalize(&mut self) {
        self.bubble_opacity = self.bubble_opacity.clamp(40, 100);
        for entry in &mut self.providers {
            let p = &mut entry.provider;
            if service_url(&p.base_url).is_ok_and(|url| url.host_str() == Some("api.deepseek.com"))
            {
                for model in std::iter::once(&mut p.model).chain(entry.vision_model.iter_mut()) {
                    if matches!(
                        model.trim(),
                        "deepseek-chat" | "deepseek-reasoner" | "deepseek-v4-flash"
                    ) {
                        *model = "deepseek-flash".into();
                    }
                }
            }
        }
    }
    pub fn engine(&self, id: &str) -> Option<&TranslatorEngineConfig> {
        self.engines.iter().find(|e| e.id == id)
    }

    pub fn find(&self, id: &str) -> Option<&Model> {
        self.providers.iter().find(|p| p.provider.id == id)
    }
    pub fn validate(&self) -> Result<(), &'static str> {
        let mut ids = std::collections::HashSet::new();
        for engine in &self.engines {
            if !valid_id(&engine.id) || engine.id.contains(':') || !ids.insert(&engine.id) {
                return Err("翻译引擎 ID 无效或重复");
            }
            engine.url(false)?;
        }
        if let Some(active) = &self.active_translator {
            let valid = match active.kind {
                TranslatorKind::Traditional => self.engine(&active.id).is_some_and(|e| e.enabled),
                TranslatorKind::Llm => self.find(&active.id).is_some(),
            };
            if !valid {
                return Err("所选翻译引擎不存在或未启用");
            }
        }
        for item in &self.providers {
            let p = &item.provider;
            if p.id.starts_with("translator:") || !valid_id(&p.id) || !ids.insert(&p.id) {
                return Err("提供方 ID 为空、重复或过长");
            }
            endpoint(&p.base_url)?;
            crate::llm::extra(p.extra_body_json.as_deref())?;
        }
        if [&self.active_id, &self.vision_id]
            .into_iter()
            .flatten()
            .any(|id| self.find(id).is_none())
        {
            return Err("所选提供方不存在");
        }
        if self.target_language.trim().is_empty() {
            return Err("目标语言不能为空");
        }
        Ok(())
    }
}
pub fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 128 && !id.chars().any(char::is_control)
}
// Never reuse a saved key after an endpoint changes to a different origin.
pub fn credential_name(id: &str, url: &reqwest::Url) -> String {
    format!("{}:{}@{}", id.len(), id, url.origin().ascii_serialization())
}
pub fn service_url(url: &str) -> Result<reqwest::Url, &'static str> {
    let u = reqwest::Url::parse(url.trim()).map_err(|_| "服务地址无效")?;
    if u.host().is_none()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
    {
        return Err("服务地址不能包含凭据、查询参数或片段");
    }
    if u.scheme() != "https"
        && !(u.scheme() == "http"
            && matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
    {
        return Err("远程服务必须使用 HTTPS，本机服务可使用 HTTP");
    }
    Ok(u)
}
pub fn endpoint(url: &str) -> Result<reqwest::Url, &'static str> {
    let mut u = service_url(url)?;
    let path = u.path().trim_end_matches('/');
    if !path.ends_with("/chat/completions") {
        u.set_path(&format!("{path}/chat/completions"));
    }
    Ok(u)
}
impl Default for Models {
    fn default() -> Self {
        let presets = [
            (
                "deepseek",
                "https://api.deepseek.com/v1",
                "deepseek-flash",
                None,
            ),
            (
                "qwen",
                "https://dashscope.aliyuncs.com/compatible-mode/v1",
                "qwen-plus",
                Some("qwen-vl-max"),
            ),
            (
                "glm",
                "https://open.bigmodel.cn/api/paas/v4",
                "glm-4-flash",
                Some("glm-4v-flash"),
            ),
            ("kimi", "https://api.moonshot.cn/v1", "moonshot-v1-8k", None),
            (
                "ark",
                "https://ark.cn-beijing.volces.com/api/v3",
                "doubao-1-5-pro-32k-250115",
                None,
            ),
            (
                "siliconflow",
                "https://api.siliconflow.cn/v1",
                "deepseek-ai/DeepSeek-V3",
                None,
            ),
            ("ollama", "http://127.0.0.1:11434/v1", "qwen2.5", None),
        ];
        Self {
            ocr_profile: OcrProfile::default(),
            bubble_opacity: full_opacity(),
            annotation_tool_order: annotation_tool_order(),
            capture_tool_order: capture_tool_order(),
            engines: crate::translators::presets(),
            active_translator: Some(ActiveTranslator::default()),
            providers: presets
                .into_iter()
                .map(|(id, url, model, vision)| Model {
                    provider: Provider {
                        id: id.into(),
                        base_url: url.into(),
                        model: model.into(),
                        disable_thinking: None,
                        extra_body_json: None,
                    },
                    vision_model: vision.map(String::from),
                })
                .collect(),
            active_id: Some("deepseek".into()),
            vision_id: Some("qwen".into()),
            target_language: "zh-CN".into(),
            system_prompt: String::new(),
        }
    }
}
#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct General {
    #[serde(flatten)]
    pub settings: Settings,
    #[serde(default)]
    pub theme: Theme,
}
const SELECTION_KEY: &str = "Alt+Q";

impl Default for General {
    fn default() -> Self {
        let shortcuts = [
            (Action::Capture, "F1"),
            (Action::Pin, "F3"),
            (Action::Annotation, "Alt+D"),
            (Action::Translate, "Alt+T"),
            (Action::Ocr, "Alt+O"),
            (Action::SelectionTranslate, SELECTION_KEY),
            (Action::InputTranslate, "Ctrl+Alt+I"),
            (Action::PinClickThrough, "Ctrl+Alt+P"),
        ]
        .into_iter()
        .map(|(action, key)| Shortcut {
            action,
            accelerator: key.into(),
        })
        .collect();
        Self {
            settings: Settings {
                auto_check_update: true,
                update_mirror_url: None,
                onboarding_completed: false,
                autostart: false,
                shortcuts,
                language: "zh-CN".into(),
                save_directory: None,
            },
            theme: Theme::System,
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Data {
    pub config: Models,
    pub settings: General,
}

// Only typed, non-secret fields can reach the serializer. Never persist IPC JSON directly.
pub struct Store {
    pub data: Mutex<Data>,
    path: PathBuf,
}
impl Store {
    pub fn open(path: PathBuf) -> Self {
        let data = read(&path).unwrap_or_else(|_| {
            eprintln!("SnapInk: 配置不可用，本次使用默认配置");
            Data::default()
        });
        Self {
            data: Mutex::new(data),
            path,
        }
    }
    pub fn commit(&self, current: &mut Data, next: Data) -> io::Result<()> {
        let folder = self.path.parent().ok_or(io::ErrorKind::InvalidInput)?;
        fs::create_dir_all(folder)?;
        let mut tmp = tempfile::NamedTempFile::new_in(folder)?;
        serde_json::to_writer_pretty(&mut tmp, &next)?;
        tmp.flush()?;
        tmp.as_file().sync_all()?;
        tmp.persist(&self.path).map_err(|e| e.error)?;
        *current = next;
        Ok(())
    }
}
fn read(path: &Path) -> io::Result<Data> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Data::default()),
        Err(e) => return Err(e),
    };
    let raw: serde_json::Value = serde_json::from_slice(&bytes)?;
    let legacy = raw["settings"].get("onboardingCompleted").is_none();
    let mut data: Data = serde_json::from_value(raw)?;
    if legacy {
        data.settings.settings.onboarding_completed = true;
    }
    // Registration is ordered. Preserve legacy owners of reused defaults.
    let shortcuts = &mut data.settings.settings.shortcuts;
    let mut seen = Vec::new();
    shortcuts.retain(|s| {
        if seen.contains(&s.action) {
            return false;
        }
        seen.push(s.action.clone());
        true
    });
    for key in General::default().settings.shortcuts {
        if !shortcuts.iter().any(|s| s.action == key.action) {
            shortcuts.push(key);
        }
    }
    data.config.normalize();
    data.config.validate().map_err(io::Error::other)?;
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_and_repeated_actions_normalize_without_resetting_other_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("config.json");
        let mut data = Data::default();
        let keys = &mut data.settings.settings.shortcuts;
        keys.truncate(1);
        keys.push(keys[0].clone());
        keys[0].accelerator = "Alt+K".into();
        fs::write(&path, serde_json::to_vec(&data).unwrap()).unwrap();
        let items = read(&path).unwrap().settings.settings.shortcuts;
        assert_eq!(items.len(), 8);
        assert_eq!(items[0].accelerator, "Alt+K");
    }
    #[test]
    fn legacy_keys_win_and_new_defaults_append_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut data = Data::default();
        data.settings.settings.shortcuts.truncate(6);
        data.settings.settings.shortcuts[0].accelerator = "Ctrl+Alt+P".into();
        fs::write(&path, serde_json::to_vec(&data).unwrap()).unwrap();
        let mut migrated = read(&path).unwrap();
        let keys = &mut migrated.settings.settings.shortcuts;
        assert!(keys[..6] == data.settings.settings.shortcuts);
        assert!(keys[6].action == Action::InputTranslate && keys[6].accelerator == "Ctrl+Alt+I");
        assert!(keys[7].action == Action::PinClickThrough && keys[7].accelerator == "Ctrl+Alt+P");
        keys[7].accelerator = "Alt+J".into();
        fs::write(&path, serde_json::to_vec(&migrated).unwrap()).unwrap();
        assert!(
            read(&path).unwrap().settings.settings.shortcuts
                == migrated.settings.settings.shortcuts
        );
    }
    #[test]
    fn legacy_update_preferences_default_on_and_retain_opt_out() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut legacy = serde_json::to_value(Data::default()).unwrap();
        let prefs = legacy["settings"].as_object_mut().unwrap();
        prefs.remove("autoCheckUpdate");
        prefs.remove("updateMirrorUrl");
        prefs.insert("language".into(), "en".into());
        fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let mut data = read(&path).unwrap();
        let prefs = &mut data.settings.settings;
        assert!(prefs.auto_check_update);
        assert_eq!(prefs.language, "en");
        assert!(prefs.update_mirror_url.is_none());
        prefs.auto_check_update = false;
        prefs.update_mirror_url = Some("https://mirror.example".into());
        fs::write(&path, serde_json::to_vec(&data).unwrap()).unwrap();
        assert!(read(&path).unwrap().settings.settings == data.settings.settings);
    }
    #[test]
    fn selection_shortcut_and_profile_migrate_without_resetting_existing_keys() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("config.json");
        let mut data = Data::default();
        assert_eq!(data.config.ocr_profile, OcrProfile::Mobile);
        let keys = &mut data.settings.settings.shortcuts;
        assert!(keys
            .iter()
            .any(|s| s.action == Action::SelectionTranslate && s.accelerator == "Alt+Q"));
        keys.retain(|s| s.action != Action::SelectionTranslate);
        keys[0].accelerator = "Alt+Q".into();
        let mut old = serde_json::to_value(&data).unwrap();
        old["config"].as_object_mut().unwrap().remove("ocrProfile");
        fs::write(&path, serde_json::to_vec(&old).unwrap()).unwrap();
        let mut migrated = read(&path).unwrap();
        assert_eq!(migrated.config.ocr_profile, OcrProfile::Mobile);
        let keys = &mut migrated.settings.settings.shortcuts;
        assert_eq!(keys[0].accelerator, "Alt+Q");
        assert!(keys[0].action == Action::Capture);
        let last = keys.last_mut().unwrap();
        assert_eq!(
            serde_json::to_value(&last).unwrap(),
            serde_json::json!({"action":"selectionTranslate","accelerator":"Alt+Q"})
        );
        last.accelerator = "Alt+W".into();
        migrated.config.ocr_profile = OcrProfile::Server;
        fs::write(&path, serde_json::to_vec(&migrated).unwrap()).unwrap();
        let saved = read(&path).unwrap();
        assert_eq!(saved.config.ocr_profile, OcrProfile::Server);
        assert!(saved.settings.settings.shortcuts == migrated.settings.settings.shortcuts);
    }
    #[test]
    fn onboarding_and_legacy_upgrade() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let store = Store::open(path.clone());
        let mut data = store.data.lock().unwrap();
        assert!(!data.settings.settings.onboarding_completed);
        assert_eq!(data.config.engines.len(), 6);
        let active = data.config.active_translator.as_ref().unwrap();
        assert!(active.kind == TranslatorKind::Traditional && active.id == "bing");
        let mut next = data.clone();
        next.settings.settings.onboarding_completed = true;
        store.commit(&mut data, next).unwrap();
        assert!(read(&path).unwrap().settings.settings.onboarding_completed);
        let mut legacy = serde_json::to_value(&*data).unwrap();
        legacy["settings"]
            .as_object_mut()
            .unwrap()
            .remove("onboardingCompleted");
        for field in ["engines", "activeTranslator"] {
            legacy["config"].as_object_mut().unwrap().remove(field);
        }
        fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let old = read(&path).unwrap();
        assert!(old.settings.settings.onboarding_completed);
        assert_eq!(old.config.engines.len(), 6);
        assert_eq!(old.config.active_id.as_deref(), Some("deepseek"));
    }
    #[test]
    fn presets_and_urls() {
        let m = Models::default();
        assert_eq!(m.providers.len(), 7);
        m.validate().unwrap();
        assert_eq!(
            m.find("qwen").unwrap().vision_model.as_deref(),
            Some("qwen-vl-max")
        );
        assert_eq!(
            m.find("glm").unwrap().vision_model.as_deref(),
            Some("glm-4v-flash")
        );
        for id in ["deepseek", "kimi", "ark", "siliconflow", "ollama"] {
            assert!(m.find(id).is_some())
        }
        assert!(endpoint("https://host/v1?api_key=unsafe").is_err());
        assert!(endpoint("https://user:pass@host/v1").is_err());
        assert!(endpoint("http://host/v1").is_err());
        assert_ne!(
            credential_name("same", &endpoint("https://first/v1").unwrap()),
            credential_name("same", &endpoint("https://second/v1").unwrap())
        );
        assert_eq!(
            endpoint("https://host/v1/").unwrap().as_str(),
            "https://host/v1/chat/completions"
        );
    }
    #[test]
    fn atomic_overwrite_and_no_keys() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let store = Store::open(path.clone());
        let mut guard = store.data.lock().unwrap();
        store.commit(&mut guard, Data::default()).unwrap();
        let mut json = serde_json::to_value(&*guard).unwrap();
        json["config"]["engines"][2]["apiKey"] = "sentinel-secret".into();
        json["config"]["engines"][2]["secretKey"] = "sentinel-secret".into();
        json["config"]["apiKey"] = "sentinel-secret".into();
        json["config"]["providers"][0]["apiKey"] = "sentinel-secret".into();
        json["config"]["targetLanguage"] = "en".into();
        store
            .commit(&mut guard, serde_json::from_value(json).unwrap())
            .unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("sentinel-secret") && !raw.contains("apiKey"));
        assert_eq!(read(&path).unwrap().config.target_language, "en");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
