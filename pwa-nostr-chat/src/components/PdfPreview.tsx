import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Minus, Plus } from 'lucide-react'
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist'
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

GlobalWorkerOptions.workerSrc = worker

export default function PdfPreview({ blob }: { blob: Blob }) {
  const [doc, setDoc] = useState<PDFDocumentProxy>()
  const [error, setError] = useState(false)
  const [page, setPage] = useState(1)
  const [scale, setScale] = useState(1)
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    let live = true
    let task: ReturnType<typeof getDocument> | undefined
    void blob.arrayBuffer().then(async data => {
      if (!live) return
      task = getDocument({ data, useWasm: false, useWorkerFetch: false, maxImageSize: 24_000_000 })
      const pdf = await task.promise
      if (live) setDoc(pdf)
    }).catch(() => { if (live) setError(true) })
    return () => { live = false; void task?.destroy() }
  }, [blob])

  useEffect(() => {
    const canvas = ref.current
    if (!canvas || !doc) return
    let live = true
    let render: RenderTask | undefined
    void doc.getPage(page).then(async pdfPage => {
      if (!live) return
      const unit = pdfPage.getViewport({ scale: 1 })
      const viewport = pdfPage.getViewport({ scale: Math.min(2400 * scale / unit.width, 3600 / unit.height, 3200 / unit.width) })
      canvas.width = viewport.width
      canvas.height = viewport.height
      render = pdfPage.render({ canvas, viewport })
      await render.promise
      pdfPage.cleanup()
    }).catch(() => { if (live) setError(true) })
    return () => { live = false; render?.cancel() }
  }, [doc, page, scale])
  if (error) return <p role="alert">Cannot render this PDF. Save it to open in a PDF reader.</p>
  if (!doc) return <p role="status">Opening PDF…</p>
  return <div className="ac-pdf">
    <div className="ac-pdf-controls">
      <button aria-label="Previous PDF page" disabled={page <= 1} onClick={() => setPage(page - 1)}><ArrowLeft size={16} /></button>
      <span>{page} / {doc.numPages}</span>
      <button aria-label="Next PDF page" disabled={page >= doc.numPages} onClick={() => setPage(page + 1)}><ArrowRight size={16} /></button>
      <button aria-label="Zoom out" disabled={scale === 1} onClick={() => setScale(scale - .5)}><Minus size={16} /></button>
      <button aria-label="Zoom in" disabled={scale === 3} onClick={() => setScale(scale + .5)}><Plus size={16} /></button>
    </div>
    <div key={page} className="ac-pdf-paper"><canvas aria-label={'PDF page ' + page} ref={ref} style={{ width: scale * 100 + '%' }} /></div>
  </div>
}
