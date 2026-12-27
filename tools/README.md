# tools/ · 脚本与工具

日常只需要 `up.sh`（或根目录 `serve.sh`）；其余按需使用。所有脚本从仓库根或 `tools/` 下执行都可以，内部会自己定位根目录。

## 启动与预览

| 文件 | 作用 |
|---|---|
| `up.sh` | **推荐**。幂等拉起 8080 静态页 + 8788 助手代理，缺什么补什么、已在跑就跳过；`--check` 只体检不动进程 |
| `../serve.sh` | 只起 8080 静态页（固定预览地址 `http://127.0.0.1:8080/index.html`） |
| `preview.sh` | 在独立端口（默认 4173）预览当前 checkout，并核对返回内容与本地 `index.html` 一致；可配合 `PORT=4174` |
| `install-agents.sh` / `uninstall-agents.sh` | 把两个本地服务交给 launchd 常驻（开机自启 + 崩溃自愈）；安装脚本需在 Terminal.app / iTerm 里执行 |

## 服务与数据通道

| 文件 | 作用 |
|---|---|
| `llm-proxy.mjs` | 8788 本地代理：注入本机凭证转发 DeepSeek（SSE 流式）、`/v1/agent/chat` 挂 MCP 工具与联网检索、`/agent/hotscan` 热点分档、`/agent/scope`、`/agent/qy-job`、`/qianyu/selfcheck`；只监听 127.0.0.1 |
| `qianyu-lbs.mjs` | 千舆能力客户端（`qy_nearby / qy_heat / qy_reach / qy_brand / qy_direction`），走 `aicloud.amap.com`，Key 放请求头；含坐标补齐 |
| `qianyu-caps.json` | 千舆能力路径与 payload 表；只有 `verified: true` 的才会被调用 |
| `qianyu-selfcheck.mjs` | 千舆链路逐跳自检：凭证 → 鉴权 → 每条能力实查一次，输出到哪一跳断了 |
| `amap-aoi.mjs` | 高德 AOI（面轮廓）与片区 POI 总量代理，走 `restapi.amap.com` 的「Web 服务」Key（与 JS API Key 不通用） |

## 调试与离线工具

| 文件 | 作用 |
|---|---|
| `geo-ring.mjs` | 圆与多边形环的相交判定（「被圆切到的片区也算纳入」的几何口径） |
| `csp-server.mjs` | 8081 复现 WorkBuddy 内嵌预览面板的 CSP，用来排查「标准底图白屏」；不是预览入口 |
| `cdp.mjs` | Chrome DevTools Protocol 命令行辅助（`node tools/cdp.mjs tabs` 等） |
| `coords-backfill.html` | 坐标回填台：浏览器内用 PlaceSearch + Geocoder 逐条编码，结果 JSON 交给 `mcp/scripts/apply-coords.mjs` 校验入库 |

## 约定

- 新增脚本在 `tools/README.md` 登记一行；一次性诊断脚本不要进仓库（放忽略的 `.tmp/`）。
- 代理日志默认写 `logs/`（已忽略）；本地服务健康检查：`curl -s http://127.0.0.1:8788/health`。
