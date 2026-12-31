pub mod frames;
pub mod ipc;
pub mod platform;
mod windows;

use ipc::types::{Action, Shortcut};
use tauri::{menu::MenuBuilder, tray::TrayIconBuilder, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let history = tauri::menu::Submenu::with_id(app, "pin-history-menu", "贴图历史", true)?;
    let menu = MenuBuilder::new(app)
        .text("capture", "截屏")
        .text("pin", "贴图")
        .item(&history)
        .text("annotation", "屏幕批注")
        .text("translate", "截屏翻译")
        .text("ocr", "截屏识字")
        .text("input-translate", "输入翻译")
        .separator()
        .text("settings", "设置")
        .text("quit", "退出")
        .build()?;
    app.manage(history);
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
        .manage(ipc::capture::Capture::default())
        .manage(ipc::annotation::Controller::default())
        .manage(ipc::pins::Pins::default())
        .register_uri_scheme_protocol("snapink", |ctx, req| {
            ctx.app_handle().state::<frames::FrameStore>().respond(&req)
        })
        .invoke_handler(tauri::generate_handler![
            ipc::capture_get_monitors,
            ipc::annotation::annotation_toggle,
            ipc::annotation::annotation_get_state,
            ipc::annotation::annotation_set_mode,
            ipc::annotation::annotation_dispatch_action,
            ipc::annotation::annotation_resize_toolbar,
            ipc::annotation::annotation_capture_with_ink,
            ipc::capture::capture_start,
            ipc::capture::capture_detect_windows,
            ipc::capture::capture_save_clipboard,
            ipc::capture::capture_save_file,
            ipc::capture::capture_close,
            ipc::pins::pin_create,
            ipc::pins::pin_set_opacity,
            ipc::pins::pin_set_click_through,
            ipc::pins::pin_close,
            ipc::pins::pin_toggle_all,
            ipc::autostart_set,
            ipc::secret_set,
            ipc::secret_has
        ])
        .setup(setup)
        .run(tauri::generate_context!())
        .expect("SnapInk startup failed");
}
