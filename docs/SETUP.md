# SETUP · 新机器 5 分钟跑起来

> 目标：`git clone` 之后，在一台干净机器上把「高德地图检索工作台 + Locus 地点助手 + 玉泉 MCP 工具层」跑起来。
>
> 最后一节是故障排查表，遇到白屏 / 答不出 / 代理退出先翻那里。

---

## 0. 三档能力，先明确你要哪一档

仓库里**不含任何密钥**，所有凭据都要本机配一次。所以「能打开」和「能问答」是两件事：

| 档位 | 能做什么 | 额外需要 |
|---|---|---|
| ① 看 UI | 页面能开、布局正常 | 无 |
| ② 用地图 | 地图加载、POI 检索、打点、区域圈选 | 一个高德 **Web端(JS API)** Key |
| ③ 用 AI | 地点助手能问答、能查玉泉场地与活动 | DeepSeek 凭证 + `npm install` |
| ④ 补缺口 | 库内没有的（今天有什么、校外店铺）会联网核实并标注来源 | 无额外配置：复用 DeepSeek 凭证（关掉就是两通道） |
| ⑤ 抬头显示 POI 总量 | 对话抬头显示区域 POI 总数 | 一个高德 **Web服务** Key（与 ② 那把不通用），见 §2.5 |

只做 ① 的话，拷 `index.html` 过去双击就行，下面步骤都可以跳过。

### 2.5 抬头那个「多少 POI」怎么开（可选）

对话抬头现在是两层数字：`浙江大学（玉泉校区） 2,847 POI · 已建 73`
——前者是**高德在这片收录了多少**，后者是**Locus 建了多少**。没有第 ⑤ 档也能用，
只是前半段不显示，退化成 `浙江大学（玉泉校区） · 已建 73`。

**为什么需要第二把 Key**：页面里存的是「Web端(JS API)」Key，它加载地图脚本，
但调 `restapi.amap.com` 一律 `INVALID_USER_KEY`——两类 Key 不通用。
所以计数放在本机代理里做，Key 不进浏览器：

```bash
# 方式一：环境变量（临时）
AMAP_WEB_KEY=你的Web服务Key node tools/llm-proxy.mjs

# 方式二：写进本机配置（推荐，重启还在）
# ~/.workbuddy/locus-proxy.json
{ "amapWebKey": "你的Web服务Key" }
```

配好后代理启动横幅会多一行 `POI 计数：已挂载 POST /amap/aoi/count`。
口径写在 `tools/amap-aoi.mjs` 顶部：有区块边界按 `place/polygon` 数面里的，
没边界（如天目里）按中心点 300 米 `place/around` 近似，结果缓存 24 小时。
**拿不到就整段不渲染**——不会显示 0，也不会给估算值。

#### 也可以不开终端：设置面板里直接存

对话工具栏右侧 `DeepSeek ▾` 旁边的齿轮 → 「接口设置」→「高德『Web服务』Key」填一把、点保存。
代理会就地热加载，不用重启。面板里那一行灰字会直接告诉你**本机到底存没存上**：

```
本机代理：已存一把 Web服务 Key（尾号 cdef，来源 locus-proxy.json）
本机代理：还没有「Web服务」Key —— 地图那把 JS API Key 调不了 restapi
本机代理：没连上 http://127.0.0.1:8788（8788 是否在跑？）
```

保存失败时面板**不会关**、输入框里的字**不会清**——上一版是直接收起来，
于是"点了保存"看起来等于"配好了"，下一次只看到抬头没数字。

#### 抬头没数字时，它会自己说原因

| 抬头显示 | 含义 | 怎么办 |
|---|---|---|
| `未配 Key` | 本机没有 Web服务 Key | 点这三个字 → 直接进设置面板 |
| `Key 被拒` | Key 类型不是 Web服务，或没开 Web服务权限 | 去 console.amap.com 换类型 |
| `配额用尽` | Key 对，但今天的调用量用完 | 等次日恢复 |
| `代理未连` | 8788 没起，或接口地址被改成了非本机 | 起代理 / 改回 `http://127.0.0.1:8788/v1` |

代理侧每次存 Key 都会打一行日志（只记尾号），核对"到底传没传到"看终端：

```
[amap] 收到 Web服务 Key（尾号 cdef）→ 已写入 /Users/you/.workbuddy/locus-proxy.json
```

#### 安全边界（2026-12-02 补，同日二次收紧）

代理监听 `127.0.0.1:8788`，手里握着上游 **API Key**。光靠"只监听本机"不够：
浏览器里打开的任何网页都能朝 `127.0.0.1` 发跨源请求。不做来源校验时，它们能在后台
`POST /v1/chat/completions` 刷你的额度、或 `DELETE /amap/key` 把 Key 抹掉。

现在有两层：**所有非 GET 请求过来源闸** + **CORS 只回显给过了闸的来源**。
后者同样要紧——通配 `*` 时，连 `GET /agent/status`、`/agent/scope` 这类只读端点
的响应也会被任意网页读走。

| 来源 | 默认 | 说明 |
|---|---|---|
| 无 `Origin` | ✅ | curl、脚本、桌面端；浏览器跨源 fetch 一定会带 Origin |
| `localhost` / `127.0.0.1` / `::1` 且端口在 **4173 / 8080 / 8710** | ✅ | 只放行本项目页面的端口；本机其它端口的页面不算自己人 |
| 本机回环的其它端口（如 `:9999`） | ❌ 403 | 2026-12-27 起按端口收紧；要放行用 `LOCUS_ALLOW_PORTS` |
| `null`（`file://` / sandbox iframe） | ❌ 403 | **默认拒绝**：任何网页都能用 `<iframe sandbox>` 或 `data:` 造出 null Origin |
| `192.168.x` / `10.x` / `172.16-31.x` | ❌ 403 | **默认拒绝**：同一 WiFi 里任何设备上的网页都算这个来源 |
| 公网域名 | ❌ 403 | 返回 `{"error":"origin_denied"}` |

需要放开那两类"方便但放大攻击面"的来源时，显式带环境变量启动：

```bash
LOCUS_ALLOW_FILE_ORIGIN=1 node tools/llm-proxy.mjs   # 允许 file:// 直开 index.html
LOCUS_ALLOW_LAN=1 node tools/llm-proxy.mjs           # 允许手机同 WiFi 调试
LOCUS_ALLOW_PORTS=4173,3000,5173 node tools/llm-proxy.mjs   # 本机放行端口白名单（默认 4173,8080,8710）
```

三个开关互不影响，启动横幅会打印当前策略与放行端口（例如 `来源策略：默认仅本机 + 无 Origin 脚本（本机端口 4173/8080/8710）`）。
被拒的来源**连 `Access-Control-Allow-Origin` 头都拿不到**，浏览器直接把响应拦在门外；
放行来源回显具体 Origin 并带 `Vary: Origin`。

`GET /health` 不拦（不花钱、不吐数据），但公网来源读不到它的响应。
如果你把页面部署到了公网域名下访问，这条闸会挡住对话——那种情况本就不该直连本机代理，应另配服务端转发。

---

### 2.6 片区实测（千舆）：让「附近 3 公里有多少家咖啡馆」真能答

三把 Key 互不通用，这是最容易白折腾半小时的地方：

| Key | 用在哪 | 怎么调 |
|---|---|---|
| 地图 **JS API** Key | 页面加载地图脚本 | `restapi` / 千舆 都用不了 |
| 高德 **Web服务** Key | 抬头 POI 计数 | `restapi.amap.com`，Key 放 query |
| **千舆** Key | 片区店铺数量 / 业态 / 人流 | `aicloud.amap.com/rest/api/qianyu/mcp`（**MCP over HTTP**），Key 放**请求头** |

> **2026-12-02 更正**：千舆不是"一个能力一条 REST 路径"，而是把一个 MCP 端点暴露出来——
> `POST /rest/api/qianyu/mcp`，`{"jsonrpc":"2.0","method":"tools/list"}` 能拿到全部 24 个工具及
> 它们的 JSON Schema，`tools/call` 走真实调用。之前按命名猜的 `lbs/poi/around` 等路径实测全 404，
> 现在适配层只认服务端给的 tool 名（`geo` / `poi_category_stats` / `text_search` …）。
> 三个实测边界记在这里：
> - **围栏内候选 >10000 会返回 `code 4075`（too_broad）**，密集城区 3km 基本必踩；工具层会自动降级到 1km 并把实际半径交代给模型。
> - `isochrone` / `grid_traffic_stats` / `crowd_*` 是**异步任务**（taskId + `get_task_status`），本机还没接轮询，调用会返回 `async_pending`，此时模型会如实说"还没接上"。
> - 圆心以**用户在地图上选的**为准：模型自己解析的坐标常差几百米，同一个 1km 会算出两个数。

配 Key（两种都行，凭证不进浏览器）：

```bash
# 方式一：交给跑着的代理由它落盘（推荐，权限 600）
curl -s -X POST http://127.0.0.1:8788/qianyu/key \
  -H 'Content-Type: application/json' -d '{"key":"你的千舆Key"}'

# 方式二：写进本机配置
# ~/.workbuddy/locus-proxy.json
{ "qianyuKey": "你的千舆Key" }

# 方式三：临时环境变量
export QIANYU_API_KEY=你的千舆Key
```

验证（这是关键一步，配完不看结果等于没配）：

```bash
node tools/qianyu-selfcheck.mjs          # 凭证 / 鉴权 / 每条能力路径
node tools/qianyu-selfcheck.mjs --nearby --radius 3000 --keywords 咖啡
```

也可以不开终端：设置面板里「高德千舆 Key」那一栏存完会**自动跑一次自检**，结果按行摊在下面。

自检怎么读：

| 结论 | 意思 | 下一步 |
|---|---|---|
| `鉴权 + 网络` ✘ `invalid_key` | 这把不是千舆 Key，或没开权限 | 回控制台确认平台是「千舆」 |
| `能力 xxx` ✘ `路径不存在 · HTTP 404` | 猜的路径不对 | 控制台「选择能力」页抄真路径进 `tools/qianyu-caps.json` |
| `能力 xxx` ✘ `路径存在（参数形状要调）` | 路径对了，payload 模板不对 | 按该能力的文档改 `payload` |
| `能力 xxx` ✔ `可用，回执正常` | 这条通了 | 把该条 `verified` 改成 `true`，对话里就能用 |

没有 Key 时不会静默：对话里问片区问题，模型会明说「本机没有片区数据源」，不给估算数字。
想先看交互长什么样（数据是假的、界面会标出来）：

```bash
LOCUS_QIANYU_MOCK=1 node tools/llm-proxy.mjs
```

## 1. 前置要求

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | **>= 20** | `mcp/package.json` 的 `engines` 卡了这条；实测 v22 正常 |
| Git | 任意 | 用 SSH 拉取需先配好 Gitee 公钥 |
| Python 3 | 可选 | 只为起静态服务；用 `npx serve` 也行 |
| 高德 Key | Web端(JS API)，**不是** Web服务(restapi) | 两者不通用，选错会报 `USERKEY_PLAT_NOMATCH` |
| DeepSeek Key | `sk-` 开头 | 只有 ③ 档需要 |

---

## 2. 跑起来

```bash
# ① 拉代码（仓库根目录就是前端本体）
git clone git@gitee.com:hdy_0315/locus-web.git
cd locus-web

# ② 装 MCP 依赖（node_modules 不入库，约 23MB）
cd mcp && npm install && cd ..

# ③ 配 DeepSeek 凭证（③ 档才需要）
mkdir -p ~/.workbuddy
echo '{"apiKey":"sk-你的key","upstream":"https://api.deepseek.com/chat/completions"}' \
  > ~/.workbuddy/locus-proxy.json

# ④ 起两个服务，各占一个终端
python3 -m http.server 8080     # 静态页
node tools/llm-proxy.mjs        # LLM 代理 + MCP 工具层
```

浏览器打开 <http://127.0.0.1:8080/index.html>，首次会提示填高德 Key；
也可以直接 `?key=你的key` 带进去，Key 只存本机 localStorage。

### 服务与端口

| 端口 | 进程 | 作用 | 挂了会怎样 |
|---|---|---|---|
| 8080 | `python3 -m http.server` | 静态文件 | 页面打不开 |
| 8788 | `node tools/llm-proxy.mjs` | LLM 透传 + `/v1/agent/chat` | 页面能开，AI 问答报网络错误 |

换端口：代理用 `LOCUS_PORT=8788`；静态服务换端口要同步改页面的代理地址设置。

### 起服务：三种方式

| 方式 | 命令 | 适用 |
|---|---|---|
| 一键幂等（推荐日常） | `bash tools/up.sh`（或根目录 `./serve.sh` 只起 8080） | 缺哪个补哪个，已在跑就跳过；`--check` 只体检不动进程 |
| launchd 常驻 | `bash tools/install-agents.sh` | 一次性，之后开机自启 + 崩了 10 秒自动拉起，关终端不受影响 |
| 各开一个终端 | `python3 -m http.server 8080` / `node tools/llm-proxy.mjs` | 调试看日志 |

> **最常见的假故障**：代理 8788 没在跑时，页面能打开、搜索也正常，但一问 Locus 助手就显示
> 「连不上 `http://127.0.0.1:8788/v1`」。这不是 Key、白名单或代码问题，是那个 node 进程没了
> ——它若由某个终端/会话带起来，那个终端一关就会被回收。`bash tools/up.sh` 一条命令恢复，
> 想彻底免掉就装 launchd 常驻。
>
> 若 `install-agents.sh` 提示 `Input/output error`，换 **Terminal.app** 重跑；
> 某些受限执行环境（IDE 内建终端、容器、自动化沙箱）不允许写 launchd 域
> ——`launchctl print gui/$UID` 能读、但 `bootstrap` 一律 EIO，就是这个原因，与 plist 内容无关。

launchd 版的两个 plist 在 `~/Library/LaunchAgents/`（`com.locus.llm` / `com.locus.http`），
解释器固定指向 Homebrew 的 `/opt/homebrew/bin/node` 与 `/opt/homebrew/bin/python3`，
不走 WorkBuddy 自带的版本化路径——那套路径会随客户端升级消失，导致开机静默起不来。
日志在项目内 `logs/proxy.log`、`logs/http.log`（不再写 `/tmp`，重启不丢）。

---

## 3. 验证清单

按顺序四条，全绿才算跑通。

```bash
# ① 静态服务
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8080/index.html
# 期望 200

# ② 代理活着
curl -s http://127.0.0.1:8788/agent/status
# 期望 "ok":true，且 mcp.connected 为 true、tools 有 13 个名字

# ③ 工具层能查数据（关键一步，注意 scope 参数）
curl -s -X POST http://127.0.0.1:8788/v1/agent/chat \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-chat","stream":false,"scope":"z_yuquan",
       "messages":[{"role":"user","content":"永谦到图书馆多远"}]}' \
  -D /tmp/h.txt | head -c 300
# 期望回答约 450 米；grep -i x-locus-tools /tmp/h.txt 应看到 resolve_place,get_venue_detail

# ④ MCP 自身回归
cd mcp && npm run guards     # 期望 88 通过 / 0 失败
```

第 ③ 条是分水岭：**能出字但没有 `X-Locus-Tools`**，说明走的是纯透传（没查到数据、模型在自由发挥），不是真的通了。

---

## 4. 仓库里没有什么（这是有意的）

| 缺的东西 | 为什么 | 怎么补 |
|---|---|---|
| 高德 Key / 安全密钥 | 前端只从 localStorage 读，`CONFIG.key` 是空串 | 浏览器里填，或 `?key=` |
| DeepSeek Key | 代理从 `~/.workbuddy/locus-proxy.json` 或 `DEEPSEEK_API_KEY` 读 | 上面第 ③ 步 |
| `node_modules` | `.gitignore` 挡掉，体积 23MB | `npm install` |
| `mcp/data/*.bak-*` | 坐标写前备份，属临时产物 | 由 `coords:apply --write` 自动生成 |

代理找凭证的顺序：`DEEPSEEK_API_KEY` → `~/.workbuddy/models.json` → `~/.workbuddy/locus-proxy.json`。三者都没有就 **直接退出（退出码 2）**，不会静默降级。

---

## 4.5 改完数据怎么生效（热重载）

MCP 子进程在**第一次调用工具时**会把 `mcp/data/*.json` 整个读进内存（`store.mjs` 里的模块级 `cache`），之后一直用这份缓存。所以改完 JSON **不重启就永远是旧值** —— 而且不报错，只是答案停在旧数据上，比报错更难发现。

三种让它生效的方式，任选其一：

| 方式 | 命令 | 适用 |
|---|---|---|
| **页面按钮** | 展开对话面板的作用域条 → 点「点位」行右侧的「刷新」 | 日常改数据 |
| **curl** | `curl -X POST http://127.0.0.1:8788/agent/reload` | 脚本 / 采集管道写完数据后调用 |
| **重启代理** | Ctrl+C 后重新 `node tools/llm-proxy.mjs` | 改了 **代码**（`agent-host.mjs` / `server.mjs` / `llm-proxy.mjs`）时 |

`/agent/reload` 会断开 MCP 子进程、下次请求时 spawn 新进程重新读盘，返回新工具清单与 `data_as_of`：

```json
{"reloaded":true,"connected":true,"tools":["resolve_place","search_venues",...],"data_as_of":"2026-11-27"}
```

加 `?warm=0` 只断开不预热，适合"先改数据、稍后才提问"的场景。

两条边界：

- **只对本机来源开放**（`127.0.0.1` / `localhost` / `file://`）。非本机 Origin 一律 403 —— 否则你浏览任意网页时，那个网页就能偷偷打断你的服务。
- **改代码不归它管**。`reload` 只换子进程、重读数据文件；`agent-host.mjs`、`server.mjs`、`llm-proxy.mjs` 的改动必须重启代理才生效。

---

## 4.6 外部采集的知识怎么入库

采集是外包给别的 AI 做的，产物按 `docs/PLACE-KNOWLEDGE-SPEC.md` §9 的交付目录结构交回来。入库三步：

```bash
cd mcp
node scripts/import-knowledge.mjs ~/delivery-yuquan-20261201          # 干跑：合并预览 + 十道校验
node scripts/import-knowledge.mjs ~/delivery-yuquan-20261201 --write   # 全过才写，自动备份
curl -X POST http://127.0.0.1:8788/agent/reload                        # 见 §4.5
```

- **干跑不写盘**，会打印每条条目的动作（新增/更新/补知识）和变化字段，以及五道硬校验 + 五道结构检查的结果。有错误就整批拒收，退出码 1。
- **合并是字段级的**：没提到的字段保留原值，显式写 `null` 也不覆盖；`aliases`/`tags`/`open_questions` 取并集，`history`/`lore` 按内容指纹追加。所以采集方可以只交改动的那几个字段。
- **想看机器可读报告**加 `--json`；**想先在副本上试写**加 `--data /tmp/data-copy`。

作业书有两份，按数据类型分工：

| 作业书 | 管什么 | 节奏 |
|---|---|---|
| `docs/COLLECTION-BRIEF-yuquan-batch1.md` | 点位知识（L0/L1：坐标、开放时间、历史、实用信息） | 采一次管半年 |
| `docs/COLLECTION-BRIEF-events-rolling.md` | 活动（L2：未来三周内会发生的） | **每 7 天滚动一次** |

活动那份是唯一需要**定期重复跑**的。库里活动一旦全过期，「这周有什么活动」就会答空——
`npm run guards` 的 [14] 哨兵每次都会把当前活动覆盖区间打印出来，看到 `⚠ 库里没有今天之后的活动`
就该跑一轮采集了。

---

## 4.7 学术扩展怎么入库（人物/论文/奖项）

学术扩展是**独立命名空间**，不进 venue/org/event 三张主表。它自己的 `MANIFEST.json` 写着
`auto_import: false`、`base_place_records_modified: false`，所以这里不做字段合并，只做原样搬运 + 校验。

```bash
cd mcp
node scripts/import-academic.mjs ~/Documents/Locus/delivery-z_yuquan-20261130              # 干跑
node scripts/import-academic.mjs ~/Documents/Locus/delivery-z_yuquan-20261130 --write      # 写 data/academic.json
node scripts/import-academic.mjs ~/Documents/Locus/delivery-z_yuquan-20261130 --check      # 只比对指纹
curl -X POST http://127.0.0.1:8788/agent/reload                                            # 生效
```

传父交付包或直接传 `academic-20261130/` 都行，脚本会顺着 `extensions` 自己找。

校验比场所那套更"抠"，因为它拦的是**语义降级**而不是格式错：

| 检查 | 拦什么 |
|---|---|
| 计数 vs MANIFEST | 少交、漏交 |
| 包内引用 | 人物→论文/奖项、论文→作者、问答卡→记录 |
| **跨包外键** | `base_venue_id` / `base_org_id` 指向的楼和学院必须在 `venue.json` / `org.json` 里真实存在，否则人物会挂在空楼上 |
| `claim_type` 必填 | 每条证据必须显式标 `source_fact` 还是 `editorial_summary` |
| 作者自报奖项必须有 `limitation` | 防止「作者主页写的」被当成「组委会核实的」 |
| `ranking` / `citation_count` 报警 | 扩展声明不采排名与引用数，出现就是被谁偷偷补了 |

**什么时候要重导**：`--check` 说「资料已变」就重导；工具返回里的 `source_check.changed` 也是同一个信号。
源包不在本机时它返回 `checked: false`——**明确表示"无法判断"，不假装新鲜**。

---

## 4.8 为什么学术数据要单独一层

三张主表是"这里有什么"（L0/L1），学术扩展是"这里的人做过什么"。混在一起的代价：
`search_venues` 会因为一个教授名字命中一堆楼，而 `search_academics` 的结果又会被场所字段稀释。

更实际的原因是**元字段**。这批数据每条都带 `claim_type`、`verification_status`、`freshness`、
`limitation`，它们决定一句话能不能说。并进场所表就得裁掉，裁掉之后
「荣誉提名」会被说成「最佳论文」、「2023 年的旧地址」会被说成「现在就在那」。
所以宁可多一层，也不合并。

---

## 4.9 place-context 快照怎么入库（人物/场所/服务/证据）

这一层是外部采集体系产出的**离线情境快照**（`place-context-snapshot-0.1`），
包含实体、主张、证据、来源四表，修订号形如 `yq_20261130_b3d1584d91f2558c`。

```sh
cd mcp

# 1) 干跑：只校验引用闭合与修订一致性，不写盘
node scripts/import-context.mjs /path/to/collection-run-20261130

# 2) 写入 data/place-context/（会压缩，并记下旧四表指纹）
node scripts/import-context.mjs /path/to/collection-run-20261130 --write

# 3) 以后每次换新版前先比对，别直接覆盖
node scripts/import-context.mjs /path/to/collection-run-20261130 --check
```

`--check` 会把三种情况分开报：修订变了（正常换版）、修订没变但内容变了
（**快照被就地改过，先要新修订号**）、旧四表变了（投影与场所工具不再同源，需重导）。

导入后重启代理（`/agent/reload` 已包含清 place-context 缓存），再跑：

```sh
npm run accept    # 交接文档 §7 的 11 组场景验收
npm run guards    # 199 条契约断言
```

**新增的 5 个工具**：`search_context` / `get_context_entity` / `get_context_relations` /
`get_office_path` / `get_context_coverage`。全部返回 `structuredContent` 并声明 `outputSchema`，
端点契约见 `docs/PLACE-CONTEXT-CONTRACT.md`。

**这一层最容易写坏的三处**（都有断言钉着）：

1. `empty` 与 `unknown` 混用 —— 前者是"查过了没收录"，后者是"证据不足"，回答措辞完全不同。
2. 用抓取日给旧地址背书 —— `checked_date` ≠ `source_updated_at` ≠ `value.start_at`。
3. 分页只量 payload —— claim/evidence 也占字节，只量 payload 会被连接器 32KB 上限拒掉。

---

## 5. 故障排查

| 症状 | 原因 | 处理 |
|---|---|---|
| 地图白屏，控制台 `INVALID_USER_DOMAIN` | Key 的域名白名单没含本机 | 高德控制台加 `127.0.0.1`、`localhost`，**不带端口、不带 http://** |
| 控制台 `USERKEY_PLAT_NOMATCH` | 用了 Web服务(restapi) 的 Key | 换成 Web端(JS API) 的 Key |
| 代理启动即退出，退出码 2 | 找不到凭证 / 上游不在白名单 | 检查第 ③ 步的文件；`upstream` 必须是 `https://api.deepseek.com/chat/completions` |
| 页面能聊，但完全不懂玉泉场地 | 没跑 `npm install`，或 MCP 子进程起不来 | 先看 `/agent/status` 里 `connected`；`false` 就回去装依赖 |
| `/v1/agent/chat` 回 502「agent host 未加载」 | `mcp/src` 路径不对 | 确认 `tools/llm-proxy.mjs` 与 `mcp/` 都在仓库根下 |
| 回答是「（模型未返回可用内容）」 | 模型没给工具调用、正文又被清洗成空 | 看代理日志的 `[diag] empty answer` 行，`rawHead` 会显示上游原始返回 |
| 回答是「代理返回了空内容」 | 模型名写错或该模型不可用 | 页面设置里确认模型为 `deepseek-chat` |
| 每条回答都在复读「数据截止」 | 提示词规则被改回无条件复述 | 规则 3 应只在「问到区间外 / 查不到 / 用户问数据新旧」三种情况提 |
| 改了 `data/*.json` 但回答没变 | MCP 子进程内存缓存未失效 | 点「刷新」或 `POST /agent/reload`，见 §4.5 |
| 采集交付包被拒，报 `[V4]` | `amap_poi_name` 与场地名无字面重合，POI 命错 | 让采集方换搜索词；人工确认无误才加 `--allow-name-mismatch <id>` |
| 采集交付包被拒，报 `[S1] category` | 用了 26 个枚举之外的类型 | 见标准 §4.5；要新类型得先扩 `CATEGORY_LABEL` |
| 问「某老师拿过什么奖」答「没收录」 | 学术扩展没导入，或路由词没命中 | 先看 `/agent/status` 工具数是否为 8；再 `node scripts/import-academic.mjs <包> --check` |
| 学术回答不带来源和日期 | 提示词里的学术引用规则被删了 | 见 `agent-host.mjs` 的 `academicRules`；它必须拼在 system 最末尾 |
| 工具返回 `source_check.changed: true` | 源包 MANIFEST 变了但没重导 | 重跑 `--write` + `/agent/reload` |
| 每题都要等 10 秒以上 | 检索通道每次都被调用 | 看响应头 `X-Locus-Tools` 是否每题都含 `search_web`；不该联网的问题命中了就要收 `webRules` 的触发条件 |
| 回答里出现「Search results for query: 」 | 检索回显没剥掉就进了上下文 | 检查 `websearch.mjs` 的 `stripSearchArtifacts`；回归 `npm run guards` 的 [21] 段 |
| 响应头 `X-Locus-Web: 0` 但回答里有网络内容 | 模型把常识当网络证据 | 这是幻觉，不是通道问题；收紧 `webRules` 第⑤条 |
| 代理日志 `[web] 没有检索凭证` | `models.json` 里没有 DeepSeek 凭证 | 两通道照常可用；要联网就补凭证后重启代理 |
| 代理日志 `[web] 检索通道就绪` 但检索总是 empty | DeepSeek 限流/额度，或查询写得太窄 | 看日志 `provider failed`；有网时 Bing 会自动兜底，仍空就说明确实没这个信息 |

---

## 6. 目录速览

```
index.html                  前端本体（单文件，零依赖、零构建）
serve.sh                    固定 8080 静态预览（只起页面）
README.md                   项目入口与目录说明
docs/                       设计规范、部署指南、采集标准与接口契约
  SETUP.md                  本文（新机器部署）
  DESIGN.md                 设计系统规范
tools/llm-proxy.mjs         8788 代理：凭证隔离 + /v1/agent/chat + 挂 MCP
tools/coords-backfill.html  坐标回填台：浏览器内 PlaceSearch+Geocoder 逐条编码
design/                     现行设计稿（预览稿 + 对比稿）
mcp/                        玉泉能力包（Agent Host / MCP Server / 数据 / 校验脚本）
mcp/                  玉泉能力包（Agent Host / MCP Server / 数据 / 校验脚本）
  data/               zone / venue / event / org 四张表，改这里等于改数据
  docs/ARCHITECTURE.md  设计与踩坑记录（P1–P8）
  scripts/import-knowledge.mjs  外部采集包入库（合并 + 十道校验）
  scripts/apply-coords.mjs      坐标回填写库（五道校验）
  scripts/lib/poi-match.mjs     POI 名称匹配，两个写库脚本共用
```

`docs/` 里六份东西分工不同：`PLACE-KNOWLEDGE-SPEC.md` 是**采集契约**（给采集方和未来的自己看），`COLLECTION-BRIEF-yuquan-batch1.md` 是**点位知识的作业书**（填好范围可直接发出去），`COLLECTION-BRIEF-events-rolling.md` 是**活动的滚动作业书**（每 7 天复用，只改日期窗口），`ACADEMIC-SOURCE-RULES.md` 是**学术数据的引用规则**（哪些话有资格说），`PLACE-CONTEXT-CONTRACT.md` 是**服务端与连接器的接口契约**（context-0.1 的字段、状态、分页与 ID 映射），`mcp/docs/ARCHITECTURE.md` 是**设计与事故记录**（为什么这么写）。

数据层的 `coord_status` 有三档，含义不同，别混用：

| 状态 | 含义 | 能不能算距离 |
|---|---|---|
| `verified` | 有高德 POI ID，可导航 | ✅ |
| `approx` | 仅地址解析，误差可达上百米 | ⚠️ 只能当参考 |
| `pending` | 还没有坐标 | ❌ 应明确拒绝计算 |
