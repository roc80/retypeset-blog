import fs from 'node:fs/promises'
import path from 'node:path'

const IMG_RE = /<img\s[^>]*>/g
const REMOTE_SRC_RE = /\bsrc=(["']?)https?:\/\/[^"'>\s]+\1/

/**
 * Astro's markdown pipeline rebuilds remote <img> tags from a bare snapshot
 * (url/alt only), dropping any loading/decoding attributes added at the
 * remark or rehype stage. This post-processes the built HTML instead: every
 * remote image except the first per page gets loading=lazy decoding=async,
 * so a long photo gallery doesn't block page load while the opening image
 * still qualifies as LCP.
 */
export function lazyRemoteImagesIntegration() {
  return {
    name: 'lazy-remote-images',
    hooks: {
      'astro:build:done': async ({ pages, logger }) => {
        let files = 0
        let deferred = 0

        for (const page of pages) {
          if (!page.pathname) {
            continue
          }
          const file = path.join(path.resolve(), 'dist', page.pathname, 'index.html')
          let html
          try {
            html = await fs.readFile(file, 'utf8')
          }
          catch {
            continue
          }

          let count = 0
          let touched = 0
          html = html.replace(IMG_RE, (tag) => {
            if (!REMOTE_SRC_RE.test(tag)) {
              return tag
            }
            count++
            if (count === 1 || tag.includes('loading=')) {
              return tag
            }
            touched++
            // 去掉结尾的 ">" 或自闭合 "/>"（含斜杠前空白）再追加属性，避免产出畸形 HTML
            return `${tag.replace(/\s*\/?>$/, '')} loading=lazy decoding=async>`
          })

          files++
          deferred += touched
          if (touched > 0) {
            await fs.writeFile(file, html)
          }
        }

        logger.info(`lazy-remote-images: ${deferred} images deferred across ${files} pages`)
      },
    },
  }
}
