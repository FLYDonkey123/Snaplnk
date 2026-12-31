import { useLayoutEffect, useSyncExternalStore } from 'react'
import { AnnotationToolbarView } from './views/AnnotationToolbarView'
import { AnnotationView } from './views/AnnotationView'
import { CaptureView } from './views/CaptureView'
import { PinView } from './views/PinView'

export type AppRoute =
  | 'capture'
  | 'pin'
  | 'annotation'
  | 'annotation-toolbar'
  | 'translate'
  | 'ocr'
  | 'settings'

const PLACEHOLDERS: Record<
  Exclude<AppRoute, 'capture' | 'pin' | 'annotation' | 'annotation-toolbar'>,
  { title: string; subtitle: string }
> = {
  translate: { title: '翻译', subtitle: 'Phase 3 · 文本与划词流式翻译开发中' },
  ocr: { title: '截屏识字', subtitle: 'Phase 4 · 本地 OCR 识别视图开发中' },
  settings: { title: '设置', subtitle: '瞬墨 · SnapInk — 快捷键、模型与偏好设置开发中' },
}

const VALID_ROUTES = new Set<AppRoute>([
  'capture',
  'pin',
  'annotation',
  'annotation-toolbar',
  'translate',
  'ocr',
  'settings',
])

function subscribeHash(refresh: () => void) {
  window.addEventListener('hashchange', refresh)
  return () => window.removeEventListener('hashchange', refresh)
}

function getRoute(): AppRoute {
  const raw = location.hash.replace(/^#/, '').split('?')[0] ?? ''
  return VALID_ROUTES.has(raw as AppRoute) ? (raw as AppRoute) : 'settings'
}

function PlaceholderView({
  route,
}: {
  route: Exclude<AppRoute, 'capture' | 'pin' | 'annotation' | 'annotation-toolbar'>
}) {
  const meta = PLACEHOLDERS[route]
  return (
    <main className="placeholder">
      <section className="placeholder-card glass">
        <small>瞬墨 · SnapInk</small>
        <h1>{meta.title}</h1>
        <p>{meta.subtitle}</p>
      </section>
    </main>
  )
}

export function App() {
  const route = useSyncExternalStore(subscribeHash, getRoute, getRoute)

  useLayoutEffect(() => {
    document.documentElement.dataset.route = route
  }, [route])

  if (route === 'capture') return <CaptureView />
  if (route === 'pin') return <PinView />
  if (route === 'annotation') return <AnnotationView />
  if (route === 'annotation-toolbar') return <AnnotationToolbarView />
  return <PlaceholderView route={route} />
}
