import { contrastColor, rgbToHex } from './annotationEngine'
import type { OcrProfile, OcrProfileSummary, Rect } from '../types/ipc'

export type OcrTab = 'translate' | 'ocr'
export type TranslateViewMode = 'overlay' | 'split'
export type OcrEngineTrack = 'ocr_llm' | 'vlm'
export type OcrDisplayGranularity = 'paragraph' | 'line'
export type OcrModelStateValue = 'missing' | 'not_downloaded' | 'downloading' | 'ready' | 'failed' | 'error'

export type { OcrProfile, OcrProfileSummary }

export interface OcrProfilePreset {
  profile: OcrProfile
  label: string
  shortLabel: string
  approxSize: string
  approxBytes: number
  version: string
  badge: string
  description: string
}

export const OCR_PROFILES: readonly OcrProfile[] = ['mobile', 'server'] as const

export const OCR_PROFILE_META: Record<OcrProfile, OcrProfilePreset> = {
  mobile: {
    profile: 'mobile',
    label: '极速版 (Mobile)',
    shortLabel: '极速版',
    approxSize: '约 15 MB',
    approxBytes: 15_629_724,
    version: 'PP-OCRv4 Mobile',
    badge: '轻量极速',
    description: 'PP-OCRv4 Mobile 轻量模型，毫秒级响应、极低内存占用，适合日常截屏与文档识字。',
  },
  server: {
    profile: 'server',
    label: '高精版 (Server)',
    shortLabel: '高精版',
    approxSize: '约 194 MB',
    approxBytes: 203_909_085,
    version: 'PP-OCRv4 Server',
    badge: '高精度',
    description: 'PP-OCRv4 Server 高精度模型，对复杂背景、艺术字、小字号与密集排版识别率显著提升。',
  },
}

export interface OcrModelInfo {
  profile: OcrProfile
  availableProfiles?: Array<OcrProfile | OcrProfileSummary>
  state: OcrModelStateValue
  version?: string | null
  dir?: string | null
  modelDir?: string | null
  files?: string[]
  downloadedBytes?: number
  totalBytes?: number
  progress: number
  sizeBytes?: number | null
  error?: string | null
}

export interface OcrDownloadProgress {
  profile?: OcrProfile
  availableProfiles?: Array<OcrProfile | OcrProfileSummary>
  state?: OcrModelStateValue
  version?: string | null
  dir?: string | null
  modelDir?: string | null
  files?: string[]
  downloadedBytes?: number
  totalBytes?: number
  progress: number
  error?: string | null
}

export interface OcrTextBlock {
  id: string
  text: string
  translatedText: string
  bounds: Rect
  hasBox?: boolean
  confidence: number
  bgColor: string
  fgColor: string
}

export interface OcrSessionPayload {
  sessionId?: string
  frameId: string
  x?: number
  y?: number
  width: number
  height: number
  initialTab: OcrTab
  source?: 'capture' | 'pin' | 'manual'
  region?: Rect | null
}

export function normalizeOcrProfile(raw: unknown): OcrProfile {
  return raw === 'server' ? 'server' : 'mobile'
}

export function createDefaultOcrModelInfo(profile: OcrProfile = 'mobile'): OcrModelInfo {
  const meta = OCR_PROFILE_META[profile]
  return {
    profile,
    availableProfiles: ['mobile', 'server'],
    state: 'not_downloaded',
    version: meta.version,
    dir: null,
    modelDir: null,
    files: [],
    downloadedBytes: 0,
    totalBytes: 0,
    progress: 0,
    sizeBytes: null,
    error: null,
  }
}

export function createDefaultOcrModelMap(): Record<OcrProfile, OcrModelInfo> {
  return {
    mobile: createDefaultOcrModelInfo('mobile'),
    server: createDefaultOcrModelInfo('server'),
  }
}

export const DEFAULT_OCR_MODEL_INFO: OcrModelInfo = createDefaultOcrModelInfo('mobile')

export function normalizeModelState(raw: string | null | undefined): OcrModelStateValue {
  if (raw === 'error' || raw === 'failed') return 'failed'
  if (raw === 'ready' || raw === 'downloading' || raw === 'not_downloaded' || raw === 'missing') {
    return raw
  }
  return 'not_downloaded'
}

export function isModelFailed(state: OcrModelStateValue): boolean {
  return state === 'failed' || state === 'error'
}

export function isModelMissing(state: OcrModelStateValue): boolean {
  return state === 'missing' || state === 'not_downloaded'
}

export function isModelNotDownloadedError(error: unknown): boolean {
  const text =
    typeof error === 'string'
      ? error
      : error && typeof error === 'object'
        ? `${'code' in error ? String((error as { code: unknown }).code) : ''} ${'message' in error ? String((error as { message: unknown }).message) : ''}`
        : ''
  return /MODEL_NOT_DOWNLOADED|not_downloaded|未下载|模型不存在|missing.*model/i.test(text)
}

export function normalizeProgress(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0
  if (raw > 1 && raw <= 100) return Math.min(1, raw / 100)
  return Math.min(1, raw)
}

export function applyOcrDownloadProgress(
  current: OcrModelInfo,
  update: OcrDownloadProgress,
): OcrModelInfo {
  const progress = normalizeProgress(update.progress)
  let nextState: OcrModelStateValue = update.state ? normalizeModelState(update.state) : normalizeModelState(current.state)
  if (update.error) {
    nextState = 'failed'
  } else if (!update.state) {
    nextState = progress >= 1 ? 'ready' : 'downloading'
  }
  const profile = update.profile ? normalizeOcrProfile(update.profile) : current.profile
  return {
    ...current,
    profile,
    availableProfiles: update.availableProfiles ?? current.availableProfiles,
    state: nextState,
    version: update.version ?? current.version ?? null,
    dir: update.dir ?? current.dir ?? null,
    modelDir: update.modelDir ?? update.dir ?? current.modelDir ?? null,
    files: update.files ?? current.files ?? [],
    progress: nextState === 'ready' ? 1 : nextState === 'missing' || nextState === 'not_downloaded' ? 0 : progress,
    downloadedBytes: update.downloadedBytes ?? current.downloadedBytes,
    totalBytes: update.totalBytes ?? current.totalBytes,
    sizeBytes: update.totalBytes ?? current.sizeBytes ?? null,
    error: update.error ?? null,
  }
}

/**
 * Route an OCR status/download-progress update into the matching profile slot
 * (mobile or server) without clobbering the sibling profile.
 */
export function applyProfileDownloadProgress(
  map: Record<OcrProfile, OcrModelInfo>,
  update: OcrDownloadProgress,
  fallbackProfile: OcrProfile = 'mobile',
): Record<OcrProfile, OcrModelInfo> {
  const target: OcrProfile = update.profile ? normalizeOcrProfile(update.profile) : fallbackProfile
  const nextInfo = applyOcrDownloadProgress(map[target], { ...update, profile: target })
  return {
    ...map,
    [target]: nextInfo,
  }
}

/**
 * Returns true if at least one block carries genuine bounding-box coordinates (`hasBox !== false`)
 * suitable for in-place overlay rendering. Full-crop real paragraphs with `hasBox: true` are preserved.
 */
export function hasRenderableOverlayBoxes(
  blocks: readonly Pick<OcrTextBlock, 'bounds' | 'hasBox'>[],
  _imgWidth?: number,
  _imgHeight?: number,
): boolean {
  if (blocks.length === 0) return false
  return blocks.some((b) => b.hasBox !== false && b.bounds.width > 0 && b.bounds.height > 0)
}

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function isCjkChar(char: string): boolean {
  if (!char) return false
  const code = char.codePointAt(0) ?? 0
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef)
  )
}

const SENTENCE_END_RE = /[。！？!?.：:；;]$/

function joinTwoLines(acc: string, nextText: string): string {
  const trimmedNext = nextText.trim()
  if (!acc) return trimmedNext
  if (!trimmedNext) return acc
  const lastChar = acc.slice(-1)
  const firstChar = trimmedNext.slice(0, 1)
  if (lastChar === '-' && /[a-zA-Z]/.test(firstChar)) {
    return acc.slice(0, -1) + trimmedNext
  }
  if (isCjkChar(lastChar) || isCjkChar(firstChar)) {
    return acc + trimmedNext
  }
  return `${acc} ${trimmedNext}`
}

/**
 * Join OCR blocks either line-by-line or with smart paragraph/line merging.
 */
export function mergeBlockLines(
  blocks: readonly Pick<OcrTextBlock, 'text' | 'bounds'>[],
  smartMerge: boolean,
): string {
  const nonEmpty = blocks.filter((b) => b.text.trim().length > 0)
  if (nonEmpty.length === 0) return ''
  if (!smartMerge) {
    return nonEmpty.map((b) => b.text.trim()).join('\n')
  }

  let result = nonEmpty[0]!.text.trim()
  for (let index = 1; index < nonEmpty.length; index += 1) {
    const prev = nonEmpty[index - 1]!
    const curr = nonEmpty[index]!
    const prevText = prev.text.trim()
    const currText = curr.text.trim()
    const lineHeight = Math.max(prev.bounds.height, curr.bounds.height, 12)
    const verticalGap = curr.bounds.y - (prev.bounds.y + prev.bounds.height)
    const newParagraph =
      SENTENCE_END_RE.test(prevText) ||
      verticalGap > lineHeight * 0.75 ||
      curr.bounds.x - prev.bounds.x > lineHeight * 1.4

    if (newParagraph) {
      result += `\n${currText}`
      continue
    }

    result = joinTwoLines(result, currText)
  }
  return result
}

function horizontalOverlapRatio(a: Rect, b: Rect): number {
  const left = Math.max(a.x, b.x)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const overlap = Math.max(0, right - left)
  const minW = Math.max(1, Math.min(a.width, b.width))
  return overlap / minW
}

/**
 * Frontend isomorphic fallback that clusters line-level OCR blocks into
 * cohesive paragraph blocks when backend `paragraphs` is unavailable.
 */
export function aggregateBlocksIntoParagraphs(
  blocks: readonly OcrTextBlock[],
): OcrTextBlock[] {
  const valid = blocks.filter((b) => b.text.trim().length > 0 || b.translatedText.trim().length > 0)
  const boxed = valid.filter((b) => b.hasBox !== false && b.bounds.width > 0 && b.bounds.height > 0)
  const unboxed = valid.filter((b) => b.hasBox === false || b.bounds.width <= 0 || b.bounds.height <= 0)
  if (boxed.length <= 1) {
    return [
      ...boxed.map((b, idx) => ({ ...b, id: b.id || `para-${idx + 1}` })),
      ...unboxed.map((b, idx) => ({ ...b, id: b.id || `para-text-${idx + 1}`, hasBox: false })),
    ]
  }

  const sorted = [...boxed].sort((a, b) => {
    const dy = a.bounds.y - b.bounds.y
    if (Math.abs(dy) > Math.min(a.bounds.height, b.bounds.height) * 0.5) return dy
    return a.bounds.x - b.bounds.x
  })

  const clusters: OcrTextBlock[][] = [[sorted[0]!]]

  for (let i = 1; i < sorted.length; i += 1) {
    const curr = sorted[i]!
    const currentCluster = clusters[clusters.length - 1]!
    const prev = currentCluster[currentCluster.length - 1]!
    const baseHeight = Math.max(10, Math.min(prev.bounds.height, curr.bounds.height))
    const heightRatio = Math.max(prev.bounds.height, curr.bounds.height) / baseHeight
    const verticalGap = curr.bounds.y - (prev.bounds.y + prev.bounds.height)
    const overlap = horizontalOverlapRatio(prev.bounds, curr.bounds)
    const leftDiff = Math.abs(curr.bounds.x - prev.bounds.x)
    const indentStart = curr.bounds.x - prev.bounds.x > baseHeight * 1.4

    const sameColumn = overlap >= 0.35 || leftDiff <= baseHeight * 1.35
    const closeVertically = verticalGap >= -baseHeight * 0.45 && verticalGap <= baseHeight * 0.9
    const similarFont = heightRatio <= 1.65
    const shouldMerge = sameColumn && closeVertically && similarFont && !indentStart

    if (shouldMerge) {
      currentCluster.push(curr)
    } else {
      clusters.push([curr])
    }
  }

  const aggregated = clusters.map((group, index) => {
    const first = group[0]!
    let minX = first.bounds.x
    let minY = first.bounds.y
    let maxR = first.bounds.x + first.bounds.width
    let maxB = first.bounds.y + first.bounds.height
    let text = first.text.trim()
    let translatedText = first.translatedText.trim()
    let confSum = first.confidence
    let hasBox = first.hasBox !== false

    for (let i = 1; i < group.length; i += 1) {
      const item = group[i]!
      minX = Math.min(minX, item.bounds.x)
      minY = Math.min(minY, item.bounds.y)
      maxR = Math.max(maxR, item.bounds.x + item.bounds.width)
      maxB = Math.max(maxB, item.bounds.y + item.bounds.height)
      text = joinTwoLines(text, item.text)
      if (item.translatedText.trim()) {
        translatedText = joinTwoLines(translatedText, item.translatedText)
      }
      confSum += item.confidence
      hasBox = hasBox && item.hasBox !== false
    }

    return {
      id: `para-${index + 1}`,
      text,
      translatedText,
      bounds: {
        x: minX,
        y: minY,
        width: Math.max(1, maxR - minX),
        height: Math.max(1, maxB - minY),
      },
      hasBox,
      confidence: confSum / group.length,
      bgColor: first.bgColor,
      fgColor: first.fgColor,
    }
  })

  if (unboxed.length === 0) return aggregated
  return [
    ...aggregated,
    ...unboxed.map((b, idx) => ({ ...b, id: b.id || `para-text-${idx + 1}`, hasBox: false })),
  ]
}

export function resolveBlocksForGranularity(
  lineBlocks: readonly OcrTextBlock[],
  paragraphBlocks: readonly OcrTextBlock[],
  granularity: OcrDisplayGranularity,
): readonly OcrTextBlock[] {
  if (granularity === 'line') return lineBlocks
  return paragraphBlocks.length > 0 ? paragraphBlocks : lineBlocks
}

function charVisualUnits(char: string): number {
  if (isCjkChar(char)) return 1
  if (char === ' ') return 0.34
  return 0.56
}

function measureUnits(segment: string): number {
  let sum = 0
  for (const ch of Array.from(segment)) sum += charVisualUnits(ch)
  return sum
}

/**
 * Word-aware multi-line wrapper: keeps Latin words intact when they fit on a line,
 * and breaks cleanly at CJK characters or oversized tokens.
 */
function wrapTextByUnits(text: string, maxUnits: number): string[] {
  const limit = Math.max(1, maxUnits)
  const paragraphs = text.split('\n')
  const lines: string[] = []

  for (const paragraph of paragraphs) {
    if (!paragraph) {
      lines.push('')
      continue
    }
    const tokens = paragraph.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u3000-\u303f\uff00-\uffef]|\s+|[^\s\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u3000-\u303f\uff00-\uffef]+/g) ?? [paragraph]
    let current = ''
    let units = 0

    for (const token of tokens) {
      const isSpace = /^\s+$/.test(token)
      if (isSpace && !current) continue
      const tokenUnits = measureUnits(token)

      if (current && units + tokenUnits <= limit) {
        current += token
        units += tokenUnits
        continue
      }

      if (!current && tokenUnits <= limit) {
        current = token
        units = tokenUnits
        continue
      }

      if (current) {
        lines.push(current.trimEnd())
        current = ''
        units = 0
      }

      if (isSpace) continue

      if (tokenUnits <= limit) {
        current = token
        units = tokenUnits
      } else {
        // Hard-break a single token wider than the box
        for (const ch of Array.from(token)) {
          const w = charVisualUnits(ch)
          if (current && units + w > limit) {
            lines.push(current.trimEnd())
            current = ch
            units = w
          } else {
            current += ch
            units += w
          }
        }
      }
    }

    if (current) lines.push(current.trimEnd())
  }

  return lines.length > 0 ? lines : [text]
}

export interface OverlayTextLayout {
  fontSize: number
  lineHeight: number
  lines: string[]
  truncated?: boolean
}

function clampLineWithEllipsis(line: string, maxUnits: number): string {
  const ellipsis = '…'
  const ellipsisUnits = 0.85
  const budget = Math.max(0.5, maxUnits - ellipsisUnits)
  let out = ''
  let used = 0
  for (const ch of Array.from(line.trimEnd())) {
    const w = charVisualUnits(ch)
    if (used + w > budget) break
    out += ch
    used += w
  }
  return `${out.trimEnd()}${ellipsis}`
}

/**
 * Compute adaptive font size and multi-line wrapped layout so translated text
 * fits cleanly inside either a single-line box or an aggregated paragraph box.
 * Scales down to a smaller floor (7px) for long translations and adds an ellipsis
 * if text still exceeds the box height to prevent silent clipping.
 */
export function computeOverlayFontSize(
  text: string,
  boxWidth: number,
  boxHeight: number,
): OverlayTextLayout {
  const clean = text.trim()
  const safeW = Math.max(16, boxWidth - 8)
  const safeH = Math.max(12, boxHeight - 6)
  if (!clean) return { fontSize: 12, lineHeight: 15, lines: [], truncated: false }

  // Prevent short translations in tall merged paragraph boxes from inflating to giant headline size
  const totalUnits = Math.max(1, measureUnits(clean))
  const areaHeuristic = Math.sqrt((safeW * safeH) / (totalUnits * 1.38))
  const heightCap = Math.floor(safeH * 0.8)
  const multiLineCap = boxHeight >= 56 ? Math.max(14, Math.min(28, Math.ceil(areaHeuristic * 1.15))) : heightCap
  const minFont = 7
  const maxFont = Math.min(48, Math.max(minFont, Math.min(heightCap, multiLineCap)))

  for (let size = maxFont; size >= minFont; size -= 1) {
    const lineHeight = Math.max(size + 1, Math.round(size * (size <= 9 ? 1.16 : 1.24)))
    const maxUnits = safeW / size
    const lines = wrapTextByUnits(clean, maxUnits)
    if (lines.length * lineHeight <= safeH + 1) {
      return { fontSize: size, lineHeight, lines, truncated: false }
    }
  }

  const lineHeight = Math.max(minFont + 1, Math.round(minFont * 1.15))
  const maxUnits = safeW / minFont
  const allLines = wrapTextByUnits(clean, maxUnits)
  const maxVisibleLines = Math.max(1, Math.floor((safeH + 1) / lineHeight))
  if (allLines.length <= maxVisibleLines) {
    return { fontSize: minFont, lineHeight, lines: allLines, truncated: false }
  }
  const visible = allLines.slice(0, maxVisibleLines)
  const lastIdx = visible.length - 1
  visible[lastIdx] = clampLineWithEllipsis(visible[lastIdx] ?? '', maxUnits)
  return { fontSize: minFont, lineHeight, lines: visible, truncated: true }
}

/**
 * Find the topmost recognized block containing a coordinate in image pixel space.
 */
export function findBlockAtPoint(
  blocks: readonly Pick<OcrTextBlock, 'id' | 'bounds'>[],
  x: number,
  y: number,
): string | null {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!
    const b = block.bounds
    if (x >= b.x && y >= b.y && x <= b.x + b.width && y <= b.y + b.height) {
      return block.id
    }
  }
  return null
}

/**
 * Sample background color along the perimeter of a text box and derive a crisp foreground color.
 */
export function sampleBlockColors(
  canvas: HTMLCanvasElement,
  bounds: Rect,
): { bgColor: string; fgColor: string } {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx || canvas.width <= 0 || canvas.height <= 0) {
    return { bgColor: '#ffffff', fgColor: '#1a1a1a' }
  }
  const x0 = Math.max(0, Math.floor(bounds.x) - 1)
  const y0 = Math.max(0, Math.floor(bounds.y) - 1)
  const x1 = Math.min(canvas.width - 1, Math.ceil(bounds.x + bounds.width))
  const y1 = Math.min(canvas.height - 1, Math.ceil(bounds.y + bounds.height))
  const w = Math.max(1, x1 - x0 + 1)
  const h = Math.max(1, y1 - y0 + 1)

  let data: Uint8ClampedArray
  try {
    data = ctx.getImageData(x0, y0, w, h).data
  } catch {
    return { bgColor: '#ffffff', fgColor: '#1a1a1a' }
  }

  let rSum = 0
  let gSum = 0
  let bSum = 0
  let count = 0
  const pushPixel = (px: number, py: number) => {
    const idx = (py * w + px) * 4
    rSum += data[idx] ?? 255
    gSum += data[idx + 1] ?? 255
    bSum += data[idx + 2] ?? 255
    count += 1
  }

  for (let px = 0; px < w; px += Math.max(1, Math.floor(w / 16))) {
    pushPixel(px, 0)
    pushPixel(px, h - 1)
  }
  for (let py = 1; py < h - 1; py += Math.max(1, Math.floor(h / 8))) {
    pushPixel(0, py)
    pushPixel(w - 1, py)
  }

  if (count === 0) return { bgColor: '#ffffff', fgColor: '#1a1a1a' }
  const bgColor = rgbToHex(rSum / count, gSum / count, bSum / count)
  return { bgColor, fgColor: contrastColor(bgColor) }
}

/**
 * Render an image with translated text blocks (paragraph or line) smoothly overlaid
 * with multi-line wrapping & adaptive font size, and export as PNG bytes.
 */
export async function exportOverlayPng(
  baseImage: CanvasImageSource,
  width: number,
  height: number,
  blocks: readonly OcrTextBlock[],
): Promise<Uint8Array> {
  const safeW = Math.max(1, Math.round(width))
  const safeH = Math.max(1, Math.round(height))
  const canvas = document.createElement('canvas')
  canvas.width = safeW
  canvas.height = safeH
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建合成画布')

  ctx.drawImage(baseImage, 0, 0, safeW, safeH)

  for (const block of blocks) {
    if (block.hasBox === false) continue
    const text = block.translatedText.trim()
    if (!text) continue
    const { x, y, width: bw, height: bh } = block.bounds
    if (bw <= 0 || bh <= 0) continue

    ctx.save()
    const pad = 2
    const rx = Math.max(0, x - pad)
    const ry = Math.max(0, y - pad)
    const rw = Math.min(safeW - rx, bw + pad * 2)
    const rh = Math.min(safeH - ry, bh + pad * 2)
    ctx.fillStyle = block.bgColor || '#ffffff'
    ctx.beginPath()
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(rx, ry, rw, rh, 4)
    } else {
      ctx.rect(rx, ry, rw, rh)
    }
    ctx.fill()
    ctx.clip()

    const layout = computeOverlayFontSize(text, bw, bh)
    ctx.fillStyle = block.fgColor || contrastColor(block.bgColor || '#ffffff')
    ctx.font = `500 ${layout.fontSize}px "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif`
    ctx.textBaseline = 'top'
    const totalH = layout.lines.length * layout.lineHeight
    const startY = y + Math.max(2, (bh - totalH) / 2)
    layout.lines.forEach((line, idx) => {
      ctx.fillText(line, x + 4, startY + idx * layout.lineHeight, Math.max(10, bw - 8))
    })
    ctx.restore()
  }

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('原图覆写 PNG 导出失败')
  return new Uint8Array(await blob.arrayBuffer())
}
