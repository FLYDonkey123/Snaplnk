import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } })
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--no-proxy-server'] })
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', e => console.error(e))
  const base = server.resolvedUrls.local[0]
  await page.goto(base + '#settings')
  const first = page.locator('.onboarding-modal .shortcut-row').first()
  await first.getByText('修改').click()
  await first.getByText(/请按下快捷键/).waitFor()
  await page.keyboard.press('a')
  await first.getByText(/不支持此键/).waitFor()
  await page.locator('.onboarding-step-pill').nth(1).click()
  await page.locator('.onboarding-step-pill').first().click()
  await first.getByText('修改').waitFor()
  await page.getByText('跳过引导').click()
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version
  const title = 'SnapInk（瞬墨）v' + version
  await page.locator('.settings-nav-foot').getByText(title + ' · MIT', { exact: true }).waitFor()
  await page.locator('.nav-item').filter({ hasText: '关于与更新' }).click()
  await page.getByRole('heading', { name: title, exact: true }).waitFor()
  console.log('Settings and About match package.json', version)
  await page.getByText('快捷键与通用', { exact: true }).click()
  const row = page.locator('.shortcut-list .shortcut-row').first()
  const start = async () => {
    await row.getByText('修改').click()
    await row.getByText(/请按下快捷键/).waitFor()
  }
  await start()
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await row.getByText('修改').waitFor()
  await start()
  await page.keyboard.press('F3')
  await page.getByText(/候选键 F3/).waitFor()
  assert.equal(await row.locator('.kbd-pill').textContent(), 'F1')
  assert.equal(await row.locator('.badge.error').count(), 0)
  await start()
  await page.evaluate(() => {
    for (const repeat of [true, false, false]) window.dispatchEvent(new KeyboardEvent('keydown',
      { key: 'Process', code: repeat ? 'KeyW' : 'KeyJ', altKey: true, repeat }))
  })
  await row.getByText('Alt+J', { exact: true }).waitFor()
  console.log('Shared recorder, blur, step, candidate conflict and IME passed')
  await page.locator('.nav-item').filter({ hasText: '翻译引擎' }).click()
  await page.locator('.engine-subtab').nth(1).click()
  const model = page.locator('#provider-model')
  await page.locator('#slot-text').selectOption('qwen')
  assert.equal(await model.inputValue(), 'qwen-plus')
  await page.locator('#slot-vlm').selectOption('deepseek')
  assert.equal(await model.inputValue(), 'deepseek-flash')
  const thinking = page.getByLabel('关闭思考（翻译提速）')
  await thinking.check()
  await page.getByText('获取模型列表', { exact: true }).click()
  await model.fill('ep-custom')
  assert.ok(await thinking.isDisabled())
  await model.fill('deepseek-reasoner')
  await model.blur()
  assert.equal(await model.inputValue(), 'deepseek-flash')
  await model.fill('qwen3:8b')
  await page.locator('summary').filter({ hasText: '自定义附加' }).click()
  const json = page.getByLabel('自定义附加请求参数（JSON）')
  await json.fill('{"model":"override"}')
  await page.getByText('不能覆盖 messages、stream 或 model').waitFor()
  await json.fill('{"temperature":0.2}')
  assert.equal(await json.getAttribute('aria-invalid'), 'false')
  console.log('Editor follows slots, manual entry and JSON validation passed')
  await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem('snapink.preview.settings'))
    settings.shortcuts.find(x => x.action === 'selectionTranslate').accelerator = 'Alt+Z'
    localStorage.setItem('snapink.preview.settings', JSON.stringify(settings))
    localStorage.setItem('snapink.preview.bubble.session', JSON.stringify({ sessionId: 'warn', text: '', notice: '剪贴板包含文件或特殊格式，无法无损备份。' }))
  })
  await page.goto(base + '#bubble')
  await page.getByText(/剪贴板包含文件/).waitFor()
  const busy = '剪贴板正被其他程序占用，请稍后重试。'
  await page.evaluate(notice => localStorage.setItem('snapink.preview.bubble.session',
    JSON.stringify({ sessionId: 'busy', text: '', notice })), busy)
  await page.reload()
  await page.getByText(busy, { exact: true }).waitFor()
  console.log('Clipboard contention notice passed')
  await page.evaluate(() => localStorage.setItem('snapink.preview.bubble.session', JSON.stringify({ sessionId: 'empty', text: '' })))
  await page.reload()
  await page.getByText(/按 Alt\+Z/).waitFor()
  console.log('Clipboard notice and dynamic selection shortcut passed')
  await page.goto(base + '#settings')
  await page.locator('.nav-item').first().waitFor()
  // Install the desktop mock only after the preview has initialized.
  await page.evaluate(() => {
    const rows = JSON.parse(localStorage.getItem('snapink.preview.settings')).shortcuts.map((s, i) =>
      ({ ...s, bound: i !== 1, actual: i === 1 ? [] : [s.accelerator], error: i === 1 ? 'systemOccupied' : null }))
    window.calls = []
    window.__TAURI_INTERNALS__ = {
      invoke: async (command, args) => {
        if (command === 'shortcut_status') return rows
        if (command === 'shortcut_recording') {
          window.calls.push(args.input.enabled)
          await new Promise(resolve => setTimeout(resolve, 30))
        }
        if (command === 'shortcut_update') {
          window.calls.push(args.input.accelerator)
          throw new Error('系统占用')
        }
      },
    }
  })
  await page.getByText('快捷键与通用', { exact: true }).click()
  await page.locator('.shortcut-row.is-conflict').getByText('系统占用').waitFor()
  await start()
  await page.keyboard.press('F1')
  await page.getByText(/候选键 F1/).waitFor()
  assert.equal(await row.locator('.badge.error').count(), 0)
  await start()
  await page.locator('.nav-item').first().click()
  await page.waitForFunction(() => window.calls.length === 5)
  assert.deepEqual(await page.evaluate(() => window.calls), [true, false, 'F1', true, false])
  console.log('Desktop IPC ordering, startup conflict and sidebar cancellation passed')
} finally {
  await browser.close()
  await server.close()
}
