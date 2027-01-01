use crate::ipc::{
    annotation, bubble, capture, pins,
    types::{CaptureMode, CaptureStart},
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use std::{
    collections::HashMap,
    sync::{Condvar, Mutex},
    time::Duration,
};

const IDLE: Duration = Duration::from_secs(15);
#[derive(Default)]
struct Idle {
    next: u64,
    pending: HashMap<String, u64>,
    live: HashMap<String, u64>,
    closing: HashMap<String, u64>,
}
impl Idle {
    fn created(&mut self, label: &str) -> u64 {
        self.cancel(label);
        self.next = self.next.wrapping_add(1);
        self.live.insert(label.into(), self.next);
        self.next
    }
    fn destroyed(&mut self, label: &str, instance: u64) -> bool {
        if self.live.get(label) != Some(&instance) {
            return false;
        }
        self.live.remove(label);
        self.closing.remove(label);
        self.cancel(label);
        true
    }
    fn blocked(&self, label: &str) -> bool {
        self.closing.contains_key(label)
            || (label == "annotation" && self.closing.contains_key("annotation-toolbar"))
    }
    fn begin(&mut self, label: &str, ticket: u64, windows: &[(&str, bool)]) -> bool {
        if self.blocked(label)
            || windows.is_empty()
            || windows
                .iter()
                .any(|(id, hidden)| !*hidden || !self.live.contains_key(*id))
            || !self.expire(label, ticket)
        {
            return false;
        }
        for &(id, _) in windows {
            self.closing.insert(id.to_owned(), self.live[id]);
        }
        true
    }
    fn schedule(&mut self, label: &str) -> u64 {
        self.next = self.next.wrapping_add(1);
        self.pending.insert(label.into(), self.next);
        self.next
    }
    fn prepare(&mut self, label: &str) {
        // OCR validates the originating capture later on the UI thread.
        // Keep its prior hidden-window deadline until the actual obtain.
        if label != "ocr" {
            self.cancel(label);
        }
    }
    fn cancel(&mut self, label: &str) {
        self.pending.remove(label);
    }
    fn expire(&mut self, label: &str, ticket: u64) -> bool {
        if self.pending.get(label) != Some(&ticket) {
            return false;
        }
        self.cancel(label);
        true
    }
}
#[derive(Default)]
struct Timers(Mutex<Idle>, Condvar);
fn timers(app: &AppHandle) -> &Timers {
    app.state::<Timers>().inner()
}
// Only call on worker threads. The UI loop must remain free to deliver Destroyed.
pub(crate) fn before_open(app: &AppHandle, label: &str) -> bool {
    wait_until_available(timers(app), label, Duration::from_secs(5))
}
fn wait_until_available(state: &Timers, label: &str, limit: Duration) -> bool {
    let Ok(mut idle) = state.0.lock() else {
        return false;
    };
    idle.prepare(label);
    let Ok((idle, _)) = state
        .1
        .wait_timeout_while(idle, limit, |i| i.blocked(label))
    else {
        return false;
    };
    !idle.blocked(label)
}
pub(crate) fn instance(app: &AppHandle, label: &str) -> Option<u64> {
    timers(app).0.lock().ok()?.live.get(label).copied()
}
pub(crate) fn destroy_hidden(app: &AppHandle, label: &str, ticket: u64, labels: &[&str]) {
    let state = timers(app);
    // Never query a native handle whose destruction has already been queued.
    // Revalidate after is_visible(), as a worker can cancel the ticket meanwhile.
    if !state
        .0
        .lock()
        .is_ok_and(|idle| !idle.blocked(label) && idle.pending.get(label) == Some(&ticket))
    {
        return;
    }
    let windows: Vec<_> = labels
        .iter()
        .filter_map(|id| app.get_webview_window(id))
        .collect();
    let visibility: Vec<_> = windows
        .iter()
        .map(|w| (w.label(), matches!(w.is_visible(), Ok(false))))
        .collect();
    if !state
        .0
        .lock()
        .is_ok_and(|mut idle| idle.begin(label, ticket, &visibility))
    {
        return;
    }
    for w in windows {
        if w.destroy().is_err() {
            if let Ok(mut idle) = state.0.lock() {
                idle.closing.remove(w.label());
            }
            state.1.notify_all();
        }
    }
}
pub(crate) fn retry_capture(app: &AppHandle, ticket: u64) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if timers(&handle)
                .0
                .lock()
                .is_ok_and(|i| i.pending.get("capture") == Some(&ticket))
            {
                capture::destroy_idle(&handle, ticket);
            }
        });
    });
}

pub(crate) fn hidden(app: &AppHandle, label: &'static str) {
    let _ = schedule_hidden(app, label);
}
pub(crate) fn schedule_hidden(app: &AppHandle, label: &'static str) -> u64 {
    let ticket = timers(app)
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .schedule(label);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(IDLE).await;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if label == "capture" {
                capture::destroy_idle(&handle, ticket);
            } else if label == "annotation" {
                annotation::destroy_idle(&handle, ticket);
            } else {
                destroy_hidden(&handle, label, ticket, &[label]);
            }
        });
    });
    ticket
}

pub(crate) fn disarm_hidden(app: &AppHandle, label: &str, ticket: u64) {
    timers(app)
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .expire(label, ticket);
}

pub(crate) fn obtain(app: &AppHandle, label: &str) -> tauri::Result<WebviewWindow> {
    obtain_page(app, label, "")
}
fn obtain_page(app: &AppHandle, label: &str, query: &str) -> tauri::Result<WebviewWindow> {
    if let Ok(mut idle) = timers(app).0.lock() {
        if idle.blocked(label) {
            return Err(std::io::Error::other("窗口正在释放").into());
        }
        idle.cancel(label);
    }
    if let Some(window) = app.get_webview_window(label) {
        return Ok(window);
    }
    let overlay = matches!(
        label,
        "capture" | "annotation" | "annotation-toolbar" | "pin" | "bubble"
    );
    let ink = matches!(label, "annotation" | "annotation-toolbar");
    let (width, height) = match label {
        "settings" | "ocr" => (960., 720.),
        "translate" => (640., 540.),
        "bubble" => crate::platform::BUBBLE_SIZE,
        _ => (640., 400.),
    };
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App(format!("index.html#{label}{query}").into()),
    )
    .visible(false)
    .decorations(!overlay)
    .shadow(!overlay)
    .resizable(!overlay)
    .focusable(label != "annotation-toolbar")
    .focused(false)
    .title("瞬墨 · SnapInk")
    .inner_size(width, height)
    .skip_taskbar(overlay)
    .always_on_top(overlay);
    #[cfg(windows)]
    let builder = if label == "annotation-toolbar" {
        builder
            .transparent(true)
            .owner(&obtain(app, "annotation")?)?
    } else {
        builder.transparent(ink || label == "bubble")
    };
    let window = builder.build()?;
    let handle = app.clone();
    let id = label.to_owned();
    let generation = timers(app)
        .0
        .lock()
        .map_err(|_| std::io::Error::other("窗口状态不可用"))?
        .created(label);
    window.on_window_event(move |event| {
        if id == "settings"
            && matches!(
                event,
                WindowEvent::Destroyed
                    | WindowEvent::CloseRequested { .. }
                    | WindowEvent::Focused(false)
            )
        {
            let app = handle.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = crate::ipc::config::recording(&app, false);
            });
        }
        if matches!(event, WindowEvent::Destroyed) {
            let state = timers(&handle);
            if !state
                .0
                .lock()
                .is_ok_and(|mut idle| idle.destroyed(&id, generation))
            {
                return;
            }
            state.1.notify_all();
        } else if matches!(event, WindowEvent::CloseRequested { .. })
            && instance(&handle, &id) != Some(generation)
        {
            return;
        }

        if id == "ocr"
            && matches!(
                event,
                WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
            )
        {
            crate::ipc::ocr::release(&handle, generation)
        }
        if id == "capture" && matches!(event, WindowEvent::Destroyed) {
            let app = handle.clone();
            tauri::async_runtime::spawn_blocking(move || {
                capture::release_destroyed(&app, generation)
            });
        }
        if matches!(id.as_str(), "bubble" | "translate")
            && matches!(
                event,
                WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
            )
        {
            bubble::release(&handle, &id, generation);
        }
        if ink && matches!(event, WindowEvent::CloseRequested { .. }) {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
            }
            let app = handle.clone();
            let id = id.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = annotation::stop(&app, &id, generation);
            });
            return;
        }
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            if id == "capture" {
                capture::close_window(&handle, generation);
                return;
            }
            if let Some(w) = handle.get_webview_window(&id) {
                if w.hide().is_ok() {
                    match id.as_str() {
                        "ocr" => hidden(&handle, "ocr"),
                        "translate" => hidden(&handle, "translate"),
                        "bubble" => hidden(&handle, "bubble"),
                        "settings" => hidden(&handle, "settings"),
                        _ => {}
                    }
                }
            }
        }
    });
    Ok(window)
}
pub fn setup(app: &AppHandle) {
    app.manage(Timers::default());
}

// Tauri requests an implicit exit when the last native window goes away.
// Explicit tray quit, restart and updater exits carry a code and must remain effective.
pub(crate) fn tray_lifetime(_: &AppHandle, event: tauri::RunEvent) {
    if let tauri::RunEvent::ExitRequested {
        code: None, api, ..
    } = event
    {
        api.prevent_exit();
    }
}

pub(crate) fn dispatch(app: &AppHandle, action: &str, trigger: capture::Trigger) {
    let started = std::time::Instant::now();
    if action == "check-update" {
        crate::ipc::updater::tray_check(app.clone());
        return;
    }
    if action == "feedback" {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = crate::ipc::feedback::feedback_open_issue(app, None).await {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    crate::platform::Native::notice(&e.message);
                })
                .await;
            }
        });
        return;
    }
    if action == "selectionTranslate" {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = bubble::trigger(app).await {
                eprintln!("selectionTranslate: {}", e.message);
            }
        });
        return;
    }
    if matches!(
        action,
        "capture" | "pin" | "pinClickThrough" | "translate" | "ocr" | "annotation"
    ) || action.starts_with("pin-")
    {
        let app = app.clone();
        let mode = match action {
            "translate" => Some(CaptureMode::Translate),
            "ocr" => Some(CaptureMode::Ocr),
            "capture" => Some(CaptureMode::Capture),
            _ => None,
        };
        let request = if let Some(mode) = mode {
            let Some(sequence) = app.state::<capture::Capture>().request(&mode, trigger) else {
                return;
            };
            Some((mode, sequence))
        } else {
            None
        };
        let action = action.to_owned();
        tauri::async_runtime::spawn_blocking(move || {
            let result = match action.as_str() {
                "annotation" => annotation::toggle(&app).map(|_| ()),
                "pinClickThrough" => pins::toggle_click_through(&app),
                "pin" => pins::toggle(&app).map(|_| ()),
                id if id.starts_with("pin-") => pins::recall(&app, &id[4..]),
                _ => {
                    let Some((mode, sequence)) = request else {
                        return;
                    };
                    capture::start_at(
                        &app,
                        CaptureStart {
                            mode,
                            monitor_id: None,
                        },
                        started,
                        sequence,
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
    if matches!(action, "inputTranslate" | "settings") {
        let app = app.clone();
        let action = action.to_owned();
        tauri::async_runtime::spawn_blocking(move || {
            let label = if action == "settings" {
                "settings"
            } else {
                "translate"
            };
            if before_open(&app, label) {
                activate_main(&app, &action);
            }
        });
        return;
    }
    activate_main(app, action);
}
fn activate_main(app: &AppHandle, action: &str) {
    let handle = app.clone();
    let action = action.to_string();
    let _ = app.run_on_main_thread(move || {
        if activate(&handle, &action).is_err() {
            eprintln!("SnapInk: 无法打开窗口");
        }
    });
}

fn activate(app: &AppHandle, action: &str) -> tauri::Result<()> {
    let label = match action {
        "quit" => {
            app.exit(0);
            return Ok(());
        }
        "inputTranslate" => "translate",
        "settings" => action,
        _ => return Ok(()),
    };
    show(obtain(app, label)?)
}
pub fn onboarding(app: &AppHandle) -> tauri::Result<()> {
    show(obtain_page(app, "settings", "?onboarding=1")?)
}
pub(crate) fn show(window: WebviewWindow) -> tauri::Result<()> {
    window.show()?;
    window.unminimize()?;
    window.set_focus()?;
    window.as_ref().set_focus()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    #[ignore = "requires Windows and WebView2, uses only hidden windows"]
    fn hidden_bubble_lifecycle() {
        use crate::platform::{Native, OverlayController};
        use std::sync::mpsc;
        let app = tauri::Builder::default()
            .any_thread()
            .manage(bubble::CurrentBubble::default())
            .manage(std::sync::Arc::new(crate::ocr::Models::default()))
            .setup(|app| {
                setup(app.handle());
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let (tx, rx) = mpsc::channel();
                    let worker = handle.clone();
                    let task = move || {
                        let app = &worker;
                        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            assert!(app.webview_windows().is_empty());
                            assert!(instance(app, "bubble").is_none());
                            let window = obtain(app, "bubble").unwrap();
                            let first = instance(app, "bubble").unwrap();
                            let rect = Native(app.clone()).place_bubble(&window).unwrap();
                            let size = window.inner_size().unwrap();
                            let pos = window.outer_position().unwrap();
                            assert_eq!((pos.x, pos.y), (rect.x, rect.y));
                            assert_eq!((size.width, size.height), (rect.width, rect.height));
                            assert!(!window.is_visible().unwrap());
                            assert!(!window.is_decorated().unwrap());
                            assert!(window.is_always_on_top().unwrap());
                            assert!(bubble::bubble_close(app.clone()).is_ok());
                            let ticket = || timers(app).0.lock().unwrap().pending["bubble"];
                            let old = ticket();
                            obtain(app, "bubble").unwrap();
                            destroy_hidden(app, "bubble", old, &["bubble"]);
                            assert_eq!(instance(app, "bubble"), Some(first));
                            assert!(bubble::bubble_close(app.clone()).is_ok());
                            destroy_hidden(app, "bubble", ticket(), &["bubble"]);
                        }));
                        let _ = tx.send(result.is_ok());
                    };
                    let ok = handle.run_on_main_thread(task).is_ok()
                        && rx.recv_timeout(Duration::from_secs(15)) == Ok(true)
                        && before_open(&handle, "bubble")
                        && instance(&handle, "bubble").is_none();
                    handle.exit(i32::from(!ok));
                });
                Ok(())
            })
            .build(tauri::generate_context!())
            .unwrap();
        assert_eq!(app.run_return(tray_lifetime), 0);
    }
    #[test]
    fn bubble_can_reopen_before_idle_destruction() {
        let mut idle = Idle::default();
        let owner = idle.created("bubble");
        let first = idle.schedule("bubble");
        idle.cancel("bubble");
        assert!(!idle.begin("bubble", first, &[("bubble", true)]));
        let second = idle.schedule("bubble");
        assert!(idle.begin("bubble", second, &[("bubble", true)]));
        assert!(idle.destroyed("bubble", owner));
        assert!(!idle.live.contains_key("bubble"));
    }
    #[test]
    fn ocr_rejected_before_obtain_or_after_obtain_keeps_a_deadline() {
        let mut idle = Idle::default();
        idle.created("ocr");
        let old = idle.schedule("ocr");
        idle.prepare("ocr");
        assert_eq!(idle.pending.get("ocr"), Some(&old));
        idle.cancel("ocr"); // obtain
        let attempt = idle.schedule("ocr");
        assert!(!idle.expire("ocr", old));
        assert!(idle.begin("ocr", attempt, &[("ocr", true)]));
        assert!(idle.blocked("ocr"));
    }
    #[test]
    fn failed_ocr_deadline_cannot_retire_newly_opened_session() {
        let mut idle = Idle::default();
        idle.created("ocr");
        let failed = idle.schedule("ocr");
        let next = idle.schedule("ocr");
        assert!(!idle.expire("ocr", failed));
        assert!(idle.expire("ocr", next));
        assert!(!idle.begin("ocr", failed, &[("ocr", true)]));
        assert!(!idle.begin("ocr", next, &[("ocr", true)]));
    }
    #[test]
    fn retiring_instance_cannot_clear_replacement() {
        let mut idle = Idle::default();
        let old = idle.created("ocr");
        let ticket = idle.schedule("ocr");
        assert!(!idle.begin("ocr", ticket, &[("ocr", false)]));
        idle.cancel("ocr");
        assert!(!idle.begin("ocr", ticket, &[("ocr", true)]));
        let ticket = idle.schedule("ocr");
        assert!(idle.begin("ocr", ticket, &[("ocr", true)]));
        idle.cancel("ocr");
        assert!(idle.blocked("ocr"));
        assert!(idle.destroyed("ocr", old));
        assert!(!idle.blocked("ocr"));
        let current = idle.created("ocr");
        assert!(!idle.destroyed("ocr", old));
        assert_eq!(idle.live["ocr"], current);
        assert!(!idle.begin("ocr", ticket, &[("ocr", true)]));
    }
    #[test]
    fn annotation_reopens_only_after_both_hidden_instances_exit() {
        let mut idle = Idle::default();
        let board = idle.created("annotation");
        let tools = idle.created("annotation-toolbar");
        let ticket = idle.schedule("annotation");
        assert!(!idle.begin(
            "annotation",
            ticket,
            &[("annotation", true), ("annotation-toolbar", false)]
        ));
        assert!(idle.begin(
            "annotation",
            ticket,
            &[("annotation", true), ("annotation-toolbar", true)]
        ));
        assert!(idle.destroyed("annotation", board));
        assert!(idle.blocked("annotation"));
        assert!(idle.destroyed("annotation-toolbar", tools));
        assert!(!idle.blocked("annotation"));
    }
    #[test]
    fn destruction_gate_rejects_old_hwnd_until_destroyed() {
        let timers = Timers::default();
        let old = {
            let mut idle = timers.0.lock().unwrap();
            let old = idle.created("capture");
            let ticket = idle.schedule("capture");
            assert!(idle.begin("capture", ticket, &[("capture", true)]));
            old
        };
        assert!(!wait_until_available(&timers, "capture", Duration::ZERO));
        assert!(timers.0.lock().unwrap().destroyed("capture", old));
        assert!(wait_until_available(&timers, "capture", Duration::ZERO));
    }
    #[test]
    fn capture_reuse_cancels_expiry_and_reopen_drops_old_destroyed_event() {
        let mut idle = Idle::default();
        let first = idle.created("capture");
        let previous = idle.schedule("capture");
        idle.cancel("capture");
        assert!(!idle.begin("capture", previous, &[("capture", true)]));
        let next = idle.schedule("capture");
        assert!(!idle.begin("capture", next, &[("capture", false)]));
        assert!(idle.begin("capture", next, &[("capture", true)]));
        assert!(idle.blocked("capture"));
        assert!(idle.destroyed("capture", first));
        let second = idle.created("capture");
        assert!(!idle.destroyed("capture", first));
        assert_eq!(idle.live["capture"], second);
    }

    #[test]
    fn reopen_invalidates_old_timer_even_after_recreation() {
        let mut idle = Idle::default();
        let first = idle.schedule("settings");
        let other = idle.schedule("ocr");
        idle.cancel("settings");
        assert!(!idle.expire("settings", first));
        let second = idle.schedule("settings");
        assert!(!idle.expire("settings", first));
        assert!(idle.expire("settings", second));
        let third = idle.schedule("settings");
        assert!(!idle.expire("settings", second));
        assert!(idle.expire("settings", third));
        assert!(idle.expire("ocr", other));
        assert_eq!(IDLE.as_secs(), 15);
    }
}
