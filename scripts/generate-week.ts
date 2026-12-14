/**
 * Generate a weekly journal (周记) from this week's Telegram messages.
 *
 * 流程: 读 Cloudflare Worker /inbox → 按周窗口过滤 → 直连 Telegram 下载图片
 *      → 每张图上传 R2（原图 + sharp 压缩出的 webp 双对象，正文只引用 webp，见 scripts/lib/r2.ts）
 *      → 经 Claude Code CLI 调智谱 GLM（Anthropic 协议端点 /api/anthropic，走 Coding Plan 套餐额度）生成正文
 *      → 写 src/content/posts/weeks/{年}/{年}-Week{N}.md
 *
 * 幂等: inbox 不再清空（靠 Worker KV 写入时设的 14 天 TTL 自动过期）。窗口内任意时刻生成，
 *      都会过滤出该窗口全部消息；跨窗口消息自动排除，不会混入。同名文件覆盖。
 *
 * 失败语义: 图片上传 R2 失败 → 整次 run 硬失败（不回退写本地、不产出 md）。正文在所有
 *      上传完成后才写出，抛错时上周 md 完好无损；KV 消息 14 天 TTL 内重跑即可恢复。
 *      软跳过会让照片在 TTL 后永久丢失，宁可硬失败重跑。
 *
 * 运行: pnpm tsx scripts/generate-week.ts   (由 .github/workflows/auto-week.yml 周日定时调用)
 *
 * 环境变量:
 *   WORKER_URL / WORKER_SECRET  — 读取并清空 Worker /inbox
 *   TG_BOT_TOKEN                — 直连 Telegram getFile 下载图片（GH Actions runner 在境外，可直连）
 *   R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET
 *                              — Cloudflare R2 上传凭据（详见 scripts/lib/r2.ts 与 AUTO_WEEKLY.md）；
 *                                纯文字周不会触发上传、不校验这些变量
 *   R2_DRY_RUN (可选)           — true 时跳过 R2 PUT 只打日志（本地无凭据验证用）
 *   ANTHROPIC_BASE_URL          — https://open.bigmodel.cn/api/anthropic（智谱 Anthropic 协议端点）
 *   ANTHROPIC_AUTH_TOKEN        — 智谱 Coding Plan 套餐 Key，由 claude CLI 读取（走套餐额度，不按量计费）
 *   GLM_MODEL (可选)            — 传给 claude CLI 的 --model；默认 glm-5.1
 *   WEEK_SPEC (可选)           — 周参数：空=默认（周五起取本周，否则上周）；-N=N 周前；2026-W33=指定 ISO 周
 *                              （本地也可用第 1 个命令行参数传入，优先级高于环境变量）
 *   TZ                          — 由 workflow 设为 Asia/Shanghai，让 dayjs 取北京时间
 *
 * 本周 inbox 为空时不写文件、不提交（避免空周记）。
 * 周记名按真实周次（ISO week）：如 2026-06-28 是第 26 周 → 2026-Week26。
 * 周窗口＝目标周周一 05:00 ～ 次周一 05:00（Asia/Shanghai，前闭后开）：与名义 cron 时刻
 *      （周日 21:00 UTC＝周一 05:00 北京）对齐；周一 00:00–05:00 发的消息归刚结束的那周。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import process from 'node:process'
import dayjs from 'dayjs'
import isoWeek from 'dayjs/plugin/isoWeek'
import { themeConfig } from '../src/config'
import { uploadWeekImagePair } from './lib/r2'

dayjs.extend(isoWeek)

const WEEKS_DIR = 'src/content/posts/weeks'

function requireEnv(key: string): string {
  const value = process.env[key]
  if (!value) {
    console.error(`❌ 缺少环境变量 ${key}`)
    process.exit(1)
  }
  return value
}

const WORKER_URL = requireEnv('WORKER_URL')
const WORKER_SECRET = requireEnv('WORKER_SECRET')
const TG_BOT_TOKEN = requireEnv('TG_BOT_TOKEN')
// claude CLI 自己读 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN 连智谱；这里只做 fail-fast，缺 Key 直接报错
requireEnv('ANTHROPIC_AUTH_TOKEN')
const GLM_MODEL = process.env.GLM_MODEL || 'glm-5.1'
// 周参数：命令行参数优先（本地 `pnpm tsx scripts/generate-week.ts 2026-W33`），其次 WEEK_SPEC 环境变量（CI）
const WEEK_SPEC = process.argv[2] ?? process.env.WEEK_SPEC ?? ''

interface TgPhotoSize {
  file_id: string
  width: number
  height: number
}

interface TgMessage {
  message_id: number
  date: number
  text?: string
  caption?: string
  photo?: TgPhotoSize[]
}

/** 从 Worker 读取本周所有消息（已按时间排序） */
async function fetchInbox(): Promise<TgMessage[]> {
  const res = await fetch(`${WORKER_URL}/inbox`, {
    headers: { Authorization: `Bearer ${WORKER_SECRET}` },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok)
    throw new Error(`读取 inbox 失败: ${res.status} ${await res.text()}`)
  const data = (await res.json()) as { messages?: TgMessage[] }
  return data.messages ?? []
}

/**
 * 取目标周的采集窗口：该周周一 05:00 ～ 次周一 05:00（本地时区，workflow 已设 TZ=Asia/Shanghai），
 * 前闭后开 [start, end)。比 ISO 自然周（周一 00:00 起）右移 5 小时，与名义 cron 时刻
 * （周日 21:00 UTC＝周一 05:00 北京）对齐，让「周日午夜之后、周一 5 点前」发的消息仍归
 * 刚结束的那周。锚点仍取 ISO 周一（startOf('isoWeek')），跨年边界（12 月底 / 1 月初）不受影响。
 */
function weekWindowOf(refDayjs: dayjs.Dayjs): { startSec: number, endSec: number } {
  const start = refDayjs.startOf('isoWeek').hour(5)
  return { startSec: start.unix(), endSec: start.add(7, 'day').unix() }
}

/** 通过 Telegram getFile 下载图片，返回字节 */
async function downloadTgPhoto(fileId: string): Promise<Uint8Array> {
  const metaRes = await fetch(
    `https://api.telegram.org/bot${TG_BOT_TOKEN}/getFile?file_id=${fileId}`,
    { signal: AbortSignal.timeout(30_000) },
  )
  const meta = (await metaRes.json()) as { ok?: boolean, result?: { file_path?: string } }
  if (!meta.ok || !meta.result?.file_path)
    throw new Error(`getFile 失败: ${JSON.stringify(meta)}`)

  const fileRes = await fetch(
    `https://api.telegram.org/file/bot${TG_BOT_TOKEN}/${meta.result.file_path}`,
    // 图片可能较大，放宽到 120s；无超时会让 Actions 挂到 6 小时默认上限
    { signal: AbortSignal.timeout(120_000) },
  )
  if (!fileRes.ok)
    throw new Error(`下载图片失败: ${fileRes.status}`)
  return new Uint8Array(await fileRes.arrayBuffer())
}

/** 经 Claude Code CLI 调智谱 GLM 生成周记正文（流水账风格：不修饰、不升华，严格按消息行文） */
async function generateBody(transcript: string): Promise<string> {
  // —— Prompt 构建（结构化：规则用数组维护，追加新要求只需往 rules 里加一条，编号自动续上）——

  // 输入格式说明
  const inputFormat
    = '你帮我写个人周记。我会把你本周在 Telegram 里记下的碎片逐条发给你，'
      + '每条格式为：「MM-DD HH:mm」 内容；内容可能是纯文字、[图片N] 占位，或 [图片N] 后跟一句该图片的文字说明。'
      + '我发的文字和图片是交叉出现的，一段文字和它附近的图片通常相互关联。'

  // 规则列表（数组顺序即正文里的编号顺序）
  const rules = [
    '严格记流水账：忠于我给的内容，按时间顺序写成通顺的日记，不要添加修饰、感悟、总结或升华，不要"润色"，不要编造我没提到的事。',
    '行首的「MM-DD HH:mm」只用于排序和判断是否换天——正文里绝对不要出现具体几点几分（如 00:36、11:53），也不要写出日期或重复消息发送时间。[...]',
    '图片占位 `[图片N]` 必须逐字原样保留：方括号、"图片"、序号 N 都不变，不要改名、删除、合并，更不要改写成 `[image-...]` 或任何别的形式；序�[...]',
    '严格按消息顺序交叉排版文字与图片：每段文字和它前后相邻的 `[图片N]` 要保持在消息流里的相对位置（图片与紧邻的文字相互关联），绝不能[...]',
    '把零碎句子组织成连贯、可读的段落，平铺直叙，不要逐条罗列时间戳；合并段落时 `[图片N]` 必须留在对应文字原本的位置，不能因排版而被挪[...]',
    '不要自行添加任何小标题。',
    '不同日期（按行首 MM-DD 判断）的内容之间，用单独一行的水平分割线 `---` 隔开；同一天的内容连续写、不要加分割线。`---` 必须独占一行、前��[...]',
    '只输出纯净的 Markdown 正文：不要使用代码块（```）、行内代码、HTML 标签或 HTML 实体。',
    '正文里出现的英文冒号 ":" 一律替换为中文冒号 "："。',
    '严格检查并纠正中文错别字与英文拼写错误（包括我消息里的笔误），但不要改变原意。',
  ]

  const systemContent = [
    inputFormat,
    '',
    '要求：',
    ...rules.map((rule, i) => `${i + 1}. ${rule}`),
    '',
  ].join('\n')

  // 重试：套餐限流（429）/ 网络抖动等瞬时故障退避重跑；思考型模型响应慢，单次 CLI 调用放宽到 10 分钟。
  const MAX_RETRIES = 3
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      // 指令与消息合并后经 stdin 传给 claude -p（避开多行参数过 shell 的转义问题）
      const raw = requestClaude(`${systemContent}\n本周消息记录：\n\n${transcript}`)
      return raw
        .trim()
        .replace(/^```(?:markdown|md)?\s*/i, '')
        .replace(/\s*```$/, '')
        .trim()
    }
    catch (error) {
      if (attempt === MAX_RETRIES || !isRetryable(error))
        throw error
      const backoffMs = 5000 * 2 ** (attempt - 1) // 5s, 10s
      console.warn(`⚠️  GLM 第 ${attempt}/${MAX_RETRIES} 次失败，${backoffMs / 1000}s 后重试：${(error as Error).message}`)
      await new Promise(resolve => setTimeout(resolve, backoffMs))
    }
  }
  // 仅在 MAX_RETRIES 被调到 0 时理论可达，兜底
  throw new Error('GLM 调用重试次数耗尽')
}

/**
 * 单次调用 Claude Code CLI（无头模式 claude -p）生成文本。
 * 为什么绕道 CLI 而不 fetch 直连：标准 API /api/paas/v4/chat/completions 是按量计费通道（已 429）；
 * Coding Plan 套餐只认 Anthropic 协议端点 /api/anthropic + 官方指定工具，Claude Code 正是指定工具，
 * 走它才消耗套餐额度。端点与密钥经 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN 传给子进程（默认继承本进程环境）。
 */
function requestClaude(prompt: string): string {
  const run = spawnSync(
    'claude',
    ['-p', '--model', GLM_MODEL, '--output-format', 'text'],
    {
      input: prompt, // 长文本走 stdin，避开命令行参数的 shell 转义问题
      encoding: 'utf8',
      shell: true, // 兼容 Windows 本地（claude.cmd）与 CI（claude）
      timeout: 600_000, // 思考型模型慢，单次上限 10 分钟
      maxBuffer: 16 * 1024 * 1024,
    },
  )
  if (run.error)
    throw new Error(`无法启动 claude CLI（先 npm install -g @anthropic-ai/claude-code）: ${run.error.message}`)
  const text = (run.stdout ?? '').trim()
  if (run.status !== 0 || !text) {
    // 标 status=500 让上层 isRetryable 判定可重试：套餐限流/网络抖动重跑往往就过了
    const err = new Error(`claude CLI 失败(exit=${run.status}): ${(run.stderr || '').trim() || '无输出'}`) as Error & { status?: number }
    err.status = 500
    throw err
  }
  return text
}

/** 判断错误是否值得重试：网络层失败（fetch failed / 超时 / 连接重置）或 HTTP 5xx / 429。 */
function isRetryable(error: unknown): boolean {
  const status = (error as { status?: number })?.status
  if (typeof status === 'number')
    return status === 429 || status >= 500
  if (error instanceof Error) {
    const code
      = (error as { cause?: { code?: string } }).cause?.code
        ?? (error as { code?: string }).code
    if (typeof code === 'string' && /TIMEOUT|RESET|REFUSED|UNREACHABLE|EAI_AGAIN|EPIPE/.test(code))
      return true
    return error.message.includes('fetch failed')
  }
  return false
}

/**
 * 确定性清洗 GLM 生成的正文，使其通过 MarkdownLint 校验：
 * 1. 规范水平分割线：所有 `---`/`***`/`___` 归一为 `---`，并强制前后各空一行
 *    （否则「文字\n---」会被解析成 Setext 二级标题，分割线被吃掉、文字变标题）；
 * 2. 去除每行行尾空白（MD009）；
 * 3. 合并连续空行为单个（MD012）；
 * 4. 去掉正文首尾多余空行与首尾多余的 `---`，保证以单个换行结尾（MD047）。
 * 只作用于正文 body，不含 frontmatter。
 */
function cleanMarkdown(body: string): string {
  const isHr = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/
  const lines = body.replace(/\r\n/g, '\n').split('\n')

  // 行尾去空白；水平线归一为 ---
  const normalized = lines.map(line => (isHr.test(line) ? '---' : line.replace(/[ \t]+$/, '')))

  // 确保每条 --- 前后都有空行，同时合并连续空行
  const spaced: string[] = []
  for (const line of normalized) {
    if (line === '---') {
      if (spaced[spaced.length - 1] !== '')
        spaced.push('')
      spaced.push('---')
      spaced.push('')
    }
    else {
      if (line === '' && spaced[spaced.length - 1] === '')
        continue
      spaced.push(line)
    }
  }

  const trimBlanks = (arr: string[]): string[] => {
    while (arr.length && arr[0] === '')
      arr.shift()
    while (arr.length && arr[arr.length - 1] === '')
      arr.pop()
    return arr
  }

  let cleaned = trimBlanks(spaced)
  // 分割线只用于天与天之间，首尾不应出现单独的 ---
  if (cleaned[0] === '---')
    cleaned = trimBlanks(cleaned.slice(1))
  if (cleaned[cleaned.length - 1] === '---')
    cleaned = trimBlanks(cleaned.slice(0, -1))

  return `${cleaned.join('\n')}\n`
}

/**
 * 对生成的 md 文件先跑 markdownlint-cli2 --fix 自动修复可修复的规则，再校验一次。
 * node_modules/.bin 注入 PATH 以兼容本地与 CI；返回是否通过及残留输出。
 */
function markdownlintFile(filePath: string): { ok: boolean, output: string } {
  const binDir = join(process.cwd(), 'node_modules', '.bin')
  const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` }
  const run = (args: string[]) =>
    spawnSync('markdownlint-cli2', args, { env, shell: true, encoding: 'utf8' })

  // 1. 自动修复（行尾空白、连续空行、分割线风格、文件结尾换行等）
  run(['--fix', filePath])
  // 2. 校验，确认是否仍有 markdownlint 无法自动修复的残留问题
  const verify = run([filePath])
  const output = `${verify.stdout || ''}${verify.stderr || ''}`.trim()
  return { ok: verify.status === 0, output }
}

/**
 * 计算目标文件名与路径：周记名用真实周次（ISO week），如 2026-06-28 → 2026-Week26。
 *  isoWeekYear 与 isoWeek 配套使用，跨年边界（12 月底 / 1 月初）也正确。
 */
function resolveTarget(refDayjs: dayjs.Dayjs): { fullPath: string, title: string, abbrlink: string } {
  const isoYear = refDayjs.isoWeekYear()
  const isoWeekNum = refDayjs.isoWeek()
  const yearStr = String(isoYear)
  const weeksDir = join(WEEKS_DIR, yearStr)
  if (!existsSync(weeksDir))
    mkdirSync(weeksDir, { recursive: true })

  const title = `${yearStr}-Week${isoWeekNum}`
  const abbrlink = title.toLowerCase().replace(/\s+/g, '-')
  return { fullPath: join(weeksDir, `${title}.md`), title, abbrlink }
}

/**
 * 由 ISO 年 + 周号取该周内的一天（用于定位目标周）。
 * 锚定 1 月 4 日（ISO 8601 保证它恒在第 1 周）：isoWeek 的 setter 是按 7 天平移、保持星期几不变，
 * 拿「今天」当锚点会在跨年边界错位（如 12-31 的 isoWeek 可能已是次年的 W01）。
 * 回验 isoWeekYear/isoWeek 防 W53 溢出（52 周的年份给 53 会滑到下一年 W01）与 W0 之类非法值。
 */
function dayOfIsoWeek(year: number, week: number): dayjs.Dayjs {
  const ref = dayjs(`${year}-01-04`).isoWeek(week)
  if (ref.isoWeekYear() !== year || ref.isoWeek() !== week) {
    const maxWeek = dayjs(`${year}-12-28`).isoWeek() // 12-28 恒在该年最后一个 ISO 周
    throw new Error(`❌ ${year} 年不存在 ISO 第 ${week} 周（该年共 ${maxWeek} 周）`)
  }
  return ref
}

/**
 * 解析周参数为目标周的参考日：
 * 空 → 默认逻辑（周五/六/日取本周，其余取上周，与周日 cron 一致）；
 * -N → 从现在回退 N 周；YYYY-Www → 指定 ISO 周（如 2026-W33）。
 */
function resolveTargetRef(spec: string): dayjs.Dayjs {
  const now = dayjs()
  if (!spec) {
    const dow = now.day() // Sunday=0, Monday=1, ..., Saturday=6
    const isoDay = dow === 0 ? 7 : dow // ISO weekday: Monday=1 ... Sunday=7
    return isoDay >= 5 ? now : now.subtract(7, 'day') // Fri(5), Sat(6), Sun(7) 取本周
  }
  if (/^-\d+$/.test(spec))
    return now.subtract(Number.parseInt(spec, 10) * 7, 'day')
  const m = /^(\d{4})-W(\d{1,2})$/.exec(spec)
  if (!m)
    throw new Error(`❌ 无效周参数: "${spec}"（支持 -1 / 2026-W33 两种格式）`)
  return dayOfIsoWeek(Number(m[1]), Number(m[2]))
}

async function main(): Promise<void> {
  // 决定目标周：WEEK_SPEC 为空走默认（与周日 cron 一致）；否则按 -N / YYYY-Www
  const targetRef = resolveTargetRef(WEEK_SPEC)
  const targetLabel = `${targetRef.isoWeekYear()}-W${String(targetRef.isoWeek()).padStart(2, '0')}`
  const { startSec, endSec } = weekWindowOf(targetRef)
  const windowLabel = `${dayjs.unix(startSec).format('MM-DD HH:mm')} ~ ${dayjs.unix(endSec).format('MM-DD HH:mm')}`
  console.log(`🎯 目标周: ${targetLabel}${WEEK_SPEC ? ` (周参数=${WEEK_SPEC})` : '（默认）'}（窗口 ${windowLabel}）`)

  // 1. 读取消息并按周窗口过滤（inbox 不清空，跨窗口消息自动排除，保证幂等）
  const all = await fetchInbox()
  const messages = all.filter(msg => msg.date >= startSec && msg.date < endSec)
  if (messages.length === 0) {
    console.log(`ℹ️  目标周 (${targetLabel}) inbox 为空（历史消息 ${all.length} 条），跳过生成。`)
    return
  }
  console.log(`📩 读取到 ${all.length} 条消息，目标周 (${targetLabel}) 占 ${messages.length} 条`)

  // 2. 算目标文件（周记名 = 真实周次）；R2 上的图片年份目录与之保持一致
  const year = String(targetRef.isoWeekYear())
  const { fullPath, title, abbrlink } = resolveTarget(targetRef)

  // 3. 下载图片并直传 R2 + 拼接 transcript
  let imgIndex = 0
  const imageMap = new Map<number, { path: string, stamp: string }>() // 图片序号 -> {webp URL, 发送时刻时间戳}
  const lines: string[] = []

  for (const msg of messages) {
    const when = dayjs.unix(msg.date).format('MM-DD HH:mm')
    const text = (msg.text ?? msg.caption ?? '').trim()

    if (msg.photo && msg.photo.length > 0) {
      const largest = msg.photo[msg.photo.length - 1] // photo 数组按尺寸升序，取最大
      const n = imgIndex + 1
      // 下载原图失败 → 软跳过（保留文字）；上传 R2 失败 → 硬失败（见文件头"失败语义"）
      let bytes: Uint8Array
      try {
        bytes = await downloadTgPhoto(largest.file_id)
      }
      catch (error) {
        console.error(`⚠️  图片${n}下载失败，跳过: ${(error as Error).message}`)
        if (text)
          lines.push(`「${when}」 ${text}`) // 图片挂了也保留文字
        continue
      }
      // 发送时刻时间戳：对象名用它(+ message_id 防同秒碰撞)，图片 alt 也用它命名（替代「图片N」）
      const stamp = dayjs.unix(msg.date).format('YYYYMMDD-HHmmss')
      const { webpUrl } = await uploadWeekImagePair(year, `${stamp}-${msg.message_id}`, bytes)
      imgIndex = n
      imageMap.set(n, { path: webpUrl, stamp })
      lines.push(`「${when}」 [图片${n}]${text ? ` ${text}` : ''}`)
      console.log(`🖼️  图片${n} 已上传 R2 -> ${webpUrl}`)
    }
    else if (text) {
      lines.push(`「${when}」 ${text}`)
    }
  }

  if (lines.length === 0) {
    console.log('ℹ️  没有可用的文字/图片内容，跳过生成。')
    return
  }

  // 4. 调 GLM 生成正文
  console.log('🤖 调用 GLM 生成周记…')
  let body = await generateBody(lines.join('\n'))

  // 5. 后处理: [图片N] -> ![](...)；未被引用的图片追加到文末
  const referenced = new Set<number>()
  body = body.replace(/\[图\s*(?:片\s*)?(\d+)\]/g, (_match, n: string) => {
    const idx = Number.parseInt(n, 10)
    const img = imageMap.get(idx)
    if (img) {
      referenced.add(idx)
      return `![${img.stamp}](${img.path})` // 图片名用发送时刻时间戳，不用「图片N」
    }
    return '' // 引用了不存在的图片，移除占位
  })
  const unreferenced = [...imageMap.entries()].filter(([i]) => !referenced.has(i))
  if (unreferenced.length > 0)
    body += `\n\n${unreferenced.map(([, img]) => `![${img.stamp}](${img.path})`).join('\n')}`

  // 6. 清洗正文（分割线前后空行 / 去行尾空白 / 合并空行）使其通过 MarkdownLint
  body = cleanMarkdown(body)

  // 7. 写文件：frontmatter 与正文之间空一行，正文由 cleanMarkdown 保证以单个换行结尾
  // 同周重跑（如 /genweek -1 改错字）时保留原 pubDate，避免文章日期漂移影响 feed/归档排序
  let pubDate = dayjs().format('YYYY-MM-DD HH:mm:ss')
  if (existsSync(fullPath)) {
    const previous = readFileSync(fullPath, 'utf8').match(/^pubDate: (.+)$/m)
    if (previous)
      pubDate = previous[1].trim()
  }
  const content = `---\ntitle: ${title}\npubDate: ${pubDate}\ndescription: ''\nupdated: ''\ntags:\n  - 周记\ndraft: false\npin: 0\ntoc: ${themeConfig.global.toc}\nlang: ''\nabbrlink: '${abbrlink}'\n---\n\n${body}`
  writeFileSync(fullPath, content)

  // 8. MarkdownLint 自动修复 + 校验（通过 .markdownlint.json 规则；MD013 行长度已关，适配中文长段）
  const { ok, output } = markdownlintFile(fullPath)
  if (ok)
    console.log(`✅ MarkdownLint 校验通过: ${fullPath}`)
  else
    console.warn(`⚠️  MarkdownLint 仍有无法自动修复的问题，请人工检查 ${fullPath}:\n${output}`)

  console.log(`✅ 周记已生成: ${fullPath} (abbrlink=${abbrlink})`)

  // 注：inbox 不再清空（不再调用 DELETE /inbox）。消息靠 Worker KV 写入时的 14 天 TTL 自动过期，
  // 本周内任意时刻重跑都会按 ISO 周过滤出本周完整消息（同周同名文件覆盖，幂等）；失败重跑也安全，
  // 因为消息从不主动删除。跨周后旧消息在 14 天 内会被 TTL 清掉，或被本周过滤排除、不混入。
}

main().catch((error) => {
  console.error('❌ 生成失败:', error)
  process.exit(1)
})
