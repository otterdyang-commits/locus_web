# Locus × 玉泉校区能力接入 · 架构与实施

> 版本 0.1 ｜ 2026-11-27 ｜ 状态：待实施（Phase 1 未开始）
>
> 本文是可执行文档：每一节都对应到具体文件、函数、验收命令和回滚动作。
>
> **目录变更（2026-11-27）**：本能力包原为兄弟目录 `zju-yuquan-mcp/`，已并入 locus-web 仓库的 `amap-explorer/mcp/`，代理侧相对路径同步改为 `../mcp/src/*`。下文出现的 `zju-yuquan-mcp/...` 均为历史记录，对应现路径 `amap-explorer/mcp/...`。

---

## 0. 一句话

让 Locus 助手从"读上下文"升级为"调工具"——在 `llm-proxy` 里挂一个 MCP Host，把玉泉校区的场地与活动变成模型可精确调用的能力，前端主链路不动。

---

## 1. 目标与非目标

### 目标

| # | 目标 | 判据 |
|---|---|---|
| G1 | 助手能回答"玉泉今天有什么活动/某楼几点开/这栋楼在哪" | 端到端 8 组问题，工具命中率 ≥ 7 |
| G2 | 回答可溯源 | 每条涉及场地/活动的回答都带 `data_as_of` 与来源链接 |
| G3 | 查不到就说查不到 | 无编造活动、无编造营业时间 |
| G4 | 现有功能零回归 | `/v1/chat/completions` 行为逐字节不变 |

### 非目标（本期明确不做）

- 不做 RAG / 向量检索（玉泉 235+ 篇攻略属另一条线）
- 不做多校区（只玉泉，紫金港仅作对照数据存在）
- 不改 `index.html` 的检索、行政区、结果列表——README 已写明这些将来要退场
- 不做移动端
- 不新开端口（沿用 8788，遵守"只保留 8788"的约定）

---

## 2. 系统全景

```
┌──────────────────────────────────────────────────────────────┐
│ 浏览器  index.html（单文件零构建，5349 行）                    │
│                                                              │
│  搜索/地图/POI ──（本期不动）                                  │
│  Locus 助手 ── POST /v1/agent/chat  ──┐                       │
│               （默认仍可走 /v1/chat/completions）             │
└───────────────────────────────────────┼──────────────────────┘
                                        │ SSE + X-Locus-* 响应头
┌───────────────────────────────────────▼──────────────────────┐
│ 127.0.0.1:8788  tools/llm-proxy.mjs                          │
│                                                              │
│   /v1/chat/completions ── 纯透传（现有，一行不改）             │
│   /health              ── 现有                                │
│   /v1/agent/chat       ── 注入 tools → mcp/src/agent-host    │
│   /agent/status        ── 诊断：连接态 / 工具表 / data_as_of   │
│   /agent/scope         ── 区域清单与已收录点位                 │
│   /agent/scope/resolve ── 按选中点位反查作用域                 │
│   /agent/reload        ── 热重载：改数据后重建 MCP 子进程      │
└───────────────────────────────────────┼──────────────────────┘
                                        │ import
┌───────────────────────────────────────▼──────────────────────┐
│ mcp/src/agent-host.mjs                                       │
│   · MCP Client 生命周期（懒连接、判死重连、失败降级）           │
│   · 工具轮循环（≤3 轮，非流式决策 + 末轮清洗后分块输出）        │
│   · 规则预路由（决定是否注入 tools）+ 作用域强制注入            │
└──────────┬────────────────────────────────┬──────────────────┘
           │ stdio                          │ HTTPS
┌──────────▼─────────────┐      ┌───────────▼──────────────────┐
│ mcp/src/server.mjs     │      │ api.deepseek.com             │
│  6 个工具 + 4 张表      │      │ chat / reasoner              │
└────────────────────────┘      └──────────────────────────────┘
```

---

## 3. 分层契约

### 3.1 数据层（`mcp/data/`）

四张表：`zone` 独立（只管作用域），其余三张靠 id 关联，改数据不动代码。

```
org.building_venue_id  ──▶ venue.id      （学院在哪栋楼）
event.organizer_org_id ──▶ org.id        （谁办的）
event.venue_id         ──▶ venue.id      （在哪办；校外为 null + venue_name_raw）
```

**硬约束（违反即视为数据缺陷）**

| 字段 | 约束 |
|---|---|
| `event.start_at` | ISO 8601，必须带 `+08:00` |
| `event.time_precision` | `minute` \| `day`；只有日期时必须为 `day`，且 `end_at` 填同日期 |
| `venue.coord` | `null` 或 `{lng, lat, crs:"GCJ-02"}`；**禁止估算值** |
| `venue.coord_status` | `pending` \| `approx` \| `verified` |
| `venue.access.mode` | `always_open` \| `reservation` \| `seasonal` \| `scheduled` |
| 必填溯源 | 每个 venue/event 必须有 `source.retrieved_at` |

`data_as_of` 取三表最大值，是所有工具返回的公共字段。

### 3.2 工具层（`src/tools.mjs`）

5 个纯函数，无 MCP 依赖，可脱离协议单测。

| 工具 | 入参 | 出参关键字段 | 调用时机 |
|---|---|---|---|
| `resolve_place` | `{name}` | `matched`, `confidence`, `venue.id` | **任何提及具体楼之前必须先调** |
| `search_venues` | `{query?, campus?, category?, limit?}` | `count`, `items[]` | 用户问"有哪些场地" |
| `get_venue_detail` | `{id}` | 完整档案 + `coords_ready` | 需要地址/容量/楼层 |
| `get_opening_info` | `{id, date?}` | `mode`, `status`, `hours_detail` | 问"开不开/几点" |
| `search_events` | `{campus?, date_from?, date_to?, keyword?, org?, only_public?, include_past?}` | `count`, `items[]`, `past_excluded` | 问"有什么活动" |

**统一返回信封**

```json
{ "data_as_of": "2026-11-27", "count": 0, "items": [], "note": "未收录，不代表不存在" }
```

`note` 不是装饰——它是"不确定性表达"的落点。模型看到 `note` 才会说"没查到"而不是"没有"。

### 3.3 协议层（`src/server.mjs`）

stdio 传输。`stderr` 打日志，**绝不可写 stdout**（会污染 JSON-RPC 帧）。

### 3.4 Host 层（`tools/agent-host.mjs`，本期主战场）

职责边界：

| 做 | 不做 |
|---|---|
| 管理 MCP Client 生命周期 | 不解析前端 SSE 之外的任何 UI 状态 |
| 决定是否注入 tools（规则预路由） | 不做 NLU，不分词，不猜意图模型 |
| 执行工具轮循环 | 不直接操作 DOM 相关的任何协议 |
| 最终轮把 SSE 原样透传 | 不改写上游返回的 content |

**为什么代理要承担编排**：`llm-proxy.mjs` 已在中间层、握着 Key、能推 SSE，且**浏览器无法启动 stdio 子进程**。这是唯一合法位置。

### 3.5 交付层（`index.html`）

本期只允许两处改动：

1. 助手请求 URL 从 `/v1/chat/completions` 切到 `/v1/agent/chat`（由 `FEATURES.agentTools` 开关控制，默认 `false`）
2. 开关打开时，在助手消息上方显示一行工具轨迹（可选，Phase 3）

**除此之外不动。** 单文件零构建不能破。

---

## 4. 一次请求的完整时序

```
用户：这附近今天有什么活动

① 前端  POST /v1/agent/chat
        { messages:[...], context:{ poi:{ name:"永谦学生活动中心", lng, lat } } }

② Host  route(question, context)
        → 命中关键词「活动」→ needTools = true
        → 注入 search_events / resolve_place / get_opening_info 三个 schema

③ Host  → DeepSeek(非流式, tools=[...])
④ 模型  → tool_calls: resolve_place({ name:"永谦学生活动中心" })

⑤ Host  → MCP callTool → { matched:true, venue:{ id:"v_yq_yongqian" } }
⑥ Host  → DeepSeek(非流式, 带 tool 结果)
⑦ 模型  → tool_calls: search_events({ campus:"yuquan", date_from:"2026-11-27" })

⑧ Host  → MCP callTool → { count:0, note:"未收录…", data_as_of:"2026-11-27" }
⑨ Host  → DeepSeek(流式, 带 tool 结果)   ← 最后一轮开 stream

⑩ 模型  → "截至 11-27 的数据，玉泉本周没有已收录的公开活动…"（逐字流回）
⑪ Host  → 透传 SSE，附加响应头 X-Locus-Tool-Rounds: 2
```

**循环上限 3 轮**。超过即强制进入最终轮，并把已有工具结果作为上下文，防止死循环烧钱。

---

## 5. 改造清单

### 5.1 新增 `tools/agent-host.mjs`（约 220 行）

| 导出 | 签名 | 说明 |
|---|---|---|
| `getStatus()` | `→ {connected, tools[], dataAsOf, lastError}` | 诊断用 |
| `runAgent(req, res)` | `async (IncomingMessage, ServerResponse) => void` | 主入口，自己负责写 SSE |

内部函数：

| 函数 | 职责 |
|---|---|
| `ensureClient()` | 懒连接 MCP，失败缓存 30s 不重试 |
| `route(question)` | 规则预路由：关键词表 → 是否需要 tools |
| `toOpenAITools(mcpTools)` | MCP tool schema → OpenAI tools 格式 |
| `callToolSafely(name, args)` | 包 try/catch，失败返回结构化错误而非抛出 |
| `pipeStream(upstreamBody, res)` | 末轮流式透传，复用 llm-proxy 的写法 |

**预路由关键词表**（第一期就这样，不引入模型判断）

```
活动类：活动 / 讲座 / 报告 / 晚会 / 比赛 / 演出 / 报名 / 本周 / 今天有什么
场地类：在哪 / 怎么去 / 哪栋 / 楼 / 馆 / 场地 / 开放 / 几点 / 开门 / 闭馆 / 预约
强触发：玉泉 / 浙大 / 校区
```

命中「场地类」或「活动类」才注入 tools；否则走纯对话（省钱、且不会误调）。

### 5.2 修改 `tools/llm-proxy.mjs`（+≤25 行）

只有三处，都在路由层：

| 位置 | 改动 |
|---|---|
| 顶部 | `import { runAgent, getStatus } from './agent-host.mjs'` |
| 路由（`isAllowedPath` 之前） | 新增 `if (POST && path === '/v1/agent/chat') return runAgent(req, res)` |
| 路由 | 新增 `if (GET && path === '/agent/status') return 返回 getStatus()` |

**`/v1/chat/completions` 的 174 行主体一行不改。** 这是 G4 的保证。

### 5.3 `index.html`（Phase 3 才动）

| 改动 | 位置 |
|---|---|
| 新增 `FEATURES.agentTools`（默认 `false`） | `[S29]` 区，与 `weather` / `poi2Detail` / `contextSync` 并列 |
| 助手 fetch URL 三元切换 | 助手发送函数 |
| 工具轨迹行（可选） | 助手消息渲染处 |

---

## 6. 分阶段落地

| 阶段 | 内容 | 验收命令 | 回滚 |
|---|---|---|---|
| **P1** | 新建 `agent-host.mjs`，不经 HTTP，直接 node 调 | `node tools/agent-host.mjs --selftest` 输出 `tools=5 mcp=ok` | 删文件 |
| **P2** | `llm-proxy.mjs` 加路由 | `curl -N -X POST :8788/v1/agent/chat -d '{...}'` 看到工具轮日志 | 注释 3 行 |
| **P3** | `index.html` 加开关切换 | 8 组问题端到端；开关关 = 逐像素回改前 | `FEATURES.agentTools=false` |
| **P4** | 补坐标（高德批处理回填） | `coord_status` 全 `verified` | 数据文件 git 回退 |

**P2 的验收细则**

```bash
# 1) 代理还活着、旧路径没坏
curl -s localhost:8788/health
curl -s -X POST localhost:8788/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-chat","messages":[{"role":"user","content":"1+1"}],"stream":false}'

# 2) 新端点能连上 MCP
curl -s localhost:8788/agent/status

# 3) 工具轮真的发生（看 stderr 日志，应有 [agent] tool=... round=1）
curl -N -X POST localhost:8788/v1/agent/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"玉泉本周有什么活动"}],"stream":true}'
```

### 回归基线（8 组问题）

| # | 问题 | 期望工具 | 期望行为 |
|---|---|---|---|
| 1 | 玉泉本周有什么活动 | `search_events` | 说明 data_as_of；无则说未收录 |
| 2 | 永谦今天开吗 | `resolve_place`→`get_opening_info` | 返回 `event_driven`，不说营业时间 |
| 3 | 图书馆几点关门 | `resolve_place`→`get_opening_info` | 22:30 |
| 4 | 教三在哪栋 | `resolve_place` | 命中 `v_yq_j3` |
| 5 | 曹光彪大楼是什么学院 | `resolve_place`→`get_venue_detail` | 计算机学院 |
| 6 | 游泳池现在能游泳吗 | `get_opening_info` | `out_of_season` |
| 7 | 你好 | 无 | 不调工具，正常闲聊 |
| 8 | 玉泉太空舱在哪 | `resolve_place` → 未命中 | 明确说没收录，不猜 |

第 7 组是反向用例：**该不调工具的时候不能调**。

---

## 7. 降级与回滚

| 故障 | 行为 |
|---|---|
| MCP Server 起不来 | `ensureClient` 失败 → `runAgent` 回落到纯对话（不注入 tools），日志记 `[agent] mcp_down` |
| 工具调用超时（>8s） | 丢弃该轮，把"工具超时"作为 tool 结果回灌，让模型说明 |
| 工具抛错 | `callToolSafely` 返回 `{error}`，不中断整轮 |
| 上游 4xx/5xx | 原样透传给前端（与现有行为一致） |
| 客户端断开 | 复用 llm-proxy 的 `res.on('close')` 逻辑 abort |

**全量回滚**：`git revert <agent-host 提交>`，因为 `/v1/chat/completions` 未改，前端开关默认 `false`，删掉即回到今天的状态。

---

## 8. 风险登记

| # | 风险 | 影响 | 应对 |
|---|---|---|---|
| R1 | DeepSeek tool_calls 不稳定 | 误调/漏调 | 规则预路由先挡一层；≤3 轮；失败降级 |
| R2 | POI 双轨对不上（高德叫"浙江大学玉泉校区永谦学生活动中心"，库里叫"永谦"） | "带我去"跳不过去 | `normalizeName` 已处理前缀/空格；P4 补 `amap_poi_id` 外键 |
| R3 | 数据过期 | 把上周活动当本周推 | `data_as_of` 强制回传 + 系统提示要求引用 |
| R4 | 代理从透传变编排，首字延迟变长 | 体验下降 | 工具轮走非流式（快），只有末轮流式；预路由挡住无关问题 |
| R5 | `scheduled` 类场地被编出营业时间 | 事实错误 | 工具层就不返回时段；系统提示硬约束 |
| R6 | 单文件被拆 | 破坏零构建 | MCP Client 只在 Host 侧，浏览器零新增依赖 |

---

## 9. 系统提示词（Host 侧注入，实施时逐字使用）

```
你是 Locus 的玉泉校区助手。规则：
1. 涉及具体楼/场馆，先调 resolve_place 拿 id，不要凭名字猜。
2. 回答时间相关问题必须调 get_opening_info，不要自己推断"应该开着"。
3. 每个回答结尾注明数据截止时间（data_as_of）。
4. 工具返回 count=0 或 matched=false 时，明确说"库里没收录"，并说明不代表不存在。禁止编造活动、营业时间、楼名。
5. 不推荐 public=false 的活动。
6. 不确定就不说，不要用"一般来说""通常"糊过去。
```

---

## 10. 附：当前进度

| 项 | 状态 |
|---|---|
| 数据层（3 表 / 9 venue / 8 event / 6 org） | ✅ 完成，`data_as_of=2026-11-27` |
| 工具层（5 工具 / 19 用例） | ✅ 完成，`npm run try` 全过 |
| 协议层（stdio + 5 tools） | ✅ 完成，`npm run smoke` 握手通过 |
| Host 层（`agent-host.mjs` + llm-proxy 路由） | ✅ **P1/P2 完成**，见下 |
| 前端接入 | ✅ **P3 完成**，`FEATURES.agentTools` 默认 `true`，本机地址自动走 `/v1/agent/chat` |
| 坐标回填 | ⬜ P4，9 条中 1 条 approx、8 条 pending |

### P1/P2 实施记录（2026-11-27）

**改动**

| 文件 | 变更 |
|---|---|
| `zju-yuquan-mcp/src/agent-host.mjs` | 新增 ~330 行。MCP Client 生命周期、规则预路由、工具轮循环、SSE 输出、降级 |
| `amap-explorer/tools/llm-proxy.mjs` | **+47 / −0**，只在路由层：import、两个路由分支、启动日志、信号清理 |

`/v1/chat/completions` 的 174 行透传主体**零改动**（G4 达成）。

**为什么 Host 放在 `zju-yuquan-mcp/src/` 而不是 `amap-explorer/tools/`**：MCP SDK 只装在能力侧仓库，`amap-explorer` 保持「无依赖、无打包」的形态不变；`llm-proxy` 通过 `fileURLToPath` 相对导入，路径可用 `LOCUS_AGENT_HOST` / `LOCUS_MCP_SERVER` 覆盖。

**验证结果**（8791 端口，未动 8788）

| 用例 | 期望 | 实测 |
|---|---|---|
| `GET /health` | 与改前一致 | ✅ `{"ok":true,...,"port":8791}` |
| `POST /v1/chat/completions`（非流式） | 正常透传 | ✅ 返回 `正常` |
| 「永谦今天开吗」 | `resolve_place` → `get_opening_info` | ✅ rounds=2，答 `event_driven`，未编造时段 |
| 「玉泉本周有什么活动」 | `search_events` | ✅ rounds=1，`count=0` 时明说未收录 |
| 「图书馆几点关门」 | `get_opening_info` | ✅ 流式 SSE 正常，22:30 |
| 「玉泉太空舱在哪栋楼」 | 未命中且不编 | ✅ 自调 `resolve_place`+`search_venues`，明说不存在不代表没有 |
| 「你好，你是谁」 | **不调工具** | ✅ 走 plain 分支，无工具轨迹头 |
| SSE 响应头 | 带轨迹 | ✅ `X-Locus-Tool-Rounds` / `X-Locus-Tools` / `X-Locus-Data-As-Of` |

**尚未验证**：MCP 子进程崩溃后 30s 冷却重连的实测；并发多请求下的工具轮互不干扰；`deepseek-reasoner` 作为入参时的模型替换（代码里已强制 `/reason/ → deepseek-chat`，但未跑通）。

**生效方式**：新代码只在重启 8788 后生效。当前 8788 跑的仍是改动前版本。

### P3 实施记录（2026-11-27）

**改动**

| 文件 | 变更 | 说明 |
|---|---|---|
| `amap-explorer/index.html` | +24 行 | `FEATURES.agentTools` 开关；`aiEndpoint()` 三分支分流；读轨迹头写 `console.debug` |
| `amap-explorer/tools/llm-proxy.mjs` | +2 行 | `CORS` 加 `Access-Control-Expose-Headers` |
| `zju-yuquan-mcp/src/agent-host.mjs` | 改 3 处 | **system 消息合并**（见下）＋自身 `CORS` 补 Expose 头 |

**两处必要修正（原设计缺陷）**

1. **两条 system 消息**：前端 `locusSystemPrompt` 自带当前 POI 上下文与动作指令白名单，若原样拼在 Host 的 `SYSTEM_PROMPT` 之后，会变成两条 system。部分上游对多 system 处理不一致，且工具规则可能压掉前端的动作能力。改为合并成一条：**Host 规则在前、前端上下文在后**（近因位置留给前端）。
2. **轨迹头跨源读不到**：`X-Locus-*` 是自定义头，跨源必须 `Access-Control-Expose-Headers` 显式暴露，两处 `CORS` 常量都补上（页面在 8080、代理在 8788，属跨源）。

**端点分流规则**（`aiEndpoint()`）

| 条件 | 走向 |
|---|---|
| `FEATURES.agentTools === true` 且 base 为 `/v1` 且主机为 `127.0.0.1`/`localhost` | `/v1/agent/chat`（带工具） |
| 其它（云函数地址、自定义 base） | 原 `/chat/completions`（纯透传，行为不变） |

`FEATURES.agentTools` 定义在文件末尾、`aiEndpoint` 在前，用 `try { } catch { }` 兜住 boot 阶段可能的 TDZ，取不到即视为 `false`。

**验证结果**（8788 生产端口，已重启）

| 用例 | 实测 |
|---|---|
| `GET /health` | ✅ 与改前一致 |
| `GET /agent/status` | ✅ `connected:true`，5 工具全部列出，`data_as_of=2026-11-27` |
| `POST /v1/chat/completions` 透传 | ✅ 返回「正常」 |
| 前端式 body（system + stream）问「永谦今天开吗」 | ✅ rounds=2 `resolve_place,get_opening_info`，答 `event_driven` 未编时段 |
| 「帮我把地图放大一级」 | ✅ 完整输出 `[[locus:{"action":"zoom","delta":1}]]`，**动作能力未被压制** |
| 「你好，你是谁」 | ✅ rounds=0，不调工具 |
| CORS | ✅ 四个 Allow 头 + Expose 三头齐全 |

**遗留（P4 及以后）**：Venue 坐标回填 + `amap_poi_id` 对齐；MCP 崩溃重连实测；并发隔离；`deepseek-reasoner` 入参替换实测。

### P3.1 线上问题修复：工具调用标记泄漏（2026-11-27）

**现象**：用户在页面上问「永谦今天开吗」，回答里出现模型的原始调用标记：

```
｜｜DSML｜｜ calls>
｜｜DSML｜｜ invoke name="resolve_place">
```

**根因（不是模型的问题，是路由漏判）**

`PLACE_WORDS` 里有「开门」「开不开」，但**没有「开吗」**。于是「永谦今天开吗」一个词都没命中 → `needTools=false` → 走 plain 分支，**不给模型任何 tools**。模型仍然想查数据，就自己"发明"了一个调用并写成正文，于是原文泄漏。

复现证据（非流式）：

```
finish_reason: stop
tool_calls: null
locus: null                     ← 证明走的是 plain 分支
content: '我需要先查一下…\n<tool_call>{"name":"resolve_place",…}</tool_call>'
```

**四层修复**

| 层 | 做法 | 文件 |
|---|---|---|
| ① 路由根治 | 场地名不再手写词表，直接取数据层 `name + aliases`（新增场地自动生效）；补「开吗/开着/还开/营业/能进/今天开」 | `agent-host.mjs` |
| ② 救回文本调用 | 正文里出现标记时，解析成真的 `tool_calls` 继续执行（只认工具表里存在的名字），用户仍拿到真实数据 | `agent-host.mjs` |
| ③ 输出清洗 | `stripToolMarkup()` 覆盖 `<tool_call>`、`<tool_calls>`、`<\|DSML\|>`、全角 `｜｜DSML｜｜` | `agent-host.mjs` |
| ④ 流式不减体验 | 工具路径末轮改「非流式取全文 → 清洗 → 分块 SSE」；闲聊路径用 `pipeStreamSanitized` 边流边过滤（含跨 chunk 前缀），首字速度不变 | `agent-host.mjs` |

**回归固化**：新增 `npm run guards`（26 用例），覆盖 10 条该命中、4 条不该命中、两种标记格式的解析与清洗、别名来自数据层。改词表或改正则先跑它。

**实测（8788，修复后）**

| 用例 | 结果 |
|---|---|
| 「永谦今天开吗」 | ✅ 命中别名「永谦」→ rounds=2 `resolve_place,get_opening_info`，答案正确，**零标记** |
| 「今天开吗」（无场地名） | ✅ 走工具路径，模型诚实反问"想问哪个场地" |
| 「你好，你是谁」 | ✅ plain 分支 + 流式过滤，无标记 |
| 「帮我把地图放大一级」 | ✅ `[[locus:{"action":"zoom","delta":1}]]` 完整保留 |
| `npm run guards` | ✅ 26/26 |

### P3.2 回答质量修复：空结果解释力 + 场所幻觉（2026-11-27）

**现象**：页面上问「玉泉这周有活动吗」，回答里有两处站不住：

1. 「或到「永谦」广场，现场看海报」—— **库里没有"永谦广场"这个场所**（永谦是学生活动中心，只有楼）。原 prompt 禁编楼名，模型改用"广场"这个泛指绕过去了。
2. 「如果你把具体日期范围，我可以再查」—— **假承诺**。库里活动总共 8 条、覆盖到 11-28，12 月是空的，任何未来日期都查不出东西。

**根因**：`search_events` 只返回「本库未收录」，**没告诉模型库有多大、覆盖到哪天**。模型不知道"为什么空"，只能用通用建议填空，于是编场所、画空饼。

**修复**

| # | 改动 | 文件 |
|---|---|---|
| 1 | `searchEvents` 新增 `coverage: { total_in_library, earliest, latest, latest_is_before_query, note }`；`note` 在 count=0 时写明"本库共 N 条，覆盖 A 至 B（早于查询结束日 C，更晚的尚未收录）" | `tools.mjs` |
| 2 | SYSTEM_PROMPT 第 4 条改为：用 coverage 讲清覆盖区间；latest 之后不承诺可查。新增第 5 条：**只能引用工具返回的 venue；禁止用"广场/大厅/门口/摊位"泛指指代具体地点** | `agent-host.mjs` |
| 3 | 修数据拼写错误：`"zijin'gang"` → `"zijingang"`（`event.json` ×2、`org.json` ×1、`store.mjs` CAMPUS_LABEL、`server.mjs` CAMPUS_ENUM、`try-tools.mjs` 用例） | 6 处 |

**实测（8788，修复后）**

| 用例 | 修复前 | 修复后 |
|---|---|---|
| 「玉泉这周有活动吗」 | 编"永谦广场" | ✅ 「本库共收录 8 条，只覆盖 11-19 至 11-28；11-28 之后的还没有收录」 |
| 「玉泉下周有活动吗」 | 假承诺"给我日期再查" | ✅ 说明查询区间 11-30~12-06，指出"下周属于本库覆盖范围之外" |
| 「活动海报一般贴在哪」 | 编场所 | ✅ 实调 `search_venues` 查不到，直接承认"本库没收录这类信息" |

**回归**：`npm run guards` 扩到 **34 用例**（新增 [6] 空结果必须带 coverage、[7] 校区取值一致性）。`try` 19/19、`smoke` 通过。

### P3.3 日期理解修复：当前日期必须动态注入（2026-11-27）

**现象**：问「11月24日玉泉有什么活动」，回答"2025 年 11 月 24 日库里没有收录"。今天是 2026-11-27，用户说的是今年。

**根因**：`SYSTEM_PROMPT` 里**没有"今天是几号"**。模型缺少当前时间锚点，遇到省略年份的日期只能自己补，补成了 2025。

**修复**

| # | 改动 | 文件 |
|---|---|---|
| 1 | 新增 `todayInShanghai()`：用 `Intl.DateTimeFormat` + `timeZone: "Asia/Shanghai"` 取当日日期与星期，**每次请求动态生成，不硬编码** | `agent-host.mjs` |
| 2 | `SYSTEM_PROMPT` 常量 → `systemPrompt()` 函数，首句改为"今天是 YYYY-MM-DD（周X，北京时间）"，并加独立段落：省略年份的日期按**最接近今天且已过去**的那一天理解，禁止擅自换年份 | `agent-host.mjs` |
| 3 | `__test` 导出补 `systemPrompt` / `todayInShanghai`，guards 新增 [8] 组 4 条用例（含"日期不是硬编码"校验） | 2 文件 |

**实测（8788，修复后）**

| 用例 | 修复前 | 修复后 |
|---|---|---|
| 「11月24日玉泉有什么活动」 | ❌ 按 2025 年查，答"无收录" | ✅ 查出 1 条真实活动（光电男排三连冠），并标注"时间精度只到日、公众号报道" |

**回归**：`npm run guards` **38/38**、`try` 19/19、`smoke` 通过。

**通用教训**（与本项目前两个 bug 同源）：模型需要的**前提事实**（当前时间、可用工具、数据边界）只要缺一项，它就会用编造填补。所以时间锚点、工具注入、覆盖区间这三样必须硬性提供，不能指望模型"知道"。

### P3.4 已知瑕疵（未修，待定）

问「11月28日有什么活动」（**未限定校区**）时，Host 按玉泉过滤，答"没有收录"，**漏掉了当天唯一的真实活动**——离散几何与人工智能学术研讨会（`off_campus`，欧亚美酒店一楼西湖厅）。

原因：模型自行加了"玉泉校区"限定，且 `search_events` 单次查询只按一个 campus 过滤。

两个可选修法（未实施，需产品决策）：

- **A（轻）**：SYSTEM_PROMPT 加规则——用户未限定校区时，`campus` 传 `null`，并在回答中分列「玉泉 / 紫金港 / 校外」。
- **B（重）**：`search_events` 结果为空且 `campus` 非空时，自动补一次不带 campus 的查询，在 `related_elsewhere` 字段返回同日其它校区条目。

### P4 作用域（scope）实现：选区即边界（2026-11-27）

**问题**：用户在地图上选中不同地点，助手回答却始终是玉泉的数据。

**根因**：前端确实传了选区（当前 POI 坐标、地图 bbox），但只是一段中文文本塞进 system prompt；**5 个工具没有一个接收范围参数**，永远查全库。软约束→模型偶尔听，硬约束缺失→必然失效。

**一个必须分清的概念**：视野（viewport）≠ 作用域（scope）。视野连续、随拖动缩放变化、无身份；作用域离散、由用户显式选定、有身份。拿 bbox 当作用域，用户缩放一次智能体就换了。

**设计：scope 三层贯通，模型无权决定**

| 层 | 做法 | 文件 |
|---|---|---|
| 数据 | 新建 `zone.json`（4 个区域：浙大/玉泉/紫金港/校外）；`venue.zone_ids` 为归属**唯一真相源**，zone 的场地清单由 store 反向聚合，不维护两份 | `data/zone.json`、`data/venue.json` |
| store | `normalizeKey()`（不剥地名前缀，与 `normalizeName` 区分）；`resolveZone()`（多候选取名字最长者，「浙江大学玉泉」落到玉泉而非全校）；`zoneScopeOf()` 含一层子作用域汇总 | `src/store.mjs` |
| 工具 | `scopeContext()` 统一校验；5 个工具全部接受 `scope`；越界返回 `out_of_scope: true` + 可照读的 `hint`，**不静默返空**；`coverage` 改为按作用域统计 | `src/tools.mjs` |
| 协议 | 补 `scope` 参数（描述写明"由系统注入，模型不要填"）；注册第 6 个工具 `get_scope_summary` | `src/server.mjs` |
| Host | 从 `body.scope` 读取（独立字段，不从 messages 解析）；**每次工具调用强制覆盖 `scope`**，模型传什么都顶掉；提示词注入作用域名 | `src/agent-host.mjs` |
| 交付 | `GET /agent/scope?zone=xxx` 返回已收录点位清单，供前端渲染"这个智能体懂什么" | `tools/llm-proxy.mjs` |

**为什么 scope 不能让模型决定**：放进 prompt 是软约束，模型可以"忘记"或绕过；只有 Host 覆盖工具参数才是硬约束。这与项目在 HeyLocus 里"位置即权限"是同一个思路——位置即作用域。

**第 6 个工具 `get_scope_summary`**：返回该区域内已收录的全部点位（含中文类别、开放方式）、活动覆盖区间、相关单位。既是给模型看的边界说明，也是给前端渲染清单的数据源。用户看到清单才知道该问什么。

**实测（8788，同一问题两个选区）**

| 选区 | 问「永谦今天开吗」 | 工具轨迹 |
|---|---|---|
| 玉泉 | ✅ 详答：无固定开放时间、今天无排期 | `resolve_place,get_opening_info` |
| 紫金港 | ✅ 「永谦不在我现在的范围内：我只负责紫金港校区。想问玉泉的永谦需要切换范围」 | `resolve_place` |

| 选区 | 问「你能查什么」 | 结果 |
|---|---|---|
| 玉泉 | ✅ 输出 9 个点位表格 + 主动交代"活动只到 11-25、坐标未补、给不了导航" | `get_scope_summary` |
| 不指定 | ✅ 返回 4 个可选区域 + 全库总量，保持旧行为 | — |

**本轮同源 bug 复发一次**：「你能查什么」漏出 `<tool_call>` 标记。两处修：① 路由新增 `CAPABILITY_WORDS`；② 流式过滤器前缀识别从「结尾是 `<` 或 `<|`」改为「结尾是任一标记形态的前缀」——原来 `<tool_call>` 被拆成 `<tool` + `_call>` 时前缀会先漏出去。这两个修法都补进了 guards。

**回归**：`guards` **80/80**（新增 [9] 作用域 19 条、[10] 能力询问路由、[11] 流式前缀、[12] scope 归一化）、`try` **31/31**（新增 13 条作用域用例）、`smoke` 6 工具全部通过。

**尚未做**：

- 坐标仍 8 条 `pending`，点位级 3km 圆/手绘多边形还做不了；校区级已用「近似圆心 + 半径」粗归（见 P4.1）
- 一个区域内的"所有点位"只能是"已收录的点位"——高德 3km 内有数千 POI，本库 9 个，口径必须诚实声明

### P4.1 前端接通 scope + 选区判定 + 已收录点位（2026-11-27，第 4 步）

**问题**：上一轮 scope 只在接口层生效（curl 测得对），前端根本没传 `body.scope`，用户在页面上选什么都是同一个答案。

**选区从哪来：只从「选中的地点」推，不跟 bbox**
用户选的是一个 POI（有身份），视野是连续的（没身份）。所以 scope 只在地点变了才变。

`store.zoneForPlace({name, lng, lat})` 四级判定，越靠前越可信：

| 优先级 | 规则 | 例 |
|---|---|---|
| 1 `campus_word` | 名称里写了已收录校区 | 「浙江大学紫金港校区第一教学楼」→ 紫金港 |
| 2 `unknown_campus` | 名称里写了本校但未收录的校区 | 「浙江大学西溪校区」→ 范围外（**不能**因"浙江大学"前缀落到全校） |
| 3 `venue` | 命中库内点位（只认 exact） | 「永谦学生活动中心」→ 玉泉 |
| 4 `exact`/`contains` | 命中作用域名/别名 | 「玉泉」→ 玉泉 |
| 5 `approx_circle` | 落在 `boundary.center + radius_m` 内 | 玉泉里的「第七教学楼」→ 玉泉 |
| 6 `outside` | 以上都不成立 | 「西湖风景区」→ `z_outside` |

两个踩过的坑：

1. **场地别名会吃错校区**：「浙江大学紫金港校区第一教学楼」曾被别名「第一教学楼」判成玉泉的 `v_yq_j1`。所以校区词优先级**高于**场地别名，且场地只认 `exact`。
2. **「浙江大学」是全校父作用域**：光看名称命中会把西溪判成全校，进而拿玉泉数据回答。所以先拦未收录校区词。

**新增 `z_outside`（type=negative）**：把「这里我答不了」显式化。命中它时所有工具返回 0 条 + 诚实说明，而不是让模型拿别处的信息凑答案；`known_scopes` 里过滤掉它，避免被当成可选区域。

**改动**

| 文件 | 变更 |
|---|---|
| `data/zone.json` | 玉泉/紫金港补 `boundary.center + radius_m`（`coord_accuracy: approx`，手工估计、未经地理编码校准，只用于粗归校区）；新增 `z_outside` |
| `src/store.mjs` | 新增 `zoneForPlace()`、`campusWordIn()`、`metersBetween()`、`UNCOLLECTED_CAMPUS` |
| `src/agent-host.mjs` | 新增 `placeScope()`（判定 + 带上该区域已收录清单，一次请求取全） |
| `src/tools.mjs` | `known_scopes` 过滤 `type=negative` |
| `tools/llm-proxy.mjs` | 新增 `GET /agent/scope/resolve?name=&lng=&lat=` |
| `index.html` | 作用域条 UI + `body.scope` 上报 + 换地点重判、手动切换优先（约 +260 行） |

**前端交互**：面板标题下多一条作用域条——`● 浙江大学玉泉校区 · 已收录 9 个点位 · 4 场活动`，点开是 9 个点位 chip（点一下填进输入框「X 今天开吗」）+ 四个区域可手动切换（当前高亮）。范围外时圆点转警示色、文案变「未收录此位置 · 这个范围我答不了」。换地点自动重判；手动切过的范围只对当前地点有效，换地点即重置（否则带过去就是错的）。

**实测**

| 选区 | 作用域条 | 问「永谦今天开吗」 |
|---|---|---|
| 永谦（玉泉点位） | 玉泉 · 已收录 9 个点位 · 4 场活动 | ✅ 详答，无固定开放时间 |
| 紫金港第一教学楼 | 紫金港 · 已收录 0 个点位 · 2 场活动 | ✅ 「不在你现在选中的紫金港校区范围内」+ 提示当前范围 0 个点位 |
| 西湖风景区 | 未收录此位置 | ✅ 「你选中的区域是「未收录区域」…请先切换到玉泉校区」 |

**回归**：`guards` 80/80、`try` 31/31、`smoke` 6 工具通过；`page` 内联脚本 `node --check` 通过；CDP 注入三个地点读 DOM 确认作用域条文案与 `chat.scopeId` 均正确（`z_yuquan` / `z_zijingang` / `z_outside`）。

**已知取舍**：校区圆心是估值（玉泉 120.1256,30.2635 r=1000m；紫金港 120.0868,30.3045 r=1600m），边缘 POI 可能误判，所以名称命中永远优先于坐标；紫金港南北跨度大，这条尤其明显。补真实坐标+边界后替换。




### P5 稳定性实测与信息完整性（2026-11-27 晚）

按顺序做了三件事：坐标回填工具就绪 → 三项未实测 → P3.4 漏活动修复。第二项**找出并修掉 3 个真实 bug**。

#### 5.1 坐标回填：改成浏览器内编码（不需要 Web 服务 Key）

原计划用高德「Web 服务」Key 服务端批处理，但本机只有「Web端(JS API)」Key，类型不能调 restapi。

改为浏览器内跑：`amap-explorer/tools/coords-backfill.html` 自动读本机 `amap_key`/`amap_sec`，用 JS API 的 `PlaceSearch` + `Geocoder` 逐条编码（GCJ-02，与地图同源），页面直接给出「距玉泉估计圆心多少米 / 是否在圈内」的判定表。结果 JSON 交给 `scripts/apply-coords.mjs`（`npm run coords:apply`）校验后写库。

写库脚本拦四类错：id 不存在、坐标不在杭州 bbox、两馆坐标重复、离群超阈值（默认 1500m 只告警）。结构沿用既有 schema：`coord: {lng, lat, crs:"GCJ-02"}`、`coord_status: "verified"`、附 `coord_source`；写前自动备份。

**测试（用临时副本，真实数据未被污染）**：正常 9 条干跑通过；脏输入（错 id／字符串坐标／越界／重复点）全部被拦并逐条报因；`--write` 后 9 条落位、备份生成、真实文件仍是 1 条 approx。`guards`/`try` 不受影响。

#### 5.2 三项未实测 → 修掉 3 个 bug

| 项 | 结果 |
|---|---|
| 并发隔离 | ✅ 4 个请求同时打（2× 玉泉 + 2× 范围外），各自答案不串台，`X-Locus-Tools` 各归各的 |
| `deepseek-reasoner` 入参 | ✅ 响应 `model` 字段回落成 `deepseek-chat`，无 `reasoning_content`，2s 完成且工具正常 |
| MCP 子进程崩溃 | ❌→✅ 首次实测直接暴露设计缺陷，见下 |

**bug 1：子进程崩了永远不会重连。** `kill -9` MCP 子进程后，`client` 对象仍然非空，`ensureClient()` 一直把它当活连接返回，`lastFailAt` 也没被设——冷却机制形同虚设，表现是"降级成纯对话且永不恢复"，只能重启代理。
修法：连接成功后挂 `c.onclose`/`c.onerror`（SDK 在传输层关闭时回调），置空 client、清空工具表、记冷却起点；`callToolSafely` 里再用 `isDeadTransport()` 区分"传输层死了"和"工具逻辑报错"，前者立刻 `dropClient()`。

**bug 2：非流式响应丢了工具轨迹头。** 三个非流式分支都算了 `X-Locus-Tools` 却没挂到 `writeHead`（前端一直用流式，所以没暴露；非流式客户端和测试脚本全看不到轨迹）。补齐三处。

**bug 3：降级时残缺标记泄漏给用户。** 工具不可用时模型仍照提示词去"假装调用"，吐出残缺的 `<｜`；非流式只跑一遍 `stripToolMarkup`，切不干净，用户直接看到 `<｜`。
修法：① 工具不可用且问题需要工具时，在提示词里硬性告知"没有工具可调，不要输出任何调用标记"；② 新增 `cleanFinalText()`——先剥完整标记，再用 `heldPrefixLen()` 砍掉末尾半截标记，最后若只剩标点残渣就返回空串由调用方兜底；③ `MARK_FORMS` 补全角形态 `<｜`、`｜｜`（原先只认 ASCII `<|`，所以 `<` 会留下）。补 `[13]` 8 条用例。

**崩溃恢复实测**：预热 → `kill -9` 子进程 → `connected=false` / 冷却 28s / 诚实降级（不再泄漏标记）→ 等 32s → 自动重连，新子进程起来，同一问题恢复正常数据答案。

#### 5.3 P3.4 漏掉校外活动：方案 B 落地

**问题**：「11月28日有什么活动」在玉泉作用域下答"没有收录"，而当天真有一条（离散几何与人工智能学术研讨会，校外·欧亚美酒店一楼西湖厅）。范围约束把真实信息一起吞了。

**做法**：`searchEvents` 在**作用域内查空**时，用同一套「公开/时间窗/关键词/单位」条件在范围外再筛一次，结果放进 `related_elsewhere`（每条带 `out_of_scope: true` + `campus_label`），并给模型一段 `related_note` 说明"可以告知用户、但不能当作范围内推荐"。

**踩到的坑**：第一版 `related_elsewhere` 复用了带 `campus` 的判定函数——模型查玉泉时会传 `campus='yuquan'`，那条 `off_campus` 的活动正好被自己的 campus 条件筛掉，结果永远为空。拆成 `matchesBase`（公开/时间/关键词/单位）与 `matches`（再叠 campus）两层才对。

**另一个坑**：工具结果对了，模型还是不提——因为作用域提示词写着"范围外的问题直接说不在范围内，不要用范围外的信息"。加了例外条款后：范围外信息可以点名，但必须说明它不在当前范围、不算本范围推荐。

**实测**：「玉泉校区范围内 11月28日没有收录（本库玉泉只 4 条、覆盖到 11-25）→ 范围外补充一句：有 1 条「离散几何与人工智能学术研讨会」，校外·欧亚美酒店一楼西湖厅，不算本范围推荐」。

**回归**：`guards` **88/88**（新增 [13] 清洗 8 条）、`try` **32/32**（新增范围外补充用例）、`smoke` 通过。

**仍未做**：坐标要等他打开页面点一次（需要他浏览器里的 JS Key）；点位级 3km 圆/多边形判定；`related_elsewhere` 目前不限校区数量，跨校区多了要不要分校区小节待产品决定。

### P6 去掉回答里重复的「数据截止」尾注（2026-11-27 晚）

**问题**：每条回答末尾都跟着「数据截止：2026-11-27」。这条信息本身没错，但**同一串文字在每次回答里重复 = 噪音，不是信息**。用户直接提出要去掉。

**来源三处**：① `systemPrompt()` 规则 3「每个涉及场地/活动的回答结尾注明数据截止时间（data_as_of）」；② `server.mjs` 里 `search_events` 的工具描述「回答时必须带上数据截止日」——模型会照工具描述执行；③ 前端只在 `console.debug` 里打过，界面上没有任何固定展示位置。

**改法：从"每条都说"改成"该说才说 + 固定显示一处"**

| 位置 | 改动 |
|---|---|
| `systemPrompt()` 规则 3 | 改为条件式：只在①问到覆盖区间之外 ②count=0 需说明"只收录到某天" ③用户问数据新旧 三种情况提一句；其余不复读 |
| `search_events` 描述 | 改成「返回含 data_as_of（数据覆盖截止日，用于说明覆盖区间，**不需要**每条回答都复述）」 |
| 前端作用域条 | 第二行固定显示：`已收录 9 个点位 · 4 场活动 · 数据至 11-27`（取 `data_as_of` 的月-日，省年份控宽度） |
| 数据层 / 响应头 | **保留不动**：`envelope().data_as_of` 与 `X-Locus-Data-As-Of` 是机器可读的真相源，去掉的是"朗读"而不是"数据" |

**为什么不是简单删掉**：数据新鲜度是真实约束——本库玉泉只有 4 条活动、只覆盖到 11-25。把它从回答里彻底删掉，模型就会在问到 11-28 时直接说"没有活动"，把"没收录"说成"不存在"。所以保留提示词里的**条件触发**（覆盖边界必须讲），只删掉无条件复读。

**实测（重启后真实模型）**：
- 「图书馆几点关门」→ 答案干净，无尾注（原本每次都带）。
- 「11月28日有什么活动」→ 仍如实说明「本库玉泉只收录到 2026-11-25（共 4 条），26 日之后还没进库」+ 范围外那条学术研讨会，边界没丢。

**前端核对**：CDP 读 DOM 得 `.sc-n` 文案 `已收录 9 个点位 · 4 场活动 · 数据至 11-27`，高 16px、宽 207px（容器 382px），单行未换行。回归 `guards` 88/88、`try` 32/32、`smoke` 通过、`node --check` 通过。

### P7 坐标回填实际执行：7/9 落库，2 条被拦（2026-11-27 晚）

用户用 `coords-backfill.html` 跑出 9 条结果发过来，**其中 2 条是错的**，写库脚本原先的四道校验（id / 杭州范围 / 重复点 / 离群）**一条都拦不住**——因为坐标格式完全合法、距离也在 1000m 圈内，只是那不是同一栋楼。

| 场馆 | 命中的 POI | 问题 |
|---|---|---|
| 第一教学大楼 | 浙江大学**附属中学**玉泉校区**求是楼** | 命中的是浙大附中（高中），不是浙大的一教；两者相距 770m 但都在圈内 |
| 曹光彪大楼 | 浙江大学玉泉校区**软件楼** | 名字完全无重合，是另一栋楼 |

**根因**：高德 `PlaceSearch` 返回的是"名字最像的结果"，不是"对的那个"。子串相似度高、校区名又都能匹配上，靠距离和坐标格式无法区分。

#### 新增第五道校验：POI 名称一致性

`apply-coords.mjs` 增加 `nameMatchesPoi()`：场馆名 + 别名 + 去掉位置词（浙江大学/玉泉/校区）与通用词（大楼/图书馆/体育馆…）后的"特征字"，只要有**任一**片段出现在 POI 名里才算同一处。实测三个边界：

- `第一教学大楼` vs `…附属中学…求是楼` → 无重合 → 拒（正确）
- `曹光彪大楼` vs `…软件楼` → 无重合 → 拒（正确）
- `第三教学大楼` vs `第三教学大楼（地址解析）` → 全名重合 → 过

留了 `--allow-name-mismatch <id>` 逃生口，按 id 逐个放行，不做全局开关。同时按 POI id 有无分级：有 id → `verified`（可导航），只有地址解析 → `approx`（误差可能上百米，不能用于 3km 判定）。

#### 页面同源 bug：判定分支写重了

`coords-backfill.html` 里原本算了 `named`（名称是否吻合），但下一行写成 `state: d > RADIUS ? 'far' : (named ? 'ok' : 'ok')`——两个分支都是 `'ok'`，等于没判。所以那两条错命中在页面上也显示"在圈内"，把它发给我之前看不出来。

一并改掉：① 新增 `mismatch` 状态，标签「名称不符 ⚠」并计入统计；② 表格新增「关键词 / 重搜」列，**每条都能单独改关键词重搜**（不必为两条重跑全部 9 条）；③ 两栋楼的默认关键词换成更贴近高德口径的别名（`浙大玉泉 教一` / `浙大玉泉 计算机学院大楼`）。

#### 落库结果

9 条落库后的状态分布：

| 状态 | 条数 | 场馆 | 能否用于导航 |
|---|---|---|---|
| `verified`（有 POI id） | 6 | 永谦、图书馆、邵逸夫体育馆、田径场、游泳池、邵逸夫科学馆 | 可以 |
| `approx` | 2 | 第三教学大楼（仅地址解析）、曹光彪大楼（旧估值，本次未覆盖） | 仅粗定位 |
| `pending` | 1 | 第一教学大楼 | 不能 |

**几何自检**：7 条坐标两两最大跨度 873m、最小间距 104m（永谦↔邵逸夫体育馆，本就相邻），成团、无离群。

**实测收益**：问「永谦在哪，和图书馆隔多远」→ 模型答「直线约 450 米，步行 6~8 分钟」；实际坐标算得 442m，误差来自四舍五入。坐标真正进了上下文。

**待办**：一教、曹光彪两条重搜后重跑 `npm run coords:apply`；补齐后 `z_yuquan` 的作用域可升级为真实边界（多边形或中心点+精确半径），替掉现在的手工估值圆心。

### P8 第二轮回填：8 条落库，一教二次失败（2026-11-27 晚）

用户按页面的「重搜这条」重跑后发来第二轮数据。结果：

#### 曹光彪大楼：对了，但 POI 用的是"入驻单位名"

命中「浙江大学玉泉校区**计算机学院**」（B023B1BTYM）。我原先的特征字校验会把它误拒——`曹光彪大楼` 与 `计算机学院` 字面无任何重合。

这不是偶然：查 `org.json` 发现 `o_cs 计算机学院` 的 `building_venue_id` **就是** `v_yq_cgb`。也就是说"楼名"与"驻在里面的学院名"在 POI 库里可以互换，属于结构性事实，不是猜的。

**做法**：校验加第二路 `hostedOrgMatches()`——从 `org.json` 建"楼 → 入驻单位"索引，若 POI 名包含该楼的某个入驻单位名（`short_name` 或全名去「浙江大学」前缀），也算同一处。**只认 `building_venue_id` 明确指向本楼的单位**，不做任何模糊放宽。

同一规则下，一教仍被拒（详见下），说明它不是放水，是精确判定。

#### 第一教学大楼：第二关键词命中「整个校区」

换成 `浙大玉泉 教一` 后，命中的是「**浙江大学(玉泉校区)**」（B023B02GYJ）——整个校区的 POI，坐标为校区代表点 (120.122946, 30.263776)，距圆心 257m，格式与距离全部合法。页面正确标了 `name_matched: false`，脚本也拒了。

这是第三类坑，比前两类更隐蔽：**POI 名比场馆"大一级"**（校区 vs 楼）。前两轮分别是"更小一级"（附中的楼、软件楼），三者合起来构成一条规律——

> PlaceSearch 失败时不会报错，它会返回一个"名字相关性最高"的 POI，可能比目标更大（校区）、更小（某栋具体楼）、或完全无关（同名的其它机构）。距离过滤器挡不住任何一种。

留待下一轮：改用 `浙江大学玉泉校区信电学院`（`o_isee` 的 `building_venue_id` 即 `v_yq_j1`，同曹光彪那套逻辑）。

#### 落库结果（9 条）

| 状态 | 条数 | 场馆 |
|---|---|---|
| `verified` | 7 | 永谦、图书馆、邵逸夫体育馆、田径场、游泳池、**曹光彪大楼**、邵逸夫科学馆 |
| `approx` | 1 | 第三教学大楼（仅地址解析，无 POI id） |
| `pending` | 1 | 第一教学大楼 |

第三教学大楼同理可用 `浙江大学玉泉校区光电学院` 重搜（`o_opt` → `v_yq_j3`）升级为 verified。

#### 顺带修掉一处过时文案

曹光彪的 `note` 还写着「坐标为第三方地图 POI 近似值，精度未验证，勿直接用于导航」——状态已升为 verified，模型却仍照旧念这句免责声明（实测第一次提问就念了）。改为记录真实来源与核对依据；`v_yq_j3`、`v_yq_j1` 的 note 也按真实状态重写。

> 教训：`coord_status` 变了，挂在同一个对象上的自然语言描述不会自己跟着变。状态与文案要一起改，否则模型会拿旧免责声明覆盖新事实。

#### 实测

- 问「曹光彪大楼离图书馆多远」→ 答「直线约 460 米，步行 600~700 米」；按坐标实算 441m。
- 修复 note 后再问，免责声明消失，改为正常给坐标与方位。
- 回归：`guards` 88/88、`try` 32/32、`smoke` 通过。

---

### P9 采集流水线落地：入库脚本 + 检索扩面 + 路由漏判（2026-11-30）

背景：采集工作外包给其它 AI，需要一条「交包 → 校验 → 入库 → 能答」的通路。分三步做，第三步暴露出一个更上游的问题。

#### 9.1 入库脚本 `scripts/import-knowledge.mjs`

干跑出报告、`--write` 才落盘，写前自动备份。合并语义是三步里最需要想清楚的：

| 情况 | 行为 | 对应的坑 |
|---|---|---|
| 字段没提到 / 显式 `null` | 保留原值 | 增量交付整条替换会把上次核实过的 `access.hours` 清空 |
| `aliases` / `tags` / `open_questions` | 并集 | 丢一个别名 = 丢一条检索路径，且失败是静默的 |
| `history` / `lore` | 按内容指纹追加 | 历史只增不改 |
| 其它数组 | 替换 | 这些是「当前状态」 |

校验分两层：五道硬校验（id / 坐标 / 重复点 / POI 名称 / 外键）拒整批，五道结构检查（必填与枚举 / 信源 / tags / L1 结构 / 时效）里错误也拒、警告只提示。

只补 L1 知识的条目会跳过坐标校验——否则改一句 `narrative` 会被既有的 `pending` 坐标连坐。

#### 9.2 检索扩面

- `VENUE_SEARCH_FIELDS` 从 4 项扩到 10 项，`floors.functions`、`rooms`、`practical`（cost/parking/facilities/good_for）、`narrative`、`history[].event`、`address` 都能命中；返回带 `matched_on`。
- 刻意**排除** `rules` / `pitfalls`：它们否定式（"禁止饮食"），会把「饮食」搜成图书馆。
- `CATEGORY_LABEL` 9 → 26，覆盖校园/商业/交通/景区/文化/街区六类；`server.mjs` 的 `CATEGORY_ENUM` 改为从它派生，不再抄第二份。
- 活动关键词加入主办单位 name / short_name，不再依赖采集方把单位名抄进 `tags`。
- 查询加分词回退：模型把概念写成「琴房 钢琴」时整串匹配必落空。

#### 9.3 最值得记的一个 bug：路由把检索挡在门外

第一版扩完检索字段后测「玉泉哪里能练琴」，仍然是 0 条。查日志：`route=no_rule_hit` —— **工具根本没挂上**。

原因：`route()` 只认活动词、地点词、能力词和场地名别名。「哪里能练琴」既不包含场地名，也不包含"开放/几点"，于是判为不需要工具 → 模型手上没有任何数据 → 输出空 → 兜底文案还写成"工具未连接"，把路由漏判误导成了连接故障。

三处修正：

1. 路由增加**从数据派生的功能词表**（tags + 类别中文名 + good_for + facilities + 楼层功能，剥掉括号注释——「琴房（支持线上预约）」整体是搜不到"琴房"的）。
2. 再加一层句式兜底（`哪里` / `有没有` / `有地方` / `能打` …）。理由是方向不对称：多挂工具没成本，漏挂就是让模型编。
3. 兜底文案按 `mcpReady` 分开写，路由不查库不再是"连接故障"。

顺带修掉一个更隐蔽的：`reload()` 原来只重建 MCP 子进程，**宿主进程自己的 `store` 缓存、`aliasCache` 没清**。新点位导进去后"能搜到"但"路由不认识"，表现为导入成功却不生效。现在 `store.mjs` 导出 `resetCache()`，`reload()` 一并清三个缓存。

#### 实测

- 问「玉泉哪里能练琴」→ `X-Locus-Tools: search_venues,search_venues,get_venue_detail` → 答「永谦 1 楼有琴房，支持线上预约，同层还有研究生艺术团排练厅」。改之前是"库里 0 条命中"。
- 问「数学学院最近有什么活动」→ 正确说明未收录，并交代覆盖区间。
- 回归：`guards` 105/105（新增 [15] 检索可达 6 条、[16] 路由功能词 10 条）、`try` 32/32、`smoke` 6 工具通过。
- 入库脚本用两套 fixture 验过：错误包 7 条错误全部命中并拒收；正常包对数据副本 `--write` 后 aliases 并集、tags 并集、`note` 与坐标等未提及字段全部保留。

> 教训：**能力做完了不等于能用。** 检索字段、工具、数据都对了，只要路由那一道不认这个词，用户看到的还是"没查到"。排查顺序应该是"请求有没有走到工具"，而不是"工具查得对不对"。

### P10 首次接入外部研究快照：43 场所入库（2026-11-30）

外部 AI 按 `PLACE-KNOWLEDGE-SPEC.md` 采了一个玉泉交付包（43 场所 / 16 组织 / 0 确认活动 / 408 条字段证据）。
接入时暴露三个问题，都不是"数据质量差"，而是**接收端不够健壮**：

#### 1. 校区级知识没有通道（硬错，整批拒收）

`knowledge/` 目录按约定是"一场所一文件"，交付方多放了一份 `knowledge/z_yuquan.json`（校区校史/总机/办学格局）。
旧逻辑一律当 venue 处理 → `V1`（id 前缀必须是 `v_`）+ `V5`（指向不存在的场所）两条硬错 →
**43 个场所被连坐整批拒收**。

修法：`knowledge` 分流。`id` 以 `z_` 开头或带单数 `zone_id` 的走 zone 表，其余走 venue 表。
同时给 `get_scope_summary` 增加 `zone_knowledge` 字段输出校区知识——
**不输出就等于死数据**，而校区知识的正确落点本来就是"问范围"的那个工具。

#### 2. 研究快照会把已知信息降级（静默，最危险）

交付包的语义是"我这一轮没查到就写 unknown/pending"，但合并语义是"新值覆盖旧值"。实测 12 处降级：

| 场所 | 字段 | 库中原值 | 交付包提出 |
|---|---|---|---|
| v_yq_library | coord_status | verified | pending |
| v_yq_tiyuguan | access.mode | reservation | unknown |
| v_yq_pool | access.mode | seasonal | unknown |
| v_yq_j1 | access.mode | scheduled | unknown |

照单全收的后果：图书馆本来能导航、能答"现在开吗"，导入后统一变成"建议自行确认"——
**导入让系统变笨，而且没有任何报错**。这正是标准 §11 第 8 条那个坑的批量版。

修法：`DEGRADE_RULES` 显式定义降级（`access.mode=unknown`、`coord_status=pending`），
命中时保留原值，并把"本批未核实、沿用原值"写进该条目的 `open_questions`。
被拦下的 12 处会在导入报告里逐条打印，不静默。

#### 3. 路由不认识"校区级提问"

「玉泉校区什么来头？学校总机多少」→ `route=no_rule_hit` → 不挂工具 → **回答直接空白**。
词表里只有活动词、场地词、能力词、功能词，没有"校史/总机/地址/办学"这一类。
修法：新增 `ZONE_WORDS` 触发 `get_scope_summary`。

#### 一个必须记住的运行态边界

`POST /agent/reload` 清的是 **MCP 子进程 + store 缓存 + alias/feature 缓存**。
**宿主进程自己加载的 `agent-host.mjs` 代码它换不掉**——改了路由/提示词必须重启代理进程。
这次就是先 reload 以为生效、实际仍在跑旧路由，白绕一圈。

#### 实测

- 导入：0 错误 / 10 警告；venue 9 → 43，org 6 → 17，zone 数据截止 2026-11-27 → 11-30
- 降级拦截 12 处；图书馆 `coord_status` 保 `verified`、`coords_ready=true`
- 问「玉泉校区什么来头」→ 1953 建校启动 / 1954 首批入驻 / 1957 迁校完成 / 2017 省级文保 + 总机，并主动区分"草龙传说只是轶事"
- 问「第一食堂离教一多远」→ 明确拒绝：两处 `coord_status=pending`，不编距离
- 问「玉泉有哪些教学楼可以自习」→ 点名 15 栋，并说明"在名录里 ≠ 现在开着"
- 回归：`guards` 113/113（新增 4 条校区级路由 + 3 条降级/时效）、`try` 32/32

#### 未接入（有意为之）

- `supplementary-places.json` 31 个实体（14 科研楼、5 校门、3 咖啡、医院/邮局/校园卡等）：
  用的是 `x_` 前缀和 `suggested_category`，**明确声明在现有枚举之外**，交付方也拒绝把它们强塞进学院楼。
  接入需要先扩 `CATEGORY_LABEL`（G10），属于 schema 决策，不能顺手做。
- `event-candidates.json` 1 条招聘宣讲：只有二手来源、`public` 未知，且自带
  `not_for_automatic_event_ingestion: true`，按交付方要求不入库。
- `additional-name-leads.json` 84 条名称线索：是线索不是地点。

#### 4. 前端自带提示词把任务框成了纯聊天（同日二次修复）

补完 `ZONE_WORDS` 后，**curl 直连能答对，页面上仍答错**：

> "玉泉校区的建校沿革不在我当前查询的范围内……总机电话我库里也没有收录。"

日志给出关键一行：`answer without tool call. round=0` —— 路由命中了、工具也注入了，
**模型一次都没调用就直接作答**。差别在于页面会多带一段自己的 system：
"回答用户对**当前选中地点**的提问""先给结论，正文**不超过 160 字**"。
问题不涉当前选中地点、又要求极简，模型就把任务理解为闲聊，从空上下文里"推理"出"库里没有"。

修法：在合并后的 system **最末尾**追加一段 `【工具优先 · 最高优先级】`——
明确"本轮已挂载检索工具，此规则覆盖上面所有篇幅与回答方式限制；未调用工具前不得说
'库里没有收录/查不到'"。位置很关键：长上下文里越靠后的指令权重越大，放在前面会被前端那段压住。

顺带记两点：

- 这段依赖 `mcpReady`，只能在 `ensureClient()` 之后拼。第一次写到了前面，
  直接 `ReferenceError: Cannot access 'mcpReady' before initialization`，整个代理进程崩掉——
  **提示词拼接也会崩服务**，改完必须 `node --check` + 真打一次请求。
- 闲聊不被误伤：「你好」仍然走 `plain. mcp=true route=no_rule_hit`，不注入工具。

**教训（继 P9 之后同一条的延长线）**：P9 是"路由不认词 → 工具没挂"，P10 是"工具挂了 → 模型不调"。
排查阶梯是四层：**路由认不认 → 工具挂没挂 → 模型调不调 → 调了数据对不对**。
每层都有各自的失效方式，只看最后一层的答案会把三层前因都归成"数据质量差"。

### P11 学术扩展接入：新开一层命名空间（2026-11-30）

外部 AI 在同一交付包里追加了学术扩展 `academic-20261130/`（10 教师 / 5 学院 / 2 团队 /
8 论文 / 5 奖项 / 19 问答卡 / 164 条字段证据 / 20 个来源）。接入方式与前一批**不同**：

#### 为什么这次不导入主表

扩展自己的 `MANIFEST.json` 写着 `auto_import: false`、`base_place_records_modified: false`，
理由也给了：原地点契约没定义人物与论文主表。更实际的理由是**元字段**——
每条记录带 `claim_type` / `verification_status` / `freshness` / `limitation`，
并进 venue 就得裁掉；裁掉之后「荣誉提名」会说成「最佳论文」、
「2023 年的旧地址」会说成「现在就在那」。所以新开 `data/academic.json` +
`src/academic.mjs`，与 store 并列，不写任何主表。

#### 三个坑，都值得记

**1）类别名 ≠ 数据键名（静默漏检）**

对外类别是 `person/paper/achievement`，数据键却是 `people/papers/achievements`。
第一版直接 `a[kind]` 取，`a["person"]` 恒 `undefined` ——
**结果只命中问答卡，人物、论文、奖项一条都进不来**，
而 `total_matched` 还显示"有结果"，看起来完全正常。
修法：显式 `KIND_TO_KEY` 映射。守卫 [18] 现在钉的是"检索必须到达 `ap_zhao` 本人"，
而不是钉"有返回"——钉返回值存在这种事，永远抓不到这类 bug。

**2）路由词表第三次漏项**

数据接进来、工具也挂上，但「赵春晖拿了什么国家奖」不含任何已有触发词 → `no_rule_hit`。
这是本项目第三次同一个失效（练琴 → 校区来头 → 学术）。
新增 `ACADEMIC_WORDS`（老师/教授/论文/作者/奖/研究方向/团队/专利…）。
教训写进词表注释：**数据接入与路由是两件事，缺一个都等于没接**。

**3）提示词必须压住"160 字"**

前端 system 要求"正文不超过 160 字"，而学术答案必须带来源、日期、核实状态。
`academicRules` 拼在 system **最末尾**（权重最高），明确五条：
区分 `source_fact` 与 `editorial_summary`；奖项按 `verification_status` 分档表述；
地址不等于在场、署名不等于实验地点；检索 0 说"本批未收录"；不排名、不比较学院强弱。

#### 跨包外键是真的会挂空

人物的 `campus_association.base_venue_id` 指向父包 `venue.json`，
`organizations[].base_org_id` 指向父包 `org.json`。这两张表已经入库，
所以导入器**必须校验它们存在**，否则人物会挂在一栋不存在的楼上、且不报错。
本批实测：`v_yq_control`（工业控制研究所楼）、`v_yq_j9`（第九教学楼）、
5 个 `base_org_id` 全部存在，0 例外键。

#### 新鲜度自检做成了运行时能力

用户的规则是"每次开查前检查 MANIFEST"。实现成 `sourceFreshness()`：
源包在本机就重算 SHA256 比对 → `changed: true/false`；
源包不在（换机器）→ `checked: false`，**明确表示无法判断，不假装新鲜**。

#### 实测

- 导入：引用完整性 + 跨包外键 + 语义红线全过，0 错误
- guards **136/136**（新增 [18] 共 21 条）、try 32/32、smoke 8 工具
- 「赵春晖在国家奖里是什么角色」→ 第三完成人 + 科技部目录（2026-07-08 发布 / 2026-11-30 抓取），
  并主动纠正"不能说第一完成人"
- 「MoiréEar 真的获最佳论文了吗」→ 明确"荣誉提名、非主奖"，且"仅作者主页自述、组委会未独立确认"
- 「去工控新楼能找到赵春晖吗」→ 拒绝："公开工作地址不等于实时在场"，并提示门禁未核实
- 「这几篇论文哪篇最牛」→ 拒绝排名，要求先给标题或 DOI

#### 未做（有意）

- 不把 `research/query.py` 那套离线检索搬进服务端——它依赖本目录结构，
  而 MCP 要能在没有源包的机器上跑。
- 不合并 `org.json` 与 `organizations.json`：前者是"玉泉有哪些单位"，
  后者是"这批教师属于哪个学院"，语义不同，合了会互相污染。

#### P11 补丁：中文长句检索的三个失效（同日）

上线后实测「工控新楼里有哪些老师」→ 模型连查 6 轮后**答空**。工具没报错、数据也在，
问题全在检索层，而且是三个独立缺陷叠在一起：

| 问法 | 症状 | 根因 |
|---|---|---|
| 工控新楼里有哪些老师 | 0 条 → 空答案 | 只建了"人→楼"，没建"楼→人"；且楼名只在 `base_venue_id` 里，没有名称表 |
| 玉泉有哪些做机器人的老师 | 0 条 | 中文无空格，整句当一个 token 去 `includes` 任何字段都是 false |
| MoiréEar 真的拿最佳论文了吗 | 0 条 | 词表按完整标题建，没人会念 `MoiréEar: Moiré Can See What You Cannot Hear` |

**改法：把匹配方向反过来** —— 不拿问句当关键词去撞字段，而是把**已知实体名**
拿去问句里找（`dictionary()`）。同时补三条：

- 楼名表（`venueNames()`，从 `data/venue.json` 读，含别名）→ 楼反查人；
- 研究方向滑 3 字窗（「机器人」能中，「智能」这种 2 字噪声不进）；
- 论文标题取冒号前的短名（MoiréEar / AVA / Spatula / Confidant）。

**还有一个"模型背锅、其实是输出格式"的错**：
问「做机器人的老师」，模型把张宇的单位说成「计算机学院」，而数据写的是控制科学与工程学院。
原因是 `brief()` 只返回 `organization: "ao_cse"` —— 模型照着 `cs` 猜的。
改成返回中文名 `organization: "控制科学与工程学院"` 后立刻正确。
**id 不是给人看的，也不是给模型猜的。**

顺带：人物命中且问句含「论文/作者/奖」时，把其论文与奖项一并带回，
省掉一轮 `get_academic_detail` —— 而轮次是有上限的（`MAX_ROUNDS=3`），
第三轮强制给最终答案，前两轮没拿到就会答空。

守卫从 136 → **145**，新增 9 条钉在这几个问法上（含"反查出来的人确实以该楼为公开地址"
和"人物结果必须带中文单位名"）。try 32/32、smoke 8 工具。

### P12 接入 place-context 快照：从"三个副本"到"一套事实 + 两套契约"（2026-11-30）

外部采集体系把玉泉做成了 `place-context-snapshot-0.1`（1379 实体 / 8054 主张 / 7735 证据 /
934 来源，修订 `yq_20261130_b3d1584d91f2558c`），文件级 64 项数据检查与 46 项 Schema 检查全过。
接入不是"再导一次数据"，而是把**工程从三份事实副本收敛成一份**：

| 层 | 之前 | 现在 |
|---|---|---|
| 场所四表 | `data/venue.json` 等 | 保留（界面列表、地图、开放时间） |
| 学术扩展 | `data/academic.json` | 保留（核实状态、问答卡） |
| 地点情境 | 无 | `data/place-context/`（**唯一持有"凭什么这么说"的一层**） |

#### 1. 投影而不是拷贝

`import-context.mjs` 读快照 → 校验引用闭合 → **压缩写入** `data/place-context/`（12MB → 7.7MB）。
同时写 `meta.json` 记下修订、计数、每文件 sha256，以及**旧四表指纹**。
指纹不是装饰：guard [19] 拿它和磁盘上的 `venue.json` 现算 sha256 比对，
不一致就说明"两套事实副本已经开始漂移"，此时要么重导要么重新投影，不能装作没发生。

`--check` 会区分三种漂移：
修订变了（正常，换新版）/ 修订没变但内容变了（**快照被就地改过，先去要新修订号**）/
旧四表变了（投影与工具不再同源）。

#### 2. 状态语义是本层的核心，也是最容易写坏的地方

七个状态里，`empty` 和 `unknown` 的区别就是产品级差别：

- `empty` = 查过了，本批没收录 → 可说"本批没有收录到"
- `unknown` = 证据不足 → 只能说"查不到，缺 X"

旧工具两者都返回"没查到"，模型于是把"没收录"说成"没有"。
现在 `searchContext` 无命中给 `empty`，`getContextEntity` 实体不存在给 `unknown`，
`getContextRelations` 无路径给 `unknown` 并在 limitations 里写"不能说现实中不存在"。

**本层永不返回 `ok`**：`whole_campus_completeness` 是 null。这条写进了 guard——
有人哪天顺手返回 `ok`，回归会红。

#### 3. 分页只量 payload 会漏，实测被连接器拒过

第一版 `fit()` 只按条目大小累加、不量 claim/evidence/sources，于是
8KB 预算出了 16KB 包，连接器 `RESULT_TOO_LARGE` 直接拒。
改成 `pack()`：按条目边界取一段 → **整包测量** → 超了按比例回退重测。
最坏单条超预算时仍返回一条并标注，不返回空页。

游标绑 `{offset, 查询指纹, 修订, scope}`。三者任一不匹配 → `conflict` 且**零条目**。
"从头开始翻"比"报错"危险得多：它会让第 2 页被当成第 1 页，用户看到重复内容却以为看到了全部。

#### 4. 办公室路径做成固定三段，不是通用遍历

`person —published_office_at→ room —part_of→ building —mapped_in_scope→ scope`。
四条语义在这条路径上被强制分开：地址存在 / 路径完整 / 此刻在场 / 可接待。
后三项在返回里恒为 `null`，不是"没查"，是"这类事实本批没有依据"。

三种断裂必须可区分（实测数据里各有一个例子）：

| 人 | 地址原文 | 断裂原因 |
|---|---|---|
| 田良飞 | 西溪西六405 | 跨校区，不是玉泉，**原文保留不改写** |
| 李铁风 | 浙大路38号 第九教学楼 | `temporal=historical`（2023 主页），旧址 |
| 舒元超 | 玉泉校区工控新楼 | 只有楼群名，`venue_link_precision=building_group`，解析不到房间 |

同名不合并也在这条路径上落地：高飞两个身份（控制学院 `o_cse` / 信电学院 `o_isee`）同时返回并
`disambiguation.needed=true`；带 `organization_id` 才收敛到一个。

#### 5. 检索召回：中文没有空格，substring 必漏

实测四类失效，逐条补：

| 问法 | 症状 | 修法 |
|---|---|---|
| 磁定位医疗机器人 | 0 条 | 长问句兜底：3 字窗 + "命中 ≤8 条才算够具体"的特异性闸门 |
| 访客Wi-Fi | 0 条 | 领域同义词表（wi-fi/wlan/无线网 → 无线网络） |
| 老香樟 | 0 条 | 双字覆盖率 ≥0.5（3 字查询只中 1 个 bigram 也该算） |
| 专利 | 0 条 | **谓词提示表**：中文词 → 英文谓词，去 `college_listed_patent_metadata` 里找 |

最后一条是这一层特有的：谓词全是英文，用户全是中文，"专利/开放时间/须知"这些词
永远不会出现在任何 name 或 value 里，只能靠一张显式提示表。

#### 6. 前端提示词又一次压过了工具（同一个坑的第三次）

问「陆豪健的办公室在哪」，模型连调两次 `search_academics`、两次 `search_context`，
一次都没调 `get_office_path`，轮次耗尽答空。13 个工具摆在一起，描述里没有"该用哪把"。

修法：`contextRules` 四句选择指引（办公室→`get_office_path`、成果归属→`get_context_relations`、
场所内容→`search_context`+`get_context_entity`、覆盖度→`get_context_coverage`），
并明确"索引结果不能当结论"。
同时把 `search_academics` 的描述改成"首批精选样本，查个人成果请优先用 `get_context_relations`"——
否则它会用 8 篇样本的库去下"未收录"的结论。

#### 7. 契约分两套，因为合并必然牺牲一端

连接器原来的 `service-0.1` 要求所有证据都在有效期内。地方情境里 1954 年的建校史
和历史旧址会被直接判 `OUTSIDE_VALIDITY` 拒收。放宽 0.1 又会让"今天几点关门"退化成"可能过时"。

所以新增 `context-0.1`（见 `docs/PLACE-CONTEXT-CONTRACT.md`），由 `binding.contract` 显式选择：

- 逐条时间（`claim.temporal`）替代包级有效期；
- 七个状态（含 `empty`）替代 available/unknown；
- **证据闭合**（claim→evidence→source 三级 ⊆ 返回集合）由两端各自校验；
- `revision == knowledge_revision`；
- `ok` 必须给出 `whole_campus_completeness`，否则拒。

顺带修了一处硬编码：`connector.py` 原来用 `sys.executable` 起所有服务，Node 的 MCP 起不来，
加了 `Connection.command`。

#### 8. 实测

- 导入：0 错误 0 警告；实体 1379 / 主张 8054 / 证据 7735 / 来源 934，修订 `yq_20261130_b3d1584d91f2558c`
- `npm run smoke`：13 个工具全部声明 outputSchema，`text == structuredContent`
- `npm run guards`：**199/199**（新增 [19] 共 60 条）
- `npm run accept`：交接文档 §7 的 11 组场景 **11/11 全绿、53 条检查全过**
- 连接器 `pytest`：**37/37**（新增 17 项，含真实 Node MCP 端到端）
- 端到端问答：「陆豪健的办公室在哪？那篇磁定位论文什么时候发表的」→
  `get_office_path` 给出教十八 208 + 来源与"不能推定仍在/不得推断接待"；
  论文 `Nature Sensors`、2026-02-04、DOI、并主动说明"署名不等于实验在玉泉完成"

#### 9. 遗留（明写）

- `supplementary-places.json` 31 个 `x_` 实体仍不入库（要先扩 `CATEGORY_LABEL`）
- 活动→场所没有实体边，只能给 `place_raw` 原文
- 未实现 `resources/read`；`ok` 状态无产生条件
- `data/place-context/` 约 7.7MB 会进 git：这是"换台机器也能跑"的代价，已压缩并记 sha256
