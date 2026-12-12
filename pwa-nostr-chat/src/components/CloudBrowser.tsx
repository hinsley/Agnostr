import { readCloudBlob } from '../lib/cloudBlob.ts'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Copy, Download, Ellipsis, Folder, MoreHorizontal, Share2, X } from 'lucide-react'
import { useBackHandler } from '../hooks/useBackNavigation.ts'
import type { CloudEntry, PersonalVault } from '../lib/cloudVault.ts'
import { fileFormat, formatSize, type FileType } from '../lib/previewFormat.ts'
import { FileGlyph } from './FilePreview.tsx'

export type FileAction = 'preview' | 'more' | 'rename' | 'share' | 'copies' | 'move'
export type Panel = { action: FileAction; entry: CloudEntry } | { action: 'new'; entry?: never }

export function CloudDialog({ title, type, subtitle, wide, onClose, children }: {
  title: string; type?: FileType; subtitle?: string; wide?: boolean; onClose: () => void; children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useBackHandler(true, onClose)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    dialog.querySelector<HTMLInputElement>('form input')?.focus()
    return () => dialog.close()
  }, [])
  return <dialog className={'ac-dialog' + (wide ? ' is-wide' : '')} ref={ref} aria-label={title} data-no-swipe="true"
    onCancel={e => { e.preventDefault(); onClose() }}
    onClick={e => { if (e.target === ref.current) onClose() }}>
    <div className="ac-dialog-content">
      <div className="ac-dialog-title">
        {type && !wide && <FileGlyph type={type} />}
        <div className="ac-grow">
          <h3 title={title} dir="auto">{title}</h3>
          {subtitle && !wide && <small>{subtitle}</small>}
        </div>
        <button className="ac-icon" aria-label="Close" onClick={onClose}><X size={19} /></button>
      </div>
      {children}
    </div>
  </dialog>
}

export function NameForm({ entry, busy, onSave }: { entry?: CloudEntry; busy: boolean; onSave: (name: string) => void }) {
  const [name, setName] = useState(entry?.name ?? '')
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const input = ref.current
    input?.focus()
    const dot = input?.value.lastIndexOf('.') ?? -1
    input?.setSelectionRange(0, dot > 0 && entry?.kind === 'file' ? dot : input.value.length)
  }, [entry])
  return <form className="ac-row" onSubmit={e => { e.preventDefault(); onSave(name) }}>
    <input ref={ref} className="ac-grow" aria-label="Name" placeholder="Folder name" maxLength={255} value={name} onChange={e => setName(e.target.value)} />
    <button className="ac-primary" disabled={busy || !name.trim() || name.trim() === entry?.name}>{entry ? 'Rename' : 'Create folder'}</button>
  </form>
}

export function Breadcrumbs({ path, busy, navigate }: {
  path: CloudEntry[]; busy: boolean; navigate: (to: CloudEntry[]) => void
}) {
  return <nav className="ac-path" aria-label="Folder path">
    <button onClick={() => navigate([])} disabled={busy}>All files</button>
    {path.length > 2 && <><ChevronRight size={15} /><button aria-label="Go up two folders" disabled={busy}
      onClick={() => navigate(path.slice(0, -2))}><MoreHorizontal size={16} /></button></>}
    {path.slice(-2).map((folder, index, last) => <span key={folder.id}>
      <ChevronRight size={15} /><button disabled={busy} title={folder.name}
        onClick={() => navigate(path.slice(0, path.length - last.length + index + 1))}>{folder.name}</button>
    </span>)}
  </nav>
}

export function FolderPicker({ entry, vault, busy, onMove }: {
  entry: CloudEntry; vault: PersonalVault; busy: boolean; onMove: (folder?: CloudEntry) => void
}) {
  const [path, setPath] = useState<CloudEntry[]>([])
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<Awaited<ReturnType<PersonalVault['browse']>>>()
  const [error, setError] = useState('')
  const folder = path.at(-1)
  const navigate = (next: CloudEntry[]) => { setPath(next); setOffset(0) }
  useEffect(() => {
    const op = new AbortController()
    setPage(undefined)
    setError('')
    void vault.browse('', offset, 16, { folder, accept: e => e.kind === 'folder', signal: op.signal })
      .then(result => { if (!op.signal.aborted) setPage(result) })
      .catch(err => { if (!op.signal.aborted) setError(String(err)) })
    return () => op.abort()
  }, [vault, folder, offset])
  return <div className="ac-share">
    <Breadcrumbs path={path} navigate={navigate} busy={busy} />
    <div className="ac-contacts">
      {error || (!page ? 'Finding folders…' : !page.entries.length ? 'No subfolders here.' : page.entries.map(e =>
        <button disabled={busy} key={e.id} onClick={() => navigate([...path, e])}>
          <Folder size={18} /><span className="ac-grow">{e.name}</span><ChevronRight size={14} />
        </button>))}
    </div>
    <div className="ac-row">
      {offset > 0 && <button disabled={busy} onClick={() => setOffset(offset - 16)}>Previous</button>}
      {page?.more && <button disabled={busy} onClick={() => setOffset(offset + 16)}>Next</button>}
      <button className="ac-primary" disabled={!page || busy || folder?.id === entry.parent} onClick={() => onMove(folder)}>Move here</button>
    </div>
  </div>
}

// Limit simultaneous decryptions and image decodes on photo-heavy pages.
const thumbnailSlots = [Promise.resolve(), Promise.resolve()]
let slot = 0
function loadThumbnail(load: () => Promise<void>) {
  const i = slot++ % thumbnailSlots.length
  thumbnailSlots[i] = thumbnailSlots[i].then(load).catch(() => {})
}

function Thumbnail({ file, vault }: { file: CloudEntry; vault: PersonalVault }) {
  const node = useRef<HTMLSpanElement>(null)
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || typeof createImageBitmap === 'undefined') return
    const op = new AbortController()
    let object = ''
    const load = async () => {
      op.signal.throwIfAborted()
      const blob = await readCloudBlob(vault, file, op.signal)
      const bitmap = await createImageBitmap(blob, { resizeWidth: 360 })
      try {
        op.signal.throwIfAborted()
        const canvas = document.createElement('canvas')
        canvas.width = 360
        canvas.height = 224
        const scale = Math.max(canvas.width / bitmap.width, canvas.height / bitmap.height)
        const w = bitmap.width * scale
        const h = bitmap.height * scale
        canvas.getContext('2d')!.drawImage(bitmap, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h)
        canvas.toBlob(thumb => {
          if (op.signal.aborted || !thumb) return
          object = URL.createObjectURL(thumb)
          setUrl(object)
        })
      } finally { bitmap.close() }
    }
    const observer = new IntersectionObserver(entries => {
      if (!entries[0].isIntersecting) return
      observer.disconnect()
      loadThumbnail(load)
    })
    observer.observe(node.current!)
    return () => {
      observer.disconnect()
      op.abort()
      if (object) URL.revokeObjectURL(object)
    }
  }, [vault, file])
  return <span ref={node} className="ac-thumb">{url ? <img alt="" draggable={false} src={url} /> : <FileGlyph type="image" />}</span>
}

const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

export function FileRow({ entry, vault, busy, thumbnails, highlighted, onOpen, save }: {
  entry: CloudEntry; vault: PersonalVault; busy: boolean; thumbnails: boolean; highlighted: boolean;
  onOpen: (action: FileAction) => void; save: () => void
}) {
  const { type } = fileFormat(entry)
  return <div className={'ac-file' + (highlighted ? ' is-target' : '')} data-cloud-id={entry.id} onContextMenu={e => {
    if (busy) return
    e.preventDefault()
    onOpen('more')
  }}>
    <button className="ac-open" disabled={busy} title={entry.name} draggable={type !== 'folder' && !busy} onClick={() => onOpen('preview')}>
      <span className="ac-art">
        {thumbnails && type === 'image' && entry.size <= 6 * 1024 * 1024
          ? <Thumbnail file={entry} vault={vault} /> : <FileGlyph type={type} />}
      </span>
      <span className="ac-filename"><strong dir="auto">{entry.name}</strong>
        <small>{type === 'folder' ? 'Folder' : type === 'history' ? 'Chat backup' : formatSize(entry.size)}
          <span> · {shortDate.format(entry.createdAt)}</span>
        </small>
      </span>
      <time title={new Date(entry.createdAt).toLocaleString()}>{shortDate.format(entry.createdAt)}</time>
    </button>
    <div className="ac-tools">
      {type !== 'folder' && <>
        <button className="ac-icon ac-quick" title="Save" aria-label={'Save ' + entry.name} disabled={busy} onClick={save}><Download size={16} /></button>
        <button className="ac-icon ac-quick" title="Copies" aria-label={'Copies of ' + entry.name} disabled={busy} onClick={() => onOpen('copies')}><Copy size={16} /></button>
        {type !== 'history' && <button className="ac-icon" title="Share" aria-label={'Share ' + entry.name} disabled={busy} onClick={() => onOpen('share')}><Share2 size={18} /></button>}
      </>}
      <button className="ac-icon" disabled={busy} title="More actions" aria-label={'More actions for ' + entry.name} onClick={() => onOpen('more')}><Ellipsis size={21} /></button>
    </div>
  </div>
}

export function FileNavigation({ entries, entry, onSelect }: { entries: CloudEntry[]; entry: CloudEntry; onSelect: (e: CloudEntry) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const start = useRef<Touch | undefined>(undefined)
  const files = entries.filter(e => e.kind !== 'folder')
  const index = files.findIndex(e => e.id === entry.id)
  const previous = files[index - 1]
  const next = files[index + 1]
  useEffect(() => {
    const dialog = ref.current?.closest('dialog')
    if (!dialog) return
    const key = (event: KeyboardEvent) => {
      if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
          (event.target instanceof Element && event.target.closest('video, audio, input, .is-zoom, .ac-pdf, .ac-office'))) return
      const file = event.key === 'ArrowLeft' ? previous : event.key === 'ArrowRight' ? next : undefined
      if (file) { event.preventDefault(); onSelect(file) }
    }
    const touch = (event: TouchEvent) => {
      const target = event.target
      start.current = event.touches.length === 1 && target instanceof Element &&
        target.closest('.ac-image:not(.is-zoom), .ac-audio, .ac-unavailable, .ac-dialog-title') &&
        !target.closest('audio') ? event.touches[0] : undefined
    }
    const end = (event: TouchEvent) => {
      if (!start.current) return
      const dx = event.changedTouches[0].clientX - start.current.clientX
      const dy = event.changedTouches[0].clientY - start.current.clientY
      start.current = undefined
      if (Math.abs(dx) < 55 || Math.abs(dx) < 2 * Math.abs(dy)) return
      const file = dx < 0 ? next : previous
      if (file) {
        if (event.cancelable) event.preventDefault()
        onSelect(file)
      }
    }
    dialog.addEventListener('keydown', key)
    dialog.addEventListener('touchstart', touch, { passive: true })
    dialog.addEventListener('touchend', end)
    return () => {
      dialog.removeEventListener('keydown', key)
      dialog.removeEventListener('touchstart', touch)
      dialog.removeEventListener('touchend', end)
    }
  }, [previous, next, onSelect])
  if (files.length < 2 || index < 0) return null
  return <div className="ac-row ac-paging" ref={ref}>
    <button className="ac-icon" aria-label="Previous file" disabled={!previous} onClick={() => onSelect(previous)}><ChevronLeft size={21} /></button>
    <small>{index + 1} / {files.length}</small>
    <button className="ac-icon" aria-label="Next file" disabled={!next} onClick={() => onSelect(next)}><ChevronRight size={21} /></button>
  </div>
}
