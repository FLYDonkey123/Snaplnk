pub(crate) mod preview;
use super::*;
use crate::ipc::types::TargetKind;
use ::windows::core::Interface;
use ::windows::Win32::{
    Foundation::{HWND as UiaHwnd, POINT as UiaPoint, RECT as UiaRect, RPC_E_CHANGED_MODE},
    System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    },
    UI::Accessibility::{
        CUIAutomation, CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationElement,
        IUIAutomationTextPattern, TreeScope_Children, UIA_BoundingRectanglePropertyId,
        UIA_TextPatternId, UIA_WindowControlTypeId,
    },
};
use std::{
    mem::size_of,
    ptr::{null, null_mut},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{GetLastError, GlobalFree, SetLastError, HGLOBAL, HWND, LPARAM, POINT, RECT},
    Graphics::{Dwm::*, Gdi::*},
    System::{
        DataExchange::{
            CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
            GetClipboardFormatNameW, GetClipboardOwner, GetClipboardSequenceNumber,
            IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
        },
        Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE},
        Ole::CF_UNICODETEXT,
    },
    UI::{
        HiDpi::*,
        Input::KeyboardAndMouse::{
            GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
            KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MOUSEEVENTF_WHEEL, MOUSEINPUT, VK_C,
            VK_LCONTROL, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_RCONTROL, VK_RMENU, VK_RSHIFT, VK_RWIN,
        },
        WindowsAndMessaging::*,
    },
};

pub struct Native(pub tauri::AppHandle);

fn supports_exclusion(major: u32, build: u32) -> bool {
    major > 10 || (major == 10 && build >= 19041)
}

// Affinity is an extra safeguard. Hidden-window checks and DwmFlush
// remain mandatory even when Windows confirms the requested affinity.
fn try_exclusion(
    set: impl FnOnce() -> bool,
    read: impl FnOnce() -> Option<u32>,
    warn: impl FnOnce(&str),
) {
    if !set() {
        warn("SetWindowDisplayAffinity failed");
    } else {
        match read() {
            Some(WDA_EXCLUDEFROMCAPTURE) => (),
            Some(_) => warn("unexpected capture affinity"),
            None => warn("GetWindowDisplayAffinity failed"),
        }
    }
}

fn exclude_capture(hwnd: HWND) {
    use windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW;
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(version: *mut OSVERSIONINFOW) -> i32;
    }
    unsafe {
        let mut version = OSVERSIONINFOW::default();
        version.dwOSVersionInfoSize = size_of::<OSVERSIONINFOW>() as u32;
        // Older systems interpret 0x11 as monitor-only, yielding a black box.
        if RtlGetVersion(&mut version) != 0
            || !supports_exclusion(version.dwMajorVersion, version.dwBuildNumber)
        {
            return;
        }
        try_exclusion(
            || SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) != 0,
            || {
                let mut affinity = 0;
                (GetWindowDisplayAffinity(hwnd, &mut affinity) != 0).then_some(affinity)
            },
            |reason| eprintln!("SnapInk warning: {reason}, relying on hide and DWM flush"),
        );
    }
}

#[test]
fn affinity_failures_warn_and_continue_attachment() {
    for (set, read, expected) in [
        (false, None, Some("SetWindowDisplayAffinity failed")),
        (true, None, Some("GetWindowDisplayAffinity failed")),
        (true, Some(0), Some("unexpected capture affinity")),
        (true, Some(WDA_EXCLUDEFROMCAPTURE), None),
    ] {
        let mut warning = None;
        try_exclusion(
            || set,
            || {
                assert!(set);
                read
            },
            |reason| warning = Some(reason.to_owned()),
        );
        assert_eq!(warning.as_deref(), expected);
    }
}

#[test]
fn exclusion_requires_windows_2004() {
    assert!(!supports_exclusion(10, 18363));
    assert!(supports_exclusion(10, 19041));
    assert!(supports_exclusion(10, 22631));
}

impl Native {
    pub fn protect_capture(window: &WebviewWindow) {
        match window.hwnd() {
            Ok(hwnd) => exclude_capture(hwnd.0 as HWND),
            Err(err) => eprintln!("SnapInk warning: cannot query capture HWND for affinity: {err}"),
        }
    }
    pub fn verify_hidden(window: &WebviewWindow) -> Result<()> {
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        if unsafe { IsWindowVisible(hwnd) } != 0 {
            return Err("capture overlay still visible".into());
        }
        Ok(())
    }
    pub fn open_github(url: &reqwest::Url) -> Result<()> {
        // Pass only the canonical URL to the registered browser, never a command line.
        if !url.as_str().starts_with("https://github.com/")
            || url.host_str() != Some("github.com")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.port().is_some()
        {
            return Err("仅允许打开 GitHub HTTPS 链接".into());
        }
        let wide: Vec<_> = url.as_str().encode_utf16().chain([0]).collect();
        let result = unsafe {
            windows_sys::Win32::UI::Shell::ShellExecuteW(
                null_mut(),
                windows_sys::w!("open"),
                wide.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
        if result as isize <= 32 {
            return Err("无法打开系统默认浏览器".into());
        }
        Ok(())
    }

    pub fn notice(message: &str) {
        let wide: Vec<_> = message.encode_utf16().chain([0]).collect();
        unsafe {
            MessageBoxW(
                null_mut(),
                wide.as_ptr(),
                windows_sys::w!("瞬墨 · SnapInk"),
                MB_OK | MB_ICONINFORMATION,
            )
        };
    }

    pub fn confirm_update(version: &str) -> bool {
        let text = format!(
            "发现新版本 {version}。现在下载并安装吗？\n请先保存工作。安装时瞬墨将退出并重启。"
        );
        let wide: Vec<_> = text.encode_utf16().chain([0]).collect();
        unsafe {
            MessageBoxW(
                null_mut(),
                wide.as_ptr(),
                windows_sys::w!("瞬墨 · 检查更新"),
                MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION,
            ) == IDYES
        }
    }
}

#[cfg(test)]
#[test]
fn browser_rejects_non_github_urls_before_shell_execute() {
    for bad in [
        "file:///C:/Windows",
        "javascript:alert(1)",
        "http://github.com/org/repo",
        "https://github.com.evil.invalid/",
        "https://github.com@evil.invalid/",
        "https://user:pass@github.com/",
        "https://github.com:8443/",
        "https://github.com./",
        "https://api.github.com/",
    ] {
        assert!(Native::open_github(&reqwest::Url::parse(bad).unwrap()).is_err());
    }
}

#[cfg(test)]
impl Native {
    pub(crate) fn verify_annotation_style(
        &self,
        board: &WebviewWindow,
        tools: &WebviewWindow,
        pass: bool,
    ) {
        let canvas = board.hwnd().unwrap().0 as HWND;
        let bar = tools.hwnd().unwrap().0 as HWND;
        unsafe {
            let flags = GetWindowLongW(canvas, GWL_EXSTYLE) as u32;
            let tool_flags = GetWindowLongW(bar, GWL_EXSTYLE) as u32;
            let mask = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE;
            assert_eq!(flags & mask, if pass { mask } else { 0 });
            assert_eq!(tool_flags & WS_EX_TRANSPARENT, 0);
            assert_ne!(tool_flags & WS_EX_TOPMOST, 0);
            assert_eq!(GetWindow(bar, GW_OWNER), canvas);
            assert!(!focus_candidate(canvas));
            assert!(!focus_candidate(bar));
            if pass {
                assert_ne!(GetForegroundWindow(), canvas);
                assert_ne!(GetForegroundWindow(), bar);
            } else {
                assert_eq!(GetForegroundWindow(), canvas);
                let mut info = GUITHREADINFO {
                    cbSize: size_of::<GUITHREADINFO>() as u32,
                    ..Default::default()
                };
                assert_ne!(GetGUIThreadInfo(0, &mut info), 0);
                assert!(info.hwndFocus == canvas || IsChild(canvas, info.hwndFocus) != 0);
            }
        }
    }
    pub(crate) fn verify_pin_style(&self, w: &WebviewWindow, through: bool, alpha: u8) {
        let hwnd = w.hwnd().unwrap().0 as HWND;
        let mut actual = 0;
        let mut flags = 0;
        unsafe {
            let style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            assert_ne!(style & WS_EX_LAYERED, 0);
            assert_eq!(style & WS_EX_TRANSPARENT != 0, through);
            assert_ne!(
                GetLayeredWindowAttributes(hwnd, null_mut(), &mut actual, &mut flags),
                0
            );
        }
        assert_ne!(flags & LWA_ALPHA, 0);
        assert_eq!(actual, alpha);
    }
}

struct DpiScope(DPI_AWARENESS_CONTEXT);
impl DpiScope {
    fn enter() -> Result<Self> {
        // The worker thread may be reused by the runtime. Restore its context on exit.
        let old =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        if old.is_null() {
            return Err(last_error());
        }
        Ok(Self(old))
    }
}
impl Drop for DpiScope {
    fn drop(&mut self) {
        unsafe {
            SetThreadDpiAwarenessContext(self.0);
        }
    }
}
fn last_error() -> String {
    std::io::Error::last_os_error().to_string()
}

fn rect(r: RECT) -> Option<Rect> {
    (r.right > r.left && r.bottom > r.top).then(|| Rect {
        x: r.left,
        y: r.top,
        width: r.right.abs_diff(r.left),
        height: r.bottom.abs_diff(r.top),
    })
}

fn contains(outer: &Rect, inner: &Rect) -> bool {
    inner.width > 0
        && inner.height > 0
        && inner.x >= outer.x
        && inner.y >= outer.y
        && i64::from(inner.x) + i64::from(inner.width)
            <= i64::from(outer.x) + i64::from(outer.width)
        && i64::from(inner.y) + i64::from(inner.height)
            <= i64::from(outer.y) + i64::from(outer.height)
}

fn owns_window(hwnd: HWND) -> bool {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    pid == std::process::id()
}

unsafe extern "system" fn monitor_callback(
    handle: HMONITOR,
    _: HDC,
    _: *mut RECT,
    data: LPARAM,
) -> i32 {
    // EnumDisplayMonitors borrows this vector synchronously for the duration of the call.
    let displays = &mut *(data as *mut Vec<Display>);
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(handle, &mut info.monitorInfo) == 0 {
        return 0;
    }
    let (Some(bounds), Some(work_area)) = (
        rect(info.monitorInfo.rcMonitor),
        rect(info.monitorInfo.rcWork),
    ) else {
        return 0;
    };
    let (mut x, mut y) = (0, 0);
    if GetDpiForMonitor(handle, MDT_EFFECTIVE_DPI, &mut x, &mut y) < 0 || x == 0 {
        return 0;
    }
    let len = info
        .szDevice
        .iter()
        .position(|v| *v == 0)
        .unwrap_or(info.szDevice.len());
    let name = String::from_utf16_lossy(&info.szDevice[..len]);
    displays.push(Display {
        monitor: Monitor {
            id: name.clone(),
            name,
            bounds,
            scale_factor: x as f64 / 96.,
            primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
        },
        work_area,
    });
    1
}

fn enumerate() -> Result<Vec<Display>> {
    let _scope = DpiScope::enter()?;
    let mut displays = Vec::new();
    if unsafe {
        EnumDisplayMonitors(
            null_mut(),
            null(),
            Some(monitor_callback),
            &mut displays as *mut _ as LPARAM,
        )
    } == 0
        || displays.is_empty()
    {
        return Err("cannot enumerate physical displays".into());
    }
    Ok(displays)
}

struct Surface {
    screen: HDC,
    memory: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
}
impl Drop for Surface {
    fn drop(&mut self) {
        // A selected bitmap must be deselected before deletion, including on BitBlt failure.
        unsafe {
            if !self.previous.is_null() {
                SelectObject(self.memory, self.previous);
            }
            if !self.bitmap.is_null() {
                DeleteObject(self.bitmap);
            }
            if !self.memory.is_null() {
                DeleteDC(self.memory);
            }
            if !self.screen.is_null() {
                ReleaseDC(null_mut(), self.screen);
            }
        }
    }
}

fn grab(bounds: Rect) -> Result<Pixels> {
    let _scope = DpiScope::enter()?;
    let len = byte_len(&bounds)?;
    let (w, h) = (bounds.width as i32, bounds.height as i32);
    let mut info = BITMAPINFO::default();
    info.bmiHeader = BITMAPINFOHEADER {
        biSize: size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: w,
        biHeight: -h,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB,
        ..Default::default()
    };
    // SAFETY: the top-down 32-bit DIB has width * 4 bytes per row with no padding.
    // Surface owns both DCs and the bitmap until the flushed bytes have been copied.
    let mut rgba = unsafe {
        let mut s = Surface {
            screen: GetDC(null_mut()),
            memory: null_mut(),
            bitmap: null_mut(),
            previous: null_mut(),
        };
        if s.screen.is_null() {
            return Err(last_error());
        }
        s.memory = CreateCompatibleDC(s.screen);
        if s.memory.is_null() {
            return Err(last_error());
        }
        let mut bits = null_mut();
        s.bitmap = CreateDIBSection(s.screen, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        if s.bitmap.is_null() || bits.is_null() {
            return Err(last_error());
        }
        s.previous = SelectObject(s.memory, s.bitmap);
        if s.previous.is_null() {
            return Err(last_error());
        }
        if BitBlt(
            s.memory,
            0,
            0,
            w,
            h,
            s.screen,
            bounds.x,
            bounds.y,
            SRCCOPY | CAPTUREBLT,
        ) == 0
            || GdiFlush() == 0
        {
            return Err(last_error());
        }
        std::slice::from_raw_parts(bits as *const u8, len).to_vec()
    };
    for pixel in rgba.chunks_exact_mut(4) {
        pixel.swap(0, 2);
        pixel[3] = 255;
    }
    Ok(Pixels { bounds, rgba })
}

// Hide only visible SnapInk windows intersecting the selection. In particular,
// the fullscreen frozen capture WebView must not consume the wheel event.
#[cfg(test)]
impl Native {
    pub(crate) fn with_hidden_overlays(&self, bounds: &Rect, f: impl FnOnce()) {
        let _hidden = HiddenOverlays::hide(&self.0, bounds).unwrap();
        f();
    }
}

struct HiddenOverlays {
    // Fields drop after HiddenOverlays::drop. Pin shows stay deferred until
    // both the frame grab and native restoration of the snapshot have ended.
    pin_guard: crate::ipc::pins::ScrollPins,
    pins: std::collections::HashMap<HWND, String>,
    area: RECT,
    handles: Vec<HWND>,
    foreground: HWND,
}

unsafe extern "system" fn collect_overlays(hwnd: HWND, data: LPARAM) -> i32 {
    let overlays = &mut *(data as *mut HiddenOverlays);
    if owns_window(hwnd) && IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 {
        let mut r = RECT::default();
        let a = &overlays.area;
        if GetWindowRect(hwnd, &mut r) != 0
            && r.left < a.right
            && r.right > a.left
            && r.top < a.bottom
            && r.bottom > a.top
        {
            overlays.handles.push(hwnd);
        }
    }
    1
}

impl HiddenOverlays {
    fn hide(app: &tauri::AppHandle, bounds: &Rect) -> Result<Self> {
        use tauri::Manager;
        let area = RECT {
            left: bounds.x,
            top: bounds.y,
            right: bounds
                .x
                .checked_add_unsigned(bounds.width)
                .ok_or("invalid right edge")?,
            bottom: bounds
                .y
                .checked_add_unsigned(bounds.height)
                .ok_or("invalid bottom edge")?,
        };
        let mut guard = Self {
            pin_guard: crate::ipc::pins::ScrollPins::begin(app)?,
            pins: std::collections::HashMap::new(),
            area,
            handles: Vec::new(),
            foreground: unsafe { GetForegroundWindow() },
        };
        // EnumWindows and ShowWindow run synchronously. Restore in reverse Z order
        // on every return path, including failed SendInput, flush, or BitBlt.
        unsafe {
            if EnumWindows(Some(collect_overlays), &mut guard as *mut _ as LPARAM) == 0 {
                guard.handles.clear();
                return Err(last_error());
            }
            for (label, window) in app.webview_windows() {
                if let Some(id) = label.strip_prefix("pin-") {
                    if let Ok(h) = window.hwnd() {
                        guard.pins.insert(h.0 as HWND, id.to_owned());
                    }
                }
            }
            for &hwnd in &guard.handles {
                ShowWindow(hwnd, SW_HIDE);
            }
            if guard.handles.iter().any(|&hwnd| IsWindowVisible(hwnd) != 0) {
                return Err("cannot hide SnapInk overlays".into());
            }
        }
        Ok(guard)
    }
}

impl Drop for HiddenOverlays {
    fn drop(&mut self) {
        unsafe {
            for &hwnd in self.handles.iter().rev() {
                let show = || {
                    if owns_window(hwnd) {
                        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                    }
                };
                if let Some(id) = self.pins.get(&hwnd) {
                    self.pin_guard.restore_visible(id, show);
                } else {
                    show();
                }
            }
            if self.handles.contains(&self.foreground)
                && owns_window(self.foreground)
                && IsWindowVisible(self.foreground) != 0
            {
                SetForegroundWindow(self.foreground);
            }
        }
    }
}

fn wheel_at(point: POINT, delta: i32) -> Result<()> {
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                mouseData: delta as u32,
                dwFlags: MOUSEEVENTF_WHEEL,
                ..Default::default()
            },
        },
    };
    unsafe {
        let mut previous = POINT::default();
        if GetCursorPos(&mut previous) == 0 || SetCursorPos(point.x, point.y) == 0 {
            return Err(last_error());
        }
        let sent = SendInput(1, &input, size_of::<INPUT>() as i32);
        if sent == 1 {
            // Let the target process the wheel and complete smooth scrolling.
            std::thread::sleep(Duration::from_millis(240));
        }
        let mut current = POINT::default();
        if GetCursorPos(&mut current) != 0 && current.x == point.x && current.y == point.y {
            SetCursorPos(previous.x, previous.y);
        }
        if sent != 1 {
            return Err("Windows rejected the scroll event".into());
        }
    }
    Ok(())
}

impl ScreenCapturer for Native {
    fn displays(&self) -> Result<Vec<Display>> {
        enumerate()
    }
    fn monitors(&self) -> Result<Vec<Monitor>> {
        Ok(enumerate()?.into_iter().map(|d| d.monitor).collect())
    }
    fn capture_monitor(&self, id: &str) -> Result<Pixels> {
        let monitor = self
            .monitors()?
            .into_iter()
            .find(|m| m.id == id)
            .ok_or("monitor unavailable")?;
        grab(monitor.bounds)
    }
    fn capture_desktop(&self) -> Result<Pixels> {
        grab(self.desktop_bounds()?)
    }
    fn capture_scroll(&self, bounds: &Rect, wheel_delta: Option<i32>) -> Result<Pixels> {
        let _scope = DpiScope::enter()?;
        byte_len(bounds)?;
        if !contains(&self.desktop_bounds()?, bounds) {
            return Err("scroll selection outside desktop".into());
        }
        let center = POINT {
            x: bounds
                .x
                .checked_add_unsigned(bounds.width / 2)
                .ok_or("invalid scroll x")?,
            y: bounds
                .y
                .checked_add_unsigned(bounds.height / 2)
                .ok_or("invalid scroll y")?,
        };
        if unsafe { MonitorFromPoint(center, MONITOR_DEFAULTTONULL) }.is_null() {
            return Err("scroll selection is between displays".into());
        }
        let _overlays = HiddenOverlays::hide(&self.0, bounds)?;
        if let Some(delta) = wheel_delta {
            wheel_at(center, delta)?;
        }
        self.flush_desktop()?;
        grab(bounds.clone())
    }
}

fn eligible(visible: bool, minimized: bool, cloaked: u32, pid: u32) -> bool {
    visible && !minimized && cloaked == 0 && pid != 0 && pid != std::process::id()
}
unsafe fn eligible_window(hwnd: HWND) -> bool {
    let mut pid = 0;
    GetWindowThreadProcessId(hwnd, &mut pid);
    let mut cloaked = 0u32;
    DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED as u32,
        (&mut cloaked as *mut u32).cast(),
        size_of::<u32>() as u32,
    );
    eligible(
        IsWindowVisible(hwnd) != 0,
        IsIconic(hwnd) != 0,
        cloaked,
        pid,
    )
}
unsafe fn window_bounds(hwnd: HWND) -> Option<Rect> {
    let mut r = RECT::default();
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS as u32,
        (&mut r as *mut RECT).cast(),
        size_of::<RECT>() as u32,
    ) < 0
        && GetWindowRect(hwnd, &mut r) == 0
    {
        return None;
    }
    rect(r)
}
unsafe extern "system" fn window_callback(hwnd: HWND, data: LPARAM) -> i32 {
    if !eligible_window(hwnd) {
        return 1;
    }
    if let Some(bounds) = window_bounds(hwnd) {
        let mut title = [0u16; 512];
        let n = GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32);
        let targets = &mut *(data as *mut Vec<Target>);
        targets.push(Target {
            id: format!("window-{:x}", hwnd as usize),
            z_order: targets.len() as u32,
            kind: TargetKind::Window,
            bounds,
            title: String::from_utf16_lossy(&title[..n as usize]),
            is_element: false,
        });
    }
    1
}

struct ComScope;
impl Drop for ComScope {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

struct HitWindow {
    point: Rect,
    hwnd: HWND,
}

unsafe extern "system" fn underlying_window(hwnd: HWND, data: LPARAM) -> i32 {
    let hit = &mut *(data as *mut HitWindow);
    if eligible_window(hwnd)
        && GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TRANSPARENT == 0
        && window_bounds(hwnd).is_some_and(|bounds| contains(&bounds, &hit.point))
    {
        hit.hwnd = hwnd;
        return 0;
    }
    1
}

fn uia_bounds(r: UiaRect) -> Option<Rect> {
    rect(RECT {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
    })
}

fn valid_control(bounds: &Rect, point: &Rect, desktop: &Rect) -> bool {
    bounds.width >= 4
        && bounds.height >= 4
        && contains(bounds, point)
        && contains(desktop, bounds)
        && bounds != desktop
}

// ElementFromPoint would otherwise hit our frozen fullscreen WebView. Start
// at the first foreign HWND under it, and only descend into children covering
// the physical point. Cache each level's rectangles in a single provider call.
unsafe fn beneath_overlay(uia: &IUIAutomation, point: &Rect) -> Option<IUIAutomationElement> {
    let mut hit = HitWindow {
        point: point.clone(),
        hwnd: null_mut(),
    };
    EnumWindows(Some(underlying_window), &mut hit as *mut _ as LPARAM);
    if hit.hwnd.is_null() {
        return None;
    }
    let mut node = uia.ElementFromHandle(UiaHwnd(hit.hwnd)).ok()?;
    let all = uia.CreateTrueCondition().ok()?;
    let cache = uia.CreateCacheRequest().ok()?;
    cache.AddProperty(UIA_BoundingRectanglePropertyId).ok()?;
    let start = Instant::now();
    for _ in 0..32 {
        if start.elapsed() > Duration::from_millis(250) {
            break;
        }
        let children = node
            .FindAllBuildCache(TreeScope_Children, &all, &cache)
            .ok()?;
        let mut best = None;
        let mut area = u64::MAX;
        for i in 0..children.Length().ok()?.min(1024) {
            let child = children.GetElement(i).ok()?;
            let Some(bounds) = child.CachedBoundingRectangle().ok().and_then(uia_bounds) else {
                continue;
            };
            let size = u64::from(bounds.width) * u64::from(bounds.height);
            if size < area && bounds.width >= 4 && bounds.height >= 4 && contains(&bounds, point) {
                best = Some(child);
                area = size;
            }
        }
        let Some(child) = best else { break };
        node = child;
    }
    Some(node)
}

impl WindowDetector for Native {
    fn visible_windows(&self) -> Result<Vec<Target>> {
        let _scope = DpiScope::enter()?;
        let mut targets = Vec::new();
        // Synchronous callbacks preserve the top-to-bottom enumeration order.
        if unsafe { EnumWindows(Some(window_callback), &mut targets as *mut _ as LPARAM) } == 0 {
            return Err(last_error());
        }
        Ok(targets)
    }

    fn detect_control_at(&self, x: i32, y: i32) -> Option<Target> {
        let _scope = DpiScope::enter().ok()?;
        let desktop = self.desktop_bounds().ok()?;
        let point = Rect {
            x,
            y,
            width: 1,
            height: 1,
        };
        if !contains(&desktop, &point) {
            return None;
        }
        // The blocking pool may reuse a COM apartment. Balance S_OK and S_FALSE
        // exactly once, but never uninitialize an apartment owned by another caller.
        unsafe {
            let status = CoInitializeEx(None, COINIT_MULTITHREADED);
            let _com = if status.is_ok() {
                Some(ComScope)
            } else if status == RPC_E_CHANGED_MODE {
                None
            } else {
                return None;
            };
            let uia: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))
                .ok()?;
            if let Ok(client) = uia.cast::<IUIAutomation2>() {
                let _ = client.SetConnectionTimeout(200);
                let _ = client.SetTransactionTimeout(200);
            }
            let hwnd = WindowFromPoint(POINT { x, y });
            if hwnd.is_null() {
                return None;
            }
            let element = if owns_window(hwnd) || owns_window(GetAncestor(hwnd, GA_ROOT)) {
                beneath_overlay(&uia, &point)?
            } else {
                uia.ElementFromPoint(UiaPoint { x, y }).ok()?
            };
            let pid = element.CurrentProcessId().ok()?;
            if pid <= 0
                || pid as u32 == std::process::id()
                || element.CurrentIsOffscreen().ok()?.as_bool()
                || element.CurrentControlType().ok()? == UIA_WindowControlTypeId
            {
                return None;
            }
            let bounds = uia_bounds(element.CurrentBoundingRectangle().ok()?)?;
            if !valid_control(&bounds, &point, &desktop) {
                return None;
            }
            let name = element.CurrentName().ok()?;
            Some(Target {
                id: format!(
                    "control-{pid}-{}-{}-{}-{}",
                    bounds.x, bounds.y, bounds.width, bounds.height
                ),
                title: String::from_utf16_lossy(&name[..name.len().min(512)]),
                bounds,
                z_order: 0,
                kind: TargetKind::Control,
                is_element: true,
            })
        }
    }
}

fn layered(w: &WebviewWindow, through: Option<bool>, alpha: u8) -> Result<()> {
    let hwnd = w.hwnd().map_err(|e| e.to_string())?.0 as HWND;
    unsafe {
        SetLastError(0);
        let current = GetWindowLongW(hwnd, GWL_EXSTYLE);
        if current == 0 && GetLastError() != 0 {
            return Err(last_error());
        }
        let mut style = current as u32 | WS_EX_LAYERED;
        match through {
            Some(true) => style |= WS_EX_TRANSPARENT,
            Some(false) => style &= !WS_EX_TRANSPARENT,
            None => {}
        }
        SetLastError(0);
        if SetWindowLongW(hwnd, GWL_EXSTYLE, style as i32) == 0 && GetLastError() != 0 {
            return Err(last_error());
        }
        if SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA) == 0 {
            let err = last_error();
            SetWindowLongW(hwnd, GWL_EXSTYLE, current);
            return Err(err);
        }
    }
    Ok(())
}
fn ink_style(hwnd: HWND, add: u32, remove: u32) -> Result<()> {
    // Preserve unrelated Tao styles and refresh hit testing without activation.
    unsafe {
        SetLastError(0);
        let old = GetWindowLongW(hwnd, GWL_EXSTYLE);
        if old == 0 && GetLastError() != 0 {
            return Err(last_error());
        }
        let style = (old as u32 | add) & !remove;
        SetLastError(0);
        if SetWindowLongW(hwnd, GWL_EXSTYLE, style as i32) == 0 && GetLastError() != 0 {
            return Err(last_error());
        }
        if SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_FRAMECHANGED,
        ) == 0
        {
            return Err(last_error());
        }
    }
    Ok(())
}
unsafe fn focus_candidate(hwnd: HWND) -> bool {
    !hwnd.is_null()
        && eligible_window(hwnd)
        && GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_NOACTIVATE == 0
        && hwnd != GetShellWindow()
}
unsafe extern "system" fn next_application(hwnd: HWND, data: LPARAM) -> i32 {
    if focus_candidate(hwnd) {
        // EnumWindows calls us synchronously with a pointer to a local HWND.
        *(data as *mut HWND) = hwnd;
        return 0;
    }
    1
}

fn focus_board(board: &WebviewWindow, canvas: HWND) -> Result<()> {
    if board.is_minimized().map_err(|e| e.to_string())? {
        board.unminimize().map_err(|e| e.to_string())?;
    }
    board.show().map_err(|e| e.to_string())?;
    // Foreground activation can be denied by Windows. Tao's focus request
    // is queued on the owning UI thread, so verify it from this worker.
    if unsafe { SetForegroundWindow(canvas) } == 0 || unsafe { GetForegroundWindow() } != canvas {
        board.set_focus().map_err(|e| e.to_string())?;
    }
    for _ in 0..30 {
        if unsafe { GetForegroundWindow() } == canvas
            && board.is_visible().map_err(|e| e.to_string())?
        {
            return board.as_ref().set_focus().map_err(|e| e.to_string());
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    Err("Windows denied keyboard focus to the annotation board".into())
}
fn bubble_bounds(cursor: POINT, work: &Rect, scale: f64) -> Rect {
    let dim = |logical: f64| (logical * scale).round().max(1.) as u32;
    let width = dim(BUBBLE_SIZE.0).min(work.width);
    let height = dim(BUBBLE_SIZE.1).min(work.height);
    let offset = i64::from(dim(12.));
    let axis = |cursor: i32, origin: i32, available: u32, size: u32| {
        let first = i64::from(origin);
        let last = first + i64::from(available - size);
        let after = i64::from(cursor) + offset;
        let before = i64::from(cursor) - offset - i64::from(size);
        let start = if after <= last { after } else { before };
        start.clamp(first, last).min(i64::from(i32::MAX)) as i32
    };
    Rect {
        x: axis(cursor.x, work.x, work.width, width),
        y: axis(cursor.y, work.y, work.height, height),
        width,
        height,
    }
}

fn position_bubble(
    target: Rect,
    mut place_and_read: impl FnMut(&Rect) -> Result<Rect>,
) -> Result<Rect> {
    // Tao can replace the requested size while handling WM_DPICHANGED inside
    // the first SetWindowPos. A correction now runs at the destination DPI.
    for _ in 0..2 {
        let actual = place_and_read(&target)?;
        if actual == target {
            return Ok(actual);
        }
    }
    Err("bubble did not reach its target physical bounds".into())
}

fn matches_bounds(hwnd: HWND, bounds: &Rect) -> bool {
    let mut outer = RECT::default();
    let mut client = RECT::default();
    (unsafe { GetWindowRect(hwnd, &mut outer) != 0 && GetClientRect(hwnd, &mut client) != 0 })
        && rect(outer).as_ref() == Some(bounds)
        && client.right == bounds.width as i32
        && client.bottom == bounds.height as i32
}

impl OverlayController for Native {
    fn place_bubble(&self, window: &WebviewWindow) -> Result<Rect> {
        let _scope = DpiScope::enter()?;
        let mut cursor = POINT::default();
        if unsafe { GetCursorPos(&mut cursor) } == 0 {
            return Err(last_error());
        }
        let point = Rect {
            x: cursor.x,
            y: cursor.y,
            width: 1,
            height: 1,
        };
        let display = enumerate()?
            .into_iter()
            .find(|display| contains(&display.monitor.bounds, &point))
            .ok_or("cursor display unavailable")?;
        let bounds = bubble_bounds(cursor, &display.work_area, display.monitor.scale_factor);
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        position_bubble(bounds, |target| {
            self.place_physical(window, target)?;
            let mut actual = RECT::default();
            if unsafe { GetWindowRect(hwnd, &mut actual) } == 0 {
                return Err(last_error());
            }
            rect(actual).ok_or_else(|| "invalid physical bubble bounds".into())
        })
    }
    fn foreground(&self) -> usize {
        unsafe { GetForegroundWindow() as usize }
    }
    fn flush_desktop(&self) -> Result<()> {
        if unsafe { DwmFlush() } < 0 {
            return Err("desktop composition flush failed".into());
        }
        Ok(())
    }
    fn ink_mode(
        &self,
        board: &WebviewWindow,
        tools: &WebviewWindow,
        pass: bool,
        previous: usize,
    ) -> Result<()> {
        let canvas = board.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        let toolbar = tools.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        let flags = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE;
        if pass {
            ink_style(canvas, flags, 0)?;
            if unsafe { SetLayeredWindowAttributes(canvas, 0, 255, LWA_ALPHA) } == 0 {
                return Err(last_error());
            }
        } else {
            // A layered window can pass fully transparent pixels through even in draw mode.
            ink_style(canvas, 0, flags)?;
        }
        ink_style(toolbar, WS_EX_NOACTIVATE, WS_EX_TRANSPARENT)?;
        unsafe {
            let owns_focus = || {
                let foreground = GetForegroundWindow();
                foreground == canvas || foreground == toolbar
            };
            if !pass {
                focus_board(board, canvas)?;
            } else if owns_focus() {
                let target = previous as HWND;
                // eligible_window excludes every SnapInk HWND by process ID,
                // including the toolbar and any floating pins.
                if focus_candidate(target) {
                    SetForegroundWindow(target);
                }
                if owns_focus() {
                    let mut next: HWND = null_mut();
                    EnumWindows(Some(next_application), &mut next as *mut HWND as LPARAM);
                    if focus_candidate(next) {
                        SetForegroundWindow(next);
                    }
                }
                if owns_focus() {
                    // No eligible foreground application. Hide both overlays to
                    // release activation, then restore the pair without activating.
                    ShowWindow(toolbar, SW_HIDE);
                    ShowWindow(canvas, SW_HIDE);
                    ShowWindow(canvas, SW_SHOWNOACTIVATE);
                    ShowWindow(toolbar, SW_SHOWNOACTIVATE);
                }
                if owns_focus() {
                    return Err("cannot release annotation keyboard focus".into());
                }
            }
        }
        Ok(())
    }
    fn place_physical(&self, w: &WebviewWindow, bounds: &Rect) -> Result<()> {
        let _scope = DpiScope::enter()?;
        let hwnd = w.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        let width = i32::try_from(bounds.width).map_err(|_| "invalid width")?;
        let height = i32::try_from(bounds.height).map_err(|_| "invalid height")?;
        // Borderless windows use the same outer and client bounds. Do not let
        // a cross-monitor WM_DPICHANGED land between separate move/resize calls.
        if unsafe {
            SetWindowPos(
                hwnd,
                null_mut(),
                bounds.x,
                bounds.y,
                width,
                height,
                SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
            )
        } == 0
        {
            return Err(last_error());
        }
        if w.label() == "capture" && !matches_bounds(hwnd, bounds) {
            // WM_DPICHANGED can resize borderless windows during the first move.
            if unsafe {
                SetWindowPos(
                    hwnd,
                    null_mut(),
                    bounds.x,
                    bounds.y,
                    width,
                    height,
                    SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
                )
            } == 0
                || !matches_bounds(hwnd, bounds)
            {
                return Err("capture physical bounds mismatch".into());
            }
        }
        Ok(())
    }
    // Native non-activating show bypasses Tao's visible flag. Pair it with
    // native hide so a hidden-at-construction pin can always be dismissed.
    fn hide_overlay(&self, w: &WebviewWindow) -> Result<()> {
        let hwnd = w.hwnd().map_err(|e| e.to_string())?;
        unsafe {
            ShowWindow(hwnd.0 as _, SW_HIDE);
            if IsWindowVisible(hwnd.0 as _) != 0 {
                return Err("cannot hide overlay".into());
            }
        }
        Ok(())
    }
    fn set_click_through(&self, w: &WebviewWindow, on: bool) -> Result<()> {
        let hwnd = w.hwnd().map_err(|e| e.to_string())?.0 as HWND;
        let mut alpha = 255;
        let mut flags = 0;
        if unsafe { GetLayeredWindowAttributes(hwnd, null_mut(), &mut alpha, &mut flags) } == 0
            || flags & LWA_ALPHA == 0
        {
            alpha = 255
        }
        layered(w, Some(on), alpha)
    }
    fn set_opacity(&self, w: &WebviewWindow, opacity: f64) -> Result<()> {
        layered(w, None, (opacity.clamp(0.15, 1.) * 255.).round() as u8)
    }
    fn show_without_focus(&self, w: &WebviewWindow) -> Result<()> {
        let hwnd = w.hwnd().map_err(|e| e.to_string())?;
        unsafe {
            ShowWindow(hwnd.0 as _, SW_SHOWNOACTIVATE);
        }
        Ok(())
    }
}

const TEXT_FORMAT: u32 = CF_UNICODETEXT as u32;

struct OpenedClipboard;
impl Drop for OpenedClipboard {
    fn drop(&mut self) {
        unsafe { CloseClipboard() };
    }
}
impl OpenedClipboard {
    fn open(owner: HWND) -> Option<Self> {
        (unsafe { OpenClipboard(owner) } != 0).then(|| Self)
    }

    fn text(&self) -> Result<Option<Vec<u16>>> {
        unsafe {
            if IsClipboardFormatAvailable(TEXT_FORMAT) == 0 {
                return Ok(None);
            }
            let data = GetClipboardData(TEXT_FORMAT);
            if data.is_null() {
                return Err("cannot read clipboard text".into());
            }
            let bytes = GlobalSize(data);
            if !(2..=16 * 1024 * 1024).contains(&bytes) {
                return Err("unsupported clipboard size".into());
            }
            let ptr = GlobalLock(data).cast::<u16>();
            if ptr.is_null() {
                return Err(last_error());
            }
            // The system owns this movable block. Copy only the bounded UTF-16
            // payload, including its terminator, before releasing the lock.
            let raw = std::slice::from_raw_parts(ptr, bytes / 2);
            let text = raw
                .iter()
                .position(|&c| c == 0)
                .map(|end| raw[..=end].to_vec());
            GlobalUnlock(data);
            text.map(Some)
                .ok_or_else(|| "invalid clipboard text".into())
        }
    }

    fn backup(&self) -> Result<Vec<(u32, TextBackup)>> {
        unsafe {
            let mut formats = Vec::new();
            let mut id = 0;
            loop {
                SetLastError(0);
                id = EnumClipboardFormats(id);
                if id == 0 {
                    if GetLastError() != 0 {
                        return Err(last_error());
                    }
                    break;
                }
                formats.push(id);
            }
            let mut remaining = 32 * 1024 * 1024;
            backup_formats(&formats)?
                .into_iter()
                .map(|format| {
                    let data = GetClipboardData(format);
                    if data.is_null() {
                        return Err(last_error());
                    }
                    Ok((format, duplicate_memory(data, &mut remaining)?))
                })
                .collect()
        }
    }

    fn restore(&self, backup: Vec<(u32, TextBackup)>) -> Result<()> {
        unsafe {
            if EmptyClipboard() == 0 {
                return Err(last_error());
            }
            restore_formats(backup, |format, data| {
                !SetClipboardData(format, data).is_null()
            })
        }
    }
}

const SPECIAL: &str = "剪贴板包含文件或特殊格式，无法无损备份。请先保存内容后再划词。";
const LARGE: &str = "剪贴板内容超过 32 MiB，无法无损备份。请先保存内容后再划词。";
fn known_global_format(id: u32) -> bool {
    if id < 0xc000 {
        return false;
    }
    let mut name = [0u16; 256];
    let len = unsafe { GetClipboardFormatNameW(id, name.as_mut_ptr(), name.len() as i32) };
    len > 0
        && matches!(
            String::from_utf16_lossy(&name[..len as usize]).as_str(),
            "PNG"
                | "image/png"
                | "Chromium internal source RFH token"
                | "Chromium internal source URL"
                | "HTML Format"
                | "Rich Text Format"
                | "Rich Text Format Without Objects"
                | "UniformResourceLocator"
                | "UniformResourceLocatorW"
        )
}
fn backup_formats(formats: &[u32]) -> Result<Vec<u32>> {
    // Windows synthesizes CF_BITMAP from DIB and ANSI/OEM text from Unicode.
    let mut result = vec![];
    for &id in formats {
        match id {
            2 if formats.contains(&8) || formats.contains(&17) => continue,
            1 | 7 | 16 if formats.contains(&TEXT_FORMAT) => continue,
            8 | 17 | TEXT_FORMAT => {}
            _ if known_global_format(id) => {}
            _ => return Err(SPECIAL.into()),
        }
        result.push(id);
    }
    Ok(result)
}
unsafe fn duplicate_memory(data: HGLOBAL, remaining: &mut usize) -> Result<TextBackup> {
    let size = GlobalSize(data);
    if size == 0 {
        return Err(SPECIAL.into());
    }
    *remaining = remaining.checked_sub(size).ok_or(LARGE)?;
    let backup = TextBackup(GlobalAlloc(GMEM_MOVEABLE, size));
    if backup.0.is_null() {
        return Err(last_error());
    }
    let src = GlobalLock(data);
    if src.is_null() {
        return Err(last_error());
    }
    let dst = GlobalLock(backup.0);
    if !dst.is_null() {
        std::ptr::copy_nonoverlapping(src.cast::<u8>(), dst.cast::<u8>(), size);
        GlobalUnlock(backup.0);
    }
    GlobalUnlock(data);
    if dst.is_null() {
        return Err(SPECIAL.into());
    }
    Ok(backup)
}
fn restore_formats(
    backup: Vec<(u32, TextBackup)>,
    mut set: impl FnMut(u32, HGLOBAL) -> bool,
) -> Result<()> {
    let mut failed = false;
    for (id, mut data) in backup {
        if set(id, data.0) {
            data.0 = null_mut()
        } else {
            failed = true
        }
    }
    if failed {
        return Err("剪贴板恢复不完整，请检查原内容。".into());
    }
    Ok(())
}

struct TextBackup(HGLOBAL);
impl Drop for TextBackup {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { GlobalFree(self.0) };
        }
    }
}

// Unassigned virtual key, outside the bindable set (including F24).
const MASK_KEY: u16 = 0xe8;
fn copy_keys(down: impl Fn(u16) -> bool) -> Vec<INPUT> {
    let key = |code, release| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: code,
                dwFlags: (if release { KEYEVENTF_KEYUP } else { 0 })
                    | if matches!(code, VK_RMENU | VK_RCONTROL | VK_LWIN | VK_RWIN) {
                        KEYEVENTF_EXTENDEDKEY
                    } else {
                        0
                    },
                ..Default::default()
            },
        },
    };
    let modifiers = [
        VK_LMENU,
        VK_RMENU,
        VK_LSHIFT,
        VK_RSHIFT,
        VK_LCONTROL,
        VK_RCONTROL,
        VK_LWIN,
        VK_RWIN,
    ];
    let held: Vec<_> = modifiers.into_iter().filter(|&vk| down(vk)).collect();
    let mut keys = Vec::with_capacity(held.len() + 6);
    // The global shortcut can consume the letter before it reaches the
    // foreground app. Mask a bare Alt/Win release before lifting either key.
    if held
        .iter()
        .any(|&vk| matches!(vk, VK_LMENU | VK_RMENU | VK_LWIN | VK_RWIN))
    {
        keys.extend([key(MASK_KEY, false), key(MASK_KEY, true)]);
    }
    keys.extend(held.into_iter().map(|vk| key(vk, true)));
    keys.extend([
        key(VK_LCONTROL, false),
        key(VK_C, false),
        key(VK_C, true),
        key(VK_LCONTROL, true),
    ]);
    keys
}

// Even a failed read or a Ctrl+C that produced non-text data has displaced
// the backup. Restore it before interpreting the result or propagating errors.
fn finish_copy(
    read: Result<Option<Vec<u16>>>,
    restore: impl FnOnce() -> Result<()>,
) -> Result<Option<String>> {
    restore()?;
    let Some(text) = read? else { return Ok(None) };
    let text = text.strip_suffix(&[0]).ok_or("invalid clipboard text")?;
    let text = String::from_utf16_lossy(text);
    Ok((!text.trim().is_empty()).then_some(text))
}

const COPY_WAIT: Duration = Duration::from_millis(200);

// Only the selection read has a deadline. Once Ctrl+C has displaced the
// original text, keep the backup on this worker until we can restore it.
fn wait_for_copy<C>(
    original: u32,
    sequence: impl Fn() -> u32,
    mut open: impl FnMut() -> Option<C>,
    elapsed: impl Fn() -> Duration,
    mut sleep: impl FnMut(Duration),
) -> Option<(C, bool)> {
    let poll = Duration::from_millis(5);
    let changed = loop {
        let current = sequence();
        if current == 0 {
            return None;
        }
        if current != original {
            if let Some(locked) = open() {
                // The lock can become available just as another copy lands.
                return (sequence() == current).then_some((locked, elapsed() < COPY_WAIT));
            }
        }
        let left = COPY_WAIT.saturating_sub(elapsed());
        if left.is_zero() {
            if current == original {
                return None;
            }
            break current;
        }
        sleep(poll.min(left));
    };

    // Restoration only. Back off while another application holds the lock.
    // Never overwrite a subsequent copy, even from the same foreground app.
    let mut delay = poll;
    loop {
        sleep(delay);
        if sequence() != changed {
            return None;
        }
        if let Some(locked) = open() {
            return (sequence() == changed).then_some((locked, false));
        }
        delay = (delay * 2).min(Duration::from_millis(100));
    }
}

fn automation_selection() -> Option<String> {
    unsafe {
        let status = CoInitializeEx(None, COINIT_MULTITHREADED);
        let _com = if status.is_ok() {
            Some(ComScope)
        } else if status == RPC_E_CHANGED_MODE {
            None
        } else {
            return None;
        };
        let uia: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
            .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))
            .ok()?;
        if let Ok(client) = uia.cast::<IUIAutomation2>() {
            let _ = client.SetConnectionTimeout(200);
            let _ = client.SetTransactionTimeout(200);
        }
        let focus = uia.GetFocusedElement().ok()?;
        if focus.CurrentIsPassword().ok()?.as_bool() {
            return Some(String::new());
        }
        let pattern: IUIAutomationTextPattern =
            focus.GetCurrentPatternAs(UIA_TextPatternId).ok()?;
        let ranges = pattern.GetSelection().ok()?;
        let count = ranges.Length().ok()?;
        if !(1..=64).contains(&count) {
            return None;
        }
        let mut parts = vec![];
        let mut remaining = 1048576;
        for i in 0..count {
            let text = ranges.GetElement(i).ok()?.GetText(remaining + 1).ok()?;
            remaining -= text.len() as i32;
            if remaining < 0 {
                return None;
            }
            parts.push(text.to_string());
        }
        let text = parts.join("\n");
        (!text.trim().is_empty()).then_some(text)
    }
}

fn selection_backup(clipboard: Option<OpenedClipboard>) -> Result<(Vec<(u32, TextBackup)>, u32)> {
    let clipboard = clipboard.ok_or("剪贴板正被其他程序占用，请稍后重试。")?;
    let backup = clipboard.backup()?;
    Ok((backup, unsafe { GetClipboardSequenceNumber() }))
}

fn read_selection(owner: HWND) -> Result<Option<String>> {
    let focus = unsafe { GetForegroundWindow() };
    if focus.is_null() || owns_window(focus) {
        return Ok(None);
    }
    if let Some(text) = automation_selection() {
        return Ok((!text.is_empty() && unsafe { GetForegroundWindow() } == focus).then_some(text));
    }
    let mut target_pid = 0;
    unsafe { GetWindowThreadProcessId(focus, &mut target_pid) };
    let (backup, sequence) = selection_backup(OpenedClipboard::open(owner))?;
    let keys = copy_keys(|vk| unsafe { GetAsyncKeyState(i32::from(vk)) < 0 });
    unsafe {
        if target_pid == 0
            || sequence == 0
            || GetForegroundWindow() != focus
            || GetClipboardSequenceNumber() != sequence
        {
            return Ok(None);
        }
        let sent = SendInput(keys.len() as u32, keys.as_ptr(), size_of::<INPUT>() as i32);
        if sent != keys.len() as u32 {
            // A partial injection must not leave a synthetic key held down.
            if sent == 1 && keys[0].Anonymous.ki.wVk == MASK_KEY {
                SendInput(1, keys[1..].as_ptr(), size_of::<INPUT>() as i32);
            } else if sent as usize > keys.len() - 4 {
                SendInput(
                    2,
                    keys[keys.len() - 2..].as_ptr(),
                    size_of::<INPUT>() as i32,
                );
            }
            if sent as usize <= keys.len() - 3 {
                return Err("Windows rejected the copy shortcut".into());
            }
        }
    }
    let started = Instant::now();
    let Some((clipboard, read_text)) = wait_for_copy(
        sequence,
        || unsafe {
            if IsWindow(owner) == 0 {
                0
            } else {
                GetClipboardSequenceNumber()
            }
        },
        || OpenedClipboard::open(owner),
        || started.elapsed(),
        std::thread::sleep,
    ) else {
        return Ok(None);
    };
    // Recheck ownership under the SAME lock used to read and restore.
    let source = unsafe { GetClipboardOwner() };
    if !source.is_null() {
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(source, &mut pid) };
        if pid != target_pid {
            return Ok(None);
        }
    }
    let text = if read_text {
        clipboard.text()
    } else {
        Ok(None)
    };
    finish_copy(text, || clipboard.restore(backup))
}

impl Clipboard for Native {
    fn selected_text(&self) -> Result<Option<String>> {
        // SetClipboardData needs a real owner after EmptyClipboard. A message-only
        // window on this worker needs neither focus nor a pre-existing WebView.
        let owner = unsafe {
            CreateWindowExW(
                0,
                windows_sys::w!("STATIC"),
                null(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                null_mut(),
                null_mut(),
                null(),
            )
        };
        if owner.is_null() {
            return Err("无法创建剪贴板窗口".into());
        }
        let result = read_selection(owner);
        unsafe { DestroyWindow(owner) };
        result
    }
    fn write_image(&self, image: Pixels) -> Result<()> {
        let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
        clipboard
            .set_image(arboard::ImageData {
                width: image.bounds.width as usize,
                height: image.bounds.height as usize,
                bytes: image.rgba.into(),
            })
            .map_err(|e| e.to_string())
    }
    fn read_image(&self) -> Result<Option<Pixels>> {
        let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
        let image = match clipboard.get_image() {
            Ok(v) => v,
            Err(arboard::Error::ContentNotAvailable) => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        let mut bounds = Rect {
            x: 0,
            y: 0,
            width: image.width.try_into().map_err(|_| "image too wide")?,
            height: image.height.try_into().map_err(|_| "image too tall")?,
        };
        if byte_len(&bounds)? != image.bytes.len() {
            return Err("invalid clipboard image".into());
        }
        let area = enumerate()?
            .into_iter()
            .find(|d| d.monitor.primary)
            .ok_or("no primary display")?
            .work_area;
        bounds.x = area.x + (area.width.saturating_sub(bounds.width) / 2) as i32;
        bounds.y = area.y + (area.height.saturating_sub(bounds.height) / 2) as i32;
        Ok(Some(Pixels {
            bounds,
            rgba: image.bytes.into_owned(),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn initial_clipboard_contention_returns_visible_notice() {
        assert_eq!(
            selection_backup(None).err().as_deref(),
            Some("剪贴板正被其他程序占用，请稍后重试。")
        );
    }

    #[test]
    fn browser_rich_text_round_trip() {
        let mut remaining = 32 * 1024 * 1024;
        let mut copies = Vec::new();
        for name in [
            "Chromium internal source RFH token",
            "Chromium internal source URL",
            "HTML Format",
            "Rich Text Format",
            "HTML Format unknown",
        ] {
            let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
            unsafe {
                let id = windows_sys::Win32::System::DataExchange::RegisterClipboardFormatW(
                    wide.as_ptr(),
                );
                assert_ne!(id, 0);
                if name.ends_with("unknown") {
                    assert!(backup_formats(&[id]).is_err());
                    continue;
                }
                assert_eq!(backup_formats(&[id]).unwrap(), [id]);
                let original = TextBackup(GlobalAlloc(GMEM_MOVEABLE, 8));
                GlobalLock(original.0)
                    .cast::<u64>()
                    .write((id as u64) << 32 | 0xff00);
                GlobalUnlock(original.0);
                copies.push((id, duplicate_memory(original.0, &mut remaining).unwrap()));
            }
        }
        let mut restored = 0;
        restore_formats(copies, |id, mem| unsafe {
            let owner = TextBackup(mem);
            assert_eq!(
                GlobalLock(owner.0).cast::<u64>().read(),
                (id as u64) << 32 | 0xff00
            );
            GlobalUnlock(owner.0);
            restored += 1;
            true
        })
        .unwrap();
        assert_eq!(restored, 4);
    }
    #[test]
    fn image_memory_round_trip_and_unsupported_formats() {
        let png = unsafe {
            windows_sys::Win32::System::DataExchange::RegisterClipboardFormatW(windows_sys::w!(
                "PNG"
            ))
        };
        assert_eq!(backup_formats(&[17, 8, 2, png]).unwrap(), [17, 8, png]);
        assert_eq!(backup_formats(&[15, 13]).unwrap_err(), SPECIAL);
        unsafe {
            let data = TextBackup(GlobalAlloc(GMEM_MOVEABLE, 8));
            GlobalLock(data.0).cast::<u64>().write(0xabcdef1234567890);
            GlobalUnlock(data.0);
            assert!(duplicate_memory(data.0, &mut 7).err().unwrap() == LARGE);
            let copy = duplicate_memory(data.0, &mut 64).unwrap();
            drop(data);
            restore_formats(vec![(17, copy)], |id, mem| {
                let owner = TextBackup(mem);
                assert_eq!(id, 17);
                assert_eq!(GlobalLock(owner.0).cast::<u64>().read(), 0xabcdef1234567890);
                GlobalUnlock(owner.0);
                true
            })
            .unwrap();
        }
    }
    #[test]
    fn contended_clipboard_restores_after_read_deadline_without_late_translation() {
        for (busy_ms, expect_read) in [(40, true), (200, false), (850, false), (4000, false)] {
            let now = Cell::new(Duration::ZERO);
            let ready = Duration::from_millis(busy_ms);
            let (lock, read_text) = wait_for_copy(
                10,
                || if now.get().is_zero() { 10 } else { 11 },
                || (now.get() >= ready).then_some("locked"),
                || now.get(),
                |delay| {
                    assert!(delay <= Duration::from_millis(100));
                    now.set(now.get() + delay);
                    assert!(now.get() <= ready + Duration::from_millis(100));
                },
            )
            .unwrap();
            assert_eq!(lock, "locked");
            assert_eq!(read_text, expect_read);
            let mut contents = "selected";
            let text = read_text.then(|| "selected\0".encode_utf16().collect());
            let result = finish_copy(Ok(text), || {
                contents = "backup";
                Ok(())
            })
            .unwrap();
            assert_eq!(contents, "backup");
            assert_eq!(result.as_deref(), expect_read.then_some("selected"));
        }
    }

    #[test]
    fn unchanged_clipboard_and_superseding_copy_are_left_alone() {
        let now = Cell::new(Duration::ZERO);
        let tick = |delay| now.set(now.get() + delay);
        assert!(wait_for_copy::<()>(7, || 7, || panic!("no copy"), || now.get(), tick).is_none());
        assert_eq!(now.get(), COPY_WAIT);
        for (after, acquired) in [
            (Duration::ZERO, true),
            (COPY_WAIT, false),
            (COPY_WAIT, true),
        ] {
            now.set(Duration::ZERO);
            let version = Cell::new(8);
            let pending = wait_for_copy(
                7,
                || version.get(),
                || {
                    if now.get() > after {
                        // A newer user copy wins even if the lock becomes available
                        // in the same attempt that detects the sequence change.
                        version.set(9);
                        return acquired.then_some(());
                    }
                    None
                },
                || now.get(),
                tick,
            );
            assert!(pending.is_none());
            assert_eq!(version.get(), 9);
        }
    }

    #[test]
    fn changed_clipboard_restores_backup_even_on_empty_or_malformed_data() {
        let mut restored = 0;
        let mut restore = || {
            restored += 1;
            Ok(())
        };
        let encoded = |s: &str| Ok(Some(s.encode_utf16().collect()));
        assert_eq!(
            finish_copy(encoded(" 瞬墨 🖋\0"), &mut restore)
                .unwrap()
                .as_deref(),
            Some(" 瞬墨 🖋")
        );
        assert_eq!(
            finish_copy(encoded("  \r\n\0"), &mut restore).unwrap(),
            None
        );
        assert_eq!(finish_copy(Ok(None), &mut restore).unwrap(), None);
        assert!(finish_copy(Err("failed".into()), &mut restore).is_err());
        assert!(finish_copy(encoded("broken"), &mut restore).is_err());
        assert_eq!(restored, 5);
        assert!(finish_copy(encoded("text\0"), || Err("restore failed".into())).is_err());
    }
    #[test]
    fn copy_releases_only_held_modifiers_then_injects_one_chord() {
        let keys = copy_keys(|vk| matches!(vk, VK_LMENU | VK_RSHIFT));
        let keys: Vec<_> = keys
            .iter()
            .map(|key| {
                assert_eq!(key.r#type, INPUT_KEYBOARD);
                let key = unsafe { key.Anonymous.ki };
                (key.wVk, key.dwFlags & KEYEVENTF_KEYUP != 0)
            })
            .collect();
        assert_eq!(
            keys,
            [
                (MASK_KEY, false),
                (MASK_KEY, true),
                (VK_LMENU, true),
                (VK_RSHIFT, true),
                (VK_LCONTROL, false),
                (VK_C, false),
                (VK_C, true),
                (VK_LCONTROL, true)
            ]
        );
        assert_eq!(copy_keys(|_| false).len(), 4);
    }
    #[test]
    fn mask_precedes_alt_or_win_release_only_once_and_skips_plain_modifiers() {
        for held in [
            &[VK_LMENU][..],
            &[VK_RMENU],
            &[VK_LWIN],
            &[VK_RWIN],
            &[VK_LWIN, VK_RMENU],
        ] {
            let sequence = copy_keys(|vk| held.contains(&vk));
            let keys: Vec<_> = sequence
                .iter()
                .map(|input| unsafe { input.Anonymous.ki })
                .collect();
            assert_eq!(keys.len(), 2 + held.len() + 4);
            assert_eq!((keys[0].wVk, keys[0].dwFlags), (MASK_KEY, 0));
            assert_eq!((keys[1].wVk, keys[1].dwFlags), (MASK_KEY, KEYEVENTF_KEYUP));
            assert!(keys[2..2 + held.len()]
                .iter()
                .all(|key| held.contains(&key.wVk) && key.dwFlags & KEYEVENTF_KEYUP != 0));
        }
        let keys = copy_keys(|vk| matches!(vk, VK_RSHIFT | VK_LCONTROL));
        assert_eq!(keys.len(), 6);
        assert!(keys
            .iter()
            .all(|input| unsafe { input.Anonymous.ki.wVk } != MASK_KEY));
    }
    #[test]
    fn bubble_reapplies_target_pixels_after_dpi_resize_and_checks_the_result() {
        let work = Rect {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1040,
        };
        let cursor = POINT { x: -25, y: 1000 };
        for (old_scale, new_scale, expected_calls) in [(1., 1.5, 2), (2., 1., 2), (1.5, 1.5, 1)] {
            let target = bubble_bounds(cursor, &work, new_scale);
            let mut calls = 0;
            let actual = position_bubble(target.clone(), |requested| {
                assert!(*requested == target);
                calls += 1;
                Ok(if calls == 1 {
                    bubble_bounds(cursor, &work, old_scale)
                } else {
                    requested.clone()
                })
            })
            .unwrap();
            assert_eq!(calls, expected_calls);
            assert!(actual == target && contains(&work, &actual));
        }
        let mut calls = 0;
        assert!(position_bubble(bubble_bounds(cursor, &work, 2.), |wanted| {
            calls += 1;
            Ok(Rect {
                x: wanted.x + 1,
                ..wanted.clone()
            })
        })
        .is_err());
        assert_eq!(calls, 2);
    }
    #[test]
    fn bubble_uses_scaled_work_area_with_negative_origin_and_flips_at_edges() {
        let area = Rect {
            x: -1920,
            y: -160,
            width: 1920,
            height: 1040,
        };
        let top = bubble_bounds(POINT { x: -1920, y: -160 }, &area, 1.5);
        assert_eq!(
            (top.x, top.y, top.width, top.height),
            (-1902, -142, 558, 585)
        );
        let bottom = bubble_bounds(POINT { x: -2, y: 878 }, &area, 1.5);
        assert!(contains(&area, &bottom));
        assert_eq!(bottom.x + bottom.width as i32, -20);
        let tiny = Rect {
            x: 100,
            y: -500,
            width: 160,
            height: 300,
        };
        assert!(bubble_bounds(POINT { x: 220, y: -490 }, &tiny, 2.) == tiny);
    }
    #[test]
    fn control_bounds_use_physical_pixels_and_reject_unsafe_edges() {
        let desktop = Rect {
            x: -1920,
            y: -100,
            width: 3840,
            height: 1080,
        };
        let control = Rect {
            x: -101,
            y: 20,
            width: 100,
            height: 50,
        };
        let point = Rect {
            x: -100,
            y: 20,
            width: 1,
            height: 1,
        };
        assert!(valid_control(&control, &point, &desktop));
        for bad in [
            Rect {
                width: 3,
                ..control.clone()
            },
            Rect {
                width: u32::MAX,
                ..control.clone()
            },
            Rect {
                y: i32::MAX,
                ..control.clone()
            },
            Rect {
                x: -200,
                ..control.clone()
            },
            Rect {
                y: -101,
                height: 200,
                ..control.clone()
            },
            desktop.clone(),
        ] {
            assert!(!valid_control(&bad, &point, &desktop));
        }
    }
    #[test]
    fn focus_transfer_excludes_minimized_and_snapink_windows() {
        let own = std::process::id();
        assert!(!eligible(true, true, 0, own + 1));
        assert!(!eligible(true, false, 0, own));
        assert!(!eligible(true, false, 1, own + 1));
        assert!(eligible(true, false, 0, own + 1));
    }
    #[test]
    fn filters_hidden_minimized_cloaked_and_own_windows() {
        let other = std::process::id() + 1;
        assert!(eligible(true, false, 0, other));
        assert!(!eligible(false, false, 0, other));
        assert!(!eligible(true, true, 0, other));
        assert!(!eligible(true, false, 2, other));
        assert!(!eligible(true, false, 0, std::process::id()));
        assert!(rect(RECT::default()).is_none());
    }
    #[test]
    #[ignore = "requires an interactive Windows desktop"]
    fn physical_capture_smoke() {
        let displays = enumerate().unwrap();
        assert!(displays.iter().any(|d| d.monitor.primary));
        for display in displays {
            let frame = grab(display.monitor.bounds).unwrap();
            assert_eq!(frame.rgba.len(), byte_len(&frame.bounds).unwrap());
            assert!(frame.rgba.chunks_exact(4).all(|p| p[3] == 255));
        }
    }
}
