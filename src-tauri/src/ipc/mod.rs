pub mod annotation;
pub mod capture;
pub mod config;
mod images;
pub mod ocr;
pub mod pins;
pub mod translate;
pub mod types;
use crate::platform::{Native, ScreenCapturer};
use tauri::AppHandle;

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
