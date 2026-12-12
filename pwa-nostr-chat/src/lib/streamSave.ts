type SavePicker = (options: { suggestedName: string }) => Promise<{
  createWritable(): Promise<WritableStream<Uint8Array>>
}>

export async function saveStream(name: string, size: number, chunks: AsyncIterable<Uint8Array>, signal?: AbortSignal,
  progress?: (bytes: number) => void) {
  signal?.throwIfAborted()
  const picker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker
  if (!picker) {
    await downloadStream(name, size, chunks, signal, progress)
    return
  }
  const handle = await picker.call(window, { suggestedName: name })
  signal?.throwIfAborted()
  const writer = (await handle.createWritable()).getWriter()
  let written = 0
  try {
    for await (const chunk of chunks) {
      signal?.throwIfAborted()
      await writer.write(chunk)
      written += chunk.length
      progress?.(written)
    }
    signal?.throwIfAborted()
    if (written !== size) throw new Error('Incomplete download.')
    await writer.close()
  } catch (error) {
    await writer.abort().catch(() => {})
    throw error
  }
}

// The worker requests one chunk at a time. Neither the file key nor the name goes in the URL.
async function downloadStream(name: string, size: number, chunks: AsyncIterable<Uint8Array>, signal?: AbortSignal,
  progress?: (bytes: number) => void) {
  const worker = await downloadWorker()
  signal?.throwIfAborted()
  const id = crypto.randomUUID()
  const { port1, port2 } = new MessageChannel()
  const iterator = chunks[Symbol.asyncIterator]()
  let written = 0
  let timeout: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(new Error('Streaming download unavailable. Reload the app and try again.'))
      timeout = setTimeout(fail, 15000)
      cancel = () => reject(new DOMException('Download cancelled.', 'AbortError'))
      signal?.addEventListener('abort', cancel, { once: true })
      port1.onmessage = async ({ data }) => {
        try {
          if (data === 'ready') {
            // A download attribute can bypass the worker. The response sets the filename instead.
            const a = document.createElement('a')
            a.href = '/_torrent_save/' + id
            a.rel = 'noopener noreferrer'
            a.click()
          } else if (data === 'read') {
            clearTimeout(timeout)
            timeout = setTimeout(fail, 180000)
            const result = await iterator.next()
            signal?.throwIfAborted()
            if (result.done) {
              if (written !== size) throw new Error('Incomplete download.')
              port1.postMessage('end')
              resolve()
              return
            }
            const bytes = result.value.slice()
            written += bytes.byteLength
            // A browser may finish at Content-Length before the next pull runs the source's checksum.
            if (written > size || (written === size && !(await iterator.next()).done)) {
              throw new Error('Unexpected download length.')
            }
            signal?.throwIfAborted()
            progress?.(written)
            port1.postMessage(bytes, [bytes.buffer])
          } else if (data === 'cancel') {
            cancel?.()
          }
        } catch (err) {
          reject(err)
        }
      }
      worker.postMessage({ type: 'save-torrent', id, size, name }, [port2])
    })
  } catch (error) {
    port1.postMessage('abort')
    throw error
  } finally {
    clearTimeout(timeout)
    if (cancel) signal?.removeEventListener('abort', cancel)
    port1.close()
    await iterator.return?.()
  }
}

export async function downloadWorker() {
  const workers = navigator.serviceWorker
  if (!workers) throw new Error('Streaming downloads require a file picker or service worker in this browser.')
  if (workers.controller) return workers.controller
  await workers.register('/sw.js')
  if (workers.controller) return workers.controller
  return new Promise<ServiceWorker>((resolve, reject) => {
    const ready = () => {
      if (!workers.controller) return
      clearTimeout(timer)
      workers.removeEventListener('controllerchange', ready)
      resolve(workers.controller)
    }
    const timer = setTimeout(() => {
      workers.removeEventListener('controllerchange', ready)
      reject(new Error('Unable to start the download. Reopen this page and try again.'))
    }, 30000)
    workers.addEventListener('controllerchange', ready)
  })
}
