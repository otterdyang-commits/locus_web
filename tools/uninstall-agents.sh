#!/usr/bin/env bash
# 卸载 Locus 的 launchd 常驻服务（端口随之释放，页面就打不开了）
#   bash tools/uninstall-agents.sh
# 想恢复手动启动：bash tools/up.sh

set -uo pipefail
UID_N=$(id -u)

echo "== 卸载 Locus 常驻服务 =="
for L in com.locus.llm com.locus.http; do
  if launchctl bootout "gui/$UID_N/$L" 2>/dev/null; then
    echo "  ✓ 已停止 $L"
  else
    echo "  - $L 本来就没在运行"
  fi
done

echo
echo "plist 仍保留在 ~/Library/LaunchAgents/，需要时重跑 install-agents.sh 即可。"
echo "注意：常驻停掉后，页面和助手都不会自动起来，用 bash tools/up.sh 手动启动。"
