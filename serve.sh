#!/bin/sh
# 固定预览地址：http://127.0.0.1:8080/index.html
# 用法：./serve.sh   （已在运行时会提示占用，先 kill 旧进程）
cd "$(dirname "$0")" || exit 1
exec python3 -m http.server 8080 --bind 127.0.0.1
