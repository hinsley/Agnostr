# React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Babel](https://babeljs.io/) for Fast Refresh
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/) for Fast Refresh

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default tseslint.config([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      ...tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      ...tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      ...tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default tseslint.config([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])
```

### Solar surface maps

The 3D Bitchat radar uses one local WebP overview atlas. Tapping a planet or moon
loads just its focused map: 512×256 on touch, narrow, or low-memory devices;
1024×512 on desktop; overview only with Data Saver. Leaving a body releases its
detail texture. The PWA precaches the atlas, not the catalog; at most eight
visited details are kept by its runtime cache. Focused Earth keeps its Esri
topographic tiles over the overview backdrop.

[Imagery sources, licenses, and coverage](public/solar-map-credits.html).
The assets are already checked in: normal builds need no downloads or image
tooling. To rebake deliberately, run
`python3 scripts/build-solar-maps.py /path/to/source-cache` with Pillow/WebP,
then `npm run test:solar-maps`. Input downloads have pinned SHA-256 hashes.

The Moon uses NASA/JPL's approximate Mean Earth/polar-axis orientation, so its
near side faces Earth with small date-dependent libration. The map, geohashes
and overlays keep their standard lunar coordinates. Run
`npm run test:lunar-orientation` for orbital orientation and UV regression checks.

### P2P file shares

In a chat, choose **Attach → Share Files (P2P Torrent)**. Select several files
in the picker or reopen it to add more. A share accepts up to eight non-empty
files. The files travel in one torrent, without
creating an archive. After the transfer verifies, use **Save Files** to save
the original files individually.

Use an updated client on both sides for multi-file or large shares.
The sender reads each file twice and stores encrypted pieces in browser
storage. The recipient needs room for encrypted pieces and the saved file.
See [large transfers and storage](docs/personal-cloud.md#large-transfers)
for browser requirements. Run `npm run test:torrent-files` to check
manifest integrity, compatibility, and byte-for-byte extraction.
