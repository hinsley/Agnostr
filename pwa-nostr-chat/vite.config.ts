import { createRequire } from 'node:module'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

const require = createRequire(import.meta.url)
const mathjaxPkg = require('mathjax-full/package.json') as { version: string }
const mathjaxVersion = mathjaxPkg.version

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  base: '/',
  define: {
    PACKAGE_VERSION: JSON.stringify(mathjaxVersion),
  },
  optimizeDeps: {
    esbuildOptions: {
      define: {
        PACKAGE_VERSION: JSON.stringify(mathjaxVersion),
      },
    },
  },
  build: {
    outDir: mode === 'android' ? 'dist-android' : mode === 'macos' ? 'dist-macos' : 'dist',
    rollupOptions: {
      input: { index: 'index.html', receive: 'receive.html' },
      output: {
        manualChunks(id) {
          // Keep Rollup/Vite virtual helpers in a dedicated tiny precached chunk so lazy
          // chunks (jsqr, mathjax, qrcode, globe) never swallow helpers imported by index.js.
          if (
            id.includes('commonjsHelpers') ||
            id.includes('commonjs-dynamic-modules') ||
            id.includes('vite/preload-helper')
          ) {
            return 'vendor-helpers'
          }
          if (id.includes('/node_modules/mathjax-full/')) {
            return 'mathjax'
          }
          if (id.includes('/node_modules/jsqr/')) {
            return 'jsqr'
          }
          if (id.includes('/node_modules/qrcode/')) {
            return 'qrcode'
          }
          if (id.includes('/node_modules/three/')) {
            return 'globe'
          }
          if (
            id.includes('/node_modules/react/') ||
            id.includes('/node_modules/react-dom/') ||
            id.includes('/node_modules/scheduler/')
          ) {
            return 'react-vendor'
          }
          if (id.includes('/node_modules/lucide-react/')) {
            return 'icons'
          }
          if (id.includes('/node_modules/@scure/base/')) {
            return 'nostr-core'
          }
          if (
            id.includes('/node_modules/@cashu/cashu-ts/') ||
            id.includes('/node_modules/@scure/bip39/') ||
            id.includes('/node_modules/@scure/bip32/')
          ) {
            return 'cashu'
          }
          if (
            id.includes('/node_modules/nostr-tools/') ||
            id.includes('/node_modules/@noble/')
          ) {
            return 'nostr-core'
          }
          if (/\/src\/lib\/(groupRepair(?:Session|Store)?|chatOutbox(?:Storage)?|cloudHostTransport)\.ts$/.test(id)) {
            return 'chat-storage'
          }
          // Self-contained pure-leaf static catalogs (emoji tables, language tables, celestial data)
          // keep index-*.js comfortably under the 2 MiB Workbox precache limit with zero cycles.
          const normId = id.replace(/\\/g, '/')
          if (
            normId.endsWith('/src/lib/emojiShortcodes.ts') ||
            normId.endsWith('/src/lib/reactionEmojis.ts') ||
            normId.endsWith('/src/lib/languageDetect.ts') ||
            normId.endsWith('/src/lib/solarSystem.ts') ||
            normId.endsWith('/src/lib/astronomy.ts')
          ) {
            return 'app-data'
          }
          return undefined
        },
      },
    },
  },
  worker: {
    format: 'es',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/parakeet.js/')) {
            return 'parakeet'
          }
          return undefined
        },
      },
    },
  },
  plugins: [
    {
      name: 'mathjax-version-browser-shim',
      enforce: 'pre',
      load(id) {
        if (id.replace(/\\/g, '/').endsWith('/mathjax-full/js/components/version.js')) {
          return `export const VERSION = ${JSON.stringify(mathjaxVersion)};\n`
        }
        return null
      },
    },
    react(),
    VitePWA({
      disable: mode === 'android' || mode === 'macos',
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      // usePwa owns registration so an update accepted in one tab never reloads another.
      injectRegister: false,
      includeAssets: [
        'icon.svg',
        'notification-badge.svg',
        'icon-192.png',
        'icon-512.png',
        'icon-512-maskable.png',
        'apple-touch-icon.png',
        'screenshot-wide.jpg',
        'screenshot-narrow.jpg',
      ],
      manifest: {
        id: '/',
        name: 'Agnostr',
        short_name: 'Agnostr',
        description: 'Encrypted DMs, E2EE groups, Agora, Agmail, Cashu wallet, and 3D Globe over Nostr.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        display_override: ['window-controls-overlay', 'standalone'],
        handle_links: 'preferred',
        launch_handler: {
          client_mode: ['focus-existing', 'auto'],
        },
        protocol_handlers: [
          {
            protocol: 'web+nostr',
            url: '/#agora=%s',
          },
        ],
        orientation: 'any',
        background_color: '#0B0C0F',
        theme_color: '#0B0C0F',
        categories: ['social', 'communication', 'utilities'],
        icons: [
          {
            src: 'icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any',
          },
          {
            src: 'icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: 'icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: 'icon-512-maskable.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
        screenshots: [
          {
            src: 'screenshot-wide.jpg',
            sizes: '1280x720',
            type: 'image/jpeg',
            form_factor: 'wide',
            label: 'Direct messages on desktop',
          },
          {
            src: 'screenshot-narrow.jpg',
            sizes: '390x844',
            type: 'image/jpeg',
            form_factor: 'narrow',
            label: 'Direct messages on mobile',
          },
        ],
      },
      injectManifest: {
        // Only the shared preview is part of the offline install, never the detail catalog.
        globPatterns: ['**/*.{js,css,html,svg,png,webmanifest,woff2}', '**/solar-overview-*.webp'],
        // Precache the small filter worker entry with the app version that creates it.
        // The large on-demand inference chunks and model remain outside the app shell.
        globIgnores: [
          '**/transformers.web-*.js',
          '**/parakeet-*.js',
          '**/ort.bundle*.js',
          '**/ort.webgpu*.js',
          '**/ort-wasm-*.wasm',
          '**/translator.worker-*.js',
          '**/mathjax-*.js',
          '**/PdfPreview-*.js',
          '**/jsqr-*.js',
        ],
      },
    }),
  ],
}))
