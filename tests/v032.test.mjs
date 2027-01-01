import assert from 'node:assert/strict'
import test from 'node:test'
import { formatKeyToAccelerator as key, canDisableThinking, modelCandidates, extraError } from '../src/engine/configModel.ts'

test('physical codes, IME, symbols and controlled fallbacks', () => {
  for (let i = 1; i <= 24; i++) assert.equal(key({ key: 'Process', code: 'F' + i }), 'F' + i)
  assert.equal(key({ key: 'Process', code: 'KeyQ', altKey: true }), 'Alt+Q')
  assert.equal(key({ key: '!', code: 'Digit1', shiftKey: true }), 'Shift+1')
  assert.equal(key({ key: '+', code: 'Equal', shiftKey: true }), 'Shift+Equal')
  assert.equal(key({ key: '+', code: 'NumpadAdd', ctrlKey: true }), 'Ctrl+NumpadAdd')
  assert.equal(key({ key: 'End', code: 'Numpad1', ctrlKey: true }), 'Ctrl+Numpad1')
  for (const e of [{ key: '=', code: 'NumpadEqual' }, { key: '1', location: 3 }, { key: 'Process' },
    { key: 'AltGraph' }, { key: 'x', getModifierState: () => true }, { key: 'F25' }, { key: 'x', code: 'Untrusted' }]) {
    assert.equal(key({ ...e, ctrlKey: true }), null)
  }
  assert.equal(key({ key: 'x' }), null)
})

test('model host and capability guard, JSON core fields', () => {
  const p = { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-v4-flash' }
  assert.ok(canDisableThinking(p))
  assert.ok(modelCandidates(p).includes(p.model))
  assert.equal(canDisableThinking({ ...p, model: 'deepseek-reasoner' }), false)
  assert.equal(canDisableThinking({ ...p, baseUrl: 'https://api.deepseek.com.example.org' }), false)
  for (const value of ['null', '[]', '1', '{', '{"model":0}', '{"messages":[]}', '{"stream":true}']) assert.ok(extraError(value))
  assert.equal(extraError('{"temperature":0.2}'), '')
})
