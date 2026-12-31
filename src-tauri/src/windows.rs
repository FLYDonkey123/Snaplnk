use crate::ipc::{
    annotation, capture, pins,
    types::{CaptureMode, CaptureStart},
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

const POOL: [&str; 6] = [
    "ocr",
    "capture",
    "annotation",
    "annotation-toolbar",
    "translate",
    "settings",
];

pub(crate) fn obtain(app: &AppHandle, label: &str) -> tauri::Result<WebviewWindow> {
    if let Some(window) = app.get_webview_window(label) {
        return Ok(window);
    }
    let overlay = matches!(
        label,
        "capture" | "annotation" | "annotation-toolbar" | "pin"
    );
    let ink = matches!(label, "annotation" | "annotation-toolbar");
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App(format!("index.html#{label}").into()),
    )
    .visible(false)
    .decorations(!overlay)
    .shadow(!overlay)
    .resizable(!overlay)
    .focusable(label != "annotation-toolbar")
    .focused(false)
    .title("瞬墨 · SnapInk")
    .inner_size(
        if matches!(label, "settings" | "ocr") {
            960.
        } else {
            640.
        },
        if matches!(label, "settings" | "ocr") {
            720.
        } else if label == "translate" {
            540.
        } else {
            400.
        },
    )
    .skip_taskbar(overlay)
    .always_on_top(overlay);
    #[cfg(windows)]
    let builder = if label == "annotation-toolbar" {
        builder
            .transparent(true)
            .owner(&obtain(app, "annotation")?)?
    } else {
        builder.transparent(ink)
    };
    let window = builder.build()?;
    let handle = app.clone();
    let id = label.to_owned();
    window.on_window_event(move |event| {
        if id == "ocr"
            && matches!(
                event,
                WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
            )
        {
            crate::ipc::ocr::release(&handle)
        }
        if id == "translate"
            && matches!(
                event,
                WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
            )
        {
            if let Some(streams) = handle.try_state::<crate::ipc::translate::Streams>() {
                streams.cancel(&id, None);
            }
        }
        if ink
            && matches!(
                event,
                WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
            )
        {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
            }
            let app = handle.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = annotation::stop(&app);
            });
            return;
        }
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
    if matches!(
        action,
        "capture" | "pin" | "translate" | "ocr" | "annotation"
    ) || action.starts_with("pin-")
    {
        let app = app.clone();
        let action = action.to_owned();
        tauri::async_runtime::spawn_blocking(move || {
            let result = match action.as_str() {
                "annotation" => annotation::toggle(&app).map(|_| ()),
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
        "settings" => action,
        _ => return Ok(()),
    };
    let window = obtain(app, label)?;
    window.show()?;
    window.unminimize()?;
    window.set_focus()?;
    window.as_ref().set_focus()
}
