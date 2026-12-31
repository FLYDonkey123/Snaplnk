use crate::ipc::types::{Frame, FrameFormat, Rect};
use std::{collections::VecDeque, sync::Mutex};
use tauri::http::{Request, Response};

const LIMIT: usize = 128 * 1024 * 1024;
struct Entry {
    meta: Frame,
    bytes: Vec<u8>,
}

#[derive(Default)]
pub struct FrameStore(Mutex<VecDeque<Entry>>);

impl FrameStore {
    pub fn insert(
        &self,
        bounds: Rect,
        format: FrameFormat,
        bytes: Vec<u8>,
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
        while entries.len() >= 16
            || entries.iter().map(|e| e.bytes.len()).sum::<usize>() + bytes.len() > LIMIT
        {
            entries.pop_front();
        }
        entries.push_back(Entry {
            meta: meta.clone(),
            bytes,
        });
        Ok(meta)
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
            if let Ok(entries) = self.0.lock() {
                if let Some(e) = entries
                    .iter()
                    .find(|e| Some(e.meta.frame_id.as_str()) == uri.path().strip_prefix('/'))
                {
                    let mime = match e.meta.format {
                        FrameFormat::Rgba => "application/octet-stream",
                        FrameFormat::Png => "image/png",
                        FrameFormat::Bmp => "image/bmp",
                    };
                    return response
                        .header("Content-Type", mime)
                        .body(e.bytes.clone())
                        .unwrap();
                }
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
}
