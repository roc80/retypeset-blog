import mdx from '@astrojs/mdx'
import partytown from '@astrojs/partytown'
import sitemap from '@astrojs/sitemap'
import Compress from 'astro-compress'
import pagefind from 'astro-pagefind'
import { defineConfig } from 'astro/config'
import rehypeKatex from 'rehype-katex'
import rehypeMermaid from 'rehype-mermaid'
import rehypeSlug from 'rehype-slug'
import remarkDirective from 'remark-directive'
import remarkMath from 'remark-math'
import UnoCSS from 'unocss/astro'
import { base, defaultLocale, themeConfig } from './src/config'
import { langMap } from './src/i18n/config'
import { rehypeCodeCopyButton } from './src/plugins/rehype-code-copy-button.mjs'
import { rehypeExternalLinks } from './src/plugins/rehype-external-links.mjs'
import { rehypeHeadingAnchor } from './src/plugins/rehype-heading-anchor.mjs'
import { lazyRemoteImagesIntegration } from './src/plugins/lazy-remote-images-integration.mjs'
import { rehypeImageProcessor } from './src/plugins/rehype-image-processor.mjs'
import { remarkContainerDirectives } from './src/plugins/remark-container-directives.mjs'
import { remarkLeafDirectives } from './src/plugins/remark-leaf-directives.mjs'
import { remarkReadingTime } from './src/plugins/remark-reading-time.mjs'

const { url: site } = themeConfig.site
const { imageHostURL } = themeConfig.preload ?? {}
// 注意：不要给 image 配置加 remotePatterns（如 [{ protocol: 'https' }]）。
// 被"授权"的 markdown 远程图片会在构建时被构建机全量下载（inferSize 尺寸探测 + webp 优化），
// CI 是海外机器，拉取 img.rocli.cn 会直接失败，报错被 Astro 吞成 "Failed to parse image reference"。
// 不授权时远程图片按原样输出 <img src="https://...">，由浏览器直接访问 CDN。
const imageConfig = imageHostURL
  ? { image: { domains: [imageHostURL] } }
  : {}

// Check if running in dev build mode (skip image compression)
const isDevBuild = process.env.SKIP_COMPRESS === 'true' || process.argv.includes('--skip-compress')

// Create compress integration conditionally
const compressIntegration = isDevBuild
  ? []
  : [
      Compress({
        CSS: true,
        HTML: true,
        Image: true,
        JavaScript: true,
        SVG: false,
      }),
    ]

export default defineConfig({
  site,
  base,
  trailingSlash: 'always', // Not recommended to change
  prefetch: {
    prefetchAll: true,
    defaultStrategy: 'viewport', // hover, tap, viewport, load
  },
  ...imageConfig,
  i18n: {
    locales: Object.entries(langMap).map(([path, codes]) => ({
      path,
      codes: codes as [string, ...string[]],
    })),
    defaultLocale,
  },
  integrations: [
    UnoCSS({
      injectReset: true,
    }),
    mdx(),
    partytown({
      config: {
        forward: ['dataLayer.push', 'gtag'],
      },
    }),
    sitemap(),
    ...compressIntegration,
    pagefind(),
    lazyRemoteImagesIntegration(),
  ],
  markdown: {
    remarkPlugins: [
      remarkDirective,
      remarkMath,
      remarkContainerDirectives,
      remarkLeafDirectives,
      remarkReadingTime,
    ],
    rehypePlugins: [
      rehypeKatex,
      [rehypeMermaid, { strategy: 'pre-mermaid' }],
      rehypeSlug,
      rehypeHeadingAnchor,
      rehypeImageProcessor,
      rehypeExternalLinks,
      rehypeCodeCopyButton,
    ],
    syntaxHighlight: {
      type: 'shiki',
      excludeLangs: ['mermaid'],
    },
    shikiConfig: {
      // Available themes: https://shiki.style/themes
      themes: {
        light: 'github-light',
        dark: 'github-dark',
      },
    },
  },
  vite: {
    plugins: [
      {
        name: 'prefix-font-urls-with-base',
        transform(code, id) {
          if (!id.endsWith('src/styles/font.css')) {
            return null
          }

          return code.replace(/url\("\/fonts\//g, `url("${base}/fonts/`)
        },
      },
    ],
  },
  devToolbar: {
    enabled: false,
  },
  // For local development
  server: {
    headers: {
      'Access-Control-Allow-Origin': 'https://giscus.app',
    },
  },
})
