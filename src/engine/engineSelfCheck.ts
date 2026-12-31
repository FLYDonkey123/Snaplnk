import {
  AnnotationEngine,
  clampPoint,
  clampRectInside,
  clampToVisibleRect,
  createId,
  fitShape,
  hitTest,
  pickVisibleRect,
  resizeRect,
  smoothPen,
  stepGlyph,
  type Shape,
} from './annotationEngine'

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
}
