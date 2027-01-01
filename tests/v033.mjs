import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } })
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--no-proxy-server'] })
const page = await (await browser.newContext()).newPage()
const base = server.resolvedUrls.local[0]
page.setDefaultTimeout(7000)
const errors = []
page.on('pageerror', e => errors.push(String(e)))
try {
  await page.goto(base + '#settings')
  await page.getByText('跳过引导').click()
  await page.locator('.nav-item').filter({ hasText: '快捷键与通用' }).click()
  const bubble = await page.context().newPage()
  await bubble.goto(base + '#bubble')
  await bubble.locator('.bubble-shell').waitFor()
  const slider = page.getByLabel('划词窗口透明度')
  await slider.fill('58')
  await bubble.waitForFunction(() => getComputedStyle(document.querySelector('.bubble-shell')).opacity === '0.58', null, { timeout: 5000 })
  await bubble.reload()
  await bubble.waitForFunction(() => document.querySelector('.bubble-shell')?.style.opacity === '0.58')
  assert.equal(await bubble.locator('.bubble-engine-select option').filter({ hasText: 'deepseek-flash' }).count(), 1)
  await bubble.close()
  await page.reload()
  await page.locator('.nav-item').filter({ hasText: '快捷键与通用' }).click()
  assert.equal(await slider.inputValue(), '58')
  await page.evaluate(() => {
    const key = 'snapink.preview.config'
    const config = JSON.parse(localStorage.getItem(key))
    config.providers[0].model = 'deepseek-chat'
    localStorage.setItem(key, JSON.stringify(config))
  })
  await page.goto(base + '#translate')
  await page.locator('.model-select option').filter({ hasText: 'deepseek-flash' }).waitFor({ state: 'attached' })
  console.log('Live bubble opacity, persistence and model IDs passed')

  for (const route of ['annotation', 'capture']) {
    await page.goto(base + '#' + route)
    if (route === 'capture') {
      await page.locator('.capture-hint').waitFor()
      await page.mouse.move(90, 100)
      await page.mouse.down()
      await page.mouse.move(950, 580, { steps: 5 })
      await page.mouse.up()
    }
    await page.click('[aria-label="文字"]')
    const editor = page.locator('.vector-text')
    for (const action of ['Enter', 'Escape', 'blur']) {
      await page.mouse.click(300, 240)
      await page.waitForFunction(() => document.activeElement?.matches('.vector-text'))
      await page.keyboard.insertText('输入中文')
      await editor.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })))
      await page.keyboard.press('Shift+Enter')
      await page.keyboard.insertText('第二行')
      assert.equal(await editor.inputValue(), '输入中文\n第二行')
      if (action === 'blur') await editor.blur()
      else await page.keyboard.press(action)
      await editor.waitFor({ state: 'detached' })
    }
    await page.keyboard.press('Control+z')
    if (route === 'capture') {
      assert.ok(await page.getByLabel('撤销', { exact: true }).isEnabled())
      await page.keyboard.press('Control+z')
      assert.ok(await page.getByLabel('撤销', { exact: true }).isDisabled())
    }
    console.log(route, 'focus, IME, Shift+Enter, Enter, Escape, blur and undo exercised')
  }
  await page.evaluate(() => localStorage.setItem('snapink.preview.ocr.model.mobile', JSON.stringify({ state: 'ready' })))
  await page.goto(base + '#ocr?frameId=demo-ocr&tab=translate')
  await page.locator('.ocr-overlay-box').nth(1).waitFor()
  assert.ok(await page.locator('.ocr-overlay-box').evaluateAll(nodes => nodes.every(n =>
    n.scrollHeight <= n.clientHeight + 1 && !n.innerText.endsWith('…'))))
  await page.getByText('原文·译文对比').click()
  const text = page.locator('.ocr-comparison-text')
  await text.nth(1).waitFor()
  const image = await page.locator('.ocr-comparison img').boundingBox()
  assert.ok((await text.first().boundingBox()).y >= image.y + image.height)
  const long = '中文段落较长时仍能完整显示和划选。'.repeat(15)
  await text.first().fill(long)
  assert.equal(await text.first().evaluate(el => { el.select(); return el.value.slice(el.selectionStart, el.selectionEnd) }), long)
  assert.ok(await text.first().evaluate(el => el.scrollHeight <= el.clientHeight + 1))
  const first = await text.first().boundingBox()
  assert.ok((await text.nth(1).boundingBox()).y >= first.y + first.height)
  await page.evaluate(() => {
    window.closedCount = 0
    window.close = () => window.closedCount++
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true }))
  })
  assert.equal(await page.evaluate(() => window.closedCount), 0)
  const modelMenu = page.locator('.ocr-topbar .model-select')
  await modelMenu.click()
  assert.ok(await modelMenu.evaluate(el => el.matches(':open')))
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.closedCount), 0)
  await modelMenu.blur()
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.closedCount), 1)
  await page.locator('[role="tab"]').nth(1).click()
  await page.keyboard.press('Escape')
  assert.equal(await page.evaluate(() => window.closedCount), 2)
  console.log('Overlay, comparison text selection/reflow and both Esc paths passed')
  assert.deepEqual(errors, [])
} catch (error) {
  console.error(page.url(), (await page.locator('body').innerText()).slice(0, 500), errors)
  throw error
} finally {
  await browser.close()
  await server.close()
}
