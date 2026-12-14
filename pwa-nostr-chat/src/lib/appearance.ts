import type { ThemeId } from '../types/protocol.ts'

export const THEME_ACCENTS: Record<ThemeId, string> = {
  phosphor: '#64A5FF',
  indigo: '#9B99FF',
  amber: '#F9B64C',
  daylight: '#205CCF',
}

export const ACCENT_PRESETS = [
  ['Blue', THEME_ACCENTS.phosphor],
  ['Violet', '#AD96FF'],
  ['Rose', '#FF89AC'],
  ['Orange', '#FFA463'],
  ['Lime', '#D0FA68'],
  ['Mint', '#5DE4BB'],
] as const

export function parseAccent(value: unknown): string | undefined {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
    ? value.toUpperCase()
    : undefined
}

function luminance(channels: number[]): number {
  const [r, g, b] = channels.map(channel => {
    const x = channel / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

// Keep the chosen color for fills. Adjust only the shade used for text and icons on the canvas.
export function accentPalette(theme: ThemeId, selected?: string) {
  const fill = parseAccent(selected) ?? THEME_ACCENTS[theme]
  const rgb = [1, 3, 5].map(i => parseInt(fill.slice(i, i + 2), 16))
  const light = theme === 'daylight'
  let ink = rgb
  for (let n = 1; n <= 20 && (light ? luminance(ink) > 0.151 : luminance(ink) < 0.34); n++) {
    ink = rgb.map(channel => Math.round(channel + ((light ? 0 : 255) - channel) * n / 20))
  }
  return {
    fill,
    foreground: luminance(rgb) > 0.179 ? '#000000' : '#FFFFFF',
    accent: '#' + ink.map(value => value.toString(16).padStart(2, '0')).join('').toUpperCase(),
  }
}
