"""端到端（接真实 DSH）：模拟桥接收一条语音 → 转文字 → 真的 POST 到 /receive。

用的就是插件的桥接脚本里的那条链路，最后一步打到运行中的 DSH 上。
DSH 上跑的是安装目录的 1.4.0，所以 /receive 认不认、配置里语音开没开都能看出来。
"""
import os
import sys, time, json, re, ctypes, ctypes.wintypes
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "bridge"))

DSH = os.environ.get("DSH_ORIGIN", "http://127.0.0.1:3080").rstrip("/")
TOKEN = os.environ.get("DSH_BRIDGE_TOKEN", "")

聊天 = os.environ.get("DSH_TEST_CHAT", "文件传输助手")
发送人 = os.environ.get("DSH_TEST_SENDER", "自己")
_语音名 = re.compile(r'^语音\s*\d+\s*"?\s*秒\s*(.*)$', re.S)


def _按Esc():
    try:
        u = ctypes.windll.user32
        u.keybd_event(0x1B, 0, 0, 0)
        time.sleep(0.05)
        u.keybd_event(0x1B, 0, 2, 0)
    except Exception:
        pass


def _取光标():
    try:
        pt = ctypes.wintypes.POINT()
        if ctypes.windll.user32.GetCursorPos(ctypes.byref(pt)):
            return (pt.x, pt.y)
    except Exception:
        pass
    return None


def _回光标(pos):
    if not pos:
        return
    try:
        ctypes.windll.user32.SetCursorPos(int(pos[0]), int(pos[1]))
    except Exception:
        pass


def _语音行(uia):
    try:
        return [c for c in list(uia._message_list().GetChildren())
                if (c.ClassName or "") == "mmui::ChatVoiceItemView"]
    except Exception:
        return []


def _点语音转文字(uia, row, 从底=0):
    try:
        r = row.BoundingRectangle
    except Exception:
        return ""
    y = int((r.top + r.bottom) / 2)
    for x in (r.right - 180, r.left + 180):
        try:
            uia._set_cursor(x, y)
            time.sleep(0.25)
            uia._click_at(x, y, right=True)
        except Exception:
            continue
        time.sleep(0.9)
        try:
            item = uia._uia_find_menu_item("语音转文字")
        except Exception:
            item = None
        if item is None:
            _按Esc()
            time.sleep(0.3)
            continue
        try:
            ok = uia._uia_click_menu_item(item)
        except Exception:
            ok = False
        if not ok:
            _按Esc()
            time.sleep(0.3)
            continue
        上次, 稳定 = "", 0
        for _ in range(40):
            time.sleep(0.3)
            名 = ""
            try:
                行s = _语音行(uia)
                if len(行s) > 从底:
                    名 = 行s[-1 - 从底].Name or ""
            except Exception:
                名 = ""
            m = _语音名.match(名)
            文字 = m.group(1).strip() if m else ""
            if not 文字:
                continue
            if 文字 == 上次:
                稳定 += 1
                if 稳定 >= 3:
                    return 文字
            else:
                上次, 稳定 = 文字, 0
        return 上次
    return ""


def 送进DSH(content, username, chat, sender):
    body = json.dumps({
        "text": content,
        "chat": chat,
        "chatId": username,
        "chatType": "private",
        "sender": sender,
        "senderId": "",
        "atMe": True,
        "图片": [],
        "图片类型": "",
    }, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        DSH + "/dsh-wechat-bridge/receive", data=body,
        headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)
    except Exception as e:
        return {"ok": False, "说": "%s: %s" % (type(e).__name__, e)}


def main():
    from wechatauto import WeChatGUI, WeChatDB

    db = WeChatDB()
    gui = WeChatGUI()
    uia = gui._get_uia()

    语音们 = [m for m in db.get_messages("filehelper", limit=40)
              if (m.get("type") or "") == "语音"]
    if not 语音们:
        print("库里没有语音")
        return 1
    目标 = 语音们[0]
    ct = float(目标.get("create_time") or 0)
    print("目标语音：id=%s 时间=%s" % (目标.get("local_id"), time.strftime("%H:%M:%S", time.localtime(ct))))

    偏移 = sum(1 for m in db.get_messages("filehelper", limit=60)
               if (m.get("type") or "") == "语音" and float(m.get("create_time") or 0) > ct)

    if not uia.ensure_window() or not uia.open_chat(聊天):
        print("切不到会话，先激活一次")
        time.sleep(1.5)
        uia.ensure_window()
        uia.open_chat(聊天)

    原光标 = _取光标()
    try:
        行s = _语音行(uia)
        文字 = ""
        if 偏移 < len(行s):
            名 = 行s[-1 - 偏移].Name or ""
            m = _语音名.match(名)
            文字 = m.group(1).strip() if m else ""
            if not 文字:
                print("右键转文字中…")
                文字 = _点语音转文字(uia, 行s[-1 - 偏移], 偏移)
    finally:
        _回光标(原光标)

    if not 文字:
        print("没转到文字")
        return 1

    content = "（语音，已自动转成文字）" + 文字
    print("转出：", 文字)
    print("=> 送进 DSH …")
    r = 送进DSH(content, "filehelper", 聊天, 发送人)
    print("DSH 回复：", json.dumps(r, ensure_ascii=False)[:300])
    return 0 if r.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
