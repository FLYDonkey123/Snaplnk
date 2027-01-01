use crate::ipc::types::{Frame, FrameFormat, Rect};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::http::{Request, Response};

const LIMIT: usize = 128 * 1024 * 1024;
struct Entry {
    meta: Frame,
    bytes: Arc<Vec<u8>>,
    live: bool,
    ink: bool,
    touched: Instant,
}

#[derive(Clone, Default)]
pub struct FrameStore(Arc<Mutex<VecDeque<Entry>>>);

impl FrameStore {
    pub fn insert(
        &self,
        bounds: Rect,
        format: FrameFormat,
        bytes: Vec<u8>,
    ) -> Result<Frame, &'static str> {
        self.put(bounds, format, bytes, false, false, None)
    }

    pub fn ink_png(&self, bounds: Rect, bytes: Vec<u8>) -> Result<Frame, &'static str> {
        self.put(bounds, FrameFormat::Png, bytes, false, true, None)
    }
    pub fn is_ink(&self, id: &str) -> bool {
        self.0
            .lock()
            .is_ok_and(|entries| entries.iter().any(|e| e.meta.frame_id == id && e.ink))
    }

    /// A visible pin or current capture must never silently lose its backing frame.
    pub fn live_png(&self, bounds: Rect, bytes: Vec<u8>) -> Result<Frame, &'static str> {
        self.put(bounds, FrameFormat::Png, bytes, true, false, None)
    }

    pub(crate) fn replace_live_png(
        &self,
        previous: &str,
        bounds: Rect,
        bytes: Vec<u8>,
    ) -> Result<Frame, &'static str> {
        self.put(bounds, FrameFormat::Png, bytes, true, false, Some(previous))
    }

    pub fn get(&self, id: &str) -> Option<(Frame, Arc<Vec<u8>>)> {
        self.0
            .lock()
            .ok()?
            .iter_mut()
            .find(|e| e.meta.frame_id == id)
            .map(|e| {
                e.touched = Instant::now();
                (e.meta.clone(), e.bytes.clone())
            })
    }

    fn put(
        &self,
        bounds: Rect,
        format: FrameFormat,
        bytes: Vec<u8>,
        live: bool,
        ink: bool,
        replace: Option<&str>,
    ) -> Result<Frame, &'static str> {
        if bounds.width == 0 || bounds.height == 0 || bytes.is_empty() || bytes.len() > LIMIT {
            return Err("invalid frame size");
        }
        let valid = match format {
            FrameFormat::Rgba => {
                (bounds.width as usize)
                    .checked_mul(bounds.height as usize)
                    .and_then(|n| n.checked_mul(4))
                    == Some(bytes.len())
            }
            FrameFormat::Png => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
            FrameFormat::Bmp => bytes.starts_with(b"BM"),
        };
        if !valid {
            return Err("invalid frame data");
        }
        let meta = Frame {
            frame_id: uuid::Uuid::new_v4().to_string(),
            bounds,
            format,
        };
        let mut entries = self.0.lock().map_err(|_| "frame store unavailable")?;
        // A long image may only fit once the original desktop frame is released.
        // Check every condition that can fail before retiring the live frame.
        if let Some(id) = replace {
            let index = entries
                .iter()
                .position(|e| e.live && e.meta.frame_id == id)
                .ok_or("capture frame unavailable")?;
            let other_live: usize = entries
                .iter()
                .filter(|e| e.live && e.meta.frame_id != id)
                .map(|e| e.bytes.len())
                .sum();
            if other_live + bytes.len() > LIMIT {
                return Err("live frame capacity reached");
            }
            entries.remove(index);
        }
        while entries.len() >= 16
            || entries.iter().map(|e| e.bytes.len()).sum::<usize>() + bytes.len() > LIMIT
        {
            let index = entries
                .iter()
                .position(|e| !e.live)
                .ok_or("live frame capacity reached")?;
            entries.remove(index);
        }
        entries.push_back(Entry {
            meta: meta.clone(),
            bytes: Arc::new(bytes),
            live,
            ink,
            touched: Instant::now(),
        });
        Ok(meta)
    }

    pub(crate) fn release_idle(&self, now: Instant) {
        if let Ok(mut entries) = self.0.lock() {
            entries.retain(|entry| {
                entry.live
                    || now.saturating_duration_since(entry.touched) < Duration::from_secs(300)
            });
        }
    }

    pub fn remove(&self, id: &str) {
        if let Ok(mut entries) = self.0.lock() {
            entries.retain(|e| e.meta.frame_id != id)
        }
    }

    pub fn respond(&self, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
        let uri = req.uri();
        let response = Response::builder()
            .header("Cache-Control", "no-store")
            .header("X-Content-Type-Options", "nosniff")
            .header(
                "Access-Control-Allow-Origin",
                if cfg!(dev) {
                    "http://127.0.0.1:1420"
                } else if cfg!(windows) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                },
            );
        if req.method() != "GET" {
            return response.status(405).body(vec![]).unwrap();
        }
        if uri.host() == Some("frame") && uri.query().is_none() {
            if let Some((meta, bytes)) = uri.path().strip_prefix('/').and_then(|id| self.get(id)) {
                let mime = match meta.format {
                    FrameFormat::Rgba => "application/octet-stream",
                    FrameFormat::Png => "image/png",
                    FrameFormat::Bmp => "image/bmp",
                };
                return response
                    .header("Content-Type", mime)
                    .body(bytes.as_ref().clone())
                    .unwrap();
            }
        }
        response.status(404).body(vec![]).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rect() -> Rect {
        Rect {
            x: -5,
            y: 0,
            width: 1,
            height: 1,
        }
    }
    fn request(id: &str) -> Request<Vec<u8>> {
        Request::get(format!("snapink://frame/{id}"))
            .body(vec![])
            .unwrap()
    }
    #[test]
    fn bytes_are_binary_and_expire() {
        let store = FrameStore::default();
        assert!(store.insert(rect(), FrameFormat::Rgba, vec![0]).is_err());
        let f = store
            .insert(rect(), FrameFormat::Rgba, vec![12, 34, 56, 255])
            .ok()
            .unwrap();
        let req = request(&f.frame_id);
        let response = store.respond(&req);
        assert_eq!(response.body(), &[12, 34, 56, 255]);
        assert_eq!(response.headers()["Cache-Control"], "no-store");
        store.remove(&f.frame_id);
        assert_eq!(store.respond(&req).status(), 404);
    }
    #[test]
    fn encoded_frames_keep_mime_and_payload() {
        let store = FrameStore::default();
        for (format, bytes, mime) in [
            (FrameFormat::Png, b"\x89PNG\r\n\x1a\n".to_vec(), "image/png"),
            (FrameFormat::Bmp, b"BM".to_vec(), "image/bmp"),
        ] {
            let f = store.insert(rect(), format, bytes.clone()).unwrap();
            let response = store.respond(&request(&f.frame_id));
            assert_eq!(response.headers()["Content-Type"], mime);
            assert_eq!(response.body(), &bytes);
        }
    }
    #[test]
    fn ink_origin_expires_with_frame() {
        let store = FrameStore::default();
        let png = b"\x89PNG\r\n\x1a\n".to_vec();
        let ink = store.ink_png(rect(), png.clone()).unwrap();
        let pin = store.live_png(rect(), png).unwrap();
        assert!(store.is_ink(&ink.frame_id));
        assert!(!store.is_ink(&pin.frame_id));
        store.remove(&ink.frame_id);
        assert!(!store.is_ink(&ink.frame_id));
    }
    #[test]
    fn live_frames_require_explicit_release() {
        let store = FrameStore::default();
        let make = || store.live_png(rect(), b"\x89PNG\r\n\x1a\n".to_vec());
        let first = make().unwrap();
        for _ in 1..16 {
            make().unwrap();
        }
        assert!(make().is_err());
        assert!(store.get(&first.frame_id).is_some());
        store.remove(&first.frame_id);
        assert!(store.get(&first.frame_id).is_none());
        assert!(make().is_ok());
    }
    #[test]
    fn oldest_is_evicted() {
        let store = FrameStore::default();
        let first = store
            .insert(rect(), FrameFormat::Rgba, vec![0; 4])
            .ok()
            .unwrap();
        for _ in 0..16 {
            assert!(store.insert(rect(), FrameFormat::Rgba, vec![0; 4]).is_ok())
        }
        assert_eq!(store.respond(&request(&first.frame_id)).status(), 404);
    }
    #[test]
    fn idle_sweep_only_releases_unowned_frames() {
        let store = FrameStore::default();
        let png = b"\x89PNG\r\n\x1a\n".to_vec();
        let live = store.live_png(rect(), png.clone()).unwrap();
        let temp = store.ink_png(rect(), png).unwrap();
        let now = Instant::now();
        store.release_idle(now + Duration::from_secs(299));
        assert!(store.is_ink(&temp.frame_id));
        store.release_idle(now + Duration::from_secs(300));
        assert!(store.get(&temp.frame_id).is_none());
        assert!(store.get(&live.frame_id).is_some());
    }
}
