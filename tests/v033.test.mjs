import assert from 'node:assert/strict'
import test from 'node:test'
import { canonicalModel, normalizeBubbleOpacity, modelCandidates, canDisableThinking, DEFAULT_CONFIG } from '../src/engine/configModel.ts'

test('official aliases migrate without rewriting third-party model IDs', () => {
  const p = DEFAULT_CONFIG.providers[0]
  assert.equal(p.model, 'deepseek-flash')
  for (const name of ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-flash']) {
    assert.equal(canonicalModel('https://API.DEEPSEEK.COM/v1', name), p.model)
    assert.equal(canonicalModel('https://api.deepseek.com.example.org/v1', name), name)
    assert.ok(!modelCandidates(p).includes(name))
  }
  for (const model of ['deepseek-flash', 'deepseek-v4-pro']) {
    assert.equal(canonicalModel(p.baseUrl, model), model)
    assert.ok(canDisableThinking({ ...p, model }))
    assert.ok(modelCandidates(p).includes(model))
  }
})

test('bubble opacity defaults, rounds and clamps', () => {
  assert.deepEqual([undefined, NaN, 0, 39, 60.6, 120].map(normalizeBubbleOpacity), [100, 100, 40, 40, 61, 100])
})
