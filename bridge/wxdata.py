#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wxdata —— 微信本地库的只读数据层（不需要起 GUI、不需要 UIA）

这一层专门放「查历史」要用的东西：会话、群、联系人、按人/按群翻消息、
全文搜索、统计、未读、导出。全部只读，一上来就能用，桥接（收/发）挂没挂都不影响。

设计要点：
  · 一切通过 wechatauto.WeChatDB 走，它自己处理解密、多分片、WAL。
  · 微信会把 4.x 的正文按 zstd 压进 BLOB，这里统一解出来再当文本/XML 用。
  · 群消息正文形如 "wxid_xxx:\\n正文"，这里拆出真正的说话人和正文。
  · 一次调用只开一个 WeChatDB（初始化 ~0.2s），批处理都用同一个 handle。
"""

from __future__ import annotations

import hashlib
import html
import json
import os
import re
import time

# ---------- 类型 ----------

# local_type 是复合值：低 32 位才是真类型；高 32 位是子类型/额外标记
类型名 = {
    1: "文本",
    3: "图片",
    34: "语音",
    42: "名片",
    43: "视频",
    47: "动画表情",
    48: "位置",
    49: "文件/链接/卡片",
    50: "通话",
    10000: "系统消息",
    10002: "系统消息",
}

# 这些类型在正文里没有可读内容，只报个类型名
无正文类型 = {"图片", "语音", "视频", "动画表情", "位置", "通话", "系统消息"}

# 有 XML 正文、要自己去库里挖原文的类型（WeChatDB 会把它们统一换成占位符）
富正文类型 = {43, 47, 48, 49, 50}


def 真类型(local_type) -> int:
    """local_type 可能是 57<<32|49 这种复合值，取低 32 位。"""
    try:
        v = int(local_type)
    except Exception:
        return 0
    return v & 0xFFFFFFFF if v > 0xFFFFFFFF else v


def 类型显示(local_type, 兜底: str = "") -> str:
    t = 真类型(local_type)
    return 类型名.get(t, 兜底 or (str(t) if t else "未知"))


# ---------- BLOB 解压 ----------

try:  # Python ≥ 3.14 自带，别装第三方
    from compression import zstd as _zstd  # type: ignore
except Exception:  # pragma: no cover
    _zstd = None

if _zstd is None:  # pragma: no cover - 老 Python 兜底
    try:
        import zstandard as _zstd  # type: ignore
    except Exception:
        _zstd = None

_ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"


def 解压(blob):
    """微信 4.x 把富媒体/卡片正文存成 zstd BLOB；不是就原样返回。"""
    if not isinstance(blob, (bytes, bytearray, memoryview)):
        return blob
    raw = bytes(blob)
    if len(raw) < 4 or raw[:4] != _ZSTD_MAGIC:
        return raw
    if _zstd is None:
        return raw
    try:
        if hasattr(_zstd, "decompress"):
            return _zstd.decompress(raw)
        d = _zstd.ZstdDecompressor()
        return d.decompress(raw, max_output_size=32 * 1024 * 1024)
    except Exception:
        return raw


def 转文本(v) -> str:
    v = 解压(v)
    if isinstance(v, (bytes, bytearray, memoryview)):
        for enc in ("utf-8", "utf-16-le", "gbk"):
            try:
                return bytes(v).decode(enc)
            except Exception:
                continue
        return ""
    return "" if v is None else str(v)


# ---------- 正文清洗 ----------

_提及 = re.compile(r"wxid_[0-9a-zA-Z_-]+[:\uff1a]?")
_at标签 = re.compile(r"@[^\s@]{1,24}\s?")
_引用块 = re.compile(r"<refermsg>.*?</refermsg>", re.S)


def 洗文本(t: str) -> str:
    """去掉 @ 机器 id、多余空白。"""
    t = _提及.sub("", t or "")
    t = _at标签.sub("", t)
    return " ".join(t.split()).strip()


def _取(pat: str, s: str, 默认: str = "") -> str:
    m = re.search(pat, s, re.S)
    return html.unescape(m.group(1)).strip() if m else 默认


_群前缀 = re.compile(r"^(wxid_[0-9a-zA-Z_-]+|qq[0-9]+)[:\uff1a]\s*")


def 解析正文(类型: str, raw) -> dict:
    """
    把一行的 content 拆成 {正文, 引用, 标题, 链接}。
    文本：群消息带 "wxid:\n" 前缀；卡片/链接/引用是 XML；其余按住类型给占位符。
    """
    s = 转文本(raw)
    # 群消息的正文前面挂着 "wxid_xxx:\n"，先剥掉，不然带 XML 的会被判成纯文本
    s = _群前缀.sub("", s or "", count=1)
    out = {"正文": "", "引用": "", "标题": "", "链接": ""}
    if 类型 in 无正文类型:
        out["正文"] = {"图片": "[图片]", "语音": "[语音]", "视频": "[视频]",
                       "动画表情": "[动画表情]", "位置": "[位置]", "通话": "[通话]",
                       "系统消息": ""}.get(类型, "[%s]" % 类型)
        return out
    if s.lstrip().startswith("<"):
        out["引用"] = 洗文本(_取(r"<refermsg>.*?<content>(.*?)</content>", s))
        out["标题"] = _取(r"<title>(.*?)</title>", s) or _取(r"<title[^>]*><!\[CDATA\[(.*?)\]\]></title>", s)
        out["链接"] = _取(r"<url>(.*?)</url>", s) or _取(r'<url[^>]*><!\[CDATA\[(.*?)\]\]></url>', s)
        if out["标题"]:
            # 文件/合并转发/链接的区分靠 title 之外的两个线索：<type>6</type> 是文件，
            # <type>19</type> 是「群聊的聊天记录」，链接则带 action=view + url。
            附加 = ""
            if re.search(r"<type>\s*19\s*</type>", s):
                附加 = "［聊天记录］"
            elif re.search(r"<type>\s*6\s*</type>", s):
                附加 = "［文件］"
            elif out["链接"] and "support.weixin.qq.com" not in out["链接"]:
                附加 = ""
            out["正文"] = ("（引用：%s）%s" % (out["引用"], out["标题"])) if out["引用"] else (附加 + out["标题"])
        elif out["引用"]:
            out["正文"] = "（引用：%s）" % out["引用"]
        else:
            # 兜底：把 XML 标签剥掉，至少留点人话
            剥 = re.sub(r"<[^>]+>", " ", s)
            out["正文"] = 洗文本(html.unescape(剥))[:500]
        return out
    if 类型 == "文件/链接/卡片":
        # 走到这里说明原文是空的或只有占位符 —— 保持可读，别吐空串
        干净 = 洗文本(s)
        out["正文"] = ("[卡片]" if 干净 in ("", "[文件/链接/卡片]") else 干净)
        return out
    out["正文"] = 洗文本(s)
    return out


# ---------- 主体 ----------

class 微信数据:
    """包一层 WeChatDB，顺手做名称缓存和常用派生。"""

    def __init__(self, db=None):
        if db is None:
            from wechatauto import WeChatDB  # 延迟导入：没装也不影响 import 本模块

            db = WeChatDB()
        self.db = db
        self.me = getattr(db, "wxid", "") or ""
        self._名缓存: dict[str, str] = {}
        self._群名缓存: dict[str, str] = {}
        try:
            info = db.get_self_info() or {}
            self.我的昵称 = info.get("nick_name") or info.get("remark") or self.me
        except Exception:
            self.我的昵称 = self.me

    # ---- 名字 ----

    def 名字(self, username: str, 备注优先: bool = True) -> str:
        u = str(username or "").strip()
        if not u:
            return ""
        if u in self._名缓存:
            return self._名缓存[u]
        name = ""
        try:
            if u.endswith("@chatroom"):
                if u not in self._群名缓存:
                    self._群名缓存[u] = self.db.group_id_to_name(u) or ""
                name = self._群名缓存[u]
            else:
                name = self.db.get_nickname(u) or ""
        except Exception:
            name = ""
        if name:
            self._名缓存[u] = name
        return name or u

    def 说的人(self, username: str) -> str:
        n = self.名字(username)
        return "我" if username == self.me else (n or username)

    # ---- 会话 ----

    def 会话(self, limit: int = 50) -> list[dict]:
        try:
            rows = self.db.get_sessions(limit=int(limit) or 50)
        except Exception:
            rows = []
        out = []
        for r in rows or []:
            u = r.get("username") or ""
            if not u:
                continue
            out.append({
                "id": u,
                "名称": self.名字(u),
                "摘要": (r.get("summary") or "").replace("\n", " ")[:80],
                "时间": float(r.get("last_time") or 0),
                "未读": int(r.get("unread") or 0),
                "群": u.endswith("@chatroom"),
            })
        out.sort(key=lambda x: x["时间"], reverse=True)
        return out

    # ---- 群 / 联系人 ----

    def 群列表(self) -> list[dict]:
        try:
            rows = self.db.get_groups() or []
        except Exception:
            rows = []
        out = []
        for g in rows:
            u = g.get("username") or ""
            if not u:
                continue
            self._群名缓存[u] = g.get("name") or self._群名缓存.get(u, "")
            out.append({
                "id": u,
                "名称": g.get("name") or u,
                "群主": g.get("owner") or "",
                "人数": int(g.get("member_count") or len(g.get("members") or [])),
            })
        out.sort(key=lambda x: (-x["人数"], x["名称"]))
        return out

    def 群成员(self, 群: str) -> list[dict]:
        u = self.解析会话(群)
        if not u.endswith("@chatroom"):
            return []
        try:
            rows = self.db.get_group_members(u) or []
        except Exception:
            return []
        return [{
            "id": m.get("username") or "",
            "名称": m.get("remark") or m.get("nick_name") or m.get("username") or "",
            "昵称": m.get("nick_name") or "",
            "备注": m.get("remark") or "",
            "群主": bool(m.get("is_owner")),
        } for m in rows]

    def 找联系人(self, 关键词: str, 上限: int = 20) -> list[dict]:
        k = str(关键词 or "").strip()
        if not k:
            return []
        try:
            rows = self.db.search_contact(k) or []
        except Exception:
            rows = []
        return [{
            "id": r.get("username") or "",
            "名称": r.get("remark") or r.get("nick_name") or r.get("username") or "",
            "昵称": r.get("nick_name") or "",
            "备注": r.get("remark") or "",
        } for r in rows][:上限]

    # ---- 解析「人话 → id」 ----

    def 解析会话(self, 给) -> str:
        """
        接受 wxid / xxx@chatroom / 群名 / 群名片段 / 备注 / 昵称，尽量换成底层 id。
        换不出来就原样返回（让上层拿它当显示名试）。
        """
        s = str(给 or "").strip()
        if not s:
            return ""
        if s.endswith("@chatroom") or s.startswith("wxid_") or s in ("filehelper", "weixin"):
            return s
        # 群名精确 → 群名包含
        try:
            群 = self.db.get_groups() or []
        except Exception:
            群 = []
        for g in 群:
            if (g.get("name") or "") == s:
                return g.get("username") or s
        含 = [g for g in 群 if s and s in (g.get("name") or "")]
        if len(含) == 1:
            return 含[0].get("username") or s
        # 联系人：备注/昵称精确 → 模糊
        try:
            hit = self.db.username_by_nickname(s)
            if hit:
                return hit
        except Exception:
            pass
        try:
            rows = self.db.search_contact(s) or []
        except Exception:
            rows = []
        if len(rows) == 1:
            return rows[0].get("username") or s
        if rows:
            精确 = [r for r in rows if s in ((r.get("remark") or "") + (r.get("nick_name") or ""))]
            if len(精确) == 1:
                return 精确[0].get("username") or s
        return s

    # ---- 消息 ----

    def _原始行(self, 用户名: str, 起: float, 止: float) -> dict:
        """
        直接读 message 分片拿到**未加工**的 message_content。

        为什么要自己读：WeChatDB.get_messages() 会把卡片/文件/合并转发的正文
        统一换成 "[文件/链接/卡片]" 这种占位符，标题、文件名、url 全丢了。
        这里只补那几行的原文，其余仍走 get_messages（它把分片、排序、sender 都处理好了）。
        """
        import hashlib

        db = self.db
        表名 = "Msg_" + hashlib.md5(str(用户名).encode("utf-8")).hexdigest()
        结果 = {}
        文件们 = getattr(db, "_db_files", []) or []
        for rel, path, _info in 文件们:
            名 = os.path.basename(path)
            if not 名.startswith("message_") or not 名.endswith(".db"):
                continue
            conn = None
            try:
                conn = db._open(rel)
                有表 = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (表名,)
                ).fetchone()
                if not 有表:
                    continue
                where = ""
                参 = []
                if 起:
                    where = " WHERE create_time >= ?"
                    参.append(int(起) - 86400)
                sql = (
                    "SELECT local_id, local_type, message_content, create_time "
                    "FROM %s%s ORDER BY sort_seq DESC LIMIT 400" % (表名, where)
                )
                for r in conn.execute(sql, 参).fetchall():
                    lt = int(r["local_type"] or 0)
                    if 真类型(lt) not in 富正文类型:
                        continue
                    结果[int(r["local_id"])] = {
                        "local_type": lt,
                        "content": r["message_content"],
                    }
            except Exception:
                continue
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
        return 结果

    def 消息(self, 聊天, limit: int = 30, offset: int = 0, 起: float = 0, 止: float = 0) -> list[dict]:
        u = self.解析会话(聊天)
        try:
            rows = self.db.get_messages(u, limit=int(limit) or 30, offset=int(offset) or 0) or []
        except Exception as e:
            return [{"错误": str(e)}]
        原文 = {}
        try:
            原文 = self._原始行(u, 起, 止)
        except Exception:
            原文 = {}
        out = []
        for m in rows:
            d = self._一行(u, m, 原文.get(int(m.get("local_id") or 0)))
            if 起 and d["时间"] < 起:
                continue
            if 止 and d["时间"] > 止:
                continue
            out.append(d)
        out.sort(key=lambda x: x["时间"])
        return out

    def _一行(self, 会话: str, m: dict, 原始: dict | None = None) -> dict:
        名字 = m.get("type") or ""
        if 原始 and 原始.get("local_type"):
            类型 = 类型显示(原始["local_type"], 名字)
        else:
            类型 = 名字 if 名字 in 类型名.values() else 类型显示(m.get("raw_type") or 0, 名字)
        if not 类型 or 类型 == "未知":
            类型 = 真类型名(m)
        raw_正文 = (原始 or {}).get("content")
        if raw_正文 is None:
            raw_正文 = m.get("content") or ""
        body = 解析正文(类型, raw_正文)
        说话人 = m.get("sender_username") or ""
        if 会话.endswith("@chatroom"):
            if not 说话人:
                # 有的分片不填 sender_username —— 从 "wxid:\n" 前缀里挖
                前缀 = re.match(r"^(wxid_[0-9a-zA-Z_-]+|qq[0-9]+)[:\uff1a]", 转文本(raw_正文))
                if 前缀:
                    说话人 = 前缀.group(1)
            说话人名 = self.说的人(说话人) if 说话人 else ("我" if not 说话人 else 说话人)
        else:
            说话人名 = "我" if 说话人 == self.me else (self.名字(说话人) if 说话人 else ("我" if m.get("sender_id") == 0 else "对方"))
        ts = float(m.get("create_time") or 0)
        return {
            "id": m.get("local_id"),
            "时间": ts,
            "时刻": 时刻(ts),
            "日期": time.strftime("%Y-%m-%d", time.localtime(ts)) if ts else "",
            "类型": 类型,
            "说话人": 说话人名,
            "说话人id": 说话人,
            "正文": body["正文"],
            "引用": body["引用"],
            "链接": body["链接"],
            "我发的": 说话人 == self.me or (not 会话.endswith("@chatroom") and m.get("sender_id") == 0),
        }

    def 全文搜索(self, 关键词: str, 会话=None, limit: int = 50, 深: int = 400) -> list[dict]:
        """
        没有 FTS 表，走「抽样扫最近 N 条」：快的够用。
        要更全就把 深 调大（每间会话最多看这么多条）。
        """
        k = str(关键词 or "").strip()
        if not k:
            return []
        目标 = [self.解析会话(会话)] if 会话 else [s["id"] for s in self.会话(limit=200)]
        命中 = []
        for u in 目标:
            for d in self.消息(u, limit=深):
                if "错误" in d:
                    continue
                hay = " ".join(str(d.get(x) or "") for x in ("正文", "引用", "说话人"))
                if k.lower() in hay.lower():
                    d["会话"] = u
                    d["会话名"] = self.名字(u)
                    命中.append(d)
                    if len(命中) >= limit:
                        return 命中
        return 命中

    def 未读(self, 含噪音: bool = False) -> list[dict]:
        rows = [s for s in self.会话(limit=200) if s["未读"] > 0]
        return rows if 含噪音 else [s for s in rows if not 噪音会话(s["id"], s["名称"])]

    def 统计(self, 天: int = 1, 含噪音: bool = False) -> list[dict]:
        """
        按会话统计最近 N 天的量：条数、最早/最晚、嘴上最活跃的人。
        给「今天有什么重要的」这类问题打底。
        """
        since = time.time() - 86400 * max(1, int(天 or 1))
        out = []
        for s in self.会话(limit=200):
            if s["时间"] < since:
                continue
            if not 含噪音 and 噪音会话(s["id"], s["名称"]):
                continue
            rows = [d for d in self.消息(s["id"], limit=300) if "错误" not in d and d["时间"] >= since]
            if not rows:
                continue
            who: dict[str, int] = {}
            for d in rows:
                who[d["说话人"]] = who.get(d["说话人"], 0) + 1
            排 = sorted(who.items(), key=lambda x: -x[1])[:5]
            out.append({
                "id": s["id"],
                "名称": s["名称"],
                "群": s["群"],
                "条数": len(rows),
                "第一句": rows[0]["时刻"],
                "最后一句": rows[-1]["时刻"],
                "活跃的人": [{"人": a, "条数": b} for a, b in 排],
                "最后一条": rows[-1]["正文"][:60],
            })
        out.sort(key=lambda x: -x["条数"])
        return out

    # ---- 导出 ----

    def 导出Markdown(self, 聊天, limit: int = 200, 含我: bool = True) -> str:
        u = self.解析会话(聊天)
        rows = self.消息(u, limit=limit)
        if rows and "错误" in rows[0]:
            return "# %s\n\n（读不出来：%s）\n" % (聊天, rows[0]["错误"])
        名 = self.名字(u)
        行 = ["# %s" % 名, "", "- 会话 id：`%s`" % u, "- 导出时间：%s" % time.strftime("%Y-%m-%d %H:%M"), ""]
        昨 = ""
        for d in rows:
            if d["日期"] != 昨:
                行 += ["", "## %s" % d["日期"], ""]
                昨 = d["日期"]
            行.append("- `%s` **%s**：%s" % (d["时刻"], d["说话人"], d["正文"].replace("\n", " ")))
        return "\n".join(行) + "\n"


# 这些「会话」其实不是人：公众号、服务号、折叠占位、系统通知。
# 统计和未读里一律不报，不然每天都在报「腾讯游戏安全中心 2 条未读」。
_噪音id = re.compile(
    r"^(gh_[0-9a-f]+|brandsessionholder|brandservicesessionholder|"
    r"@placeholder_foldgroup|@placeholder_.*|weixin|notifymessage|"
    r"fmessage|medianote|qqmail|newsapp|weibo|floatbottle|officialaccounts|"
    r".*@openim)$"
)


def 噪音会话(username: str, 名称: str = "") -> bool:
    u = str(username or "")
    if _噪音id.match(u):
        return True
    # 名字和 id 一模一样 = 没查到资料，八成是占位会话
    if 名称 and 名称 == u:
        return True
    return False


def 时刻(ts: float) -> str:
    return time.strftime("%H:%M", time.localtime(ts)) if ts else "??:??"


def 真类型名(m: dict) -> str:
    """有些分片不填 type 文本，只能靠 local_type 猜。"""
    for k in ("local_type", "msg_type", "sub_type"):
        if k in m:
            return 类型显示(m[k])
    return "未知"


# ---------- 给 CLI 用的单例 ----------

_单例 = None


def 打开() -> 微信数据:
    global _单例
    if _单例 is None:
        _单例 = 微信数据()
    return _单例


# ---------- 媒体落盘（只在导出/看历史时需要） ----------

def 文件名安全(s: str, n: int = 60) -> str:
    return (re.sub(r'[\\/:*?"<>|\s]+', "_", str(s or "")).strip("_") or "微信")[:n]
