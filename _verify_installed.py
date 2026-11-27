"""装完之后的自检：查 DSH 上跑的是哪个版本、工具是不是都挂上了。

前提：DSH 已经重启（插件在宿主进程里，不重启还是旧版）。
    python _verify_installed.py
    set DSH_ORIGIN=http://127.0.0.1:3080   # 端口不一样时改这个
"""
import json
import os
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DSH = (os.environ.get("DSH_ORIGIN") or "http://127.0.0.1:3080").rstrip("/")

with open(os.path.join(HERE, "package.json"), encoding="utf-8") as f:
    期望版本 = json.load(f).get("version") or "0.0.0"

期望工具 = [
    "wechat_block", "wechat_bind", "wechat_chats", "wechat_groups",
    "wechat_members", "wechat_history", "wechat_today", "wechat_search",
    "wechat_unread", "wechat_export",
]


def 取(path, 超时=15):
    with urllib.request.urlopen(DSH + path, timeout=超时) as r:
        return json.load(r)


def 主():
    失败 = 0
    try:
        st = 取("/dsh-wechat-bridge/state")
    except Exception as e:
        print("连不上 DSH：%s" % e)
        return 1

    版本 = st.get("版本")
    print("版本：%s（期望 %s）" % (版本, 期望版本))
    if 版本 != 期望版本:
        print("  对不上 —— 多半是 DSH 没重启，或者装的是另一份")
        失败 += 1
    else:
        print("  OK")

    语音 = st.get("配置", {}).get("语音转文字")
    print("语音转文字开关：%r" % (语音,))
    if 语音 is not True:
        print("  期望 True")
        失败 += 1
    else:
        print("  OK")

    工具 = st.get("工具") or []
    缺 = [t for t in 期望工具 if t not in 工具]
    print("工具数：%d" % len(工具))
    if 缺:
        print("  缺：%s" % ", ".join(缺))
        失败 += 1
    else:
        print("  OK  %d 个都在" % len(期望工具))

    # 真查一次，确认只读那半也活着
    try:
        body = json.dumps({"cmd": "today", "参数": {"days": 1}},
                          ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            DSH + "/dsh-wechat-bridge/query", data=body,
            headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=60) as r:
            q = json.load(r)
        if q.get("ok"):
            print("/query 路由：OK  %s" % q.get("说"))
        else:
            print("/query 路由：业务失败 %s" % q.get("说"))
            失败 += 1
    except Exception as e:
        print("/query 路由：%s: %s" % (type(e).__name__, e))
        失败 += 1

    print()
    print("失败项：%d" % 失败)
    return 0 if 失败 == 0 else 1


if __name__ == "__main__":
    raise SystemExit(主())