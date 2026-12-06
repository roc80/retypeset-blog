/**
 * Split LXGW WenKai TTF into unicode-range chunks for on-demand loading
 * Usage: pnpm split-font
 *
 * Requires the source font at public/fonts/LXGWWenKai-Regular.ttf (25.9MB,
 * git-ignored — download from https://github.com/lxgw/LxgwWenKai/releases).
 * Chunks + result.css go to src/fonts/lxgw/ (committed to the repo). Vite
 * processes result.css (imported in Head.astro with ?url), rewrites its
 * relative chunk urls and emits everything hashed under /_astro/, so
 * browsers only download chunks covering characters actually rendered.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fontSplit } from 'cn-font-split'

const ttfPath = path.join('public', 'fonts', 'LXGWWenKai-Regular.ttf')
const outDir = path.join('src', 'fonts', 'lxgw')

async function main() {
  await fs.access(ttfPath) // throws with a clear ENOENT if the TTF is missing

  await fontSplit({
    input: ttfPath,
    outDir,
    css: {
      fontFamily: 'LXGWWenKai',
      fontWeight: '400',
      fontDisplay: 'swap',
      compress: true,
    },
    renameOutputFont: '[hash:6].[ext]',
    testHtml: false,
    reporter: false,
    silent: true,
  })

  await fs.rm(path.join(outDir, 'index.proto'), { force: true })

  const chunks = (await fs.readdir(outDir)).filter(f => f.endsWith('.woff2'))
  let totalBytes = 0
  for (const chunk of chunks) {
    totalBytes += (await fs.stat(path.join(outDir, chunk))).size
  }

  console.log(`chunks: ${chunks.length} (${(totalBytes / 1024 / 1024).toFixed(1)} MB total)`)
}

main()
