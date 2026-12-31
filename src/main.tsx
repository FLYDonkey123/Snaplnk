import { createRoot } from 'react-dom/client'
import { useSyncExternalStore } from 'react'
import './style.css'

const views = new Map([
  ['capture', '截屏'], ['pin', '贴图'], ['annotation', '屏幕批注'],
  ['annotation-toolbar', '批注工具栏'], ['translate', '翻译'],
  ['ocr', '截屏识字'], ['settings', '设置'],
])

function subscribe(refresh: () => void) {
  window.addEventListener('hashchange', refresh)
  return () => window.removeEventListener('hashchange', refresh)
}

function App() {
  const route = useSyncExternalStore(subscribe, () => location.hash.slice(1))
  return <main>
    <small>瞬墨 · SnapInk</small>
    <h1>{views.get(route) ?? '设置'}</h1>
    <p>功能开发中</p>
  </main>
}

createRoot(document.getElementById('root')!).render(<App />)
