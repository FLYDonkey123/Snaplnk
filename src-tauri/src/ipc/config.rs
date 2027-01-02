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
        let orders_changed = next.config.capture_tool_order != data.config.capture_tool_order
            || next.config.annotation_tool_order != data.config.annotation_tool_order;
        let opacity_changed = next.config.bubble_opacity != data.config.bubble_opacity;
        save(&store, &mut data, next)?;
        if orders_changed {
            let _ = app.emit(
                "toolbar-order",
                serde_json::json!({
                    "captureToolOrder": data.config.capture_tool_order,
                    "annotationToolOrder": data.config.annotation_tool_order,
                }),
            );
        }
        if opacity_changed {
            let _ = app.emit("bubble-opacity", data.config.bubble_opacity);
        }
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
    // Independent preferences never carry stale provider drafts.
    if let Some(fields) = input.as_object().filter(|fields| {
        !fields.is_empty()
            && fields.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "bubbleOpacity" | "captureToolOrder" | "annotationToolOrder"
                )
            })
    }) {
        let mut raw = serde_json::to_value(old).map_err(|_| invalid("配置格式无效"))?;
        for (key, value) in fields {
            raw[key] = value.clone();
        }
        let mut next: Models = serde_json::from_value(raw).map_err(|_| invalid("配置格式无效"))?;
        next.normalize();
        return Ok(next);
    }
    let mut next: Models =
        serde_json::from_value(input.clone()).map_err(|_| invalid("模型配置格式无效"))?;
    if input.get("captureToolOrder").is_none() {
        next.capture_tool_order.clone_from(&old.capture_tool_order);
    }
    if input.get("annotationToolOrder").is_none() {
        next.annotation_tool_order
            .clone_from(&old.annotation_tool_order);
    }
    if input.get("bubbleOpacity").is_none() {
        next.bubble_opacity = old.bubble_opacity;
    }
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
        if let Some(previous) = old.find(&item.provider.id) {
            if raw.get("disableThinking").is_none() {
                item.provider.disable_thinking = previous.provider.disable_thinking;
            }
            if raw.get("extraBodyJson").is_none() {
                item.provider
                    .extra_body_json
                    .clone_from(&previous.provider.extra_body_json);
            }
        }
        if raw.get("visionModel").is_none() && raw.get("vlmModel").is_none() {
            item.vision_model = old
                .find(&item.provider.id)
                .and_then(|entry| entry.vision_model.clone());
        }
    }
    next.normalize();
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
    if let Ok(value) = enabled(&app) {
        general.settings.autostart = value;
    }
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
    if let Ok(value) = enabled(&app) {
        next.settings.settings.autostart = value;
    }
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
    let key: Key = s
        .accelerator
        .trim()
        .parse()
        .map_err(|_| invalid("快捷键格式无效"))?;
    let name = format!("{:?}", key.key);
    let function = name
        .strip_prefix('F')
        .and_then(|n| n.parse::<u8>().ok())
        .is_some_and(|n| (1..=24).contains(&n));
    if (key.mods.is_empty() && !function) || name == "NumpadEqual" {
        return Err(invalid("请使用 F1–F24 或支持的组合键"));
    }
    if key == "Ctrl+C".parse::<Key>().unwrap() {
        return Err(invalid("Ctrl+C 为划词取词保留，请更换组合键"));
    }
    Ok(key)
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
    let epoch = EPOCH.load(Ordering::SeqCst);
    app.global_shortcut()
        .on_shortcut(key, move |app, _, event| {
            if event.state() == ShortcutState::Pressed && accepts(epoch) {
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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
static PAUSED: AtomicBool = AtomicBool::new(false);
static EPOCH: AtomicU64 = AtomicU64::new(0);
fn accepts(epoch: u64) -> bool {
    !PAUSED.load(Ordering::SeqCst) && epoch == EPOCH.load(Ordering::SeqCst)
}
#[derive(Default)]
struct Registry {
    bindings: Bindings,
    rollback: Vec<Action>,
}
type ActiveBindings = std::sync::Mutex<Registry>;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BindingStatus {
    #[serde(flatten)]
    shortcut: Shortcut,
    bound: bool,
    actual: Vec<String>,
    error: Option<&'static str>,
}

fn snapshot(keys: &[Shortcut], registry: &Registry, paused: bool) -> Vec<BindingStatus> {
    keys.iter()
        .map(|s| {
            let owned = registry.bindings.owned(&s.action);
            let key = parse_key(s);
            let bound = key.as_ref().is_ok_and(|k| owned.contains(k));
            let error = if registry.rollback.contains(&s.action) {
                Some("rollbackFailed")
            } else if bound {
                None
            } else if let Ok(k) = key {
                if reserved(keys, &s.action, k) {
                    Some("duplicate")
                } else if paused {
                    Some("paused")
                } else {
                    Some("systemOccupied")
                }
            } else if s.accelerator.parse::<Key>().ok() == "Ctrl+C".parse::<Key>().ok() {
                Some("reserved")
            } else {
                Some("invalid")
            };
            BindingStatus {
                shortcut: s.clone(),
                bound,
                actual: owned.iter().map(ToString::to_string).collect(),
                error,
            }
        })
        .collect()
}

#[tauri::command]
pub async fn shortcut_status(app: AppHandle) -> Reply<Vec<BindingStatus>> {
    let store = app.state::<Store>();
    let data = lock(&store)?;
    let state = app.state::<ActiveBindings>();
    let registry = state
        .lock()
        .map_err(|_| internal("无法读取热键状态".into()))?;
    Ok(snapshot(
        &data.settings.settings.shortcuts,
        &registry,
        PAUSED.load(Ordering::SeqCst),
    ))
}

fn unregister(app: &AppHandle, k: Key) -> Reply<()> {
    app.global_shortcut()
        .unregister(k)
        .map_err(|_| internal("无法释放快捷键".into()))
}
pub(crate) fn recording(app: &AppHandle, pause: bool) -> Reply<()> {
    let store = app.state::<Store>();
    let data = lock(&store)?;
    let state = app.state::<ActiveBindings>();
    let mut registry = state
        .lock()
        .map_err(|_| internal("无法读取热键状态".into()))?;
    if PAUSED.load(Ordering::SeqCst) == pause {
        return Ok(());
    }
    if pause {
        PAUSED.store(true, Ordering::SeqCst);
        for (_, k) in registry.bindings.0.clone() {
            if let Err(e) = registry.bindings.release(k, &mut |k| unregister(app, k)) {
                restore_keys(app, &mut registry, &data.settings.settings.shortcuts);
                return Err(e);
            }
        }
        EPOCH.fetch_add(1, Ordering::SeqCst);
    } else {
        restore_keys(app, &mut registry, &data.settings.settings.shortcuts);
    }
    Ok(())
}
fn restore_keys(app: &AppHandle, registry: &mut Registry, keys: &[Shortcut]) {
    for s in keys {
        if let Ok(k) = parse_key(s) {
            if !registry.bindings.0.iter().any(|(_, old)| *old == k) {
                let _ = registry
                    .bindings
                    .bind(&s.action, k, &mut |key| register(app, &s.action, key));
            }
        }
    }
    registry.rollback.retain(|action| {
        !keys.iter().any(|s| {
            s.action == *action
                && parse_key(s).is_ok_and(|k| registry.bindings.owned(action) == [k])
        })
    });
    PAUSED.store(false, Ordering::SeqCst);
}
#[tauri::command]
pub async fn shortcut_recording(app: AppHandle, input: Switch) -> Reply<()> {
    recording(&app, input.enabled)
}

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
        .bindings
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
    app.manage(ActiveBindings::new(Registry {
        bindings,
        ..Default::default()
    }));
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
        return Err(invalid("与 SnapInk 其他功能快捷键重复"));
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
    let mut registry = state
        .lock()
        .map_err(|_| internal("无法读取热键状态".into()))?;
    if PAUSED.load(Ordering::SeqCst) {
        return Err(invalid("请先结束录入"));
    }
    let bindings = &mut registry.bindings;
    if bindings.owned(&input.action) == [key] && parse_key(slot).ok() == Some(key) {
        return Ok(());
    }
    let action = input.action.clone();
    *slot = input;

    let before = bindings.owned(&action);
    let change = bindings.replace(
        &action,
        key,
        |k| register(&app, &action, k),
        |k| unregister(&app, k),
        || save(&store, &mut data, next),
    );
    if let Err(e) = change {
        if bindings.owned(&action) != before {
            registry.rollback.push(action);
            return Err(internal(format!("{}，回滚失败，请查看实际绑定", e.message)));
        }
        return Err(e);
    }
    registry.rollback.retain(|a| a != &action);
    let result = data.settings.clone();
    drop(registry);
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
    fn status_distinguishes_invalid_reserved_duplicate_and_rollback() {
        let mut keys = General::default().settings.shortcuts;
        keys[1].accelerator = "F1".into();
        keys[2].accelerator = "Ctrl+C".into();
        keys[3].accelerator = "A".into();
        let mut reg = Registry::default();
        reg.bindings.0.push((Action::Capture, key("F1")));
        reg.rollback.push(Action::Ocr);
        let rows = snapshot(&keys, &reg, false);
        assert!(rows[0].bound);
        assert_eq!(rows[1].error, Some("duplicate"));
        assert_eq!(rows[2].error, Some("reserved"));
        assert_eq!(rows[3].error, Some("invalid"));
        assert_eq!(rows[4].error, Some("rollbackFailed"));
        assert_eq!(rows[5].error, Some("systemOccupied"));
        assert!(!accepts(u64::MAX));
    }
    #[test]
    fn old_client_preserves_thinking_and_custom_json() {
        let mut old = Models::default();
        let mut input = serde_json::to_value(&old).unwrap();
        let p = &mut old.providers[0].provider;
        p.disable_thinking = Some(true);
        p.extra_body_json = Some("{}".into());
        assert!(
            merge_config(&old, input.clone()).ok().unwrap().providers[0].provider
                == old.providers[0].provider
        );
        input["providers"][0]["extraBodyJson"] = "[]".into();
        assert!(merge_config(&old, input).is_err());
    }
    #[test]
    fn aliases_and_opacity_migrate_only_on_official_host() {
        let mut old = Models::default();
        assert_eq!(old.bubble_opacity, 100);
        old.bubble_opacity = 68;
        let mut raw = serde_json::to_value(&old).unwrap();
        raw.as_object_mut().unwrap().remove("bubbleOpacity");
        assert_eq!(
            serde_json::from_value::<Models>(raw.clone())
                .unwrap()
                .bubble_opacity,
            100
        );
        for alias in ["deepseek-chat", "deepseek-reasoner", "deepseek-v4-flash"] {
            raw["providers"][0]["model"] = alias.into();
            raw["providers"][1]["model"] = alias.into();
            let next = merge_config(&old, raw.clone()).ok().unwrap();
            assert_eq!(next.providers[0].provider.model, "deepseek-flash");
            assert_eq!(next.providers[1].provider.model, alias);
            assert_eq!(next.bubble_opacity, 68);
        }
        let partial = merge_config(&old, serde_json::json!({"bubbleOpacity":75}))
            .ok()
            .unwrap();
        assert_eq!(partial.bubble_opacity, 75);
        assert_eq!(partial.providers.len(), old.providers.len());
        raw["bubbleOpacity"] = 12.into();
        assert_eq!(merge_config(&old, raw).ok().unwrap().bubble_opacity, 40);
    }
    #[test]
    fn independent_toolbar_orders_migrate_and_round_trip() {
        let old = Models::default();
        let mut legacy = serde_json::to_value(&old).unwrap();
        for key in ["captureToolOrder", "annotationToolOrder", "bubbleOpacity"] {
            legacy.as_object_mut().unwrap().remove(key);
        }
        let default: Models = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(default.capture_tool_order.len(), 14);
        assert_eq!(default.annotation_tool_order.len(), 10);
        let first = merge_config(
            &old,
            serde_json::json!({"captureToolOrder":["laser","laser",null,1,"bad","pen"]}),
        )
        .ok()
        .unwrap();
        let patch = serde_json::json!({"annotationToolOrder":["blur","eraser","eraser"],"bubbleOpacity":78});
        let second = merge_config(&first, patch).ok().unwrap();
        let saved = merge_config(&second, legacy).ok().unwrap();
        assert_eq!(
            saved.capture_tool_order,
            [
                "laser",
                "pen",
                "select",
                "rect",
                "ellipse",
                "line",
                "arrow",
                "highlighter",
                "text",
                "mosaic",
                "blur",
                "spotlight",
                "step",
                "eraser"
            ]
        );
        assert_eq!(
            saved.annotation_tool_order,
            [
                "eraser",
                "select",
                "pen",
                "laser",
                "highlighter",
                "rect",
                "ellipse",
                "line",
                "arrow",
                "text"
            ]
        );
        assert_eq!(saved.bubble_opacity, 78);
        let reset = merge_config(&saved, serde_json::json!({"annotationToolOrder":"laser"}))
            .ok()
            .unwrap();
        assert_eq!(reset.annotation_tool_order, default.annotation_tool_order);
        assert_eq!(reset.capture_tool_order, saved.capture_tool_order);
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
