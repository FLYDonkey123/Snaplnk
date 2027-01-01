use crate::{
    ipc::types::Rect,
    platform::{byte_len, Pixels, Result},
};

const MAX_HEIGHT: u32 = 20_000;
// Leave headroom for PNG overhead within FrameStore's 128 MiB per-store limit.
const MAX_PIXELS: u32 = 30 * 1024 * 1024;
const SAMPLE_COLUMNS: usize = 64;

pub struct ScrollCapture {
    image: Pixels,
    viewport: Rect,
    limit: u32,
    pub frames_count: u32,
    pub finished: bool,
}

impl ScrollCapture {
    pub fn check_rect(rect: &Rect) -> Result<()> {
        byte_len(rect)?;
        if rect.height > MAX_HEIGHT.min(MAX_PIXELS / rect.width) {
            return Err("scroll capture selection too large".into());
        }
        Ok(())
    }

    pub fn new(first: Pixels) -> Result<Self> {
        Self::check_rect(&first.bounds)?;
        if byte_len(&first.bounds)? != first.rgba.len() {
            return Err("invalid first scroll frame".into());
        }
        let limit = MAX_HEIGHT.min(MAX_PIXELS / first.bounds.width);
        Ok(Self {
            viewport: first.bounds.clone(),
            limit,
            frames_count: 1,
            finished: first.bounds.height == limit,
            image: first,
        })
    }

    pub fn rect(&self) -> &Rect {
        &self.viewport
    }

    pub fn height(&self) -> u32 {
        self.image.bounds.height
    }

    pub fn append(&mut self, next: Pixels) -> Result<()> {
        if self.finished {
            return Ok(());
        }
        if next.bounds != self.viewport || next.rgba.len() != byte_len(&self.viewport)? {
            return Err("scroll viewport changed".into());
        }
        // The tail of the composite is the last complete viewport. No second
        // full-resolution copy of the previous frame is needed between steps.
        let prev = &self.image.rgba[self.image.rgba.len() - next.rgba.len()..];
        let width = self.viewport.width as usize;
        let overlap = overlap_y(prev, &next.rgba, width);
        let rows = (self.viewport.height - overlap).min(self.limit - self.height());
        if rows == 0 {
            self.finished = true;
            return Ok(());
        }
        let start = overlap as usize * width * 4;
        let len = rows as usize * width * 4;
        self.image
            .rgba
            .try_reserve_exact(len)
            .map_err(|_| "scroll capture allocation failed")?;
        self.image
            .rgba
            .extend_from_slice(&next.rgba[start..start + len]);
        self.image.bounds.height += rows;
        self.frames_count += 1;
        self.finished = self.height() == self.limit;
        Ok(())
    }

    pub fn into_pixels(self) -> Pixels {
        self.image
    }
}

fn grayscale(pixels: &[u8], width: usize) -> Vec<u8> {
    let columns = width.min(SAMPLE_COLUMNS);
    let mut gray = Vec::with_capacity(pixels.len() / (4 * width) * columns);
    for row in pixels.chunks_exact(width * 4) {
        for i in 0..columns {
            let x = ((2 * i + 1) * width / (2 * columns)) * 4;
            let [r, g, b] = [row[x], row[x + 1], row[x + 2]].map(u32::from);
            gray.push(((77 * r + 150 * g + 29 * b) >> 8) as u8);
        }
    }
    gray
}

fn sad(a: &[u8], b: &[u8]) -> u64 {
    a.iter()
        .zip(b)
        .map(|(a, b)| u64::from(a.abs_diff(*b)))
        .sum()
}

// Return the number of rows shared by the previous suffix and the next prefix.
// A full overlap means no motion. Zero means that no reliable match was found.
fn overlap_y(prev: &[u8], next: &[u8], width: usize) -> u32 {
    let height = prev.len() / (width * 4);
    if prev == next {
        return height as u32;
    }
    let columns = width.min(SAMPLE_COLUMNS);
    let a = grayscale(prev, width);
    let b = grayscale(next, width);
    let still_error = sad(&a, &b);
    if still_error == 0 || a.iter().zip(&b).filter(|(a, b)| a != b).count() * 200 <= a.len() {
        return height as u32;
    }
    // Only refine the strongest coarse matches. This also bounds the work on
    // tall, mostly white pages where nearly every offset passes the first test.
    let min_overlap = (height / 8).clamp(2, 12);
    let mut candidates = Vec::new();
    for rows in (min_overlap..height).rev() {
        let len = rows * columns;
        let tail = &a[a.len() - len..];
        let head = &b[..len];
        let samples = rows.min(32);
        let budget = (samples * columns * 6) as u64;
        let mut error = 0;
        for i in 0..samples {
            let y = i * (rows - 1) / (samples - 1) * columns;
            error += sad(&tail[y..y + columns], &head[y..y + columns]);
            if error > budget {
                break;
            }
        }
        if error <= budget {
            candidates.push((error * 1024 / samples as u64, std::cmp::Reverse(rows)));
        }
    }
    candidates.sort_unstable();
    let mut best = 0;
    let mut best_error = 4.0;
    for (_, std::cmp::Reverse(rows)) in candidates.into_iter().take(12) {
        let len = rows * columns;
        let tail = &a[a.len() - len..];
        let head = &b[..len];
        let score = sad(tail, head) as f64 / len as f64;
        if score < best_error || (score == best_error && rows > best && best != 0) {
            best_error = score;
            best = rows;
        }
    }
    // Small cursor, caret, or animation differences should not append a duplicate page.
    let still = still_error as f64 / a.len() as f64;
    if still <= 1.0 && still <= best_error {
        height as u32
    } else {
        best as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strip(start: u32, height: u32, width: u32) -> Pixels {
        let bounds = Rect {
            x: -30,
            y: 15,
            width,
            height,
        };
        let mut rgba = Vec::new();
        for row in start..start + height {
            for x in 0..width {
                let v = row.wrapping_mul(747796405).wrapping_add(x * 73);
                rgba.extend_from_slice(&[(v >> 16) as u8, (v >> 8) as u8, v as u8, 255]);
            }
        }
        Pixels { bounds, rgba }
    }

    #[test]
    fn exact_overlap_and_multi_step_match_all_pixels() {
        let first = strip(0, 120, 101);
        let next = strip(47, 120, 101);
        assert_eq!(overlap_y(&first.rgba, &next.rgba, 101), 73);
        let mut scroll = ScrollCapture::new(first).unwrap();
        scroll.append(next).unwrap();
        scroll.append(strip(150, 120, 101)).unwrap();
        scroll.append(strip(151, 120, 101)).unwrap();
        assert_eq!((scroll.frames_count, scroll.height()), (4, 271));
        assert!(!scroll.finished);
        assert_eq!(scroll.into_pixels().rgba, strip(0, 271, 101).rgba);
    }

    #[test]
    fn identical_or_nearly_identical_stops_without_duplicate_rows() {
        for noise in [false, true] {
            let mut scroll = ScrollCapture::new(strip(0, 100, 40)).unwrap();
            let mut second = strip(0, 100, 40);
            if noise {
                second.rgba[0..4].fill(0);
                second.rgba[8..12].fill(255);
            }
            scroll.append(second).unwrap();
            assert!(scroll.finished);
            scroll.append(strip(50, 100, 40)).unwrap();
            assert_eq!((scroll.frames_count, scroll.height()), (1, 100));
        }
    }

    #[test]
    fn no_overlap_appends_full_frame_and_malformed_frame_is_ignored() {
        let mut first = strip(0, 50, 20);
        first.rgba.fill(0);
        let mut scroll = ScrollCapture::new(first).unwrap();
        assert!(scroll.append(strip(1, 50, 21)).is_err());
        let mut second = strip(0, 50, 20);
        second.rgba.fill(255);
        scroll.append(second).unwrap();
        assert_eq!(scroll.height(), 100);
        let bytes = scroll.into_pixels().rgba;
        assert!(bytes[..4000].iter().all(|b| *b == 0));
        assert!(bytes[4000..].iter().all(|b| *b == 255));
    }

    #[test]
    fn cap_trims_last_strip_and_blocks_more_steps() {
        let mut scroll = ScrollCapture::new(strip(0, 19_990, 1)).unwrap();
        scroll.append(strip(25, 19_990, 1)).unwrap();
        assert!(scroll.finished);
        assert_eq!(scroll.height(), MAX_HEIGHT);
        assert_eq!(scroll.into_pixels().rgba, strip(0, MAX_HEIGHT, 1).rgba);
        assert!(ScrollCapture::new(strip(0, MAX_HEIGHT + 1, 1)).is_err());
        assert!(ScrollCapture::check_rect(&Rect {
            x: 0,
            y: 0,
            width: 0,
            height: 1
        })
        .is_err());
    }
}
