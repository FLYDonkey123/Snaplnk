import assert from 'node:assert/strict'
import test from 'node:test'
import { CaptureSession, requireCanvas } from '../src/engine/captureSession.ts'

const region = { x: 7, y: 8, width: 48, height: 32 }
const press = { button: 0, pointerId: 37 }
const create = { mode: 'create', handle: null, start: { x: 7, y: 8 }, hover: region, origin: null }

const first = { frameId: 'frame-A', requestId: 'request-A', sequence: 1 }
const second = { frameId: 'frame-B', requestId: 'request-B', sequence: 2 }

for (const op of ['pin', 'OCR', 'close after scroll cancellation']) {
  test(op + ' completion cannot close the next capture', async () => {
    const s = new CaptureSession()
    s.begin(first)
    const owner = s.current
    const result = Promise.resolve().then(() => s.takeClose(owner))
    s.begin(second)
    assert.equal(await result, null)
    assert.equal(s.current, second)
  })
}

test('duplicate Esc never yields an unscoped close', () => {
  const s = new CaptureSession()
  s.begin(first)
  assert.equal(s.takeClose(s.current), first)
  assert.equal(s.takeClose(s.current), null)
  assert.equal(s.takeClose(first), null)
  assert.equal(s.begin(first), false)
})

test('out-of-order ready, closed and cold snapshots are ignored', () => {
  const s = new CaptureSession()
  assert.ok(s.begin(second))
  assert.equal(s.begin(first), false)
  assert.equal(s.closed(first), false)
  assert.equal(s.closed({ ...second, frameId: first.frameId }), false)
  assert.equal(s.closed({ ...second, requestId: first.requestId }), false)
  assert.equal(s.current, second)
  assert.ok(s.closed(second))
  assert.equal(s.begin(second), false)
  assert.equal(s.current, null)
})

for (const op of ['scroll', 'history']) {
  test(op + ' response cannot install in a new request', async () => {
    const s = new CaptureSession()
    s.begin(first)
    const reply = s.replace(first, 'candidate', async () => {}, () => assert.fail())
    assert.equal(s.takeClose(first), null)
    s.begin(second)
    assert.equal(await reply, null)
    assert.equal(s.current, second)
    assert.equal(await s.replace(first, 'late', () => assert.fail(), () => assert.fail()), null)
  })
}

test('Esc during a single in-flight commit closes only its acknowledged candidate', async () => {
  const s = new CaptureSession()
  s.begin(first)
  const calls = []
  const reply = s.replace(first, 'candidate', async () => {}, target => {
    calls.push(s.takeClose(target))
    s.closed(target)
  })
  assert.equal(s.takeClose(first), null)
  assert.equal(s.takeClose(first), null)
  assert.equal(await reply, null)
  assert.deepEqual(calls, [{ ...first, frameId: 'candidate' }])
  assert.equal(s.current, null)
})

test('a failed commit leaves the original frame closable', async () => {
  const s = new CaptureSession()
  s.begin(first)
  await assert.rejects(s.replace(first, 'failed', async () => { throw new Error('failed') }, () => assert.fail()))
  assert.equal(s.takeClose(first), first)
})

test('empty, lost and absent canvas contexts cannot acknowledge presentation', () => {
  assert.throws(() => requireCanvas(null, 1, 1))
  assert.throws(() => requireCanvas({ getContext: () => null }, 1, 1))
  assert.throws(() => requireCanvas({ getContext: () => ({ isContextLost: () => true }) }, 1, 1))
  assert.throws(() => requireCanvas({ getContext: () => ({}) }, 0, 1))
  const ctx = {}
  assert.equal(requireCanvas({ getContext: () => ctx }, 1, 1), ctx)
})

test('close before ready cannot resurrect a frame from the subscription snapshot', () => {
  const s = new CaptureSession()
  assert.ok(s.closed(second))
  assert.equal(s.begin(first), false)
  assert.equal(s.begin(second), false)
  assert.equal(s.current, null)
})

test('a close for the committed replacement wins against a late commit response', async () => {
  const s = new CaptureSession()
  s.begin(first)
  const reply = s.replace(first, 'candidate', async () => {}, () => assert.fail())
  assert.ok(s.closed({ ...first, frameId: 'candidate' }))
  assert.equal(await reply, null)
  assert.equal(s.current, null)
})

test('failed hide keeps the canvas ticket and permits a scoped Esc retry', () => {
  const s = new CaptureSession()
  s.begin(first)
  assert.equal(s.takeClose(first), first)
  assert.equal(s.takeClose(first), null)
  assert.equal(s.owns(first), false)
  assert.ok(s.closeFailed(first))
  assert.ok(s.owns(first))
  assert.equal(s.takeClose(first), first)
  assert.ok(s.closed(first))
  assert.equal(s.closeFailed(first), false)
  assert.equal(s.current, null)
})

test('a late hide rejection never restores an older frame over a new request', () => {
  const s = new CaptureSession()
  s.begin(first)
  s.takeClose(first)
  s.begin(second)
  assert.equal(s.closeFailed(first), false)
  assert.equal(s.closed(first), false)
  assert.ok(s.owns(second))
})

test('an editor pointerdown during native handoff supersedes late automatic OCR', () => {
  const s = new CaptureSession()
  s.begin(first)
  const accept = s.nativeHandoff(first)
  assert.ok(accept())
  assert.ok(s.beginDrag(press, create))
  assert.equal(accept(), false)
  const retry = s.nativeHandoff(first)
  s.begin(second)
  assert.equal(retry(), false)
})

// Use the same EventTarget subscriptions and selection gate as CaptureView.
// A successful commit represents the only route to automatic OCR and close.
function fixture(handoff = false) {
  const target = new EventTarget()
  const s = new CaptureSession()
  s.begin(first)
  const calls = []
  const cleared = []
  const accept = handoff ? s.nativeHandoff(first) : null
  const commit = rect => {
    calls.push(['openOcrResult', rect])
    calls.push(['close', s.takeClose(first)])
  }
  const off = s.watchDragEnd(target, (drag, cancelled) => cleared.push([drag?.mode, cancelled]), commit)
  function fire(type, fields = {}) {
    target.dispatchEvent(Object.assign(new Event(type), fields))
  }
  function draw() {
    assert.ok(s.beginDrag(press, create))
    s.drag.moved = true
    s.drag.rubber = region
  }
  return { s, calls, cleared, fire, draw, off, reply() { if (accept?.()) commit(region) } }
}

for (const handoff of [false, true]) {
  const phase = handoff ? 'native handoff' : 'editor'
  for (const reason of ['pointercancel', 'blur']) {
    test(phase + ' ' + reason + ' discards the box before any later release', () => {
      const ui = fixture(handoff)
      ui.draw()
      ui.fire(reason, press)
      assert.equal(ui.s.drag, null)
      assert.deepEqual(ui.cleared, [['create', true]])
      assert.equal(ui.s.beginDrag({ ...press, button: 2 }, create), false)
      ui.fire('pointerup', { ...press, button: 2 })
      ui.fire('pointerup', { ...press, pointerId: 81 })
      ui.fire('pointerup', press)
      ui.reply()
      assert.deepEqual(ui.calls, [])
      assert.ok(ui.s.owns(first))
      ui.draw()
      ui.fire('pointerup', press)
      assert.deepEqual(ui.calls, [['openOcrResult', region], ['close', first]])
      ui.off()
    })
  }

  test(phase + ' rejects a second pointer and only commits one matching left release', () => {
    const ui = fixture(handoff)
    ui.draw()
    assert.equal(ui.s.beginDrag({ ...press, pointerId: 64 }, create), false)
    ui.fire('pointerup', { ...press, pointerId: 64 })
    assert.equal(ui.s.drag.pointerId, press.pointerId)
    ui.reply()
    assert.deepEqual(ui.calls, [])
    ui.fire('pointerup', press)
    ui.fire('pointerup', press)
    assert.deepEqual(ui.calls, [['openOcrResult', region], ['close', first]])
    ui.off()
  })

  test(phase + ' right release cannot promote rubber or a hover target', () => {
    for (const moved of [true, false]) {
      const ui = fixture(handoff)
      if (moved) ui.draw()
      else assert.ok(ui.s.beginDrag(press, create))
      ui.fire('pointerup', { ...press, button: 2 })
      ui.fire('pointerup', press)
      ui.reply()
      assert.deepEqual(ui.calls, [])
      assert.equal(ui.s.drag, null)
      ui.off()
    }
  })
}

test('blur or cancellation also retires a pending native-only selection', () => {
  for (const event of ['blur', 'pointercancel']) {
    const ui = fixture(true)
    ui.fire(event, press)
    ui.reply()
    assert.deepEqual(ui.calls, [])
    ui.off()
  }
  const valid = fixture(true)
  valid.reply()
  assert.deepEqual(valid.calls, [['openOcrResult', region], ['close', first]])
  valid.off()
})

test('a replacement frame cannot inherit its predecessor’s active pointer', () => {
  const ui = fixture(true)
  ui.draw()
  ui.s.begin(second)
  ui.fire('pointerup', press)
  ui.reply()
  assert.ok(ui.s.owns(second))
  assert.deepEqual(ui.calls, [])
  ui.off()
})
