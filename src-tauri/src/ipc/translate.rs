use super::{
    config::{effective_config, lock, saved_key},
    images::{invalid, Reply},
    internal,
    types::*,
};
use crate::{
    config::{credential_name, endpoint, valid_id, Store},
    llm::{error, Connection},
    platform::{Native, SecretStore},
    translators::TranslatorEngine,
};
use std::{collections::HashMap, sync::Mutex};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tokio::sync::oneshot;

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    #[serde(default)]
    provider_id: String,
    engine_id: Option<String>,
    app_id: Option<String>,
    region: Option<String>,
    custom_endpoint: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
    disable_thinking: Option<bool>,
    extra_body_json: Option<String>,
    api_key: Option<String>,
}
fn resolve(app: &AppHandle, input: Probe) -> Reply<(Connection, String)> {
    if !valid_id(&input.provider_id) {
        return Err(invalid("提供方 ID 无效"));
    }
    let config = lock(&app.state::<Store>())?.config.clone();
    let saved = config.find(&input.provider_id).map(|p| &p.provider);
    let base = input
        .base_url
        .as_deref()
        .or_else(|| saved.map(|p| p.base_url.as_str()))
        .ok_or_else(|| error(ErrorCode::NotFound, "未找到模型提供方"))?;
    let url = endpoint(base).map_err(invalid)?;
    let model = input
        .model
        .as_deref()
        .or_else(|| saved.map(|p| p.model.as_str()))
        .unwrap_or_default()
        .trim();
    if model.is_empty() {
        return Err(invalid("请填写模型名称或推理接入点 ID"));
    }
    let key = match input.api_key {
        Some(key) => Some(key.trim().to_owned()),
        None if saved.is_some_and(|p| {
            endpoint(&p.base_url).is_ok_and(|old| old.origin() == url.origin())
        }) =>
        {
            Native(app.clone())
                .get(&credential_name(&input.provider_id, &url))
                .map_err(internal)?
        }
        None => None,
    }
    .filter(|key| !key.is_empty());
    if key.is_none() && !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) {
        return Err(error(ErrorCode::Unauthorized, "请先配置该服务的 API Key"));
    }
    Ok((
        Connection {
            url,
            model: model.into(),
            disable: input
                .disable_thinking
                .or_else(|| saved.and_then(|p| p.disable_thinking))
                .unwrap_or(false),
            extra: crate::llm::extra(
                input
                    .extra_body_json
                    .as_deref()
                    .or_else(|| saved.and_then(|p| p.extra_body_json.as_deref())),
            )
            .map_err(invalid)?,
            key,
        },
        config.system_prompt,
    ))
}

pub(super) enum Route {
    Traditional(TranslatorEngine),
    Llm(Connection, String),
}
pub(super) fn route(app: &AppHandle, id: Option<String>) -> Reply<Route> {
    probe_route(
        app,
        Probe {
            provider_id: id.unwrap_or_default(),
            ..Default::default()
        },
        false,
    )
}
fn probe_route(app: &AppHandle, mut probe: Probe, testing: bool) -> Reply<Route> {
    let cfg = if probe.engine_id.is_none() && probe.provider_id.is_empty() {
        effective_config(app)?
    } else {
        lock(&app.state::<Store>())?.config.clone()
    };
    if let Some(id) = probe.engine_id.take() {
        probe.provider_id = id;
    }
    if probe.provider_id.is_empty() {
        probe.provider_id = cfg
            .active_translator
            .clone()
            .ok_or_else(|| invalid("请先选择翻译引擎"))?
            .id;
    }
    let id = probe
        .provider_id
        .strip_prefix("translator:")
        .unwrap_or(&probe.provider_id);
    if let Some(mut engine) = cfg.engine(id).cloned() {
        if !testing && !engine.enabled {
            return Err(invalid("翻译引擎未启用"));
        }
        if let Some(url) = probe.custom_endpoint.or(probe.base_url) {
            engine.custom_endpoint = Some(url);
        }
        if probe.app_id.is_some() {
            engine.app_id = probe.app_id;
        }
        if probe.region.is_some() {
            engine.region = probe.region;
        }
        let key = match probe.api_key {
            Some(key) if !key.trim().is_empty() => Some(key),
            _ if engine.kind.needs_key() => saved_key(app, &engine.accounts().map_err(invalid)?)?,
            _ => None,
        };
        return TranslatorEngine::new(engine, key).map(Route::Traditional);
    }
    let (connection, prompt) = resolve(app, probe)?;
    Ok(Route::Llm(connection, prompt))
}

#[tauri::command]
pub async fn llm_list_models(app: AppHandle, mut input: Probe) -> Reply<Vec<String>> {
    input.model = Some("list".into());
    input.extra_body_json = Some(String::new());
    resolve(&app, input)?.0.models().await
}

#[tauri::command]
pub async fn llm_test_connection(app: AppHandle, input: Probe) -> Reply<u32> {
    match probe_route(&app, input, true)? {
        Route::Traditional(engine) => {
            let start = std::time::Instant::now();
            engine.translate("Hello", "zh-CN").await?;
            Ok(start.elapsed().as_millis() as u32)
        }
        Route::Llm(connection, _) => connection.test().await,
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Translation {
    #[serde(flatten)]
    request: TextTranslation,
    system_prompt: Option<String>,
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cancel {
    request_id: String,
}
struct Job {
    window: String,
    cancel: Option<oneshot::Sender<()>>,
}
#[derive(Default)]
pub struct Streams(Mutex<HashMap<String, Job>>);
impl Streams {
    fn start(&self, window: &str, id: &str) -> Reply<oneshot::Receiver<()>> {
        let mut jobs = self
            .0
            .lock()
            .map_err(|_| internal("翻译状态不可用".into()))?;
        if jobs.contains_key(id) {
            return Err(error(ErrorCode::Conflict, "翻译请求 ID 已在使用"));
        }
        for job in jobs.values_mut().filter(|job| job.window == window) {
            if let Some(tx) = job.cancel.take() {
                let _ = tx.send(());
            }
        }
        let (tx, rx) = oneshot::channel();
        jobs.insert(
            id.into(),
            Job {
                window: window.into(),
                cancel: Some(tx),
            },
        );
        Ok(rx)
    }
    pub fn cancel(&self, window: &str, id: Option<&str>) {
        if let Ok(mut jobs) = self.0.lock() {
            for (key, job) in jobs.iter_mut() {
                if job.window == window && id.is_none_or(|id| id == key) {
                    if let Some(tx) = job.cancel.take() {
                        let _ = tx.send(());
                    }
                }
            }
        }
    }
    fn running(&self, id: &str) -> bool {
        self.0
            .lock()
            .is_ok_and(|jobs| jobs.get(id).is_some_and(|job| job.cancel.is_some()))
    }
    fn finish(&self, id: &str) -> bool {
        self.0
            .lock()
            .ok()
            .and_then(|mut jobs| jobs.remove(id))
            .is_some_and(|job| job.cancel.is_some())
    }
}
fn cancelled() -> IpcError {
    error(ErrorCode::Cancelled, "翻译已取消")
}
#[tauri::command]
pub async fn llm_cancel_stream(window: WebviewWindow, input: Cancel) -> Reply<()> {
    window
        .state::<Streams>()
        .cancel(window.label(), Some(&input.request_id));
    Ok(())
}
#[tauri::command]
pub async fn llm_translate_stream(
    app: AppHandle,
    window: WebviewWindow,
    input: Translation,
) -> Reply<()> {
    let TextTranslation {
        request_id,
        provider_id,
        engine_id,
        text,
        target_language,
    } = input.request;
    if !valid_id(&request_id) || text.trim().is_empty() || target_language.trim().is_empty() {
        return Err(invalid("请求 ID、原文和目标语言不能为空"));
    }
    let engine = route(&app, engine_id.or(Some(provider_id)))?;
    let cancel = app.state::<Streams>().start(window.label(), &request_id)?;
    tauri::async_runtime::spawn(async move {
        let jobs = app.state::<Streams>();
        let send = |delta: String, done: bool, error: Option<IpcError>| {
            app.emit_to(
                window.label(),
                "translation:chunk",
                StreamChunk {
                    request_id: request_id.clone(),
                    delta,
                    done,
                    error,
                },
            )
            .map_err(|_| internal("无法发送翻译结果".into()))
        };
        let translate = async {
            let push = |delta| {
                if !jobs.running(&request_id) {
                    return Err(cancelled());
                }
                send(delta, false, None)
            };
            match engine {
                Route::Traditional(e) => push(e.translate(&text, &target_language).await?),
                Route::Llm(connection, default) => {
                    connection
                        .translate(
                            &input.system_prompt.unwrap_or(default),
                            &target_language,
                            &text,
                            push,
                        )
                        .await
                }
            }
        };
        let result = tokio::select! {
            biased;
            _ = cancel => Err(cancelled()),
            result = translate => result,
        };
        let error = if jobs.finish(&request_id) {
            result.err()
        } else {
            Some(cancelled())
        };
        let _ = send(String::new(), true, error);
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn traditional_probe_and_stream_payloads() {
        let probe: Probe = serde_json::from_value(
            serde_json::json!({"providerId":"tencent","appId":"id","region":"ap-beijing"}),
        )
        .unwrap();
        assert_eq!(probe.app_id.as_deref(), Some("id"));
        assert_eq!(probe.region.as_deref(), Some("ap-beijing"));
        let stream:Translation=serde_json::from_value(serde_json::json!({"requestId":"test","engineId":"bing","text":"Hello","targetLanguage":"zh-CN"})).unwrap();
        assert_eq!(stream.request.engine_id.as_deref(), Some("bing"));
    }
    #[test]
    fn cancel_is_scoped_and_replacement_cancels_old_request() {
        let jobs = Streams::default();
        let mut first = jobs.start("translate", "a").ok().unwrap();
        let mut other = jobs.start("settings", "b").ok().unwrap();
        jobs.cancel("settings", Some("a"));
        assert!(first.try_recv().is_err());
        assert!(jobs.start("translate", "a").is_err());
        let mut next = jobs.start("translate", "c").ok().unwrap();
        assert!(first.try_recv().is_ok());
        assert!(!jobs.finish("a"));
        assert!(other.try_recv().is_err());
        jobs.cancel("translate", Some("c"));
        assert!(next.try_recv().is_ok());
        assert!(!jobs.finish("c"));
        assert!(jobs.finish("b"));
        assert!(jobs.0.lock().unwrap().is_empty());
    }
}

pub(super) fn selected_connection(
    app: &AppHandle,
    id: Option<String>,
    vision: bool,
) -> Reply<(Connection, String)> {
    let config = lock(&app.state::<Store>())?.config.clone();
    let provider_id = id
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            if vision {
                config.vision_id.clone()
            } else {
                None
            }
        })
        .or(config.active_id.clone())
        .ok_or_else(|| invalid("请先选择模型"))?;
    let provider = config
        .find(&provider_id)
        .ok_or_else(|| invalid("模型提供方不存在"))?;
    let model = if vision {
        provider
            .vision_model
            .clone()
            .filter(|s| !s.trim().is_empty())
    } else {
        None
    }
    .unwrap_or_else(|| provider.provider.model.clone());
    resolve(
        app,
        Probe {
            provider_id,
            base_url: Some(provider.provider.base_url.clone()),
            model: Some(model),
            ..Default::default()
        },
    )
}
