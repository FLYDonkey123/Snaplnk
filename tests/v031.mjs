import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// Run after npm run build. Verify packaged assets, including lazy text files.
const server = await preview({ preview: { host: '127.0.0.1', port: 0 } })
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--no-proxy-server'] })
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(15000)
  const base = server.resolvedUrls.local[0]
  const fetched = []
  page.on('request', req => {
    if (req.url().includes('THIRD_PARTY')) fetched.push(req.url())
  })
  await page.goto(base + '#settings', { waitUntil: 'domcontentloaded' })
  await page.getByText('跳过引导').click()
  await page.getByText('快捷键与通用', { exact: true }).click()
  for (const [label, key] of [['输入翻译', 'Ctrl+Alt+I'], ['贴图穿透', 'Ctrl+Alt+P']]) {
    const row = page.locator('.shortcut-row').filter({ hasText: label })
    assert.ok((await row.textContent()).replace(/\s/g, '').includes(key))
  }
  console.log('Shortcut settings OK')
  await page.locator('.nav-item').filter({ hasText: '关于与更新' }).click()
  const trigger = page.getByRole('button', { name: 'MIT 开源许可' })
  await trigger.click()
  const dialog = page.locator('dialog[open]')
  const check = async path => {
    const expected = readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
    await page.waitForFunction(length => document.querySelector('dialog pre')?.textContent.length >= length, expected.length)
    assert.ok((await dialog.locator('pre').textContent()).replace(/\r\n/g, '\n') === expected, path)
  }
  await check('LICENSE')
  assert.equal(fetched.length, 0)
  await dialog.getByText('第三方许可').click()
  await check('THIRD_PARTY_LICENSES.md')
  assert.equal(fetched.length, 1)
  await dialog.getByText('第三方声明').click()
  await check('src-tauri/THIRD_PARTY_NOTICES.txt')
  assert.equal(fetched.length, 2)
  for (const esc of [true, false]) {
    if (!esc) { await trigger.click(); await check('LICENSE') }
    if (esc) await page.keyboard.press('Escape')
    else await dialog.getByText('关闭').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.ok(await trigger.evaluate(el => el === document.activeElement))
  }
  console.log('Offline files, lazy loading and focus OK')
  await page.goto(base + '#bubble')
  await page.locator('.bubble-footer').waitFor()
  assert.ok(await page.evaluate(() => {
    const card = document.querySelector('.bubble-card').getBoundingClientRect()
    return [card.top, card.bottom - 1].every(y =>
      document.elementFromPoint(card.left + 100, y)?.closest('[data-tauri-drag-region]')?.dataset.tauriDragRegion === 'deep') &&
      [...document.querySelectorAll('header select, header button')].every(el => el.dataset.tauriDragRegion === 'false') &&
      getComputedStyle(document.querySelector('.bubble-output')).userSelect === 'text' &&
      document.querySelector('footer').offsetHeight >= 28
  }))
  console.log('Bubble borders and controls OK')
  await page.goto(base + '#pin')
  await page.locator('[aria-label="鼠标穿透"]').evaluate(el => el.click())
  await page.getByText(/Ctrl\+Alt\+P/).waitFor()
  await page.waitForTimeout(3000)
  assert.ok(await page.locator('.toast').isVisible())
  console.log('Pin recovery hint OK')
  await page.goto(base + '#capture')
  await page.locator('.capture-hint').waitFor()
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { write: async () => { if (window.failCopy) throw Error() } },
  }))
  const copy = page.locator('[aria-label="复制"]')
  for (const key of ['click', 'Enter', 'Control+c']) {
    await page.mouse.move(90, 100)
    await page.mouse.down()
    await page.mouse.move(680, 470, { steps: 5 })
    await page.mouse.up()
    await copy.waitFor()
    if (key === 'click') {
      await page.evaluate(() => { window.failCopy = true })
      await copy.click()
      await page.getByText(/没有桌面剪贴板接口/).waitFor()
      assert.ok(await copy.isVisible())
      await page.evaluate(() => { window.failCopy = false })
      await copy.click()
    } else await page.keyboard.press(key)
    await copy.waitFor({ state: 'hidden' })
    console.log('Copy and exit OK', key)
  }
  // Simulate a registered custom binding, then a system conflict.
  await page.evaluate(() => {
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'pin-test' } },
      transformCallback: callback => callback,
      invoke: async (name, args) => {
        if (name === 'plugin:event|listen' && args.event === 'pin:click-through') {
          window.pinEvent = args.handler
        }
        return 1
      },
    }
    location.hash = 'pin'
  })
  await page.waitForFunction(() => typeof window.pinEvent === 'function')
  const send = (enabled, exitKey) => page.evaluate(payload => window.pinEvent({ payload }), { enabled, exitKey })
  await send(true, 'Alt+J')
  await page.getByText(/按 Alt\+J 退出/).waitFor()
  await send(false, null)
  await page.locator('[aria-label="鼠标穿透"][aria-pressed="false"]').waitFor({ state: 'attached' })
  await send(true, null)
  await page.getByText(/从托盘贴图历史恢复/).waitFor()
  console.log('Pin desktop events, custom key and conflict fallback OK')
} finally {
  await browser.close()
  server.httpServer.close()
}

