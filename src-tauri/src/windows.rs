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
        "capture" | "pin" | "annotation" | "translate" | "ocr" | "settings" => action,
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
