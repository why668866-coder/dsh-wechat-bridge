// DSH「通到微信」· 宿主半边
//
// 做四件事：
//   1. 微信 → DSH：Python 桥接把新消息 POST 到 /dsh-wechat-bridge/receive，
//      我们把它喂进绑定好的那间会话（agent.followup），让它照常开一轮。
//   2. DSH → 微信：伙伴说完一整轮，把最后一句压进队列，
//      Python 桥接每两秒来 /outbox 取一次，用 UI 自动化发出去。
//   3. 管 Python 那半的命：建 venv、装依赖、起停进程、收日志。
//   4. 什么也不碰微信协议 —— 收是读本地库，发是驱动窗口，都在 Python 那半。
//
// ⚠ 安全默认：总开关 = 关、试运行 = 开 —— 不手动打开，一句都不会真的发到微信。

import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { 描述图片们 } from './vision.js'
import { 造查询器, 一行消息, 一段统计, 取消息 } from './history.js'

export const name = 'wechat-bridge'

/** 宿主得给：tools（挂微信工具）、webServer（路由 + 自己的地址）、agents（followup）、sessions / sessionTitle（挑会话）。 */
export const inject = ['agents', 'sessions', 'sessionTitle', 'webServer', 'workspaceRegistry', 'timer', 'tools']

// ---------- 常量 ----------

const 插件根 = dirname(dirname(fileURLToPath(import.meta.url)))
const 桥脚本 = join(插件根, 'bridge', 'wechat_bridge.py')
const 目录 = process.env.DSH_HOME || join(homedir(), '.dsh')
const 配置文件 = join(目录, 'wechat-bridge-config.json')
const 虚拟环境 = join(目录, 'wechat-bridge-venv')
const 路由前缀 = '/dsh-wechat-bridge'
/** 插件版本：从 package.json 读，免得跟写死的那份对不上。 */
const 插件版本 = (() => {
  try {
    // 用记事本之类的存过会带 BOM，JSON.parse 见到 BOM 直接抛错，先剥掉
    const 原文 = String(readFileSync(join(插件根, 'package.json'), 'utf8')).replace(/^\uFEFF/, '')
    return String(JSON.parse(原文).version || '0.0.0')
  } catch (error) {
    return '0.0.0'
  }
})()
const 日志上限 = 80
const 进程日志上限 = 200
/** 被微信叫醒之后，多久以内这一轮才算「该发回微信」的。 */
const 唤醒窗口 = 10 * 60 * 1000
const 依赖包 = 'wechatauto-replica'
/**
 * wechatauto-replica 声明了 winsdk，但它只发源码包（要 Rust + VS 工具链才能编译），
 * 而桥接根本用不到它 —— 所以跳过它，只装真正需要的这几个。
 */
const 核心依赖 = ['uiautomation', 'pywin32', 'pyperclip', 'Pillow', 'psutil', 'colorama', 'cryptography', 'numpy']

const 默认配置 = {
  总开关: false,
  试运行: true,
  默认会话: '',
  绑定: [],
  令牌: '',
  解释器: '',
  /** 看图：微信里发来的图片 / 表情包，先让视觉模型看一遍 */
  看图: true,
  视觉密钥: '',
  视觉模型: 'deepseek-flash',
  视觉地址: 'https://api.deepseek.com',
  视觉备用密钥: '',
  视觉备用模型: 'glm-4v-flash',
  视觉备用地址: 'https://open.bigmodel.cn/api/paas/v4',
  /** 群消息进 DSH 时，往前带几条上下文（0 = 不带） */
  群上下文条数: 6,
  /** 群里的称呼：正文里出现这些词就算在叫伙伴（留空 = 只有主人说话才进） */
  群称呼: [],
  /** 收到语音时，借微信自己的「右键 → 语音转文字」把话取出来（要点一下鼠标，会短暂占用微信窗口） */
  语音转文字: true,
  /** 把群聊记成日记（按天一个文件） */
  日记: true,
  日记目录: '',
  /** 这些 wxid 算主人：只认 id，不认名字（名字谁都能改） */
  主人: [],
  /** 主人的微信显示名 —— 主动搭话要发私聊时用它 */
  主人显示名: '',
  /** 这些名字（会话名或发送者昵称）不回复、也不读 */
  屏蔽: ['微信运动', '微信团队', '微信支付', '服务通知', '订阅号消息', '折叠的群聊'],
  /** 同一个群两条回复之间至少隔几秒（0 = 不限） */
  群回复间隔秒: 30,
  /** 同一个群每小时最多接几次（0 = 不限） */
  群每小时上限: 6,
  /** 只有主人能让它动电脑；外人只能聊天（工具会被硬拦） */
  外人只能聊天: true,
  /** 入站白名单：空 = 谁都能发进来；填了只有名单里的人能触发一轮（主人永远放行） */
  入站白名单: [],
  /**
   * 联系人名单：人和群共用一个表。
   * 每项 { 名字, 指示词, 继续 }
   *   名字   = 微信里显示的人名 / 群名（只给名字，发消息时用微信搜索框直接找）
   *   指示词 = 给这个人 / 群聊天时的人设；单向发消息时不用
   *   继续   = 这间会话的「继续对话」开关；关掉就不再多说一句
   * 只有名单里的人说话才进 DSH，别的一律忽略（名单空 = 全忽略）。
   */
  名单: [],
  /** 用量折算成钱：元 / 百万 tokens（默认按 DeepSeek 官方价，设置里能改） */
  价_缓存读: 0.025,
  价_输入: 3,
  价_输出: 6,
}

// ---------- 小工具 ----------

const 空轮 = () => ({ 轮号: -1, 文本: '', 图: [], 来源: '' })

const 掐短 = (s, n = 60) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

const 会话键 = (id) => String(id == null ? '' : id).trim().replace(/^session-/, '')

const 环形 = (arr, 上限) => {
  if (arr.length > 上限) arr.splice(0, arr.length - 上限)
  return arr
}

const 时间戳 = () => new Date().toLocaleTimeString('zh-CN', { hour12: false })

const 串们 = (v) => {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean)
  return String(v == null ? '' : v)
    .split(/[,，\n]/)
    .map((x) => x.trim())
    .filter(Boolean)
}

export function apply(ctx) {
  const 日志 = []
  const log写 = (t) => {
    日志.push(`[${时间戳()}] ${String(t)}`)
    环形(日志, 日志上限)
    try {
      ctx.logger?.info(`wechat-bridge: ${String(t)}`)
    } catch (error) {}
    try {
      appendFileSync(join(目录, 'wechat-bridge-host.log'), `[${时间戳()}] ${String(t)}\n`)
    } catch (error) {}
  }

  // 日志一行行来：读不到目录的时候两行互灌会炸栈（appendFileSync 抛错 → 记账 → 再抛）
  let 在写日志 = false
  const 记账 = (t) => {
    if (在写日志) return
    在写日志 = true
    try {
      log写(t)
    } finally {
      在写日志 = false
    }
  }

  // ---------- 配置 ----------

  /** 价格这类数字：非法 / 负数就回默认 */
  const 数 = (v, 默认) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : 默认
  }

  const 归一化 = (o) => {
    const 原 = o && typeof o === 'object' ? o : {}
    const 绑定 = Array.isArray(原.绑定)
      ? 原.绑定
          .filter((x) => x && x.聊天 && x.会话)
          .map((x) => ({ 聊天: String(x.聊天).trim(), 会话: String(x.会话).trim() }))
      : []
    const 按聊天 = new Map()
    for (const b of 绑定) 按聊天.set(b.聊天, b)
    // 名单：人和群一张表，名字去重（后出现的指示词覆盖前面的）
    const 名单表 = new Map()
    for (const x of Array.isArray(原.名单) ? 原.名单 : []) {
      if (!x || typeof x !== 'object') continue
      const 名字 = String(x.名字 || x.name || '').trim()
      if (!名字) continue
      名单表.set(名字, {
        名字,
        指示词: String(x.指示词 == null ? x.prompt || '' : x.指示词).trim(),
        继续: x.继续 !== false && x.continue !== false,
        会话: String(x.会话 || x.session || '').trim(),
      })
    }
    return {
      总开关: 原.总开关 === true,
      试运行: 原.试运行 !== false,
      默认会话: String(原.默认会话 || '').trim(),
      绑定: [...按聊天.values()],
      令牌: String(原.令牌 || ''),
      解释器: String(原.解释器 || '').trim(),
      看图: 原.看图 !== false,
      视觉密钥: String(原.视觉密钥 || '').trim(),
      视觉模型: String(原.视觉模型 || 'deepseek-flash').trim() || 'deepseek-flash',
      视觉地址: String(原.视觉地址 || 'https://api.deepseek.com').trim().replace(/\/+$/, ''),
      视觉备用密钥: String(原.视觉备用密钥 || '').trim(),
      视觉备用模型: String(原.视觉备用模型 || 'glm-4v-flash').trim() || 'glm-4v-flash',
      视觉备用地址: String(原.视觉备用地址 || 'https://open.bigmodel.cn/api/paas/v4')
        .trim()
        .replace(/\/+$/, ''),
      群上下文条数:
        原.群上下文条数 == null ? 6 : Math.max(0, Math.min(50, Number(原.群上下文条数) || 0)),
      群称呼: 原.群称呼 == null ? [] : 串们(原.群称呼),
      语音转文字: 原.语音转文字 !== false,
      日记: 原.日记 !== false,
      日记目录: String(原.日记目录 || '').trim(),
      主人: 串们(原.主人),
      屏蔽: 原.屏蔽 == null ? [...默认配置.屏蔽] : 串们(原.屏蔽),
      群回复间隔秒: 原.群回复间隔秒 == null ? 30 : Math.max(0, Number(原.群回复间隔秒) || 0),
      群每小时上限: 原.群每小时上限 == null ? 6 : Math.max(0, Number(原.群每小时上限) || 0),
      外人只能聊天: 原.外人只能聊天 !== false,
      入站白名单: 串们(原.入站白名单),
      名单: [...名单表.values()],
      价_缓存读: 数(原.价_缓存读, 默认配置.价_缓存读),
      价_输入: 数(原.价_输入, 默认配置.价_输入),
      价_输出: 数(原.价_输出, 默认配置.价_输出),
    }
  }

  const 读配置 = () => {
    try {
      return 归一化(JSON.parse(readFileSync(配置文件, 'utf8').replace(/^\uFEFF/, '')))
    } catch (error) {
      return 归一化(默认配置)
    }
  }

  const 写配置 = (c) => {
    try {
      mkdirSync(目录, { recursive: true })
      writeFileSync(配置文件, JSON.stringify(c, null, 2), 'utf8')
      return true
    } catch (error) {
      记账(`配置写不进去：${String((error && error.message) || error)}`)
      return false
    }
  }

  // ---------- 用量账本：微信里谁花掉了多少 token ----------

  const 用量文件 = join(目录, 'wechat-bridge-usage.json')

  const 读用量 = () => {
    try {
      const o = JSON.parse(readFileSync(用量文件, 'utf8').replace(/^\uFEFF/, ''))
      if (o && typeof o === 'object' && o.users && typeof o.users === 'object') return o
    } catch (error) {}
    return { users: {} }
  }

  const 写用量 = (u) => {
    try {
      mkdirSync(目录, { recursive: true })
      writeFileSync(用量文件, JSON.stringify(u, null, 2), 'utf8')
      return true
    } catch (error) {
      return false
    }
  }

  const 今天键 = () => {
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }

  const 空格桶 = (u) => ({
    input: Number(u && u.input) || 0,
    output: Number(u && u.output) || 0,
    cacheRead: Number(u && u.cacheRead) || 0,
    turns: Number(u && u.turns) || 0,
  })

  const 加桶 = (a, b) => ({
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    turns: a.turns + b.turns,
  })

  /** 把一条 usage 记到某人头上 */
  const 记用量 = (谁id, 谁名, usage) => {
    if (!usage) return
    const 本 = {
      input: Number(usage.inputTokens) || 0,
      output: Number(usage.outputTokens) || 0,
      cacheRead: Number(usage.cacheReadTokens) || 0,
      turns: 1,
    }
    if (!本.input && !本.output && !本.cacheRead) return
    const 账 = 读用量()
    const 人键 = String(谁id || 谁名 || 'local')
    const 人 = 账.users[人键] || { name: 谁名 || '本地', input: 0, output: 0, cacheRead: 0, turns: 0, days: {} }
    人.name = 谁名 || 人.name
    const 总 = 加桶(空格桶(人), 本)
    人.input = 总.input
    人.output = 总.output
    人.cacheRead = 总.cacheRead
    人.turns = 总.turns
    人.last = Date.now()
    人.days = 人.days && typeof 人.days === 'object' ? 人.days : {}
    const 日键 = 今天键()
    人.days[日键] = 加桶(空格桶(人.days[日键]), 本)
    const 日们 = Object.keys(人.days).sort()
    while (日们.length > 60) delete 人.days[日们.shift()]
    账.users[人键] = 人
    写用量(账)
  }

  const 算钱 = (配置, u) => {
    const 百万 = 1e6
    return (
      (u.input / 百万) * 配置.价_输入 +
      (u.output / 百万) * 配置.价_输出 +
      (u.cacheRead / 百万) * 配置.价_缓存读
    )
  }

  const 多少钱 = (元) => {
    if (!元) return '¥0'
    return 元 < 0.01 ? '¥' + 元.toFixed(4) : '¥' + 元.toFixed(2)
  }

  const 多少数 = (n) => {
    if (n >= 1e8) return (n / 1e8).toFixed(2) + ' 亿'
    if (n >= 1e4) return (n / 1e4).toFixed(2) + ' 万'
    return String(n)
  }

  /** 谁在问就回谁的账；主人问的时候额外带一行总计 */
  const 用量报告 = (配置, 谁id, 谁名, 全体) => {
    const 账 = 读用量()
    const 人 = 账.users[String(谁id || '')] || 账.users[String(谁名 || '')] || null
    const 行 = []
    if (人) {
      const 总 = 空格桶(人)
      const 日 = 空格桶(人.days && 人.days[今天键()])
      const 名 = 人.name || 谁名 || '你'
      行.push(`${名}：累计 ${总.turns} 轮`)
      行.push(`输入 ${多少数(总.input)} / 输出 ${多少数(总.output)} / 缓存读 ${多少数(总.cacheRead)}`)
      行.push(`约 ${多少钱(算钱(配置, 总))}`)
      if (日.turns) 行.push(`今天 ${日.turns} 轮，约 ${多少钱(算钱(配置, 日))}`)
    } else {
      行.push(`${谁名 || '你'}：还没有记录`)
    }
    if (全体) {
      let 合 = { input: 0, output: 0, cacheRead: 0, turns: 0 }
      for (const k of Object.keys(账.users)) 合 = 加桶(合, 空格桶(账.users[k]))
      行.push(`全部 ${合.turns} 轮，约 ${多少钱(算钱(配置, 合))}`)
    }
    return 行.join('\n')
  }

  // ---------- 会话 ----------

  const 会话清单 = () => {
    const 出 = []
    try {
      const 归档 = new Set()
      try {
        const 登记 = ctx.workspaceRegistry || ctx.get('workspaceRegistry')
        for (const x of (登记 && 登记.archivedSessionIds) || []) 归档.add(String(x))
      } catch (error) {}
      const 会话服务 = ctx.get('sessions')
      const 标题服务 = ctx.get('sessionTitle')
      if (会话服务 && typeof 会话服务.list === 'function') {
        for (const s of 会话服务.list()) {
          if (归档.has(String(s.id))) continue
          let 标题 = ''
          try {
            const 快照 = 标题服务 && typeof 标题服务.get === 'function' ? 标题服务.get(s) : undefined
            标题 = 快照 && 快照.title ? String(快照.title) : ''
          } catch (error) {}
          出.push({ id: String(s.id), 标题 })
        }
      }
    } catch (error) {}
    return 出
  }

  /**
   * 给新建的会话挑一个工作目录。
   *
   * 会话头里的 cwd 得是真存在的绝对路径，不然工作区挂不上、会话列表里也难看。
   * 优先用现在这间会话（微信接的那间）的目录，其次工作区里那间目录，最后才
   * 落到进程自己的 cwd。
   */
  const 用哪个目录 = () => {
    const 试 = []
    try {
      const 绑的 = 读配置()
      const 候选会话 = (绑的.绑定 && 绑的.绑定[0] && 绑的.绑定[0].会话) || 绑的.默认会话
      const a = 候选会话 ? 找agent(候选会话) : undefined
      const 头 = a && a.session && a.session.header
      if (头 && 头.cwd) 试.push(String(头.cwd))
    } catch (error) {}
    try {
      for (const a of ctx.agents.list() || []) {
        const 头 = a && a.session && a.session.header
        if (头 && 头.cwd) {
          试.push(String(头.cwd))
          break
        }
      }
    } catch (error) {}
    try {
      if (process.cwd()) 试.push(String(process.cwd()))
    } catch (error) {}
    for (const p of 试) {
      try {
        if (p && existsSync(p)) return p
      } catch (error) {}
    }
    return 试[0] || process.cwd()
  }

  /**
   * 新建会话必须带上 provider/model。
   *
   * DSH 1.6 起，光有 agentPreset 不够：不在此处显式给 agentOptions，
   * 会话建出来就是「没有模型」的空壳，第一轮直接报
   * `agent "..." has no provider/model: set AgentOptions.provider and
   * AgentOptions.model or record a model selection`。
   * 所以先读「界面上选的那个默认模型」（agentDefaultModel.currentSelection），
   * 读不到再退回本会话现有的选择；两边都没有就不传，让宿主自己按错误说清楚。
   */
  const 用哪个模型 = () => {
    try {
      const 服务 = ctx.get('agentDefaultModel')
      if (服务 && typeof 服务.currentSelection === 'function') {
        const 选 = 服务.currentSelection()
        if (选 && 选.provider && 选.model) {
          const 选项 = { provider: String(选.provider), model: String(选.model) }
          if (选.reasoningEffort) 选项.reasoningEffort = 选.reasoningEffort
          return 选项
        }
      }
    } catch (error) {}
    // 退路：这间会话（微信接的那间）自己正在用的模型
    try {
      const 绑的 = 读配置()
      const 候选会话 = (绑的.绑定 && 绑的.绑定[0] && 绑的.绑定[0].会话) || 绑的.默认会话
      const a = 候选会话 ? 找agent(候选会话) : undefined
      const 上下文 = a && typeof a.session.requestContext === 'function' ? a.session.requestContext() : undefined
      if (上下文 && 上下文.provider && 上下文.model) {
        return { provider: String(上下文.provider), model: String(上下文.model) }
      }
    } catch (error) {}
    return undefined
  }

  /** 现在的 agent 预设名 —— 新建的会话跟着走同一套（工具、提示词都对得上） */
  const 当前预设 = () => {
    try {
      const 服务 = ctx.get('agentPresets')
      const 名 = 服务 && typeof 服务.composedPreset === 'function' ? 服务.composedPreset(ctx) : undefined
      if (typeof 名 === 'string' && 名) return 名
    } catch (error) {}
    return undefined
  }

  const 找agent = (id) => {    const 原 = String(id == null ? '' : id).trim()
    if (原 === '') return undefined
    const 候选 = [原]
    if (原.startsWith('session-')) 候选.push(原.slice('session-'.length))
    else 候选.push('session-' + 原)
    for (const 一个 of 候选) {
      try {
        const a = ctx.agents.get(一个)
        if (a !== undefined) return a
      } catch (error) {}
    }
    return undefined
  }

  const 新id = () => {
    try {
      return randomUUID()
    } catch (error) {
      return 'wx-' + Date.now() + '-' + Math.random().toString(36).slice(2)
    }
  }

  const 提取正文 = (message) => {
    if (!message) return ''
    const c = message.content
    if (typeof c === 'string') return c
    if (!Array.isArray(c)) return ''
    return c
      .filter((x) => x && x.type === 'text' && typeof x.text === 'string')
      .map((x) => x.text)
      .join('')
  }

  /** 从消息里抽本地图片路径（附件形式的图）。 */
  const 提取图 = (message) => {
    const out = []
    const c = message && message.content
    if (!Array.isArray(c)) return out
    for (const x of c) {
      if (!x || x.type !== 'image') continue
      const 候选 = [
        x.path,
        x.localPath,
        x.filePath,
        x.attachment && (x.attachment.hostPath || x.attachment.path || x.attachment.localPath),
      ]
      for (const p of 候选) {
        if (p && typeof p === 'string' && existsSync(p)) {
          out.push(p)
          break
        }
      }
    }
    return out
  }

  /** 正文里写的 markdown 图片也算（`![x](C:\a.png)` 或本机 DSH 服务的 `http://127.0.0.1:端口/...`），并从文字里摘掉，免得发出去一串路径。 */
  const 摘markdown图 = (text) => {
    const 图 = []
    const 剩 = String(text || '').replace(/!\[[^\]]*\]\(([^)\s]+)\)/g, (m, p) => {
      let q = String(p)
      if (q.startsWith('file:///')) q = decodeURIComponent(q.slice(8)).replace(/\//g, '\\')
      // 表情包插件给的是本机 HTTP 地址（127.0.0.1:端口/x-nekowhale-stickers/...），
      // 先记下来，发给微信前由 Python 那半下载成本地文件再发 —— 不然微信只会收到一行 markdown。
      if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//i.test(q)) {
        图.push(q)
        return ''
      }
      if (existsSync(q)) {
        图.push(q)
        return ''
      }
      return m
    })
    return { 文本: 剩.trim(), 图 }
  }

  // ---------- 出站队列（DSH → 微信）----------

  const outbox = []
  const 上一轮们 = new Map()
  /** 这一轮是哪个微信用户说的 —— 用量记到他头上 */
  const 当前说话人 = new Map()
  /** 这一轮是不是「主动搭话」自己起的头（跟微信无关，但话要说给主人听） */
  const 主动搭话轮 = new Map()
  const 已发轮 = new Set()
  /** 这一轮是「微信叫的」还是「本地自己聊的」——按轮记，别拿十分钟窗口糊弄 */
  const 轮来源 = new Map()
  const 唤醒时间 = new Map()
  const 回给表 = new Map()

  const 压队列 = (项) => {
    outbox.push(项)
    环形(outbox, 50)
  }

  /**
   * 名单里查这个人 / 群。
   * 名字按微信里显示的算，底层 id（wxid / xxx@chatroom）也认一份 —— 改备注能对上。
   */
  const 名单项 = (聊天, 聊天id) => {
    const 名 = String(聊天 == null ? '' : 聊天).trim()
    const 码 = String(聊天id == null ? '' : 聊天id).trim()
    if (!名 && !码) return null
    const 表 = 读配置().名单 || []
    return 表.find((x) => x.名字 === 名 || (码 && x.名字 === 码)) || null
  }

  /** 名单里有没有这个人 —— 只有名单里的人说话才进 DSH */
  const 在名单 = (聊天, 聊天id) => 名单项(聊天, 聊天id) != null

  /** 改名单里某一项（不动别的字段）。写盘后立刻生效，设置页那边下一轮就看见。 */
  const 改名单项 = (名字, 补丁) => {
    const 配置 = 读配置()
    const 表 = (配置.名单 || []).map((x) => ({ ...x }))
    const 项 = 表.find((x) => x.名字 === 名字)
    if (!项) return false
    Object.assign(项, 补丁)
    配置.名单 = 表
    写配置(配置)
    return true
  }

  /**
   * 这个人 / 群现在开着的那间会话。
   * 名单项里记着「会话」：那是「跟某某聊」时新建出来的那间，只认它。
   * 关了（继续 = false）或者还没建过，就当没开着 —— 消息收下，但谁也不聊。
   */
  const 名单会话 = (聊天, 聊天id) => {
    const 项 = 名单项(聊天, 聊天id)
    if (!项 || !项.继续) return ''
    const 会话 = String(项.会话 || '').trim()
    return 会话 && 找agent(会话) ? 会话 : ''
  }

  /**
   * 把这一行的「指示词」塞进某间会话的系统提示里。
   *
   * 只能在 setup 里调 —— systemPrompt 是会话自己的东西，会话建好之后
   * 再往里塞是不生效的。create 和 **resume 都收 setup**，所以两条路都能塞；
   * 唤醒旧会话时同样要传，否则那间会话的人设就是空的（见下面两处 resume）。
   *
   * 防重复：同一层里同名 section 会抛（systemPrompt.section 的契约），
   * 而同一间会话可能被 resume 两次（GUI 里打开一次、微信消息再唤醒一次），
   * 所以按「会话 id + 指示词」记一笔 —— 同一间、同一段词才跳过。
   * 带上词是为了让人在设置里改了指示词之后，下次唤醒还能生效。
   *
   * 失败不抛，记账走人 —— 人设掉了比开不了会话轻。
   */
  const 塞过 = new Set()
  const 塞指示词 = (子上下文, 指示词, 标题, 会话id) => {
    try {
      if (!指示词) return false
      const 词 = String(指示词)
      const 键 = String(会话id || 标题 || '') + '\u0000' + 词
      if (塞过.has(键)) return false
      子上下文.systemPrompt.section({
        name: 'deployment:persona-prefix',
        order: 子上下文.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
        text: 词,
      })
      塞过.add(键)
      return true
    } catch (error) {
      // 会话已经带着这一节了（比如上一次 resume 塞过）就当没事，别的才记账
      const 说 = String((error && error.message) || error)
      if (!/已存在|duplicate/i.test(说)) {
        记账(`给 ${标题} 塞指示词失败：${说}`)
      }
      return false
    }
  }

  /**
   * 「跟某某聊」：给这个人 / 群新建一间会话，指示词当人设，并把它记回名单项。
   *
   * 已经开着一间就重复利用（不重复烧钱）；指示词随时能在设置里改。
   * 这里只建会话、不自动说话 —— 说第一句还得由谁开口（见 转入消息 / 工具）。
   */
  async function 开聊(名字) {
    const 名 = String(名字 == null ? '' : 名字).trim()
    if (!名) return { ok: false, 说: '没给名字' }
    const 项 = 名单项(名, '')
    if (!项) return { ok: false, 说: `${名} 不在联系人名单里 —— 先去设置里加一行（名字 + 指示词）` }

    // 已经有一间开着的，就直接用
    const 已有 = String(项.会话 || '').trim()
    if (已有 && 找agent(已有)) {
      if (!项.继续) 改名单项(项.名字, { 继续: true })
      return { ok: true, 说: `跟 ${项.名字} 的会话本来就在（${已有}），继续说话就行`, 会话: 已有 }
    }

    // 已经有一间躺在磁盘上，唤起来就够
    if (已有) {
      let 唤起来了 = false
      try {
        // resume 和 create 一样收 setup —— 旧会话唤醒时把指示词重新塞一遍，
        // 不然从磁盘捡回来的那间是没有人的（人设只在 setup 里能碰）。
        await ctx.agents.resume({
          resumeSessionId: 已有,
          setup: (子上下文) => {
            塞指示词(子上下文, 项.指示词, 项.名字, 已有)
          },
        })
        if (找agent(已有)) 唤起来了 = true
      } catch (error) {}
      if (唤起来了) {
        // 旧会话唤起来如果也没有模型（DSH 1.6 以前建的、没录过选择），
        // 留着它就是一间永远报 has no provider/model 的空壳，微信发进来的话全掉地上。
        // 能读到默认模型就丢掉重建；读不到才留着它（至少别把人的记录扔了）。
        let 有模型 = true
        try {
          const 旧会话 = ctx.sessions && typeof ctx.sessions.get === 'function' ? ctx.sessions.get(已有) : undefined
          const 旧上下文 = 旧会话 && typeof 旧会话.requestContext === 'function' ? 旧会话.requestContext() : undefined
          有模型 = Boolean(旧上下文 && 旧上下文.provider && 旧上下文.model)
        } catch (error) {}
        const 新模型 = 有模型 ? undefined : 用哪个模型()
        if (新模型) {
          记账(`会话 ${已有} 没有 provider/model —— 丢掉重建，改用 ${新模型.provider}/${新模型.model}`)
        } else {
          // 唤醒这条路也塞了指示词（见上面的 resume），所以没什么可补说的。
          if (!项.继续) 改名单项(项.名字, { 继续: true })
          return { ok: true, 说: `把跟 ${项.名字} 的旧会话唤起来了（${已有}）`, 会话: 已有 }
        }
      }
    }

    // 旧会话唤起来也没模型（DSH 1.6 以前建的、或者建的时候没给 agentOptions）：
    // 留着它就是一间永远报 has no provider/model 的空壳，微信发进来的话全掉在地上。
    // 这时不提旧的那间，直接重建一间带模型的。
    if (已有) {
      try {
        const 模型 = 用哪个模型()
        const 旧会话 = ctx.sessions && typeof ctx.sessions.get === 'function' ? ctx.sessions.get(已有) : undefined
        const 旧上下文 = 旧会话 && typeof 旧会话.requestContext === 'function' ? 旧会话.requestContext() : undefined
        if (模型 && !(旧上下文 && 旧上下文.provider && 旧上下文.model)) {
          记账(`会话 ${已有} 没有 provider/model —— 丢掉重建，改用 ${模型.provider}/${模型.model}`)
        }
      } catch (error) {}
    }

    const 标题 = 项.名字
    // 会话号自己先生成：setup 在 create 期间就跑，那时还拿不到持有.agent.session.id，
    // 而防重复要的就是这个键。
    const 新会话 = `session-${新id()}`
    let 持有 = null
    try {
      // 开局这一步是纯体力活：ctx.agents.create 返回 Promise<AgentHandle>，
      // handle.agent.session.id 才是会话号；setup 里塞人设。
      持有 = await ctx.agents.create({
        sessionId: 新会话,
        meta: { cwd: 用哪个目录(), agentPreset: 当前预设() },
        // 没这一行，会话就是「没有 provider/model」的空壳，第一轮必炸（见 用哪个模型）
        agentOptions: 用哪个模型(),
        setup: (子上下文) => {
          塞指示词(子上下文, 项.指示词, 标题, 新会话)
        },
      })
    } catch (error) {
      return { ok: false, 说: `建会话失败：${String((error && error.message) || error)}` }
    }

    const 会话 = String((持有 && 持有.agent && 持有.agent.session && 持有.agent.session.id) || '')

    if (!会话) return { ok: false, 说: '宿主没把新会话的 id 给我' }

    改名单项(项.名字, { 会话, 继续: true })
    try {
      if (持有.agent && 持有.agent.session) ctx.sessionTitle.rename(持有.agent.session, 标题)
    } catch (error) {}
    记账(`跟 ${标题} 开了会话：${会话}`)
    return { ok: true, 说: `跟 ${标题} 的会话开好了（${会话}）`, 会话 }
  }

  /** 「让某某停」：只把这一行开关关掉。会话留着，事儿都还在，想接着聊再开就是。 */
  function 停聊(名字) {
    const 名 = String(名字 == null ? '' : 名字).trim()
    if (!名) return { ok: false, 说: '没给名字' }
    const 项 = 名单项(名, '')
    if (!项) return { ok: false, 说: `${名} 不在联系人名单里` }
    改名单项(项.名字, { 继续: false })
    记账(`让 ${项.名字} 停了（开关关掉，会话留着）`)
    return { ok: true, 说: `跟 ${项.名字} 的对话停了 —— 设置里把那一行的开关打开就能接着聊` }
  }

  // ---------- 收消息：微信 → DSH ----------

  // 外人轮：这一轮是微信里「非主人」叫来的 —— 工具一律不许动（不是靠嘴劝，是硬拦）
  const 外人轮 = new Map()
  const 挂了工具闸 = new Set()

  // 认人看「微信里显示的名字」（昵称/备注），wxid 也认一份当补充。
  // 规矩：微信里叫什么就是谁，别看底层那串英文码。
  const 是主人 = (谁id, 谁名) => {
    const 名单 = 读配置().主人 || []
    if (!名单.length) return false
    return 名单.some((m) => m && ((谁id && m === 谁id) || (谁名 && m === 谁名)))
  }

  /** 给这间会话的 agent 挂一个工具闸：外人轮里任何工具调用都被拒。 */
  const 挂工具闸 = (agent, 键) => {
    if (!agent || !键 || 挂了工具闸.has(键)) return
    try {
      const 工具 = agent.ctx && agent.ctx.tools
      if (!工具 || typeof 工具.guard !== 'function') {
        记账('这层宿主没有 tools.guard —— 外人只能聊天这条挡不住，自己留神')
        return
      }
      const off = 工具.guard(() => {
        if (外人轮.has(键)) {
          return '这一轮是从微信转进来的，说话的人不是你主人 —— 只能聊天，不能调用任何工具（不能跑命令、不能读写文件、不能改设置）。'
        }
        return undefined
      })
      挂了工具闸.add(键)
      ctx.effect(() => () => {
        try {
          if (typeof off === 'function') off()
        } catch (error) {}
        挂了工具闸.delete(键)
      }, `wechat-bridge: 工具闸 ${键}`)
    } catch (error) {
      记账('挂工具闸失败：' + String((error && error.message) || error))
    }
  }


  // ---------- 最近聊过谁（设置页的「绑定」和「屏蔽」直接从这里点，不用手打名字） ----------

  const 聊天文件 = join(目录, 'wechat-bridge-chats.json')
  let 聊天缓存 = null

  const 读聊天表 = () => {
    if (聊天缓存) return 聊天缓存
    let 行 = []
    try {
      const o = JSON.parse(readFileSync(聊天文件, 'utf8').replace(/^\uFEFF/, ''))
      if (Array.isArray(o)) 行 = o
      else if (o && Array.isArray(o.聊天)) 行 = o.聊天
    } catch (error) {
      行 = []
    }
    聊天缓存 = 行.filter((x) => x && String(x.名 || '').trim())
    return 聊天缓存
  }

  const 写聊天表 = (行) => {
    聊天缓存 = 行
    try {
      mkdirSync(目录, { recursive: true })
      writeFileSync(聊天文件, JSON.stringify(行, null, 2), 'utf8')
    } catch (error) {}
  }

  /**
   * 每来一条微信消息记一笔：名字、底层 id、群还是私聊、谁说的、什么时候。
   * 设置页据此给下拉候选；改了备注也不怕对不上。
   */
  const 记最近聊天 = (名, id, 类型, 谁) => {
    const 真名 = String(名 || '').trim()
    if (!真名 || 真名 === '微信') return
    const 状 = String(类型 || '').includes('群') ? '群' : '私聊'
    const 旧 = 读聊天表().filter((x) => String(x.名) !== 真名)
    旧.unshift({ 名: 真名, id: String(id || '').trim(), 类型: 状, 谁: String(谁 || ''), 最后: Date.now() })
    写聊天表(旧.slice(0, 60))
  }

  const 最近聊天列 = () =>
    读聊天表()
      .slice()
      .sort((a, b) => Number(b.最后 || 0) - Number(a.最后 || 0))
      .slice(0, 40)
      .map((x) => ({ 名: String(x.名), id: String(x.id || ''), 类型: String(x.类型 || '私聊'), 最后: Number(x.最后 || 0) }))

  /**
   * 查历史用的执行器：不起 GUI，直接读微信本地库。
   * 解释器跟桥接共用同一个（venv → 设置里的 → 插件自带的），因为读库只要 wechatauto。
   */
  const 查 = 造查询器({
    取python: () => 选定python || 桥python(),
    记账,
  })

  async function 转入消息(来) {
    const 原文字 = String((来 && (来.text ?? 来.content)) || '').trim()
    const 图片们 = (Array.isArray(来 && 来.图片) ? 来.图片 : [])
      .map((x) => String(x == null ? '' : x).trim())
      .filter(Boolean)
      .slice(0, 3)
    const 聊天 = String((来 && (来.chat || 来.chatId)) || '').trim() || '微信'
    const 聊天id = String((来 && 来.chatId) || '').trim()
    const 谁 = String((来 && (来.sender || 来.nickname)) || '').trim()
    if (!原文字 && !图片们.length) return { ok: false, 说: '没有文字也没有图片（body 里给 text / 图片）' }

    const 配置 = 读配置()
    if (!配置.总开关) return { ok: false, 说: '总开关关着 —— 去设置里打开' }

    // 名单：只有名单里的人 / 群说话才进 DSH。名单空着就谁都别进 ——
    // 「主动发进来、又不在会话里的，一律忽略」整条规矩就落在这儿。
    if (!在名单(聊天, 聊天id)) {
      return { ok: false, 说: `${聊天} 不在联系人名单里 —— 已经忽略（设置里加一行就能收）` }
    }

    // 入站白名单：空 = 谁都能进（默认）；填了只放行名单里的（主人永远放行，不用写进来）
    const 白名单 = 配置.入站白名单 || []
    if (白名单.length) {
      const 来id = String((来 && (来.senderId || 来.sender_id)) || '').trim()
      const 来名 = String((来 && (来.sender || 来.nickname)) || '').trim()
      const 放行 =
        是主人(来id, 来名) || (来id && 白名单.includes(来id)) || (来名 && 白名单.includes(来名))
      if (!放行) {
        记账(`入站白名单拦下一条（${聊天} / ${来名 || 来id || '?'}）：没转进去`)
        return { ok: false, 说: '这个发送者不在入站白名单里 —— 没有转进 DSH' }
      }
    }

    // 「用量」这种问句不送去烧 token，直接本地查账（谁问回谁的）
    const 问账的 = 原文字 && /^(用量|花费|花了多少|花了多少钱|消耗|用了多少|token|tokens)\s*$/i.test(原文字)
    if (问账的) {
      const 谁id问 = String((来 && (来.senderId || 来.sender_id)) || '').trim()
      const 报 = 用量报告(配置, 谁id问, 谁, 是主人(谁id问, 谁))
      压队列({ id: 新id(), text: 报, images: [], chat: 聊天, at: Date.now() })
      记账(`回了一条用量（${聊天} / ${谁 || '?'}）`)
      return { ok: true, 说: '用量已经排进发件队列' }
    }

    const 是不是群 = String(来.chatType || 来.type || '').includes('group') || 聊天.endsWith('@chatroom')
    // 记一笔最近聊过谁：设置页「单独绑定 / 不回谁」直接从这份清单里挑，不用自己对着微信手打。
    记最近聊天(聊天, 聊天id, 是不是群 ? '群' : '私聊', 谁)

    // 本来就在开着的会话里（名单里那间）→ 走它；没开就不新建，只当普通消息收下。
    const 目标 = 名单会话(聊天, 聊天id)
    if (!目标) {
      const 项 = 名单项(聊天, 聊天id)
      const 坏 = 项 && 项.继续 && String(项.会话 || '').trim()
      const 说 = 坏
        ? `${聊天} 的会话现在没有模型（第一轮就报 has no provider/model）—— 说一句「跟${聊天}聊」，我会重建一间带模型的`
        : `${聊天} 现在没开着会话 —— 要聊起来说一句「跟${聊天}聊」`
      return { ok: false, 说 }
    }

    let agent = 找agent(目标)
    if (!agent) {
      // 这间会话在磁盘上躺着，只是没被打开 —— 主动恢复一份，不然微信消息根本进不去
      const 目标项 = 名单项(聊天, 聊天id)
      try {
        // 和 create 一样带 setup：微信进来时唤醒的会话必须也带上人设，
        // 否则「指示词」那一行在设置里写着，会话里却是空的。
        await ctx.agents.resume({
          resumeSessionId: 目标,
          setup: (子上下文) => {
            塞指示词(子上下文, 目标项 && 目标项.指示词, 目标项 ? 目标项.名字 : 聊天, 目标)
          },
        })
        agent = 找agent(目标)
        if (agent) 记账(`会话 ${目标} 原本没开着，已经把它从磁盘唤起来了`)
      } catch (error) {
        记账(`自动唤醒会话失败（${目标}）：${String((error && error.message) || error)}`)
      }
    }
    if (!agent) return { ok: false, 说: `会话 ${目标} 现在没活着（先在 DSH 里打开它一次）` }

    const 谁id = String((来 && (来.senderId || 来.sender_id)) || '').trim()
    const 主人说的 = 是主人(谁id, 谁)
    const 署名 = 是不是群 && 谁 ? `${谁}：` : ''

    let 文字 = 原文字
    if (图片们.length) {
      const 类型 = String((来 && 来.图片类型) || '图片').includes('表情') ? '表情包' : '图片'
      let 描述 = ''
      if (配置.看图 !== false) {
        try {
          描述 = await 描述图片们(图片们, 类型, 配置, 记账)
        } catch (error) {
          记账(`看图出错：${String((error && error.message) || error)}`)
        }
      }
      const 标签 = 类型 === '表情包' ? '一个表情包' : '一张图片'
      const 前缀 = 描述
        ? `[对方发来${标签}：${描述}]`
        : `[对方发来${标签}${配置.看图 === false ? '' : '，没看清内容'}]`
      const 占位 = /（发来(?:一)?(?:张|个)?(?:图片|表情包)）/
      if (文字 && 占位.test(文字)) 文字 = 文字.replace(占位, () => 前缀)
      else if (文字) 文字 = `${前缀}\n${文字}`
      else 文字 = 前缀
    }

    let 文案 = `${署名}${文字}`
    // 谁说的已经由 fromMaster 带着往下走了，正文里不用再解释一遍。

    // ⚠ 权限：只有主人能让它动电脑。外人说的话，这一轮所有工具都会被闸掉。
    const 键 = 会话键(目标)
    挂工具闸(agent, 键)
    if (配置.外人只能聊天 && !主人说的) {
      外人轮.set(键, Date.now())
    } else {
      外人轮.delete(键)
    }

    try {
      当前说话人.set(键, { id: 谁id, name: 谁 || 聊天, 点我: !(来 && 来.atMe === false) })
      await agent.followup({
        id: 新id(),
        role: 'user',
        content: [{ type: 'text', text: 文案 }],
        source: { kind: 'wechat', fromMaster: 主人说的, sender: 谁id || 谁 || '' },
      })
      唤醒时间.set(会话键(目标), Date.now())
      轮来源.set(会话键(目标), 'wechat')
      回给表.set(会话键(目标), 聊天)
      try {
        if (ctx.sessions && typeof ctx.sessions.flush === 'function') await ctx.sessions.flush(agent.session)
      } catch (error) {}
      记账(`收到微信（${聊天}）→ 转进 DSH：「${掐短(文案, 50)}」`)
      return { ok: true, 说: '转进去了，它会照常开一轮' }
    } catch (error) {
      return { ok: false, 说: `followup 失败：${String((error && error.message) || error)}` }
    }
  }

  /** 这间会话是名单里谁的那间（「跟某某聊」新建出来的）—— 不是就返回 null */
  const 名单会话是哪个 = (会话id) => {
    const 键 = 会话键(会话id)
    if (!键) return null
    const 表 = 读配置().名单 || []
    return 表.find((x) => x.会话 && 会话键(x.会话) === 键) || null
  }

  // ---------- 盯会话：把最后一句丢进队列 ----------

  function 收到事件(session, event) {
    const 配置 = 读配置()
    const 键 = 会话键(session && session.id)
    const 名单那间 = 名单会话是哪个(session && session.id)
    const 绑着 =
      (配置.绑定 || []).some((b) => 会话键(b.会话) === 键) ||
      (配置.默认会话 && 会话键(配置.默认会话) === 键) ||
      名单那间 != null
    try {
      const 型 = event && event.type
      if (型 === 'turn/end' || 型 === 'assistant/message' || 型 === 'user/message') {
        记账(`[事件] ${型} 会话=${键 || '(空)'} 绑着=${绑着}`)
      }
    } catch (error) {}
    if (!绑着) return

    if (event && event.type === 'user/message') {
      const p = (event.data && (event.data.message || event.data)) || {}
      const src = p.source && p.source.kind ? String(p.source.kind) : ''
      if (src) 记账(`[来源] src=${src}`)
      if (src === 'speak-up') 主动搭话轮.set(键, true)
      // 记住这一轮是谁开的头：只有微信开的头，回复才准发回微信。
      // 以前是「十分钟内有没有微信消息」，结果 Web 里聊天的回复被当成微信轮的回复发进群里。
      // 注意：runtime context 这类注入消息不带 source，不能拿它把来源冲掉，
      // 否则微信轮会被误判成「不是微信叫的」，回复就发不回去。
      // 2026-10-29：Web 和微信共用一个会话，后到的 web 来源会把 wechat 盖掉，
      // 于是微信里问的话回复发不回去。改成 wechat 优先：已经有 wechat 就不许被覆盖。
      // 2026-10-31：wechat 优先会「粘住」整轮不清 —— Web 里的回复被当成微信轮发进群里。
      // 改回「一轮由它的第一条用户消息定来源」：微信消息 → 微信轮，Web 输入 → Web 轮。
      if (!轮来源.has(键)) 轮来源.set(键, src)
      return
    }

    if (event && event.type === 'assistant/message') {
      const d = event.data || {}
      const 现 = 当前说话人.get(键)
      // 记到这一轮说话的人头上（没有就是本地直接聊的）
      try {
        if (d.usage) 记用量(现 ? 现.id : '', 现 ? 现.name : '本地（DSH 里直接聊）', d.usage)
      } catch (error) {}
      if (d.interrupted) {
        上一轮们.set(键, 空轮())
        轮来源.delete(键)
        return
      }
      const 摘 = 摘markdown图(提取正文(d.message) || '')
      const 文 = String(摘.文本 || '').trim()
      const 图 = 提取图(d.message).concat(摘.图)
      // 没点名的群消息，它可以选择不回：正文里带了 [不回] 就整条丢掉。
      // 以前只认「整条正好等于 [不回]」，模型多写一个字就会把整段思考发到群里（2026-10-31 出过）。
      if (/\[不回\]/.test(文) && 现 && 现.点我 === false) {
        上一轮们.set(键, 空轮())
        return
      }
      // 一轮里可能有好几条 assistant 消息（比如分两段说的两句话）：要拼起来，
      // 不能后一条盖掉前一条 —— 以前就是这么丢的，电脑上两句话、微信只剩一句。
      if (文 || 图.length) {
        const 旧 = 上一轮们.get(键)
        const 同轮 = 旧 && 旧.轮号 === d.turn
        const 拼文 = 同轮 && 旧.文本 ? (旧.文本 + '\n' + 文).trim() : 文
        const 拼图 = 同轮 ? [...(旧.图 || []), ...图] : 图
        上一轮们.set(键, { 轮号: d.turn, 文本: 拼文, 图: 拼图, 来源: 轮来源.get(键) || '' })
      }
      return
    }

    if (event && event.type === 'turn/end') {
      const d = event.data || {}
      const 完成 = !!(d.reason && d.reason.kind === 'completed')
      const 上一轮 = 上一轮们.get(键) || 空轮()
      const 有东西 = Boolean(上一轮.文本) || (上一轮.图 && 上一轮.图.length > 0)
      const 轮标 = 键 + ':' + String(d.turn)
      // 连着说话时，第二句常常被并进同一轮：assistant 记的轮号会和 turn/end 差一拍，
      // 以前是严格相等，差一拍就不发 —— 表现就是「第二句回复卡住没出去」。
      if (有东西 && 完成 && 上一轮.轮号 !== d.turn) {
        记账(`轮号对不上（assistant=${上一轮.轮号} / turn/end=${d.turn}），照发`)
      }
      if (完成 && 有东西 && (上一轮.轮号 === d.turn || 上一轮.轮号 <= d.turn) && !已发轮.has(轮标)) {
        已发轮.add(轮标)
        const 醒 = 唤醒时间.get(键) || 0
        // 只认「这一轮头一条用户消息来自微信」的轮；Web/CLI 自己聊的不许发出去。
        // 兜底：老逻辑的十分钟窗口只在完全没有来源信息时才用（兼容旧事件）。
        const 是微信叫的 = 上一轮.来源
          ? 上一轮.来源 === 'wechat'
          : 醒 > 0 && Date.now() - 醒 < 唤醒窗口
        唤醒时间.delete(键)
        轮来源.delete(键)
        if (是微信叫的) {
          if (!配置.总开关) {
            记账('这一轮是微信叫的，但总开关关着：不发')
          } else if (配置.试运行) {
            记账(`（试运行）该发到微信：「${掐短(上一轮.文本 || '（只有图）', 50)}」`)
          } else if (名单那间 && !名单那间.继续) {
            // 这条是「让某某停」之后才跑完的那一轮 —— 开关已经关了，就别再发了
            记账(`跟 ${名单那间.名字} 的对话已经停了：这一轮不发了`)
          } else {
            // 名单里的会话有固定对家（就是那间会话对应的人 / 群），别退回「最近那个」
            const 回给 = 回给表.get(键) || (名单那间 && 名单那间.名字) || ((配置.绑定 || [])[0] && (配置.绑定 || [])[0].聊天) || ''
            压队列({
              id: 新id(),
              text: 上一轮.文本 || '',
              images: 上一轮.图 || [],
              chat: 回给,
              at: Date.now(),
            })
            记账(
              `排队发到微信（${回给 || '未指定'}）：「${掐短(上一轮.文本 || '（只有图）', 50)}」`
                + (上一轮.图 && 上一轮.图.length ? ` +${上一轮.图.length} 张图` : ''),
            )
          }
        } else if (主动搭话轮.get(键)) {
          主动搭话轮.delete(键)
          // 自己起的头：话是说给主人听的，走他的私聊（不是最近那个群）
          // 主人现在只存 wxid，发微信还得有个名字 —— 用「主人显示名」这一项
          const 主人聊天 = String(配置.主人显示名 || '').trim()
          if (!配置.总开关) {
            记账('这一轮是自己搭话，但总开关关着：不发')
          } else if (配置.试运行) {
            记账(`（试运行）自己搭话该发微信：「${掐短(上一轮.文本 || '（只有图）', 50)}」`)
          } else if (!桥进程) {
            记账('自己搭话：微信桥没在跑，不发')
          } else if (!主人聊天) {
            记账('自己搭话：设置里没填主人的微信名，不知道发给谁')
          } else {
            压队列({ id: 新id(), text: 上一轮.文本 || '', images: [], chat: 主人聊天, at: Date.now() })
            记账(`自己搭话 → 发到微信（${主人聊天}）：「${掐短(上一轮.文本 || '（只有图）', 50)}」`)
          }
        }
      }
      上一轮们.set(键, 空轮())
      当前说话人.delete(键)
      外人轮.delete(键)      // 这一轮完了，工具闸抬起来
      if (已发轮.size > 300) {
        const 全 = [...已发轮]
        for (const x of 全.slice(0, 全.length - 300)) 已发轮.delete(x)
      }
    }
  }

  // ---------- Python 那半 ----------

  const 进程日志 = []
  const 记进 = (t) => {
    for (const 行 of String(t).split(/\r?\n/)) {
      if (!行.trim()) continue
      进程日志.push(`[${时间戳()}] ${行}`)
    }
    环形(进程日志, 进程日志上限)
  }

  const venvPython = join(虚拟环境, 'Scripts', 'python.exe')
  const venv就绪 = () => existsSync(venvPython)

  /**
   * 真正用来跑桥接的 Python：
   *   1. 插件自己建的 venv（首选，干净、可复现）
   *   2. 配置里「解释器」指的那个（本机已经装好 wechatauto 的环境，省得再下一遍）
   */
  // 插件自带的那套 Python（不需要用户装 Python 的那种分发方式）
  const 自带环境 = join(目录, 'wechat-bridge-runtime', 'python')
  const 自带python = () => {
    const p = join(自带环境, 'python.exe')
    return existsSync(p) ? p : ''
  }

  const 桥python = () => {
    if (venv就绪()) return venvPython
    const 配置 = 读配置()
    if (配置.解释器 && existsSync(配置.解释器)) return 配置.解释器
    if (自带python()) return 自带python()
    return ''
  }

  // venv 可能是残的（装到一半断了、缺 numpy）—— 光看目录在不在不够，
  // 它会盖住设置里那个本来好好的解释器，UIA 起不来还查不出原因。所以真 import 一次。
  let 选定python = ''
  const venv能用 = async () => {
    if (!venv就绪()) return false
    try {
      return await 能跑(venvPython, 'import wechatauto, numpy; print("OK")')
    } catch (error) {
      return false
    }
  }

  /**
   * 挑一个真能跑的 Python 来起桥接。
   * venv 能 import 就用 venv；不能就退回设置里的解释器（比如自带的运行环境）。
   */
  const 挑python = async () => {
    if (await venv能用()) return { py: venvPython, 说: '用插件自己的虚拟环境' }
    const 配置 = 读配置()
    if (配置.解释器 && existsSync(配置.解释器)) {
      return { py: 配置.解释器, 说: `虚拟环境不完整（缺 wechatauto / numpy），改用设置里的解释器：${配置.解释器}` }
    }
    if (自带python()) return { py: 自带python(), 说: `虚拟环境不完整，改用插件自带的 Python：${自带python()}` }
    if (venv就绪()) return { py: venvPython, 说: '虚拟环境不完整，又没有别的解释器 —— 先按它起，多半会报错' }
    return { py: '', 说: '' }
  }

  let 桥进程 = null
  let 桥进程启动于 = 0
  const 装 = { 进行中: false, 步骤: '', 日志: [], 失败: '', 完成: false, 依赖就绪: false }

  const 记装 = (t) => {
    装.步骤 = t
    装.日志.push(`[${时间戳()}] ${t}`)
    环形(装.日志, 120)
    记账(t)
  }

  /** 让一个 python 跑一行代码，看它行不行（能 import 且打印 OK）。 */
  const 能跑 = (py, 代码) =>
    new Promise((resolve) => {
      execFile(py, ['-c', 代码], { timeout: 25000, windowsHide: true }, (err, stdout) => {
        resolve(!err && String(stdout).includes('OK'))
      })
    })

  const 找解释器 = () => {
    const 配置 = 读配置()
    const 候选 = []
    if (配置.解释器 && existsSync(配置.解释器)) 候选.push(配置.解释器)
    候选.push(
      'py',
      join(process.env.LOCALAPPDATA || '', 'Python', 'pythoncore-3.14-64', 'python.exe'),
      join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python313', 'python.exe'),
      join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python312', 'python.exe'),
      join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python311', 'python.exe'),
      'python3',
      'python',
    )
    return new Promise((resolve) => {
      let i = 0
      const 试 = () => {
        if (i >= 候选.length) return resolve('')
        const c = 候选[i]
        i += 1
        // ⚠ 必须同时有 venv 模块 —— 嵌入式 Python（比如某些便携版）没有，用它建环境会直接失败
        execFile(
          c,
          ['-c', 'import sys, venv;print(sys.version_info[0]*100+sys.version_info[1])'],
          { timeout: 8000, windowsHide: true },
          (err, stdout) => {
            if (err) return 试()
            const 版本 = parseInt(String(stdout).trim(), 10)
            if (!Number.isFinite(版本) || 版本 < 310) return 试()
            resolve(c)
          },
        )
      }
      试()
    })
  }

  const 跑 = (命令, 参数, 标记) =>
    new Promise((resolve, reject) => {
      let 收到 = ''
      const p = spawn(命令, 参数, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
      p.stdout.on('data', (d) => {
        const t = String(d)
        收到 += t
        记进(`[${标记}] ` + t.trim())
      })
      p.stderr.on('data', (d) => 记进(`[${标记}] ` + String(d).trim()))
      p.on('error', (e) => reject(e))
      p.on('exit', (code) => (code === 0 ? resolve(收到) : reject(new Error(`${标记} 退出码 ${code}`))))
    })

  const 装依赖 = async () => {
    if (装.进行中) return
    装.进行中 = true
    装.失败 = ''
    装.完成 = false
    装.日志 = []
    try {
      const 配置 = 读配置()
      const 指定 = 配置.解释器 && existsSync(配置.解释器) ? 配置.解释器 : ''

      // ① 指定的解释器里要是有 wechatauto 了，就直接用它 —— 不建 venv，也不用下载
      if (指定) {
        记装(`先看指定的解释器能不能直接用：${指定}`)
        if (await 能跑(指定, 'import wechatauto, numpy; print("OK")')) {
          装.依赖就绪 = true
          装.完成 = true
          记装('✅ 这个解释器里 wechatauto 和 numpy 都有 —— 直接用它，不建虚拟环境')
          return
        }
        // wechatauto 在、只缺 numpy：uia_driver 是函数里才 import numpy，
        // 装机时不报错，真跑起来才「初始化 UIA 引擎失败」。就地补一个最省事。
        if (await 能跑(指定, 'import wechatauto; print("OK")')) {
          记装('有 wechatauto，但缺 numpy（UIA 会起不来）—— 就地补装 numpy')
          try {
            await 跑(指定, ['-m', 'pip', 'install', 'numpy'], 'pip')
            if (await 能跑(指定, 'import numpy; print("OK")')) {
              装.依赖就绪 = true
              装.完成 = true
              记装('✅ numpy 补上了，直接用这个解释器')
              return
            }
          } catch (error) {
            记装('补 numpy 没成：' + String((error && error.message) || error))
          }
          装.失败 =
            '这个解释器里有 wechatauto 但缺 numpy，自动补失败了。手动跑一次：'
            + `"${指定}" -m pip install numpy`
          记装('✗ ' + 装.失败)
          return
        }
        记装('它里面没有 wechatauto')
        if (!(await 能跑(指定, 'import venv; print("OK")'))) {
          装.失败 =
            '你指定的这个解释器既没有 wechatauto，也不能建虚拟环境（像是嵌入式 Python，比如某些便携版）。'
            + '两个办法：把它改成装好 wechatauto 的 python.exe，或者清空这一栏，让我用系统 Python 建环境。'
          记装('✗ ' + 装.失败)
          return
        }
      }

      // ①.5 插件自带的运行环境（解压好的那套）：里面有 wechatauto 就直接用，不建 venv
      const 自带 = 自带python()
      if (自带 && 自带 !== 指定) {
        记装(`看看自带的运行环境：${自带}`)
        if (await 能跑(自带, 'import wechatauto, numpy; print("OK")')) {
          装.依赖就绪 = true
          装.完成 = true
          记装('✅ 自带的运行环境是好的 —— 直接用它，什么都不用装')
          return
        }
        记装('自带的运行环境不太对（缺 wechatauto / numpy）')
      }

      // ② 建 venv（会挑一个带 venv 模块的解释器）
      const 解释器 = await 找解释器()
      if (!解释器) {
        装.失败 = '没找到能用的 Python（3.10 以上、且带 venv）。装一个 Python 再回来，或者去设置里填「解释器路径」'
        记装('✗ ' + 装.失败)
        return
      }
      记装(`用这个解释器建环境：${解释器}`)
      if (!venv就绪()) {
        记装('建虚拟环境…（第一次会慢一点）')
        await 跑(解释器, ['-m', 'venv', 虚拟环境], 'venv')
      } else {
        记装('虚拟环境已经有了，跳过')
      }
      记装('装依赖…这一步要下载，几分钟，别关窗口')
      await 跑(venvPython, ['-m', 'pip', 'install', '--upgrade', 'pip'], 'pip')
      await 跑(venvPython, ['-m', 'pip', 'install', '--no-deps', 依赖包], 'pip')
      await 跑(venvPython, ['-m', 'pip', 'install', ...核心依赖], 'pip')
      记装('验证能不能 import…')
      await 跑(venvPython, ['-c', 'import wechatauto, numpy;print("ok")'], 'verify')
      装.依赖就绪 = true
      装.完成 = true
      记装('✅ 依赖装好了，可以启动桥接了')
    } catch (error) {
      装.失败 = String((error && error.message) || error)
      记装('✗ 装失败：' + 装.失败)
    } finally {
      装.进行中 = false
    }
  }

  const 启动桥接 = async () => {
    if (桥进程) return { ok: false, 说: '桥接已经在跑了' }
    const 挑 = await 挑python()
    const py = 挑.py
    选定python = py
    if (挑.说) 记账('桥接 Python：' + 挑.说)
    if (!py) {
      return {
        ok: false,
        说: '还没有能跑的 Python 环境 —— 先点「装依赖」；或者去设置里填「解释器路径」，指向一个已经装好 wechatauto 的 python.exe',
      }
    }
    if (!existsSync(桥脚本)) return { ok: false, 说: `找不到桥接脚本：${桥脚本}` }
    let origin = ''
    try {
      origin = String(ctx.webServer.getOrigin ? ctx.webServer.getOrigin() : '').replace(/\/$/, '')
    } catch (error) {}
    if (!origin) return { ok: false, 说: '拿不到 DSH 自己的地址（webServer.getOrigin 失败）' }

    const 配置 = 读配置()
    const 参数 = [桥脚本, '--dsh', origin]
    if (配置.令牌) 参数.push('--token', 配置.令牌)
    if (配置.群称呼 && 配置.群称呼.length) 参数.push('--aliases', 配置.群称呼.join(','))

    // 嵌入式 Python 在 C 盘 TEMP 上可能被拦，给它一个自家目录当临时目录
    const 临时目录 = join(目录, 'wx-tmp')
    try {
      mkdirSync(临时目录, { recursive: true })
    } catch (error) {}

    桥进程 = spawn(py, 参数, {
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        ALL_PROXY: '',
        TEMP: 临时目录,
        TMP: 临时目录,
      },
    })
    桥进程启动于 = Date.now()
    桥进程.stdout.on('data', (d) => 记进(String(d).trim()))
    桥进程.stderr.on('data', (d) => 记进(String(d).trim()))
    桥进程.on('exit', (code) => {
      记进(`[进程退出] code=${code}`)
      记账(`桥接进程退出了（code=${code}）`)
      桥进程 = null
    })
    桥进程.on('error', (e) => {
      记进(`[进程出错] ${String((e && e.message) || e)}`)
      桥进程 = null
    })
    记账(`桥接已启动 → ${origin}`)
    return { ok: true, 说: '启动了，看下面日志' }
  }

  const 停止桥接 = () => {
    if (!桥进程) return { ok: false, 说: '桥接没在跑' }
    try {
      桥进程.kill()
    } catch (error) {}
    桥进程 = null
    记账('桥接已停止')
    return { ok: true, 说: '停了' }
  }

  const 桥状态 = () => ({
    venv就绪: venv就绪(),
    依赖就绪: 装.依赖就绪,
    运行中: Boolean(桥进程),
    运行秒: 桥进程 ? Math.round((Date.now() - 桥进程启动于) / 1000) : 0,
    安装: { 进行中: 装.进行中, 步骤: 装.步骤, 完成: 装.完成, 失败: 装.失败, 日志: 装.日志.slice(-40) },
    进程日志: 进程日志.slice(-80),
    虚拟环境,
    桥脚本,
    python: 选定python || 桥python(),
  })

  // ---------- HTTP ----------

  const 回 = (res, o) => {
    try {
      res.setHeader?.('content-type', 'application/json; charset=utf-8')
      res.end?.(JSON.stringify(o))
    } catch (error) {}
  }

  const 读体 = async (req) => {
    let body = ''
    try {
      for await (const chunk of req) body += chunk
    } catch (error) {}
    try {
      return JSON.parse(body || '{}')
    } catch (error) {
      return {}
    }
  }

  const 查令牌 = (req, 体) => {
    const 配置 = 读配置()
    if (!配置.令牌) return true
    const 头 = String((req.headers && (req.headers['x-bridge-token'] || req.headers.authorization)) || '')
    const 带的 = 头.replace(/^Bearer\s+/i, '') || String((体 && 体.token) || '')
    return 带的 === 配置.令牌
  }

  const 路线 = (路径, handler) =>
    ctx.effect(() =>
      ctx.webServer.register({
        kind: 'exact',
        path: 路径,
        handler: async (req, res) => {
          try {
            await handler(req, res)
          } catch (error) {
            回(res, { ok: false, 说: String((error && error.message) || error) })
          }
        },
      }),
    )

  const 概况 = async () => {
    const 配置 = 读配置()
    const 清单 = 会话清单()
    const 标题表 = new Map(清单.map((x) => [会话键(x.id), x.标题 || ('…' + String(x.id).slice(-8))]))
    let origin = ''
    try {
      origin = String(ctx.webServer.getOrigin ? ctx.webServer.getOrigin() : '')
    } catch (error) {}
    return {
      ok: true,
      版本: 插件版本,
      配置: {
        ...配置,
        令牌: 配置.令牌 ? '（已设）' : '',
        视觉密钥: 配置.视觉密钥 ? '（已设）' : '',
        视觉备用密钥: 配置.视觉备用密钥 ? '（已设）' : '',
      },
      配置文件,
      DSH地址: origin,
      活着的会话: 清单,
      绑定情况: (配置.绑定 || []).map((b) => ({
        ...b,
        会话标题: 标题表.get(会话键(b.会话)) || '',
        活着: 清单.some((x) => 会话键(x.id) === 会话键(b.会话)),
      })),
      名单情况: (配置.名单 || []).map((x) => ({
        ...x,
        会话标题: 标题表.get(会话键(x.会话)) || '',
        活着: Boolean(x.会话) && 清单.some((y) => 会话键(y.id) === 会话键(x.会话)),
      })),
      最近聊天: 最近聊天列(),
      待发队列: outbox.length,
      桥接: 桥状态(),
      用量: 读用量(),
      日志,
    }
  }

  // —— 桥接用 ——
  路线(`${路由前缀}/receive`, async (req, res) => {
    const 来 = await 读体(req)
    if (!查令牌(req, 来)) return 回(res, { ok: false, 说: '令牌不对' })
    return 回(res, await 转入消息(来))
  })

  路线(`${路由前缀}/outbox`, async (req, res) => {
    if (!查令牌(req, null)) return 回(res, { ok: false, 说: '令牌不对' })
    const 给 = outbox.splice(0, outbox.length)
    return 回(res, { ok: true, 条数: 给.length, 消息: 给 })
  })

  路线(`${路由前缀}/outbox/ack`, async (req, res) => {
    const 来 = await 读体(req)
    const 成 = 来 && 来.ok !== false
    记账(成 ? `微信发送成功（${来.chat || '?'}）` : `微信发送失败（${来.chat || '?'}）：${掐短(来.说 || '原因不明', 80)}`)
    return 回(res, { ok: true })
  })

  // —— 设置页用 ——
  路线(`${路由前缀}/state`, async (req, res) => {
    await 读体(req)
    return 回(res, await 概况())
  })

  路线(`${路由前缀}/save`, async (req, res) => {
    const 来 = await 读体(req)
    const 旧 = 读配置()
    const 来配 = 来 && typeof 来 === 'object' ? { ...来 } : {}
    // 页面拿到的密钥是「（已设）」：没改就保留旧值，别把真钥匙覆盖成三个字
    for (const k of ['令牌', '视觉密钥', '视觉备用密钥']) {
      if (来配[k] === '（已设）') 来配[k] = 旧[k]
    }
    const 新 = 归一化({ ...旧, ...来配 })
    if (!写配置(新)) return 回(res, { ok: false, 说: `写不进配置文件：${配置文件}` })
    // 少写半边（只填了聊天名没选会话，或者反过来）的行会被丢掉 —— 别让它在页面上无声消失。
    const 来绑 = Array.isArray(来配.绑定) ? 来配.绑定 : []
    const 丢行 = 来绑
      .map((x, i) => ({ i: i + 1, 聊天: String((x && x.聊天) || '').trim(), 会话: String((x && x.会话) || '').trim() }))
      .filter((x) => !(x.聊天 && x.会话))
    // 名单里没名字的行也丢掉（空名字什么都匹配不上，留着只会让人以为加上了）
    const 来单 = Array.isArray(来配.名单) ? 来配.名单 : []
    const 丢名单 = 来单
      .map((x, i) => ({ i: i + 1, 名字: String((x && (x.名字 || x.name)) || '').trim() }))
      .filter((x) => !x.名字)
    const 尾 = 丢行.length
      ? `；第 ${丢行.map((x) => x.i).join('、')} 行没填全（聊天名 / 会话），没收`
      : ''
    const 尾2 = 丢名单.length ? `；联系人名单第 ${丢名单.map((x) => x.i).join('、')} 行没名字，没收` : ''
    记账(
      `设置已保存：名单 ${新.名单.length} 个｜绑定 ${新.绑定.length} 条｜`
        + `${新.总开关 ? (新.试运行 ? '试运行' : '真发') : '总开关关着'}${尾}${尾2}`,
    )
    return 回(res, {
      ...(await 概况()),
      丢掉绑定: 丢行,
      丢掉名单: 丢名单,
      说: `保存好了（名单 ${新.名单.length} 个、绑定 ${新.绑定.length} 条、不回 ${新.屏蔽.length} 个）${尾}${尾2}`,
    })
  })

  路线(`${路由前缀}/test-send`, async (req, res) => {
    const 来 = await 读体(req)
    const 配置 = 读配置()
    const 聊天 = String(来.聊天 || ((配置.绑定 || [])[0] && (配置.绑定 || [])[0].聊天) || '')
    if (!聊天) return 回(res, { ok: false, 说: '还没绑定任何聊天 —— 先加一条绑定' })
    const 文字 = '（这是一条测试消息：DSH → 微信通了）'
    压队列({ id: 新id(), text: 文字, chat: 聊天, at: Date.now() })
    记账(`手动测试：已排队发给「${聊天}」`)
    return 回(res, { ok: true, 说: `排好了，桥接两秒内会发到「${聊天}」` })
  })

  路线(`${路由前缀}/send`, async (req, res) => {
    const 来 = await 读体(req)
    const 聊天 = String((来 && (来.聊天 || 来.chat || 来.名字 || 来.name)) || '').trim()
    const 文字 = String((来 && (来.文本 || 来.text)) || '').trim()
    if (!聊天) return 回(res, { ok: false, 说: '缺 聊天（给个名字就行，桥接会用微信搜索框找他）' })
    const 图 = Array.isArray(来 && 来.图片) ? 来.图片.map(String).filter(Boolean) : []
    if (!文字 && !图.length) return 回(res, { ok: false, 说: '缺 文本' })
    压队列({ id: 新id(), text: 文字, images: 图, chat: 聊天, at: Date.now() })
    记账(`手动发微信（${聊天}）：${掐短(文字, 40)}`)
    return 回(res, { ok: true, 说: `排好了，桥接两秒内发到「${聊天}」` })
  })

  /** 「跟某某聊」/「让某某停」—— 只带名字，不带会话 id（插件自己按名字找人） */
  路线(`${路由前缀}/chat`, async (req, res) => {
    const 来 = await 读体(req)
    const 名 = String((来 && (来.名字 || 来.name || 来.聊天 || 来.chat)) || '').trim()
    const 动作 = String((来 && (来.动作 || 来.action)) || '开').trim()
    if (!名) return 回(res, { ok: false, 说: '缺 名字' })
    if (动作 === '停' || 动作 === 'stop' || 动作 === 'off') return 回(res, 停聊(名))
    return 回(res, await 开聊(名))
  })

  路线(`${路由前缀}/test-inbound`, async (req, res) => {
    const 来 = await 读体(req)
    return 回(
      res,
      await 转入消息({
        text: String(来.text || '（测试）DSH 这边收到微信消息了吗'),
        chat: String(来.聊天 || '测试'),
        chatType: 'private',
        sender: '测试',
        图片: Array.isArray(来.图片) ? 来.图片 : [],
        图片类型: String(来.图片类型 || '图片'),
      }),
    )
  })

  路线(`${路由前缀}/vision-test`, async (req, res) => {
    const 来 = await 读体(req)
    const 图 = (Array.isArray(来 && 来.图片) ? 来.图片 : [来 && 来.图片])
      .map((x) => String(x == null ? '' : x).trim())
      .filter(Boolean)
    if (!图.length) return 回(res, { ok: false, 说: '缺 图片（本地路径）' })
    try {
      const 描述 = await 描述图片们(图, String((来 && 来.类型) || '图片'), 读配置(), 记账)
      return 回(res, { ok: !!描述, 描述, 说: 描述 ? '看完了' : '没看清（检查视觉密钥 / 图片格式）' })
    } catch (error) {
      return 回(res, { ok: false, 说: String((error && error.message) || error) })
    }
  })

  // —— 版本检查（「关于」页用）——

  const 仓库地址 = 'https://github.com/thawline/dsh-wechat-bridge'
  const 远端清单 = 'https://raw.githubusercontent.com/thawline/dsh-wechat-bridge/main/package.json'

  const 比版本 = (a, b) => {
    const 拆 = (v) => String(v || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0)
    const x = 拆(a)
    const y = 拆(b)
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0)
      if (d) return d > 0 ? 1 : -1
    }
    return 0
  }

  路线(`${路由前缀}/check-update`, async (req, res) => {
    await 读体(req)
    const 当前 = 插件版本
    try {
      const r = await fetch(远端清单, {
        headers: { 'user-agent': 'dsh-wechat-bridge' },
        signal: AbortSignal.timeout(8000),
      })
      if (!r.ok) return 回(res, { ok: false, 当前, 说: '拉不到 GitHub 上的版本文件（HTTP ' + r.status + '）' })
      const d = await r.json()
      const 最新 = String((d && d.version) || '')
      if (!最新) return 回(res, { ok: false, 当前, 说: '远端文件里没有版本号' })
      return 回(res, { ok: true, 当前, 最新, 有更新: 比版本(最新, 当前) > 0, 仓库: 仓库地址 })
    } catch (error) {
      return 回(res, { ok: false, 当前, 说: '连不上 GitHub：' + ((error && error.message) || '超时') })
    }
  })

  // —— 依赖 / 进程 ——
  路线(`${路由前缀}/bridge/status`, async (req, res) => {
    await 读体(req)
    return 回(res, { ok: true, ...桥状态() })
  })

  路线(`${路由前缀}/bridge/install`, async (req, res) => {
    await 读体(req)
    if (装.进行中) return 回(res, { ok: true, 说: '已经在装了，看进度' })
    void 装依赖()
    return 回(res, { ok: true, 说: '开始装依赖了，进度显示在下面（可以关设置页，装完还在）' })
  })

  路线(`${路由前缀}/bridge/start`, async (req, res) => {
    await 读体(req)
    return 回(res, await 启动桥接())
  })

  路线(`${路由前缀}/bridge/stop`, async (req, res) => {
    await 读体(req)
    return 回(res, 停止桥接())
  })

  // —— 查历史（设置页「消息查询」页签 / 工具内部也走这里）——
  //
  // 一条路由顶所有：体里给 {cmd, 参数}。只放行 wxcli 认得的子命令，别的一条都不跑。
  路线(`${路由前缀}/query`, async (req, res) => {
    const 来 = await 读体(req)
    const cmd = String((来 && (来.cmd || 来.命令)) || '').trim()
    if (!cmd) return 回(res, { ok: false, 说: '缺 cmd（sessions / messages / today / search / unread / groups / members / contacts / export / whoami）' })
    const 参数 = (来 && (来.参数 || 来.args)) && typeof (来.参数 || 来.args) === 'object' ? 来.参数 || 来.args : {}
    const 回音 = await 查.原样(cmd, 参数)
    return 回(res, { ...回音, 最近: 查.最近() })
  })

  // ---------- 工具：让它自己管「绑定」和「不回谁」 ----------
  //
  // 设置页是给人点的；这两条是给伙伴用的 —— 主人在聊天里说一句
  // 「把三班那群绑到工作那间」「以后别理老李」，它自己就把配置改了。

  const 存一版 = (补) => {
    const 旧 = 读配置()
    const 新 = 归一化({ ...旧, ...补 })
    return 写配置(新) ? 新 : null
  }

  const 猜会话 = (给) => {
    const 想 = String(给 == null ? '' : 给).trim()
    if (!想) return ''
    const 清单 = 会话清单()
    const 键 = 会话键(想)
    const 正 = 清单.find((x) => String(x.id) === 想 || 会话键(x.id) === 键)
    if (正) return String(正.id)
    const 像 = 清单.filter((x) => x.标题 && String(x.标题).includes(想))
    return 像.length === 1 ? String(像[0].id) : ''
  }

  const 会话标题Of = (id) => {
    const 键 = 会话键(id)
    const 中 = 会话清单().find((x) => 会话键(x.id) === 键)
    return (中 && 中.标题) || '…' + 键.slice(-8)
  }

  const 挂工具 = () => {
    const 参数表 = (o) => ({ type: 'object', properties: o, additionalProperties: false })
    const 输出 = {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, 说: { type: 'string' } },
        required: ['ok', '说'],
      },
      render: (_参数, 值) => [{ type: 'text', text: String((值 && 值.说) || '') }],
    }

    try {
      ctx.tools.register({
        name: 'wechat_block',
        description:
          '微信里的「不回谁」：把某个聊天 / 某人加进或移出屏蔽名单（这些人、这群的消息不进对话，也不写群日记）。'
          + '改完桥接最多 30 秒就认。不给 action 就是 add；想看看现在都不回谁，用 list。',
        parameters: 参数表({
          who: { type: 'string', description: '微信里显示的名字（好友昵称 / 群名），也认 wxid' },
          action: { type: 'string', enum: ['add', 'remove', 'list'], description: '默认 add' },
        }),
        output: 输出,
        execute: async (参数) => {
          const 动 = String((参数 && 参数.action) || 'add').trim().toLowerCase()
          const 谁 = String((参数 && 参数.who) || '').trim()
          const 名单 = [...(读配置().屏蔽 || [])]
          if (动 === 'list' || !谁) {
            return {
              ok: true,
              说: 名单.length ? `现在不回这 ${名单.length} 个：${名单.join('、')}` : '屏蔽名单是空的 —— 谁的都回。',
            }
          }
          if (动 === 'remove' || 动 === 'del' || 动 === 'delete') {
            const 剩 = 名单.filter((x) => x !== 谁)
            if (剩.length === 名单.length) return { ok: false, 说: `名单里没有「${谁}」` }
            const 新 = 存一版({ 屏蔽: 剩 })
            if (!新) return { ok: false, 说: `配置写不进去：${配置文件}` }
            记账(`不回谁 -1：「${谁}」（剩 ${新.屏蔽.length} 个）`)
            return { ok: true, 说: `把「${谁}」放回来了，以后他/它说话照常进对话。现在不回 ${新.屏蔽.length} 个。` }
          }
          if (名单.includes(谁)) return { ok: true, 说: `「${谁}」本来就不回（名单共 ${名单.length} 个）` }
          const 新 = 存一版({ 屏蔽: [...名单, 谁] })
          if (!新) return { ok: false, 说: `配置写不进去：${配置文件}` }
          记账(`不回谁 +1：「${谁}」（共 ${新.屏蔽.length} 个）`)
          return { ok: true, 说: `以后「${谁}」发消息不进对话了，也不写日记。现在不回 ${新.屏蔽.length} 个：${新.屏蔽.join('、')}` }
        },
      })
      记账('工具 wechat_block 挂上了')
    } catch (error) {
      记账('工具 wechat_block 挂不上：' + String((error && error.message) || error))
    }

    try {
      ctx.tools.register({
        name: 'wechat_bind',
        description:
          '微信「单独绑定」：把某个微信聊天（好友 / 群）绑到某间 DSH 会话，它来的话就进那间；没绑的走「默认会话」。'
          + 'action=list 看现在绑了哪些、最近谁来找过；session 可以填会话 id 或标题里的几个字，不填 = 默认会话。',
        parameters: 参数表({
          chat: { type: 'string', description: '微信里显示的名字（好友昵称 / 群名），也认 wxid' },
          session: { type: 'string', description: '会话 id 或标题片段；不填 = 默认会话' },
          action: { type: 'string', enum: ['add', 'remove', 'list'], description: '默认 add' },
        }),
        output: 输出,
        execute: async (参数) => {
          const 动 = String((参数 && 参数.action) || 'add').trim().toLowerCase()
          const 聊天 = String((参数 && 参数.chat) || '').trim()
          const 配置 = 读配置()
          if (动 === 'list' || (!聊天 && 动 !== 'remove')) {
            const 绑定表 = 配置.绑定 || []
            const 绑 = 绑定表.length
              ? 绑定表.map((b) => `「${b.聊天}」→ ${会话标题Of(b.会话)}`).join('\n')
              : '（还没单独绑定，全走默认会话）'
            const 最近 = 最近聊天列()
              .slice(0, 12)
              .map((x) => x.名)
              .join('、')
            return {
              ok: true,
              说:
                `${绑}\n默认会话：${配置.默认会话 ? 会话标题Of(配置.默认会话) : '（没设）'}`
                + `${最近 ? `\n最近来找过的：${最近}` : ''}`,
            }
          }
          if (动 === 'remove' || 动 === 'del' || 动 === 'delete') {
            const 旧表 = 配置.绑定 || []
            const 剩 = 旧表.filter((b) => b.聊天 !== 聊天)
            if (剩.length === 旧表.length) return { ok: false, 说: `没绑过「${聊天}」` }
            const 新 = 存一版({ 绑定: 剩 })
            if (!新) return { ok: false, 说: `配置写不进去：${配置文件}` }
            记账(`解绑：「${聊天}」（剩 ${新.绑定.length} 条）`)
            return { ok: true, 说: `「${聊天}」解绑了，以后走默认会话。还剩 ${新.绑定.length} 条绑定。` }
          }
          const 想 = String((参数 && 参数.session) || '').trim()
          const 会话 = 想 ? 猜会话(想) : 配置.默认会话
          if (想 && !会话) {
            const 有名 = 会话清单().map((x) => x.标题 || x.id).join('、')
            return { ok: false, 说: `找不到「${想}」这间会话。现在有的是：${有名 || '（一间都没有）'}` }
          }
          if (!会话) return { ok: false, 说: '还没有会话能绑：先在 DSH 里开一间，或者去设置里选「默认会话」' }
          const 新表 = (配置.绑定 || []).filter((b) => b.聊天 !== 聊天).concat([{ 聊天, 会话 }])
          const 新 = 存一版({ 绑定: 新表 })
          if (!新) return { ok: false, 说: `配置写不进去：${配置文件}` }
          记账(`绑定：「${聊天}」→ ${会话标题Of(会话)}（共 ${新.绑定.length} 条）`)
          return {
            ok: true,
            说: `绑好了：「${聊天}」以后进「${会话标题Of(会话)}」。现在一共 ${新.绑定.length} 条绑定。`,
          }
        },
      })
      记账('工具 wechat_bind 挂上了')
    } catch (error) {
      记账('工具 wechat_bind 挂不上：' + String((error && error.message) || error))
    }

    try {
      ctx.tools.register({
        name: 'wechat_send',
        description:
          '给微信里的某个人 / 某个群发一条消息。只要名字 —— 桥接直接用微信自己的搜索框找他，'
          + '不查通讯录、不用先绑会话（人没聊过、备注刚改过都找得到）。'
          + '这是「单向发一条」：不开会话、不等人回。要跟对方聊起来用 wechat_chat。',
        parameters: 参数表({
          name: { type: 'string', description: '微信里显示的名字（好友昵称 / 备注 / 群名）' },
          text: { type: 'string', description: '要发的话' },
          images: { type: 'array', items: { type: 'string' }, description: '可选：要发的图片路径（最多 3 张）' },
        }),
        output: 输出,
        execute: async (参数) => {
          const 名 = String((参数 && 参数.name) || '').trim()
          const 文字 = String((参数 && 参数.text) || '').trim()
          const 图 = Array.isArray(参数 && 参数.images) ? 参数.images.map(String).filter(Boolean).slice(0, 3) : []
          if (!名) return { ok: false, 说: '缺 name —— 要发给谁（微信里显示的名字）' }
          if (!文字 && !图.length) return { ok: false, 说: '缺 text —— 要说什么' }
          const 配置 = 读配置()
          if (!配置.总开关) return { ok: false, 说: '总开关关着 —— 去设置里打开再发' }
          压队列({ id: 新id(), text: 文字, images: 图, chat: 名, at: Date.now() })
          记账(`发微信（${名}）：${掐短(文字 || '（只有图）', 40)}`)
          return {
            ok: true,
            说: `排好了，桥接会用微信搜索框找到「${名}」就发过去${配置.试运行 ? '（现在开着试运行：只记日志不发）' : ''}`,
          }
        },
      })
      记账('工具 wechat_send 挂上了')
    } catch (error) {
      记账('工具 wechat_send 挂不上：' + String((error && error.message) || error))
    }

    try {
      ctx.tools.register({
        name: 'wechat_chat',
        description:
          '微信里的「跟某某聊」：给这个人 / 群新建一间 DSH 会话，用设置里那一行的指示词当人设，'
          + '之后他在微信里说的每句话都进这间会话，你回的也发给他 —— 直到手动停。'
          + 'action=list 看现在名单里有谁、谁在聊；action=stop 让某某停（只关开关，会话留着）。'
          + 'action=say 则是往那间已经开着的会话里说一句（等于你亲口跟他说话）。',
        parameters: 参数表({
          name: { type: 'string', description: '微信里显示的名字（好友昵称 / 群名）；list 时可以不给' },
          action: { type: 'string', enum: ['start', 'stop', 'list', 'say'], description: '默认 start' },
          text: { type: 'string', description: 'action=say 时要说的那句' },
        }),
        output: 输出,
        execute: async (参数) => {
          const 动 = String((参数 && 参数.action) || 'start').trim().toLowerCase()
          const 名 = String((参数 && 参数.name) || '').trim()
          if (动 === 'list') {
            const 表 = 读配置().名单 || []
            if (!表.length) return { ok: true, 说: '名单还是空的 —— 去设置里加一行（名字 + 一段指示词）' }
            const 行 = 表.map((x) => {
              const 开 = x.继续 ? '聊着' : '停了'
              return `「${x.名字}」${开}${x.会话 ? `（${会话标题Of(x.会话)}）` : '（还没开过会话）'}`
            })
            return { ok: true, 说: `名单 ${表.length} 个：\n${行.join('\n')}` }
          }
          if (!名) return { ok: false, 说: '缺 name —— 跟谁聊' }
          if (动 === 'stop' || 动 === 'off') return 停聊(名)
          if (!在名单(名, '')) {
            return { ok: false, 说: `${名} 不在联系人名单里 —— 先去设置里加一行（名字 + 指示词），它就在名单里了` }
          }
          const 起 = await 开聊(名)
          if (!起.ok) return 起
          if (动 === 'say') {
            const 文字 = String((参数 && 参数.text) || '').trim()
            if (!文字) return { ok: false, 说: '缺 text —— 要说什么' }
            const 目标 = 找agent(起.会话)
            if (!目标) return { ok: false, 说: `会话 ${起.会话} 没活着` }
            try {
              await 目标.followup({
                id: 新id(),
                role: 'user',
                content: [{ type: 'text', text: 文字 }],
                source: { kind: 'wechat', fromMaster: true, sender: '主人' },
              })
              唤醒时间.set(会话键(起.会话), Date.now())
              轮来源.set(会话键(起.会话), 'wechat')
              回给表.set(会话键(起.会话), 名)
              return { ok: true, 说: `跟 ${名} 说了：「${掐短(文字, 40)}」` }
            } catch (error) {
              return { ok: false, 说: `说不上：${String((error && error.message) || error)}` }
            }
          }
          return { ok: true, 说: `${起.说}\n（他在微信里说的话会进这间会话；想停就说「让${名}停」）` }
        },
      })
      记账('工具 wechat_chat 挂上了')
    } catch (error) {
      记账('工具 wechat_chat 挂不上：' + String((error && error.message) || error))
    }

    // ---------- 查历史的一组工具 ----------
    //
    // 和上面两个的区别：那两个改配置（会不会回谁），这一组只读 —— 读本地库，不起微信窗口。
    // 全部吃同一个执行器，谁的参数都不许越界（底下只有 wxcli 那张白名单）。

    const 只读工具 = (定义) => {
      try {
        ctx.tools.register({ ...定义, output: 输出 })
        记账(`工具 ${定义.name} 挂上了`)
      } catch (error) {
        记账(`工具 ${定义.name} 挂不上：` + String((error && error.message) || error))
      }
    }

    const 聊天参数 = { type: 'string', description: '聊天/群名（可以只写几个字）、备注、昵称，或者 wxid / xxx@chatroom' }

    只读工具({
      name: 'wechat_chats',
      description:
        '微信「最近谁来找过」：按时间排的会话列表，带未读数和最后一句话。'
        + '想知道现在有哪些群、哪些人在说话，先看这个（比翻记录快）。',
      parameters: 参数表({
        limit: { type: 'number', description: '最多几条，默认 30' },
        含噪音: { type: 'boolean', description: '连公众号/服务号也算上（默认不算）' },
      }),
      execute: async (参数) => {
        const r = await 查.会话({ limit: (参数 && 参数.limit) || 30, 含噪音: !!(参数 && 参数.含噪音) })
        if (!r.ok) return r
        const 行们 = (r.数据 && r.数据.会话) || []
        const 文 = 行们
          .map((s) => {
            const 未 = s.未读 ? `（${s.未读} 条未读）` : ''
            const 时 = s.时间 ? new Date(s.时间 * 1000).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''
            return `${s.群 ? '群' : '人'} ${s.名称}${未}｜${时}｜${String(s.摘要 || '').slice(0, 50)}`
          })
          .join('\n')
        return { ok: true, 说: 文 || '一个会话都没有', 会话: 行们 }
      },
    })

    只读工具({
      name: 'wechat_groups',
      description: '微信里都有哪些群（名称、人数、群主）。找不准群名就先跑这个，再拿名字去查消息。',
      parameters: 参数表({
        匹配: { type: 'string', description: '只列名字里带这几个字的群' },
      }),
      execute: async (参数) => {
        const r = await 查.群({ 匹配: (参数 && 参数.匹配) || '' })
        if (!r.ok) return r
        const 行们 = (r.数据 && r.数据.群) || []
        return {
          ok: true,
          说: 行们.map((g) => `${g.名称}（${g.人数} 人）　${g.id}`).join('\n') || '没有群',
          群: 行们,
        }
      },
    })

    只读工具({
      name: 'wechat_members',
      description: '某个群里都有谁（昵称 / 备注 / 谁建的群）。要在群里找某个人时用。',
      parameters: 参数表({ 群: 聊天参数 }),
      execute: async (参数) => {
        const 群 = String((参数 && 参数.群) || '').trim()
        if (!群) return { ok: false, 说: '缺 群' }
        const r = await 查.成员({ 群 })
        if (!r.ok) return r
        const 行们 = (r.数据 && r.数据.成员) || []
        return {
          ok: true,
          说: 行们.map((m) => `${m.名称}${m.群主 ? '（群主）' : ''}${m.昵称 && m.昵称 !== m.名称 ? `　昵称 ${m.昵称}` : ''}`).join('\n'),
          成员: 行们,
        }
      },
    })

    只读工具({
      name: 'wechat_history',
      description:
        '翻某个聊天/群的最近消息（读本地库，不上窗）。'
        + '群消息会自动标出真正说话的人；卡片、引用、链接会尽量还原成文字，图片/语音/表情包只给类型。'
        + '聊天可以只写几个字，认不出来时会告诉你有哪几个群可选。',
      parameters: 参数表({
        聊天: 聊天参数,
        limit: { type: 'number', description: '要几条，默认 30，最多 500' },
        offset: { type: 'number', description: '往前翻：从第几条开始（0 = 最新的一页）' },
        days: { type: 'number', description: '只要最近几天内的' },
      }),
      execute: async (参数) => {
        const 聊天 = String((参数 && 参数.聊天) || '').trim()
        if (!聊天) return { ok: false, 说: '缺 聊天（群名 / 人名 / wxid 都行）' }
        const r = await 查.消息({
          聊天,
          limit: Math.max(1, Math.min(500, Number((参数 && 参数.limit) || 30))),
          offset: Number((参数 && 参数.offset) || 0),
          days: Number((参数 && 参数.days) || 0),
        })
        if (!r.ok) return r
        const 体 = 取消息(r)
        if (!体.length) return { ok: true, 说: `「${聊天}」这段里没有消息` }
        const 名 = (r.数据 && r.数据.会话) || 聊天
        return {
          ok: true,
          说: `「${名}」最近 ${体.length} 条：\n` + 体.map((d) => 一行消息(d)).join('\n'),
          消息: 体,
          会话: 名,
        }
      },
    })

    只读工具({
      name: 'wechat_today',
      description:
        '「最近都发生了什么」：按会话统计最近 N 天各说了多少条、谁最活跃、最后一句是什么。'
        + '被问「今天有什么重要的」「最近群里有什么动静」时先跑这个，再挑会话用 wechat_history 细看。',
      parameters: 参数表({
        days: { type: 'number', description: '看最近几天，默认 1' },
        含噪音: { type: 'boolean', description: '连公众号/服务号也算上（默认不算）' },
      }),
      execute: async (参数) => {
        const r = await 查.今天({ days: Number((参数 && 参数.days) || 1), 含噪音: !!(参数 && 参数.含噪音) })
        if (!r.ok) return r
        const 行们 = (r.数据 && r.数据.会话) || []
        const 总 = (r.数据 && r.数据.总条数) || 0
        return {
          ok: true,
          说: `${r.说}\n` + (一段统计(行们) || '（这段时间没人说话）'),
          统计: 行们,
        }
      },
    })

    只读工具({
      name: 'wechat_search',
      description:
        '在微信聊天记录里搜关键词（谁在哪天说过、在哪个群提过）。'
        + '不给 聊天 就扫所有会话；翻的范围有限（每间会话最近几百条），要更早就给 深。',
      parameters: 参数表({
        关键词: { type: 'string', description: '要找的字，比如「值日」「交作业」「改课」' },
        聊天: { type: 'string', description: '只在这间聊天/群里搜' },
        limit: { type: 'number', description: '最多命中几条，默认 40' },
        深: { type: 'number', description: '每间会话往前翻多少条，默认 400' },
      }),
      execute: async (参数) => {
        const 词 = String((参数 && 参数.关键词) || '').trim()
        if (!词) return { ok: false, 说: '缺 关键词' }
        const r = await 查.搜索({
          聊天: String((参数 && 参数.聊天) || '').trim(),
          limit: Math.max(1, Math.min(200, Number((参数 && 参数.limit) || 40))),
          深: Math.max(20, Math.min(3000, Number((参数 && 参数.深) || 400))),
        })
        if (!r.ok) return r
        const 行们 = (r.数据 && r.数据.命中) || []
        return {
          ok: true,
          说: 行们.length
            ? `「${词}」命中 ${行们.length} 条：\n`
              + 行们.map((d) => `[${d.会话}] ${d.日期} ${一行消息(d)}`).join('\n')
            : `最近没搜到「${词}」`,
          命中: 行们,
        }
      },
    })

    只读工具({
      name: 'wechat_unread',
      description: '谁的消息我还没看（公众号、服务号、折叠群这类默认不算，要算给 含噪音）。',
      parameters: 参数表({
        含噪音: { type: 'boolean', description: '连公众号/服务号也算上' },
      }),
      execute: async (参数) => {
        const r = await 查.未读({ 含噪音: !!(参数 && 参数.含噪音) })
        if (!r.ok) return r
        const 行们 = (r.数据 && r.数据.未读) || []
        return {
          ok: true,
          说: 行们.length
            ? 行们.map((s) => `${s.名称}：${s.未读} 条未读｜${String(s.摘要 || '').slice(0, 50)}`).join('\n')
            : r.说,
          未读: 行们,
        }
      },
    })

    只读工具({
      name: 'wechat_export',
      description:
        '把某间聊天/群的历史导成 markdown 文件（按天分节），落地到本机。'
        + '想留档、想整理成文档时用；不回 文件 就写到插件的 bridge 目录下。',
      parameters: 参数表({
        聊天: 聊天参数,
        limit: { type: 'number', description: '导出多少条，默认 300' },
        文件: { type: 'string', description: '写到哪个路径（.md）' },
      }),
      execute: async (参数) => {
        const 聊天 = String((参数 && 参数.聊天) || '').trim()
        if (!聊天) return { ok: false, 说: '缺 聊天' }
        const r = await 查.导出({ 聊天, limit: Number((参数 && 参数.limit) || 300), out: String((参数 && 参数.文件) || '') })
        return r
      },
    })
  }

  挂工具()

  // ---------- 挂监听 ----------

  ctx.effect(() => {
    let 摘
    try {
      摘 = ctx.on('session/event', (session, event) => {
        try {
          收到事件(session, event)
        } catch (error) {
          记账(`盯会话出错：${String((error && error.message) || error)}`)
        }
      })
      记账('session/event 订阅成功')
    } catch (error) {
      记账('session/event 订阅失败：' + String((error && error.message) || error))
      return
    }
    return () => {
      try {
        if (typeof 摘 === 'function') 摘()
      } catch (error) {}
    }
  }, 'wechat-bridge: 盯伙伴说话')
  记账('已挂 session/event 监听')

  ctx.effect(() => () => {
    try {
      if (桥进程) 桥进程.kill()
    } catch (error) {}
  }, 'wechat-bridge: 收尾')

  try {
    if (!existsSync(配置文件)) 写配置(读配置())
  } catch (error) {
    写配置(读配置())
  }

  const 配置 = 读配置()
  记账(
    `已装好 v${插件版本}｜总开关 ${配置.总开关 ? '开' : '关'}｜${配置.试运行 ? '试运行' : '真发'}｜`
      + `名单 ${配置.名单.length} 个｜不回 ${配置.屏蔽.length} 个｜venv ${venv就绪() ? '就绪' : '没建'}`,
  )

  return { 记账, 概况, 转入消息, 收到事件, 启动桥接, 停止桥接, 装依赖, 桥状态, 日志, 查, 开聊, 停聊 }}
