pub mod annotation;
pub mod capture;
mod images;
pub mod pins;
pub mod types;
use crate::platform::{Native, ScreenCapturer, SecretStore};
use tauri::AppHandle;
use tauri_plugin_autostart::ManagerExt;
use types::*;

fn internal(message: String) -> IpcError {
    IpcError {
        code: ErrorCode::Internal,
        message,
    }
}

#[tauri::command]
pub fn capture_get_monitors(app: AppHandle) -> Result<Vec<Monitor>, IpcError> {
    Native(app).monitors().map_err(internal)
}

#[tauri::command]
pub fn autostart_set(app: AppHandle, input: Switch) -> Result<(), IpcError> {
    let manager = app.autolaunch();
    if input.enabled {
        manager.enable()
    } else {
        manager.disable()
    }
    .map_err(|e| internal(e.to_string()))
}

#[tauri::command]
pub fn secret_set(app: AppHandle, input: Secret) -> Result<(), IpcError> {
    Native(app)
        .set(&input.provider_id, &input.api_key)
        .map_err(internal)
}
#[tauri::command]
pub fn secret_has(app: AppHandle, input: ProviderRef) -> Result<bool, IpcError> {
    Native(app)
        .get(&input.provider_id)
        .map(|v| v.is_some())
        .map_err(internal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn config_roundtrip() {
        let raw = json!({"providers":[{"id":"local","baseUrl":"http://localhost","model":"test"}],"activeId":null,"targetLanguage":"zh-CN"});
        let config: Config = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(serde_json::to_value(config).unwrap(), raw);
    }
    #[test]
    fn ipc_casing() {
        let change = ModeChange {
            mode: AnnotationMode::Passthrough,
        };
        assert_eq!(
            serde_json::to_value(change).unwrap(),
            json!({"mode":"passthrough"})
        );
        let input = CaptureStart {
            mode: CaptureMode::Ocr,
            monitor_id: None,
        };
        assert_eq!(
            serde_json::to_value(input).unwrap(),
            json!({"mode":"ocr","monitorId":null})
        );
    }
}
