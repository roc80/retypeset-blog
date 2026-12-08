/**
 * Cloudflare R2 upload client for week images (aws4fetch SigV4，零重依赖).
 *
 * 为什么用 aws4fetch 而不是 @aws-sdk/client-s3：~2KB、原生 fetch 签名，
 * Cloudflare R2 文档推荐的直传方式；为每周两次 PUT 引入 40+ 包不值。
 *
 * 环境变量（缺谁报谁；纯文字周不上传、不会触发校验）：
 *   R2_ACCOUNT_ID        Cloudflare 账户 ID（R2 概览页右侧）
 *   R2_ACCESS_KEY_ID     R2 API Token 的 Access Key ID
 *   R2_SECRET_ACCESS_KEY R2 API Token 的 Secret
 *   R2_BUCKET            目标 bucket 名（img.rocli.cn 绑定的那个）
 *   R2_DRY_RUN=true      （可选）跳过 PUT 只打日志，压缩真实执行，便于无凭据验证全链路
 */

import process from 'node:process'
import { AwsClient } from 'aws4fetch'
import { compressToWebp, webpQualityFor } from './imaging'

/** R2 bucket 的公开访问域名（阿里云 CDN 回源 img.rocli.cn） */
export const R2_PUBLIC_HOST = 'img.rocli.cn'

/** 周记图在 R2 上的公开 URL：weeks/<year>/ 与 week 1-48 的历史 key 形状一致 */
export function weekImageUrl(year: string, fileName: string): string {
  return `https://${R2_PUBLIC_HOST}/weeks/${year}/${fileName}`
}

interface R2Env {
  accountId: string
  accessKeyId: string
  secretAccessKey: string
  bucket: string
}

/** 惰性读取并校验 R2 凭据：缺哪个变量就把哪个报出来 */
function r2Env(): R2Env {
  const spec = {
    accountId: 'R2_ACCOUNT_ID',
    accessKeyId: 'R2_ACCESS_KEY_ID',
    secretAccessKey: 'R2_SECRET_ACCESS_KEY',
    bucket: 'R2_BUCKET',
  } as const
  const missing = Object.values(spec).filter(key => !process.env[key])
  if (missing.length > 0)
    throw new Error(`缺少环境变量 ${missing.join(' / ')}（R2 上传凭据，配置见 AUTO_WEEKLY.md）`)
  const env = process.env as Record<(typeof spec)[keyof typeof spec], string>
  return {
    accountId: env[spec.accountId],
    accessKeyId: env[spec.accessKeyId],
    secretAccessKey: env[spec.secretAccessKey],
    bucket: env[spec.bucket],
  }
}

/** R2 key 按段 encodeURIComponent（key 带中文/空格的文件名必须逐段编码） */
function encodeR2Key(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/')
}

function kb(bytes: number): string {
  return `${(bytes / 1024).toFixed(0)}KB`
}

/**
 * PUT 一个对象到 R2（幂等覆盖）。3 次重试（网络错误/429/5xx），2s/4s 退避；
 * 4xx（凭据/权限问题）重试无意义，直接抛。
 */
async function putR2Object(key: string, body: Uint8Array, contentType: string): Promise<void> {
  if (process.env.R2_DRY_RUN === 'true') {
    console.log(`🖼️  [dry-run] 跳过 R2 PUT: ${key} (${kb(body.byteLength)})`)
    return
  }
  const env = r2Env()
  const url = `https://${env.accountId}.r2.cloudflarestorage.com/${env.bucket}/${encodeR2Key(key)}`
  const client = new AwsClient({
    accessKeyId: env.accessKeyId,
    secretAccessKey: env.secretAccessKey,
    region: 'auto',
    service: 's3',
    retries: 0, // 内置重试关掉，统一由下面的外层循环控制（网络错误/429/5xx，2s/4s 退避）
  })

  const MAX_RETRIES = 3
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await client.fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        // fetch 规范的 BodyInit 只收 ArrayBuffer 底座的 TypedArray；sharp 的 Buffer
        // 运行时恒为 ArrayBuffer 底座（无 SharedArrayBuffer），此处窄化只是过 TS 泛型方差检查
        body: body as Uint8Array<ArrayBuffer>,
        signal: AbortSignal.timeout(60_000),
      })
      if (!res.ok) {
        const err = new Error(`R2 PUT ${key} 失败: ${res.status} ${(await res.text()).slice(0, 200)}`) as Error & { status: number }
        err.status = res.status
        throw err
      }
      return
    }
    catch (error) {
      const status = (error as { status?: number }).status
      const retryable = typeof status !== 'number' || status === 429 || status >= 500
      if (attempt === MAX_RETRIES || !retryable)
        throw error
      const backoffMs = 2000 * 2 ** (attempt - 1)
      console.warn(`⚠️  R2 PUT ${key} 第 ${attempt}/${MAX_RETRIES} 次失败，${backoffMs / 1000}s 后重试: ${(error as Error).message}`)
      await new Promise(resolve => setTimeout(resolve, backoffMs))
    }
  }
}

export interface WeekImagePair {
  originalUrl: string
  webpUrl: string
}

/**
 * 上传一张周记图到 R2：原图 + webp 压缩图各一个对象（weeks/<year>/<base>.<ext>|.webp）。
 * 博客正文只引用 webpUrl（体积小、加载快），原图存档在 R2 便于日后找回。
 */
export async function uploadWeekImagePair(
  year: string,
  baseName: string,
  original: Uint8Array,
  srcExt = 'jpg',
): Promise<WeekImagePair> {
  const webp = await compressToWebp(original, { quality: webpQualityFor(`x.${srcExt}`) })
  const originalKey = `weeks/${year}/${baseName}.${srcExt}`
  const webpKey = `weeks/${year}/${baseName}.webp`
  await putR2Object(originalKey, original, srcExt === 'png' ? 'image/png' : 'image/jpeg')
  await putR2Object(webpKey, webp, 'image/webp')
  console.log(`🖼️  R2: ${originalKey} (${kb(original.byteLength)}) + .webp (${kb(webp.byteLength)})`)
  return {
    originalUrl: weekImageUrl(year, `${baseName}.${srcExt}`),
    webpUrl: weekImageUrl(year, `${baseName}.webp`),
  }
}
