# locus-mcp

Locus 的本地 **MCP 能力包**（stdio）：玉泉场地 / 活动 / 学术 / 地点知识（place-context）+ 千舆工具。给 `tools/llm-proxy.mjs` 当外部能力用，不依赖 WorkBuddy。

> 早期叫 zju-yuquan-mcp（只服务玉泉校区）；2026-12-24 统一收编为 locus-mcp。逐日变更与踩坑记录保留在 `mcp/docs/ARCHITECTURE.md`（历史文档里的旧名不再回改）。

## 快速开始

```bash
cd amap-explorer/mcp    # 本目录位于 locus-web 仓库内
npm install          # 已装过可跳过
npm run try          # ① 纯逻辑层冒烟，不装依赖也能跑
node scripts/smoke-mcp.mjs   # ② 走真实 MCP 协议，握手 + 调工具
npm run guards       # ④ 全库回归守卫：路由 + 数据 + 热点 + 前端契约（634 条）
npm run check        # ④+ 一把过：内联 JS 语法 + CSS 括号 + .mjs 语法 + 守卫（tools/check.mjs）
npm run inspect      # ③ 图形化调试面板（浏览器里逐个点工具）
npm run knowledge:import -- <交付目录>          # 外部采集包入库，干跑（加 --write 才写盘）
```

五个脚本的分工：`try` 验数据和查询逻辑，`smoke` 验协议，`guards` 验防护逻辑与检索可达，`inspect` 给人手动试，`knowledge:import` 收外部采集的交付包（合并语义与十道校验见 `docs/PLACE-KNOWLEDGE-SPEC.md` §10.2–10.3）。

## 目录

```
data/            知识库与热点数据，改这里就等于改数据
  zone.json      作用域（浙大 / 玉泉 / 紫金港 / 校外…）
  venue.json     场地（带 zone_ids 归属）
  event.json     活动
  org.json       单位/主办方
  academic.json  学术扩展（教师 / 单位 / 论文 / 奖项 / 问答卡）
  hotspots.json  周边地点热点事件（杭州真实展映/活动 22 条，每条带 source.url，不设 demo、不按日平移）
  place-context/ 地点知识证据库（claims / evidence / sources / entities …）
src/
  store.mjs      加载 + 索引 + 地名归一化/模糊匹配 + 区域解析与归属聚合
  tools.mjs      MCP 工具的纯函数实现（可单测，不依赖 MCP）
  server.mjs     MCP 协议包装 + stdio 传输
  agent-host.mjs MCP Host：预路由 + 作用域注入 + 工具轮循环 + SSE（给 llm-proxy 用）
  hotspots.mjs   热点纯函数：四态相位 / 分档 / 可见性 / 旧 demo 样张按日平移（兼容兜底）
  place-model.mjs 地点卡三层模型规则
  context.mjs    地点知识（place-context）查询
  academic.mjs   学术扩展查询
  websearch.mjs  联网检索通道（DeepSeek web_search + Bing 兜底）
docs/
  ARCHITECTURE.md 架构与实施文档（分层契约、改造清单、验收、回滚；含历史记录）
scripts/
  guards.mjs     全库回归守卫（634 条，npm run guards）
  qy-eval.mjs    千舆端到端评测
  import-*.mjs   采集包入库（知识 / 学术 / 地点知识）
  apply-coords.mjs 坐标回填写库
  accept-context.mjs 地点知识验收
  try-tools.mjs / smoke-mcp.mjs  逻辑冒烟 / 协议握手
  lib/poi-match.mjs POI 名称匹配（多个写库脚本共用）
```

分层的目的：**数据 → 逻辑 → 协议 → 编排**。改数据只碰 `data/`，调查询只碰 `tools.mjs`，改协议只碰 `server.mjs`，改路由/轮次只碰 `agent-host.mjs`。四层互不牵连，也互不阻塞。

## 六个工具

| 工具 | 用途 | 关键返回 |
|---|---|---|
| `resolve_place` | 口语地名 → 实体 id（**对齐入口**） | `matched` / `confidence` / `venue.id` |
| `search_venues` | 按关键字、校区、类型找场地 | `count` / `items[]` |
| `get_venue_detail` | 场地完整档案 | 楼层功能、容量、`coord_status`、来源 |
| `get_opening_info` | 「现在能不能进」 | `mode` / `status` / `hours_detail` |
| `search_events` | 按时间窗查活动 | `count` / `items[]` / `coverage` |
| `get_scope_summary` | **这个区域里收录了什么** | 点位清单、活动覆盖区间、单位 |

所有返回都带 `data_as_of`。这是硬约束：模型回答时必须能说出"截至哪天"。

## 作用域：选区即边界

用户在地图上选中某片区域，助手就只回答那片区域。传 `scope` 即可，不传则保持全库旧行为。

```bash
# 对话时带 scope
curl -N -X POST localhost:8788/v1/agent/chat -H 'Content-Type: application/json' \
  -d '{"stream":true,"scope":"z_yuquan","messages":[{"role":"user","content":"你能查什么"}]}'

# 直接拿能力清单（给前端渲染"已收录点位"）
curl "localhost:8788/agent/scope?zone=z_yuquan"
```

三条硬规则：

1. **scope 由前端传，不由模型决定**——放进提示词是软约束会被绕过，Host 每次工具调用强制覆盖 `scope` 才是硬的。
2. **越界必须显式拒绝**——返回 `out_of_scope: true` + `hint`，不静默返空（静默空会被模型当成"这里没有"）。
3. **归属只写一处**——`venue.zone_ids` 是唯一真相源，区域含哪些场地由 store 反向聚合，不在 `zone.json` 里重复列。

可选区域：`z_zju`（浙江大学，聚合子校区）、`z_yuquan`、`z_zijingang`、`z_off_campus`。

### 四个 `access.mode` 是这张表的骨架

之前"场地为什么没有时间"那个问题，根因就是这四类混在一起了：

| mode | 含义 | 典型 |
|---|---|---|
| `always_open` | 有固定时段 | 图书馆 8:30–22:30 |
| `reservation` | 时段固定但要预约 | 体育馆健身房 10:00–21:00 |
| `seasonal` | 只在特定季节开 | 游泳池 7–8 月 |
| `scheduled` | **没有营业时间**，有活动才开 | 永谦、教一 102 报告厅 |

`scheduled` 类不要返回时段，返回 `event_driven` + 关联的排期活动，这才是诚实的。

## 接进 Locus（已实现）

Host 在 `src/agent-host.mjs`，已挂进 `amap-explorer/tools/llm-proxy.mjs`。重启代理后多出两个端点：

| 端点 | 用途 |
|---|---|
| `POST /v1/agent/chat` | 带 MCP 工具的对话，**请求/响应格式与 `/v1/chat/completions` 完全一致** |
| `GET /agent/status` | 诊断：MCP 是否连上、工具清单、`data_as_of` |

```bash
# 诊断
curl -s localhost:8788/agent/status

# 试一次带工具的对话（-N 保持流式）
curl -N -X POST localhost:8788/v1/agent/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"永谦今天开吗"}],"stream":true}'
```

响应头里有工具轨迹：

```
X-Locus-Tool-Rounds: 2
X-Locus-Tools: resolve_place,get_opening_info
X-Locus-Data-As-Of: 2026-11-27
```

**前端切换已默认开启**：`index.html` 的 `FEATURES.agentTools = true`，`aiEndpoint()` 在「本机地址 + `/v1` 结尾」时自动改用 `/v1/agent/chat`；换成云函数地址或把开关置 `false`，即回落到 `/chat/completions` 纯透传，行为与接入前一致。

前端只新增了一个可选的调试动作：命中工具时把轨迹写进 `console.debug` 与 `document.documentElement.dataset.locusTools`，界面上不做任何视觉改动。

### Host 的行为约定

- **规则预路由**：命中「活动/讲座/本周」「在哪/几点/开不开/场地」才注入 tools；闲聊走纯对话，不浪费 token
- **工具轮 ≤3 轮**，最后一轮强制 `tool_choice: "none"`，防死循环
- **末轮流式**，中间轮非流式；决策轮若直接给出答案，会包装成单块 SSE 返回，不重复请求
- **MCP 挂了不影响代理**：`ensureClient` 失败后降级为纯对话，30s 冷却再试
- 工具单次超时 8s，超时作为 tool 结果回灌，让模型自己说明

### 为什么 Host 放在这个仓库

MCP SDK 只装在能力侧，`amap-explorer` 保持「无依赖、无打包」的形态不变。`llm-proxy.mjs` 只新增 47 行（0 删除），靠相对路径导入；路径可用 `LOCUS_AGENT_HOST` / `LOCUS_MCP_SERVER` 覆盖。

**不要把 MCP Client 放进浏览器**：单文件零构建会破，Server 路径也会暴露。

### 手写 client 的写法（备用）

如果要在别处接入：

```js
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "node",
  args: ["/绝对路径/amap-explorer/mcp/src/server.mjs"],
  stderr: "inherit",
});

const mcp = new Client({ name: "locus", version: "0.1.0" }, { capabilities: {} });
await mcp.connect(transport);

const { tools } = await mcp.listTools();
const res = await mcp.callTool({ name: "search_events", arguments: { campus: "yuquan" } });
```

## 接进 WorkBuddy（可选）

如果也想在这里用，写进 `~/.workbuddy/mcp.json`：

```json
{
  "mcpServers": {
    "zju-yuquan": {
      "command": "node",
      "args": ["/path/to/locus_web/mcp/src/server.mjs"]
    }
  }
}
```

然后在连接器管理页右上角点「信任」。同一个 Server 两边都能挂，不用写两遍。

## 加数据

改 `data/` 下的 JSON 就行，不用改代码。三张表靠 `id` 外键关联：

```
org.building_venue_id ──▶ venue.id
event.organizer_org_id ─▶ org.id
event.venue_id ─────────▶ venue.id（校外场地留 null，写 venue_name_raw）
```

新增活动的最小字段：

```json
{
  "id": "e_20261220_newyear",
  "title": "玉泉新年狂欢夜",
  "organizer_org_id": "o_zju",
  "venue_id": "v_yq_yongqian",
  "venue_name_raw": "永谦学生活动中心",
  "campus": "yuquan",
  "start_at": "2026-12-20T19:00:00+08:00",
  "end_at": null,
  "time_precision": "minute",
  "public": true,
  "tags": ["晚会"],
  "source": { "title": "...", "url": "...", "retrieved_at": "2026-11-27" },
  "note": null
}
```

三条规矩：

1. **`start_at` 必带 `+08:00`**，别写裸时间
2. **只有日期没有时刻** → `time_precision: "day"`，`end_at` 填同日期
3. **不确定的字段填 `null`，不要编**。`null` 会让模型说"没查到"，编造会让它说错

## 坐标：目前全是 pending

除曹光彪大楼有一个近似值，其余 `coord` 均为 `null`、`coord_status: "pending"`。

**这是故意的。** 与其填估算值，不如留空——`get_venue_detail` 会返回 `coords_ready: false`，模型就知道不能给导航。

补全方法（已做成工具，10 分钟内可完成）：

1. 打开 `amap-explorer/tools/coords-backfill.html`（8080 那台静态服务上就有），它会自动读取本机已保存的 `amap_key`／`amap_sec`；
2. 点「开始编码」——页面用高德 **JS API** 的 `PlaceSearch` + `Geocoder` 逐条编码，坐标系是 GCJ-02，与地图同源，不需要「Web 服务」类型的 Key；
3. 核对结果表（每条都标了「距玉泉估计圆心多少米」和「是否在圈内」），点「复制 JSON」或「下载 .json」；
4. 回填：
   ```bash
   npm run coords:apply -- ~/Downloads/coords.json          # 干跑：只打印 diff
   npm run coords:apply -- ~/Downloads/coords.json --write  # 校验通过才写回
   ```
   脚本会拦五类错误（id 不存在、坐标不在杭州范围、两个场馆落到同一点、**POI 名称与场馆对不上**、离群过远），写入前自动备份 `venue.json.bak-*`。

   **第五道最关键**：高德 PlaceSearch 返回的是"名字最像的结果"，不是"对的那个"。实测「第一教学大楼」被匹配到「浙江大学附属中学玉泉校区求是楼」、「曹光彪大楼」被匹配到「浙江大学玉泉校区软件楼」——距离、坐标格式全部合法，只是那栋楼不对。所以名称核对不过就不写。
   页面同理会标「名称不符 ⚠」，可在表格最右列直接改关键词点「重搜这条」，不必重跑全部。确认无误才用 `--allow-name-mismatch <id>` 放行。

   状态分级：有 `amap_poi_id` → `coord_status: "verified"`（可导航）；只有地址解析 → `"approx"`（误差可能上百米，不能用于 3km 判定）。

**为什么不让页面直接写库**：页面是全前端，坐标错了没有任何东西拦得住；写库前必须过校验。

## 已知边界

- 只覆盖玉泉部分场地和 2026-11-23～11-29 这一周的活动，**不是全量**
- 学院楼的具体楼号（控制、机械、能源等）尚未逐个核实，`org.building_venue_id` 留了 `null` + 说明
- 活动数据靠人工整理，`data_as_of` 就是它的保质期
- 校内不少活动只在公众号、班级群发布，本库天然收不全——`count: 0` 不等于"没有活动"，返回里的 `note` 已经写明了这点

## 不要做的事

- 不要为了"看起来完整"给 `scheduled` 类场地编营业时间
- 不要让模型跳过 `resolve_place` 直接猜楼名
- 不要把 `public: false` 的活动（如团代会、内部申报）对外推荐
- 不要把坐标粘进 OSM/Google，GCJ-02 会偏
