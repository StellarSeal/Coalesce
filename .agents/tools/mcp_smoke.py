import json
import subprocess

import os
os.environ.setdefault("COALESCE_PANEL_URL", "http://127.0.0.1")
os.environ.setdefault("COALESCE_JWT_SECRET", "coalesce-demo-secret-0123456789abcdef")

os.environ.setdefault("COALESCE_PTERO_KEY", "ptlc_demo-key")

msg = json.dumps({
    "jsonrpc": "2.0", "id": 1, "method": "initialize",
    "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                "clientInfo": {"name": "smoke", "version": "1.0"}},
}) + "\n" + json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n" + json.dumps({
    "jsonrpc": "2.0", "id": 2, "method": "tools/list",
}) + "\n"

p = subprocess.run(
    ["C:/Users/Stella/AppData/Roaming/npm/bun.cmd", "src/mcp/server.ts"],
    input=msg, capture_output=True, text=True, timeout=20, cwd="apps/daemon",
)
out = p.stdout.strip().splitlines()
print("exit:", p.returncode)
for line in out:
    obj = json.loads(line)
    if obj.get("id") == 1:
        print("init ok:", obj["result"]["serverInfo"])
    if obj.get("id") == 2:
        names = [t["name"] for t in obj["result"]["tools"]]
        print(f"tools: {len(names)}")
        dupes = [n for n in names if names.count(n) > 1]
        print("dupes:", set(dupes) if dupes else "none")
if p.stderr.strip():
    print("stderr:", p.stderr.strip()[:1200])
