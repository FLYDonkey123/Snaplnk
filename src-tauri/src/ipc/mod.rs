pub mod annotation;
pub mod bubble;
pub mod capture;
pub mod config;
pub mod feedback;
pub mod history;
mod images;
pub mod ocr;
pub mod pins;
pub mod scroll;
pub mod translate;
pub mod types;
pub mod updater;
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
    fn target_contract_keeps_legacy_flag_and_z_order() {
        for (kind, label, is_element, z_order) in [
            (TargetKind::Control, "control", true, 0),
            (TargetKind::Window, "window", false, 2),
        ] {
            let target = Target {
                id: "id".into(),
                title: "title".into(),
                is_element,
                kind,
                z_order,
                bounds: Rect {
                    x: -50,
                    y: 15,
                    width: 40,
                    height: 20,
                },
            };
            let raw = json!({"id":"id","title":"title","kind":label,"isElement":is_element,
                "zOrder":z_order,"bounds":{"x":-50,"y":15,"width":40,"height":20}});
            assert_eq!(serde_json::to_value(&target).unwrap(), raw);
            assert!(serde_json::from_value::<Target>(raw).unwrap() == target);
        }
    }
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
