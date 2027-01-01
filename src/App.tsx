import { lazy, Suspense, useEffect, useLayoutEffect, useSyncExternalStore } from 'react'
import { applyThemeMode, initThemeSync } from './engine/configModel'
import { isTauri } from './ipc/client'
import { getSettings, subscribeSettingsEvents } from './ipc/config'
import { AnnotationToolbarView } from './views/AnnotationToolbarView'
import { AnnotationView } from './views/AnnotationView'
import { CaptureView } from './views/CaptureView'
import { OcrView } from './views/OcrView'
import { PinView } from './views/PinView'
import { SelectionBubbleView } from './views/SelectionBubbleView'
import { TranslateView } from './views/TranslateView'

// Capture and overlay windows never need the settings editor or updater.
const SettingsView = lazy(() => import('./views/SettingsView').then(({ SettingsView }) => ({ default: SettingsView })))

export type AppRoute =
  | 'capture'
  | 'pin'
  | 'annotation'
  | 'annotation-toolbar'
  | 'translate'
  | 'ocr'
  | 'bubble'
  | 'settings'

const VALID_ROUTES = new Set<AppRoute>([
  'capture',
  'pin',
  'annotation',
  'annotation-toolbar',
  'translate',
  'ocr',
  'bubble',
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
  if (route === 'ocr') return <OcrView />
  if (route === 'bubble') return <SelectionBubbleView />
  return (
    <Suspense fallback={<div className="placeholder" role="status">正在加载设置…</div>}>
      <SettingsView />
    </Suspense>
  )
}
