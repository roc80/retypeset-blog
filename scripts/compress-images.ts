/**
 * Compress images before uploading to R2 (img.rocli.cn)
 * Usage: pnpm compress-images <inDir> [outDir]
 *
 * Converts jpg/png to WebP (quality 82 for photos, 88 for png screenshots),
 * capped at 1600px width. Directory structure is preserved, extensions
 * become .webp. Files already present in outDir are skipped, so the run
 * resumes after interruptions.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import glob from 'fast-glob'
import sharp from 'sharp'

const MAX_WIDTH = 1600

const inDir = process.argv[2]
const outDir = process.argv[3] ?? 'img-webp'

if (!inDir) {
  console.error('Usage: pnpm compress-images <inDir> [outDir]')
  process.exit(1)
}

async function compressOne(src: string, dst: string): Promise<void> {
  const quality = src.toLowerCase().endsWith('.png') ? 88 : 82
  await sharp(src)
    .resize({ width: MAX_WIDTH, withoutEnlargement: true })
    .webp({ quality })
    .toFile(dst)
}

async function main(): Promise<void> {
  const files = await glob(`${inDir}/**/*.{jpg,jpeg,png}`, { onlyFiles: true })
  let before = 0
  let after = 0
  let done = 0
  let skipped = 0

  for (const file of files) {
    const rel = path.relative(inDir, file)
    const dst = path.join(outDir, rel.replace(/\.(jpe?g|png)$/i, '.webp'))
    await fs.mkdir(path.dirname(dst), { recursive: true })

    try {
      await fs.access(dst)
      skipped++
      continue
    }
    catch {
      // not compressed yet — fall through
    }

    await compressOne(file, dst)
    const srcSize = (await fs.stat(file)).size
    const dstSize = (await fs.stat(dst)).size
    before += srcSize
    after += dstSize
    done++
    console.log(`${rel}: ${(srcSize / 1024).toFixed(0)} KB -> ${(dstSize / 1024).toFixed(0)} KB`)
  }

  console.log(`\n${done} compressed, ${skipped} skipped (already in ${outDir})`)
  if (before > 0) {
    console.log(`total: ${(before / 1024 / 1024).toFixed(1)} MB -> ${(after / 1024 / 1024).toFixed(1)} MB (${((1 - after / before) * 100).toFixed(0)}% smaller)`)
  }
}

main()
