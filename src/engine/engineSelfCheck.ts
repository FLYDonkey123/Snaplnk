import { version as currentVersion } from '../../package.json'
import type {
  BlockTranslationRequest,
  ConnectionProbe,
  Diagnostics,
  HistoryItem,
  Target,
  TextTranslation,
} from '../types/ipc'
import { normalizeHistoryItem } from '../ipc/capture'
import { previewSettings } from '../ipc/config'
import { feedbackInput, PREVIEW_FEEDBACK_NOTICE } from '../ipc/updater'
import {
  AnnotationEngine,
  clampPoint,
  clampRectInside,
  clampToVisibleRect,
  computeBeautifiedSize,
  constrainPoint,
  createId,
  DEFAULT_BEAUTIFY_OPTIONS,
  fitShape,
  getShapeBounds,
  hitTest,
  LASER_LIFETIME_MS,
  LaserTrailManager,
  pickVisibleRect,
  resizeRect,
  resizeShape,
  resolveBeautifyExportRegion,
  restyleShape,
  smoothPen,
  stepGlyph,
  stepStrokeWidth,
  translateShape,
  type Shape,
} from './annotationEngine'
import {
  ANNOTATION_DRAW_TOOLS,
  applyAnnotationAction,
  applyAnnotationStatePatch,
  DEFAULT_ANNOTATION_STATE,
  handleAnnotationKey,
  isTargetWindowEvent,
  type AnnotationAction,
} from './annotationSession'
import {
  ACTION_META,
  buildUnifiedTranslatorOptions,
  createProviderFromPreset,
  createSettingsSnapshots,
  decodeTranslatorValue,
  DEFAULT_CONFIG,
  DEFAULT_EXTENDED_META,
  DEFAULT_SETTINGS,
  detectShortcutDuplicates,
  encodeTranslatorValue,
  formatKeyToAccelerator,
  hasEndpointOriginChanged,
  mergeTraditionalEngines,
  nextOnboardingStep,
  normalizeSettings,
  normalizeUpdateMirror,
  onboardingStorageFailure,
  prevOnboardingStep,
  PROVIDER_PRESETS,
  resolveActiveTranslator,
  sanitizeActiveTranslator,
  shouldShowOnboarding,
  TRADITIONAL_ENGINE_PRESETS,
  traditionalSecretId,
} from './configModel'
import {
  applyStreamChunk,
  beginStream,
  cancelStream,
  extractErrorCode,
  failStream,
  HISTORY_LIMIT,
  pushTranslationHistory,
  resolveActiveProviderId,
  swapLanguages,
  type TranslationHistoryItem,
} from './translateSession'
import {
  acceptBubbleSession,
  createInitialBubbleState,
  invalidateBubbleSession,
  isCurrentBubbleSession,
  mergeBubbleTranslatorConfig,
} from './bubbleSession'
import {
  aggregateBlocksIntoParagraphs,
  applyOcrDownloadProgress,
  applyProfileDownloadProgress,
  computeOverlayFontSize,
  createDefaultOcrModelMap,
  DEFAULT_OCR_MODEL_INFO,
  findBlockAtPoint,
  hasRenderableOverlayBoxes,
  isModelNotDownloadedError,
  mergeBlockLines,
  normalizeModelState,
  normalizeOcrProfile,
  OCR_PROFILE_META,
  resolveBlocksForGranularity,
  type OcrTextBlock,
} from './ocrSession'
import {
  createCheckInput,
  createInstallInput,
  diagnosticMarkdown,
  isInstalling,
  SNAPINK_NAME,
  updateReducer,
} from './updaterSession'

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

function rect(id: string, x: number, y: number, w: number, h: number): Shape {
  return { id, type: 'rect', x, y, w, h, style: { color: '#e81123', width: 2 } }
}

export function runEngineSelfCheck(): void {
  assert(stepGlyph(1) === String.fromCodePoint(0x2460), 'step 1 glyph')
  assert(stepGlyph(20) === String.fromCodePoint(0x2473), 'step 20 glyph')
  assert(stepGlyph(21) === String.fromCodePoint(0x3251), 'step 21 glyph')
  assert(stepGlyph(36) === String.fromCodePoint(0x32b1), 'step 36 glyph')
  assert(stepGlyph(51) === '51', 'step overflow')

  const negative = { x: -200, y: -50, width: 100, height: 80 }
  const cropped = clampRectInside({ x: -220, y: -60, width: 40, height: 30 }, negative)
  assert(cropped.x === -200 && cropped.y === -50 && cropped.width === 20 && cropped.height === 20, 'negative-origin crop')
  const edge = clampPoint({ x: 999, y: -999 }, negative)
  assert(edge.x === -100 && edge.y === -50, 'clamp point to negative bounds')

  const moved = resizeRect({ x: -180, y: -40, width: 20, height: 20 }, 'move', 100, 0, negative)
  assert(moved.x === -120 && moved.y === -40 && moved.width === 20, 'move stays inside negative bounds')
  const shrunk = resizeRect({ x: 10, y: 10, width: 30, height: 20 }, 'w', 80, 0, { x: 0, y: 0, width: 100, height: 100 })
  assert(shrunk.width >= 1 && shrunk.x >= 0 && shrunk.x + shrunk.width <= 100, 'resize stays in bounds')

  const outside = fitShape(rect('a', 500, 500, 10, 10), { x: 0, y: 0, width: 100, height: 100 })
  assert(outside === null, 'reject rect outside bounds')
  const partial = fitShape(rect('b', 90, 90, 20, 20), { x: 0, y: 0, width: 100, height: 100 })
  assert(partial?.type === 'rect' && partial.w === 10 && partial.h === 10, 'crop partial rect')
  const tiny = fitShape(rect('c', 1, 1, 0, 8), null)
  assert(tiny === null, 'reject zero width')

  const smoothed = smoothPen([{ x: 0, y: 0 }, { x: 10, y: 8 }, { x: 20, y: 0 }])
  assert(smoothed.length > 3, 'pen smoothing adds points')
  assert(smoothed[0]?.x === 0 && smoothed[smoothed.length - 1]?.x === 20, 'pen smoothing keeps endpoints')

  const lower = rect('low', 0, 0, 40, 40)
  const upper = rect('up', 10, 10, 40, 40)
  const hit = hitTest([lower, upper], 20, 20)
  assert(hit?.id === 'up', 'hit test returns the top shape')

  const engine = new AnnotationEngine()
  engine.bounds = { x: 0, y: 0, width: 400, height: 300 }
  assert(engine.add(rect(createId(), 10, 10, 40, 30)), 'add rect')
  assert(engine.add({ id: createId(), type: 'step', x: 50, y: 50, n: 0, style: { color: '#0078d4', width: 2 } }), 'add step')
  assert(engine.add({ id: createId(), type: 'step', x: 80, y: 50, n: 0, style: { color: '#0078d4', width: 2 } }), 'add second step')
  assert(engine.stepCount === 2, 'step counter')
  const numbers = engine.items.filter((shape) => shape.type === 'step').map((shape) => shape.n)
  assert(numbers[0] === 1 && numbers[1] === 2, 'step numbers increment')
  assert(engine.undo() && engine.stepCount === 1 && engine.items.length === 2, 'undo restores step counter')
  assert(engine.redo() && engine.items.length === 3, 'redo restores shape')
  assert(engine.add(rect(createId(), 4, 4, 0, 10)) === false, 'degenerate add is ignored')
  assert(engine.items.length === 3, 'failed add does not push history')

  const beforeClear = engine.items.length
  assert(engine.clearAll() && engine.items.length === 0, 'clearAll empties')
  assert(engine.canUndo(), 'clearAll is undoable')
  assert(engine.undo() && engine.items.length === beforeClear, 'undo clearAll restores shapes')
  assert(engine.redo() && engine.items.length === 0, 'redo clearAll')
  assert(engine.clearAll() === false && engine.canUndo(), 'empty clearAll does not push another snapshot')

  engine.undo()
  const victim = engine.items[0]
  assert(victim !== undefined && victim.type === 'rect', 'shape exists')
  if (victim !== undefined && victim.type === 'rect') {
    assert(engine.eraseAt(victim.x + 2, victim.y + 2), 'eraser removes top hit')
    assert(engine.undo() && engine.items.some((shape) => shape.id === victim.id), 'eraser is undoable')
  }

  engine.add(rect(createId(), 12, 12, 8, 8))
  assert(engine.canRedo() === false, 'new edit clears redo')

  const pen = fitShape({
    id: 'pen',
    type: 'pen',
    points: [{ x: -10, y: 5 }, { x: 20, y: 500 }],
    style: { color: '#000', width: 2 },
  }, engine.bounds)
  assert(pen?.type === 'pen' && pen.points[0]?.x === 0 && pen.points[1]?.y === 300, 'pen points clamp to bounds')

  // Heterogeneous L-shaped multi-monitor layout: dead zone at x:[0,1920), y:[1080,1440)
  const monA = { x: 0, y: 0, width: 1920, height: 1080 }
  const monB = { x: 1920, y: 0, width: 2560, height: 1440 }
  const desktop = { x: 0, y: 0, width: 4480, height: 1440 }
  const pickedForSelection = pickVisibleRect([monA, monB], { x: 200, y: 900, width: 400, height: 160 }, desktop)
  assert(pickedForSelection.x === 0 && pickedForSelection.height === 1080, 'selection picks its monitor rect')
  const clampedFromDeadZone = clampToVisibleRect(800, 1300, 320, 44, pickedForSelection)
  assert(clampedFromDeadZone.y === 1036 && clampedFromDeadZone.x === 800, 'toolbar never lands in dead zone')
  const pickedNearestToDeadZone = pickVisibleRect([monA, monB], { x: 1000, y: 1200 }, desktop)
  assert(pickedNearestToDeadZone.x === 0 && pickedNearestToDeadZone.height === 1080, 'dead-zone pointer resolves to nearest visible monitor')
  const pickedMonB = pickVisibleRect([monA, monB], { x: 2200, y: 1200 }, desktop)
  assert(pickedMonB.x === 1920 && pickedMonB.height === 1440, 'pointer on secondary taller monitor resolves to monB')

  // Phase 2: Epic Pen screen annotation invariants
  const boardEngine = new AnnotationEngine()
  boardEngine.bounds = { x: 0, y: 0, width: 1920, height: 1080 }
  boardEngine.add(rect(createId(), 20, 20, 120, 80))
  boardEngine.add({ id: createId(), type: 'ellipse', x: 180, y: 40, w: 90, h: 60, style: { color: '#0078d4', width: 4 } })
  boardEngine.add({ id: createId(), type: 'line', x1: 10, y1: 10, x2: 200, y2: 120, style: { color: '#107c10', width: 3 } })
  assert(boardEngine.items.length === 3, 'phase 2 seed strokes')

  // Passthrough mode must ignore Esc and Ctrl+Z completely
  const passEsc = handleAnnotationKey({ key: 'Escape' }, 'passthrough', boardEngine, false)
  assert(passEsc.handled === false && boardEngine.items.length === 3, 'passthrough ignores Esc')
  const passUndo = handleAnnotationKey({ key: 'z', ctrlKey: true }, 'passthrough', boardEngine, false)
  assert(passUndo.handled === false && boardEngine.items.length === 3, 'passthrough ignores Ctrl+Z')

  // Typing in text input must not trigger Esc clear
  const typingEsc = handleAnnotationKey({ key: 'Escape' }, 'draw', boardEngine, true)
  assert(typingEsc.handled === false && boardEngine.items.length === 3, 'typing ignores Esc clear')

  // Draw mode: Esc clears all, Ctrl+Z restores every stroke, Ctrl+Y redoes clear
  const drawEsc = handleAnnotationKey({ key: 'Escape' }, 'draw', boardEngine, false)
  assert(drawEsc.handled && drawEsc.kind === 'clear' && drawEsc.changed && boardEngine.items.length === 0, 'draw mode Esc clears all')
  const drawUndo = handleAnnotationKey({ key: 'z', ctrlKey: true }, 'draw', boardEngine, false)
  assert(drawUndo.handled && drawUndo.kind === 'undo' && drawUndo.changed && boardEngine.items.length === 3, 'draw mode Ctrl+Z restores all strokes after Esc')
  const drawRedo = handleAnnotationKey({ key: 'y', ctrlKey: true }, 'draw', boardEngine, false)
  assert(drawRedo.handled && drawRedo.kind === 'redo' && drawRedo.changed && boardEngine.items.length === 0, 'draw mode Ctrl+Y redoes clear')
  handleAnnotationKey({ key: 'z', ctrlKey: true }, 'draw', boardEngine, false)
  assert(boardEngine.items.length === 3, 'restored after redo')

  // Surface cycling (transparent -> whiteboard -> blackboard -> transparent) & ink visibility toggle
  let session = { ...DEFAULT_ANNOTATION_STATE }
  session = applyAnnotationAction(session, { type: 'cycleSurface' }, boardEngine).state
  assert(session.surface === 'whiteboard', 'cycle to whiteboard')
  session = applyAnnotationAction(session, { type: 'cycleSurface' }, boardEngine).state
  assert(session.surface === 'blackboard', 'cycle to blackboard')
  session = applyAnnotationAction(session, { type: 'cycleSurface' }, boardEngine).state
  assert(session.surface === 'transparent', 'cycle back to transparent')

  session = applyAnnotationAction(session, { type: 'toggleInkHidden' }, boardEngine).state
  assert(session.inkHidden === true && boardEngine.items.length === 3, 'hide ink keeps strokes intact')
  session = applyAnnotationAction(session, { type: 'toggleInkHidden' }, boardEngine).state
  assert(session.inkHidden === false, 'show ink restores visibility')

  // Verify all 10 M2 annotation tools (including select & laser) switch cleanly
  assert(ANNOTATION_DRAW_TOOLS.length === 10, 'all 10 M2 annotation tools registered')
  assert(
    ANNOTATION_DRAW_TOOLS.some((item) => item.id === 'laser') &&
      ANNOTATION_DRAW_TOOLS.some((item) => item.id === 'select'),
    'laser and select tools registered in annotation toolbar',
  )
  for (const item of ANNOTATION_DRAW_TOOLS) {
    session = applyAnnotationAction(session, { type: 'setTool', tool: item.id }, boardEngine).state
    assert(session.tool === item.id, `switch tool ${item.id}`)
  }

  // Verify backend AnnotationState { active, mode, board, visible } patch mapping
  const syncedBackend = applyAnnotationStatePatch(session, {
    active: true,
    mode: 'passthrough',
    board: 'blackboard',
    visible: false,
  })
  assert(
    syncedBackend.mode === 'passthrough' && syncedBackend.surface === 'blackboard' && syncedBackend.inkHidden === true,
    'backend board/visible fields map to surface/inkHidden',
  )

  // Dual-window single undo: backend emits to both 'annotation' and 'annotation-toolbar',
  // window-scoped listener on 'annotation' only executes undo once (3 strokes -> 2 strokes).
  const dualEngine = new AnnotationEngine()
  dualEngine.bounds = { x: 0, y: 0, width: 1920, height: 1080 }
  dualEngine.add(rect(createId(), 10, 10, 50, 50))
  dualEngine.add(rect(createId(), 80, 10, 50, 50))
  dualEngine.add(rect(createId(), 150, 10, 50, 50))
  assert(dualEngine.items.length === 3, 'dual-window seed 3 strokes')
  let dualState = { ...DEFAULT_ANNOTATION_STATE }
  const emittedTargets: Array<{ target: string; action: AnnotationAction }> = [
    { target: 'annotation', action: { type: 'undo' } },
    { target: 'annotation-toolbar', action: { type: 'undo' } },
  ]
  for (const delivery of emittedTargets) {
    if (isTargetWindowEvent(delivery.target, 'annotation')) {
      dualState = applyAnnotationAction(dualState, delivery.action, dualEngine, { authoritativeState: true }).state
    }
  }
  assert(dualEngine.items.length === 2 && dualState.shapeCount === 2, 'dual-window single undo removes exactly 1 stroke (3 -> 2)')

  // Idempotent state + action under Tauri authoritativeState: no double-flip on cycleSurface / toggleInkHidden
  let idemState = { ...DEFAULT_ANNOTATION_STATE }
  idemState = applyAnnotationStatePatch(idemState, { active: true, board: 'whiteboard', visible: true })
  assert(idemState.surface === 'whiteboard', 'state sets whiteboard')
  idemState = applyAnnotationAction(idemState, { type: 'cycleSurface' }, dualEngine, { authoritativeState: true }).state
  assert(idemState.surface === 'whiteboard', 'cycleSurface action after state does not double-flip')

  idemState = applyAnnotationStatePatch(idemState, { active: true, board: 'whiteboard', visible: false })
  assert(idemState.inkHidden === true, 'state hides ink')
  idemState = applyAnnotationAction(idemState, { type: 'toggleInkHidden' }, dualEngine, { authoritativeState: true }).state
  assert(idemState.inkHidden === true, 'relative toggleInkHidden action after state does not double-flip')

  // Explicit absolute surface/hidden values still apply idempotently
  idemState = applyAnnotationAction(idemState, { type: 'setSurface', surface: 'blackboard' }, dualEngine, { authoritativeState: true }).state
  assert(idemState.surface === 'blackboard', 'explicit setSurface applies idempotently')
  idemState = applyAnnotationAction(idemState, { type: 'toggleInkHidden', hidden: false }, dualEngine, { authoritativeState: true }).state
  assert(idemState.inkHidden === false, 'explicit toggleInkHidden(false) applies idempotently')

  // Phase 3: Streaming translation chunk accumulation, stale-chunk drop, cancel, history ring buffer & language swap
  let stream = beginStream('req-1')
  stream = applyStreamChunk(stream, { requestId: 'req-1', delta: 'Hello ', done: false, error: null })
  stream = applyStreamChunk(stream, { requestId: 'req-old', delta: 'STALE', done: false, error: null })
  assert(stream.output === 'Hello ' && stream.streaming === true, 'ignores mismatched requestId chunk')
  stream = applyStreamChunk(stream, { requestId: 'req-1', delta: 'World', done: true, error: null })
  assert(stream.output === 'Hello World' && stream.streaming === false && stream.activeRequestId === null, 'completes stream on done')

  let cancelled = beginStream('req-2')
  cancelled = applyStreamChunk(cancelled, { requestId: 'req-2', delta: 'Part ', done: false, error: null })
  cancelled = cancelStream(cancelled)
  assert(cancelled.streaming === false && cancelled.activeRequestId === null && cancelled.output === 'Part ', 'cancel preserves partial output and clears activeRequestId')
  cancelled = applyStreamChunk(cancelled, { requestId: 'req-2', delta: 'LATE', done: false, error: null })
  assert(cancelled.output === 'Part ', 'post-cancel late chunks are discarded')

  let errored = beginStream('req-3')
  errored = applyStreamChunk(errored, {
    requestId: 'req-3',
    delta: '',
    done: true,
    error: { code: 'unauthorized', message: 'missing API key' },
  })
  assert(errored.streaming === false && errored.errorCode === 'unauthorized' && errored.error === 'missing API key', 'error chunk terminates stream')

  let ring: TranslationHistoryItem[] = []
  for (let i = 1; i <= HISTORY_LIMIT + 10; i += 1) {
    ring = pushTranslationHistory(ring, {
      id: `h-${i}`,
      sourceLang: 'auto',
      targetLang: 'zh-CN',
      sourceText: `src-${i}`,
      translatedText: `dst-${i}`,
      providerId: 'deepseek-default',
      modelLabel: 'deepseek-chat',
      createdAt: i,
    })
  }
  assert(ring.length === HISTORY_LIMIT, 'history ring buffer caps at 30 entries')
  assert(ring[0]?.id === `h-${HISTORY_LIMIT + 10}` && ring[ring.length - 1]?.id === 'h-11', 'history keeps newest 30 entries in reverse chronological order')

  const swapAutoZh = swapLanguages('auto', 'zh-CN')
  assert(swapAutoZh.source === 'zh-CN' && swapAutoZh.target === 'en', 'auto -> zh-CN swaps to zh-CN -> en')
  const swapAutoJa = swapLanguages('auto', 'ja')
  assert(swapAutoJa.source === 'ja' && swapAutoJa.target === 'zh-CN', 'auto -> ja swaps to ja -> zh-CN')
  const swapExplicit = swapLanguages('en', 'ja')
  assert(swapExplicit.source === 'ja' && swapExplicit.target === 'en', 'explicit language swap exchanges source and target')

  assert(PROVIDER_PRESETS.length === 8, 'all 8 preset providers available')
  const created = createProviderFromPreset(PROVIDER_PRESETS[0]!, ['deepseek'])
  assert(created.provider.id === 'deepseek-2', 'preset ID deduplication')
  assert(formatKeyToAccelerator({ key: 'F1' }) === 'F1', 'function key accelerator')
  assert(formatKeyToAccelerator({ key: 'd', altKey: true }) === 'Alt+D', 'modifier accelerator')
  assert(formatKeyToAccelerator({ key: 'a' }) === null, 'plain letter without modifier rejected')
  assert(
    hasEndpointOriginChanged('https://api.deepseek.com/v1', 'https://api.deepseek.com/v1/chat/completions') === false,
    'same origin with path tweak keeps credential binding',
  )
  assert(
    hasEndpointOriginChanged('https://api.deepseek.com/v1', 'https://proxy.example.com/v1') === true,
    'changed Base URL origin flags re-entry of API key',
  )

  // Phase 3 blind-review P1 assertions: activeId selection & requestId-guarded failures with preserved ErrorCode
  const providersList = [{ id: 'deepseek' }, { id: 'qwen' }, { id: 'kimi' }]
  assert(
    resolveActiveProviderId(providersList, 'qwen', 'deepseek') === 'qwen',
    'loaded config.activeId takes precedence over previous default deepseek',
  )
  assert(
    resolveActiveProviderId(providersList, 'missing', 'kimi') === 'kimi',
    'invalid activeId falls back to valid previousId',
  )
  assert(
    resolveActiveProviderId(providersList, null, 'missing') === 'deepseek',
    'falls back to first provider when neither activeId nor previousId matches',
  )

  const rotated = beginStream('req-new')
  const ignoredOldFail = failStream(rotated, 'req-old', 'old failed', 'internal')
  assert(
    ignoredOldFail.activeRequestId === 'req-new' && ignoredOldFail.streaming && ignoredOldFail.error === null,
    'stale request failure cannot overwrite newly rotated active stream',
  )
  const preservedFail = failStream(rotated, 'req-new', 'no key', extractErrorCode({ code: 'unauthorized', message: 'no key' }))
  assert(
    preservedFail.errorCode === 'unauthorized' && preservedFail.streaming === false && preservedFail.activeRequestId === null,
    'active request failure preserves IpcError code',
  )

  // Phase 4: Smart line merge, adaptive overlay font sizing, bidirectional block hit-test & OCR download progress machine
  const cjkBlocks = [
    { id: 'c1', text: '瞬墨支持离线文字', bounds: { x: 20, y: 10, width: 200, height: 24 } },
    { id: 'c2', text: '识别与原图覆写。', bounds: { x: 20, y: 38, width: 200, height: 24 } },
    { id: 'c3', text: '第二段独立展示', bounds: { x: 20, y: 90, width: 200, height: 24 } },
  ]
  assert(
    mergeBlockLines(cjkBlocks, true) === '瞬墨支持离线文字识别与原图覆写。\n第二段独立展示',
    'smart merge joins CJK wrapped lines and preserves paragraph breaks',
  )
  assert(
    mergeBlockLines(cjkBlocks, false).split('\n').length === 3,
    'raw merge keeps every line separated',
  )
  const latinBlocks = [
    { id: 'e1', text: 'Cross-plat-', bounds: { x: 10, y: 10, width: 140, height: 20 } },
    { id: 'e2', text: 'form desktop', bounds: { x: 10, y: 34, width: 140, height: 20 } },
    { id: 'e3', text: 'utility.', bounds: { x: 10, y: 58, width: 140, height: 20 } },
  ]
  assert(
    mergeBlockLines(latinBlocks, true) === 'Cross-platform desktop utility.',
    'smart merge de-hyphenates and spaces Latin lines',
  )

  const fittedOverlay = computeOverlayFontSize('瞬墨支持原图覆写与自适应字号排版展示', 160, 48)
  assert(
    fittedOverlay.fontSize >= 10 && fittedOverlay.fontSize <= 48 && fittedOverlay.lines.length >= 1,
    'adaptive overlay font size stays bounded',
  )
  assert(
    fittedOverlay.lines.length * fittedOverlay.lineHeight <= 52,
    'adaptive overlay lines fit inside bounding box height',
  )

  assert(findBlockAtPoint(cjkBlocks, 50, 20) === 'c1', 'hit test resolves first block')
  assert(findBlockAtPoint(cjkBlocks, 50, 100) === 'c3', 'hit test resolves third block')
  assert(findBlockAtPoint(cjkBlocks, 400, 400) === null, 'hit test returns null outside boxes')

  let dl = applyOcrDownloadProgress(DEFAULT_OCR_MODEL_INFO, {
    progress: 45,
    version: 'PP-OCRv4',
    dir: 'C:/models/ocr',
    modelDir: 'C:/models/ocr',
    files: ['det.onnx', 'rec.onnx', 'dict.txt'],
    downloadedBytes: 900,
    totalBytes: 2000,
  })
  assert(
    dl.state === 'downloading' && Math.abs(dl.progress - 0.45) < 1e-6 && dl.version === 'PP-OCRv4' && dl.files?.length === 3,
    'download progress normalizes 0..100 to 0..1 and preserves backend metadata',
  )
  dl = applyOcrDownloadProgress(dl, { progress: 1 })
  assert(dl.state === 'ready' && dl.progress === 1, 'download reaching 1 transitions to ready')
  const dlFail = applyOcrDownloadProgress(dl, { progress: 0.5, error: 'network reset' })
  assert(dlFail.state === 'failed' && dlFail.error === 'network reset', 'download error transitions to failed')
  assert(isModelNotDownloadedError({ code: 'notFound', message: 'MODEL_NOT_DOWNLOADED' }), 'detects MODEL_NOT_DOWNLOADED')
  assert(isModelNotDownloadedError('not_downloaded'), 'detects not_downloaded')

  // Phase 4 blind-review P1 assertions: backend 'error' state normalization & VLM coordinate-less fallback guard
  assert(normalizeModelState('error') === 'failed', 'normalizes backend error state to failed')
  assert(normalizeModelState('failed') === 'failed', 'preserves failed state')
  const backendErr = applyOcrDownloadProgress(DEFAULT_OCR_MODEL_INFO, { state: 'error', progress: 0, error: 'checksum mismatch' })
  assert(backendErr.state === 'failed' && backendErr.error === 'checksum mismatch', 'backend error progress normalizes to failed')

  assert(
    hasRenderableOverlayBoxes([{ bounds: { x: 0, y: 0, width: 800, height: 600 }, hasBox: false }], 800, 600) === false,
    'coordinate-less VLM block does not trigger full-image overlay paint',
  )
  assert(
    hasRenderableOverlayBoxes([{ bounds: { x: 0, y: 0, width: 800, height: 600 }, hasBox: true }], 800, 600) === true,
    'genuine full-crop paragraph block with hasBox:true is preserved for overlay paint',
  )
  assert(
    hasRenderableOverlayBoxes([{ bounds: { x: 20, y: 30, width: 200, height: 36 }, hasBox: true }], 800, 600) === true,
    'valid localized block renders in overlay mode',
  )

  // v0.2.0 M1: 6 traditional MT engines, keyless Bing fallback, unified options & 3-step onboarding state machine
  assert(TRADITIONAL_ENGINE_PRESETS.length === 6, 'all 6 traditional MT presets registered')
  const presetIds = TRADITIONAL_ENGINE_PRESETS.map((item) => item.id)
  for (const id of ['bing', 'google', 'tencent', 'baidu', 'youdao', 'deepl'] as const) {
    assert(presetIds.includes(id), `traditional preset ${id} exists`)
  }
  assert(traditionalSecretId('bing') === null && traditionalSecretId('google') === null, 'bing/google are keyless')
  assert(traditionalSecretId('tencent') === 'translator:tencent', 'tencent secret ID convention')
  assert(traditionalSecretId('baidu') === 'translator:baidu', 'baidu secret ID convention')
  assert(traditionalSecretId('youdao') === 'translator:youdao', 'youdao secret ID convention')
  assert(traditionalSecretId('deepl') === 'translator:deepl', 'deepl secret ID convention')

  const mergedEngines = mergeTraditionalEngines([
    { id: 'tencent', kind: 'tencent', enabled: true, appId: 'AKID-test', region: 'ap-shanghai', customEndpoint: null },
  ])
  assert(mergedEngines.length === 6, 'mergeTraditionalEngines fills all 6 presets')
  assert(
    mergedEngines.find((e) => e.id === 'bing')?.enabled === true &&
      mergedEngines.find((e) => e.id === 'google')?.enabled === true,
    'bing and google default enabled',
  )
  assert(
    mergedEngines.find((e) => e.id === 'tencent')?.enabled === true &&
      mergedEngines.find((e) => e.id === 'tencent')?.region === 'ap-shanghai' &&
      mergedEngines.find((e) => e.id === 'baidu')?.enabled === false,
    'mergeTraditionalEngines preserves user fields and defaults unconfigured API engines to disabled',
  )

  // Default fallback to keyless Bing when no LLM key is configured
  const unconfiguredResolved = resolveActiveTranslator(
    { ...DEFAULT_CONFIG, activeTranslator: null },
    { deepseek: false, qwen: false },
    DEFAULT_EXTENDED_META.providerMeta,
  )
  assert(
    unconfiguredResolved.kind === 'traditional' && unconfiguredResolved.id === 'bing',
    'unconfigured LLM falls back to keyless bing translator',
  )

  const configuredLlmResolved = resolveActiveTranslator(
    { ...DEFAULT_CONFIG, activeId: 'deepseek', activeTranslator: null },
    { deepseek: true },
    DEFAULT_EXTENDED_META.providerMeta,
  )
  assert(
    configuredLlmResolved.kind === 'llm' && configuredLlmResolved.id === 'deepseek',
    'configured LLM with saved key is selected when activeTranslator is unset',
  )

  const disabledFallback = sanitizeActiveTranslator({
    ...DEFAULT_CONFIG,
    engines: mergedEngines.map((e) => (e.id === 'google' ? { ...e, enabled: false } : e)),
    activeTranslator: { kind: 'traditional', id: 'google' },
  })
  assert(
    disabledFallback?.kind === 'traditional' && disabledFallback.id === 'bing',
    'disabling active traditional engine falls back to enabled bing',
  )

  // Unified translator list merging (enabled traditional MT + configured LLM)
  const unified = buildUnifiedTranslatorOptions(
    { providers: DEFAULT_CONFIG.providers, engines: mergedEngines },
    DEFAULT_EXTENDED_META.providerMeta,
    { 'translator:tencent': true },
  )
  const unifiedTrad = unified.filter((opt) => opt.kind === 'traditional')
  const unifiedLlm = unified.filter((opt) => opt.kind === 'llm')
  assert(
    unifiedTrad.length === 3 &&
      unifiedTrad.every((opt) => opt.groupLabel === '极速机翻') &&
      unifiedLlm.length === DEFAULT_CONFIG.providers.length &&
      unifiedLlm.every((opt) => opt.groupLabel === '大模型'),
    'unified options merge enabled traditional engines and LLM providers with clear group labels',
  )
  const encoded = encodeTranslatorValue({ kind: 'traditional', id: 'bing' })
  const decoded = decodeTranslatorValue(encoded)
  assert(decoded?.kind === 'traditional' && decoded.id === 'bing', 'translator value encode/decode round-trip')

  // Onboarding 3-step state machine & trigger detection
  assert(shouldShowOnboarding({ onboardingCompleted: false }) === true, 'shows onboarding on first launch')
  assert(shouldShowOnboarding({ onboardingCompleted: true }) === false, 'hides onboarding once completed')
  assert(
    shouldShowOnboarding({ onboardingCompleted: true }, '?onboarding=1') === true,
    'search query ?onboarding=1 forces onboarding open',
  )
  assert(
    shouldShowOnboarding({ onboardingCompleted: true }, '', '#settings?onboarding=1') === true,
    'hash query #settings?onboarding=1 forces onboarding open',
  )
  assert(
    nextOnboardingStep(0) === 1 &&
      nextOnboardingStep(1) === 2 &&
      nextOnboardingStep(2) === 2 &&
      prevOnboardingStep(2) === 1 &&
      prevOnboardingStep(1) === 0 &&
      prevOnboardingStep(0) === 0,
    'onboarding step transitions clamp cleanly across 3 steps',
  )
  const dupShortcuts = detectShortcutDuplicates([
    { action: 'capture', accelerator: 'F1' },
    { action: 'pin', accelerator: 'f1' },
    { action: 'translate', accelerator: 'Alt+T' },
  ])
  assert(
    dupShortcuts.has('capture') && dupShortcuts.has('pin') && !dupShortcuts.has('translate'),
    'detectShortcutDuplicates flags colliding shortcuts case-insensitively',
  )

  // v0.2.0 M1 P1 blind-review assertions: Tencent region alignment, IPC optional engineId/customEndpoint,
  // local keyless LLM resolution, and stream invalidation on engine switch
  const tencentPreset = TRADITIONAL_ENGINE_PRESETS.find((item) => item.id === 'tencent')
  assert(tencentPreset?.defaultRegion === 'ap-guangzhou', 'tencent preset defaults to ap-guangzhou matching backend')
  const nullRegionMerged = mergeTraditionalEngines([
    { id: 'tencent', kind: 'tencent', enabled: true, appId: 'AKID', region: null, customEndpoint: null },
  ])
  assert(
    nullRegionMerged.find((e) => e.id === 'tencent')?.region === 'ap-guangzhou',
    'mergeTraditionalEngines fills null tencent region with ap-guangzhou',
  )

  const probeFixture: ConnectionProbe = {
    engineId: 'tencent',
    appId: 'AKID',
    region: 'ap-guangzhou',
    customEndpoint: 'https://tmt.tencentcloudapi.com/',
  }
  const streamFixture: TextTranslation = {
    requestId: 'req-mt',
    engineId: 'google',
    text: 'Hello',
    targetLanguage: 'zh-CN',
  }
  const blockFixture: BlockTranslationRequest = {
    blocks: [{ id: 'b1', text: 'Hello' }],
    engineId: 'google',
    targetLanguage: 'zh-CN',
  }
  assert(
    probeFixture.engineId === 'tencent' &&
      probeFixture.customEndpoint === 'https://tmt.tencentcloudapi.com/' &&
      streamFixture.engineId === 'google' &&
      blockFixture.engineId === 'google',
    'IPC types accept optional engineId and probe customEndpoint',
  )

  const ollamaResolved = resolveActiveTranslator(
    {
      ...DEFAULT_CONFIG,
      providers: [
        ...DEFAULT_CONFIG.providers,
        { id: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5', visionModel: null },
      ],
      activeId: 'ollama',
      activeTranslator: null,
    },
    undefined,
    DEFAULT_EXTENDED_META.providerMeta,
  )
  assert(
    ollamaResolved.kind === 'llm' && ollamaResolved.id === 'ollama',
    'local keyless LLM resolves even without secretStatus map',
  )

  // Engine switch immediately invalidates active stream so stale chunks cannot mutate output
  let switchingStream = beginStream('req-old-engine')
  switchingStream = applyStreamChunk(switchingStream, {
    requestId: 'req-old-engine',
    delta: 'partial ',
    done: false,
    error: null,
  })
  switchingStream = cancelStream(switchingStream)
  const afterStaleChunk = applyStreamChunk(switchingStream, {
    requestId: 'req-old-engine',
    delta: 'stale-tail',
    done: true,
    error: null,
  })
  assert(
    afterStaleChunk.activeRequestId === null && afterStaleChunk.output === 'partial ',
    'cancelling stream on engine switch blocks stale chunks from overwriting output',
  )

  // v0.2.0 M2: Secondary vector editing (select / translate / resize / restyle / delete + undo)
  const editEngine = new AnnotationEngine()
  editEngine.bounds = { x: 0, y: 0, width: 600, height: 400 }
  const rectId = 'm2-rect'
  const lineId = 'm2-line'
  const textId = 'm2-text'
  assert(editEngine.add(rect(rectId, 40, 50, 120, 80)), 'm2 add rect')
  assert(
    editEngine.add({
      id: lineId,
      type: 'arrow',
      x1: 200,
      y1: 200,
      x2: 320,
      y2: 260,
      style: { color: '#0078d4', width: 3 },
    }),
    'm2 add arrow',
  )
  assert(
    editEngine.add({
      id: textId,
      type: 'text',
      x: 100,
      y: 280,
      text: '瞬墨标注',
      fontSize: 24,
      style: { color: '#107c10', width: 4 },
    }),
    'm2 add text',
  )

  // Select via hitTest and translate inside bounds (clamping without deforming size)
  const pickedRect = hitTest(editEngine.items, 100, 90)
  assert(pickedRect?.id === rectId, 'm2 hitTest selects rect')
  assert(
    editEngine.update(rectId, (shape) => translateShape(shape, 1000, -100, editEngine.bounds)),
    'm2 translate rect pushes undo',
  )
  const movedRect = editEngine.getById(rectId)
  assert(
    movedRect?.type === 'rect' && movedRect.x === 480 && movedRect.y === 0 && movedRect.w === 120 && movedRect.h === 80,
    'm2 translate clamps to bounds while preserving exact size',
  )

  // Restyle color & width + undo restores previous color/position
  assert(editEngine.updateStyle(rectId, { color: '#00b7c3', width: 8 }), 'm2 updateStyle changes color and width')
  const styledRect = editEngine.getById(rectId)
  assert(
    styledRect?.type === 'rect' && styledRect.style.color === '#00b7c3' && styledRect.style.width === 8,
    'm2 updated color and width applied',
  )
  assert(editEngine.undo(), 'm2 undo restyle')
  const afterUndoStyle = editEngine.getById(rectId)
  assert(
    afterUndoStyle?.type === 'rect' && afterUndoStyle.style.color === '#e81123' && afterUndoStyle.style.width === 2,
    'm2 undo restores original color and width',
  )
  assert(editEngine.undo(), 'm2 undo translate')
  const afterUndoMove = editEngine.getById(rectId)
  assert(
    afterUndoMove?.type === 'rect' && afterUndoMove.x === 40 && afterUndoMove.y === 50,
    'm2 undo restores original position',
  )

  // Resize rect and arrow endpoint with Shift constraint
  const resizedRect = resizeShape(afterUndoMove!, 'se', 60, 20, editEngine.bounds, true)
  assert(
    resizedRect.type === 'rect' && Math.abs(resizedRect.w - resizedRect.h) < 1e-6,
    'm2 constrained se resize keeps square aspect',
  )
  const arrowShape = editEngine.getById(lineId)!
  const snappedArrow = resizeShape(arrowShape, 'end', 10, -52, editEngine.bounds, true)
  assert(snappedArrow.type === 'arrow', 'm2 arrow endpoint resize returns arrow')
  if (snappedArrow.type === 'arrow') {
    const angleDeg = Math.abs((Math.atan2(snappedArrow.y2 - snappedArrow.y1, snappedArrow.x2 - snappedArrow.x1) * 180) / Math.PI)
    assert(Math.abs(angleDeg % 45) < 1e-4, 'm2 Shift endpoint resize snaps arrow to 45deg increment')
  }

  // Restyle text fontSize and delete selected with undo recovery
  const styledText = restyleShape(editEngine.getById(textId)!, { color: '#744da9', fontSize: 32 })
  assert(
    styledText.type === 'text' && styledText.fontSize === 32 && styledText.style.color === '#744da9',
    'm2 restyleShape updates text color and fontSize',
  )
  const textBox = getShapeBounds(styledText)
  assert(textBox.width >= 32 * 4 && textBox.height >= 32, 'm2 getShapeBounds accounts for CJK text width')

  assert(editEngine.removeIds([rectId]) && editEngine.getById(rectId) === null, 'm2 delete selected removes shape')
  assert(editEngine.undo() && editEngine.getById(rectId) !== null, 'm2 undo restores deleted shape')

  // v0.2.0 M2: Shift constrained drawing (square / circle / 0-45-90deg snap)
  const sqEnd = constrainPoint('rect', { x: 100, y: 100 }, { x: 180, y: 130 }, true)
  assert(sqEnd.x === 180 && sqEnd.y === 180, 'm2 Shift rect forces exact square')
  const negCircleEnd = constrainPoint('ellipse', { x: 100, y: 100 }, { x: 40, y: 80 }, true)
  assert(negCircleEnd.x === 40 && negCircleEnd.y === 40, 'm2 Shift ellipse forces circle in negative quadrant')
  const freeEnd = constrainPoint('rect', { x: 100, y: 100 }, { x: 180, y: 130 }, false)
  assert(freeEnd.x === 180 && freeEnd.y === 130, 'm2 non-Shift leaves rect freeform')

  const horizSnap = constrainPoint('line', { x: 0, y: 0 }, { x: 100, y: 12 }, true)
  assert(Math.abs(horizSnap.y) < 1e-6 && horizSnap.x > 100, 'm2 Shift line snaps near-horizontal to 0deg')
  const diagSnap = constrainPoint('arrow', { x: 0, y: 0 }, { x: 95, y: 105 }, true)
  assert(Math.abs(diagSnap.x - diagSnap.y) < 1e-6, 'm2 Shift arrow snaps near-diagonal to 45deg')
  const vertSnap = constrainPoint('line', { x: 0, y: 0 }, { x: 8, y: 90 }, true)
  assert(Math.abs(vertSnap.x) < 1e-6 && vertSnap.y > 90, 'm2 Shift line snaps near-vertical to 90deg')

  // v0.2.0 M2: Laser pointer trail decay & auto-expiry (0% idle CPU invariant)
  const laser = new LaserTrailManager(LASER_LIFETIME_MS)
  assert(laser.hasActive() === false, 'm2 laser starts idle')
  const strokeId = laser.startStroke({ x: 10, y: 10 }, '#e81123', 5, 1000)
  laser.appendPoint(strokeId, { x: 40, y: 25 }, 1100)
  assert(laser.hasActive() === true && laser.getStrokes().length === 1, 'm2 laser activates on stroke')
  const alphaStart = laser.pointAlpha({ x: 10, y: 10, time: 1000 }, 1000)
  const alphaMid = laser.pointAlpha({ x: 10, y: 10, time: 1000 }, 1750)
  const alphaExpired = laser.pointAlpha({ x: 10, y: 10, time: 1000 }, 2500)
  assert(alphaStart === 1 && alphaMid > 0 && alphaMid < 1 && alphaExpired === 0, 'm2 laser alpha fades smoothly to 0')
  assert(laser.prune(2200) === true, 'm2 laser remains active before lifetime expires')
  assert(laser.prune(1100 + LASER_LIFETIME_MS + 10) === false && laser.hasActive() === false, 'm2 laser fully expires after lifetime')

  // v0.2.0 M2: Beautify export dimension calculation
  const rawSize = computeBeautifiedSize(400, 300, { ...DEFAULT_BEAUTIFY_OPTIONS, enabled: false })
  assert(
    rawSize.width === 400 && rawSize.height === 300 && rawSize.offsetX === 0 && rawSize.offsetY === 0 && rawSize.borderRadius === 0,
    'm2 disabled beautify keeps exact dimensions',
  )
  const prettySize = computeBeautifiedSize(400, 300, { enabled: true, padding: 40, borderRadius: 12 })
  assert(
    prettySize.width === 480 && prettySize.height === 380 && prettySize.offsetX === 40 && prettySize.offsetY === 40 && prettySize.borderRadius === 12,
    'm2 enabled beautify adds padding and preserves 12px border radius',
  )
  const tinyPretty = computeBeautifiedSize(16, 10, { enabled: true, padding: 20, borderRadius: 24 })
  assert(
    tinyPretty.width === 56 && tinyPretty.height === 50 && tinyPretty.borderRadius === 5,
    'm2 beautify clamps borderRadius to half of shorter edge',
  )
  const roomExport = resolveBeautifyExportRegion(
    { x: 100, y: 100, width: 400, height: 300 },
    { x: 0, y: 0, width: 1920, height: 1080 },
    { enabled: true, padding: 36, borderRadius: 12 },
  )
  assert(
    roomExport.outputSize === null &&
      roomExport.exportRegion.width === 472 &&
      roomExport.exportRegion.height === 372 &&
      roomExport.exportRegion.x === 64 &&
      roomExport.exportRegion.y === 64,
    'm2 beautify export expands selection region inside desktop bounds for 1:1 native clarity',
  )
  const fullExport = resolveBeautifyExportRegion(
    { x: 0, y: 0, width: 800, height: 600 },
    { x: 0, y: 0, width: 800, height: 600 },
    { enabled: true, padding: 36, borderRadius: 12 },
  )
  assert(
    fullExport.outputSize !== null &&
      fullExport.exportRegion.width === fullExport.outputSize.width &&
      fullExport.exportRegion.height === fullExport.outputSize.height &&
      fullExport.exportRegion.width <= 800 &&
      fullExport.exportRegion.height <= 600,
    'm2 beautify export fits full-frame selections strictly inside backend frame bounds',
  )

  // v0.2.0 M2: Blur & Spotlight shape models
  const fittedBlur = fitShape(
    { id: 'b1', type: 'blur', x: 80, y: 60, w: -40, h: 30, radius: 2 },
    { x: 0, y: 0, width: 200, height: 200 },
  )
  assert(
    fittedBlur?.type === 'blur' && fittedBlur.x === 40 && fittedBlur.w === 40 && fittedBlur.h === 30 && fittedBlur.radius === 4,
    'm2 blur normalizes negative span and clamps minimum radius',
  )
  const fittedSpot = fitShape(
    { id: 'sp1', type: 'spotlight', x: 180, y: 180, w: 60, h: 60, opacity: 1.5 },
    { x: 0, y: 0, width: 200, height: 200 },
  )
  assert(
    fittedSpot?.type === 'spotlight' && fittedSpot.w === 20 && fittedSpot.h === 20 && fittedSpot.opacity === 0.9 && fittedSpot.cornerRadius === 8,
    'm2 spotlight crops to bounds, clamps opacity, and defaults cornerRadius',
  )
  assert(hitTest([fittedBlur!, fittedSpot!], 50, 70)?.id === 'b1', 'm2 hitTest hits blur shape')
  assert(hitTest([fittedBlur!, fittedSpot!], 190, 190)?.id === 'sp1', 'm2 hitTest hits spotlight shape')

  // v0.2.0 M2: Annotation draw-mode 1~8 shortcuts & wheel width vs 100% passthrough isolation
  const keyEngine = new AnnotationEngine()
  keyEngine.bounds = { x: 0, y: 0, width: 1000, height: 800 }
  keyEngine.add(rect('k-rect', 10, 10, 60, 40))
  const passNum = handleAnnotationKey({ key: '3' }, 'passthrough', keyEngine, false, 'k-rect')
  const passDel = handleAnnotationKey({ key: 'Delete' }, 'passthrough', keyEngine, false, 'k-rect')
  assert(
    passNum.handled === false && passDel.handled === false && keyEngine.items.length === 1,
    'm2 passthrough mode ignores 1~8 and Delete keys 100%',
  )
  const drawLaserKey = handleAnnotationKey({ key: '3' }, 'draw', keyEngine, false)
  assert(drawLaserKey.handled && drawLaserKey.kind === 'tool' && drawLaserKey.tool === 'laser', 'm2 draw mode key 3 switches to laser')
  const drawSelectKey = handleAnnotationKey({ key: '1' }, 'draw', keyEngine, false)
  assert(drawSelectKey.handled && drawSelectKey.kind === 'tool' && drawSelectKey.tool === 'select', 'm2 draw mode key 1 switches to select')
  const drawDelKey = handleAnnotationKey({ key: 'Delete' }, 'draw', keyEngine, false, 'k-rect')
  assert(drawDelKey.handled && drawDelKey.kind === 'deleteSelected' && drawDelKey.changed && keyEngine.items.length === 0, 'm2 draw mode Delete removes selected shape')
  assert(stepStrokeWidth(4, -100) === 5 && stepStrokeWidth(1, 100) === 1 && stepStrokeWidth(24, -100) === 24, 'm2 wheel stroke width clamps cleanly')

  // v0.2.0 M2 blind-review P1 fixes:
  // 1) Laser post-expiry continuation (stationary > 1.5s then move restarts fresh stroke)
  const laserCont = new LaserTrailManager(LASER_LIFETIME_MS)
  const firstLaserId = laserCont.startStroke({ x: 20, y: 20 }, '#e81123', 5, 1000)
  assert(laserCont.prune(1000 + LASER_LIFETIME_MS + 50) === false && !laserCont.hasActive(), 'm2 laser expires after stationary > 1.5s')
  const restarted = laserCont.continueStroke(firstLaserId, { x: 80, y: 90 }, '#e81123', 5, 3000)
  assert(
    restarted.changed && restarted.strokeId !== firstLaserId && laserCont.hasActive() && laserCont.getStrokes().length === 1,
    'm2 laser continueStroke recreates fresh stroke after expiry',
  )
  const continued = laserCont.continueStroke(restarted.strokeId, { x: 110, y: 120 }, '#e81123', 5, 3020)
  assert(
    continued.changed && continued.strokeId === restarted.strokeId && laserCont.getStrokes()[0]?.points.length === 2,
    'm2 laser continueStroke appends to live restarted stroke',
  )

  // 2) Shift constraint preserves exact 1:1 square and 0/45/90deg ray under bounds clamping
  const edgeBounds = { x: 0, y: 0, width: 100, height: 100 }
  const edgeSquare = constrainPoint('rect', { x: 80, y: 20 }, { x: 160, y: 70 }, true, edgeBounds)
  assert(
    edgeSquare.x === 100 && edgeSquare.y === 40 && Math.abs((edgeSquare.x - 80) - (edgeSquare.y - 20)) < 1e-6,
    'm2 Shift rect keeps exact 1:1 square when clamped at right edge',
  )
  const edgeCircle = constrainPoint('ellipse', { x: 15, y: 85 }, { x: -50, y: 120 }, true, edgeBounds)
  assert(
    edgeCircle.x === 0 && edgeCircle.y === 100 && Math.abs(Math.abs(edgeCircle.x - 15) - Math.abs(edgeCircle.y - 85)) < 1e-6,
    'm2 Shift ellipse keeps exact 1:1 circle when clamped at left/bottom edge',
  )
  const edgeDiag = constrainPoint('line', { x: 80, y: 20 }, { x: 150, y: 90 }, true, edgeBounds)
  assert(
    Math.abs(edgeDiag.x - 100) < 1e-6 && Math.abs(edgeDiag.y - 40) < 1e-6,
    'm2 Shift 45deg line clamps along exact 45deg ray at edge',
  )
  const edgeHoriz = constrainPoint('arrow', { x: 80, y: 20 }, { x: 150, y: 25 }, true, edgeBounds)
  assert(
    Math.abs(edgeHoriz.x - 100) < 1e-6 && Math.abs(edgeHoriz.y - 20) < 1e-6,
    'm2 Shift 0deg arrow clamps along exact horizontal ray at edge',
  )
  const edgeResizedBox = resizeShape(rect('edge-r', 70, 20, 20, 20), 'se', 80, 40, edgeBounds, true)
  assert(
    edgeResizedBox.type === 'rect' && edgeResizedBox.w === 30 && edgeResizedBox.h === 30,
    'm2 Shift corner resize stays exact 1:1 square when hitting edge',
  )
  const edgeResizedArrow = resizeShape(
    { id: 'edge-a', type: 'arrow', x1: 80, y1: 20, x2: 90, y2: 30, style: { color: '#0078d4', width: 2 } },
    'end',
    80,
    80,
    edgeBounds,
    true,
  )
  assert(
    edgeResizedArrow.type === 'arrow' &&
      Math.abs(edgeResizedArrow.x2 - 100) < 1e-6 &&
      Math.abs(edgeResizedArrow.y2 - 40) < 1e-6,
    'm2 Shift arrow endpoint resize stays on exact 45deg ray at edge',
  )

  // 3) Wire contract alignment: Target(id, zOrder, kind) & HistoryItem(createdAt: number, source: capture|scroll|pin|ink)
  const targetFixture: Target = {
    id: 'ctrl-1',
    bounds: { x: 10, y: 20, width: 120, height: 36 },
    title: '确定',
    zOrder: 0,
    kind: 'control',
    isElement: true,
  }
  const histFixture: HistoryItem = normalizeHistoryItem({
    id: 'h-uuid',
    createdAt: 1735689600000,
    width: 1280,
    height: 720,
    sizeBytes: 65536,
    source: 'ink',
  })
  assert(
    targetFixture.id === 'ctrl-1' &&
      targetFixture.zOrder === 0 &&
      targetFixture.kind === 'control' &&
      typeof histFixture.createdAt === 'number' &&
      histFixture.source === 'ink',
    'm2 IPC Target and HistoryItem match backend wire contract',
  )

  // v0.2.0 M3: Multi-line paragraph overlay wrapping & adaptive font size
  const paraOverlay = computeOverlayFontSize(
    '瞬墨支持离线文字识别后的段落智能聚合排版，在合并后的大矩形内按多行自动折行并统一自适应字号，彻底避免逐行覆写时字号忽大忽小。',
    320,
    120,
  )
  assert(
    paraOverlay.lines.length >= 2 &&
      paraOverlay.fontSize >= 10 &&
      paraOverlay.fontSize <= 28 &&
      paraOverlay.lines.length * paraOverlay.lineHeight <= 122,
    'm3 multi-line paragraph overlay wraps cleanly and fits inside aggregated box',
  )
  const latinWrap = computeOverlayFontSize('Instant offline OCR paired with streaming translation', 180, 72)
  assert(
    latinWrap.lines.length >= 2 &&
      latinWrap.lines.every((line) => !line.startsWith(' ')) &&
      latinWrap.lines.length * latinWrap.lineHeight <= 74,
    'm3 Latin overlay wrapping preserves clean word boundaries within height',
  )

  // v0.2.0 M3: Paragraph aggregation & paragraph/line granularity switch
  const rawLineBlocks: OcrTextBlock[] = [
    {
      id: 'l-1',
      text: '瞬墨支持离线文字',
      translatedText: 'SnapInk supports offline OCR',
      bounds: { x: 20, y: 10, width: 220, height: 24 },
      confidence: 0.98,
      bgColor: '#ffffff',
      fgColor: '#1a1a1a',
    },
    {
      id: 'l-2',
      text: '识别与段落聚合覆写',
      translatedText: 'and paragraph overlay rendering',
      bounds: { x: 20, y: 38, width: 240, height: 24 },
      confidence: 0.94,
      bgColor: '#ffffff',
      fgColor: '#1a1a1a',
    },
    {
      id: 'l-3',
      text: '第二段独立说明',
      translatedText: 'Second independent paragraph',
      bounds: { x: 20, y: 108, width: 200, height: 24 },
      confidence: 0.96,
      bgColor: '#ffffff',
      fgColor: '#1a1a1a',
    },
  ]
  const clustered = aggregateBlocksIntoParagraphs(rawLineBlocks)
  assert(clustered.length === 2, 'm3 aggregates 3 lines into 2 paragraphs')
  assert(
    clustered[0]?.text === '瞬墨支持离线文字识别与段落聚合覆写' &&
      clustered[0]?.bounds.x === 20 &&
      clustered[0]?.bounds.y === 10 &&
      clustered[0]?.bounds.width === 240 &&
      clustered[0]?.bounds.height === 52,
    'm3 first paragraph unions geometry and joins CJK text without extra spaces',
  )
  assert(
    resolveBlocksForGranularity(rawLineBlocks, clustered, 'paragraph').length === 2 &&
      resolveBlocksForGranularity(rawLineBlocks, clustered, 'line').length === 3,
    'm3 granularity toggle switches seamlessly between paragraph and line blocks',
  )

  // v0.2.0 M3: Dual-profile OCR status routing & Alt+Q selectionTranslate shortcut
  assert(normalizeOcrProfile('server') === 'server' && normalizeOcrProfile('unknown') === 'mobile', 'm3 normalizes OCR profiles')
  let profileMap = createDefaultOcrModelMap()
  profileMap = applyProfileDownloadProgress(profileMap, {
    profile: 'server',
    progress: 60,
    downloadedBytes: 88_000_000,
    totalBytes: 146_800_640,
  })
  assert(
    profileMap.server.state === 'downloading' &&
      Math.abs(profileMap.server.progress - 0.6) < 1e-6 &&
      profileMap.mobile.state === 'not_downloaded' &&
      profileMap.mobile.progress === 0,
    'm3 server download progress does not clobber mobile profile state',
  )
  profileMap = applyProfileDownloadProgress(profileMap, { profile: 'mobile', state: 'ready', progress: 1 })
  assert(
    profileMap.mobile.state === 'ready' && profileMap.server.state === 'downloading',
    'm3 mobile ready state remains isolated from server profile',
  )
  assert(ACTION_META.find(item => item.action === 'inputTranslate')?.defaultAccelerator === 'Ctrl+Alt+I', 'input translation shortcut')
  assert(ACTION_META.find(item => item.action === 'pinClickThrough')?.defaultAccelerator === 'Ctrl+Alt+P', 'pin recovery shortcut')
  const selShortcut = ACTION_META.find((item) => item.action === 'selectionTranslate')
  assert(selShortcut?.defaultAccelerator === 'Alt+Q', 'm3 selectionTranslate shortcut registered with default Alt+Q')

  // v0.2.0 M3: Selection bubble sessionId deduplication & race guard
  let bubbleState = createInitialBubbleState()
  const firstAccept = acceptBubbleSession(bubbleState, { sessionId: 'b-1', text: 'Hello', x: 100, y: 120 })
  assert(
    firstAccept.accepted &&
      firstAccept.state.sessionId === 'b-1' &&
      firstAccept.state.sessionSeq === 1 &&
      firstAccept.cancelledRequestId === null,
    'm3 bubble accepts initial session',
  )
  bubbleState = { ...firstAccept.state, stream: beginStream('req-b1') }
  const dupPull = acceptBubbleSession(
    bubbleState,
    { sessionId: 'b-1', text: 'Hello', x: 100, y: 120 },
    { source: 'pull', pullStartPushSeq: 0 },
  )
  assert(
    dupPull.accepted === false && dupPull.state === bubbleState,
    'm3 bubble deduplicates identical cold-start push/pull sessionId',
  )
  const secondAccept = acceptBubbleSession(bubbleState, { sessionId: 'b-2', text: 'World', x: 200, y: 240 })
  assert(
    secondAccept.accepted &&
      secondAccept.cancelledRequestId === 'req-b1' &&
      secondAccept.state.sessionSeq === 2 &&
      !isCurrentBubbleSession(secondAccept.state, 'b-1', 1) &&
      isCurrentBubbleSession(secondAccept.state, 'b-2', 2),
    'm3 bubble rotates sessionSeq, cancels prior stream, and rejects stale sessionId checks',
  )

  // v0.2.0 M3 blind-review P1 fixes:
  // 1) Bubble pushSeq rejects late stale pull; invalidateBubbleSession aborts pending config/translation;
  //    mergeBubbleTranslatorConfig never rolls back ocrProfile
  const raceBase = createInitialBubbleState()
  const pullStartPushSeq = raceBase.pushSeq
  const pushedFresh = acceptBubbleSession(
    raceBase,
    { sessionId: 'b-fresh', text: 'Fresh text', x: 10, y: 20 },
    { source: 'push' },
  )
  assert(pushedFresh.accepted && pushedFresh.state.pushSeq === 1, 'm3 bubble push bumps pushSeq')
  const stalePull = acceptBubbleSession(
    pushedFresh.state,
    { sessionId: 'b-stale', text: 'Old text', x: 0, y: 0 },
    { source: 'pull', pullStartPushSeq },
  )
  assert(
    stalePull.accepted === false && stalePull.state.sessionId === 'b-fresh',
    'm3 late bubble_get_session pull cannot overwrite newer push',
  )
  const armed = { ...pushedFresh.state, stream: beginStream('req-fresh') }
  const closed = invalidateBubbleSession(armed)
  assert(
    closed.cancelledRequestId === 'req-fresh' &&
      closed.state.sessionId === null &&
      !isCurrentBubbleSession(closed.state, 'b-fresh', pushedFresh.state.sessionSeq),
    'm3 invalidateBubbleSession immediately invalidates session on close/Esc/expand',
  )
  const mergedCfg = mergeBubbleTranslatorConfig(
    { ...DEFAULT_CONFIG, ocrProfile: 'server' },
    { kind: 'traditional', id: 'google' },
  )
  assert(
    mergedCfg.ocrProfile === 'server' &&
      mergedCfg.activeTranslator?.kind === 'traditional' &&
      mergedCfg.activeTranslator.id === 'google',
    'm3 bubble engine switch preserves latest ocrProfile without rollback',
  )

  // 2) Long translation auto-scales down to 7px floor and ellipsizes cleanly without clipping
  const overflowLayout = computeOverlayFontSize(
    '这是一段非常非常长的中文翻译文本，用于验证在较小的原图覆写矩形框内，先自动缩小字号至更小下限并在依然溢出时追加省略号而不会静默裁切丢失。',
    120,
    32,
  )
  assert(
    overflowLayout.fontSize === 7 &&
      overflowLayout.truncated === true &&
      overflowLayout.lines.length * overflowLayout.lineHeight <= 32 &&
      (overflowLayout.lines[overflowLayout.lines.length - 1] ?? '').endsWith('…'),
    'm3 long translation scales to 7px floor and appends ellipsis within box height',
  )

  // 3) Server OCR profile size matches backend manifest (~194 MB / 203909085 bytes)
  assert(
    OCR_PROFILE_META.server.approxBytes === 203_909_085 && OCR_PROFILE_META.server.approxSize === '约 194 MB',
    'm3 server OCR profile size matches backend 203909085 bytes (~194 MB)',
  )

  // 4) Mixed VLM blocks with missing boxes preserve comparison text in paragraph aggregation
  const mixedVlm: OcrTextBlock[] = [
    {
      id: 'v-1',
      text: 'Title',
      translatedText: '标题',
      bounds: { x: 10, y: 10, width: 120, height: 26 },
      hasBox: true,
      confidence: 0.99,
      bgColor: '#ffffff',
      fgColor: '#1a1a1a',
    },
    {
      id: 'v-2',
      text: 'Footnote without coordinates',
      translatedText: '无坐标脚注文本',
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      hasBox: false,
      confidence: 0.95,
      bgColor: '#ffffff',
      fgColor: '#1a1a1a',
    },
  ]
  const mixedAgg = aggregateBlocksIntoParagraphs(mixedVlm)
  assert(
    mixedAgg.length === 2 &&
      mixedAgg.some((b) => b.hasBox === false && b.translatedText === '无坐标脚注文本'),
    'm3 mixed VLM aggregation preserves box-less comparison text blocks',
  )

  checkUpdateAndFeedback()
}

function checkUpdateAndFeedback(): void {
  const legacy = normalizeSettings({ language: 'zh-CN', saveDirectory: 'D:/shots', onboardingCompleted: true })
  assert(
    legacy.autoCheckUpdate && legacy.updateMirrorUrl === null && legacy.onboardingCompleted &&
      legacy.saveDirectory === 'D:/shots' && DEFAULT_SETTINGS.autoCheckUpdate && DEFAULT_SETTINGS.updateMirrorUrl === null,
    'm4 old settings default to automatic checks without a mirror',
  )
  const mirrorUrl = normalizeUpdateMirror('  https://mirror.example/path/  ')
  const disabled = normalizeSettings({ ...legacy, autoCheckUpdate: false, updateMirrorUrl: mirrorUrl })
  assert(
    !disabled.autoCheckUpdate && disabled.updateMirrorUrl === 'https://mirror.example/path' &&
      normalizeSettings({ ...disabled, theme: 'light' }).updateMirrorUrl === mirrorUrl &&
      normalizeSettings({ ...disabled, updateMirrorUrl: null }).updateMirrorUrl === null &&
      normalizeUpdateMirror(' ') === null,
    'm4 settings preserve explicit false, distinguish omitted and cleared mirror',
  )
  for (const invalid of ['http://mirror.example', 'https://', 'https:///host', 'https://u:p@host', 'https://host?key=x', 'https://host/#x']) {
    let rejected = false
    try { normalizeUpdateMirror(invalid) } catch { rejected = true }
    assert(rejected, 'm4 invalid mirror cannot be saved')
  }

  const { requestId: checkId } = createCheckInput(mirrorUrl)
  const checking = updateReducer({ status: 'idle' }, { type: 'check', requestId: checkId })
  assert(checking.status === 'checking' && updateReducer(checking, { type: 'install', requestId: checkId }) === checking,
    'm4 requires an available update before installing')
  const checked = { type: 'checked', requestId: checkId, mirrorUrl } as const
  const latest = updateReducer(checking, { ...checked, result: { status: 'up_to_date', currentVersion } })
  const unconfigured = updateReducer(checking, { ...checked, result: { status: 'unconfigured', currentVersion } })
  const offline = updateReducer(checking, {
    ...checked, result: { status: 'error', currentVersion, error: '网络不可用' },
  })
  const retry = { type: 'check', requestId: createCheckInput(mirrorUrl).requestId } as const
  assert(
    latest.status === 'up_to_date' && unconfigured.status === 'unconfigured' && unconfigured.message.includes('公钥') &&
      offline.status === 'error' && offline.message === '网络不可用' && updateReducer(offline, retry).status === 'checking',
    'm4 check results distinguish latest, unconfigured and recoverable errors',
  )
  const available = updateReducer(checking, {
    ...checked,
    result: { status: 'available', currentVersion, latestVersion: 'v0.3.2', notes: '修复问题\n支持新语言' },
  })
  if (available.status !== 'available') throw new Error('m4 release available')
  assert(
    available.version === 'v0.3.2' && available.notes.includes('\n') &&
      available.mirrorUrl === mirrorUrl && updateReducer(available, { type: 'reset' }).status === 'idle',
    'm4 available update retains release notes and the checked mirror until edited',
  )
  const input = createInstallInput(available)
  const { requestId } = input
  const start = updateReducer(available, { type: 'install', requestId })
  const event = { requestId, stage: 'downloading', progress: Number.NaN, downloadedBytes: 0, totalBytes: null } as const
  const unknown = updateReducer(start, { type: 'progress', event })
  const partial = updateReducer(unknown, { type: 'progress', event: { ...event, progress: 25 } })
  const half = updateReducer(partial, { type: 'progress', event: { ...event, downloadedBytes: 50, totalBytes: 100 } })
  const clamped = updateReducer(half, { type: 'progress', event: { ...event, downloadedBytes: 150, totalBytes: 100 } })
  assert(
    unknown.status === 'downloading' && unknown.progress === 0 && unknown.totalBytes === null &&
      partial.status === 'downloading' && partial.progress === 0.25 &&
      half.status === 'downloading' && half.progress === 0.5 &&
      clamped.status === 'downloading' && clamped.progress === 1 && isInstalling(clamped),
    'm4 unknown totals, percentages and byte fractions stay finite and bounded without early completion',
  )
  const installing = updateReducer(half, { type: 'progress', event: { ...event, stage: 'installing' } })
  const handoff = updateReducer(installing, { type: 'progress', event: { ...event, stage: 'done' } })
  const installed = { type: 'installed', requestId } as const
  const done = updateReducer(handoff, installed)
  const failed = updateReducer(half, { type: 'progress', event: { ...event, stage: 'error', error: '校验失败' } })
  assert(
    installing.status === 'installing' && installing.progress === 1 &&
      updateReducer(installing, { type: 'progress', event }) === installing &&
      updateReducer(half, retry) === half &&
      done.status === 'done' && !isInstalling(done) && updateReducer(done, { type: 'progress', event }) === done &&
      failed.status === 'error' && failed.message.includes('校验失败') && updateReducer(failed, installed) === failed &&
      updateReducer(start, installed).status === 'done' &&
      updateReducer(start, { type: 'failed', requestId, message: '安装失败' }).status === 'error',
    'm4 ignores late progress, preserves failures and handles a missing final event',
  )

  // 1. Check, install and retry each have independent UUIDs. Other producers
  // can broadcast all stages while our download is still in progress.
  const nextInstall = createInstallInput(available)
  const ids = [checkId, retry.requestId, requestId, nextInstall.requestId]
  assert(new Set(ids).size === ids.length &&
    ids.every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)),
    'm4 unique UUIDs per updater call')
  const retrying = updateReducer(available, { type: 'install', requestId: nextInstall.requestId })
  for (const otherId of [crypto.randomUUID(), crypto.randomUUID(), checkId, requestId, '']) {
    for (const stage of ['downloading', 'installing', 'done', 'error'] as const) {
      const foreign = { ...event, stage, requestId: otherId, progress: 1 }
      assert(updateReducer(retrying, { type: 'progress', event: foreign }) === retrying,
        'm4 tray, startup and stale progress cannot affect a retry')
    }
  }
  const staleFailure = { type: 'failed', requestId, message: '过期错误' } as const
  const rechecking = updateReducer(offline, retry)
  assert(
    updateReducer(retrying, installed) === retrying && updateReducer(retrying, staleFailure) === retrying &&
      updateReducer(rechecking, { ...checked, result: { status: 'up_to_date', currentVersion } }) === rechecking,
    'm4 old IPC resolutions and rejections cannot settle a new request',
  )

  // 2. An install is pinned to the exact release reviewed by the user.
  const changed = updateReducer(start, { type: 'failed', requestId, message: '更新版本已变更' })
  const rustMessage = '更新版本已变更或不可用，请再次检查更新并重新确认。'
  const viaEvent = updateReducer(start, { type: 'progress', event: { ...event, stage: 'error', error: rustMessage } })
  const viaRejection = updateReducer(start, { type: 'failed', requestId, message: rustMessage })
  assert(
    viaEvent.status === 'error' && viaEvent.message === rustMessage &&
      viaRejection.status === 'error' && viaRejection.message === rustMessage,
    'm4 keep the Rust version-change instructions exactly once on both failure paths',
  )
  const newCheck = updateReducer(changed, retry)
  const newer = updateReducer(newCheck, {
    ...checked, requestId: retry.requestId, result: { status: 'available', currentVersion, latestVersion: '0.4.0' },
  })
  assert(
    input.expectedVersion === 'v0.3.2' && input.mirrorUrl === mirrorUrl &&
      changed.status === 'error' && changed.message.includes('重新检查') && changed.message.includes('确认') &&
      updateReducer(changed, { type: 'install', requestId: nextInstall.requestId }) === changed &&
      newer.status === 'available' && createInstallInput(newer).expectedVersion === '0.4.0',
    'm4 version drift requires rechecking and explicit confirmation of the new version',
  )

  // 3. A done event is provisional until the matching install promise settles.
  const launchError = updateReducer(handoff, { type: 'progress', event: { ...event, stage: 'error', error: '启动失败' } })
  const reject = { type: 'failed', requestId, message: '安装程序未启动' } as const
  const rejected = updateReducer(launchError, reject)
  assert(
    isInstalling(handoff) && rejected.status === 'error' && rejected.message.includes('启动失败') &&
      updateReducer(handoff, reject).status === 'error' && updateReducer(rejected, retry).status === 'checking',
    'm4 installing -> done -> error -> IPC rejection remains a retryable failure',
  )

  // 4. A delayed theme save can confirm its own field without reverting the mirror.
  const published: string[] = []
  const begin = createSettingsSnapshots((snapshot) => published.push(snapshot.updateMirrorUrl ?? 'direct'))
  const themeReply = begin({ theme: 'dark' })
  const oldRead = begin()
  const mirrorReply = begin({ updateMirrorUrl: mirrorUrl })
  mirrorReply(disabled)
  themeReply({ ...legacy, theme: 'dark' })
  const current = oldRead(legacy)
  assert(
    published.length === 2 && published.every((url) => url === mirrorUrl) &&
      current.theme === 'dark' && !current.autoCheckUpdate &&
      createCheckInput(current.updateMirrorUrl).mirrorUrl === mirrorUrl,
    'm4 late theme and settings snapshots cannot replace the saved mirror used for checks',
  )

  // An older broadcast starts a read AFTER the save begins but BEFORE it commits.
  // Exercise both reply orders without relying on wall-clock timing.
  for (const target of ['https://fresh.test', null]) {
    for (const readFirst of [true, false]) {
      const old = { ...legacy, updateMirrorUrl: 'https://old.test' }
      const saved = { ...old, updateMirrorUrl: target }
      const visible: Array<string | null> = []
      const beginSync = createSettingsSnapshots((snapshot) => visible.push(snapshot.updateMirrorUrl))
      beginSync()(old)
      const saveMirror = beginSync({ updateMirrorUrl: target })
      const oldBroadcast = beginSync()
      const theme = beginSync({ theme: 'dark' })
      if (readFirst) oldBroadcast(old)
      const freshBroadcast = beginSync()
      const beforeConfirmation = visible.length
      const firstCheck = createCheckInput(saveMirror(saved).updateMirrorUrl)
      if (!readFirst) oldBroadcast(old)
      const afterTheme = theme({ ...old, theme: 'dark' })
      assert(
        firstCheck.mirrorUrl === target && afterTheme.updateMirrorUrl === target && afterTheme.theme === 'dark' &&
          visible.length > beforeConfirmation && visible.slice(beforeConfirmation).every((url) => url === target),
        'm4 the first check uses the confirmed mirror or explicit null before the new broadcast arrives',
      )
      assert(freshBroadcast(saved).updateMirrorUrl === target, 'm4 delayed fresh broadcast leaves the mirror intact')
      assert(beginSync()(old).updateMirrorUrl === old.updateMirrorUrl, 'm4 later independent reads remain authoritative')
    }
  }

  // 5. Simulate blocked reads and quota failures without touching real user storage.
  for (const failOn of ['get', 'set']) {
    let writes = 0
    let storageFailed = false
    const storage = {
      getItem() {
        if (failOn === 'get') throw new Error('blocked')
        return null
      },
      setItem() {
        writes++
        throw new Error('quota')
      },
    }
    try {
      const initial = previewSettings(undefined, storage)
      assert(!initial.onboardingCompleted, 'm4 first visit requires onboarding')
      previewSettings({ onboardingCompleted: true }, storage)
    } catch (error) {
      storageFailed = error instanceof Error && error.message.includes('浏览器')
      const skip = onboardingStorageFailure('skip', false, '本地存储不可用')
      const desktop = onboardingStorageFailure('skip', true, '持久化失败')
      assert(
        skip.dismiss && skip.message.includes('仅本次') && skip.message.includes('未保存') &&
          !desktop.dismiss && desktop.message.includes('持久化失败') &&
          !onboardingStorageFailure('capture', false, '').dismiss && !onboardingStorageFailure('tray', false, '').dismiss,
        'm4 only an explicit preview skip can dismiss onboarding without saving',
      )
    }
    assert(storageFailed && writes === (failOn === 'get' ? 0 : 1), 'm4 denied first read or quota failure cannot persist onboarding')
    let mirrorSaved = false
    try {
      previewSettings({ updateMirrorUrl: mirrorUrl }, storage)
      mirrorSaved = true
    } catch {
      // AboutSettings aborts the check when the save rejects.
    }
    assert(!mirrorSaved && writes === (failOn === 'get' ? 0 : 2), 'm4 preview storage failure cannot report a saved mirror')
  }

  assert(
    feedbackInput('bug', false) === null && feedbackInput('feature', false) === null &&
      PREVIEW_FEEDBACK_NOTICE.includes('未配置') && !PREVIEW_FEEDBACK_NOTICE.includes('https://') &&
      feedbackInput('bug', true)?.includeDiagnostics === true && feedbackInput('feature', true)?.includeDiagnostics === false,
    'm4 browser preview cannot make issue requests, desktop sends diagnostics only for bugs',
  )
  const report: Diagnostics & { apiKey: string; clipboard: string } = {
    appVersion: currentVersion, os: 'windows', arch: 'x86_64', activeTranslator: 'bing', ocrProfile: 'mobile',
    monitors: [{ width: 1920, height: 1080, scaleFactor: 1.25 }],
    markdown: `### SnapInk ${currentVersion}\n- Display: 1920 × 1080 @ 125%\n`,
    apiKey: 'sentinel-key', clipboard: 'sentinel-text',
  }
  const preview = diagnosticMarkdown(report)
  assert(
    SNAPINK_NAME === `SnapInk（瞬墨）v${currentVersion}` && preview === report.markdown.trim() && !preview.includes('sentinel') &&
      diagnosticMarkdown({ ...report, markdown: ' ' }) === '',
    'm4 diagnostic preview and copy use only redacted Markdown, never raw metadata or personal content',
  )
}
