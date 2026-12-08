/**
 * Upload local week images to Cloudflare R2 (原图 + webp 双上传), optionally
 * rewriting the markdown refs. 手动/一次性迁移 CLI（r2-upload.yml 工作流也调它）。
 *
 * Usage: pnpm upload-week-images <fileOrDir> [--year 2026] [--rewrite] [--dry-run]
 *
 *   <fileOrDir>  单个图片文件，或目录（fast-glob 递归 jpg/jpeg/png）
 *   --year       R2 年份目录 weeks/<year>/；缺省从路径中的 /<4位数>/ 段推断
 *   --rewrite    全部上传成功后，把 src/content/posts/weeks 下所有 md/mdx 里的本地引用
 *                /images/weeks/<year>/<base>.<ext> 替换为 R2 webp URL（先上传后改写，
 *                顺序反了会让线上图片 404）；有任一上传失败则拒绝改写
 *   --dry-run    跳过 R2 PUT 只打日志（压缩真实执行、日志是真实体积）；rewrite 只打日志不写盘。
 *                与 R2_DRY_RUN=true 等价（两者任一生效，PUT 与写盘永不脱节）
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import glob from 'fast-glob'
import { uploadWeekImagePair } from './lib/r2'

const REWRITE_TARGET = 'src/content/posts/weeks/**/*.{md,mdx}'

interface UploadedRef {
  localRef: string // md 里的本地引用，如 /images/weeks/2026/xxx.jpg
  webpUrl: string
}

/** 从路径中的 /<4位数>/ 段推断年份（如 public/images/weeks/2026/x.jpg → 2026） */
function inferYear(p: string): string | undefined {
  return /\/(\d{4})(?=\/|$)/.exec(p)?.[1]
}

async function main(): Promise<void> {
  // —— 解析参数 ——
  const args = process.argv.slice(2)
  let target = ''
  let yearArg: string | undefined
  let rewrite = false
  const dryRun = args.includes('--dry-run') || process.env.R2_DRY_RUN === 'true'
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--year')
      yearArg = args[++i]
    else if (args[i] === '--rewrite')
      rewrite = true
    else if (args[i] === '--dry-run')
      continue
    else
      target = args[i]
  }
  if (!target) {
    console.error('Usage: pnpm upload-week-images <fileOrDir> [--year 2026] [--rewrite] [--dry-run]')
    process.exit(1)
  }
  // dry-run 是单一语义（R2_DRY_RUN 环境变量 + --dry-run 标志视为同一开关）：
  // 只要处于 dry-run，就绝不 PUT、绝不写 md，两者永不脱节
  if (dryRun)
    process.env.R2_DRY_RUN = 'true'

  // —— 收集文件 ——
  const stat = await fs.stat(target).catch(() => null)
  if (!stat) {
    console.error(`❌ 路径不存在: ${target}`)
    process.exit(1)
  }
  const files = stat.isDirectory()
    ? await glob(`${target}/**/*.{jpg,jpeg,png}`, { onlyFiles: true })
    : [target]
  if (files.length === 0) {
    console.error(`❌ 未找到 jpg/jpeg/png 图片: ${target}`)
    process.exit(1)
  }

  // —— 年份解析：--year 优先，其次各文件路径；有推不出的先报错，不上传半个批次 ——
  const items: { file: string, year: string }[] = []
  for (const file of files) {
    const year = yearArg ?? inferYear(file)
    if (!year) {
      console.error(`❌ 无法推断 ${file} 的年份目录（路径中无 /<4位数>/ 段），请用 --year 指定`)
      process.exit(1)
    }
    items.push({ file, year })
  }

  // —— 逐张上传（原图 + webp 双对象；R2 PUT 幂等，重跑即续传）——
  console.log(`📤 上传 ${items.length} 张图片到 R2${dryRun ? '（dry-run，跳过 PUT）' : ''}`)
  const uploaded: UploadedRef[] = []
  const failed: string[] = []
  for (const { file, year } of items) {
    const base = path.basename(file).replace(/\.(jpe?g|png)$/i, '')
    const ext = path.extname(file).slice(1).toLowerCase()
    try {
      const bytes = new Uint8Array(await fs.readFile(file))
      const { webpUrl } = await uploadWeekImagePair(year, base, bytes, ext)
      uploaded.push({ localRef: `/images/weeks/${year}/${base}.${ext}`, webpUrl })
    }
    catch (error) {
      failed.push(file)
      console.error(`❌ ${file}: ${(error as Error).message}`)
    }
  }

  if (failed.length > 0) {
    console.error(`\n❌ ${failed.length}/${items.length} 张上传失败（R2 PUT 幂等，重跑即可续传）${rewrite ? '；存在失败，拒绝改写 md' : ''}`)
    process.exit(1)
  }
  console.log(`\n✅ ${uploaded.length} 张图片全部上传成功`)

  // —— 改写 md 里的本地图引用为 R2 webp URL（先上传后改写）——
  if (rewrite) {
    const mdFiles = await glob(REWRITE_TARGET, { onlyFiles: true })
    let replaced = 0
    let touched = 0
    for (const md of mdFiles) {
      let text = await fs.readFile(md, 'utf8')
      let hit = false
      for (const { localRef, webpUrl } of uploaded) {
        if (text.includes(localRef)) {
          text = text.replaceAll(localRef, webpUrl)
          replaced++
          hit = true
        }
      }
      if (hit) {
        touched++
        if (dryRun) {
          console.log(`[dry-run] 将改写 ${md}（未写盘）`)
        }
        else {
          await fs.writeFile(md, text)
          console.log(`✏️  已改写 ${md}`)
        }
      }
    }
    console.log(`${dryRun ? '[dry-run] ' : ''}共改写 ${replaced} 处引用，涉及 ${touched} 个文件`)
  }
}

main().catch((error) => {
  console.error('❌ 上传失败:', error)
  process.exit(1)
})
