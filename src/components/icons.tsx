import type { ReactNode } from 'react'

function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  )
}

export function ToolIcon({ name }: { name: string }) {
  if (name === 'info') return <Glyph><circle cx="8" cy="8" r="5.6" /><path d="M8 7.5v3.6M8 5h.01" /></Glyph>
  if (name === 'bug') return <Glyph><rect x="4.5" y="5.5" width="7" height="8" rx="3.5" /><path d="M6 5.5V4.3a2 2 0 0 1 4 0v1.2M2 5l2.5 2M14 5l-2.5 2M2 9h2.5M14 9h-2.5M2 13l2.8-2M14 13l-2.8-2M8 10v3" /></Glyph>
  if (name === 'select') return <Glyph><path d="M4 2.5 12 8.2 8.4 8.8 10.2 13 8.6 13.7 6.8 9.5 4 11.8z" /></Glyph>
  if (name === 'rect') return <Glyph><rect x="2.5" y="3.5" width="11" height="9" rx="1" /></Glyph>
  if (name === 'ellipse') return <Glyph><ellipse cx="8" cy="8" rx="5.5" ry="4" /></Glyph>
  if (name === 'line') return <Glyph><line x1="3" y1="13" x2="13" y2="3" /></Glyph>
  if (name === 'arrow') return <Glyph><line x1="3" y1="13" x2="12" y2="4" /><polyline points="7,4 12,4 12,9" /></Glyph>
  if (name === 'pen') return <Glyph><path d="M3 13c2-1 3-4 4-6s3-3 6-4" /><path d="M3 13c.4.8 1.2 1.2 2 .8" /></Glyph>
  if (name === 'laser') return <Glyph><circle cx="11.2" cy="4.8" r="1.6" fill="currentColor" stroke="none" /><path d="M2.6 13.4 9.5 6.5" /><path d="M11.2 1.8v1.1M14.2 4.8h-1.1M13.3 2.7l-.8.8M13.3 6.9l-.8-.8M9.1 2.7l.8.8" /></Glyph>
  if (name === 'highlighter') return <Glyph><path d="M3 12.5 10 4.5l2 2-7 8z" fill="currentColor" stroke="none" opacity=".35" /><path d="M3 12.5 10 4.5l2 2-7 8z" /></Glyph>
  if (name === 'text') return <Glyph><path d="M4 3.5h8M8 3.5v9" /></Glyph>
  if (name === 'mosaic') return <Glyph><rect x="2.5" y="2.5" width="4.5" height="4.5" fill="currentColor" stroke="none" /><rect x="9" y="2.5" width="4.5" height="4.5" /><rect x="2.5" y="9" width="4.5" height="4.5" /><rect x="9" y="9" width="4.5" height="4.5" fill="currentColor" stroke="none" /></Glyph>
  if (name === 'blur') return <Glyph><path d="M8 2.4C6 5.2 4.2 7.2 4.2 9.4a3.8 3.8 0 0 0 7.6 0c0-2.2-1.8-4.2-3.8-7z" /><circle cx="6.8" cy="10" r="0.8" fill="currentColor" stroke="none" opacity=".6" /><circle cx="9.2" cy="8.8" r="0.6" fill="currentColor" stroke="none" opacity=".45" /></Glyph>
  if (name === 'spotlight') return <Glyph><rect x="2.2" y="3" width="11.6" height="10" rx="1.4" opacity=".45" /><circle cx="8" cy="8" r="2.8" fill="currentColor" fillOpacity=".2" /></Glyph>
  if (name === 'beautify') return <Glyph><rect x="2.2" y="2.6" width="11.6" height="10.8" rx="2.4" /><rect x="4.5" y="4.8" width="7" height="6.4" rx="1.1" fill="currentColor" fillOpacity=".18" /></Glyph>
  if (name === 'scroll') return <Glyph><rect x="3.2" y="2.2" width="9.6" height="11.6" rx="1.2" /><path d="M8 5v6M6.2 9.2 8 11l1.8-1.8" /></Glyph>
  if (name === 'pause') return <Glyph><rect x="4.2" y="3.5" width="2.4" height="9" rx="0.6" fill="currentColor" stroke="none" /><rect x="9.4" y="3.5" width="2.4" height="9" rx="0.6" fill="currentColor" stroke="none" /></Glyph>
  if (name === 'play') return <Glyph><polygon points="5,3.2 13,8 5,12.8" fill="currentColor" stroke="none" /></Glyph>
  if (name === 'step') return <Glyph><circle cx="8" cy="8" r="5.5" /><path d="M8 5.2v3.2l2 1.4" /></Glyph>
  if (name === 'eraser') return <Glyph><path d="M6 13h7" /><path d="m9.2 3.2 3.6 3.6-4.8 4.8H4.6L3 10.2z" /></Glyph>
  if (name === 'undo') return <Glyph><path d="M6 4H3v3" /><path d="M3.5 7A5 5 0 1 1 4 11" /></Glyph>
  if (name === 'redo') return <Glyph><path d="M10 4h3v3" /><path d="M12.5 7A5 5 0 1 0 12 11" /></Glyph>
  if (name === 'ocr') return <Glyph><path d="M3 6V3h3M10 3h3v3M13 10v3h-3M6 13H3v-3" /><path d="M5 8h6" /></Glyph>
  if (name === 'translate') return <Glyph><path d="M3 4h6M6 4c0 3-2 5-4 6" /><path d="M5 7h3" /><path d="M9 13l2-6 2 6M9.6 11.2h2.8" /></Glyph>
  if (name === 'pin') return <Glyph><path d="M8 2.5 10 6l3 .4-2.4 2.1.7 3.2L8 10.2 4.7 11.7l.7-3.2L3 6.4 6 6z" /><path d="M8 10.2V14" /></Glyph>
  if (name === 'save') return <Glyph><path d="M3 2.5h8l2 2V13.5H3z" /><path d="M5 2.5v4h5" /><path d="M5 13.5v-3h6v3" /></Glyph>
  if (name === 'copy') return <Glyph><rect x="5" y="5" width="8" height="8" rx="1" /><path d="M3 11V3.5h7.5" /></Glyph>
  if (name === 'close') return <Glyph><path d="M4 4l8 8M12 4 4 12" /></Glyph>
  if (name === 'through') return <Glyph><path d="M3 8h4" /><path d="M8 5.5 10.5 8 8 10.5" /><path d="M2 2l12 12" /></Glyph>
  if (name === 'clear') return <Glyph><path d="M3.5 5h9" /><path d="M6 5V3.5h4V5" /><path d="M5 5l.6 8h4.8l.6-8" /><path d="M7 7.5v3.5M9 7.5v3.5" /></Glyph>
  if (name === 'eye') return <Glyph><path d="M2 8s2.4-4 6-4 6 4 6 4-2.4 4-6 4-6-4-6-4z" /><circle cx="8" cy="8" r="1.8" /></Glyph>
  if (name === 'eye-off') return <Glyph><path d="M3.2 4.8C2.4 5.8 2 7 2 8s2.4 4 6 4c1.3 0 2.5-.4 3.4-1" /><path d="M6.4 4.2A6.7 6.7 0 0 1 8 4c3.6 0 6 4 6 4a9.2 9.2 0 0 1-1.3 1.7" /><path d="M2.5 2.5l11 11" /></Glyph>
  if (name === 'board') return <Glyph><rect x="2.2" y="3" width="11.6" height="8.2" rx="1" /><path d="M5.5 13.5 8 11.2l2.5 2.3" /></Glyph>
  if (name === 'camera') return <Glyph><path d="M2.5 5.5h2.2l1-1.5h4.6l1 1.5h2.2v7.5h-11z" /><circle cx="8" cy="9.2" r="2.2" /></Glyph>
  if (name === 'cursor') return <Glyph><path d="M4 2.5 12 8.2 8.4 8.8 10.2 13 8.6 13.7 6.8 9.5 4 11.8z" /></Glyph>
  if (name === 'swap') return <Glyph><path d="M3 5.5h10M10.5 3 13 5.5 10.5 8" /><path d="M13 10.5H3M5.5 8 3 10.5 5.5 13" /></Glyph>
  if (name === 'history') return <Glyph><path d="M3.2 8a4.8 4.8 0 1 0 1.4-3.4L3 6.2" /><path d="M3 3.2v3h3" /><path d="M8 5.4V8l2 1.2" /></Glyph>
  if (name === 'plus') return <Glyph><path d="M8 3.2v9.6M3.2 8h9.6" /></Glyph>
  if (name === 'sparkles') return <Glyph><path d="M8 2.2 9.4 6.6 13.8 8 9.4 9.4 8 13.8 6.6 9.4 2.2 8 6.6 6.6z" /></Glyph>
  if (name === 'keyboard') return <Glyph><rect x="2" y="4" width="12" height="8" rx="1.2" /><path d="M4.5 6.8h1M7.5 6.8h1M10.5 6.8h1M5 9.5h6" /></Glyph>
  if (name === 'settings') return <Glyph><circle cx="8" cy="8" r="2.2" /><path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9 11 5M5 11l-1.1 1.1" /></Glyph>
  if (name === 'stop') return <Glyph><rect x="4" y="4" width="8" height="8" rx="1.2" fill="currentColor" stroke="none" /></Glyph>
  if (name === 'check') return <Glyph><path d="M3.2 8.4 6.4 11.6 12.8 4.8" /></Glyph>
  if (name === 'alert') return <Glyph><circle cx="8" cy="8" r="5.6" /><path d="M8 5v3.4M8 10.8h.01" /></Glyph>
  if (name === 'sun') return <Glyph><circle cx="8" cy="8" r="2.6" /><path d="M8 2v1.4M8 12.6V14M2 8h1.4M12.6 8H14M3.8 3.8l1 1M11.2 11.2l1 1M12.2 3.8l-1 1M4.8 11.2l-1 1" /></Glyph>
  if (name === 'moon') return <Glyph><path d="M12.4 9.8A5 5 0 0 1 6.2 3.6a5.4 5.4 0 1 0 6.2 6.2z" /></Glyph>
  if (name === 'monitor') return <Glyph><rect x="2.2" y="3" width="11.6" height="7.8" rx="1" /><path d="M5.5 13h5M8 10.8V13" /></Glyph>
  if (name === 'download') return <Glyph><path d="M8 2.5v7.8M5 7.5 8 10.5l3-3" /><path d="M3 12.8h10" /></Glyph>
  if (name === 'refresh') return <Glyph><path d="M13 8a5 5 0 1 1-1.3-3.4" /><path d="M13 2.8v2.6h-2.6" /></Glyph>
  if (name === 'layers') return <Glyph><polygon points="8,2.5 13.5,5.5 8,8.5 2.5,5.5" /><path d="M2.5 8.5 8 11.5l5.5-3" /><path d="M2.5 11 8 14l5.5-3" /></Glyph>
  if (name === 'columns') return <Glyph><rect x="2.2" y="3" width="11.6" height="10" rx="1" /><path d="M8 3v10" /></Glyph>
  if (name === 'bolt') return <Glyph><path d="M9 2 3.8 9h4.2L7 14l5.2-7H8z" /></Glyph>
  if (name === 'globe') return <Glyph><circle cx="8" cy="8" r="5.6" /><ellipse cx="8" cy="8" rx="2.5" ry="5.6" /><path d="M2.6 8h10.8" /></Glyph>
  if (name === 'shield') return <Glyph><path d="M8 2.2 13 4.2v3.6c0 3-2.1 5-5 6-2.9-1-5-3-5-6V4.2z" /><path d="M5.8 8.2 7.3 9.7 10.4 6.5" /></Glyph>
  if (name === 'chevron-right') return <Glyph><path d="M6 3.5 10.5 8 6 12.5" /></Glyph>
  if (name === 'chevron-left') return <Glyph><path d="M10 3.5 5.5 8 10 12.5" /></Glyph>
  if (name === 'expand') return <Glyph><path d="M9.5 2.5h4v4M13.5 2.5 8.8 7.2M6.5 13.5h-4v-4M2.5 13.5l4.7-4.7" /></Glyph>
  return null
}
