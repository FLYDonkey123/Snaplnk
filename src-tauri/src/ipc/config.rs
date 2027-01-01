use super::{
    images::{invalid, Reply},
    internal,
    types::*,
};
use crate::{
    config::{credential_name, endpoint, valid_id, Data, General, Models, Store, Theme},
    platform::{Native, SecretStore},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut as Key, ShortcutState};

pub fn lock(store: &Store) -> Reply<std::sync::MutexGuard<'_, Data>> {
    store
        .data
        .lock()
        .map_err(|_| internal("无法读取配置".into()))
}
fn save(store: &Store, guard: &mut Data, next: Data) -> Reply<()> {
    store
        .commit(guard, next)
        .map_err(|_| internal("写入配置失败，请检查目录权限和可用空间".into()))
}
#[tauri::command]
pub async fn config_get(app: AppHandle) -> Reply<Models> {
    effective_config(&app)
}
pub(super) fn effective_config(app: &AppHandle) -> Reply<Models> {
    let cfg = lock(&app.state::<Store>())?.config.clone();
    select_active(cfg, |account| {
        Native(app.clone())
            .get(account)
            .map(|v| v.is_some())
            .map_err(internal)
    })
}
fn select_active(mut cfg: Models, has_key: impl FnOnce(&str) -> Reply<bool>) -> Reply<Models> {
    use crate::config::{ActiveTranslator, TranslatorKind};
    let requested = match &cfg.active_translator {
        Some(a) if a.kind == TranslatorKind::Traditional => return Ok(cfg),
        Some(a) => Some(&a.id),
        None => cfg.active_id.as_ref(),
    };
    let mut active = None;
    if let Some(provider) = requested.and_then(|id| cfg.find(id)).map(|m| &m.provider) {
        let url = endpoint(&provider.base_url).map_err(invalid)?;
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if local || has_key(&credential_name(&provider.id, &url))? {
            active = Some(ActiveTranslator {
                kind: TranslatorKind::Llm,
                id: provider.id.clone(),
            });
        }
    }
    cfg.active_translator = active
        .or_else(|| {
            cfg.engine("bing")
                .filter(|e| e.enabled)
                .map(|_| ActiveTranslator::default())
        })
        .or_else(|| {
            cfg.engines
                .iter()
                .find(|e| e.enabled && !e.kind.needs_key())
                .map(|e| ActiveTranslator {
                    kind: TranslatorKind::Traditional,
                    id: e.id.clone(),
                })
        });
    Ok(cfg)
}
#[tauri::command]
pub async fn config_save(app: AppHandle, input: serde_json::Value) -> Reply<()> {
    super::images::blocking(move || {
        let store = app.state::<Store>();
        let mut data = lock(&store)?;
        let mut next = data.clone();
        next.config = merge_config(&data.config, input)?;
        let changed = next.config.ocr_profile != data.config.ocr_profile;
        save(&store, &mut data, next)?;
        // Serialize profile changes with config writes, including rapid A/B/A switches.
        if changed {
            app.state::<std::sync::Arc<crate::ocr::Models>>()
                .switch(data.config.ocr_profile);
        }
        Ok(())
    })
    .await
}

// v1 clients only know providers, activeId and targetLanguage. Explicit null
// clears the vision slot; omission preserves it unless its provider was removed.
fn merge_config(old: &Models, input: serde_json::Value) -> Reply<Models> {
    let mut next: Models =
        serde_json::from_value(input.clone()).map_err(|_| invalid("模型配置格式无效"))?;
    if input.get("ocrProfile").is_none() {
        next.ocr_profile = old.ocr_profile;
    }
    if input.get("engines").is_none() {
        next.engines.clone_from(&old.engines);
    }
    if input.get("activeTranslator").is_none() {
        next.active_translator = old.active_translator.clone().filter(|a| match a.kind {
            crate::config::TranslatorKind::Llm => next.find(&a.id).is_some(),
            crate::config::TranslatorKind::Traditional => {
                next.engine(&a.id).is_some_and(|e| e.enabled)
            }
        });
    }
    if input.get("systemPrompt").is_none() {
        next.system_prompt.clone_from(&old.system_prompt);
    }
    if input.get("visionId").is_none() && input.get("vlmProviderId").is_none() {
        next.vision_id = old.vision_id.clone().filter(|id| next.find(id).is_some());
    }
    for (index, item) in next.providers.iter_mut().enumerate() {
        let raw = &input["providers"][index];
        if raw.get("visionModel").is_none() && raw.get("vlmModel").is_none() {
            item.vision_model = old
                .find(&item.provider.id)
                .and_then(|entry| entry.vision_model.clone());
        }
    }
    next.validate().map_err(invalid)?;
    Ok(next)
}
fn accounts(app: &AppHandle, id: &str) -> Reply<Vec<String>> {
    if !valid_id(id) {
        return Err(invalid("提供方 ID 无效"));
    }
    let store = app.state::<Store>();
    let data = lock(&store)?;
    if let Some(engine) = id.strip_prefix("translator:") {
        let cfg = data
            .config
            .engine(engine)
            .ok_or_else(|| invalid("请先保存翻译引擎配置"))?;
        if !cfg.kind.needs_key() {
            return Ok(vec![]);
        }
        return cfg.accounts().map_err(invalid);
    }
    let model = data
        .config
        .find(id)
        .ok_or_else(|| invalid("请先保存模型配置"))?;
    Ok(vec![credential_name(
        id,
        &endpoint(&model.provider.base_url).map_err(invalid)?,
    )])
}
pub(super) fn saved_key(app: &AppHandle, names: &[String]) -> Reply<Option<String>> {
    let native = Native(app.clone());
    for name in names {
        if let Some(value) = native.get(name).map_err(internal)? {
            return Ok(Some(value));
        }
    }
    Ok(None)
}
#[tauri::command]
pub async fn secret_set(app: AppHandle, input: Secret) -> Reply<()> {
    let names = accounts(&app, &input.provider_id)?;
    let key = input.api_key.trim();
    if key.is_empty() || key.chars().any(char::is_control) {
        return Err(invalid("密钥为空或格式无效"));
    }
    let index = usize::from(names.len() == 2 && key.ends_with(":fx"));
    let Some(account) = names.get(index) else {
        return Ok(());
    };
    let native = Native(app);
    native.set(account, key).map_err(internal)?;
    for old in names.iter().filter(|name| *name != account) {
        native.delete(old).map_err(internal)?;
    }
    Ok(())
}
#[tauri::command]
pub async fn secret_has(app: AppHandle, input: ProviderRef) -> Reply<bool> {
    Ok(saved_key(&app, &accounts(&app, &input.provider_id)?)?.is_some())
}
#[tauri::command]
pub async fn secret_delete(app: AppHandle, input: ProviderRef) -> Reply<()> {
    for name in accounts(&app, &input.provider_id)? {
        Native(app.clone()).delete(&name).map_err(internal)?;
    }
    Ok(())
}

fn enabled(app: &AppHandle) -> Reply<bool> {
    app.autolaunch()
        .is_enabled()
        .map_err(|_| internal("无法读取开机自启状态".into()))
}
#[tauri::command]
pub async fn settings_get(app: AppHandle, store: State<'_, Store>) -> Reply<General> {
    let mut general = lock(&store)?.settings.clone();
    general.settings.autostart = enabled(&app)?;
    Ok(general)
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    language: Option<String>,
    #[serde(default, deserialize_with = "nullable_string")]
    save_directory: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable_string")]
    update_mirror_url: Option<Option<String>>,
    auto_check_update: Option<bool>,
    onboarding_completed: Option<bool>,
    theme: Option<Theme>,
}
// Omission preserves the current setting. Explicit JSON null clears it.
pub(super) fn nullable_string<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Option<String>>, D::Error> {
    <Option<String> as serde::Deserialize>::deserialize(d).map(Some)
}
fn changed(app: &AppHandle, next: &General) {
    let _ = app.emit("settings:changed", next);
}
#[tauri::command]
pub async fn settings_update(
    app: AppHandle,
    store: State<'_, Store>,
    input: Update,
) -> Reply<General> {
    let mut data = lock(&store)?;
    let mut next = data.clone();
    if let Some(language) = input.language {
        next.settings.settings.language = language;
    }
    if let Some(directory) = input.save_directory {
        next.settings.settings.save_directory = directory;
    }
    if let Some(mirror) = input.update_mirror_url {
        next.settings.settings.update_mirror_url =
            crate::updater::normalize_mirror(mirror.as_deref()).map_err(invalid)?;
    }
    if let Some(enabled) = input.auto_check_update {
        next.settings.settings.auto_check_update = enabled;
    }
    next.settings.settings.autostart = enabled(&app)?;
    if let Some(done) = input.onboarding_completed {
        next.settings.settings.onboarding_completed = done;
    }
    if let Some(theme) = input.theme {
        next.settings.theme = theme;
    }
    save(&store, &mut data, next)?;
    let result = data.settings.clone();
    drop(data);
    changed(&app, &result);
    Ok(result)
}
fn autostart(app: &AppHandle, on: bool) -> Reply<()> {
    let auto = app.autolaunch();
    if on { auto.enable() } else { auto.disable() }
        .map_err(|_| internal("无法修改开机自启设置".into()))
}
#[tauri::command]
pub async fn autostart_set(app: AppHandle, store: State<'_, Store>, input: Switch) -> Reply<()> {
    let mut data = lock(&store)?;
    let mut next = data.clone();
    let old = enabled(&app)?;
    if input.enabled != old {
        autostart(&app, input.enabled)?;
    }
    next.settings.settings.autostart = input.enabled;
    if let Err(e) = save(&store, &mut data, next) {
        if input.enabled != old {
            autostart(&app, old)?;
        }
        return Err(e);
    }
    let result = data.settings.clone();
    drop(data);
    changed(&app, &result);
    Ok(())
}

fn conflict(app: &AppHandle, s: &Shortcut) -> IpcError {
    let _ = app.emit("shortcut:conflict", s);
    IpcError {
        code: ErrorCode::Conflict,
        message: "该快捷键已被占用，请更换组合键".into(),
    }
}
fn parse_key(s: &Shortcut) -> Reply<Key> {
    s.accelerator.parse().map_err(|_| invalid("快捷键格式无效"))
}

fn reserved(shortcuts: &[Shortcut], action: &Action, key: Key) -> bool {
    shortcuts
        .iter()
        .any(|other| other.action != *action && parse_key(other).is_ok_and(|k| k.id() == key.id()))
}

fn register(app: &AppHandle, action: &Action, key: Key) -> Reply<()> {
    let label = match action {
        Action::Capture => "capture",
        Action::Pin => "pin",
        Action::Translate => "translate",
        Action::Ocr => "ocr",
        Action::Annotation => "annotation",
        Action::SelectionTranslate => "selectionTranslate",
        Action::InputTranslate => "inputTranslate",
        Action::PinClickThrough => "pinClickThrough",
    };
    app.global_shortcut()
        .on_shortcut(key, move |app, _, event| {
            if event.state() == ShortcutState::Pressed {
                crate::windows::dispatch(app, label, super::capture::Trigger::Hotkey)
            }
        })
        .map_err(|_| {
            conflict(
                app,
                &Shortcut {
                    action: action.clone(),
                    accelerator: key.to_string(),
                },
            )
        })
}

// Only successful OS registrations enter this list. A failed cleanup can leave
// more than one key for one action, so retain each until unregister succeeds.
#[derive(Default)]
struct Bindings(Vec<(Action, Key)>);
impl Bindings {
    fn owned(&self, action: &Action) -> Vec<Key> {
        self.0
            .iter()
            .filter(|(owner, _)| owner == action)
            .map(|(_, key)| *key)
            .collect()
    }
    fn bind(
        &mut self,
        action: &Action,
        key: Key,
        register: &mut impl FnMut(Key) -> Reply<()>,
    ) -> Reply<()> {
        if self.0.iter().any(|(_, k)| k.id() == key.id()) {
            return Err(IpcError {
                code: ErrorCode::Conflict,
                message: "该快捷键已注册".into(),
            });
        }
        register(key)?;
        self.0.push((action.clone(), key));
        Ok(())
    }
    fn release(&mut self, key: Key, unregister: &mut impl FnMut(Key) -> Reply<()>) -> Reply<()> {
        unregister(key)?;
        self.0.retain(|(_, k)| k.id() != key.id());
        Ok(())
    }
    fn replace(
        &mut self,
        action: &Action,
        key: Key,
        mut register: impl FnMut(Key) -> Reply<()>,
        mut unregister: impl FnMut(Key) -> Reply<()>,
        persist: impl FnOnce() -> Reply<()>,
    ) -> Reply<()> {
        let old = self.owned(action);
        let added = !old.contains(&key);
        if added {
            self.bind(action, key, &mut register)?;
        }
        let result = old
            .iter()
            .copied()
            .filter(|k| *k != key)
            .try_for_each(|k| self.release(k, &mut unregister))
            .and_then(|_| persist());
        if let Err(original) = result {
            if added {
                let _ = self.release(key, &mut unregister);
            }
            for previous in old {
                if !self.owned(action).contains(&previous) {
                    // Never mask the original write/unregister error with a rollback error.
                    let _ = self.bind(action, previous, &mut register);
                }
            }
            return Err(original);
        }
        Ok(())
    }
}
type ActiveBindings = std::sync::Mutex<Bindings>;

pub(super) fn pin_exit_key(app: &AppHandle) -> Option<String> {
    let store = app.try_state::<Store>()?;
    let data = lock(&store).ok()?;
    let shortcut = data
        .settings
        .settings
        .shortcuts
        .iter()
        .find(|s| s.action == Action::PinClickThrough)?;
    let key = parse_key(shortcut).ok()?;
    let bindings = app.try_state::<ActiveBindings>()?;
    let active = bindings.lock().ok()?;
    active
        .owned(&shortcut.action)
        .contains(&key)
        .then(|| shortcut.accelerator.clone())
}

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    let store = Store::open(app.path().app_config_dir()?.join("config.json"));
    app.state::<std::sync::Arc<crate::ocr::Models>>()
        .switch(store.data.lock().unwrap().config.ocr_profile);
    let shortcuts = store
        .data
        .lock()
        .unwrap()
        .settings
        .settings
        .shortcuts
        .clone();
    let mut bindings = Bindings::default();
    for s in shortcuts {
        let result = parse_key(&s).and_then(|key| {
            if !bindings.owned(&s.action).is_empty()
                || bindings.0.iter().any(|(_, k)| k.id() == key.id())
            {
                return Err(conflict(app, &s));
            }
            bindings.bind(&s.action, key, &mut |k| register(app, &s.action, k))
        });
        if let Err(e) = result {
            eprintln!("SnapInk: {}", e.message)
        }
    }
    app.manage(ActiveBindings::new(bindings));
    app.manage(store);
    Ok(())
}

#[tauri::command]
pub async fn shortcut_update(
    app: AppHandle,
    store: State<'_, Store>,
    input: Shortcut,
) -> Reply<()> {
    let mut data = lock(&store)?;
    let key = parse_key(&input)?;
    if reserved(&data.settings.settings.shortcuts, &input.action, key) {
        return Err(conflict(&app, &input));
    }
    let mut next = data.clone();
    let slot = next
        .settings
        .settings
        .shortcuts
        .iter_mut()
        .find(|s| s.action == input.action)
        .ok_or_else(|| invalid("未配置该快捷键动作"))?;
    let state = app.state::<ActiveBindings>();
    let mut bindings = state
        .lock()
        .map_err(|_| internal("无法读取热键状态".into()))?;
    if bindings.owned(&input.action) == [key] && parse_key(slot).ok() == Some(key) {
        return Ok(());
    }
    let action = input.action.clone();
    *slot = input;
    next.settings.settings.autostart = enabled(&app)?;
    bindings.replace(
        &action,
        key,
        |k| register(&app, &action, k),
        |k| {
            app.global_shortcut()
                .unregister(k)
                .map_err(|_| internal("无法释放快捷键".into()))
        },
        || save(&store, &mut data, next),
    )?;
    let result = data.settings.clone();
    drop(bindings);
    drop(data);
    changed(&app, &result);
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    fn key(s: &str) -> Key {
        s.parse().unwrap()
    }

    #[test]
    fn selection_translate_cannot_take_another_actions_registration() {
        let mut bindings = Bindings(vec![(Action::Pin, key("Alt+Q"))]);
        assert!(bindings
            .replace(
                &Action::SelectionTranslate,
                key("Alt+Q"),
                |_| panic!("duplicate OS registration"),
                |_| panic!("foreign key"),
                || Ok(())
            )
            .is_err());
        assert!(bindings
            .replace(
                &Action::SelectionTranslate,
                key("Alt+W"),
                |_| Ok(()),
                |_| panic!("foreign key"),
                || Ok(())
            )
            .is_ok());
        assert_eq!(bindings.owned(&Action::Pin), [key("Alt+Q")]);
        assert_eq!(bindings.owned(&Action::SelectionTranslate), [key("Alt+W")]);
        assert!(reserved(
            &General::default().settings.shortcuts,
            &Action::Pin,
            key("Alt+Q")
        ));
    }

    #[test]
    fn legacy_save_preserves_active_ocr_profile() {
        let old = Models {
            ocr_profile: OcrProfile::Server,
            ..Models::default()
        };
        let mut raw = serde_json::to_value(&old).unwrap();
        raw.as_object_mut().unwrap().remove("ocrProfile");
        assert_eq!(
            merge_config(&old, raw.clone()).ok().unwrap().ocr_profile,
            OcrProfile::Server
        );
        raw["ocrProfile"] = "mobile".into();
        assert_eq!(
            merge_config(&old, raw.clone()).ok().unwrap().ocr_profile,
            OcrProfile::Mobile
        );
        raw["ocrProfile"] = "invalid".into();
        assert!(merge_config(&old, raw).is_err());
    }

    #[test]
    fn configured_but_unregistered_shortcuts_still_reserve_their_keys() {
        let configured = [Shortcut {
            action: Action::Pin,
            accelerator: "Ctrl+Shift+A".into(),
        }];
        let same = key("Shift+Control+A");
        assert!(reserved(&configured, &Action::Capture, same));
        assert!(!reserved(&configured, &Action::Pin, same));
        assert!(!reserved(&configured, &Action::Capture, key("Ctrl+A")));
    }

    #[test]
    fn failed_startup_registration_cannot_release_another_actions_key() {
        let mut bindings = Bindings::default();
        let shared = key("F1");
        assert!(bindings.bind(&Action::Pin, shared, &mut |_| Ok(())).is_ok());
        assert!(bindings
            .bind(&Action::Capture, shared, &mut |_| panic!(
                "duplicate OS registration"
            ))
            .is_err());
        assert!(bindings.owned(&Action::Capture).is_empty());
        assert!(bindings
            .replace(
                &Action::Capture,
                key("F2"),
                |_| Ok(()),
                |_| panic!("must not unregister another action"),
                || Ok(())
            )
            .is_ok());
        assert_eq!(bindings.owned(&Action::Pin), [shared]);
        assert_eq!(bindings.owned(&Action::Capture), [key("F2")]);
    }

    #[test]
    fn os_conflict_keeps_old_binding_and_skips_persistence() {
        let mut bindings = Bindings(vec![(Action::Pin, key("F3"))]);
        let result = bindings.replace(
            &Action::Pin,
            key("F4"),
            |_| Err(internal("busy".into())),
            |_| panic!("old binding must remain"),
            || panic!("must not save"),
        );
        assert!(result.is_err());
        assert_eq!(bindings.owned(&Action::Pin), [key("F3")]);
    }

    #[test]
    fn write_failure_preserves_original_error_even_if_restore_fails() {
        for restore in [true, false] {
            let old = key("F1");
            let new = key("F2");
            let mut bindings = Bindings(vec![(Action::Capture, old)]);
            let mut released = Vec::new();
            let result = bindings.replace(
                &Action::Capture,
                new,
                |k| {
                    if k == old && !restore {
                        Err(internal("rollback".into()))
                    } else {
                        Ok(())
                    }
                },
                |k| {
                    released.push(k);
                    Ok(())
                },
                || Err(internal("write".into())),
            );
            assert_eq!(result.err().unwrap().message, "write");
            assert_eq!(released, [old, new]);
            assert_eq!(
                bindings.owned(&Action::Capture),
                if restore { vec![old] } else { vec![] }
            );
        }
    }

    #[test]
    fn onboarding_only_update_preserves_preferences() {
        let update: Update =
            serde_json::from_value(serde_json::json!({"onboardingCompleted":true})).unwrap();
        assert_eq!(update.onboarding_completed, Some(true));
        assert_eq!(update.save_directory, None);
        assert_eq!(update.auto_check_update, None);
        assert_eq!(update.update_mirror_url, None);
        assert_eq!(update.language, None);
        let old: Update =
            serde_json::from_value(serde_json::json!({"language":"en","saveDirectory":null}))
                .unwrap();
        assert_eq!(old.onboarding_completed, None);
        assert_eq!(old.save_directory, Some(None));
    }
    #[test]
    fn mirror_can_be_set_and_explicitly_cleared() {
        let update: Update = serde_json::from_value(serde_json::json!({
            "autoCheckUpdate": false, "updateMirrorUrl": "https://mirror.example"
        }))
        .unwrap();
        assert_eq!(update.auto_check_update, Some(false));
        assert_eq!(
            update.update_mirror_url,
            Some(Some("https://mirror.example".into()))
        );
        let clear: Update =
            serde_json::from_value(serde_json::json!({"updateMirrorUrl":null})).unwrap();
        assert_eq!(clear.update_mirror_url, Some(None));
        assert_eq!(clear.auto_check_update, None);
        assert_eq!(clear.save_directory, None);
    }
    #[test]
    fn legacy_active_model_respects_credentials_and_keyless_fallback() {
        let mut cfg = Models {
            active_translator: None,
            ..Models::default()
        };
        for (has, expected) in [(true, "deepseek"), (false, "bing")] {
            let resolved = select_active(cfg.clone(), |_| Ok(has)).ok().unwrap();
            assert_eq!(resolved.active_translator.unwrap().id, expected);
        }
        cfg.engines[0].enabled = false;
        let resolved = select_active(cfg, |_| Ok(false)).ok().unwrap();
        assert_eq!(resolved.active_translator.unwrap().id, "google");
    }
    #[test]
    fn legacy_fields_and_independent_vision_slot() {
        let old = Models {
            system_prompt: "custom".into(),
            ..Models::default()
        };
        let mut raw = serde_json::json!({"providers":[{"id":"qwen","model":"qwen-plus","baseUrl":"https://dashscope.aliyuncs.com/compatible-mode/v1"}],"activeId":"qwen","targetLanguage":"en"});
        let config = merge_config(&old, raw.clone()).ok().unwrap();
        assert_eq!(config.vision_id.as_deref(), Some("qwen"));
        assert_eq!(
            config.providers[0].vision_model.as_deref(),
            Some("qwen-vl-max")
        );
        assert_eq!(config.system_prompt, "custom");
        raw["visionId"] = serde_json::Value::Null;
        assert!(merge_config(&old, raw).ok().unwrap().vision_id.is_none());
    }
}
