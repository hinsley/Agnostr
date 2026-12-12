export const mediaPath = '/_cloud_media/'
export const mediaChunkSize = 4 * 1024 * 1024

export function mediaRange(header: string | null, size: number) {
  if (!Number.isSafeInteger(size) || size <= 0) return null
  if (header === null) return { start: 0, end: size }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size, Number(match[2]) + 1) : size
  return start < end ? { start, end } : null
}
