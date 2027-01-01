use crate::{ipc::types::Rect, platform::byte_len};
use image::{codecs::png::PngDecoder, ImageDecoder};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, BufReader, Cursor, Read, Write},
    path::PathBuf,
    sync::{Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const MAX_ITEMS: usize = 30;
const MAX_BYTES: u64 = 100 * 1024 * 1024;

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    Capture,
    Scroll,
    Pin,
    Ink,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItem {
    pub id: String,
    created_at: u64,
    width: u32,
    height: u32,
    size_bytes: u64,
    source: Source,
}

impl HistoryItem {
    fn bounds(&self) -> Rect {
        Rect {
            x: 0,
            y: 0,
            width: self.width,
            height: self.height,
        }
    }
}

// All readers and writers share this lock. No image or index is retained between requests.
pub struct History {
    dir: PathBuf,
    transaction: Mutex<()>,
    max_bytes: u64,
}

fn valid_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
}

impl History {
    pub fn new(dir: PathBuf) -> Self {
        let history = Self {
            dir,
            transaction: Mutex::new(()),
            max_bytes: MAX_BYTES,
        };
        // An interrupted transaction can leave an unpublished PNG or a staged
        // index. Never clean up files on the basis of an unreadable index.
        if history.dir.is_dir() {
            if let Ok(items) = history.read() {
                let _ = history.sweep(&items);
            }
        }
        history
    }

    fn lock(&self) -> io::Result<MutexGuard<'_, ()>> {
        self.transaction
            .lock()
            .map_err(|_| io::Error::other("history busy"))
    }

    fn png(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.png"))
    }

    fn read(&self) -> io::Result<Vec<HistoryItem>> {
        let path = self.dir.join("index.json");
        let file = match fs::File::open(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            result => result?,
        };
        // Thirty compact records are under 8 KiB. Bound unexpected disk input.
        let items: Vec<HistoryItem> =
            serde_json::from_reader(BufReader::new(file.take(64 * 1024)))?;
        // Never construct paths from unchecked index or IPC values.
        let mut valid = Vec::new();
        for item in items {
            if !valid_id(&item.id)
                || byte_len(&item.bounds()).is_err()
                || item.size_bytes > self.max_bytes
            {
                continue;
            }
            let meta = match fs::symlink_metadata(self.png(&item.id)) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                result => result?,
            };
            if meta.is_file() && meta.len() == item.size_bytes {
                valid.push(item);
            }
        }
        valid.sort_by_key(|item| std::cmp::Reverse(item.created_at));
        Ok(valid)
    }

    fn write_atomic(&self, name: &str, bytes: &[u8]) -> io::Result<()> {
        let mut temp = tempfile::Builder::new()
            .prefix(".history-")
            .tempfile_in(&self.dir)?;
        temp.write_all(bytes)?;
        temp.as_file().sync_all()?;
        temp.persist(self.dir.join(name)).map_err(|e| e.error)?;
        Ok(())
    }

    // The index is the commit point. A crash on either side can leave an orphan,
    // but never a committed reference to a partially written image.
    fn sweep(&self, items: &[HistoryItem]) -> io::Result<()> {
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let orphan = name
                .strip_suffix(".png")
                .is_some_and(|id| valid_id(id) && !items.iter().any(|item| item.id == id));
            if (orphan || name.starts_with(".history-")) && entry.file_type()?.is_file() {
                fs::remove_file(entry.path())?;
            }
        }
        Ok(())
    }

    fn commit(&self, mut items: Vec<HistoryItem>, png: Option<&[u8]>) -> io::Result<()> {
        items.truncate(MAX_ITEMS);
        let mut total: u64 = items.iter().map(|item| item.size_bytes).sum();
        // Count index.json too. Keep insertion order for captures in the same millisecond.
        let index = loop {
            let index = serde_json::to_vec(&items)?;
            if total + index.len() as u64 <= self.max_bytes {
                break index;
            }
            if items.len() <= 1 {
                return Err(io::Error::other("image exceeds history budget"));
            }
            if let Some(oldest) = items.pop() {
                total -= oldest.size_bytes;
            }
        };
        fs::create_dir_all(&self.dir)?;
        if let Some(data) = png {
            self.write_atomic(&format!("{}.png", items[0].id), data)?;
        }
        if let Err(err) = self.write_atomic("index.json", &index) {
            if png.is_some() {
                let _ = fs::remove_file(self.png(&items[0].id));
            }
            return Err(err);
        }
        self.sweep(&items)
    }

    pub fn archive(&self, bounds: &Rect, png: &[u8], source: Source) -> io::Result<()> {
        let _lock = self.lock()?;
        let mut items = self.read()?;
        let item = HistoryItem {
            id: Uuid::new_v4().to_string(),
            created_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            width: bounds.width,
            height: bounds.height,
            size_bytes: png.len() as u64,
            source,
        };
        items.insert(0, item);
        self.commit(items, Some(png))
    }

    pub fn list(&self) -> io::Result<Vec<HistoryItem>> {
        let _lock = self.lock()?;
        self.read()
    }

    pub fn load(&self, id: &str) -> io::Result<(Rect, Vec<u8>)> {
        let _lock = self.lock()?;
        let item = self
            .read()?
            .into_iter()
            .find(|item| item.id == id)
            .ok_or(io::ErrorKind::NotFound)?;
        let png = fs::read(self.png(&item.id))?;
        let decoder = PngDecoder::new(Cursor::new(&png))
            .map_err(|_| io::Error::other("invalid history PNG"))?;
        if decoder.dimensions() != (item.width, item.height) {
            return Err(io::Error::other("incorrect history dimensions"));
        }
        drop(decoder);
        Ok((item.bounds(), png))
    }

    pub fn delete(&self, id: &str) -> io::Result<()> {
        let _lock = self.lock()?;
        let mut items = self.read()?;
        let index = items
            .iter()
            .position(|item| item.id == id)
            .ok_or(io::ErrorKind::NotFound)?;
        items.remove(index);
        self.commit(items, None)
    }

    pub fn clear(&self) -> io::Result<()> {
        let _lock = self.lock()?;
        self.commit(Vec::new(), None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        frames::FrameStore,
        ipc::{capture::Capture, types::FrameFormat},
    };
    use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
    use serde_json::json;

    fn png() -> (Rect, Vec<u8>) {
        let bounds = Rect {
            x: -132,
            y: 1,
            width: 2,
            height: 1,
        };
        let mut bytes = Vec::new();
        PngEncoder::new(&mut bytes)
            .write_image(
                &[1, 2, 3, 255, 4, 5, 6, 255],
                2,
                1,
                ExtendedColorType::Rgba8,
            )
            .unwrap();
        (bounds, bytes)
    }

    #[test]
    fn newest_first_count_eviction_and_reopen() {
        let temp = tempfile::tempdir().unwrap();
        let history = History::new(temp.path().join("history"));
        let (bounds, bytes) = png();
        assert!(history.list().unwrap().is_empty());
        history.archive(&bounds, &bytes, Source::Pin).unwrap();
        let oldest = history.list().unwrap().remove(0);
        for _ in 0..29 {
            history.archive(&bounds, &bytes, Source::Capture).unwrap();
        }
        assert!(history.png(&oldest.id).exists());
        history.archive(&bounds, &bytes, Source::Scroll).unwrap();
        assert!(!history.png(&oldest.id).exists());
        let reopened = History::new(history.dir.clone());
        let items = reopened.list().unwrap();
        assert_eq!(items.len(), 30);
        assert_eq!(fs::read_dir(&history.dir).unwrap().count(), 31);
        assert!(matches!(items[0].source, Source::Scroll));
        assert!(items.windows(2).all(|w| w[0].created_at >= w[1].created_at));
        let index = fs::read(history.dir.join("index.json")).unwrap();
        assert_eq!(serde_json::to_vec(&items).unwrap(), index);
    }

    #[test]
    fn byte_limit_includes_index_and_rejects_oversize_without_losing_last_item() {
        let temp = tempfile::tempdir().unwrap();
        let mut history = History::new(temp.path().into());
        assert_eq!(history.max_bytes, 100 * 1024 * 1024);
        let (bounds, bytes) = png();
        history.max_bytes = bytes.len() as u64 + 200;
        history.archive(&bounds, &bytes, Source::Pin).unwrap();
        let first = history.list().unwrap().remove(0);
        history.archive(&bounds, &bytes, Source::Capture).unwrap();
        assert!(!history.png(&first.id).exists());
        let size: u64 = fs::read_dir(temp.path())
            .unwrap()
            .map(|entry| entry.unwrap().metadata().unwrap().len())
            .sum();
        assert!(size <= history.max_bytes);
        let last = history.list().unwrap().remove(0);
        assert!(history
            .archive(&bounds, &vec![1; 300], Source::Capture)
            .is_err());
        assert_eq!(history.list().unwrap()[0].id, last.id);
    }

    #[test]
    fn load_on_demand_delete_clear_and_ignore_unrelated_files() {
        let temp = tempfile::tempdir().unwrap();
        let history = History::new(temp.path().into());
        let (bounds, bytes) = png();
        let store = FrameStore::default();
        let other = temp.path().join("other.png");
        fs::write(&other, &bytes).unwrap();
        history.archive(&bounds, &bytes, Source::Ink).unwrap();
        history.archive(&bounds, &bytes, Source::Pin).unwrap();
        let items = history.list().unwrap();
        let id = &items[0].id;
        let (bounds, png) = history.load(id).unwrap();
        let frame = Capture::default()
            .install(&store, None, bounds, png)
            .ok()
            .unwrap();
        assert_eq!((frame.bounds.width, frame.bounds.height), (2, 1));
        assert!(frame.format == FrameFormat::Png);
        assert_eq!(&**store.get(&frame.frame_id).unwrap().1, bytes.as_slice());
        assert!(history.delete("../other").is_err());
        assert!(history.load("other").is_err());
        history.delete(id).unwrap();
        assert!(!history.png(id).exists());
        assert!(history.load(id).is_err());
        assert_eq!(history.list().unwrap().len(), 1);
        assert!(store.get(&frame.frame_id).is_some());
        history.clear().unwrap();
        assert!(history.list().unwrap().is_empty());
        assert!(!history.png(&items[1].id).exists());
        assert!(other.exists());
        assert_eq!(
            fs::read_to_string(temp.path().join("index.json")).unwrap(),
            "[]"
        );
    }

    #[test]
    fn failed_atomic_index_replace_rolls_back_png_and_temp_files() {
        let temp = tempfile::tempdir().unwrap();
        let history = History::new(temp.path().into());
        let (_, bytes) = png();
        let id = Uuid::new_v4().to_string();
        let item = HistoryItem {
            id: id.clone(),
            created_at: 0,
            width: 2,
            height: 1,
            source: Source::Scroll,
            size_bytes: bytes.len() as u64,
        };
        fs::create_dir(temp.path().join("index.json")).unwrap();
        assert!(history.commit(vec![item], Some(&bytes)).is_err());
        assert!(!history.png(&id).exists());
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[test]
    fn reopen_sweeps_uncommitted_images_but_preserves_an_unreadable_index() {
        let temp = tempfile::tempdir().unwrap();
        let history = History::new(temp.path().into());
        let (bounds, bytes) = png();
        history.archive(&bounds, &bytes, Source::Capture).unwrap();
        let committed = history.list().unwrap().remove(0);
        let orphan = history.png(&Uuid::new_v4().to_string());
        let staged = temp.path().join(".history-interrupted");
        fs::write(&orphan, bytes).unwrap();
        fs::write(&staged, b"[").unwrap();
        let reopened = History::new(temp.path().into());
        assert!(!orphan.exists() && !staged.exists());
        assert!(reopened.png(&committed.id).exists());
        fs::write(temp.path().join("index.json"), b"[").unwrap();
        let damaged = History::new(temp.path().into());
        assert!(damaged.list().is_err());
        assert!(damaged.png(&committed.id).exists());
        damaged.clear().unwrap();
        assert!(damaged.list().unwrap().is_empty());
    }

    #[test]
    fn item_wire_contract() {
        for (source, expected) in [
            (Source::Capture, "capture"),
            (Source::Scroll, "scroll"),
            (Source::Ink, "ink"),
            (Source::Pin, "pin"),
        ] {
            let item = HistoryItem {
                id: "key".into(),
                created_at: 123,
                width: 2,
                height: 1,
                size_bytes: 80,
                source,
            };
            assert_eq!(
                serde_json::to_value(&item).unwrap(),
                json!({"id":"key","createdAt":123,
                "width":2,"height":1,"sizeBytes":80,"source":expected})
            );
        }
    }
}
