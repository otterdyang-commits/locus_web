#!/usr/bin/env bash
# Locus 本地预览 · 幂等启动 + 自愈
#
#   bash tools/up.sh          # 缺什么起什么，已经在跑就跳过
#   bash tools/up.sh --check  # 只体检，不动进程
#
# 两个服务：
#   8080  静态页面  →  http://127.0.0.1:8080/index.html
#   8788  助手代理  →  http://127.0.0.1:8788/health
#
# 代理挂了的表现是「页面能开、AI 问答报连不上 127.0.0.1:8788」，不是 Key 的问题。

set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

HTTP_PORT=8080
LLM_PORT=8788
EXPECTED_SERVER="$PWD/mcp/src/server.mjs"
CHECK_ONLY=0
[ "${1:-}" = "--check" ] && CHECK_ONLY=1

http_ok() { [ "$(curl -s -o /dev/null -w '%{http_code}' -m 3 "http://127.0.0.1:${HTTP_PORT}/index.html" 2>/dev/null)" = "200" ]; }
llm_listening() { lsof -nP -iTCP:"$LLM_PORT" -sTCP:LISTEN >/dev/null 2>&1; }
llm_ok() {
  curl -s -m 3 "http://127.0.0.1:${LLM_PORT}/health" 2>/dev/null | grep -q '"ok":true' \
    && curl -s -m 3 "http://127.0.0.1:${LLM_PORT}/agent/status" 2>/dev/null \
      | grep -Fq "\"server_path\":\"$EXPECTED_SERVER\""
}

start_http() {
  nohup python3 -m http.server "$HTTP_PORT" --bind 127.0.0.1 >/tmp/locus-http.log 2>&1 &
  echo "  页面服务已启动  (pid $!)"
}

start_llm() {
  nohup node tools/llm-proxy.mjs >>/tmp/locus-llm.log 2>&1 &
  echo "  助手代理已启动  (pid $!)"
}

wait_for() {  # wait_for <fn> <秒>
  local fn=$1 i=0
  while [ "$i" -lt "$2" ]; do $fn && return 0; sleep 1; i=$((i + 1)); done
  return 1
}

echo "== Locus 本地预览 =="

if http_ok; then
  echo "  页面服务  已就绪 :${HTTP_PORT}"
elif [ "$CHECK_ONLY" = "1" ]; then
  echo "  页面服务  未运行 :${HTTP_PORT}"
else
  start_http
  wait_for http_ok 8 || echo "  页面服务  启动失败，看 /tmp/locus-http.log"
fi

if llm_ok; then
  echo "  助手代理  已就绪 :${LLM_PORT}"
elif [ "$CHECK_ONLY" = "1" ]; then
  echo "  助手代理  未运行或来源不匹配 :${LLM_PORT}"
elif llm_listening; then
  echo "  助手代理  ${LLM_PORT} 被其他版本占用，拒绝误连。请先停止该代理后重试。" >&2
  exit 1
else
  start_llm
  wait_for llm_ok 15 || echo "  助手代理  启动失败，看 /tmp/locus-llm.log"
fi

echo
if http_ok && llm_ok; then
  echo "全部就绪 → http://127.0.0.1:${HTTP_PORT}/index.html"
  curl -s -m 3 "http://127.0.0.1:${LLM_PORT}/agent/status" \
    | sed -e 's/,"tools":\[[^]]*\]//' -e 's/^/  状态：/' | head -c 300
  echo
else
  echo "仍有服务未就绪，请检查上面的日志路径。"
  exit 1
fi
