type Pending = { port: MessagePort; size: number; name: string; ready: () => void }
const pending = new Map<string, Pending>()
export const savePath = '/_torrent_save/'

export function acceptSave(event: ExtendableMessageEvent) {
  if (event.data?.type !== 'save-torrent' || !event.source || !event.ports[0]) return
  const { id, name, size } = event.data
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || pending.has(id) ||
      typeof name !== 'string' || !Number.isSafeInteger(size) || size <= 0) return
  const port = event.ports[0]
  event.waitUntil(new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      pending.delete(id)
      port.close()
      resolve()
    }, 20000)
    pending.set(id, { port, name, size, ready: () => { clearTimeout(timer); resolve() } })
    port.postMessage('ready')
  }))
}

export function saveResponse(path: string) {
  const id = path.slice(savePath.length)
  const entry = pending.get(id)
  if (!entry) return new Response(null, { status: 410 })
  pending.delete(id)
  entry.ready()
  const { port, size, name } = entry
  let written = 0
  let stop: (() => void) | undefined
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      return new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          port.postMessage('cancel')
          port.close()
          controller.error(new Error('Download timed out.'))
          resolve()
        }, 120000)
        stop = () => { clearTimeout(timer); resolve() }
        port.onmessage = ({ data }) => {
          if (data === 'end' && written === size) {
            controller.close()
            port.close()
          } else if (data instanceof Uint8Array && data.length && written + data.length <= size) {
            controller.enqueue(data)
            written += data.length
          } else {
            controller.error(new Error('Incomplete or cancelled download.'))
            port.close()
          }
          stop?.()
        }
        port.postMessage('read')
      })
    },
    cancel() {
      stop?.()
      port.postMessage('cancel')
      port.close()
    },
  })
  return new Response(body, { headers: {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(size),
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/'/g, '%27'),
    'X-Content-Type-Options': 'nosniff',
  } })
}
