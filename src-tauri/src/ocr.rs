use crate::ipc::types::Rect;
use image::{
    imageops::{self, FilterType},
    RgbaImage,
};
use ort::{session::Session, value::Tensor};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

struct Asset {
    name: &'static str,
    url: &'static str,
    var: &'static str,
    size: u64,
    sha: &'static str,
}
// RapidAI RapidOCR v3.10.0 mobile exports of PaddleOCR (Apache-2.0).
// Mirrors may change the URL but never the pinned content.
const ASSETS: [Asset; 3] = [
    Asset {
        name: "det.onnx",
        var: "SNAPINK_OCR_DET_URL",
        url: "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv4/det/ch_PP-OCRv4_det_mobile.onnx",
        size: 4745517,
        sha: "d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9",
    },
    Asset {
        name: "rec.onnx",
        var: "SNAPINK_OCR_REC_URL",
        url: "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv4/rec/ch_PP-OCRv4_rec_mobile.onnx",
        size: 10857958,
        sha: "48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b",
    },
    Asset {
        name: "dict.txt",
        var: "SNAPINK_OCR_DICT_URL",
        url: "https://cdn.jsdelivr.net/gh/PaddlePaddle/PaddleOCR@release/2.7/ppocr/utils/ppocr_keys_v1.txt",
        size: 26249,
        sha: "28b2362ad4ab2dc38769aa72feb535e3a9ddb3fd2a7585a05920e6393b1dc7f7",
    },
];
impl Asset {
    fn valid(&self, dir: &Path) -> bool {
        let path = dir.join(self.name);
        fs::metadata(&path).is_ok_and(|m| m.len() == self.size)
            && fs::read(path).is_ok_and(|data| format!("{:x}", Sha256::digest(data)) == self.sha)
    }
}
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    state: &'static str,
    version: &'static str,
    dir: PathBuf,
    model_dir: PathBuf,
    files: Vec<&'static str>,
    downloaded_bytes: u64,
    total_bytes: u64,
    progress: f64,
    error: Option<String>,
}
impl Status {
    fn scan(dir: &Path) -> Self {
        let total_bytes = ASSETS.iter().map(|a| a.size).sum();
        let downloaded_bytes = ASSETS.iter().filter(|a| a.valid(dir)).map(|a| a.size).sum();
        Self {
            state: if total_bytes == downloaded_bytes {
                "ready"
            } else {
                "not_downloaded"
            },
            version: "PP-OCRv4",
            dir: dir.into(),
            model_dir: dir.into(),
            files: ASSETS.iter().map(|a| a.name).collect(),
            downloaded_bytes,
            total_bytes,
            progress: downloaded_bytes as f64 / total_bytes as f64,
            error: None,
        }
    }
}
fn clean(dir: &Path, models: bool) -> std::io::Result<()> {
    for asset in &ASSETS {
        let file = dir.join(asset.name);
        for path in [Some(file.with_extension("part")), models.then_some(file)]
            .into_iter()
            .flatten()
        {
            if let Err(e) = fs::remove_file(path) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(e);
                }
            }
        }
    }
    Ok(())
}
fn allowed(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        || (url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost")))
}
fn mirror(asset: &Asset, raw: &str) -> Result<reqwest::Url, String> {
    let raw = raw.trim();
    reqwest::Url::parse(if raw.is_empty() { asset.url } else { raw })
        .ok()
        .filter(allowed)
        .ok_or_else(|| "模型镜像必须使用 HTTPS 或本地回环地址".into())
}

async fn fetch(
    asset: &Asset,
    dir: &Path,
    url: &str,
    mut progress: impl FnMut(u64),
) -> Result<(), String> {
    let url = mirror(asset, url)?;
    // ModelScope rejects requests without a User-Agent.
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if !allowed(attempt.url()) || attempt.previous().len() >= 10 {
                attempt.error("invalid model redirect")
            } else {
                attempt.follow()
            }
        }))
        .user_agent(concat!("SnapInk/", env!("CARGO_PKG_VERSION")));
    if matches!(url.host_str(), Some("127.0.0.1" | "localhost")) {
        builder = builder.no_proxy();
    }
    let client = builder
        .timeout(Duration::from_secs(300))
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "下载服务不可用")?;
    let mut response = client
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| match e.status() {
            Some(status) => format!("下载 {} 失败，HTTP {}", asset.name, status.as_u16()),
            None => format!("下载 {} 失败，请检查网络或镜像", asset.name),
        })?;
    let path = dir.join(asset.name);
    let part = path.with_extension("part");
    let mut file = fs::File::create_new(&part).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut size = 0;
    while let Some(bytes) = response.chunk().await.map_err(|_| "模型下载中断")? {
        size += bytes.len() as u64;
        if size > asset.size {
            return Err("模型大小异常".into());
        }
        file.write_all(&bytes).map_err(|e| e.to_string())?;
        hash.update(&bytes);
        progress(size);
    }
    if size != asset.size || format!("{:x}", hash.finalize()) != asset.sha {
        return Err(format!("{} SHA-256 校验失败", asset.name));
    }
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    fs::rename(part, path).map_err(|e| e.to_string())
}

#[derive(Default)]
struct Control {
    cancel: Option<oneshot::Sender<()>>,
    stopping: usize,
}
// Keep new downloads out until every pending cancellation/deletion has drained.
// Dropping a waiting IPC future must also remove its reservation.
struct Stop<'a>(&'a Mutex<Control>);
impl Drop for Stop<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().stopping -= 1;
    }
}
#[derive(Default)]
pub struct Models {
    operation: Arc<AsyncMutex<()>>,
    control: Mutex<Control>,
    status: Mutex<Option<Status>>,
    cache: Arc<Mutex<Option<Cached<Engine>>>>,
}
impl Models {
    pub fn status(&self, dir: &Path) -> Status {
        let mut current = self.status.lock().unwrap();
        if current
            .as_ref()
            .is_some_and(|s| matches!(s.state, "downloading" | "error"))
        {
            return current.clone().unwrap();
        }
        current.take();
        drop(current);
        Status::scan(dir)
    }
    fn stop(&self) -> Stop<'_> {
        let mut control = self.control.lock().unwrap();
        control.stopping += 1;
        if let Some(tx) = control.cancel.take() {
            let _ = tx.send(());
        }
        Stop(&self.control)
    }
    pub async fn cancel(&self) {
        let _stop = self.stop();
        let _wait = self.operation.lock().await;
    }
    pub async fn delete(&self, dir: &Path) -> Result<Status, String> {
        let _stop = self.stop();
        let guard = self.operation.clone().lock_owned().await;
        let cache = self.cache.clone();
        let dir = dir.to_owned();
        let (status, _guard) = tokio::task::spawn_blocking(move || {
            let mut cache = cache.lock().map_err(|_| "OCR 引擎不可用")?;
            cache.take();
            clean(&dir, true).map_err(|e| e.to_string())?;
            Ok::<_, String>((Status::scan(&dir), guard))
        })
        .await
        .map_err(|e| e.to_string())??;
        self.status.lock().unwrap().take();
        Ok(status)
    }
    pub async fn download(&self, dir: &Path, notify: impl Fn(Status)) -> Result<(), String> {
        self.download_with(dir, notify, |asset| {
            std::env::var(asset.var).unwrap_or_else(|_| asset.url.into())
        })
        .await
    }
    async fn download_with(
        &self,
        dir: &Path,
        notify: impl Fn(Status),
        url: impl Fn(&Asset) -> String,
    ) -> Result<(), String> {
        // Acquire the operation and install its unique cancellation channel atomically.
        let (_guard, rx) = {
            let mut control = self.control.lock().unwrap();
            if control.stopping != 0 {
                return Err("模型正在取消或删除".into());
            }
            let guard = self
                .operation
                .try_lock()
                .map_err(|_| "模型管理任务正在进行")?;
            let (tx, rx) = oneshot::channel();
            control.cancel = Some(tx);
            (guard, rx)
        };
        let publish = |s: Status| {
            *self.status.lock().unwrap() = Some(s.clone());
            notify(s)
        };
        let mut state = Status::scan(dir);
        state.state = "downloading";
        publish(state.clone());
        let transfer = async {
            fs::create_dir_all(dir)
                .and_then(|_| clean(dir, false))
                .map_err(|e| e.to_string())?;
            for asset in &ASSETS {
                if asset.valid(dir) {
                    continue;
                }
                let url = url(asset);
                let base = state.downloaded_bytes;
                let mut last = 0;
                fetch(asset, dir, &url, |n| {
                    if n - last >= 65536 || n == asset.size {
                        last = n;
                        state.downloaded_bytes = base + n;
                        state.progress = state.downloaded_bytes as f64 / state.total_bytes as f64;
                        publish(state.clone())
                    }
                })
                .await?;
            }
            Ok::<_, String>(())
        };
        let result = tokio::select! {
            biased;
            _ = rx => Ok(()),
            result = transfer => result,
        };
        self.control.lock().unwrap().cancel.take();
        let result = result.and(clean(dir, false).map_err(|e| e.to_string()));
        let mut status = Status::scan(dir);
        if let Err(e) = &result {
            status.state = "error";
            status.error = Some(e.clone())
        }
        publish(status);
        result
    }
    pub fn release_idle(&self) {
        if let Ok(mut cache) = self.cache.try_lock() {
            expire(&mut cache, Instant::now())
        }
    }
    pub fn recognize(&self, dir: &Path, img: &RgbaImage) -> Result<Vec<Block>, String> {
        let mut cache = self.cache.lock().map_err(|_| "OCR 引擎不可用")?;
        if cache.is_none() {
            if Status::scan(dir).state != "ready" {
                return Err("MODEL_NOT_DOWNLOADED".into());
            }
            *cache = Some(Cached {
                engine: Engine::load(dir)?,
                last: Instant::now(),
            });
        }
        let cached = cache.as_mut().unwrap();
        let result = cached.engine.run(img);
        cached.last = Instant::now();
        result
    }
}
struct Cached<T> {
    engine: T,
    last: Instant,
}
fn expire<T>(slot: &mut Option<Cached<T>>, now: Instant) {
    if slot
        .as_ref()
        .is_some_and(|s| now.duration_since(s.last) >= Duration::from_secs(300))
    {
        slot.take();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    pub id: String,
    pub text: String,
    pub confidence: f32,
    #[serde(rename = "box")]
    pub rect: Rect,
    pub bounds: Rect,
    pub bg_color: String,
    pub fg_color: String,
}
pub fn colors(img: &RgbaImage, r: &Rect) -> (String, String) {
    let mut bins = [[0u32; 4]; 4096];
    let step = ((r.width as f64 * r.height as f64 / 20000.).sqrt() as usize).max(1);
    for y in (r.y as u32..r.y as u32 + r.height).step_by(step) {
        for x in (r.x as u32..r.x as u32 + r.width).step_by(step) {
            let [a, b, c, _] = img.get_pixel(x, y).0;
            let bin =
                &mut bins[((a as usize >> 4) << 8) | ((b as usize >> 4) << 4) | (c as usize >> 4)];
            bin[0] += 1;
            bin[1] += a as u32;
            bin[2] += b as u32;
            bin[3] += c as u32;
        }
    }
    let rgb = |p: &[u32; 4]| [p[1] / p[0], p[2] / p[0], p[3] / p[0]];
    let bg = rgb(bins.iter().max_by_key(|p| p[0]).unwrap());
    let encode = |[r, g, b]: [u32; 3]| format!("#{r:02x}{g:02x}{b:02x}");
    let fg = bins
        .iter()
        .filter(|p| p[0] > 0)
        .max_by_key(|p| {
            let v = rgb(p);
            let diff = (0..3).map(|i| bg[i].abs_diff(v[i]).pow(2)).sum::<u32>();
            diff as u64 * (p[0].min(50) as u64)
        })
        .unwrap();
    (encode(bg), encode(rgb(fg)))
}

// Threshold the DB probability map, then expand each connected text kernel in source pixels.
fn boxes(map: &[f32], w: usize, h: usize, (sw, sh): (u32, u32)) -> Vec<Rect> {
    let mut mask: Vec<_> = map.iter().map(|p| *p > 0.3).collect();
    let mut out = Vec::new();
    let mut stack = Vec::new();
    for start in 0..mask.len() {
        if !std::mem::take(&mut mask[start]) {
            continue;
        }
        stack.push(start);
        let (mut l, mut t, mut r, mut b) = (w, h, 0, 0);
        let mut count = 0;
        let mut score = 0.;
        while let Some(i) = stack.pop() {
            let (x, y) = (i % w, i / w);
            l = l.min(x);
            t = t.min(y);
            r = r.max(x);
            b = b.max(y);
            count += 1;
            score += map[i];
            for yy in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                for xx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                    let j = yy * w + xx;
                    if std::mem::take(&mut mask[j]) {
                        stack.push(j)
                    }
                }
            }
        }
        if count < 5 || score / (count as f32) < 0.5 {
            continue;
        }
        let pad = ((b + 1 - t).min(r + 1 - l) * 3 / 5).max(2);
        let x = (l.saturating_sub(pad) * sw as usize / w) as u32;
        let y = (t.saturating_sub(pad) * sh as usize / h) as u32;
        let right = ((r + 1 + pad).min(w) * sw as usize).div_ceil(w) as u32;
        let bottom = ((b + 1 + pad).min(h) * sh as usize).div_ceil(h) as u32;
        out.push(Rect {
            x: x as i32,
            y: y as i32,
            width: right - x,
            height: bottom - y,
        });
        if out.len() >= 1024 {
            break;
        }
    }
    out.sort_by_key(|r| (r.y / 10, r.x));
    out
}
fn ctc(data: &[f32], dictionary: &[String]) -> (String, f32) {
    let mut text = String::new();
    let mut previous = 0;
    let mut sum = 0.;
    let mut count = 0;
    for row in data.chunks_exact(dictionary.len() + 1) {
        let (i, &p) = row
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .unwrap();
        if i != 0 && previous != i {
            text.push_str(&dictionary[i - 1]);
            sum += p;
            count += 1
        }
        previous = i;
    }
    (text, sum / count.max(1) as f32)
}
fn input(img: &RgbaImage, width: usize, detect: bool) -> Vec<f32> {
    let plane = width * img.height() as usize;
    let mut data = vec![0.; plane * 3];
    for (x, y, p) in img.enumerate_pixels() {
        for c in 0..3 {
            let v = p[2 - c] as f32 / 255.;
            data[c * plane + y as usize * width + x as usize] = if detect {
                (v - [0.485, 0.456, 0.406][c]) / [0.229, 0.224, 0.225][c]
            } else {
                v * 2. - 1.
            };
        }
    }
    data
}
struct Engine {
    det: Session,
    rec: Session,
    dict: Vec<String>,
}
impl Engine {
    fn load(dir: &Path) -> Result<Self, String> {
        let load = |file: &str| -> Result<Session, String> {
            Session::builder()
                .map_err(|e| e.to_string())?
                .with_intra_threads(2)
                .map_err(|e| e.to_string())?
                .commit_from_file(dir.join(file))
                .map_err(|e| e.to_string())
        };
        let mut dict: Vec<String> = fs::read_to_string(dir.join("dict.txt"))
            .map_err(|e| e.to_string())?
            .lines()
            .map(str::to_owned)
            .collect();
        dict.push(" ".into());
        Ok(Self {
            det: load("det.onnx")?,
            rec: load("rec.onnx")?,
            dict,
        })
    }
    fn run(&mut self, img: &RgbaImage) -> Result<Vec<Block>, String> {
        let ratio = (1280. / img.width().max(img.height()) as f64).min(1.);
        let align = |n: u32| ((n as f64 * ratio / 32.).round() as usize).max(1) * 32;
        let (w, h) = (align(img.width()), align(img.height()));
        let scaled = imageops::resize(img, w as u32, h as u32, FilterType::Triangle);
        let tensor = Tensor::from_array(([1, 3, h, w], input(&scaled, w, true)))
            .map_err(|e| e.to_string())?;
        let detected = self
            .det
            .run(ort::inputs![tensor])
            .map_err(|e| e.to_string())?;
        let (_, map) = detected[0]
            .try_extract_tensor::<f32>()
            .map_err(|e| e.to_string())?;
        if map.len() != w * h {
            return Err("未知检测模型输出".into());
        }
        let mut blocks = Vec::new();
        for rect in boxes(map, w, h, img.dimensions()) {
            let crop =
                imageops::crop_imm(img, rect.x as u32, rect.y as u32, rect.width, rect.height);
            let width = (rect.width as u64 * 48)
                .div_ceil(rect.height as u64)
                .clamp(1, 2048) as usize;
            let line = imageops::resize(&*crop, width as u32, 48, FilterType::Triangle);
            let padded = width.max(320);
            let tensor = Tensor::from_array(([1, 3, 48, padded], input(&line, padded, false)))
                .map_err(|e| e.to_string())?;
            let result = self
                .rec
                .run(ort::inputs![tensor])
                .map_err(|e| e.to_string())?;
            let (shape, values) = result[0]
                .try_extract_tensor::<f32>()
                .map_err(|e| e.to_string())?;
            if shape.last().copied() != Some(self.dict.len() as i64 + 1) {
                return Err("字典不匹配".into());
            }
            let (text, confidence) = ctc(values, &self.dict);
            if text.trim().is_empty() || confidence < 0.4 {
                continue;
            }
            let (bg_color, fg_color) = colors(img, &rect);
            blocks.push(Block {
                id: format!("b-{}", blocks.len() + 1),
                text,
                confidence,
                rect: rect.clone(),
                bounds: rect,
                bg_color,
                fg_color,
            });
        }
        Ok(blocks)
    }
}

#[tokio::test]
#[ignore = "downloads production models; SNAPINK_OCR_FIXTURE must contain test.png with 123"]
async fn real_model_fixture() {
    let fixture = PathBuf::from(std::env::var_os("SNAPINK_OCR_FIXTURE").unwrap());
    let image = image::open(fixture.join("test.png")).unwrap().into_rgba8();
    let tmp = tempfile::tempdir().unwrap();
    let models = Models::default();
    models.download(tmp.path(), |_| {}).await.unwrap();
    assert_eq!(models.status(tmp.path()).state, "ready");
    assert!(models.cache.lock().unwrap().is_none());
    let blocks = models.recognize(tmp.path(), &image).unwrap();
    assert!(models.cache.lock().unwrap().is_some());
    println!("{}", serde_json::to_string(&blocks).unwrap());
    assert!(blocks.iter().any(|b| b.text.contains("123")));
    assert_eq!(
        models.delete(tmp.path()).await.unwrap().state,
        "not_downloaded"
    );
    assert!(models.cache.lock().unwrap().is_none());
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Read, net::TcpListener};
    fn serve(partial: bool) -> String {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = server.accept().unwrap();
            let mut buf = [0; 2048];
            stream.read(&mut buf).unwrap();
            let len = if partial { 10000 } else { 3 };
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {len}\r\nConnection: close\r\n\r\nabc"
            )
            .unwrap();
            if partial {
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let _ = stream.read(&mut buf);
            }
        });
        url
    }
    #[tokio::test]
    async fn mock_http_hash_and_cancel() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let models = Models::default();
        assert_eq!(models.status(dir).state, "not_downloaded");
        let asset = Asset {
            name: "det.onnx",
            size: 3,
            var: "",
            url: "",
            sha: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        };
        fetch(&asset, dir, &serve(false), |_| {}).await.unwrap();
        assert!(asset.valid(dir));
        assert!(!dir.join("det.part").exists());
        let bad = serve(false);
        assert!(models
            .download_with(dir, |_| {}, |_| bad.clone())
            .await
            .is_err());
        assert_eq!(models.status(dir).state, "error");
        assert!(!dir.join("det.part").exists());
        assert!(asset.valid(dir));
        let slow = serve(true);
        let download = models.download_with(dir, |_| {}, |_| slow.clone());
        let cancel = async {
            while !dir.join("det.part").exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert_eq!(models.status(dir).state, "downloading");
            models.cancel().await;
        };
        tokio::time::timeout(Duration::from_secs(4), async {
            let (result, ()) = tokio::join!(download, cancel);
            result.unwrap();
        })
        .await
        .unwrap();
        assert!(!dir.join("det.part").exists());
        assert_eq!(models.delete(dir).await.unwrap().state, "not_downloaded");
        assert!(!dir.join("det.onnx").exists());
    }
    #[test]
    fn idle_expiration() {
        let last = Instant::now();
        let mut slot = Some(Cached { engine: (), last });
        expire(&mut slot, last + Duration::from_secs(299));
        assert!(slot.is_some());
        expire(&mut slot, last + Duration::from_secs(300));
        assert!(slot.is_none());
    }
    #[test]
    fn kernels_ctc_colors() {
        let rect = boxes(&[1.; 16], 4, 4, (20, 10)).pop().unwrap();
        assert_eq!((rect.x, rect.y, rect.width, rect.height), (0, 0, 20, 10));
        let mut img = RgbaImage::from_pixel(20, 10, image::Rgba([255, 255, 255, 255]));
        for y in 2..8 {
            img.put_pixel(4, y, image::Rgba([20, 30, 40, 255]))
        }
        assert_eq!(colors(&img, &rect), ("#ffffff".into(), "#141e28".into()));
        let (text, p) = ctc(&[0., 1., 0., 1., 1., 0., 0., 1.], &["文".into()]);
        assert_eq!(text, "文文");
        assert_eq!(p, 1.);
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    #[test]
    fn mirror_policy() {
        let a = &ASSETS[0];
        assert_eq!(mirror(a, "  ").unwrap().as_str(), a.url);
        for url in [
            " https://example.org/a ",
            "http://localhost:8888",
            "http://127.0.0.1",
        ] {
            assert!(mirror(a, url).is_ok())
        }
        for url in [
            "file:///abc",
            "http://example.org",
            "http://localhost.example.org",
            "ftp://localhost",
        ] {
            assert!(mirror(a, url).is_err())
        }
    }
    #[tokio::test]
    async fn stop_blocks_new_generation_and_delete_does_not_block_runtime() {
        let models = Models::default();
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let stop = models.stop();
        assert!(models.download(dir, |_| {}).await.is_err());
        drop(stop);
        let cache = models.cache.clone();
        let (locked, ready) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            let _guard = cache.lock().unwrap();
            locked.send(()).unwrap();
            wait.recv_timeout(Duration::from_secs(3)).unwrap();
        });
        ready.await.unwrap();
        let (result, ()) = tokio::join!(biased;models.delete(dir),async{
        tokio::task::yield_now().await;
        assert!(models.download(dir,|_|{}).await.is_err());
        release.send(()).unwrap();
        });
        thread.join().unwrap();
        assert_eq!(result.unwrap().state, "not_downloaded");
    }
}
