use crate::ipc::{
    capture, pins,
    types::{CaptureMode, CaptureStart},
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

const POOL: [&str; 5] = [
    "capture",
    "annotation",
    "annotation-toolbar",
    "translate",
    "settings",
];

fn obtain(app: &AppHandle, label: &str) -> tauri::Result<WebviewWindow> {
    if let Some(window) = app.get_webview_window(label) {
        return Ok(window);
    }
    let overlay = matches!(
        label,
        "capture" | "annotation" | "annotation-toolbar" | "pin"
    );
    let window = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App(format!("index.html#{label}").into()),
    )
    .visible(false)
    .decorations(label != "capture")
    .shadow(label != "capture")
    .resizable(label != "capture")
    .focused(false)
    .title("瞬墨 · SnapInk")
    .inner_size(640., 400.)
    .skip_taskbar(overlay)
    .always_on_top(overlay)
    .build()?;
    let handle = app.clone();
    let id = label.to_owned();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            if id == "capture" {
                let app = handle.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let _ = capture::close(&app, None);
                });
                return;
            }
            if let Some(w) = handle.get_webview_window(&id) {
                let _ = w.hide();
            }
            if matches!(id.as_str(), "annotation" | "annotation-toolbar") {
                for name in ["annotation", "annotation-toolbar"] {
                    if let Some(w) = handle.get_webview_window(name) {
                        let _ = w.hide();
                    }
                }
            }
        }
    });
    Ok(window)
}
pub fn prewarm(app: &AppHandle) -> tauri::Result<()> {
    for label in POOL {
        obtain(app, label)?;
    }
    Ok(())
}

pub fn dispatch(app: &AppHandle, action: &str) {
    if matches!(action, "capture" | "pin" | "translate" | "ocr") || action.starts_with("pin-") {
        let app = app.clone();
        let action = action.to_owned();
        tauri::async_runtime::spawn_blocking(move || {
            let result = match action.as_str() {
                "pin" => pins::toggle(&app).map(|_| ()),
                id if id.starts_with("pin-") => pins::recall(&app, &id[4..]),
                other => {
                    let mode = match other {
                        "translate" => CaptureMode::Translate,
                        "ocr" => CaptureMode::Ocr,
                        _ => CaptureMode::Capture,
                    };
                    capture::start(
                        &app,
                        CaptureStart {
                            mode,
                            monitor_id: None,
                        },
                    )
                    .map(|_| ())
                }
            };
            if let Err(e) = result {
                eprintln!("{action}: {}", e.message);
            }
        });
        return;
    }
    if let Err(error) = activate(app, action) {
        eprintln!("{action}: {error}")
    }
}

fn activate(app: &AppHandle, action: &str) -> tauri::Result<()> {
    let label = match action {
        "quit" => {
            app.exit(0);
            return Ok(());
        }
        "input-translate" => "translate",
        "annotation" | "settings" => action,
        _ => return Ok(()),
    };
    let window = obtain(app, label)?;
    if label == "annotation" {
        let toolbar = obtain(app, "annotation-toolbar")?;
        if window.is_visible()? {
            toolbar.hide()?;
            return window.hide();
        }
        toolbar.show()?;
    }
    window.show()?;
    window.unminimize()?;
    window.set_focus()
}
