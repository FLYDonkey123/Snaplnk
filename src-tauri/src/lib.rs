pub mod frames;
mod github;
mod history;
pub mod ipc;
pub mod platform;
#[cfg(windows)]
pub mod runtime;
mod scroll_capture;
mod translators;
mod updater;
mod windows;

mod config;
mod llm;
mod ocr;
use tauri::{menu::MenuBuilder, tray::TrayIconBuilder, Manager};

fn install_panic_log(dir: std::path::PathBuf) {
    // Never format PanicHookInfo, its payload or a backtrace.
    std::panic::set_hook(Box::new(move |info| {
        use std::io::Write;
        let Some(site) = info.location() else { return };
        let file = std::path::Path::new(site.file())
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("unknown");
        if std::fs::create_dir_all(&dir).is_ok() {
            if let Ok(mut log) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("panic.log"))
            {
                let _ = writeln!(
                    log,
                    "{} {}:{}:{}",
                    env!("CARGO_PKG_VERSION"),
                    file,
                    site.line(),
                    site.column()
                );
            }
        }
    }));
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    windows::setup(app.handle());
    if let Ok(dir) = app.path().app_log_dir() {
        install_panic_log(dir);
    }
    app.manage(history::History::new(
        app.path().app_local_data_dir()?.join("history"),
    ));
    let history = tauri::menu::Submenu::with_id(app, "pin-history-menu", "贴图历史", true)?;
    let updates =
        tauri::menu::MenuItem::with_id(app, "check-update", "检查更新", true, None::<&str>)?;
    let menu = MenuBuilder::new(app)
        .text("capture", "截屏")
        .text("pin", "贴图")
        .item(&history)
        .text("annotation", "屏幕批注")
        .text("translate", "截屏翻译")
        .text("ocr", "截屏识字")
        .text("inputTranslate", "输入翻译")
        .text("pinClickThrough", "贴图穿透")
        .separator()
        .text("settings", "设置")
        .item(&updates)
        .text("feedback", "问题反馈 (GitHub)")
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
        .on_menu_event(|app, event| {
            windows::dispatch(app, event.id().as_ref(), ipc::capture::Trigger::Tray)
        })
        .build(app)?;
    ipc::config::setup(app.handle())?;
    ipc::updater::schedule_auto_check(app.handle(), updates);
    let first = app
        .state::<config::Store>()
        .data
        .lock()
        .is_ok_and(|d| !d.settings.settings.onboarding_completed);
    if first && !std::env::args_os().skip(1).any(|arg| arg == "--silent") {
        windows::onboarding(app.handle())?;
    }
    let models = app.state::<std::sync::Arc<ocr::Models>>();
    let weak = std::sync::Arc::downgrade(&models);
    let frames = app.state::<frames::FrameStore>().inner().clone();
    let scroll = app.state::<ipc::scroll::Sessions>().inner().clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            let Some(models) = weak.upgrade() else { break };
            models.release_idle();
            frames.release_idle(std::time::Instant::now());
            scroll.release_idle(std::time::Instant::now());
        }
    });
    Ok(())
}

pub fn run() {
    #[cfg(windows)]
    if ocr::run_if_requested() {
        return;
    }
    #[cfg(windows)]
    runtime::preflight();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|_, _, _| {}))
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .args(["--silent"])
                .build(),
        )
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(frames::FrameStore::default())
        .manage(std::sync::Arc::new(ocr::Models::default()))
        .manage(ipc::ocr::Current::default())
        .manage(ipc::bubble::CurrentBubble::default())
        .manage(ipc::translate::Streams::default())
        .manage(ipc::capture::Capture::default())
        .manage(ipc::scroll::Sessions::default())
        .manage(ipc::annotation::Controller::default())
        .manage(ipc::pins::Pins::default())
        .register_uri_scheme_protocol("snapink", |ctx, req| {
            ctx.app_handle().state::<frames::FrameStore>().respond(&req)
        })
        .invoke_handler(tauri::generate_handler![
            ipc::updater::updater_check,
            ipc::updater::updater_install,
            ipc::feedback::diagnostics_collect,
            ipc::feedback::feedback_open_issue,
            ipc::bubble::bubble_get_session,
            ipc::bubble::bubble_close,
            ipc::bubble::bubble_expand_to_translate,
            ipc::bubble::translate_get_prefill,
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
            ipc::capture::capture_get_session,
            ipc::capture::capture_present,
            ipc::capture::capture_commit,
            ipc::capture::capture_input_ack,
            ipc::capture::capture_detect_windows,
            ipc::capture::capture_detect_control_at,
            ipc::capture::capture_save_clipboard,
            ipc::capture::capture_save_file,
            ipc::capture::capture_close,
            ipc::history::history_list,
            ipc::history::history_load_frame,
            ipc::history::history_delete,
            ipc::history::history_clear,
            ipc::scroll::scroll_capture_start,
            ipc::scroll::scroll_capture_step,
            ipc::scroll::scroll_capture_finish,
            ipc::scroll::scroll_capture_cancel,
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
            ipc::config::shortcut_status,
            ipc::config::shortcut_recording,
            ipc::translate::llm_list_models,
            ipc::config::secret_set,
            ipc::config::secret_has,
            ipc::config::secret_delete,
            ipc::translate::llm_test_connection,
            ipc::translate::llm_translate_stream,
            ipc::translate::llm_cancel_stream
        ])
        .setup(setup)
        .build(tauri::generate_context!())
        .expect("SnapInk startup failed")
        .run(windows::tray_lifetime);
}
