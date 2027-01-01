import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type {
  CaptureMode,
  Commands,
  Events,
  Frame,
  Monitor,
  Rect,
  SaveFile,
  Selection,
} from '../types/ipc'

export interface DisplayMonitor extends Monitor {
  workArea: Rect
}

export interface CaptureReadyPayload extends Frame {
  requestId?: string
  sequence?: number
  monitors?: DisplayMonitor[]
  mode?: CaptureMode
}

export interface SelectedInput extends Selection {
  pngBytes?: number[]
  x?: number
  y?: number
}

export interface SaveFileInput extends SaveFile {
  pngBytes?: number[]
  path?: string | null
}

export type ClientCommands = Omit<
  Commands,
  'capture_save_clipboard' | 'capture_save_file' | 'pin_create'
> & {
  capture_save_clipboard: { input: SelectedInput; result: void }
  capture_save_file: { input: SaveFileInput; result: string }
  pin_create: { input: SelectedInput; result: Commands['pin_create']['result'] }
}

export type ClientEvents = Omit<Events, 'capture:ready'> & {
  'capture:ready': CaptureReadyPayload
}

export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export async function call<K extends keyof ClientCommands>(
  command: K,
  ...args: ClientCommands[K]['input'] extends void ? [] : [input: ClientCommands[K]['input']]
): Promise<ClientCommands[K]['result']> {
  if (!isTauri()) throw new Error('当前环境没有桌面接口')
  const input = args[0]
  if (input === undefined) return await invoke<ClientCommands[K]['result']>(command)
  return await invoke<ClientCommands[K]['result']>(command, { input })
}

export function onEvent<K extends keyof ClientEvents>(
  name: K,
  handler: (payload: ClientEvents[K]) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) return Promise.resolve(() => {})
  return listen<ClientEvents[K]>(name, (event) => handler(event.payload))
}

export function errorText(error: unknown): string {
  if (typeof error === 'string' && error.trim()) return error
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message: unknown }).message
    if (typeof message === 'string' && message.trim()) return message
  }
  return '操作未完成'
}
