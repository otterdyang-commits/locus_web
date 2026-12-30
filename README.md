# Locus：基于高德的身边空间情境智能体

> 首次使用（在线体验 / 本地安装 / 操作步骤 / 常见问题）见 **[安装与操作说明.md](安装与操作说明.md)**。

定位或选定一个地点，先查周边，再改半径、比较门店和询问路线。高德地图承载地点与范围，千舆提供空间查询，本地 MCP 补充地点资料。评审版以身边探索为主，附带校园资料仅作离线样例。

**评审入口与部署**　请先阅读 [评审版部署与验收](docs/评审版部署与验收.md)。仓库与 ZIP 均不含密钥。使用 Node.js 22，在项目根目录执行以下命令即可验证核心逻辑，无需配置在线服务。

```sh
npm --prefix mcp ci --ignore-scripts
node tools/check.mjs
node tests/hosted.mjs
node tests/agent-flow.mjs
```

**推荐体验**　首次打开默认使用「我的定位」，授权后直接问周边。要预先了解目的地，请在「设置 → 地点来源」选择「我自己选」，再在杭州搜索天目里，问“500 米内有多少家咖啡店，请标在地图上”，再问“扩大到 1 公里呢”。比较统计范围和已标点位，点选门店后继续问路线。切换 5 公里和 10 公里，比较每条回答标注的范围。

**独立离线样例**　完整解压后打开「体验入口.html」，通过「永谦」或「图书馆」查看场地资料和来源。此页不调用高德或模型。下文为开发模式说明，仅适用于本机个人调试。

### 个人开发模式

需要 Node.js 20 或更高版本、npm、联网环境和现代浏览器。以下命令均在解压后的项目根目录执行。

1. 终端一安装锁定的依赖并启动地图页面。保持窗口打开。

   ```sh
   npm --prefix mcp ci --ignore-scripts
   node tools/review.mjs
   ```

2. 在终端二设置自己的 DeepSeek 凭据后启动助手代理。可选的高德 Web 服务与千舆凭据也可在启动后通过页面的「接口设置」填写。请勿将凭据写入源码或提交到仓库。

   macOS / Linux
   ```sh
   export DEEPSEEK_API_KEY='替换为自己的密钥'
   node tools/llm-proxy.mjs
   ```

   Windows PowerShell
   ```powershell
   $env:DEEPSEEK_API_KEY='替换为自己的密钥'
   node tools/llm-proxy.mjs
   ```

3. 打开 http://127.0.0.1:8080/index.html ，在页面填写高德 Web 端（JS API）Key 和配套安全密钥，确保使用的本地地址在应用允许范围内。地图凭据保存在当前浏览器。代理仅供本机运行，问答及检索可能调用计费服务，请使用授权凭据和非敏感问题。
4. 如需区域 POI 总量，在齿轮「接口设置」中配置高德 Web 服务 Key。如需千舆统计，另填有对应工具权限的高德千舆 Key。两者也可分别通过代理环境变量 AMAP_WEB_KEY、QIANYU_API_KEY 提供。地图 Key 无法替代它们。

### 建议体验顺序

- 在杭州搜索「浙江大学永谦学生活动中心」，选择玉泉校区的结果。检查地图标记和地点卡是否指向同一场馆。
- 在底部助手询问「永谦今晚可以直接进去吗？」。核对场地按活动排期开放这一条件。缺少当日通知时，不能据此断定可入场。
- 选中场馆后询问「以这里为中心，500 米内有多少家咖啡店？」。配置千舆后可检查回答中的统计范围和来源。未配置时请勿把缺失的统计理解为零。若千舆额度耗尽且设置了 `LOCUS_AMAP_FALLBACK=1`，宿主会自动改用高德 POI 收录计数兜底，并在回答里明确写「高德地图 POI 收录口径」（不是千舆实测，也不等于实际营业店铺数）。
- 点击右上角雷达并按提示选择位置。活动按原始展期展示，出行前请核对主办方公告。

### 排障与退出

地图空白时检查 Key 类型、安全密钥、域名限制和网络。问答失败时先检查 http://127.0.0.1:8788/health 与 http://127.0.0.1:8788/agent/status ，确认代理和 MCP 服务就绪。若 8080 或 8788 已占用，先确认原服务归属，避免连接旧版本。两个终端分别按 Ctrl+C 退出。下文为开发与维护说明。


高德地图之上的**空间情境智能体**（Locus）。左侧检索与地点卡，中间地图舞台，底部 Locus 助手，右上角雷达按钮扫描**周边地点热点事件**。

前端零构建、零依赖：全部 HTML / CSS / JS 都在单个 `index.html`。本地 `8788` 代理负责代持凭据、挂 MCP 工具与联网检索；数据与校验脚本在 `mcp/`。

## 快速开始

```bash
./serve.sh            # 只起静态页：http://127.0.0.1:8080/index.html
bash tools/up.sh      # 推荐：幂等拉起 8080 页面 + 8788 助手代理（--check 只体检）
```

- 首次打开按页面提示填高德 **Web端（JS API）** Key 与安全密钥 `jscode`，只保存在当前浏览器，不写回仓库。
- 不启 8788 也能看页面和搜地点，只是 Locus 助手问答不可用。
- 新机器从零部署（三把 Key 的区别、依赖、端口、排障）见 **[docs/SETUP.md](docs/SETUP.md)**。
- 只想开当前 checkout 的独立预览（4173 端口，不串旧页面）：`bash tools/preview.sh`。

## 目录

| 路径 | 作用 |
|---|---|
| `index.html` | 主应用：单文件 HTML + CSS + JS（顶部有导航索引：CSS `[C01]`–`[C25]`、JS `[S01]`–`[S36]` 与 `[HOT]`） |
| `serve.sh` | 固定 8080 静态服务（根目录 = 本仓库） |
| `tools/` | 启动脚本、8788 代理、千舆 / 高德自检、坐标回填台等 → [tools/README.md](tools/README.md) |
| `mcp/` | 后端：MCP Server、Agent Host、知识库数据、回归守卫与评测 → [mcp/README.md](mcp/README.md) |
| `design/` | 现行设计稿：热点雷达预览稿、品牌 / 版式对比稿、地点窗概念稿 |
| `docs/` | 设计规范、部署指南、采集契约、区域边界与接口文档 |
| `docs/archive/` | 历史归档（重构前的完整 README 等） |

`docs/` 文档索引：

| 文档 | 内容 |
|---|---|
| [docs/DESIGN.md](docs/DESIGN.md) | 设计系统：颜色 / 排版 / 圆角 / 动效 / Do & Don't（`DESIGN.md` frontmatter 为 token 唯一出处） |
| [docs/SETUP.md](docs/SETUP.md) | 新机器部署、凭证配置、端口与故障排查 |
| [docs/PLACE-KNOWLEDGE-SPEC.md](docs/PLACE-KNOWLEDGE-SPEC.md) | 地点知识采集契约与入库标准 |
| [docs/PLACE-CONTEXT-CONTRACT.md](docs/PLACE-CONTEXT-CONTRACT.md) | 地点知识（place-context）服务端与连接器接口契约 |
| [docs/ZONE-BOUNDARY.md](docs/ZONE-BOUNDARY.md) | 玉泉校区边界口径与核对截图 |
| [docs/ACADEMIC-SOURCE-RULES.md](docs/ACADEMIC-SOURCE-RULES.md) | 学术数据的引用规则 |
| [docs/COLLECTION-BRIEF-yuquan-batch1.md](docs/COLLECTION-BRIEF-yuquan-batch1.md) · [docs/COLLECTION-BRIEF-events-rolling.md](docs/COLLECTION-BRIEF-events-rolling.md) | 点位 / 活动的采集作业书 |
| [docs/SUPPLEMENTARY-VENUES.md](docs/SUPPLEMENTARY-VENUES.md) | 补充场地点位批次 |
| [mcp/docs/ARCHITECTURE.md](mcp/docs/ARCHITECTURE.md) | MCP / Agent Host / 检索通道的架构与事故记录 |

## 三层能力

| 层 | 说明 | 代码入口 |
|---|---|---|
| 地图工作台 | 高德 JS API 2.0；POI 检索、圆形 / 片区范围、地点卡三层（身份 / 此刻 / 点位）、日间与极夜蓝主题 | `index.html` CSS `[C01]`–`[C25]`、JS `initMap / search / placePanel` |
| Locus 助手 | 底部输入卡对话；按题类分流（地点题 / 开放题 / 寒暄），MCP 工具 + 联网检索 + 千舆证据，回答带来源 | `askLocus / locusSystemPrompt` → `tools/llm-proxy.mjs` → `mcp/src/agent-host.mjs` |
| 周边地点热点事件 | 定位后按 1 / 3 / 5 / 10 km 渐进扫描；时间四态（正在发生 / 今天将发生 / 未来很热 / 已过热事）用颜色 + 呼吸频率编码，类型用形状编码；地图雷达扫描 + 右侧可折叠清单 | JS `hotStart` 一带 → `GET /agent/hotscan` → `mcp/src/hotspots.mjs` + `mcp/data/hotspots.json` |

热点库现为**杭州真实展讯/活动**（22 条，覆盖之江、天目里、武林、滨江、萧山等片区），每条带 `source.url` 可溯源、不设 `demo`，因此**不按日平移**——展期过了就如实变成「已过热事」。旧的「全员 `demo: true` 按天平移」仅在 `rebaseDemo()` 里留作兼容，界面与回答不展示任何标记。接口：`GET /agent/hotscan?lng=&lat=&ring=`（`ring` ∈ `1|3|5|10`）。

清单头部标出**扫描时间**「扫描于 HH:MM（N 分钟前）」，弹窗来源行标「取于 HH:MM」——雷达缓存 10 分钟、刷新快照 6 小时内都会复用旧结果，缓存命中沿用原取数时刻，不会把旧数据说成刚扫的。

对话区**回答范围可见可控**：抬头右侧常显当前回答范围（`10 公里内 ⌄`），点开即可在雷达已扫档位（1 / 3 / 5 / 10 公里）间切换，与底部胶囊、滑块、地图圆圈共用 `setRange`。每条助手回答下方标出这条实际用的范围（`回答范围 · 我的位置 · 10 公里内`），并随历史存档恢复；切换范围后旧回答保留各自的范围标注，请求里旧范围的回答会被替换为作废声明，避免 5 公里档复述 10 公里旧列表。

**5 / 10 km 回答分层**：有雷达清单时不再套用「2–3 条要点 / 160 字」的压缩，按距离从近到远列出相关条目（8 条以内全列，超过 8 条时列前 8 条并报范围内总数，每条带距离）；10 公里档的 5 公里以外条目必须列出且说明，回答开头点明本次范围。

代理端口 `8788` 主要路由：`/health`、`/v1/chat/completions`、`/v1/agent/chat`、`/agent/status`、`/agent/reload`、`/agent/scope`、`/agent/hotscan`、`/agent/qy-job`、`/qianyu/selfcheck`。

## 测试与回归

```bash
node tools/check.mjs            # 一把过：内联 JS 语法 + CSS 括号 + .mjs 语法 + 契约守卫
cd mcp && npm run guards        # 639 条守护断言：路由、数据、热点、前端静态契约
cd mcp && npm run check         # 同上 check.mjs（等价入口）
cd mcp && npm run try           # 逻辑层冒烟（不装依赖也能跑）
cd mcp && npm run smoke         # MCP 协议握手 + 工具调用
cd mcp && npm run eval          # 千舆端到端评测（--live 走真实上游）
node tools/qianyu-selfcheck.mjs # 千舆链路逐跳自检
```

改动前先跑一次 `guards` 记基线；改完跑 `node tools/check.mjs`，必须 0 失败。（守卫大量断言是源码文本级，改前端文案/结构时要先看有没有对应断言。）

## 约定

- **单文件前台**：`index.html` 是唯一前端产物，不引入构建工具、外链 CSS / JS 或图片资源；样式 token 走 `:root` 变量，极夜蓝只覆盖变量值。
- **小步改动**：一次改一处，改完跑守卫 + 浏览器实测；新样式先在 `design/` 出对比稿再落主链。
- **凭据不入库**：API Key 只从本机环境变量或 `~/.workbuddy/models.json` / `~/.workbuddy/locus-proxy.json` 读取；浏览器侧的 Key 只存 localStorage。
- **热点数据按真实数据呈现**：`mcp/data/hotspots.json` 是杭州真实展演/活动，逐条带 `source.url`；不标 `demo`、不按日平移。界面、提示词与回答一律不出现「示例数据」字样。
- **范围题出口校验**：带半径的提问只挂按圆裁剪的范围工具与雷达条目，不挂 `search_web`（联网结果不认这个圆）；仅「公开背景类开放题」（企业/机构/品牌/人物/政策/常识且不含地点词）例外。
- **回答范围必须可读**：每条助手回答标注当时实际使用的范围并随历史存档；切范围后旧范围的回答不再进本轮请求；10 公里档的回答必须体现 5 公里以外的新增条目，不能与 5 公里档看起来一模一样。
- **文档**：新增长篇说明放 `docs/` 并在上表登记；`docs/DESIGN.md` 是设计 token 的唯一出处。

## 本地附加材料（不入库）

2026 高德空间智能开发者大赛（形式 B）的参赛材料留在本机运行目录的 `contest/gaode-2026-form-b/`（作品方案文档、运行说明、打包脚本，约 4.5 MB），已在 `.gitignore` 中排除，不随仓库分发。
