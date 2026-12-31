import type { Rect } from '../types/ipc'

export interface PinRecord {
  pinId: string
  png: Uint8Array
  frameId: string | null
  region: Rect | null
  width: number
  height: number
}

const DB_NAME = 'snapink'
const STORE = 'pins'
export const PIN_CHANNEL = 'snapink-pins'
export const PIN_LAST_KEY = 'snapink.pin.last'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('无法打开贴图缓存'))
  })
}

export async function savePinImage(record: PinRecord): Promise<void> {
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(record, record.pinId)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('贴图写入失败'))
  })
  db.close()
  localStorage.setItem(PIN_LAST_KEY, record.pinId)
  const channel = new BroadcastChannel(PIN_CHANNEL)
  channel.postMessage({ pinId: record.pinId })
  channel.close()
}

export function pngBlob(bytes: Uint8Array): Blob {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return new Blob([buffer], { type: 'image/png' })
}

export async function loadPinImage(pinId: string): Promise<PinRecord | null> {
  const db = await openDb()
  const record = await new Promise<PinRecord | null>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly')
    const request = tx.objectStore(STORE).get(pinId)
    request.onsuccess = () => resolve((request.result as PinRecord | undefined) ?? null)
    request.onerror = () => reject(request.error ?? new Error('贴图读取失败'))
  })
  db.close()
  return record
}
