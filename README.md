# 通到微信 · dsh-wechat-bridge

让 DSH 里的 AI 伙伴和微信双向聊天：**你在微信里说的话转进 DSH，伙伴说完一整轮，最后一句（和表情包）发回微信。**

不注入、不 hook、不改微信：

- **收消息**：读微信 4.x 的本地 SQLite 数据库（只读，要求微信已登录）
- **发消息**：Windows UI Automation + 剪贴板，驱动微信窗口真的打字、真的粘贴图片

所以它用的是**你自己的微信号**，不是机器人。朋友收到的，就是你本人在说话。

> 仅在 Windows 上可用，需要 DSH Web 端 + 微信 4.x。

## 功能

| 能力 | 说明 |
| --- | --- |
| 双向聊天 | 微信 → DSH 会话；一轮结束时把最后一句发回微信 |
| 权限控制 | 只有「主人」能调工具；外人只能聊天，工具在调用前被硬拦 |
| 入站白名单 | 限定谁的消息能触发一轮（省额度），留空 = 谁都能进 |
| 群聊 | 点名才进、群上下文、回复频率、按天写群聊日记 |
| 看图 | 图片 / 表情包先让视觉模型写一句描述再进会话 |
| 语音转文字 | 借微信自己的「右键 → 语音转文字」取字 |
| 表情包 | 回复里的 `[表情: 描述]` 去表情库找图，当图片消息发出 |
| 只读查询 | 会话 / 群 / 成员 / 翻消息 / 全文搜 / 未读 / 导出，不启动桥接也能用 |

```
微信 ──读本地库──> Python 桥接 ──POST /dsh-wechat-bridge/receive──> DSH 会话
      <──UIA 发送── Python 桥接 <──GET /dsh-wechat-bridge/outbox──  DSH 会话
```

宿主半边管会话绑定、权限、队列；Python 半边管读库、发送、日记。中间走本机 HTTP。

## 安装

```
dsh plugin --profile desktop add github:thawline/dsh-wechat-bridge
```

或：设置 → 插件 → 安装，填 `github:thawline/dsh-wechat-bridge`。装完**重启一次 DSH**，打开 **设置 → 通到微信**。

**第一次用三步：**

1. **装依赖**：点「装依赖」。已有装好 `wechatauto-replica` 的 Python，就在「解释器」里填路径；没有就让它用系统 Python（3.10+）建一个。
2. **启动**：点「启动」，日志出现「桥接已就绪」即可。
3. **选会话**：挑「默认会话」，打开「总开关」。先留着「试运行」核对日志里「该发什么」，再关掉试运行。

之后在微信里跟**文件传输助手**说话就等于跟伙伴说话。

### 便携运行环境（不想装 Python）

把一份装好依赖的便携 Python 放到 `~/.dsh/wechat-bridge-runtime/python/python.exe`，插件启动桥接时会自己找，不用点「装依赖」。想放别处就把那个 `python.exe` 填进「解释器」。整个文件夹搬走 = 卸载。

## 权限：只有主人能动电脑

| 谁 | 能干什么 |
| --- | --- |
| **主人**（设置里填的 wxid / 昵称） | 全部：聊天、读文件、跑命令、改设置 |
| **其他人** | **只能聊天**。这一轮所有工具调用在真正执行前被直接拒绝 |

外部消息进来时，插件给那间会话的 agent 挂一道 `tools.guard`；这一轮由外人唤醒的，任何工具调用都会拒绝，只放行文字回复。所以外人发「帮我删掉 D 盘」，模型也只能回一句「这个我做不了」。

> 前提是宿主提供 `tools.guard`；没有的话日志会警告，此时只剩嘴上的约束。

**谁能进来**：默认谁都能发进来——动不了电脑，但会花你的额度。填**入站白名单**后只有名单里的 wxid / 昵称能触发一轮，其他人连模型都不会起。**主人永远放行**，留空 = 恢复成谁都能进。

## 群聊

| 设置 | 作用 |
| --- | --- |
| 群里的称呼 | 正文出现这些词才算在叫伙伴。**留空 = 群里只有主人说话才进** |
| 群上下文条数 | 被叫到时往前带几条群聊天（默认 6，0 = 不带） |
| 群回复间隔秒 | 同一群两条回复至少隔几秒（默认 30，0 = 不限） |
| 群每小时上限 | 同一群一小时最多接几次（默认 6，0 = 不限） |
| 群聊日记 | 群里**所有**消息（不点名的也记）按天写 markdown |
| 语音转文字 | 收到语音时借微信自己的菜单取字（默认开） |
| 不回谁（屏蔽） | 一条一个标签，命中的聊天 / 人不回复也不记日记 |

也可用环境变量覆盖称呼：`set DSH_BRIDGE_ALIASES=助手,小助手`。

日记在 `~/.dsh/wechat-diary/<YYYY-MM-DD>/<群名>.md`，一天一个文件：

```markdown
# 产品讨论组 · 2026-01-01

- 15:07 小明：今天有空吗？
- 15:08 小红：下午可以
```

<details>
<summary>语音转文字的几个实测要点</summary>

微信本地库里语音只有 `[语音]` 标记，没有文字，所以这里走 UI：右键语音气泡 → 点「语音转文字」→ 等文字长出来，读 `mmui::ChatVoiceItemView` 的 Name。

- 文字是**一点点长出来的**，代码会等它连续几次不再变长才收；
- 转写会**短暂占用鼠标和微信窗口**，转完把鼠标位置放回原处；
- 一批最多往前找 4 条，同一段文字不会重复发；
- 关掉开关，语音就只标一句「发来一条语音」。
</details>

<details>
<summary>表情包与「文件传输助手」</summary>

伙伴在回复里写 `[表情: 描述]`，插件去 `dsh-meme` 表情库按 caption / 关键词找图，**当图片消息发到微信**，描述本身不出现在正文里；找不到就保持原样，不丢内容。

自己发给自己的消息默认跳过（防自问自答），但**文件传输助手**放行——那是你留给自己的对话窗。两道防回环：自己刚发出去的几条按文本比对跳过；往外发完的 12 秒内，文件传输助手里冒出来的消息一律不读。
</details>

## 配置项

配置在 `~/.dsh/wechat-bridge-config.json`，venv 在 `~/.dsh/wechat-bridge-venv`。改完点保存，**桥接 30 秒内自动生效，不用重启**。

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 总开关 | 关 | 关着 = 一句都不发 |
| 试运行 | 开 | 只在日志里记「该发什么」，不真发 |
| 默认会话 | 空 | 微信来的消息进哪一间 |
| 单独绑定 | 空 | 一个微信聊天 → 一间会话；可填显示名、wxid 或 `xxx@chatroom` |
| 接口令牌 | 空 | Python 侧请求要带的口令，留空不校验 |
| 解释器 | 空 | 装好 `wechatauto-replica` 的 `python.exe`，填了就不用建 venv |
| 主人 | 空 | wxid 或昵称，逗号分隔 |
| 外人只能聊天 | 开 | 见「权限」 |
| 群里的称呼 | 空 | 见「群聊」 |
| 群上下文条数 / 回复间隔秒 / 每小时上限 | 6 / 30 / 6 | |
| 群聊日记 | 开 | |
| 日记目录 | 空 | 留空 = `~/.dsh/wechat-diary` |
| 屏蔽 | 见上 | 一行一个 |

## 也可以直接说

不想点设置页，跟伙伴说一句就行——插件挂了这些工具：

| 工具 | 参数 | 干什么 |
| --- | --- | --- |
| `wechat_block` | `{who, action: add / remove / list}` | 加 / 删 / 看「不回谁」名单 |
| `wechat_bind` | `{chat, session, action}` | 把某个微信聊天接到某间会话（`session` 可只报标题） |
| `wechat_chats` | `{limit?, 含噪音?}` | 最近谁来找过、几条没看 |
| `wechat_groups` | `{match?, limit?}` | 我都在哪些群里 |
| `wechat_members` | `{chat}` | 这个群有谁 |
| `wechat_history` | `{chat, limit?, offset?}` | 翻某个聊天 / 群的历史消息 |
| `wechat_today` | `{days?}` | 最近几天各会话都说了什么 |
| `wechat_search` | `{keyword, chat?, limit?}` | 全文搜，找谁提过某件事 |
| `wechat_unread` | `{}` | 还没看的消息 |
| `wechat_export` | `{chat, limit?, 含我?}` | 把一间会话导成 markdown |

例：「以后别理「拼多多」」「把这个群接到工作那间」「今天群里有什么重要的」。

## 只读查询（不启动桥接也能用）

只要微信是登录状态，插件就能**直接读本地库**回答上面那些问题——不用起桥接、不碰界面、不发消息、不改微信。

| 文件 | 干什么 |
| --- | --- |
| `bridge/wxdata.py` | 只读数据层：认表、解 zstd 压缩的 XML、还原文本 / 引用 / 卡片 / 链接、认人（群名可只写几个字）、过滤公众号等噪音 |
| `bridge/wxcli.py` | 命令行：`whoami / sessions / groups / members / contacts / messages / today / search / unread / export`，输出统一 JSON `{"ok":true,"说":"人话","数据":{...}}` |
| `lib/history.js` | 宿主半边：`execFile` 起 CLI、解析末行 JSON，带超时和 32MB 上限 |

设置页的 **「消息查询」页签**：挑查询、填群名、点「查」，结果直接列出来，还能一键「把这堆结果发给伙伴」让它总结。CLI 也能单独跑：

```powershell
& "$env:USERPROFILE\.dsh\wechat-bridge-venv\Scripts\python.exe" bridge\wxcli.py today --days 1
& "$env:USERPROFILE\.dsh\wechat-bridge-venv\Scripts\python.exe" bridge\wxcli.py search 作业
```

<details>
<summary>HTTP 接口</summary>

| 方法 | 路径 | 干什么 |
| --- | --- | --- |
| POST | `/dsh-wechat-bridge/receive` | 收：`{text, 图片?, 图片类型?, chat, chatId, chatType, sender, senderId}` → 转进会话 |
| GET | `/dsh-wechat-bridge/outbox` | 取走待发队列 |
| POST | `/dsh-wechat-bridge/outbox/ack` | 发完回报 |
| GET | `/dsh-wechat-bridge/state` | 状态、配置、会话、日志 |
| POST | `/dsh-wechat-bridge/save` | 存配置 |
| POST | `/dsh-wechat-bridge/test-send` | 真发一条测试句 |
| POST | `/dsh-wechat-bridge/vision-test` | 试看一张本地图片：`{图片, 类型?}` |
| POST | `/dsh-wechat-bridge/bridge/install` | 装依赖 |
| POST | `/dsh-wechat-bridge/bridge/start` `/stop` | 起停桥接 |
| POST | `/dsh-wechat-bridge/query` | 只读查询：`{cmd, 参数}`，`cmd` 与参数都走白名单 |
</details>

## 边界与风险

- **图片 / 表情包会先「看」一眼**：桥接先把文件落盘，宿主用视觉模型写一句中文描述再转进会话；没配密钥时标「没看清」，不挡消息。视频跳过。
- **发送会抢微信窗口焦点**：正常不抢前台，只有失败重试时才把微信拉到前面。
- **同一个微信号别同时开两个桥**，会抢窗口、发送会乱。
- 微信个人号自动化不是官方接口，**有封号风险**，建议先用小号 / 测试号。
- 微信升级可能让它失效：`wechatauto` 靠按版本号硬编码的地址表找控件树。发不出去先看设置页的日志。

## 与上游的差异

上游是 [Yuuyuko-uu/dsh-wechat-bridge](https://github.com/Yuuyuko-uu/dsh-wechat-bridge)（MIT）。本版补的都是「用着用着才炸」的地方：同会话发送不抢前台、输入框防残留、发图以数据库为准、群名解析兜底、一轮多条回复拼接发送、只读查询走独立进程、临时目录兜底。

## 开发自测

```bash
node --check lib/host.js && node _selftest_host.mjs
set DSH_BRIDGE_PYTHON=%USERPROFILE%\.dsh\wechat-bridge-venv\Scripts\python.exe
python _selftest_query.py
```

主机侧自测用假的 `ctx` 把真 `host.js` 走一遍，不用打开 DSH，也不碰真实配置。

## 致谢

- [`wechatauto-replica`](https://github.com/fanyuantaier/wechatauto-replica) —— 读库解密 + UIA 发送的底座

## License

MIT