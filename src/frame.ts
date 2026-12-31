import type { Frame } from './types/ipc'

/** Wry maps the scheme to an HTTP virtual host on WebView2. */
export function frameUrl({ frameId }: Frame): string {
  const base = navigator.userAgent.includes('Windows') ? 'http://snapink.frame' : 'snapink://frame'
  return base + '/' + encodeURIComponent(frameId)
}

export async function readRgba(frame: Frame): Promise<ImageData> {
  if (frame.format !== 'rgba') throw new TypeError('Expected RGBA')
  const response = await fetch(frameUrl(frame))
  if (!response.ok) throw new Error('Frame unavailable')
  const bytes = new Uint8ClampedArray(await response.arrayBuffer())
  return new ImageData(bytes, frame.bounds.width, frame.bounds.height)
}
