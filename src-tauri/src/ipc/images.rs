use super::{internal, types::*};
use crate::{
    frames::FrameStore,
    history::Source,
    platform::{byte_len, Pixels},
};
use image::{
    codecs::{
        bmp::BmpEncoder,
        png::{CompressionType, FilterType, PngDecoder, PngEncoder},
    },
    ExtendedColorType, ImageDecoder, ImageEncoder,
};
use std::{
    fs::{self, OpenOptions},
    io::{Cursor, Write},
    path::PathBuf,
};
use tauri::{AppHandle, Manager};
use time::OffsetDateTime;

pub type Reply<T> = Result<T, IpcError>;
pub async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Reply<T> + Send + 'static,
) -> Reply<T> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(failure)?
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameSize {
    frame_id: String,
    width: u32,
    height: u32,
}

impl From<Frame> for FrameSize {
    fn from(frame: Frame) -> Self {
        Self {
            frame_id: frame.frame_id,
            width: frame.bounds.width,
            height: frame.bounds.height,
        }
    }
}
pub fn invalid(message: &str) -> IpcError {
    IpcError {
        code: ErrorCode::InvalidInput,
        message: message.into(),
    }
}
pub fn missing() -> IpcError {
    IpcError {
        code: ErrorCode::NotFound,
        message: "frame or pin no longer available".into(),
    }
}
pub fn failure(e: impl ToString) -> IpcError {
    internal(e.to_string())
}

// Optional extensions keep the original { input: Selection | SaveFile } calls valid.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selected {
    pub capture: Option<super::capture::SourceRef>,
    #[serde(flatten)]
    pub selection: Selection,
    pub png_bytes: Option<Vec<u8>>,
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInput {
    pub capture: Option<super::capture::SourceRef>,
    #[serde(flatten)]
    pub save: SaveFile,
    pub png_bytes: Option<Vec<u8>>,
    pub path: Option<PathBuf>,
}

fn absolute(frame: &Rect, r: &Rect) -> Reply<Rect> {
    if r.x < 0
        || r.y < 0
        || r.width == 0
        || r.height == 0
        || u64::from(r.x as u32) + u64::from(r.width) > u64::from(frame.width)
        || u64::from(r.y as u32) + u64::from(r.height) > u64::from(frame.height)
    {
        return Err(invalid("selection outside frame"));
    }
    Ok(Rect {
        x: frame
            .x
            .checked_add(r.x)
            .ok_or_else(|| invalid("invalid x"))?,
        y: frame
            .y
            .checked_add(r.y)
            .ok_or_else(|| invalid("invalid y"))?,
        ..r.clone()
    })
}

fn decode(data: &[u8], bounds: &mut Rect, allow_padding: bool) -> Reply<image::RgbaImage> {
    if data.len() > 128 * 1024 * 1024 {
        return Err(invalid("PNG too large"));
    }
    let decoder = PngDecoder::new(Cursor::new(data)).map_err(|_| invalid("invalid PNG"))?;
    let (width, height) = decoder.dimensions();
    if (width, height) != (bounds.width, bounds.height) {
        // The capture editor can export a uniform decorative border. Validate
        // the source crop separately, then archive the actual PNG dimensions.
        let extra = width
            .checked_sub(bounds.width)
            .filter(|&extra| {
                allow_padding && extra % 2 == 0 && height.checked_sub(bounds.height) == Some(extra)
            })
            .ok_or_else(|| invalid("PNG dimensions do not match selection"))?;
        bounds.x = bounds
            .x
            .checked_sub_unsigned(extra / 2)
            .ok_or_else(|| invalid("invalid x"))?;
        bounds.y = bounds
            .y
            .checked_sub_unsigned(extra / 2)
            .ok_or_else(|| invalid("invalid y"))?;
        bounds.width = width;
        bounds.height = height;
    }
    byte_len(bounds).map_err(|e| invalid(&e))?;
    Ok(image::DynamicImage::from_decoder(decoder)
        .map_err(|_| invalid("cannot decode PNG"))?
        .into_rgba8())
}

pub fn selected(store: &FrameStore, input: Selection, png: Option<Vec<u8>>) -> Reply<Pixels> {
    let (mut frame, data) = store.get(&input.frame_id).ok_or_else(missing)?;
    let r = input.region;
    let mut bounds = absolute(&frame.bounds, &r)?;
    let rgba = if let Some(png) = png {
        decode(&png, &mut bounds, true)?.into_raw()
    } else {
        let source = decode(&data, &mut frame.bounds, false)?;
        if bounds == frame.bounds {
            source.into_raw()
        } else {
            image::imageops::crop_imm(&source, r.x as u32, r.y as u32, r.width, r.height)
                .to_image()
                .into_raw()
        }
    };
    Ok(Pixels { bounds, rgba })
}

pub fn encode(pixels: &Pixels, format: &FrameFormat) -> Reply<Vec<u8>> {
    let mut data = Vec::new();
    let (w, h) = (pixels.bounds.width, pixels.bounds.height);
    if pixels.rgba.len() != byte_len(&pixels.bounds).map_err(failure)? {
        return Err(invalid("invalid pixel buffer"));
    }
    match format {
        FrameFormat::Png => {
            PngEncoder::new_with_quality(&mut data, CompressionType::Fast, FilterType::Sub)
                .write_image(&pixels.rgba, w, h, ExtendedColorType::Rgba8)
        }
        FrameFormat::Bmp => {
            BmpEncoder::new(&mut data).write_image(&pixels.rgba, w, h, ExtendedColorType::Rgba8)
        }
        FrameFormat::Rgba => return Err(invalid("expected png or bmp")),
    }
    .map_err(failure)?;
    Ok(data)
}

pub fn persist(
    app: &AppHandle,
    pixels: Pixels,
    format: FrameFormat,
    path: Option<PathBuf>,
    ink: bool,
) -> Reply<String> {
    let data = encode(&pixels, &format)?;
    let png = format == FrameFormat::Png;
    let path = save_encoded(
        app,
        &data,
        format,
        path,
        if ink { "SnapInk_Ink" } else { "SnapInk" },
    )?;
    if png {
        super::history::archive(
            app,
            &pixels.bounds,
            &data,
            if ink { Source::Ink } else { Source::Capture },
        );
    }
    Ok(path)
}

pub fn save_encoded(
    app: &AppHandle,
    data: &[u8],
    format: FrameFormat,
    path: Option<PathBuf>,
    prefix: &str,
) -> Reply<String> {
    let ext = if format == FrameFormat::Png {
        "png"
    } else {
        "bmp"
    };
    let custom = path.is_some();
    let path = if let Some(path) = path {
        if !path.is_absolute()
            || !path
                .extension()
                .is_some_and(|v| v.eq_ignore_ascii_case(ext))
        {
            return Err(invalid(
                "expected absolute path with matching image extension",
            ));
        }
        path
    } else {
        let configured = app
            .try_state::<crate::config::Store>()
            .and_then(|s| s.data.lock().ok()?.settings.settings.save_directory.clone());
        let folder = match configured.as_deref().map(std::path::Path::new) {
            Some(path) if path.is_absolute() => path.to_path_buf(),
            _ => app.path().picture_dir().map_err(failure)?.join("SnapInk"),
        };
        fs::create_dir_all(&folder).map_err(failure)?;
        let now = OffsetDateTime::now_local().unwrap_or_else(|_| OffsetDateTime::now_utc());
        folder.join(format!(
            "{prefix}_{:04}{:02}{:02}_{:02}{:02}{:02}.{ext}",
            now.year(),
            now.month() as u8,
            now.day(),
            now.hour(),
            now.minute(),
            now.second()
        ))
    };
    let mut candidate = path.clone();
    for suffix in 1..=1000 {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(mut file) => {
                if let Err(e) = file.write_all(data) {
                    drop(file);
                    let _ = fs::remove_file(&candidate);
                    return Err(failure(e));
                }
                return Ok(candidate.to_string_lossy().into_owned());
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && !custom => {
                candidate = path.with_file_name(format!(
                    "{}_{suffix}.{ext}",
                    path.file_stem().unwrap().to_string_lossy()
                ));
            }
            Err(e) => return Err(failure(e)),
        }
    }
    Err(failure("too many files with this name"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn padded_editor_exports_preserve_physical_origin_and_validate_dimensions() {
        let store = FrameStore::default();
        let source = Rect {
            x: -10,
            y: 9,
            width: 8,
            height: 6,
        };
        let frame = store
            .live_png(source.clone(), b"\x89PNG\r\n\x1a\n".to_vec())
            .unwrap();
        let selection = Selection {
            frame_id: frame.frame_id,
            region: Rect {
                x: 0,
                y: 0,
                width: 8,
                height: 6,
            },
        };
        for (width, height) in [(12, 10), (11, 9), (12, 12), (6, 4)] {
            let pixels = Pixels {
                bounds: Rect {
                    width,
                    height,
                    ..source.clone()
                },
                rgba: vec![255; (width * height * 4) as usize],
            };
            let png = encode(&pixels, &FrameFormat::Png).ok().unwrap();
            let result = selected(&store, selection.clone(), Some(png));
            if (width, height) == (12, 10) {
                let output = result.ok().unwrap();
                assert_eq!(
                    (
                        output.bounds.x,
                        output.bounds.y,
                        output.bounds.width,
                        output.bounds.height
                    ),
                    (-12, 7, 12, 10)
                );
            } else {
                assert!(result.is_err());
            }
        }
    }
    #[test]
    fn selected_png_is_independent_and_positioned_in_physical_space() {
        let store = FrameStore::default();
        let p = Pixels {
            bounds: Rect {
                x: -2000,
                y: -120,
                width: 2,
                height: 1,
            },
            rgba: vec![0, 0, 0, 255, 11, 22, 33, 255],
        };
        let png = encode(&p, &FrameFormat::Png).ok().unwrap();
        let frame = store.live_png(p.bounds, png.clone()).unwrap();
        let s = Selection {
            frame_id: frame.frame_id,
            region: Rect {
                x: 1,
                y: 0,
                width: 1,
                height: 1,
            },
        };
        assert!(selected(&store, s.clone(), Some(png)).is_err());
        let crop = selected(&store, s.clone(), None).ok().unwrap();
        assert_eq!((crop.bounds.x, crop.bounds.y), (-1999, -120));
        assert_eq!(crop.rgba, [11, 22, 33, 255]);
        let edited = Pixels {
            bounds: crop.bounds.clone(),
            rgba: vec![1, 2, 3, 255],
        };
        let bytes = encode(&edited, &FrameFormat::Png).ok().unwrap();
        assert_eq!(
            selected(&store, s.clone(), Some(bytes)).ok().unwrap().rgba,
            edited.rgba
        );
        assert!(encode(&crop, &FrameFormat::Bmp)
            .ok()
            .unwrap()
            .starts_with(b"BM"));
        store.remove(&s.frame_id);
        assert!(selected(&store, s, None).is_err());
    }
    #[test]
    fn rejects_negative_empty_or_overflowing_regions() {
        let f = Rect {
            x: -10,
            y: 0,
            width: 10,
            height: 1,
        };
        for (x, width) in [(-1, 1), (0, 0), (10, 1), (1, u32::MAX)] {
            assert!(absolute(
                &f,
                &Rect {
                    x,
                    y: 0,
                    width,
                    height: 1
                }
            )
            .is_err())
        }
    }
    #[test]
    fn legacy_input_is_accepted() {
        let s = serde_json::json!({"frameId":"f","region":{"x":0,"y":0,"width":1,"height":1}});
        let input: Selected = serde_json::from_value(s.clone()).unwrap();
        assert!(input.png_bytes.is_none());
        let save: FileInput =
            serde_json::from_value(serde_json::json!({"selection":s,"format":"png"})).unwrap();
        assert!(save.path.is_none());
    }
}
