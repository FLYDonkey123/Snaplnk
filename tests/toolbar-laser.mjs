import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const server = await createServer({ server: { host: '127.0.0.1', port: 0, watch: null, hmr: false } })
await server.listen()
const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 2 })
  page.setDefaultTimeout(30000)
  page.on('pageerror', err => console.error(err))
  await page.goto(server.resolvedUrls.local[0] + '#capture')
  page.setDefaultTimeout(10000)
  await page.waitForSelector('.capture-hint')
  await page.evaluate(async () => (await import('/src/engine/engineSelfCheck.ts')).runEngineSelfCheck())
  console.log('Engine self-check passed')
  const shortcut = () => page.evaluate(() => !document.activeElement.dispatchEvent(
    new KeyboardEvent('keydown', { key: 't', ctrlKey: true, bubbles: true, cancelable: true })))
  assert.equal(await shortcut(), false)
  await page.mouse.move(80, 90)
  await page.mouse.down()
  await page.mouse.move(550, 360, { steps: 5 })
  await page.mouse.up()
  const check = async vertical => {
    await page.waitForSelector('.float-bar.split.' + (vertical ? 'vertical' : 'horizontal'))
    const result = await page.evaluate(vertical => {
      const bar = document.querySelector('.float-bar')
      const groups = [...bar.querySelectorAll('.toolbar-group')].map(el => el.getBoundingClientRect())
      const hidden = [...bar.querySelectorAll('button,input')].filter(el => {
        const r = el.getBoundingClientRect()
        return !r.width || !r.height || r.top < 0 || r.left < 0 || r.right > innerWidth || r.bottom > innerHeight ||
          !el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      }).map(el => el.outerHTML.slice(0, 90))
      return { split: vertical ? groups[1].left >= groups[0].right : groups[1].top >= groups[0].bottom, hidden }
    }, vertical)
    assert.deepEqual(result, { split: true, hidden: [] })
    console.log(page.url(), vertical ? 'two columns' : 'two rows', result)
  }
  await check(false)
  const pin = page.locator('[title="贴图置顶 (Ctrl+T)"]')
  assert.equal(await pin.innerText(), '贴图')
  await page.click('.orient-btn')
  await check(true)
  await page.click('[title="截图历史"]')
  await check(true)
  await page.keyboard.press('Escape')
  await page.evaluate(() => document.body.appendChild(document.createElement('textarea')).focus())
  assert.equal(await shortcut(), false)
  await page.evaluate(() => document.activeElement.remove())
  assert.equal(await shortcut(), true)
  await page.getByText(/已缓存贴图/).waitFor()
  await page.goto(server.resolvedUrls.local[0] + '#annotation-toolbar')
  await check(false)
  await page.click('.orient-btn')
  await check(true)
  await page.goto(server.resolvedUrls.local[0] + '#annotation')
  await page.click('[aria-label="激光笔"]')
  const cursor = () => page.locator('.vector-canvas').evaluate(el => getComputedStyle(el).cursor)
  await page.waitForFunction(() => document.querySelector('.vector-canvas').style.cursor.includes('blob:'))
  const red = await cursor()
  assert.match(red, /16 16/)
  await page.click('[aria-label="颜色 #0078d4"]')
  await page.waitForFunction(old => {
    const value = document.querySelector('.vector-canvas').style.cursor
    return value.includes('blob:') && value !== old
  }, red)
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  assert.equal(await cursor(), 'default')
  await page.evaluate(() => {
    document.querySelector('[aria-label="颜色 #107c10"]').click()
    document.querySelector('.width-btn').click()
  })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await cursor(), 'default')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.waitForFunction(() => document.querySelector('.vector-canvas').style.cursor.includes('blob:'))
  assert.match(await cursor(), /16 16/)
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  assert.equal(await cursor(), 'default')
  await page.mouse.move(200, 260)
  await page.waitForFunction(() => document.querySelector('.vector-canvas').style.cursor.includes('blob:'))
  console.log('Blur survives color/width updates; focus and pointer re-entry restore cursor')
  await page.mouse.down()
  await page.mouse.move(410, 320, { steps: 8 })
  await page.mouse.up()
  const ink = () => page.evaluate(() => {
    const c = document.querySelector('.vector-canvas')
    return c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some(v => v > 0)
  })
  await page.evaluate(() => new Promise(requestAnimationFrame))
  assert.equal(await ink(), true)
  await page.waitForTimeout(1750)
  assert.equal(await ink(), false)
  await page.click('[aria-label="切换为穿透模式"]')
  assert.doesNotMatch(await cursor(), /blob:/)
  const fade = await page.evaluate(async () => {
    const { LaserTrailManager } = await import('/src/engine/annotationEngine.ts')
    const { drawLaserTrails } = await import('/src/engine/paint.ts')
    const trail = new LaserTrailManager(1500)
    const id = trail.startStroke({ x: 20, y: 30 }, '#e81123', 6, 0)
    const c = new OffscreenCanvas(360, 60).getContext('2d')
    let next = 50
    return [0, 500, 1000, 1400, 1499, 1500, 1501, 1600, 2000].map(now => {
      for (; next <= now; next += 50) trail.appendPoint(id, { x: 20 + next / 10, y: 30 }, next)
      trail.prune(now)
      c.clearRect(0, 0, 360, 60)
      drawLaserTrails(c, trail.getStrokes(), now)
      const alpha = x => c.getImageData(x, 30, 1, 1).data[3]
      return { now, tail: alpha(20), tip: alpha(20 + (next - 50) / 10) }
    })
  })
  console.log(fade)
  assert.ok(fade.every((p, i) => p.tip > 210 && (!i || p.tail <= fade[i - 1].tail + 1)))
  assert.ok(fade[0].tail > 245 && fade[1].tail < 210 && fade[2].tail < 100)
  assert.ok(fade[4].tail <= 3 && Math.abs(fade[4].tail - fade[5].tail) <= 1 && fade.at(-1).tail === 0)
  const loop = await page.evaluate(async () => {
    const { drawLaserTrails } = await import('/src/engine/paint.ts')
    const c = new OffscreenCanvas(260, 150).getContext('2d')
    const points = [
      { x: 20, y: 20, time: 0 }, { x: 220, y: 20, time: 400 },
      { x: 220, y: 120, time: 800 }, { x: 20, y: 120, time: 1200 },
    ]
    drawLaserTrails(c, [{ points, color: '#e81123', width: 6 }], 1200)
    return [20, 120].map(y => c.getImageData(20, y, 1, 1).data[3])
  })
  console.log('Turnback endpoint alphas', loop)
  assert.ok(loop[0] < 40 && loop[1] > 240)
  const pixels = await page.evaluate(async () => {
    const { drawLaserTrails } = await import('/src/engine/paint.ts')
    return ['white', 'black', 'transparent'].map(bg => {
      const c = new OffscreenCanvas(240, 60).getContext('2d')
      c.fillStyle = bg
      c.fillRect(0, 0, 240, 60)
      const points = Array.from({ length: 21 }, (_, i) => ({ x: 20 + i * 10, y: 30, time: i }))
      drawLaserTrails(c, [{ points, color: '#e81123', width: 6 }], 20)
      const data = c.getImageData(20, 30, 201, 1).data
      const channels = [0,1,2,3].map(k => data.filter((_, i) => i % 4 === k))
      return { bg, red: Math.min(...channels[0]), green: Math.max(...channels[1]), alpha: Math.min(...channels[3]),
        variation: Math.max(...channels.map(v => Math.max(...v) - Math.min(...v))) }
    })
  })
  console.log(pixels)
  for (const p of pixels) assert.ok(p.red > 220 && p.green < 30 && p.alpha > 245 && p.variation < 5)
} finally {
  await browser.close()
  await server.close()
}
