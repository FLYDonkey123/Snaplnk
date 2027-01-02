import assert from 'node:assert/strict'
import test from 'node:test'
import { CAPTURE_ORDER, ANNOTATION_ORDER, normalizeOrders, orderedTools, toolAtKey } from '../src/engine/configModel.ts'
import { handleAnnotationKey } from '../src/engine/annotationSession.ts'

test('legacy, malformed and partial orders retain only valid unique IDs and complete in default order', () => {
  const defaults = { captureToolOrder: [...CAPTURE_ORDER], annotationToolOrder: [...ANNOTATION_ORDER] }
  assert.deepEqual(normalizeOrders(), defaults)
  assert.deepEqual(normalizeOrders({ captureToolOrder: 'pen', annotationToolOrder: null }), defaults)
  const value = normalizeOrders({
    captureToolOrder: [null, 'laser', 'laser', 'pen', {}, ' PEN', '__proto__'],
    annotationToolOrder: [1, 'blur', 'eraser', 'eraser', 'select'],
  })
  assert.deepEqual(value.captureToolOrder, ['laser', 'pen', ...CAPTURE_ORDER.filter(id => !['laser', 'pen'].includes(id))])
  assert.deepEqual(value.annotationToolOrder, ['eraser', ...ANNOTATION_ORDER.slice(0, -1)])
  assert.deepEqual(normalizeOrders(value), value)
})

test('rendered hints match reordered capture and draw shortcuts with no shortcut after ten', () => {
  for (const order of [[...CAPTURE_ORDER].reverse(), [...ANNOTATION_ORDER].reverse()]) {
    assert.equal(toolAtKey(order, '10'), undefined)
    assert.equal(toolAtKey(order, ''), undefined)
    orderedTools(order).forEach(({ id, keyHint }, i) => {
      assert.equal(keyHint, '1234567890'[i])
      if (i >= 10) return
      assert.equal(toolAtKey(order, keyHint), id)
      if (order.length === 10) {
        const key = (props, mode = 'draw', typing = false) =>
          handleAnnotationKey({ key: keyHint, ...props }, mode, {}, typing, null, order)
        assert.equal(key({}).tool, id)
        for (const mod of ['ctrlKey', 'altKey', 'metaKey']) assert.equal(key({ [mod]: true }).handled, false)
        assert.equal(key({}, 'passthrough').handled, false)
        assert.equal(key({}, 'draw', true).handled, false)
      }
    })
  }
})
