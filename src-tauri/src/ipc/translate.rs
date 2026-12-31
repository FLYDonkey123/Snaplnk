use super::{
    config::lock,
    images::{invalid, Reply},
    internal,
    types::*,
};
use crate::{
    config::{credential_name, endpoint, valid_id, Store},
    llm::{error, Connection},
    platform::{Native, SecretStore},
};
use std::{collections::HashMap, sync::Mutex};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tokio::sync::oneshot;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    provider_id: String,
    base_url: Option<String>,
    model: Option<String>,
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
            key,
        },
        config.system_prompt,
    ))
}

#[tauri::command]
pub async fn llm_test_connection(app: AppHandle, input: Probe) -> Reply<u32> {
    let (connection, _) = resolve(&app, input)?;
    connection.test().await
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
        text,
        target_language,
    } = input.request;
    if !valid_id(&request_id) || text.trim().is_empty() || target_language.trim().is_empty() {
        return Err(invalid("请求 ID、原文和目标语言不能为空"));
    }
    let (connection, default_prompt) = resolve(
        &app,
        Probe {
            provider_id,
            base_url: None,
            model: None,
            api_key: None,
        },
    )?;
    let prompt = input.system_prompt.unwrap_or(default_prompt);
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
        let translate = connection.translate(&prompt, &target_language, &text, |delta| {
            if !jobs.running(&request_id) {
                return Err(cancelled());
            }
            send(delta, false, None)
        });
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
            api_key: None,
        },
    )
}
