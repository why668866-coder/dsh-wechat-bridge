// DSH「通到微信」· 查历史那一半
//
// 桥接（wechat_bridge.py）只管「实时收 + 发」，要起 GUI、要 UIA，还慢。
// 翻历史用不着那些 —— 直接让 Python 读本地库就行，所以单独一个模块：
//   · 给伙伴挂 wechat_* 一组工具（看会话 / 翻群聊 / 搜关键词 / 今天有什么 / 谁没读）
//   · 给设置页挂 /dsh-wechat-bridge/query 路由（页面上的「消息查询」页签用）
//
// 下面这些都通过 bridge/wxcli.py 跑：一条子命令 = 一次进程，输出 JSON。
// Python 解释器复用宿主那半挑好的那个（venv / 设置里的 / 自带的）。

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const 插件根 = dirname(dirname(fileURLToPath(import.meta.url)))
const CLI脚本 = join(插件根, 'bridge', 'wxcli.py')

/** wxcli 承认的全部子命令 —— 别让工具参数把它引到别处去。 */
export const 子命令 = [
  'whoami', 'ping', 'sessions', 'groups', 'members',
  'contacts', 'messages', 'today', 'search', 'unread', 'export',
]

const 参数名清单 = ['limit', 'offset', 'days', 'deep', 'len', 'compact', 'match', 'chat', 'out', 'noise']

/** 把工具参数翻成 argv（只放行白名单里的，且一律转字符串） */
const 拼参数 = (cmd, 参数 = {}) => {
  const a = []
  for (const k of 参数名清单) {
    const v = 参数[k]
    if (v === undefined || v === null || v === '') continue
    if (k === 'compact' || k === 'noise') {
      if (v === true || v === 'true' || v === 1 || v === '1') a.push('--' + k)
      continue
    }
    a.push('--' + k, String(v))
  }
  return a
}

/**
 * 建一个「查微信库」的执行器。
 * @param {object} 选项
 * @param {() => string} 选项.取python  运行时拿当前该用的 python 路径（可能为空 = 还没装）
 * @param {(t: string) => void} [选项.记账]
 */
export function 造查询器({ 取python, 记账 = () => {} }) {
  /** 最近一次调用：给设置页显示「刚才查了什么」，出问题好排查。 */
  const 最近 = { 命令: '', 说: '', 用时: 0, 时间: '' }

  const 跑一次 = (cmd, 参数 = {}, opt = {}) =>
    new Promise((resolve) => {
      const py = String(取python() || '')
      if (!py) {
        return resolve({ ok: false, 说: '还没有能跑微信库的 Python：去设置页点「装依赖」，或者填一个装了 wechatauto 的解释器' })
      }
      if (!existsSync(CLI脚本)) {
        return resolve({ ok: false, 说: `缺文件：${CLI脚本}（插件装坏了，重装一遍）` })
      }
      const argv = [CLI脚本, cmd, ...拼参数(cmd, 参数)]
      const 超时 = Math.max(3000, Math.min(60000, Number(opt.超时) || 20000))
      const 开始 = Date.now()
      const 收尾失败 = (原) => {
        const msg = String(原 || '没有输出').trim()
        最近.命令 = `${cmd} ${argv.slice(2).join(' ')}`.trim()
        最近.用时 = Date.now() - 开始
        最近.时间 = new Date().toLocaleTimeString('zh-CN', { hour12: false })
        最近.说 = '读不出来'
        记账(`查微信库失败（${cmd}）：${msg.slice(0, 160)}`)
        resolve({
          ok: false,
          说: `查微信库失败：${msg.slice(0, 300)}（解释器：${py}）`,
        })
      }
      try {
        execFile(
          py,
          argv,
          {
            windowsHide: true,
            timeout: 超时,
            maxBuffer: 32 * 1024 * 1024,
            env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
          },
          (err, stdout, stderr) => {
            const 用时 = Date.now() - 开始
            最近.命令 = `${cmd} ${argv.slice(2).join(' ')}`.trim()
            最近.用时 = 用时
            最近.时间 = new Date().toLocaleTimeString('zh-CN', { hour12: false })
            const 文本 = String(stdout || '').trim()
            let 回 = null
            try {
              回 = JSON.parse(文本.split('\n').filter(Boolean).pop() || '')
            } catch (error) {
              回 = null
            }
            if (!回) {
              const 原 = String(stderr || (err && err.message) || '').trim()
              最近.说 = '读不出来'
              记账(`查微信库失败（${cmd}）：${原.slice(0, 160)}`)
              return resolve({
                ok: false,
                说: `查微信库失败：${原.slice(0, 300) || '没有输出'}（解释器：${py}）`,
              })
            }
            最近.说 = String(回.说 || '')
            resolve({ ...回, 用时 })
          },
        )
      } catch (error) {
        // 某些沙箱 / 安全软件会让 spawn 同步抛（EPERM），别让它把整页带崩
        收尾失败((error && error.message) || error)
      }
    })

  return {
    最近: () => ({ ...最近 }),

    // ---------- 给工具用的几个现成动作 ----------

    /** 当前账号 + 能不能读库 */
    探活: () => 跑一次('whoami', {}, { 超时: 12000 }),

    /** 最近会话（带未读数） */
    会话: (o = {}) => 跑一次('sessions', { limit: o.limit || 40, noise: o.含噪音 }),

    /** 群列表 */
    群: (o = {}) => 跑一次('groups', { match: o.匹配 }),

    /** 群成员 */
    成员: (o = {}) => 跑一次('members', { chat: o.群 }),

    /** 某个聊天的消息 */
    消息: (o = {}) =>
      跑一次('messages', {
        chat: o.聊天,
        limit: o.limit || 30,
        offset: o.offset || 0,
        days: o.days || 0,
        compact: true,
        len: o.len || 200,
      }),

    /** 最近 N 天各会话的量 */
    今天: (o = {}) => 跑一次('today', { days: o.days || 1, noise: o.含噪音 }),

    /** 全文搜（抽样扫最近消息） */
    搜索: (o = {}) =>
      跑一次('search', { chat: o.聊天 || '', limit: o.limit || 40, deep: o.深 || 400, len: o.len || 200 }),

    /** 未读 */
    未读: (o = {}) => 跑一次('unread', { noise: o.含噪音 }),

    /** 联系人搜索 */
    联系人: (o = {}) => 跑一次('contacts', { match: o.关键词 }),

    /** 导出 markdown */
    导出: (o = {}) => 跑一次('export', { chat: o.聊天, limit: o.limit || 300, out: o.out || '' }, { 超时: 45000 }),

    /** 原样跑子命令（设置页「手动跑一条」用） */
    原样: (cmd, 参数 = {}) => (子命令.includes(cmd) ? 跑一次(cmd, 参数) : Promise.resolve({ ok: false, 说: `没有这个子命令：${cmd}` })),
  }
}

/** 把一条消息压成一行给人看：「12:49 小明：今天的作业是什么…」 */
export const 一行消息 = (d, 长度 = 120) => {
  const 头 = `${d.时刻 || '??:??'} ${d.说话人 || '某人'}`
  const 身 = String(d.正文 || '').replace(/\s+/g, ' ').trim()
  return `${头}：${身.length > 长度 ? 身.slice(0, 长度) + '…' : 身}`
}

/** 从 {ok, 数据} 里挖出消息数组（wxcli 的 messages 是 数据.消息，出错时可能是 [{错误}]） */
export const 取消息 = (r) => {
  const 体 = (r && r.数据 && (r.数据.消息 || r.数据[0])) || []
  return Array.isArray(体) ? 体.filter((x) => x && !x.错误) : []
}

/** 把统计结果压成几行文本（工具输出用） */
export const 一段统计 = (行们 = [], 上限 = 12) =>
  行们
    .slice(0, 上限)
    .map((r) => {
      const 谁 = (r.活跃的人 || []).slice(0, 3).map((x) => `${x.人}(${x.条数})`).join('、')
      return `· ${r.名称}：${r.条数} 条（${r.第一句}→${r.最后一句}）${谁 ? `｜${谁}` : ''}\n  ${String(r.最后一条 || '').replace(/\s+/g, ' ')}`
    })
    .join('\n')
