use super::{
    config::nullable_string,
    images::{failure, Reply},
};
use crate::{
    config::Store,
    platform::Native,
    updater::{self, Candidate, UNCONFIGURED},
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    #[serde(deserialize_with = "request_id")]
    request_id: String,
    #[serde(default, deserialize_with = "nullable_string")]
    mirror_url: Option<Option<String>>,
}

fn request_id<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let id = String::deserialize(d)?;
    if !Uuid::try_parse(&id).is_ok_and(|v| !v.is_nil() && id.len() == 36) {
        return Err(serde::de::Error::custom("requestId 必须是有效的 UUID"));
    }
    Ok(id)
}

impl Input {
    fn internal() -> Self {
        Self {
            request_id: Uuid::new_v4().to_string(),
            mirror_url: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallInput {
    #[serde(flatten)]
    request: Input,
    expected_version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Available,
    UpToDate,
    Unconfigured,
    Error,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    status: Status,
    current_version: &'static str,
    latest_version: Option<String>,
    notes: Option<String>,
    published_at: Option<String>,
    download_url: Option<String>,
    error: Option<&'static str>,
}

type ResultOfCheck = Result<Option<Candidate>, &'static str>;

fn status<T>(result: &Result<Option<T>, &'static str>) -> Status {
    match result {
        Ok(Some(_)) => Status::Available,
        Ok(None) => Status::UpToDate,
        Err(UNCONFIGURED | crate::github::UNCONFIGURED) => Status::Unconfigured,
        Err(_) => Status::Error,
    }
}

fn response(result: ResultOfCheck) -> Check {
    let status = status(&result);
    let error = result.as_ref().err().copied();
    let update = result.ok().flatten().map(|c| c.update);
    Check {
        status,
        current_version: env!("CARGO_PKG_VERSION"),
        latest_version: update.as_ref().map(|u| u.version.clone()),
        published_at: update.as_ref().and_then(|u| u.date?.format(&Rfc3339).ok()),
        download_url: update.as_ref().map(|u| u.download_url.to_string()),
        notes: update.and_then(|u| u.body),
        error,
    }
}

async fn resolve(app: &AppHandle, input: &Input) -> ResultOfCheck {
    let mirror = match input.mirror_url.clone() {
        Some(value) => value,
        None => app
            .state::<Store>()
            .data
            .lock()
            .map_err(|_| "无法读取更新设置。")?
            .settings
            .settings
            .update_mirror_url
            .clone(),
    };
    updater::check(app, mirror.as_deref()).await
}

#[tauri::command]
pub async fn updater_check(app: AppHandle, input: Input) -> Check {
    let check = response(resolve(&app, &input).await);
    if let (Status::Error, Some(error)) = (&check.status, check.error) {
        updater::check_error(&app, &input.request_id, error);
    }
    check
}

#[tauri::command]
pub async fn updater_install(app: AppHandle, input: InstallInput) -> Reply<()> {
    updater::install(
        &app,
        &input.request.request_id,
        &input.expected_version,
        resolve(&app, &input.request),
    )
    .await
    .map_err(failure)
}

pub fn tray_check(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let check = updater_check(app.clone(), Input::internal()).await;
        let message = match check.latest_version {
            Some(expected_version) => {
                let display = expected_version.clone();
                if !tauri::async_runtime::spawn_blocking(move || Native::confirm_update(&display))
                    .await
                    .unwrap_or(false)
                {
                    return;
                }
                let input = InstallInput {
                    request: Input::internal(),
                    expected_version,
                };
                match updater_install(app, input).await {
                    Ok(()) => return,
                    Err(error) => error.message,
                }
            }
            None => check.error.unwrap_or("当前已是最新版本。").to_owned(),
        };
        let _ = tauri::async_runtime::spawn_blocking(move || Native::notice(&message)).await;
    });
}

pub fn schedule_auto_check(app: &AppHandle, menu: tauri::menu::MenuItem<tauri::Wry>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        if app
            .state::<Store>()
            .data
            .lock()
            .is_ok_and(|d| d.settings.settings.auto_check_update)
        {
            if let Some(version) = updater_check(app, Input::internal()).await.latest_version {
                let _ = menu.set_text(format!("检查更新（发现 {version}）"));
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn check_status_contract_and_friendly_failures() {
        assert_eq!(json!(status(&Ok(Some(())))), "available");
        for (result, expected) in [
            (Ok(None), "up_to_date"),
            (Err(UNCONFIGURED), "unconfigured"),
            (Err(crate::github::UNCONFIGURED), "unconfigured"),
            (Err("无法连接"), "error"),
        ] {
            let value = json!(response(result));
            assert_eq!(value["status"], expected);
            assert_eq!(value["currentVersion"], env!("CARGO_PKG_VERSION"));
            assert!(value["downloadUrl"].is_null());
            assert_eq!(value["error"].is_null(), expected == "up_to_date");
        }
    }

    #[test]
    fn mirror_omission_uses_preferences_and_null_bypasses_them() {
        let id = Input::internal().request_id;
        assert_eq!(
            serde_json::from_value::<Input>(json!({"requestId":id}))
                .unwrap()
                .mirror_url,
            None
        );
        assert_eq!(
            serde_json::from_value::<Input>(json!({"requestId":id, "mirrorUrl":null}))
                .unwrap()
                .mirror_url,
            Some(None)
        );
    }

    #[test]
    fn check_and_install_require_distinct_uuid_inputs_and_install_requires_version() {
        let check = Input::internal();
        let install = Input::internal();
        let startup = Input::internal();
        assert_ne!(check.request_id, install.request_id);
        assert_ne!(startup.request_id, install.request_id);
        assert_ne!(startup.request_id, check.request_id);
        for bad in [
            json!({}),
            json!({"requestId":"invalid"}),
            json!({"requestId":Uuid::nil().to_string()}),
        ] {
            assert!(serde_json::from_value::<Input>(bad.clone()).is_err());
            let mut with_version = bad;
            with_version["expectedVersion"] = "0.3.0".into();
            assert!(serde_json::from_value::<InstallInput>(with_version).is_err());
        }
        assert!(
            serde_json::from_value::<InstallInput>(json!({"requestId":check.request_id})).is_err()
        );
        let input = serde_json::from_value::<InstallInput>(json!({
            "requestId":install.request_id, "expectedVersion":"0.3.0", "mirrorUrl":null
        }))
        .unwrap();
        assert_eq!(input.request.request_id, install.request_id);
        assert_eq!(input.request.mirror_url, Some(None));
        assert_eq!(input.expected_version, "0.3.0");
    }
}
