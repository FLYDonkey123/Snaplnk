pub mod frames;
pub mod ipc;
pub mod platform;
mod windows;

mod config;
mod llm;
mod ocr;
use tauri::{menu::MenuBuilder, tray::TrayIconBuilder, Manager};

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
    ipc::config::setup(app.handle())?;
    windows::prewarm(app.handle())?;
    let models = app.state::<std::sync::Arc<ocr::Models>>();
    let weak = std::sync::Arc::downgrade(&models);
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            let Some(models) = weak.upgrade() else { break };
            models.release_idle();
        }
    });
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
        .manage(std::sync::Arc::new(ocr::Models::default()))
        .manage(ipc::ocr::Current::default())
        .manage(ipc::translate::Streams::default())
        .manage(ipc::capture::Capture::default())
        .manage(ipc::annotation::Controller::default())
        .manage(ipc::pins::Pins::default())
        .register_uri_scheme_protocol("snapink", |ctx, req| {
            ctx.app_handle().state::<frames::FrameStore>().respond(&req)
        })
        .invoke_handler(tauri::generate_handler![
            ipc::capture_get_monitors,
            ipc::ocr::ocr_model_status,
            ipc::ocr::ocr_model_download,
            ipc::ocr::ocr_model_cancel_download,
            ipc::ocr::ocr_model_delete,
            ipc::ocr::ocr_recognize,
            ipc::ocr::ocr_open_result,
            ipc::ocr::ocr_get_session,
            ipc::ocr::vlm_translate_image,
            ipc::ocr::llm_translate_blocks,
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
            ipc::config::autostart_set,
            ipc::config::config_get,
            ipc::config::config_save,
            ipc::config::settings_get,
            ipc::config::settings_update,
            ipc::config::shortcut_update,
            ipc::config::secret_set,
            ipc::config::secret_has,
            ipc::config::secret_delete,
            ipc::translate::llm_test_connection,
            ipc::translate::llm_translate_stream,
            ipc::translate::llm_cancel_stream
        ])
        .setup(setup)
        .run(tauri::generate_context!())
        .expect("SnapInk startup failed");
}
