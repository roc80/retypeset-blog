/**
 * One-shot optimization of remote images referenced from markdown
 * Usage: pnpm migrate-images [--rewrite]
 *
 * 1. Scans src/content for https://img.rocli.cn/... image urls
 * 2. Downloads each original into img-migrate/<same path> (skips existing,
 *    so the run resumes after interruptions)
 * 3. Compresses to WebP (quality 82 for jpg photos, 88 for png screenshots,
 *    max width 1600px)
 * 4. Writes img-migrate/mapping.json with old -> new url pairs
 * 5. With --rewrite: rewrites the urls in markdown. Run this only AFTER
 *    uploading the img-migrate/ tree to the R2 bucket — rewriting first
 *    would make every image 404 on the deployed site.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import glob from 'fast-glob'
import sharp from 'sharp'

const HOST = 'img.rocli.cn'
const OUT_ROOT = 'img-migrate'
const MAPPING_FILE = path.join(OUT_ROOT, 'mapping.json')
const MAX_WIDTH = 1600
const CONCURRENCY = 5

const rewrite = process.argv.includes('--rewrite')
const URL_RE = new RegExp(`https://${HOST}/[^\\s)\\]"'<>]+\\.(?:png|jpe?g|webp|gif)`, 'g')

interface Migration {
  url: string
  original: string
  compressed: string
  originalSize: number
  compressedSize: number
}

/** Run `worker` over `items` with at most `size` promises in flight. */
async function pool<T>(items: T[], worker: (item: T) => Promise<void>, size: number): Promise<void> {
  const queue = [...items]
  const runners = Array.from({ length: Math.min(size, queue.length) }, async () => {
    let item = queue.shift()
    while (item !== undefined) {
      await worker(item)
      item = queue.shift()
    }
  })
  await Promise.all(runners)
}

async function main(): Promise<void> {
  const mdFiles = await glob('src/content/**/*.{md,mdx}', { onlyFiles: true })
  const urls = new Set<string>()
  for (const file of mdFiles) {
    const text = await fs.readFile(file, 'utf8')
    for (const match of text.matchAll(URL_RE)) {
      urls.add(match[0])
    }
  }
  console.log(`found ${urls.size} unique remote images`)

  await fs.mkdir(OUT_ROOT, { recursive: true })

  // Skip pairs already recorded in a previous run (download + compress resume)
  const migrations = new Map<string, Migration>()
  try {
    const previous: Migration[] = JSON.parse(await fs.readFile(MAPPING_FILE, 'utf8'))
    for (const m of previous) {
      migrations.set(m.url, m)
    }
  }
  catch {
    // first run — no previous mapping
  }

  const urlList = [...urls].filter(url => !migrations.has(url))
  console.log(`${migrations.size} already done, ${urlList.length} to process`)

  const failed: string[] = []
  await pool(urlList, async (url) => {
    const rel = url.replace(`https://${HOST}/`, '')
    const originalPath = path.join(OUT_ROOT, rel)
    const compressedPath = originalPath.replace(/\.(jpe?g|png)$/i, '.webp')

    try {
      await fs.mkdir(path.dirname(originalPath), { recursive: true })

      const response = await fetch(url)
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`)
      }
      const buffer = Buffer.from(await response.arrayBuffer())
      await fs.writeFile(originalPath, buffer)

      const quality = url.toLowerCase().endsWith('.png') ? 88 : 82
      const info = await sharp(buffer)
        .resize({ width: MAX_WIDTH, withoutEnlargement: true })
        .webp({ quality })
        .toFile(compressedPath)

      migrations.set(url, {
        url,
        original: originalPath,
        compressed: compressedPath,
        originalSize: buffer.byteLength,
        compressedSize: info.size,
      })
    }
    catch (error) {
      failed.push(url)
      console.error(`FAIL ${url}: ${error instanceof Error ? error.message : error}`)
    }
  }, CONCURRENCY)

  const all = [...migrations.values()]
  await fs.writeFile(MAPPING_FILE, JSON.stringify(all, null, 2))

  const beforeBytes = all.reduce((sum, m) => sum + m.originalSize, 0)
  const afterBytes = all.reduce((sum, m) => sum + m.compressedSize, 0)
  console.log(`\n${all.length} ok, ${failed.length} failed (rerun to retry failures)`)
  console.log(`total: ${(beforeBytes / 1024 / 1024).toFixed(1)} MB -> ${(afterBytes / 1024 / 1024).toFixed(1)} MB (${((1 - afterBytes / beforeBytes) * 100).toFixed(0)}% smaller)`)

  if (rewrite) {
    if (failed.length > 0) {
      console.error('refusing to rewrite with failures present — fix and rerun first')
      process.exit(1)
    }
    let replaced = 0
    for (const file of mdFiles) {
      let text = await fs.readFile(file, 'utf8')
      for (const m of all) {
        if (text.includes(m.url)) {
          const newUrl = `https://${HOST}/${path.relative(OUT_ROOT, m.compressed).replace(/\\/g, '/')}`
          text = text.replaceAll(m.url, newUrl)
          replaced++
        }
      }
      await fs.writeFile(file, text)
    }
    console.log(`rewrote ${replaced} urls across ${mdFiles.length} files`)
  }
  else {
    console.log(`\nnext: upload ${OUT_ROOT}/ (except mapping.json) to the R2 bucket, then run: pnpm migrate-images --rewrite`)
  }
}

main()
