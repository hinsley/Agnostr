import { mediaChunkSize, mediaPath } from './mediaRange.ts'
import type { CloudEntry, PersonalVault } from './cloudVault.ts'

export function streamCloudMedia(vault: PersonalVault, file: CloudEntry, mime: string, signal: AbortSignal) {
  const path = mediaPath + crypto.randomUUID()
  const read = vault.chunkReader(file)
  let last: { index: number; data: Promise<Uint8Array> } | undefined
  const handle = async (event: MessageEvent) => {
    const port = event.ports[0]
    if (!port || event.data?.path !== path || event.source !== navigator.serviceWorker.controller) return
    const { start, end } = event.data
    try {
      if (start === undefined) {
        port.postMessage({ size: file.size, mime })
        return
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > file.size || start >= end) throw new Error()
      const index = Math.floor(start / mediaChunkSize)
      if (last?.index !== index) last = { index, data: read(index, signal) }
      const chunk = await last.data
      signal.throwIfAborted()
      const slice = chunk.slice(start % mediaChunkSize, end - index * mediaChunkSize)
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
