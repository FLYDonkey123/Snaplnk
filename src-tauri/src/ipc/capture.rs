use super::{images::*, types::*};
use crate::{
    frames::FrameStore,
    history::Source,
    platform::{Clipboard, Display, Native, OverlayController, ScreenCapturer, WindowDetector},
    windows,
};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ready {
    #[serde(flatten)]
    frame: Frame,
    request_id: String,
    sequence: u64,
    monitors: Vec<Display>,
    mode: CaptureMode,
}

#[derive(Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRef {
    pub frame_id: String,
    pub request_id: String,
    pub sequence: u64,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    source: SourceRef,
    frame_id: String,
}

// Commands shared with pins, OCR and annotation only require a capture
// ticket from the editor. Re-check after decoding, at the last side effect.
pub(super) fn editor_source(
    window: &WebviewWindow,
    source: Option<SourceRef>,
    frame: Option<&str>,
) -> Reply<Option<SourceRef>> {
    if window.label() != "capture" {
        return Ok(None);
    }
    let source = source
        .filter(|r| Some(r.frame_id.as_str()) == frame)
        .ok_or_else(missing)?;
    validate(window.app_handle(), Some(&source))?;
    Ok(Some(source))
}
pub(super) fn validate(app: &AppHandle, source: Option<&SourceRef>) -> Reply<()> {
    if let Some(source) = source {
        let state = app.state::<Capture>();
        // Also called from the UI thread. A worker may be waiting for Wry.
        let active = state.session.try_lock().map_err(|_| busy())?;
        active
            .as_ref()
            .filter(|s| state.editable(s, source))
            .ok_or_else(missing)?;
    }
    Ok(())
}

struct Session {
    ready: Ready,
    targets: Vec<Target>,
    owner: Option<u64>,
    pending: Option<Pending>,
    staged: Option<(String, bool)>,
    started: Instant,
}

#[derive(Default)]
pub struct Capture {
    session: Mutex<Option<Session>>,
    opening: Mutex<()>,
    latest: AtomicU64,
    displayed: AtomicU64,
}

impl Session {
    fn source(&self) -> SourceRef {
        SourceRef {
            frame_id: self.ready.frame.frame_id.clone(),
            request_id: self.ready.request_id.clone(),
            sequence: self.ready.sequence,
        }
    }
    fn matches(&self, source: &SourceRef) -> bool {
        !source.frame_id.trim().is_empty()
            && self.ready.frame.frame_id == source.frame_id
            && self.ready.request_id == source.request_id
            && self.ready.sequence == source.sequence
    }
    fn is_pending(&self, sequence: u64) -> bool {
        self.pending.is_some() && self.ready.sequence == sequence
    }
    fn belongs_to(&self, owner: u64) -> bool {
        self.owner == Some(owner)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Trigger {
    Hotkey,
    Tray,
    Ipc,
}

impl Capture {
    // Low two bits are the active mode (zero when idle). Publish mode and
    // generation together before queuing a worker, without waiting on Wry.
    pub(crate) fn request(&self, mode: &CaptureMode, trigger: Trigger) -> Option<u64> {
        let tag = match mode {
            CaptureMode::Capture => 1,
            CaptureMode::Translate => 2,
            CaptureMode::Ocr => 3,
        };
        self.latest
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |old| {
                (trigger != Trigger::Hotkey || old & 3 != tag)
                    .then_some(((old >> 2) + 1) << 2 | tag)
            })
            .ok()
            .map(|old| (old >> 2) + 1)
    }
    // A missing monitor means the whole desktop, not a hotkey repeat.
    fn reserve_ipc(&self, input: &CaptureStart) -> u64 {
        self.request(&input.mode, Trigger::Ipc)
            .expect("explicit requests always reserve a generation")
    }
    #[cfg(test)]
    pub fn reserve(&self) -> u64 {
        self.request(&CaptureMode::Capture, Trigger::Ipc).unwrap()
    }
    fn finish(&self, sequence: u64) {
        let _ = self
            .latest
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |old| {
                (old >> 2 == sequence).then_some(old & !3)
            });
    }
    fn latest(&self, sequence: u64) -> bool {
        let value = self.latest.load(Ordering::SeqCst);
        value >> 2 == sequence && value & 3 != 0
    }
    fn current(&self, session: &Session, source: &SourceRef) -> bool {
        session.matches(source) && self.latest(session.ready.sequence)
    }
    fn editable(&self, session: &Session, source: &SourceRef) -> bool {
        self.current(session, source) && session.pending.is_none()
    }
    pub(super) fn editing<T>(&self, source: &SourceRef, f: impl FnOnce() -> Reply<T>) -> Reply<T> {
        let active = self.session.lock().map_err(|_| busy())?;
        active
            .as_ref()
            .filter(|s| self.editable(s, source))
            .ok_or_else(missing)?;
        f()
    }
    // Loading a history image or encoding a long capture is speculative. Keep
    // the original live until the exact caller has decoded and accepted the result.
    pub(crate) fn install(
        &self,
        store: &FrameStore,
        source: Option<&SourceRef>,
        bounds: Rect,
        png: Vec<u8>,
    ) -> Reply<Frame> {
        self.stage(store, source, bounds, png, false)
    }
    pub(super) fn stage(
        &self,
        store: &FrameStore,
        source: Option<&SourceRef>,
        bounds: Rect,
        png: Vec<u8>,
        scroll: bool,
    ) -> Reply<Frame> {
        let Some(source) = source else {
            return store.insert(bounds, FrameFormat::Png, png).map_err(failure);
        };
        let mut active = self.session.lock().map_err(|_| busy())?;
        let session = active
            .as_mut()
            .filter(|s| self.editable(s, source))
            .ok_or_else(missing)?;
        let next = store
            .insert(bounds, FrameFormat::Png, png)
            .map_err(failure)?;
        if let Some((old, _)) = session.staged.replace((next.frame_id.clone(), scroll)) {
            store.remove(&old);
        }
        Ok(next)
    }
    fn commit(&self, store: &FrameStore, owner: u64, input: Commit) -> Reply<bool> {
        let mut active = self.session.lock().map_err(|_| busy())?;
        let session = active
            .as_mut()
            .filter(|s| {
                s.belongs_to(owner)
                    && self.editable(s, &input.source)
                    && s.staged
                        .as_ref()
                        .is_some_and(|(id, _)| id == &input.frame_id)
            })
            .ok_or_else(missing)?;
        session.ready.frame = store
            .promote(&input.source.frame_id, &input.frame_id)
            .map_err(failure)?;
        session.targets.clear();
        Ok(session.staged.take().is_some_and(|(_, scroll)| scroll))
    }
}

#[tauri::command]
pub async fn capture_commit(window: WebviewWindow, input: Commit) -> Reply<()> {
    blocking(move || {
        let frame_id = input.frame_id.clone();
        let scroll = window.state::<Capture>().commit(
            &window.state::<FrameStore>(),
            capture_owner(&window)?,
            input,
        )?;
        if scroll {
            super::history::archive_frame(window.app_handle(), &frame_id, Source::Scroll);
        }
        Ok(())
    })
    .await
}

#[derive(Default)]
struct Pending {
    acknowledged: bool,
    #[cfg(windows)]
    preview: Option<crate::platform::Preview>,
    #[cfg(windows)]
    escape: Option<crate::platform::Escape>,
}

impl Pending {
    fn dragging(&self) -> bool {
        #[cfg(windows)]
        if let Some(preview) = &self.preview {
            return preview.dragging();
        }
        false
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Deadline {
    Finished,
    Retry,
    Expire,
}
fn deadline(acknowledged: bool, dragging: bool) -> Deadline {
    if acknowledged {
        Deadline::Finished
    } else if dragging {
        Deadline::Retry
    } else {
        Deadline::Expire
    }
}
fn reap_unconfirmed(app: &AppHandle, sequence: u64) -> Reply<bool> {
    let state = app.state::<Capture>();
    let mut active = state.session.lock().map_err(|_| busy())?;
    let Some(p) = active
        .as_ref()
        .filter(|s| s.is_pending(sequence))
        .and_then(|s| s.pending.as_ref())
    else {
        return Ok(false);
    };
    match deadline(p.acknowledged, p.dragging()) {
        Deadline::Finished => Ok(false),
        Deadline::Retry => Ok(true),
        Deadline::Expire => close_locked(app, &mut active).map(|_| false),
    }
}

pub(crate) fn cancel_pending(app: &AppHandle, sequence: u64) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = close_if(&app, |s| s.ready.sequence == sequence);
    });
}

#[cfg(test)]
pub fn start(app: &AppHandle, input: CaptureStart) -> Reply<Frame> {
    let sequence = app.state::<Capture>().reserve_ipc(&input);
    start_at(app, input, Instant::now(), sequence)
}

pub fn start_at(
    app: &AppHandle,
    input: CaptureStart,
    started: Instant,
    sequence: u64,
) -> Reply<Frame> {
    let state = app.state::<Capture>();
    let result = open_reserved(app, input, started, sequence);
    if result.is_err() {
        state.finish(sequence);
    }
    result
}

fn open_reserved(
    app: &AppHandle,
    input: CaptureStart,
    started: Instant,
    sequence: u64,
) -> Reply<Frame> {
    let state = app.state::<Capture>();
    let frame = {
        let mut active = state.session.lock().map_err(|_| busy())?;
        if !state.latest(sequence) {
            return Err(missing());
        }
        // An idle destroy may already have been queued. Do not even query
        // the old capture HWND until Destroyed has released that generation.
        if !windows::before_open(app, "capture") {
            return Err(busy());
        }
        let result = if state.latest(sequence) {
            grab(app, input, started, sequence, &mut active)
        } else {
            Err(missing())
        };
        if result.is_err() && active.is_none() {
            idle_if_created(app);
        }
        result?
    };
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        // A request can time out before window creation or before the JS ack.
        tokio::time::sleep(Duration::from_secs(15)).await;
        loop {
            let app = handle.clone();
            match blocking(move || reap_unconfirmed(&app, sequence)).await {
                Ok(false) => break,
                _ => tokio::time::sleep(Duration::from_secs(1)).await,
            }
        }
    });
    let _opening = state.opening.lock().map_err(|_| busy())?;
    if !state.latest(sequence)
        || !state
            .session
            .lock()
            .map_err(|_| busy())?
            .as_ref()
            .is_some_and(|s| s.is_pending(sequence))
    {
        return Err(missing());
    }
    if let Err(err) = attach(app, &state, &frame) {
        let _ = close_if(app, |s| s.is_pending(sequence));
        return Err(err);
    }
    Ok(frame)
}

fn stop_scroll(app: &AppHandle) {
    if let Some(scroll) = app.try_state::<super::scroll::Sessions>() {
        scroll.discard();
    }
}

fn hide_capture(app: &AppHandle) -> Reply<()> {
    // Discard waits for HiddenOverlays::drop to finish restoring native windows.
    stop_scroll(app);
    if let Some(w) = app.get_webview_window("capture") {
        let native = Native(app.clone());
        w.hide().map_err(failure)?;
        native.hide_overlay(&w).map_err(failure)?;
    }
    Ok(())
}

fn grab(
    app: &AppHandle,
    input: CaptureStart,
    started: Instant,
    sequence: u64,
    active: &mut Option<Session>,
) -> Reply<Frame> {
    let native = Native(app.clone());
    let store = app.state::<FrameStore>();
    let mut pending = Pending::default();
    #[cfg(windows)]
    {
        pending.escape = Some(crate::platform::Escape::watch(app.clone(), sequence));
    }
    // Retire A before any fallible work on B. Drop the native preview before
    // flushing the compositor, even when the previous editor never presented.
    release(app, take_after_hide(active, || hide_capture(app))?);
    // Preview Drop joins its thread. Recheck the editor even after a quick
    // close/reopen with no active session, then wait for composition.
    #[cfg(windows)]
    if let Some(window) = app.get_webview_window("capture") {
        Native::verify_hidden(&window).map_err(failure)?;
    }
    native.flush_desktop().map_err(failure)?;
    let monitors = native.displays().map_err(failure)?;
    let pixels = match input.monitor_id {
        Some(id) => {
            if !monitors.iter().any(|m| m.monitor.id == id) {
                return Err(missing());
            }
            native.capture_monitor(&id)
        }
        None => native.capture_desktop(),
    }
    .map_err(failure)?;
    let cold = windows::instance(app, "capture").is_none();
    if timings() {
        eprintln!(
            "SnapInk capture seq={sequence} cold={cold} grab_us={}",
            started.elapsed().as_micros()
        );
    }
    #[cfg(windows)]
    if cold {
        match crate::platform::Preview::start(app.clone(), sequence, &pixels, started) {
            Ok(preview) => pending.preview = Some(preview),
            Err(_) => eprintln!("SnapInk: native preview unavailable"),
        }
    }
    let targets = native.visible_windows().unwrap_or_default();
    let bytes = encode(&pixels, &FrameFormat::Png)?;
    if !app.state::<Capture>().latest(sequence) {
        return Err(missing());
    }
    let frame = store.live_png(pixels.bounds, bytes).map_err(failure)?;
    let ready = Ready {
        frame: frame.clone(),
        request_id: uuid::Uuid::new_v4().to_string(),
        sequence,
        monitors,
        mode: input.mode,
    };
    *active = Some(Session {
        ready,
        targets,
        owner: None,
        pending: Some(pending),
        staged: None,
        started,
    });
    Ok(frame)
}

fn attach(app: &AppHandle, state: &Capture, frame: &Frame) -> Reply<()> {
    let window = windows::obtain(app, "capture").map_err(failure)?;
    #[cfg(windows)]
    Native::protect_capture(&window);
    let mut active = state.session.lock().map_err(|_| busy())?;
    let Some(session) = active.as_mut() else {
        idle_if_created(app);
        return Err(missing());
    };
    if session.ready.frame.frame_id != frame.frame_id || !state.latest(session.ready.sequence) {
        return Err(missing());
    }
    session.owner = Some(windows::instance(app, "capture").ok_or_else(missing)?);
    Native(app.clone())
        .place_physical(&window, &frame.bounds)
        .map_err(failure)?;
    window
        .emit_to("capture", "capture:ready", &session.ready)
        .map_err(failure)
}

fn capture_owner(window: &WebviewWindow) -> Reply<u64> {
    if window.label() != "capture" {
        return Err(missing());
    }
    windows::instance(window.app_handle(), "capture").ok_or_else(missing)
}

#[tauri::command]
pub async fn capture_get_session(window: WebviewWindow) -> Reply<Option<Ready>> {
    let owner = capture_owner(&window)?;
    let state = window.state::<Capture>();
    let active = state.session.lock().map_err(|_| busy())?;
    Ok(active
        .as_ref()
        .filter(|s| s.belongs_to(owner) && state.latest(s.ready.sequence))
        .map(|s| s.ready.clone()))
}

#[derive(serde::Serialize)]
pub struct Presentation {
    targets: Vec<Target>,
    selection: Option<Rect>,
    timings: bool,
}
pub fn timings() -> bool {
    std::env::var_os("SNAPINK_CAPTURE_TIMINGS").is_some()
}

#[tauri::command]
pub async fn capture_present(window: WebviewWindow, input: SourceRef) -> Reply<Presentation> {
    blocking(move || {
        let owner = capture_owner(&window)?;
        let state = window.state::<Capture>();
        loop {
            let mut active = state.session.lock().map_err(|_| busy())?;
            let session = active
                .as_mut()
                .filter(|s| s.belongs_to(owner) && state.current(s, &input))
                .ok_or_else(missing)?;
            let mut selection = None;
            if let Some(pending) = session.pending.as_mut() {
                // JS has decoded the canvas. Waiting for an active native drag
                // is normal interaction and must not hit the bootstrap timer.
                pending.acknowledged = true;
                #[cfg(windows)]
                if let Some(preview) = pending.preview.as_ref() {
                    match preview.handoff(&window) {
                        Ok(Some(result)) => selection = result,
                        Ok(None) => {
                            drop(active);
                            std::thread::sleep(Duration::from_millis(5));
                            continue;
                        }
                        Err(e) => {
                            pending.acknowledged = false;
                            let _ = close_locked(window.app_handle(), &mut active);
                            return Err(failure(e));
                        }
                    }
                }
                let app = window.app_handle();
                let result = windows::show(window.clone())
                    .map_err(failure)
                    .and_then(|_| {
                        // Read back physical bounds and visibility after the UI queue drains.
                        if !window.is_visible().map_err(failure)? {
                            return Err(missing());
                        }
                        Native(app.clone())
                            .place_physical(&window, &session.ready.frame.bounds)
                            .map_err(failure)
                    });
                if let Err(error) = result {
                    pending.acknowledged = false;
                    let _ = close_locked(app, &mut active);
                    return Err(error);
                }
                session.pending.take();
                state
                    .displayed
                    .store(session.ready.sequence, Ordering::SeqCst);
                if timings() {
                    let _ = Native(app.clone()).flush_desktop();
                    eprintln!(
                        "SnapInk capture seq={} displayed_us={} selection={}",
                        session.ready.sequence,
                        session.started.elapsed().as_micros(),
                        selection.is_some()
                    );
                }
            }
            return Ok(Presentation {
                targets: session.targets.clone(),
                selection,
                timings: timings(),
            });
        }
    })
    .await
}

#[tauri::command]
pub async fn capture_input_ack(window: WebviewWindow, input: SourceRef) -> Reply<()> {
    if !timings() {
        return Ok(());
    }
    let owner = capture_owner(&window)?;
    let state = window.state::<Capture>();
    let active = state.session.lock().map_err(|_| busy())?;
    let s = active
        .as_ref()
        .filter(|s| s.belongs_to(owner) && state.editable(s, &input))
        .ok_or_else(missing)?;
    eprintln!(
        "SnapInk capture seq={} input_us={}",
        s.ready.sequence,
        s.started.elapsed().as_micros()
    );
    Ok(())
}

pub fn busy() -> IpcError {
    IpcError {
        code: ErrorCode::Conflict,
        message: "operation in progress".into(),
    }
}

fn idle_if_created(app: &AppHandle) {
    if windows::instance(app, "capture").is_some() {
        windows::hidden(app, "capture");
    }
}

pub(crate) fn destroy_idle(app: &AppHandle, ticket: u64) {
    let state = app.state::<Capture>();
    let Ok(active) = state.session.try_lock() else {
        windows::retry_capture(app, ticket);
        return;
    };
    if active.is_none() {
        windows::destroy_hidden(app, "capture", ticket, &["capture"]);
    }
}

pub(crate) fn release_destroyed(app: &AppHandle, owner: u64) {
    let Some(state) = app.try_state::<Capture>() else {
        return;
    };
    let mut active = state.session.lock().unwrap_or_else(|e| e.into_inner());
    if active.as_ref().is_some_and(|s| s.belongs_to(owner)) {
        stop_scroll(app);
        release(app, active.take());
    }
}

pub(crate) fn close_window(app: &AppHandle, owner: u64) {
    let sequence = app.state::<Capture>().displayed.load(Ordering::SeqCst);
    if sequence == 0 {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = close_if(&app, |s| {
            s.belongs_to(owner) && s.ready.sequence == sequence
        });
    });
}

fn close_if(app: &AppHandle, matches: impl FnOnce(&Session) -> bool) -> Reply<()> {
    let state = app.state::<Capture>();
    let mut active = state.session.lock().unwrap_or_else(|e| e.into_inner());
    if active.as_ref().is_some_and(matches) {
        close_locked(app, &mut active)?;
    }
    Ok(())
}
pub fn close(app: &AppHandle, owner: u64, input: &SourceRef) -> Reply<()> {
    let state = app.state::<Capture>();
    let mut active = state.session.lock().map_err(|_| busy())?;
    active
        .as_ref()
        .filter(|s| s.belongs_to(owner) && s.matches(input))
        .ok_or_else(missing)?;
    close_locked(app, &mut active)
}
fn close_locked(app: &AppHandle, active: &mut Option<Session>) -> Reply<()> {
    release(app, take_after_hide(active, || hide_capture(app))?);
    idle_if_created(app);
    Ok(())
}
// Never discard the source ticket (including on replacement) until the
// native window has acknowledged hiding. The same owner may retry Esc.
fn take_after_hide(
    active: &mut Option<Session>,
    hide: impl FnOnce() -> Reply<()>,
) -> Reply<Option<Session>> {
    hide()?;
    Ok(active.take())
}
fn release(app: &AppHandle, active: Option<Session>) {
    if let Some(session) = active {
        app.state::<Capture>().finish(session.ready.sequence);
        app.state::<Capture>().displayed.store(0, Ordering::SeqCst);
        let current = session.source();
        let store = app.state::<FrameStore>();
        store.remove(&current.frame_id);
        if let Some((id, _)) = &session.staged {
            store.remove(id)
        }
        drop(session);
        let _ = app.emit("capture:closed", current);
    }
}

#[tauri::command]
pub async fn capture_start(app: AppHandle, input: CaptureStart) -> Reply<Frame> {
    let started = Instant::now();
    let seq = app.state::<Capture>().reserve_ipc(&input);
    blocking(move || start_at(&app, input, started, seq)).await
}
#[tauri::command]
pub async fn capture_close(window: WebviewWindow, input: SourceRef) -> Reply<()> {
    blocking(move || close(window.app_handle(), capture_owner(&window)?, &input)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rect() -> Rect {
        Rect {
            x: -100,
            y: 0,
            width: 100,
            height: 80,
        }
    }
    fn png() -> Vec<u8> {
        b"\x89PNG\r\n\x1a\n".to_vec()
    }
    fn setup() -> (Capture, FrameStore, SourceRef) {
        let store = FrameStore::default();
        let state = Capture::default();
        let s = Session {
            ready: Ready {
                frame: store.live_png(rect(), png()).unwrap(),
                request_id: "current".into(),
                sequence: state.reserve(),
                monitors: vec![],
                mode: CaptureMode::Ocr,
            },
            owner: Some(7),
            pending: Some(Pending::default()),
            staged: None,
            started: Instant::now(),
            targets: vec![],
        };
        let source = s.source();
        *state.session.lock().unwrap() = Some(s);
        (state, store, source)
    }
    #[test]
    fn hide_failure_preserves_a_ticket_for_the_same_esc_owner() {
        let (state, _, source) = setup();
        let mut active = state.session.lock().unwrap();
        state.reserve(); // Even if the failure was while replacing the old capture.
        assert!(take_after_hide(&mut active, || Err(busy())).is_err());
        assert!(active.as_ref().is_some_and(|s| s.matches(&source)));
        assert!(matches!(
            take_after_hide(&mut active, || Ok(())),
            Ok(Some(_))
        ));
        assert!(active.is_none());
    }
    #[test]
    fn tray_and_desktop_ipc_refresh_same_mode_without_waiting() {
        let state = Capture::default();
        let _held = state.session.lock().unwrap();
        let input = CaptureStart {
            mode: CaptureMode::Capture,
            monitor_id: None,
        };
        assert_eq!(state.request(&input.mode, Trigger::Hotkey), Some(1));
        assert_eq!(state.request(&input.mode, Trigger::Tray), Some(2));
        assert_eq!(state.request(&input.mode, Trigger::Tray), Some(3));
        assert_eq!(state.reserve_ipc(&input), 4);
        assert_eq!(state.reserve_ipc(&input), 5);
        assert_eq!(state.request(&input.mode, Trigger::Hotkey), None);
        assert!(state.latest(5));
    }
    #[test]
    fn duplicate_hotkeys_never_wait_or_supersede_a_live_generation() {
        let state = Capture::default();
        let _held = state.session.lock().unwrap();
        let first = state
            .request(&CaptureMode::Capture, Trigger::Hotkey)
            .unwrap();
        for _ in 0..100 {
            assert_eq!(state.request(&CaptureMode::Capture, Trigger::Hotkey), None);
            assert!(state.latest(first));
        }
        let second = state
            .request(&CaptureMode::Translate, Trigger::Hotkey)
            .unwrap();
        assert_eq!(second, first + 1);
        state.finish(first);
        assert_eq!(
            state.request(&CaptureMode::Translate, Trigger::Hotkey),
            None
        );
        state.finish(second);
        assert_eq!(
            state.request(&CaptureMode::Translate, Trigger::Hotkey),
            Some(second + 1)
        );
    }
    #[test]
    fn bootstrap_deadline_does_not_close_active_input() {
        assert_eq!(deadline(false, false), Deadline::Expire);
        assert_eq!(deadline(false, true), Deadline::Retry);
        assert_eq!(deadline(true, true), Deadline::Finished);
        assert_eq!(deadline(true, false), Deadline::Finished);
    }
    #[test]
    fn pending_cannot_be_replaced_and_timeout_is_request_scoped() {
        let (state, store, source) = setup();
        assert!(state.install(&store, Some(&source), rect(), png()).is_err());
        let mut active = state.session.lock().unwrap();
        let s = active.as_mut().unwrap();
        assert!(!s.belongs_to(6));
        assert!(s.is_pending(1));
        assert!(!s.is_pending(2));
        let mut wrong = source.clone();
        wrong.request_id = "stale".into();
        assert!(!s.matches(&wrong));
        wrong = source.clone();
        wrong.sequence = 0;
        assert!(!s.matches(&wrong));
        wrong = source.clone();
        wrong.frame_id.clear();
        assert!(!s.matches(&wrong));
        s.pending.take();
        assert!(!s.is_pending(1));
        assert!(state.editable(s, &source));
        let seq = state.reserve();
        let last = state.reserve();
        assert!(!state.latest(seq) && state.latest(last));
        assert!(!state.editable(s, &source));
    }
    #[test]
    fn standalone_image_only_commits_a_decoded_candidate_of_its_source() {
        let (state, store, source) = setup();
        state
            .session
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .pending
            .take();
        let candidate = state
            .install(&store, Some(&source), rect(), png())
            .ok()
            .unwrap();
        assert!(store.get(&source.frame_id).is_some());
        let newer = state
            .install(&store, Some(&source), rect(), png())
            .ok()
            .unwrap();
        let commit = |f: &Frame| Commit {
            source: source.clone(),
            frame_id: f.frame_id.clone(),
        };
        assert!(state.commit(&store, 7, commit(&candidate)).is_err());
        assert!(state.commit(&store, 8, commit(&newer)).is_err());
        assert!(store.get(&source.frame_id).is_some());
        assert!(state.commit(&store, 7, commit(&newer)).is_ok());
        assert!(store.get(&source.frame_id).is_none());
        assert!(state.install(&store, Some(&source), rect(), png()).is_err());
        store.release_idle(Instant::now() + Duration::from_secs(301));
        assert!(store.get(&newer.frame_id).is_some());
    }
    #[test]
    fn old_history_completion_cannot_commit_after_new_trigger() {
        let (state, store, source) = setup();
        state
            .session
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .pending
            .take();
        let f = state
            .install(&store, Some(&source), rect(), png())
            .ok()
            .unwrap();
        state.reserve();
        assert!(state
            .commit(
                &store,
                7,
                Commit {
                    source: source.clone(),
                    frame_id: f.frame_id
                }
            )
            .is_err());
        assert!(state.install(&store, Some(&source), rect(), png()).is_err());
        assert!(store.get(&source.frame_id).is_some());
    }
    #[test]
    fn no_implicit_close_targets() {
        for input in ["{}", r#"{"frameId":null}"#, r#"{"frameId":"a"}"#] {
            assert!(serde_json::from_str::<SourceRef>(input).is_err());
        }
    }
}
#[tauri::command]
pub async fn capture_detect_windows(app: AppHandle, input: Option<FrameRef>) -> Reply<Vec<Target>> {
    let Some(input) = input else {
        return Native(app).visible_windows().map_err(failure);
    };
    let state = app.state::<Capture>();
    let active = state.session.lock().map_err(|_| busy())?;
    let session = active
        .as_ref()
        .filter(|s| s.ready.frame.frame_id == input.frame_id)
        .ok_or_else(missing)?;
    Ok(session.targets.clone())
}

#[derive(serde::Deserialize)]
pub struct ControlPoint {
    x: i32,
    y: i32,
}

#[tauri::command]
pub async fn capture_detect_control_at(app: AppHandle, input: ControlPoint) -> Option<Target> {
    // A stalled provider must not block the UI or queue a worker per mouse move.
    static PROBE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let permit = PROBE.try_acquire().ok()?;
    let task = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        Native(app).detect_control_at(input.x, input.y)
    });
    tokio::time::timeout(std::time::Duration::from_millis(350), task)
        .await
        .ok()?
        .ok()
        .flatten()
}
#[tauri::command]
pub async fn capture_save_clipboard(
    window: WebviewWindow,
    app: AppHandle,
    input: Selected,
    png_bytes: Option<Vec<u8>>,
) -> Reply<()> {
    blocking(move || {
        let store = app.state::<FrameStore>();
        let ticket = editor_source(&window, input.capture, Some(&input.selection.frame_id))?;
        let ink = store.is_ink(&input.selection.frame_id);
        let pixels = selected(&store, input.selection, input.png_bytes.or(png_bytes))?;
        let bounds = pixels.bounds.clone();
        let png = encode(&pixels, &FrameFormat::Png);
        validate(&app, ticket.as_ref())?;
        Native(app.clone()).write_image(pixels).map_err(failure)?;
        if let Ok(png) = png {
            super::history::archive(
                &app,
                &bounds,
                &png,
                if ink { Source::Ink } else { Source::Capture },
            );
        }
        Ok(())
    })
    .await
}
#[tauri::command]
pub async fn capture_save_file(
    window: WebviewWindow,
    app: AppHandle,
    input: FileInput,
    png_bytes: Option<Vec<u8>>,
    path: Option<PathBuf>,
) -> Reply<String> {
    blocking(move || {
        let ticket = editor_source(&window, input.capture, Some(&input.save.selection.frame_id))?;
        let ink = app
            .state::<FrameStore>()
            .is_ink(&input.save.selection.frame_id);
        let pixels = selected(
            &app.state::<FrameStore>(),
            input.save.selection,
            input.png_bytes.or(png_bytes),
        )?;
        validate(&app, ticket.as_ref())?;
        persist(&app, pixels, input.save.format, input.path.or(path), ink)
    })
    .await
}
