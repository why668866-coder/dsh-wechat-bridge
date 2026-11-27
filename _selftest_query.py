"""只读查询那半的自测：依次跑 wxcli.py 的子命令，断言输出是合法 JSON。

用法（Windows 示例）：
    set DSH_BRIDGE_PYTHON=%USERPROFILE%\\.dsh\\wechat-bridge-venv\\Scripts\\python.exe
    set DSH_TEST_CHAT=某个群名        # 可选，填了才测 members/messages/export
    python _selftest_query.py

没有已登录的微信时，前几个命令会返回 ok=false —— 那不算脚本坏了，
只说明这台机器上没数据可查；这里把「JSON 解析失败 / 进程崩了」才算失败。
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PY = os.environ.get("DSH_BRIDGE_PYTHON") or sys.executable
CLI = os.path.join(HERE, "bridge", "wxcli.py")
CHAT = os.environ.get("DSH_TEST_CHAT", "").strip()
env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUTF8="1")

cases = [
    ["whoami"],
    ["sessions", "--limit", "3"],
    ["groups", "--limit", "3"],
    ["today", "--days", "1"],
    ["unread"],
    ["contacts", "--limit", "3"],
    ["search", "的", "--limit", "3"],
]
if CHAT:
    cases[:0] = [
        ["members", "--chat", CHAT],
        ["messages", "--chat", CHAT, "--limit", "2"],
    ]
    cases.append(
        ["export", "--chat", CHAT, "--limit", "5",
         "--out", os.path.join(os.environ.get("TEMP") or HERE, "wx_export_test.md")]
    )

fail = 0
nodata = 0
for c in cases:
    p = subprocess.run([PY, CLI, *c], capture_output=True, env=env)
    out = p.stdout.decode("utf-8", "replace")
    err = p.stderr.decode("utf-8", "replace").strip()
    try:
        j = json.loads(out.strip().splitlines()[-1])
    except Exception as e:
        print("BADJSON", c, e, out[:200])
        fail += 1
        continue
    said = str(j.get("说") or "").replace("\n", " ")
    print(f"{'OK ' if j.get('ok') else 'NODATA'} rc={p.returncode} {' '.join(c):50s} {said[:70]}")
    if not j.get("ok"):
        nodata += 1
        if err:
            print("    err:", err[:300])
print("failures:", fail, "| no data:", nodata)
raise SystemExit(1 if fail else 0)