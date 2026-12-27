#!/usr/bin/env bash
# 一次性安装：把 Locus 的两个本地服务交给 launchd 常驻
#   开机自启 + 进程崩了 10 秒后自动拉起，不再受终端/会话关闭影响
#
#   bash tools/install-agents.sh
#
# 之后：
#   launchctl list | grep locus          # 看两个服务状态
#   bash tools/up.sh --check             # 体检
#   tail -f logs/proxy.log               # 代理日志
#
# 卸载：
#   bash tools/uninstall-agents.sh
#
# ⚠️ 必须在 Terminal.app / iTerm 里执行。
#    从 WorkBuddy 等非图形会话调用时，launchctl 会报
#    "Bootstrap failed: 5: Input/output error"，那是会话权限限制，不是脚本问题。

set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

UID_N=$(id -u)
AGENTS="$HOME/Library/LaunchAgents"
LABELS="com.locus.llm com.locus.http"
PROJECT_DIR=$(pwd)
FAILED=0

# launchd 要读这个目录，700 会导致 bootstrap 失败
chmod 755 "$AGENTS" 2>/dev/null
mkdir -p logs

# 只靠 lsof：本环境的 ps 被系统策略禁用，取不到 command 列
proc_cmd() { lsof -nP -p "$1" 2>/dev/null | awk 'NR==2{print $1}'; }
proc_cwd() { lsof -a -nP -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'; }

kill_port_owner() {
  local port=$1 pids pid cmd cwd
  pids=$(lsof -nP -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null)
  [ -z "$pids" ] && return 0
  for pid in $pids; do
    cmd=$(proc_cmd "$pid")
    cwd=$(proc_cwd "$pid")
    if [ "$cwd" = "$PROJECT_DIR" ]; then
      kill "$pid" 2>/dev/null && echo "  已让出 :${port}（停止本项目进程 ${cmd} pid ${pid}）"
    else
      # 变量后紧贴全角字符时必须加花括号：bash 会把「（」当成变量名的一部分，
      # 在 set -u 下报 "port?: unbound variable" 并整脚本退出（曾因此在第 1 步就挂掉）
      echo "  ⚠️  :${port} 被其它程序占用，未处理：${cmd}（pid ${pid}，cwd=${cwd:-未知}）"
      echo "      请先关掉它，否则 launchd 版会一直起不来"
      FAILED=1
    fi
  done
}

echo "== 安装 Locus 常驻服务 =="

for L in $LABELS; do
  if [ ! -f "$AGENTS/$L.plist" ]; then
    echo "  ✗ 缺少 $AGENTS/$L.plist"
    exit 1
  fi
  # 解释器路径失效是最常见的静默失败原因，先查一遍
  interp=$(plutil -extract ProgramArguments.0 raw -o - "$AGENTS/$L.plist" 2>/dev/null)
  if [ -n "$interp" ] && [ ! -x "$interp" ]; then
    echo "  ✗ $L 的解释器不存在或不可执行：$interp"
    echo "      改成本机稳定路径（如 /opt/homebrew/bin/node）后重试"
    exit 1
  fi
done

echo "1) 释放端口"
kill_port_owner 8080
kill_port_owner 8788
[ "$FAILED" = "1" ] && { echo "端口未清干净，中止。"; exit 1; }

echo "2) 注册 LaunchAgent"
for L in $LABELS; do
  launchctl bootout "gui/$UID_N/$L" 2>/dev/null
  if launchctl bootstrap "gui/$UID_N" "$AGENTS/$L.plist" 2>/dev/null; then
    echo "  ✓ $L"
  else
    echo "  ✗ $L 注册失败"
    FAILED=1
  fi
done

if [ "$FAILED" = "1" ]; then
  echo
  echo "注册没有成功。若报错为 Input/output error，是会话权限问题："
  echo "  请在 Terminal.app / iTerm 里重新执行  bash tools/install-agents.sh"
  exit 1
fi

echo "3) 等待就绪"
ok=0
for i in $(seq 1 20); do
  h=$(curl -s -o /dev/null -w '%{http_code}' -m 2 http://127.0.0.1:8080/index.html 2>/dev/null)
  l=$(curl -s -m 2 http://127.0.0.1:8788/health 2>/dev/null | grep -c '"ok":true')
  if [ "$h" = "200" ] && [ "$l" = "1" ]; then ok=1; break; fi
  sleep 1
done

echo
if [ "$ok" = "1" ]; then
  echo "完成 → http://127.0.0.1:8080/index.html"
  echo "现在两个服务由 launchd 托管，关终端、重启电脑都会自己起来。"
else
  echo "端口还没通，先看状态："
  launchctl list | grep locus || echo "  （launchd 里没有 locus 服务，说明注册没成功）"
  echo "  日志：logs/http.log  logs/proxy.log"
  exit 1
fi
