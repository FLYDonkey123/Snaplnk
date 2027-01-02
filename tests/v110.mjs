import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { CAPTURE_ORDER, ANNOTATION_ORDER, TOOL_LABELS } from '../src/engine/configModel.ts'

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } })
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--no-proxy-server'] })
const context = await browser.newContext({ viewport: { width: 1240, height: 1000 } })
context.setDefaultTimeout(9000)
const errors = []
async function open(route) {
  const page = await context.newPage()
  page.on('pageerror', err => errors.push(String(err)))
  await page.goto(server.resolvedUrls.local[0] + '#' + route)
  return page
}
const digits = '1234567890'
async function verifyKeys(page, order) {
  for (const [i, key] of [...digits].entries()) {
    const label = TOOL_LABELS[order[i]]
    await page.keyboard.press(key)
    await page.locator('[title="' + label + ' (' + key + ')"][aria-pressed="true"]').waitFor()
  }
  const active = () => page.locator('.toolbar-group .icon-btn[aria-pressed="true"]').first().getAttribute('aria-label')
  for (const modifier of ['Control', 'Alt', 'Meta']) {
    await page.keyboard.press(modifier + '+1')
    assert.equal(await active(), TOOL_LABELS[order[9]])
  }
  await page.evaluate(() => document.body.appendChild(document.createElement('textarea')).focus())
  await page.keyboard.press('1')
  assert.equal(await active(), TOOL_LABELS[order[9]])
  await page.evaluate(() => document.activeElement.remove())
}
try {
  const settings = await open('settings')
  await settings.getByText('跳过引导').click()
  const general = settings.locator('.nav-item').filter({ hasText: '快捷键与通用' })
  await general.click()
  const capture = settings.getByRole('group', { name: '截图工具栏' })
  const draw = settings.getByRole('group', { name: '屏幕批注工具栏' })
  const rows = list => list.locator('[data-tool]')
  const ids = list => rows(list).evaluateAll(nodes => nodes.map(node => node.dataset.tool))
  await rows(capture).first().waitFor()
  assert.deepEqual(await ids(capture), CAPTURE_ORDER)
  assert.deepEqual(await ids(draw), ANNOTATION_ORDER)
  assert.deepEqual(await capture.locator('kbd').allTextContents(), [...digits, '—', '—', '—', '—'])
  assert.deepEqual(await draw.locator('kbd').allTextContents(), [...digits])
  const shot = await open('capture')
  await shot.waitForSelector('.capture-hint')
  const ignored = () => shot.evaluate(() => ['1', '0'].every(key =>
    window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))))
  assert.equal(await ignored(), true)
  await shot.mouse.move(80, 90)
  await shot.mouse.down()
  await shot.mouse.move(980, 660, { steps: 5 })
  await shot.mouse.up()
  await shot.locator('[title="高斯模糊 (0)"]').waitFor()
  const canvas = await open('annotation')
  const toolbar = await open('annotation-toolbar')
  for (const page of [canvas, toolbar]) await page.locator('[title="橡皮擦 (0)"]').waitFor()
  for (const list of [capture, draw]) {
    await list.getByRole('button', { name: '选择编辑下移' }).click()
    assert.equal((await ids(list))[1], 'select')
    await list.getByRole('button', { name: '选择编辑上移' }).click()
    assert.equal((await ids(list))[0], 'select')
    await rows(list).last().dragTo(rows(list).first())
  }
  const rotate = order => [order.at(-1), ...order.slice(0, -1)]
  assert.deepEqual(await ids(capture), rotate(CAPTURE_ORDER))
  assert.deepEqual(await ids(draw), rotate(ANNOTATION_ORDER))
  await shot.locator('[title="激光笔 (1)"]').waitFor()
  for (const page of [canvas, toolbar]) await page.locator('[title="橡皮擦 (1)"]').waitFor()
  console.log('Both lists support buttons, drag, badges and live cross-window sorting')
  await verifyKeys(shot, rotate(CAPTURE_ORDER))
  await verifyKeys(canvas, rotate(ANNOTATION_ORDER))
  await shot.locator('[title="截图历史"]').click()
  await shot.keyboard.press('1')
  await shot.locator('[title="马赛克 (0)"][aria-pressed="true"]').waitFor()
  await shot.keyboard.press('Escape')
  // Preview completes after just three timer ticks. Pause as soon as controls mount.
  await shot.evaluate(() => {
    const observer = new MutationObserver(() => {
      const pause = document.querySelector('[title="暂停自动滚动"]')
      if (pause) {
        observer.disconnect()
        pause.click()
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
  })
  await shot.locator('[title="滚动长截屏"]').click()
  await shot.locator('[title="继续自动滚动"]').waitFor()
  assert.equal(await ignored(), true)
  await shot.keyboard.press('Escape')
  await shot.locator('[title="马赛克 (0)"][aria-pressed="true"]').waitFor()
  console.log('No selection and scroll capture ignore number keys')
  await canvas.locator('.mode-toggle').click()
  await canvas.locator('.is-passthrough').first().waitFor()
  await canvas.keyboard.press('1')
  await canvas.locator('[title="文字 (0)"][aria-pressed="true"]').waitFor()
  console.log('1–9/0, modifier, typing, history and passthrough checks passed')
  await settings.reload()
  await general.click()
  await rows(draw).first().waitFor()
  assert.deepEqual(await ids(capture), rotate(CAPTURE_ORDER))
  assert.deepEqual(await ids(draw), rotate(ANNOTATION_ORDER))
  await capture.getByText('恢复默认').click()
  await shot.locator('[title="高斯模糊 (0)"]').waitFor()
  assert.deepEqual(await ids(capture), CAPTURE_ORDER)
  assert.deepEqual(await ids(draw), rotate(ANNOTATION_ORDER))
  await draw.getByText('恢复默认').click()
  for (const page of [canvas, toolbar]) await page.locator('[title="橡皮擦 (0)"]').waitFor()
  assert.deepEqual(await ids(draw), ANNOTATION_ORDER)
  assert.deepEqual(errors, [])
  console.log('Persistence and independent resets passed')
} finally {
  await browser.close()
  await server.close()
}
