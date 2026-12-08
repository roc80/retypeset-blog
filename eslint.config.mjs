import antfu from '@antfu/eslint-config'

export default antfu(
  {
    typescript: true,
    astro: true,
    unocss: true,
    // 文章/周记正文是内容而非代码：--fix 会破坏 Markdown 里故意的双空格换行等排版
    ignores: ['src/content/**'],
  },
  {
    files: ['worker/**/*.ts'],
    rules: {
      // 独立的 Cloudflare Worker 部署单元，类型由运行时提供，@ts-nocheck 跳过仓库级严格检查
      'ts/ban-ts-comment': 'off',
      // Worker 无文件系统，console 是仅有的日志手段
      'no-console': 'off',
    },
  },
)
