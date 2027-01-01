import type { CaptureSource, Rect } from '../types/ipc'
import type { Point, ResizeHandle } from './annotationEngine'

interface DragStart {
  mode: 'create' | 'move' | 'resize'
  handle: ResizeHandle | null
  start: Point
  origin: Rect | null
  hover: Rect | null
}

export interface SelectionDrag extends DragStart {
  readonly pointerId: number
  moved: boolean
  rubber: Rect | null
}

export type CaptureTicket = Readonly<CaptureSource>

// Every operation retains its original ticket across awaits. Identity, not
// whichever ref happens to be current on completion, authorizes mutations.
export class CaptureSession {
  private highWater = 0
  private input = 0
  private activeDrag: SelectionDrag | null = null
  current: CaptureTicket | null = null
  private closing: CaptureTicket | null = null
  private swapping: { owner: CaptureTicket; close: boolean; candidate: string } | null = null

  get committing() { return this.swapping !== null }

  begin(ticket: CaptureTicket): boolean {
    if (!ticket.requestId || !ticket.frameId || ticket.sequence <= this.highWater) return false
    this.activeDrag = null
    this.highWater = ticket.sequence
    this.current = ticket
    this.closing = null
    this.swapping = null
    return true
  }

  closed(event: CaptureTicket): boolean {
    if (event.sequence < this.highWater) return false
    if (event.sequence === this.highWater && (event.requestId !== this.current?.requestId ||
        (event.frameId !== this.current?.frameId && event.frameId !== this.swapping?.candidate))) return false
    // A terminal event can precede its ready event or an in-flight commit reply.
    this.activeDrag = null
    this.highWater = event.sequence
    this.current = null
    this.closing = null
    this.swapping = null
    return true
  }

  owns(ticket: CaptureTicket | null): ticket is CaptureTicket {
    return ticket !== null && this.current === ticket && this.closing === null
  }

  get drag() { return this.activeDrag }

  beginDrag(event: Pick<PointerEvent, 'button' | 'pointerId'>, start: DragStart) {
    if (event.button !== 0 || !Number.isInteger(event.pointerId) || this.activeDrag ||
        this.committing || !this.owns(this.current)) return false
    this.input += 1
    this.activeDrag = { ...start, pointerId: event.pointerId, moved: false, rubber: null }
    return true
  }

  cancelDrag() {
    // Blur/cancellation may also precede a native handoff result with no DOM drag.
    this.input += 1
    const drag = this.activeDrag
    this.activeDrag = null
    return drag
  }

  watchDragEnd(
    target: Window,
    clear: (drag: SelectionDrag | null, cancelled: boolean) => void,
    commit: (rect: Rect) => void,
  ) {
    const cancel = () => clear(this.cancelDrag(), true)
    const up = (event: PointerEvent) => {
      const drag = this.activeDrag
      if (!drag || event.pointerId !== drag.pointerId) return
      if (event.button !== 0 || !this.owns(this.current) || this.committing) {
        cancel()
        return
      }
      this.activeDrag = null
      clear(drag, false)
      if (drag.mode !== 'create') return
      const rect = drag.moved ? drag.rubber : drag.hover
      if (rect && rect.width >= 2 && rect.height >= 2) commit(rect)
    }
    target.addEventListener('pointerup', up, true)
    target.addEventListener('pointercancel', cancel, true)
    target.addEventListener('blur', cancel)
    return () => {
      target.removeEventListener('pointerup', up, true)
      target.removeEventListener('pointercancel', cancel, true)
      target.removeEventListener('blur', cancel)
      this.cancelDrag()
    }
  }

  // A native result can arrive after a newer pointerdown on the revealed editor.
  nativeHandoff(ticket: CaptureTicket) {
    const before = this.input
    return () => this.owns(ticket) && this.input === before
  }

  takeClose(ticket: CaptureTicket | null): CaptureTicket | null {
    if (!this.owns(ticket)) return null
    if (this.swapping?.owner === ticket) {
      this.swapping.close = true
      return null
    }
    this.closing = ticket
    return ticket
  }

  closeFailed(ticket: CaptureTicket): boolean {
    // A rejected hide must not resurrect a superseded or already retired frame.
    if (this.current !== ticket || this.closing !== ticket) return false
    this.closing = null
    return true
  }

  async replace(owner: CaptureTicket, frameId: string, commit: () => Promise<void>, close: (target: CaptureTicket) => void) {
    if (!this.owns(owner) || this.swapping || !frameId) return null
    const pending = { owner, close: false, candidate: frameId }
    this.swapping = pending
    try {
      await commit()
      if (!this.owns(owner)) return null
      this.cancelDrag()
      this.current = { ...owner, frameId }
      return pending.close ? null : this.current
    } finally {
      if (this.swapping === pending) {
        this.swapping = null
        if (pending.close && this.current) close(this.current)
      }
    }
  }
}

export function requireCanvas(canvas: HTMLCanvasElement | null, width: number, height: number) {
  if (!canvas || width <= 0 || height <= 0 || !Number.isInteger(width) || !Number.isInteger(height)) {
    throw new Error('无效的截屏画布')
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx || ctx.isContextLost?.()) throw new Error('截屏画布不可用')
  return ctx
}
