pub mod frames;
pub mod ipc;
pub mod platform;
mod windows;

use ipc::types::{Action, Shortcut};
use tauri::{menu::MenuBuilder, tray::TrayIconBuilder, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let menu = MenuBuilder::new(app)
        .text("capture", "截屏")
        .text("pin", "贴图")
        .text("annotation", "屏幕批注")
        .text("translate", "截屏翻译")
        .text("ocr", "截屏识字")
        .text("input-translate", "输入翻译")
        .separator()
        .text("settings", "设置")
        .text("quit", "退出")
        .build()?;
    TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("瞬墨 · SnapInk")
        .icon(
            app.default_window_icon()
                .ok_or("missing application icon")?
                .clone(),
        )
        .on_menu_event(|app, event| windows::dispatch(app, event.id().as_ref()))
        .build(app)?;
    windows::prewarm(app.handle())?;
    for (key, label, action) in [
        ("F1", "capture", Action::Capture),
        ("F3", "pin", Action::Pin),
        ("Alt+D", "annotation", Action::Annotation),
        ("Alt+T", "translate", Action::Translate),
        ("Alt+O", "ocr", Action::Ocr),
    ] {
        let result = app
            .global_shortcut()
            .on_shortcut(key, move |app, _, event| {
                if event.state() == ShortcutState::Pressed {
                    windows::dispatch(app, label)
                }
            });
        if let Err(err) = result {
            eprintln!("Shortcut {key} unavailable: {err}");
            let _ = app.emit(
                "shortcut:conflict",
                Shortcut {
                    action,
                    accelerator: key.into(),
                },
            );
        }
    }
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|_, _, _| {}))
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .args(["--silent"])
                .build(),
        )
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(frames::FrameStore::default())
        .register_uri_scheme_protocol("snapink", |ctx, req| {
            ctx.app_handle().state::<frames::FrameStore>().respond(&req)
        })
        .invoke_handler(tauri::generate_handler![
            ipc::capture_get_monitors,
            ipc::autostart_set,
            ipc::secret_set,
            ipc::secret_has
        ])
        .setup(setup)
        .run(tauri::generate_context!())
        .expect("SnapInk startup failed");
}
