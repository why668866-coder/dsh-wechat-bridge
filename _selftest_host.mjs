// 拿真插件文件跑一遍宿主侧：建一个假 ctx，把 apply() 走通，
// 再用 history.js 的查询器打桥接 CLI —— 验证 host/history 那层没写坏。
// 只验「挂载 / 路由 / 白名单」，不需要真的微信库；探活和群查询失败只当提示。
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'

const 根 = path.resolve(path.dirname(fileURLToPath(import.meta.url)))
// 指向解释器的环境变量 DSH_BRIDGE_PYTHON（留空就用 PATH 里的 python）。
// 没有装 wechatauto 的机器上探活 / 群查询会失败，这里只当提示，不算失败项。
const PY = process.env.DSH_BRIDGE_PYTHON || 'python'
const 失败 = []

function 检查(名, 条件, 细节 = '') {
  if (条件) console.log('OK   ' + 名)
  else { console.log('FAIL ' + 名 + (细节 ? '  → ' + 细节 : '')); 失败.push(名) }
}

// ---- history.js ----
const 史 = await import(pathToFileURL(path.join(根, 'lib/history.js')).href)
const 有 = (n) => typeof 史[n] === 'function'
检查('history.js 导出 造查询器', 有('造查询器'))
检查('history.js 导出 一行消息/一段统计/取消息',
  ['一行消息', '一段统计', '取消息'].every((n) => typeof 史[n] === 'function' || typeof 史[n] === 'object' || typeof 史[n] !== 'undefined'))

const 调用 = []
const 查 = 史.造查询器({
  取python: () => PY,
  记账: (条目) => 调用.push(条目),
})
检查('造查询器 返回一堆方法', typeof 查 === 'object' && typeof 查.探活 === 'function')

const 探 = await 查.探活()
console.log((探 && 探.ok ? 'OK   ' : 'SKIP ') + '探活（没装依赖 / 没登录微信时失败是正常的）' +
  (探 && !探.ok ? ' → ' + String(探.说 || '').slice(0, 120) : ''))

const 群 = await 查.群({ limit: 3 })
console.log((群 && 群.ok ? 'OK   ' : 'SKIP ') + '群查询（除依赖外，还得有已登录的微信）' +
  (群 && !群.ok ? ' → ' + String(群.说 || '').slice(0, 120) : ''))
// 「原样」是给 /query 路由用的通用入口：它自己按白名单校验 cmd 和参数。
检查('造查询器 有「原样」入口', typeof 查.原样 === 'function')

const 错命令 = await 查.原样('rm -rf /', {})
检查('白名单挡掉怪命令', !错命令 || 错命令.ok !== true, JSON.stringify(错命令).slice(0, 160))

// ---- host.js：用假 ctx 走一遍 apply ----
const 日志 = []
const 工具表 = new Map()
const 路由表 = new Map()

function 假ctx() {
  const ctx = {
    根, log: (...a) => 日志.push(a.join(' ')),
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {} },
    on() {}, get: () => undefined,
    tools: { register(t) { 工具表.set(t.name, t) }, get: (n) => 工具表.get(n) },
    webServer: {
      register(p) { const 键 = typeof p === 'string' ? p : p.path; 路由表.set(键, p); return () => {} },
      route(路径, 处理) { 路由表.set(路径, { path: 路径, handler: 处理 }); return () => {} },
      remove() {},
    },
    sessions: { 会话: [], get: () => undefined, add: () => {}, list: () => [] },
    agents: { list: () => [], get: () => undefined },
    workspaceRegistry: { list: () => [], current: () => ({}) },
    sessionTitle: { get: () => '', titleOf: () => '' },
    timer: { setTimeout, setInterval, clearTimeout, clearInterval },
    provide() {}, emit() {}, emitSync() {}, reflect: { provide() {}, set() {} },
  }
  return ctx
}

let 模块
try {
  模块 = await import(pathToFileURL(path.join(根, 'lib/host.js')).href)
  检查('host.js 可被 import', true)
} catch (e) {
  检查('host.js 可被 import', false, e.message)
}

if (模块) {
  检查('导出 name', 模块.name === 'wechat-bridge', String(模块.name))
  检查('导出 inject 含 tools', Array.isArray(模块.inject) && 模块.inject.includes('tools'))
  检查('导出 apply', typeof 模块.apply === 'function')

  if (typeof 模块.apply === 'function') {
    try {
      const r = 模块.apply(假ctx())
      if (r && typeof r.then === 'function') await r
      检查('apply() 跑通', true)
    } catch (e) {
      检查('apply() 跑通', false, e.message + '\n' + (e.stack || '').split('\n').slice(0, 4).join('\n'))
    }
    const 新工具 = ['wechat_chats', 'wechat_groups', 'wechat_members', 'wechat_history',
      'wechat_today', 'wechat_search', 'wechat_unread', 'wechat_export']
    检查('8 个新工具都挂上了', 新工具.every((n) => 工具表.has(n)),
      '缺：' + 新工具.filter((n) => !工具表.has(n)).join(','))
    检查('/query 路由挂上了', [...路由表.keys()].some((k) => String(k).includes('/query')),
      [...路由表.keys()].join(' '))
  }
}

console.log('\n失败项：' + 失败.length + (失败.length ? ' → ' + 失败.join(' | ') : ''))
process.exit(失败.length ? 1 : 0)
