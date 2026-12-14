import assert from 'node:assert/strict'
import test from 'node:test'
import { ACCENT_PRESETS, THEME_ACCENTS, accentPalette, parseAccent } from '../src/lib/appearance.ts'
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../src/lib/storage.ts'

test('existing settings use the theme accent unless an explicit color is saved', () => {
  const values = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  } })
  assert.equal(accentPalette(loadSettings().theme).fill, '#64A5FF')
  saveSettings({ ...DEFAULT_SETTINGS, theme: 'amber', soundEnabled: false })
  const settings = loadSettings()
  assert.equal(settings.accentColor, undefined)
  assert.equal(accentPalette(settings.theme, settings.accentColor).fill, THEME_ACCENTS.amber)
  saveSettings({ ...settings, accentColor: '#04abfc' })
  assert.equal(loadSettings().accentColor, '#04ABFC')
  assert.equal(loadSettings().soundEnabled, false)
  saveSettings({ ...settings, accentColor: 'var(--bg-hover)' })
  assert.equal(loadSettings().accentColor, undefined)
})

test('accent preferences accept only six-digit hex colors', () => {
  for (const value of [null, 44, {}, '', '#fff', '#00000000', 'blue', ' #00ffff', '#12345g']) {
    assert.equal(parseAccent(value), undefined)
  }
  for (const [, color] of ACCENT_PRESETS) assert.equal(parseAccent(color), color)
})

test('foreground and icon colors adapt without changing the selected message fill', () => {
  for (const theme of Object.keys(THEME_ACCENTS)) {
    assert.equal(accentPalette(theme).accent, THEME_ACCENTS[theme])
    assert.equal(accentPalette(theme, '#000000').foreground, '#FFFFFF')
    assert.equal(accentPalette(theme, '#FFFFFF').foreground, '#000000')
    for (const [, color] of ACCENT_PRESETS) {
      assert.equal(accentPalette(theme, color).fill, color)
    }
  }
  assert.notEqual(accentPalette('phosphor', '#000000').accent, '#000000')
  assert.notEqual(accentPalette('daylight', '#FFFFFF').accent, '#FFFFFF')
})
