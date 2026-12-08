/**
 * Shared webp-compression helpers for week images (single source of truth).
 *
 * 压缩参数在此单源化：generate-week（R2 直传链路）、compress-images（本地批量
 * 压缩 CLI）、upload-week-images（手动迁移 CLI）三处共用同一实现，防参数漂移。
 */

import type { Buffer } from 'node:buffer'
import sharp from 'sharp'

/** 周记图片统一最大宽度（px）；withoutEnlargement 保证小图不被放大 */
export const MAX_IMAGE_WIDTH = 1600

/** webp 质量：png 截图 88，jpg 照片 82（与历史周记口径一致） */
export function webpQualityFor(name: string): number {
  return name.toLowerCase().endsWith('.png') ? 88 : 82
}

/** 压缩为 webp：宽度封顶 MAX_IMAGE_WIDTH、不放大；input 可为文件路径或字节 */
export function compressToWebp(
  input: Buffer | Uint8Array | string,
  { quality }: { quality: number },
): Promise<Buffer> {
  return sharp(input)
    .resize({ width: MAX_IMAGE_WIDTH, withoutEnlargement: true })
    .webp({ quality })
    .toBuffer()
}
