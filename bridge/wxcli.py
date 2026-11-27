#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wxcli —— 给 DSH 工具（和命令行手查）用的 JSON 小工具

所有子命令都是「只读微信本地库」，不起 GUI、不碰 UIA，所以桥接没开也能用。

    python wxcli.py sessions [--limit 30]
    python wxcli.py groups
    python wxcli.py members  <群名|群id>
    python wxcli.py contacts <关键词>
    python wxcli.py messages <聊天> [--limit 30] [--days 1] [--compact]
    python wxcli.py today    [--days 1]
    python wxcli.py search   <关键词> [--chat 聊天] [--limit 40]
    python wxcli.py unread
    python wxcli.py export   <聊天> --out 文件.md [--limit 500]
    python wxcli.py whoami

输出一律是 UTF-8 JSON：{"ok": true, "说": "……", "数据": …}，出错是 {"ok": false, "说": "……"}。
上层（host.js）只认这两个键，所以别把错误塞进 stdout 乱串。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import wxdata  # noqa: E402


def _出(数据, 说="", **extra):
    out = {"ok": True, "说": 说, "数据": 数据}
    out.update(extra)
    print(json.dumps(out, ensure_ascii=False))
    return 0


def _错(说):
    print(json.dumps({"ok": False, "说": str(说)}, ensure_ascii=False))
    return 1


def _天(txt, days, 默认为0=False):
    """--days 2 / --today 之类的时间窗。"""
    if 默认为0 and not days:
        return 0
    try:
        d = float(days or 0)
    except Exception:
        d = 0
    return time.time() - 86400 * d if d > 0 else 0


def cmd_whoami(a, w):
    return _出({"id": w.me, "昵称": w.我的昵称}, "当前登录：%s（%s）" % (w.我的昵称, w.me))


def cmd_sessions(a, w):
    rows = w.会话(limit=a.limit)
    # 活跃群 / 常用会话的名单列表：给「挑哪几间看」用
    群 = [r for r in rows if r["群"]]
    return _出({"会话": rows, "群数": len(群), "一共": len(rows)},
               "最近 %d 个会话：%d 个群，%d 个私聊/服务号" % (len(rows), len(群), len(rows) - len(群)))


def cmd_groups(a, w):
    rows = w.群列表()
    if a.match:
        k = a.match
        rows = [g for g in rows if k in g["名称"] or k in g["id"]]
    return _出({"群": rows, "一共": len(rows)}, "一共 %d 个群" % len(rows))


def cmd_members(a, w):
    rows = w.群成员(a.chat)
    if not rows:
        return _错("「%s」不是群或者还没取到成员（先跑 groups 看看群名）" % a.chat)
    return _出({"群": w.名字(w.解析会话(a.chat)), "成员": rows, "一共": len(rows)},
               "「%s」%d 个成员" % (w.名字(w.解析会话(a.chat)), len(rows)))


def cmd_contacts(a, w):
    rows = w.找联系人(a.arg or a.match)
    k = a.arg or a.match
    return _出({"联系人": rows, "一共": len(rows)},
               ("找到 %d 个跟「%s」有关的联系人" % (len(rows), k)) if rows else ("没找到「%s」" % k))


def cmd_messages(a, w):
    u = w.解析会话(a.chat)
    起 = _天("", a.days)
    rows = w.消息(u, limit=a.limit, offset=a.offset, 起=起)
    if rows and "错误" in rows[0]:
        return _错(rows[0]["错误"])
    名 = w.名字(u)
    if a.compact:
        简 = [{"时刻": d["时刻"], "说话人": d["说话人"], "正文": d["正文"][:a.len]} for d in rows]
        return _出({"会话": 名, "id": u, "消息": 简, "条数": len(简)},
                   "「%s」最近 %d 条" % (名, len(简)))
    return _出({"会话": 名, "id": u, "消息": rows, "条数": len(rows)},
               "「%s」最近 %d 条" % (名, len(rows)))


def cmd_today(a, w):
    rows = w.统计(天=a.days, 含噪音=a.noise)
    总 = sum(r["条数"] for r in rows)
    return _出({"天数": a.days, "会话": rows, "总条数": 总},
               "最近 %s 天有动静的会话 %d 个，共 %d 条" % (a.days, len(rows), 总))


def cmd_search(a, w):
    rows = w.全文搜索(a.key, a.chat, limit=a.limit, 深=a.deep)
    简 = [{"会话": r["会话名"], "id": r["会话"], "日期": r["日期"], "时刻": r["时刻"],
           "说话人": r["说话人"], "正文": r["正文"][:a.len]} for r in rows]
    return _出({"命中": 简, "一共": len(简)},
               ("「%s」命中 %d 条" % (a.key, len(简))) if 简 else ("最近没搜到「%s」" % a.key))


def cmd_unread(a, w):
    rows = w.未读(含噪音=a.noise)
    return _出({"未读": rows, "一共": len(rows)},
               ("有未读的会话 %d 个，共 %d 条" % (len(rows), sum(r["未读"] for r in rows))) if rows else "没有未读")


def cmd_export(a, w):
    md = w.导出Markdown(a.chat, limit=a.limit)
    out = a.out or os.path.join(HERE, "导出-%s.md" % wxdata.文件名安全(a.chat))
    try:
        os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
        with open(out, "w", encoding="utf-8") as f:
            f.write(md)
    except Exception as e:
        return _错("写不进去：%s" % e)
    return _出({"文件": out, "字节": len(md.encode("utf-8"))}, "导出到 %s" % out)


def cmd_ping(a, w):
    return _出({"ok": True, "微信": bool(w.me)}, "能读库：%s" % (w.me or "?"))


命令 = {
    "whoami": cmd_whoami,
    "ping": cmd_ping,
    "sessions": cmd_sessions,
    "groups": cmd_groups,
    "members": cmd_members,
    "contacts": cmd_contacts,
    "messages": cmd_messages,
    "today": cmd_today,
    "search": cmd_search,
    "unread": cmd_unread,
    "export": cmd_export,
}


def main(argv=None):
    p = argparse.ArgumentParser(description="微信本地库只读查询（JSON 输出）")
    p.add_argument("cmd", choices=sorted(命令), help="子命令")
    p.add_argument("arg", nargs="?", default="", help="位置参数（聊天名 / 关键词）")
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--offset", type=int, default=0)
    p.add_argument("--days", default=None, help="看最近几天（today 默认 1）")
    p.add_argument("--deep", type=int, default=400, help="搜索时每间会话最多翻多少条")
    p.add_argument("--len", type=int, default=200, help="正文截断长度（compact / search）")
    p.add_argument("--compact", action="store_true")
    p.add_argument("--match", default="")
    p.add_argument("--chat", default="")
    p.add_argument("--out", default="")
    p.add_argument("--noise", action="store_true", help="连公众号/服务号/折叠占位也算上")
    a = p.parse_args(argv)
    # 位置参数怎么归位：谁需要「一句话」就给它
    if a.cmd in ("messages", "export", "members"):
        a.chat = (a.arg or a.chat or "").strip()
    if a.cmd == "search":
        a.key = (a.arg or "").strip()
    if not a.limit:
        a.limit = {"sessions": 50, "messages": 30, "search": 40, "export": 300}.get(a.cmd, 50)
    if a.days is None:
        a.days = "1" if a.cmd == "today" else "0"

    try:
        w = wxdata.打开()
    except Exception as e:
        return _错("连不上微信数据库（微信登录了吗？）：%s" % e)
    try:
        return 命令[a.cmd](a, w)
    except SystemExit:
        raise
    except Exception:
        return _错("出错了：%s" % traceback.format_exc(limit=3).replace("\n", " | "))


if __name__ == "__main__":
    sys.exit(main() or 0)
