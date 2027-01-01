use super::{capture::busy, images::*, types::*};
use crate::{
    frames::FrameStore,
    platform::{Clipboard, Native, OverlayController, Pixels},
};
use std::sync::Mutex;
use tauri::{
    menu::{MenuItem, Submenu},
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

#[derive(Default)]
pub struct Pins(Mutex<PinList>);
#[derive(Default)]
struct PinList {
    // Insertion order also determines the history position in the tray.
    ids: Vec<String>,
    through: std::collections::HashSet<String>,
    // User intent, even while a scroll frame temporarily masks the HWNDs.
    hidden: bool,
    scroll: Option<DeferredShow>,
}

#[derive(Default)]
struct DeferredShow {
    all: bool,
    focus: Option<String>,
}
impl PinList {
    #[cfg(windows)]
    fn start_scroll(&mut self) -> bool {
        if self.scroll.is_some() {
            return false;
        }
        self.scroll = Some(DeferredShow::default());
        true
    }
    // Hidden pins aren't in the native guard's visible HWND snapshot. A show
    // request must survive until after BitBlt, even for a newly created pin.
    fn defer_show(&mut self) -> bool {
        let Some(scroll) = self.scroll.as_mut() else {
            return false;
        };
        self.hidden = false;
        scroll.all = true;
        true
    }
    fn did_hide(&mut self) {
        self.hidden = !self.ids.is_empty();
        if let Some(scroll) = &mut self.scroll {
            *scroll = DeferredShow::default();
        }
    }
    #[cfg(windows)]
    fn finish_scroll(&mut self) -> Option<DeferredShow> {
        self.scroll
            .take()
            .filter(|_| !self.hidden && !self.ids.is_empty())
    }
    fn restore(&self, id: &str) -> bool {
        !self.hidden
            && !self.scroll.as_ref().is_some_and(|s| s.all)
            && self.ids.iter().any(|v| v == id)
    }
    fn add(&mut self, id: String) {
        self.ids.push(id);
        self.hidden = false;
    }
    fn remove(&mut self, id: &str) -> bool {
        let Some(index) = self.ids.iter().position(|v| v == id) else {
            return false;
        };
        self.ids.remove(index);
        self.through.remove(id);
        if self.ids.is_empty() {
            self.hidden = false;
        }
        true
    }
    fn targets(&self, focused: Option<String>) -> (bool, Vec<String>) {
        if self.through.is_empty() {
            (
                true,
                focused
                    .or_else(|| self.ids.last().cloned())
                    .into_iter()
                    .collect(),
            )
        } else {
            (
                false,
                self.ids
                    .iter()
                    .filter(|id| self.through.contains(*id))
                    .cloned()
                    .collect(),
            )
        }
    }
    fn set_through(
        &mut self,
        app: &AppHandle,
        w: &WebviewWindow,
        id: &str,
        enabled: bool,
    ) -> Reply<()> {
        Native(app.clone())
            .set_click_through(w, enabled)
            .map_err(failure)?;
        if enabled {
            self.through.insert(id.to_owned());
        } else {
            self.through.remove(id);
        }
        let key = enabled.then(|| super::config::pin_exit_key(app)).flatten();
        w.emit_to(
            w.label(),
            "pin:click-through",
            serde_json::json!({"enabled":enabled,"exitKey":key}),
        )
        .map_err(failure)
    }
    fn window(&self, app: &AppHandle, id: &str) -> Reply<WebviewWindow> {
        if !self.ids.iter().any(|v| v == id) {
            return Err(missing());
        }
        app.get_webview_window(&format!("pin-{id}"))
            .ok_or_else(missing)
    }
    fn visibility(&mut self, app: &AppHandle, show: bool) -> Reply<()> {
        if show && self.defer_show() {
            return Ok(());
        }
        let native = Native(app.clone());
        for id in self.ids.clone() {
            let Ok(w) = self.window(app, &id) else {
                cleanup(app, self, &id);
                continue;
            };
            let result = if show {
                native.show_without_focus(&w)
            } else {
                native.hide_overlay(&w)
            };
            if let Err(err) = result {
                if self.window(app, &id).is_ok() {
                    return Err(failure(err));
                }
                cleanup(app, self, &id);
            }
        }
        if show {
            self.hidden = false;
        } else {
            self.did_hide();
        }
        Ok(())
    }
}

fn create(
    app: &AppHandle,
    pins: &mut PinList,
    pixels: Pixels,
    source: Option<&super::capture::SourceRef>,
) -> Reply<PinRef> {
    // Leave one slot for the next capture.
    if pins.ids.len() >= 15 {
        return Err(failure("close a pin before creating another"));
    }
    let png = encode(&pixels, &FrameFormat::Png)?;
    super::capture::validate(app, source)?;
    let store = app.state::<FrameStore>();
    let frame = store.live_png(pixels.bounds, png).map_err(failure)?;
    let id = &frame.frame_id;
    let label = format!("pin-{id}");
    let url = format!(
        "index.html?pinId={id}&frameId={id}&width={}&height={}#pin",
        frame.bounds.width, frame.bounds.height
    );
    let build = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url.into()))
        .title("瞬墨 · 贴图")
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .focused(false)
        .resizable(false)
        .build();
    let window = match build {
        Ok(w) => w,
        Err(e) => {
            store.remove(id);
            return Err(failure(e));
        }
    };
    let handle = app.clone();
    let pin = id.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            // destroy() may have been called while the manager lock is held.
            // Never block the window thread waiting for that same lock.
            let app = handle.clone();
            let id = pin.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let state = app.state::<Pins>();
                let mut pins = state.0.lock().unwrap_or_else(|e| e.into_inner());
                cleanup(&app, &mut pins, &id);
            });
        }
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let app = handle.clone();
            let id = pin.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = close(&app, &id);
            });
        }
    });
    let native = Native(app.clone());
    let result = native
        .place_physical(&window, &frame.bounds)
        .map_err(failure)
        .and_then(|_| super::capture::validate(app, source))
        .and_then(|_| {
            if pins.hidden {
                pins.visibility(app, true)
            } else {
                Ok(())
            }
        })
        .and_then(|_| {
            if pins.defer_show() {
                Ok(())
            } else {
                native.show_without_focus(&window).map_err(failure)
            }
        });
    if let Err(e) = result {
        let _ = window.destroy();
        store.remove(id);
        return Err(e);
    }
    pins.add(id.clone());
    let caption = format!(
        "{} × {}  ·  {}",
        frame.bounds.width,
        frame.bounds.height,
        &id[..6]
    );
    if let Ok(item) = MenuItem::with_id(app, &label, caption, true, None::<&str>) {
        let _ = app.state::<Submenu<tauri::Wry>>().insert(&item, 0);
    }
    let pin = PinRef { pin_id: id.clone() };
    let _ = app.emit("pin:created", &pin);
    Ok(pin)
}

fn close(app: &AppHandle, id: &str) -> Reply<()> {
    let state = app.state::<Pins>();
    let mut pins = state.0.lock().map_err(|_| busy())?;
    if let Ok(w) = pins.window(app, id) {
        if let Err(e) = w.destroy() {
            if pins.window(app, id).is_ok() {
                return Err(failure(e));
            }
        }
    }
    cleanup(app, &mut pins, id);
    Ok(())
}

fn cleanup(app: &AppHandle, pins: &mut PinList, id: &str) {
    // Only the first removal owns the frame, menu item and close notification.
    if !pins.remove(id) {
        return;
    }
    app.state::<FrameStore>().remove(id);
    let menu = app.state::<Submenu<tauri::Wry>>();
    if let Some(item) = menu.get(&format!("pin-{id}")) {
        let _ = menu.remove(&item);
    }
    let _ = app.emit(
        "pin:closed",
        PinRef {
            pin_id: id.to_string(),
        },
    );
}

pub fn recall(app: &AppHandle, id: &str) -> Reply<()> {
    let state = app.state::<Pins>();
    let mut pins = state.0.lock().map_err(|_| busy())?;
    let Ok(w) = pins.window(app, id) else {
        cleanup(app, &mut pins, id);
        return Ok(());
    };
    if pins.hidden {
        pins.visibility(app, true)?
    }
    let result = pins.set_through(app, &w, id, false).and_then(|_| {
        if let Some(scroll) = &mut pins.scroll {
            scroll.focus = Some(id.to_owned());
            Ok(())
        } else {
            w.set_focus().map_err(failure)
        }
    });
    if result.is_err() && pins.window(app, id).is_err() {
        cleanup(app, &mut pins, id);
        return Ok(());
    }
    result
}

// Enroll before enumerating visible overlays. Drop only after the captured
// pixels are complete (also on wheel/flush/grab errors). Never hold the pin
// mutex across the 240 ms wheel delay.
#[cfg(windows)]
pub(crate) struct ScrollPins(AppHandle);

#[cfg(windows)]
impl ScrollPins {
    pub(crate) fn begin(app: &AppHandle) -> Result<Self, String> {
        let state = app.state::<Pins>();
        let mut pins = state.0.lock().map_err(|_| "pin state unavailable")?;
        if !pins.start_scroll() {
            return Err("scroll capture already active".into());
        }
        Ok(Self(app.clone()))
    }
    pub(crate) fn restore_visible(&self, id: &str, show: impl FnOnce()) {
        let state = self.0.state::<Pins>();
        let pins = state.0.lock().unwrap_or_else(|e| e.into_inner());
        if pins.restore(id) {
            show();
        }
    }
}

#[cfg(windows)]
impl Drop for ScrollPins {
    fn drop(&mut self) {
        let app = &self.0;
        let state = app.state::<Pins>();
        let mut pins = state.0.lock().unwrap_or_else(|e| e.into_inner());
        let Some(pending) = pins.finish_scroll() else {
            return;
        };
        if pending.all && pins.visibility(app, true).is_err() {
            eprintln!("SnapInk: could not restore pins after scroll capture");
        }
        if let Some(id) = pending.focus {
            if let Ok(w) = pins.window(app, &id) {
                let _ = w.set_focus();
            }
        }
    }
}

pub fn toggle_click_through(app: &AppHandle) -> Reply<()> {
    let state = app.state::<Pins>();
    let mut pins = state.0.lock().map_err(|_| busy())?;
    let focused = pins
        .ids
        .iter()
        .find(|id| {
            pins.window(app, id)
                .is_ok_and(|w| w.is_focused().unwrap_or(false))
        })
        .cloned();
    let (enable, ids) = pins.targets(focused);
    if pins.hidden && !ids.is_empty() {
        pins.visibility(app, true)?;
    }
    let mut result = Ok(());
    for id in ids {
        let Ok(w) = pins.window(app, &id) else {
            cleanup(app, &mut pins, &id);
            continue;
        };
        if let Err(err) = pins.set_through(app, &w, &id, enable) {
            result = Err(err);
        } else if !enable {
            if let Some(scroll) = &mut pins.scroll {
                scroll.focus = Some(id);
            } else if let Err(err) = w.set_focus() {
                result = Err(failure(err));
            }
        }
    }
    result
}

pub fn toggle(app: &AppHandle) -> Reply<bool> {
    let state = app.state::<Pins>();
    let mut pins = state.0.lock().map_err(|_| busy())?;
    if pins.ids.is_empty() {
        let Some(pixels) = Native(app.clone()).read_image().map_err(failure)? else {
            return Ok(false);
        };
        create(app, &mut pins, pixels, None)?;
        return Ok(true);
    }
    let show = pins.hidden;
    pins.visibility(app, show)?;
    Ok(show && !pins.ids.is_empty())
}

#[tauri::command]
pub async fn pin_create(
    window: tauri::WebviewWindow,
    app: AppHandle,
    input: Selected,
    png_bytes: Option<Vec<u8>>,
) -> Reply<PinRef> {
    blocking(move || {
        let ticket =
            super::capture::editor_source(&window, input.capture, Some(&input.selection.frame_id))?;
        let pixels = selected(
            &app.state::<FrameStore>(),
            input.selection,
            input.png_bytes.or(png_bytes),
        )?;
        let state = app.state::<Pins>();
        let mut pins = state.0.lock().map_err(|_| busy())?;
        let pin = create(&app, &mut pins, pixels, ticket.as_ref())?;
        drop(pins);
        super::history::archive_frame(&app, &pin.pin_id, crate::history::Source::Pin);
        Ok(pin)
    })
    .await
}
#[tauri::command]
pub async fn pin_set_opacity(app: AppHandle, input: Opacity) -> Reply<()> {
    if !input.opacity.is_finite() {
        return Err(invalid("invalid opacity"));
    }
    let state = app.state::<Pins>();
    let pins = state.0.lock().map_err(|_| busy())?;
    let w = pins.window(&app, &input.pin_id)?;
    Native(app.clone())
        .set_opacity(&w, input.opacity)
        .map_err(failure)
}
#[tauri::command]
pub async fn pin_set_click_through(app: AppHandle, input: ClickThrough) -> Reply<()> {
    let state = app.state::<Pins>();
    let mut pins = state.0.lock().map_err(|_| busy())?;
    let w = pins.window(&app, &input.pin_id)?;
    pins.set_through(&app, &w, &input.pin_id, input.enabled)
}
#[tauri::command]
pub async fn pin_close(app: AppHandle, input: PinRef) -> Reply<()> {
    close(&app, &input.pin_id)
}
#[tauri::command]
pub async fn pin_toggle_all(app: AppHandle) -> Reply<bool> {
    toggle(&app)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn focused_or_newest_pin_then_recover_all() {
        let mut pins = PinList::default();
        pins.add("a".into());
        pins.add("b".into());
        assert_eq!(pins.targets(None), (true, vec!["b".into()]));
        assert_eq!(pins.targets(Some("a".into())), (true, vec!["a".into()]));
        pins.through.extend(pins.ids.clone());
        assert_eq!(pins.targets(None), (false, pins.ids.clone()));
        pins.remove("a");
        assert_eq!(pins.through.len(), 1);
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "opens real WebView2 windows on an interactive Windows desktop"]
    fn desktop_lifecycle() {
        use crate::ipc::capture;
        fn exercise(app: &AppHandle) -> Reply<()> {
            use std::time::Duration;
            use tauri::Listener;
            assert!(app.webview_windows().is_empty());
            let first = capture::start(
                app,
                CaptureStart {
                    mode: CaptureMode::Capture,
                    monitor_id: None,
                },
            )?;
            // Cold start deliberately misses capture:ready. The post-subscription
            // snapshot must recover the entire current session.
            let overlay = app.get_webview_window("capture").unwrap();
            let first_owner = crate::windows::instance(app, "capture").unwrap();
            let snapshot =
                tauri::async_runtime::block_on(capture::capture_get_session(overlay.clone()))?
                    .unwrap();
            let ready = serde_json::to_value(snapshot).unwrap();
            let first_source: capture::SourceRef = serde_json::from_value(ready.clone()).unwrap();
            assert_eq!(ready["frameId"], first.frame_id);
            assert_eq!(ready["mode"], "capture");
            assert!(!ready["monitors"].as_array().unwrap().is_empty());
            let (tx, rx) = std::sync::mpsc::channel();
            overlay.listen("capture:ready", move |event| {
                let _ = tx.send(event.payload().to_owned());
            });
            let frame = capture::start(
                app,
                CaptureStart {
                    mode: CaptureMode::Ocr,
                    monitor_id: None,
                },
            )?;
            assert_ne!(first.frame_id, frame.frame_id);
            assert_eq!(crate::windows::instance(app, "capture"), Some(first_owner));
            let payload = rx.recv_timeout(Duration::from_secs(2)).unwrap();
            let ready: serde_json::Value = serde_json::from_str(&payload).unwrap();
            assert_eq!(ready["frameId"], frame.frame_id);
            assert_eq!(ready["mode"], "ocr");
            let source: capture::SourceRef = serde_json::from_value(ready.clone()).unwrap();
            assert!(tauri::async_runtime::block_on(capture::capture_present(
                overlay.clone(),
                first_source.clone()
            ))
            .is_err());
            assert!(app.state::<FrameStore>().get(&first.frame_id).is_none());
            let pos = overlay.outer_position().map_err(failure)?;
            let size = overlay.inner_size().map_err(failure)?;
            assert_eq!(
                (pos.x, pos.y, size.width, size.height),
                (
                    frame.bounds.x,
                    frame.bounds.y,
                    frame.bounds.width,
                    frame.bounds.height
                )
            );
            let store = app.state::<FrameStore>();
            let pixels = selected(
                &store,
                Selection {
                    frame_id: frame.frame_id.clone(),
                    region: Rect {
                        x: 0,
                        y: 0,
                        width: 120,
                        height: 90,
                    },
                },
                None,
            )?;
            let state = app.state::<Pins>();
            let pin = create(app, &mut state.0.lock().unwrap(), pixels, None)?;
            assert!(capture::close(app, first_owner, &first_source).is_err());
            let mut blank = source.clone();
            blank.frame_id.clear();
            assert!(capture::close(app, first_owner, &blank).is_err());
            capture::close(app, first_owner, &source)?;
            assert!(tauri::async_runtime::block_on(capture::capture_present(
                overlay.clone(),
                source.clone()
            ))
            .is_err());
            assert!(
                tauri::async_runtime::block_on(capture::capture_get_session(overlay.clone()))?
                    .is_none()
            );
            assert!(!overlay.is_visible().map_err(failure)?);
            assert!(capture::close(app, first_owner, &source).is_err());
            assert!(!overlay.is_visible().map_err(failure)?);
            assert!(store.get(&frame.frame_id).is_none() && store.get(&pin.pin_id).is_some());
            let w = state.0.lock().unwrap().window(app, &pin.pin_id)?;
            let size = w.inner_size().map_err(failure)?;
            assert_eq!((size.width, size.height), (120, 90));
            state.0.lock().unwrap().add("missing".into());
            let native = Native(app.clone());
            native.set_opacity(&w, 0.5).map_err(failure)?;
            native.set_click_through(&w, true).map_err(failure)?;
            native.verify_pin_style(&w, true, 128);
            native.set_opacity(&w, 0.).map_err(failure)?;
            native.verify_pin_style(&w, true, 38);
            native.with_hidden_overlays(&frame.bounds, || {
                assert!(!w.is_visible().unwrap());
                assert!(matches!(toggle(app), Ok(false)));
            });
            assert_eq!(state.0.lock().unwrap().ids.len(), 1);
            assert!(!w.is_visible().map_err(failure)?);
            // Begin while hidden: the pin is absent from the visible overlay
            // snapshot. F3 must not expose it during the wheel settling time.
            native.with_hidden_overlays(&frame.bounds, || {
                assert!(matches!(toggle(app), Ok(true)));
                assert!(!w.is_visible().unwrap());
                std::thread::sleep(Duration::from_millis(240));
                assert!(!w.is_visible().unwrap());
            });
            assert!(w.is_visible().map_err(failure)?);
            native.with_hidden_overlays(&frame.bounds, || {
                for expected in [false, true, false] {
                    assert!(matches!(toggle(app), Ok(v) if v == expected));
                    assert!(!w.is_visible().unwrap());
                }
            });
            assert!(!w.is_visible().map_err(failure)?);
            assert!(toggle(app)?);
            assert!(w.is_visible().map_err(failure)?);
            recall(app, &pin.pin_id)?;
            native.verify_pin_style(&w, false, 38);
            let (closed, events) = std::sync::mpsc::channel();
            app.listen("pin:closed", move |_| {
                let _ = closed.send(());
            });
            w.destroy().map_err(failure)?;
            events.recv_timeout(Duration::from_secs(3)).unwrap();
            assert!(state.0.lock().unwrap().ids.is_empty());
            recall(app, &pin.pin_id)?;
            close(app, &pin.pin_id)?;
            assert!(events.try_recv().is_err());
            assert!(store.get(&pin.pin_id).is_none());
            let next = capture::start(
                app,
                CaptureStart {
                    mode: CaptureMode::Capture,
                    monitor_id: None,
                },
            )?;
            let now =
                tauri::async_runtime::block_on(capture::capture_get_session(overlay.clone()))?
                    .unwrap();
            let next_source: capture::SourceRef =
                serde_json::from_value(serde_json::to_value(now).unwrap()).unwrap();
            // The older trigger must be discarded even if its worker gets
            // scheduled last. A failed replacement still retires the old UI.
            let capture = app.state::<capture::Capture>();
            let old = capture.reserve();
            let latest = capture.reserve();
            let (closed, closed_rx) = std::sync::mpsc::channel();
            app.listen("capture:closed", move |event| {
                let _ = closed.send(event.payload().to_owned());
            });
            assert!(capture::start_at(
                app,
                CaptureStart {
                    mode: CaptureMode::Capture,
                    monitor_id: Some("not-a-display".into())
                },
                std::time::Instant::now(),
                latest
            )
            .is_err());
            let closed: capture::SourceRef =
                serde_json::from_str(&closed_rx.recv_timeout(Duration::from_secs(2)).unwrap())
                    .unwrap();
            assert_eq!(closed.request_id, next_source.request_id);
            assert_eq!(closed.frame_id, next.frame_id);
            assert!(capture::start_at(
                app,
                CaptureStart {
                    mode: CaptureMode::Capture,
                    monitor_id: None
                },
                std::time::Instant::now(),
                old
            )
            .is_err());
            assert!(
                tauri::async_runtime::block_on(capture::capture_get_session(overlay.clone()))?
                    .is_none()
            );
            assert!(capture::close(app, first_owner, &next_source).is_err());
            assert!(store.get(&next.frame_id).is_none());
            assert!(!overlay.is_visible().map_err(failure)?);
            crate::ipc::annotation::exercise(app)?;
            Ok(())
        }
        let app = tauri::Builder::default()
            .any_thread()
            .manage(FrameStore::default())
            .manage(Pins::default())
            .manage(capture::Capture::default())
            .manage(crate::ipc::annotation::Controller::default())
            .setup(|app| {
                app.manage(Submenu::with_id(app, "pin-history-menu", "History", true)?);
                crate::windows::setup(app.handle());
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        exercise(&handle)
                    }));
                    let code = match res {
                        Ok(Ok(())) => 0,
                        Ok(Err(e)) => {
                            eprintln!("{}", e.message);
                            1
                        }
                        Err(_) => 1,
                    };
                    handle.exit(code);
                });
                Ok(())
            })
            .build(tauri::generate_context!())
            .unwrap();
        assert_eq!(app.run_return(crate::windows::tray_lifetime), 0);
    }
    #[test]
    fn duplicate_cleanup_preserves_other_pins() {
        let mut pins = PinList::default();
        pins.add("first".into());
        pins.add("second".into());
        pins.hidden = true;
        assert!(pins.remove("first"));
        assert!(!pins.remove("first"));
        assert!(pins.hidden);
        assert_eq!(pins.ids, ["second"]);
    }
    #[cfg(windows)]
    #[test]
    fn scroll_defers_f3_reveal_of_an_initially_hidden_pin_until_frame_end() {
        let mut pins = PinList::default();
        pins.add("a".into());
        pins.did_hide();
        assert!(pins.start_scroll());
        assert!(!pins.start_scroll());
        assert!(pins.defer_show());
        assert!(!pins.hidden && !pins.restore("a"));
        assert!(pins.finish_scroll().unwrap().all);
        assert!(pins.restore("a"));
        assert!(!pins.defer_show());
        assert!(pins.finish_scroll().is_none());
    }

    #[cfg(windows)]
    #[test]
    fn last_toggle_or_close_during_scroll_wins_over_a_queued_show() {
        let mut pins = PinList::default();
        pins.add("a".into());
        assert!(pins.start_scroll());
        pins.did_hide();
        assert!(pins.defer_show());
        pins.did_hide();
        assert!(pins.finish_scroll().is_none());
        assert!(pins.hidden && !pins.restore("a"));
        assert!(pins.start_scroll());
        assert!(pins.defer_show());
        assert!(pins.remove("a"));
        assert!(pins.finish_scroll().is_none());
        assert!(!pins.restore("a"));
        assert!(pins.start_scroll());
        assert!(pins.defer_show());
        pins.add("b".into());
        assert!(pins.finish_scroll().unwrap().all);
        assert!(pins.restore("b"));
    }

    #[test]
    fn scroll_restore_respects_f3_and_pin_close() {
        let mut pins = PinList::default();
        pins.add("a".into());
        assert!(pins.restore("a"));
        pins.hidden = true;
        assert!(!pins.restore("a"));
        pins.remove("a");
        pins.add("b".into());
        assert!(!pins.restore("a") && pins.restore("b"));
    }

    #[test]
    fn pin_history_is_ordered_and_last_close_resets_hidden() {
        let mut pins = PinList::default();
        pins.add("a".into());
        pins.add("b".into());
        pins.add("c".into());
        assert!(pins.remove("b"));
        assert!(!pins.remove("missing"));
        assert_eq!(pins.ids, ["a", "c"]);
        pins.hidden = true;
        assert!(pins.remove("a"));
        assert!(pins.hidden);
        assert!(pins.remove("c"));
        assert!(!pins.hidden && pins.ids.is_empty());
    }
}
