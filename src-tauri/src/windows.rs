use crate::ipc::{
    annotation, capture, pins,
    types::{CaptureMode, CaptureStart},
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use std::{
    collections::HashMap,
    sync::{Condvar, Mutex},
    time::Duration,
};

const IDLE: Duration = Duration::from_secs(180);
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
    let state = timers(app);
    let Ok(mut idle) = state.0.lock() else {
        return false;
    };
    idle.cancel(label);
    let Ok((idle, _)) = state
        .1
        .wait_timeout_while(idle, Duration::from_secs(5), |i| i.blocked(label))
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
pub(crate) fn hidden(app: &AppHandle, label: &'static str) {
    let Ok(mut idle) = timers(app).0.lock() else {
        return;
    };
    let ticket = idle.schedule(label);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(IDLE).await;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if label == "annotation" {
                annotation::destroy_idle(&handle, ticket);
            } else {
                destroy_hidden(&handle, label, ticket, &[label]);
            }
        });
    });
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
        "capture" | "annotation" | "annotation-toolbar" | "pin"
    );
    let ink = matches!(label, "annotation" | "annotation-toolbar");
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
    let generation = timers(app)
        .0
        .lock()
        .map_err(|_| std::io::Error::other("窗口状态不可用"))?
        .created(label);
    window.on_window_event(move |event| {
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
                let app = handle.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let _ = capture::close(&app, None);
                });
                return;
            }
            if let Some(w) = handle.get_webview_window(&id) {
                if w.hide().is_ok() {
                    match id.as_str() {
                        "ocr" => hidden(&handle, "ocr"),
                        "translate" => hidden(&handle, "translate"),
                        "settings" => hidden(&handle, "settings"),
                        _ => {}
                    }
                }
            }
        }
    });
    Ok(window)
}
pub fn prewarm(app: &AppHandle) -> tauri::Result<()> {
    app.manage(Timers::default());
    obtain(app, "capture")?;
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
    if matches!(action, "input-translate" | "settings") {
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
        "input-translate" => "translate",
        "settings" => action,
        _ => return Ok(()),
    };
    show(obtain(app, label)?)
}
pub fn onboarding(app: &AppHandle) -> tauri::Result<()> {
    show(obtain_page(app, "settings", "?onboarding=1")?)
}
fn show(window: WebviewWindow) -> tauri::Result<()> {
    window.show()?;
    window.unminimize()?;
    window.set_focus()?;
    window.as_ref().set_focus()
}

#[cfg(test)]
mod tests {
    use super::*;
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
        assert_eq!(IDLE.as_secs(), 180);
    }
}
