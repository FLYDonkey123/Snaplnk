import { useEffect, useLayoutEffect, useSyncExternalStore } from 'react'
import { applyThemeMode, initThemeSync } from './engine/configModel'
import { getSettings, subscribeSettingsEvents } from './ipc/config'
import { isTauri } from './ipc/client'
import { AnnotationToolbarView } from './views/AnnotationToolbarView'
import { AnnotationView } from './views/AnnotationView'
import { CaptureView } from './views/CaptureView'
import { PinView } from './views/PinView'
import { SettingsView } from './views/SettingsView'
import { TranslateView } from './views/TranslateView'

export type AppRoute =
  | 'capture'
  | 'pin'
  | 'annotation'
  | 'annotation-toolbar'
  | 'translate'
  | 'ocr'
  | 'settings'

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

function OcrPlaceholderView() {
  return (
    <main className="placeholder">
      <section className="placeholder-card glass">
        <small>瞬墨 · SnapInk</small>
        <h1>截屏识字</h1>
        <p>Phase 4 · 本地离线 OCR 识别与视觉翻译视图开发中</p>
      </section>
    </main>
  )
}

export function App() {
  const route = useSyncExternalStore(subscribeHash, getRoute, getRoute)

  useLayoutEffect(() => {
    document.documentElement.dataset.route = route
  }, [route])

  useEffect(() => {
    const stopLocal = initThemeSync()
    if (!isTauri()) return stopLocal
    let alive = true
    void getSettings()
      .then((loaded) => {
        if (alive && loaded.theme) applyThemeMode(loaded.theme)
      })
      .catch(() => {})
    const stopEvents = subscribeSettingsEvents({
      onSettingsChanged: (next) => {
        if (alive && next.theme) applyThemeMode(next.theme)
      },
    })
    return () => {
      alive = false
      stopLocal()
      stopEvents()
    }
  }, [])

  if (route === 'capture') return <CaptureView />
  if (route === 'pin') return <PinView />
  if (route === 'annotation') return <AnnotationView />
  if (route === 'annotation-toolbar') return <AnnotationToolbarView />
  if (route === 'translate') return <TranslateView />
  if (route === 'settings') return <SettingsView />
  return <OcrPlaceholderView />
}
