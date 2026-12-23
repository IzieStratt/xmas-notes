// Checks that every asset the app reads from disk at request time actually
// exists in the repo. card-pdf.ts reads these on every generated card, so a
// missing file would only surface as a 500 on the public card maker.
import fs from 'node:fs'

const required = [
  'site/card/card-bg.png',
  'site/card/card-3d.png',
  'site/card/template-page1-150.jpg',
  'site/card/template-page1-300.jpg',
  'site/card/template-page1-600.jpg',
  'site/card/fonts/zarathustra-v01.otf',
  'site/card/fonts/Zarathustra-OFL.md',
  'site/admin-theme.css',
  'site/card.css',
  'site/simple.css',
  'site/styles.css',
  'site/admin.js',
  'site/card.js',
  'site/public.js',
]

const errors = required.filter((file) => !fs.statSync(file, { throwIfNoEntry: false })?.isFile())
if (errors.length > 0) {
  console.error(`asset check failed (missing):`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log(`asset check ok: ${required.length} files`)
