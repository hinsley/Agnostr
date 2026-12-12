const formats = {
  image: { jpg: 'jpeg', jpeg: 'jpeg', png: 'png', gif: 'gif', webp: 'webp', avif: 'avif', bmp: 'bmp', heic: 'heic', heif: 'heif' },
  video: { mp4: 'mp4', m4v: 'mp4', mov: 'quicktime', webm: 'webm', ogv: 'ogg', mkv: 'x-matroska' },
  audio: { mp3: 'mpeg', aac: 'aac', wav: 'wav', flac: 'flac', m4a: 'mp4', oga: 'ogg', ogg: 'ogg', opus: 'ogg', weba: 'webm' },
}
export type FileType = keyof typeof formats | 'pdf' | 'text' | 'docx' | 'xlsx' | 'pptx' | 'other' | 'folder' | 'history'
type Info = { name: string; mime?: string; kind?: 'file' | 'folder' | 'history' }
export function fileFormat(file: Info): { type: FileType; mime: string } {
  const ext = file.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1]
  const mime = file.mime?.toLowerCase().split(';')[0]
  if (file.kind === 'history' || file.kind === 'folder') return { type: file.kind, mime: 'application/json' }
  for (const type of ['image', 'video', 'audio'] as const) {
    for (const [format, subtype] of Object.entries(formats[type])) {
      const allowed = type + '/' + subtype
      if (format === ext || (!ext && mime === allowed)) return { type, mime: allowed }
    }
  }
  if (ext === 'pdf' || (!ext && mime === 'application/pdf')) return { type: 'pdf', mime: 'application/pdf' }
  if (ext === 'docx' || ext === 'xlsx' || ext === 'pptx') return { type: ext, mime: 'application/vnd.openxmlformats-officedocument.' +
    ({ docx: 'wordprocessingml.document', xlsx: 'spreadsheetml.sheet', pptx: 'presentationml.presentation' })[ext] }
  if (/^(txt|md|csv|json|jsonl|log|tsv|yaml|yml|toml|ini|xml|html|css|js|ts|tsx|jsx|sql|rs|py|rb|java|c|cpp|h|rtf|srt|vtt|svg)$/.test(ext ?? '') ||
      (!ext && mime === 'text/plain')) return { type: 'text', mime: 'text/plain' }
  return { type: 'other', mime: 'application/octet-stream' }
}

export function previewLimit(type: FileType) {
  switch (type) {
    case 'audio':
    case 'video': return 256
    case 'text': return 2
    case 'pdf':
    case 'image': return 48
    default: return 16
  }
}

export function formatSize(n: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  const i = n > 0 ? Math.min(units.length - 1, Math.floor(Math.log2(n) / 10)) : 0
  return (n / 1024 ** i).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + units[i]
}
