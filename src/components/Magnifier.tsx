import { forwardRef, useImperativeHandle, useRef } from 'react'

export interface LoupeSample {
  patch: ImageData
  hex: string
  label: string
  x: number
  y: number
}

export interface MagnifierHandle {
  show(sample: LoupeSample, clientX: number, clientY: number): void
  hide(): void
}

const CELLS = 11
const CELL = 14

export const Magnifier = forwardRef<MagnifierHandle>(function Magnifier(_, ref) {
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const labelRef = useRef<HTMLDivElement>(null)

  useImperativeHandle(ref, () => ({
    show(sample, clientX, clientY) {
      const root = rootRef.current
      const canvas = canvasRef.current
      const label = labelRef.current
      if (!root || !canvas || !label) return
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.imageSmoothingEnabled = false
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      const half = (CELLS - 1) >> 1
      for (let row = 0; row < CELLS; row += 1) {
        for (let column = 0; column < CELLS; column += 1) {
          const index = (row * CELLS + column) * 4
          const r = sample.patch.data[index] ?? 0
          const g = sample.patch.data[index + 1] ?? 0
          const b = sample.patch.data[index + 2] ?? 0
          const a = sample.patch.data[index + 3] ?? 0
          ctx.fillStyle = a === 0 ? '#111111' : `rgb(${r} ${g} ${b})`
          ctx.fillRect(column * CELL, row * CELL, CELL, CELL)
        }
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.85)'
      ctx.lineWidth = 1
      ctx.strokeRect(half * CELL + 0.5, half * CELL + 0.5, CELL - 1, CELL - 1)
      label.textContent = `${sample.x}, ${sample.y}  ${sample.hex}  ${sample.label}`
      const width = 168
      const height = 196
      let left = clientX + 18
      let top = clientY + 18
      if (left + width > window.innerWidth - 8) left = clientX - width - 18
      if (top + height > window.innerHeight - 8) top = clientY - height - 18
      root.style.left = `${Math.max(8, left)}px`
      root.style.top = `${Math.max(8, top)}px`
      root.hidden = false
    },
    hide() {
      if (rootRef.current) rootRef.current.hidden = true
    },
  }))

  return (
    <div className="loupe glass" ref={rootRef} hidden>
      <canvas ref={canvasRef} width={CELLS * CELL} height={CELLS * CELL} />
      <div className="loupe-label" ref={labelRef} />
    </div>
  )
})
