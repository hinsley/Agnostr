import { mediaChunkSize, mediaPath } from './mediaRange.ts'
import type { CloudEntry, PersonalVault } from './cloudVault.ts'

export function streamCloudMedia(vault: PersonalVault, file: CloudEntry, mime: string, signal: AbortSignal) {
  return streamMedia(file.size, mime, signal, mediaChunkSize, vault.chunkReader(file))
}

export function streamMedia(size: number, mime: string, signal: AbortSignal, length: number,
  read: (index: number, signal: AbortSignal) => Promise<Uint8Array>) {
  const path = mediaPath + crypto.randomUUID()
  let last: { index: number; data: Promise<Uint8Array> } | undefined
  const handle = async (event: MessageEvent) => {
    const port = event.ports[0]
    if (!port || event.data?.path !== path || event.source !== navigator.serviceWorker.controller) return
    const { start, end } = event.data
    try {
      if (start === undefined) {
        port.postMessage({ size, mime })
        return
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > size || start >= end) throw new Error()
      const index = Math.floor(start / length)
      if (last?.index !== index) last = { index, data: read(index, signal) }
      const chunk = await last.data
      signal.throwIfAborted()
      const slice = chunk.slice(start % length, end - index * length)
      port.postMessage(slice, [slice.buffer])
    } catch {
      port.postMessage(null)
    } finally {
      port.close()
    }
  }
  navigator.serviceWorker.addEventListener('message', handle)
  signal.addEventListener('abort', () => {
    last = undefined
    navigator.serviceWorker.removeEventListener('message', handle)
  }, { once: true })
  return path
}
