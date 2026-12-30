#!/usr/bin/env node
/**
 * Locus 助手 · 本地 LLM 代理（OpenAI 兼容 / SSE 流式）
 *
 * 前端 fetch http://127.0.0.1:8788/v1/chat/completions，
 * 本代理注入真实凭证后转发到上游，浏览器全程拿不到 Key。
 *
 * 安全边界：
 *  - 仅监听 127.0.0.1，不对外暴露
 *  - 凭证只从本机读取：环境变量 > ~/.workbuddy/models.json > ~/.workbuddy/locus-proxy.json
 *  - 只放行 /v1/chat/completions（含不带 /v1 的形式）与 /health，不做通用代理
 *  - 上游地址固定白名单，前端无法指定任意 host（防 SSRF）
 *  - 所有非 GET 请求过来源闸；CORS 只回显给放行来源，不再通配 '*'
 *
 * 启动：node tools/llm-proxy.mjs
 * 可选环境变量：DEEPSEEK_API_KEY、LOCUS_UPSTREAM、LOCUS_PORT
 * 来源开关（默认都关，见 §安全边界）：LOCUS_ALLOW_FILE_ORIGIN=1、LOCUS_ALLOW_LAN=1
 */
'use strict';

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAoiCounter, readAmapKey, saveAmapKey, clearAmapKey } from './amap-aoi.mjs';
/* 千舆（aicloud.amap.com）跟 restapi 那套是两套凭证、两套鉴权，单独一个适配层 */
import { createQianyuClient, saveQianyuKey, clearQianyuKey } from './qianyu-lbs.mjs';
import { createAmapPoi } from './amap-poi.mjs';

const HOST = '127.0.0.1';
const PORT = Number(process.env.LOCUS_PORT || 8788);
const DEFAULT_UPSTREAM = 'https://api.deepseek.com/chat/completions';
const ALLOW_UPSTREAMS = new Set([
  'https://api.deepseek.com/chat/completions',
  'https://api.deepseek.com/v1/chat/completions',
  'https://api.moonshot.cn/v1/chat/completions',
]);

function readCredential() {
  if (process.env.DEEPSEEK_API_KEY) {
    return { key: process.env.DEEPSEEK_API_KEY, upstream: process.env.LOCUS_UPSTREAM || DEFAULT_UPSTREAM, from: 'env' };
  }
  const modelsPath = path.join(os.homedir(), '.workbuddy', 'models.json');
  try {
    const list = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
    const m = list.find((x) => x.vendor === 'DeepSeek' && x.apiKey) ||
              list.find((x) => /deepseek/i.test(x.url) && x.apiKey);
    if (m) {
      return { key: m.apiKey, upstream: process.env.LOCUS_UPSTREAM || m.url, from: 'models.json' };
    }
  } catch (e) { /* 文件不存在或格式不对，继续找下一个来源 */ }
  const custom = path.join(os.homedir(), '.workbuddy', 'locus-proxy.json');
  try {
    const c = JSON.parse(fs.readFileSync(custom, 'utf8'));
    if (c.apiKey) return { key: c.apiKey, upstream: c.upstream || DEFAULT_UPSTREAM, from: 'locus-proxy.json' };
  } catch (e) { /* ignore */ }
  return null;
}

const CRED = readCredential();
if (!CRED) {
  console.error('找不到 DeepSeek 凭证。请设置环境变量 DEEPSEEK_API_KEY，');
  console.error('或新建 ~/.workbuddy/locus-proxy.json：{"apiKey":"sk-...","upstream":"https://api.deepseek.com/chat/completions"}');
  process.exit(2);
}
if (!ALLOW_UPSTREAMS.has(CRED.upstream)) {
  console.error('上游地址不在白名单内：' + CRED.upstream);
  process.exit(2);
}

const CORS_BASE = {
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '600',
  // 允许前端读取工具轨迹响应头（跨源默认读不到自定义头）
  'Access-Control-Expose-Headers':
    'X-Locus-Tool-Rounds, X-Locus-Tools, X-Locus-Data-As-Of, X-Locus-Web, X-Locus-Web-Sites, X-Locus-Scope, X-Locus-Radar',
};

/* CORS 不再通配 '*'。通配时连 GET /agent/scope、/agent/status 这类只读端点
   也会被任意网页读走；现在只把 Allow-Origin 回显给过了来源闸的请求，
   不可信来源连这个头都拿不到，浏览器直接把响应拦在门外。 */
function corsFor(req) {
  const origin = req.headers.origin ?? '';
  const h = { ...CORS_BASE, Vary: 'Origin' };
  if (isTrustedOrigin(origin)) h['Access-Control-Allow-Origin'] = origin || '*';
  return h;
}

/* 默认只认本机。null 与局域网是"方便但会放大攻击面"的两种来源，
   必须显式打开才放行：
     LOCUS_ALLOW_FILE_ORIGIN=1  file:// 直开 index.html（Origin: null）
     LOCUS_ALLOW_LAN=1          手机同 WiFi 调试（192.168.x / 10.x / 172.16-31.x）
   本机回环再按端口收紧（2026-12-27）：127.0.0.1 上还坐着别的服务与网页，
   只看 hostname 等于把「任何开在本机端口的页面」都当自己人。默认只放行本项目页面：
     4173 独立预览（preview.sh）/ 8080 serve.sh / 8710 旧静态服务
   其它端口要放行：LOCUS_ALLOW_PORTS=4173,3000 */
const ALLOW_FILE_ORIGIN = process.env.LOCUS_ALLOW_FILE_ORIGIN === '1';
const ALLOW_LAN = process.env.LOCUS_ALLOW_LAN === '1';
const ALLOW_PORTS = new Set(String(process.env.LOCUS_ALLOW_PORTS || '4173,8080,8710')
  .split(',').map((s) => s.trim()).filter((s) => /^\d{1,5}$/.test(s)));

/* ── 第三通道凭证：检索用一个"会搜索的模型" ──
 * 主通道 DeepSeek：它的 **Anthropic 兼容端点** `/anthropic/v1/messages` 支持
 *   server 侧 web_search_20250305，实测 4.9–7.2 秒返回 20 条真实结果。
 *   ⚠️ 不是 `/v1/chat/completions` 的 builtin_function —— 那条会 422
 *   （unknown variant `builtin_function`），曾经据此误判"DeepSeek 不能联网"。
 * 备用 Kimi：page_age 填充率 31/50（DeepSeek 是 0/71），慢 2–4 倍，
 *   但日期更全。用 LOCUS_WEBSEARCH_PROVIDER=kimi 可切回对比。
 * 找不到凭证就整体降级为「MCP + DeepSeek」两通道，不报错、不影响对话。
 */
function readSearchCredential() {
  if (process.env.LOCUS_WEBSEARCH_OFF === '1') return null;
  const want = (process.env.LOCUS_WEBSEARCH_PROVIDER || 'deepseek').toLowerCase();
  const modelsPath = path.join(os.homedir(), '.workbuddy', 'models.json');
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
  } catch (e) { /* 没有 models.json 也算正常：下面回落到环境变量 */ }

  const find = (re) => list.find((x) => re.test(x.vendor ?? '') && x.apiKey);

  if (want === 'deepseek' && process.env.DEEPSEEK_API_KEY) {
    return { provider: 'deepseek', apiKey: process.env.DEEPSEEK_API_KEY, model: process.env.LOCUS_WEBSEARCH_MODEL || 'deepseek-chat' };
  }
  if (want === 'kimi' && process.env.MOONSHOT_API_KEY) {
    return { provider: 'kimi', apiKey: process.env.MOONSHOT_API_KEY, model: process.env.LOCUS_WEBSEARCH_MODEL || 'kimi-k3' };
  }
  if (want === 'deepseek') {
    const m = find(/deepseek/i);
    if (m) return { provider: 'deepseek', apiKey: m.apiKey, model: process.env.LOCUS_WEBSEARCH_MODEL || 'deepseek-chat' };
  }
  if (want === 'kimi') {
    const m = find(/kimi|moonshot/i);
    if (m) return { provider: 'kimi', apiKey: m.apiKey, model: process.env.LOCUS_WEBSEARCH_MODEL || 'kimi-k3' };
  }
  /* 指定的那家没凭证时退另一家：有检索总比没有强 */
  const ds = find(/deepseek/i);
  if (ds) return { provider: 'deepseek', apiKey: ds.apiKey, model: 'deepseek-chat' };
  const km = find(/kimi|moonshot/i);
  if (km) return { provider: 'kimi', apiKey: km.apiKey, model: 'kimi-k3' };
  return null;
}

/* ── MCP Host（可选增强） ──────────────────────────────────────────
 * 挂上就能用 /v1/agent/chat 走「工具调用」；挂不上就整体回落到纯透传，
 * 原有 /v1/chat/completions 行为完全不受影响。
 * 路径可用 LOCUS_AGENT_HOST 覆盖。
 */
const AGENT_HOST_PATH = process.env.LOCUS_AGENT_HOST ||
  fileURLToPath(new URL('../mcp/src/agent-host.mjs', import.meta.url));
const MCP_SERVER_PATH = process.env.LOCUS_MCP_SERVER ||
  fileURLToPath(new URL('../mcp/src/server.mjs', import.meta.url));

let agentHost = null;
let webSearch = null;
/* 抬头 POI 计数：不依赖 MCP，也不依赖 LLM 凭证，单独建，失败只影响那一个数字。
   let 而非 const：设置面板存了新 Key 之后要就地换一个，不必让用户重启代理。 */
let aoiCounter = createAoiCounter();
/* 千舆客户端：跟抬头计数同一个道理——存了新 Key 就地换一个，不让用户重启代理 */
let qianyu = createQianyuClient();
/* 千舆额度不可用时的兜底：高德 POI 收录计数。必须显式开 LOCUS_AMAP_FALLBACK=1 且同时有 JS Key 与安全密钥才生效；
   未开启时恒为 null，整条链路与原来完全一致（可随时一行环境变量回退）。 */
let amapPoi = null;
try {
  if (process.env.LOCUS_AMAP_FALLBACK === '1' && process.env.AMAP_JS_KEY && process.env.AMAP_JS_CODE) {
    amapPoi = createAmapPoi({ key: process.env.AMAP_JS_KEY, jscode: process.env.AMAP_JS_CODE });
  }
} catch (e) { console.warn('[amap] POI 兜底未启用：' + (e.message || e)); }
const aoiLogAt = Object.create(null);   // 失败原因 → 上次打日志的时间（限流）
try {
  const mod = await import(pathToFileURL(AGENT_HOST_PATH).href);
  /* 检索通道单独加载：它失败不该连累 MCP 那半边，
     所以两层 try 分开写，而不是一个 try 里做两件事。 */
  const searchCred = readSearchCredential();
  if (searchCred) {
    try {
      const wsMod = await import(pathToFileURL(
        process.env.LOCUS_WEBSEARCH_MODULE || fileURLToPath(new URL('../mcp/src/websearch.mjs', import.meta.url)),
      ).href);
      webSearch = wsMod.createWebSearch({
        [searchCred.provider]: { apiKey: searchCred.apiKey, model: searchCred.model },
        bing: true,
        timeoutMs: Number(process.env.LOCUS_WEBSEARCH_TIMEOUT_MS || 30000),
      });
      console.log('[web] 检索通道就绪：' + searchCred.provider + ' / ' + searchCred.model + '（失败时回落 Bing）');
    } catch (e) {
      console.warn('[web] 检索通道未加载，仍可两通道作答：' + (e.message || e));
    }
  } else {
    console.log('[web] 没有检索凭证，本轮为「MCP + DeepSeek」两通道');
  }
  agentHost = mod.createAgentHost({
    upstream: CRED.upstream,
    apiKey: CRED.key,
    serverPath: MCP_SERVER_PATH,
    webSearch,
    qianyu,
    amapPoi,
  });
} catch (e) {
  console.warn('[agent] MCP Host 未加载，代理仍可正常透传：' + (e.message || e));
}

function isAllowedPath(p) {
  return p === '/v1/chat/completions' || p === '/chat/completions';
}

/* 只认"没有浏览器来源"与本机回环：
     · 没有 Origin —— curl、脚本、桌面端；浏览器跨源 fetch 一定会带 Origin
     · 127.0.0.1 / localhost / ::1 —— 本机静态服务起的页面
   注意 'null' 不能默认放行：任何网页都能用 <iframe sandbox> 或 data: URL
   造出 Origin: null 的文档，再朝 127.0.0.1 发请求。上一版把它写成
   "需要用户本机主动发起"是判断错了，等于在来源闸上留了一个洞。 */
function isLocalOrigin(origin) {
  if (!origin) return true;
  if (origin === 'null') return ALLOW_FILE_ORIGIN;
  try {
    const u = new URL(origin);
    const host = u.hostname;
    if (!(host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]')) return false;
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return ALLOW_PORTS.has(port);
  } catch {
    return false;
  }
}

/* 代理手里握着上游 API Key：不做来源校验，等于把你浏览器里打开的
   任何网页都当成合法调用方——它们可以后台 POST 这里刷你的额度，
   也可以把高德 Key 换掉。默认最小集合：无 Origin + 本机回环。
   局域网私有段只在 LOCUS_ALLOW_LAN=1 时放行（同一 WiFi 里任何设备
   上的网页都算这个来源，默认开着等于把闸开给整张网）。 */
function isTrustedOrigin(origin) {
  if (isLocalOrigin(origin)) return true;
  if (!ALLOW_LAN) return false;
  try {
    const host = new URL(origin).hostname;
    return /^192\.168\./.test(host)
      || /^10\./.test(host)
      || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  if (process.env.LOCUS_BRIDGE && req.headers['x-locus-bridge'] !== process.env.LOCUS_BRIDGE) {
    res.writeHead(403); res.end(); return;
  }
  const url = new URL(req.url, 'http://' + HOST + ':' + PORT);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsFor(req));
    res.end();
    return;
  }

  /* 所有写操作先过来源这一关（OPTIONS 预检放前面放行，真正的请求才校验）。
     这道闸管的是 /v1/chat/completions、/v1/agent/chat 这些"花你钱"的端点——
     它们原来完全没校验，谁都能调用。GET /health 不拦，它不花钱也不吐数据。 */
  if (req.method !== 'GET' && !isTrustedOrigin(req.headers.origin ?? '')) {
    res.writeHead(403, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'origin_denied', detail: '只接受本机页面或本机脚本调用' }));
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
    res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, upstream: new URL(CRED.upstream).host, credential: CRED.from, port: PORT }));
    return;
  }

  // 带 MCP 工具的对话端点；MCP 未挂载时 runAgent 内部会自己回落为纯对话
  if (req.method === 'GET' && url.pathname === '/agent/status') {
    res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify(agentHost ? agentHost.getStatus() : { ok: false, reason: 'agent_host_not_loaded' }));
    return;
  }

  // 数据热重载：改完 mcp/data/*.json 不必重启整个代理
  // POST /agent/reload            断开子进程并立刻重连（默认，返回新工具与新数据窗口）
  // POST /agent/reload?warm=0     只断开，下次提问时才重连
  // 原理：store.mjs 把 JSON 读进进程内缓存，只有换进程才会重新读盘
  if (req.method === 'POST' && url.pathname === '/agent/reload') {
    if (!agentHost) {
      res.writeHead(503, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'agent host 未加载' }));
      return;
    }
    const origin = req.headers.origin ?? '';
    if (!isTrustedOrigin(origin)) {
      console.warn('[agent] reload 被非本机来源拒绝: ' + origin);
      res.writeHead(403, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'reload_origin_denied', origin, hint: '只允许本机页面或脚本调用' }));
      return;
    }
    try {
      const warm = url.searchParams.get('warm') !== '0';
      const data = await agentHost.reload({ warm });
      res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(502, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message ?? String(e) }));
    }
    return;
  }

  // 能力清单：前端用它渲染"这个智能体已收录哪些点位"，用户才知道该问什么
  // GET /agent/scope?zone=z_yuquan  -> 该区域的场地与活动清单
  // GET /agent/scope                -> 不指定区域时返回可选区域列表 + 全库总量
  if (req.method === 'GET' && url.pathname === '/agent/scope') {
    if (!agentHost) {
      res.writeHead(503, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'agent host 未加载' }));
      return;
    }
    const zone = (url.searchParams.get('zone') || '').trim() || null;
    try {
      const data = await agentHost.scopeSummary(zone);
      res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(502, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message ?? String(e) }));
    }
    return;
  }

  // 回答图层：对话流里只给 {"locus_map":{"id":...}} 这一帧元信息，
  // 点数据按 id 到这里取一次。理由是 60 个点塞进 SSE 会把流撑到半兆，
  // 而且拿不到"重放/切图层"的入口。
  // GET /agent/map?id=m_xxx   -> {id,label,points:[{i,n,a,x,y,id}],missing[],total}
  if (req.method === 'GET' && url.pathname === '/agent/map') {
    if (!agentHost) {
      res.writeHead(503, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'agent host 未加载' }));
      return;
    }
    const id = (url.searchParams.get('id') || '').trim();
    const layer = typeof agentHost.mapLayer === 'function' ? agentHost.mapLayer(id) : null;
    if (!layer) {
      res.writeHead(404, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: 'map_layer_expired',
        hint: '图层只在内存里保留 10 分钟。过期了重新问一次就能重画，不需要重启服务。',
      }));
      return;
    }
    res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify(layer));
    return;
  }

  // 千舆异步任务（等时圈 / 按天客流）：提交后立刻返回 job.id，前端按 jobId 轮询到这里。
  // 任务完成后附带 layer_id（等时圈已做成回答图层，前端再按 /agent/map?id= 取几何）。
  // GET /agent/qy-job?id=qj_xxx
  if (req.method === 'GET' && url.pathname === '/agent/qy-job') {
    if (!agentHost) {
      res.writeHead(503, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'agent host 未加载' }));
      return;
    }
    const id = (url.searchParams.get('id') || '').trim();
    const info = typeof agentHost.qyJob === 'function' ? await agentHost.qyJob(id) : null;
    if (!info) {
      res.writeHead(404, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'qy_job_not_found', hint: '任务只在内存里保留一段时间，过期了重新问一次即可。' }));
      return;
    }
    res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify(info));
    return;
  }

  // 周边热点事件：按 1/3/5/10 km 单档返回该环内的热点（时间四态由宿主判，前端只画）。
  // GET /agent/hotscan?lng=120.07&lat=30.15&ring=3
  if (req.method === 'GET' && url.pathname === '/agent/hotscan') {
    if (!agentHost) {
      res.writeHead(503, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'agent host 未加载' }));
      return;
    }
    /* 先判"有没有传"再转数：Number(null) === 0 会混过 isFinite，漏参被当成 (0,0) 扫出个空结果 */
    const rawLng = url.searchParams.get('lng'), rawLat = url.searchParams.get('lat'), rawRing = url.searchParams.get('ring');
    const lng = Number(rawLng), lat = Number(rawLat), ring = Number(rawRing);
    if (!rawLng || !rawLat || !rawRing || !Number.isFinite(lng) || !Number.isFinite(lat) || !Number.isFinite(ring)) {
      res.writeHead(400, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad_param', hint: '需要 lng / lat / ring（1|3|5|10）' }));
      return;
    }
    const out = typeof agentHost.hotScan === 'function' ? agentHost.hotScan({ lat, lng, ringKm: ring }) : null;
    if (!out || out.ringKm == null) {
      res.writeHead(400, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad_ring', hint: 'ring 只支持 1 / 3 / 5 / 10' }));
      return;
    }
    res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
    return;
  }

  // 地图上选中一个地点 → 判定它属于哪个作用域，并把该作用域已收录的点位一起带回
  // GET /agent/scope/resolve?name=永谦学生活动中心&lng=120.12&lat=30.26
  if (req.method === 'GET' && url.pathname === '/agent/scope/resolve') {
    if (!agentHost) {
      res.writeHead(503, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'agent host 未加载' }));
      return;
    }
    try {
      const data = await agentHost.placeScope({
        name: (url.searchParams.get('name') || '').trim(),
        lng: url.searchParams.get('lng'),
        lat: url.searchParams.get('lat'),
      });
      res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(502, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message ?? String(e) }));
    }
    return;
  }

  /* 设置面板里那把「高德 Web服务 Key」的读写口。
     存在的意义只有一个：不用为配一个 Key 去开终端写 JSON。
     回显一律打码，只给尾号 4 位——这是个凭证，不是配置项。

     来源校验不能省：代理挂在 127.0.0.1，任何网页都能朝这里
     发一个 POST 把你的 Key 换掉、或发 DELETE 抹掉。写操作只认本机页面
     （file:// 的 Origin 是 null，8080 起的是 127.0.0.1，都放行）。 */
  if (url.pathname === '/amap/key' || url.pathname === '/amap/aoi/count') {
    if (!isTrustedOrigin(req.headers.origin ?? '')) {
      res.writeHead(403, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, reason: 'origin_denied' }));
      return;
    }
  }

  if (url.pathname === '/amap/key') {
    if (req.method === 'GET') {
      const cred = readAmapKey();
      res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify(cred
        ? { ok: true, configured: true, from: cred.from, tail: cred.key.slice(-4) }
        : { ok: true, configured: false }));
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 8 * 1024) chunks.push(c); });
    await new Promise((resolve) => { req.on('end', resolve); req.on('close', resolve); });
    if (req.method === 'DELETE') {
      clearAmapKey();
      aoiCounter = createAoiCounter();
      console.log('[amap] 已撤回本机 Key（抬头恢复只显示库内已建数）');
      res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, configured: aoiCounter.available }));
      return;
    }
    if (req.method === 'POST') {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (e) { body = {}; }
      const out = saveAmapKey(body.key);
      if (out.ok) aoiCounter = createAoiCounter();
      /* 打一行「收到并落盘」。上一轮有人配了没生效，卡在"到底有没有到我这儿"，
         终端里一句话能省掉一轮来回——只记尾号，不记 Key 本身。 */
      console.log(out.ok
        ? '[amap] 收到 Web服务 Key（尾号 ' + String(body.key || '').slice(-4) + '）→ 已写入 ' + out.path
        : '[amap] Key 没写进去：' + (out.reason || 'unknown'));
      res.writeHead(out.ok ? 200 : 400, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out.ok
        ? { ok: true, configured: aoiCounter.available, from: aoiCounter.from }
        : out));
      return;
    }
    res.writeHead(405, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '只支持 GET / POST / DELETE /amap/key' }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/amap/aoi/count') {
    /* 抬头的「这片有多少 POI」。要用「Web服务」Key，页面里那把 JS Key 调不了 REST，
       所以计数放在代理侧：Key 不进浏览器，缓存也在这一层做，少烧配额。 */
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 64 * 1024) chunks.push(c); });
    await new Promise((resolve) => { req.on('end', resolve); req.on('close', resolve); });
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (e) { body = {}; }
    const out = await aoiCounter.count(body);
    /* 失败也要留一行：抬头只说"未取到"，终端里得能看见高德到底回了什么。
       同一种原因 5 分钟内只打一次，别让页面重试把日志刷满。 */
    if (!out.ok) {
      const k = String(out.reason || 'unknown');
      const now = Date.now();
      if (!(aoiLogAt[k] && now - aoiLogAt[k] < 5 * 60 * 1000)) {
        aoiLogAt[k] = now;
        console.log('[amap] 计数未成：' + k + (out.info ? '（' + out.info + '）' : ''));
      }
    }
    res.writeHead(out.ok ? 200 : 200, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
    return;
  }

  /* ── 千舆（空间智能能力）──────────────────────────────────────
     Key 同样只留在本机：浏览器只拿到"配没配、尾号几位"。
     走的是千舆的 MCP 端点（tools/list + tools/call），工具名在 tools/qianyu-caps.json 里。 */
  if (url.pathname === '/qianyu/status') {
    const caps = (qianyu.caps().items || []).map((c) => ({
      id: c.id, tool: c.tool, verified: Boolean(c.verified), sync: Boolean(c.sync), purpose: c.purpose,
    }));
    res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      configured: Boolean(qianyu.available),
      from: qianyu.from,
      tail: qianyu.keyTail,
      mock: qianyu.mock,
      caps,
    }));
    return;
  }

  if (url.pathname === '/qianyu/key') {
    if (req.method === 'GET') {
      res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify(qianyu.available
        ? { ok: true, configured: true, from: qianyu.from, tail: qianyu.keyTail, mock: qianyu.mock }
        : { ok: true, configured: false, mock: qianyu.mock }));
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 8 * 1024) chunks.push(c); });
    await new Promise((resolve) => { req.on('end', resolve); req.on('close', resolve); });
    if (req.method === 'DELETE') {
      clearQianyuKey();
      qianyu = createQianyuClient();
      res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, configured: qianyu.available }));
      return;
    }
    if (req.method === 'POST') {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (e) { body = {}; }
      const out = saveQianyuKey(body.key);
      if (out.ok) qianyu = createQianyuClient();
      if (!out.ok) console.log('[qianyu] Key 没写进去：' + (out.reason || 'unknown'));
      res.writeHead(out.ok ? 200 : 400, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out.ok
        ? { ok: true, configured: qianyu.available, from: qianyu.from, tail: qianyu.keyTail }
        : out));
      return;
    }
    res.writeHead(405, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '只支持 GET / POST / DELETE /qianyu/key' }));
    return;
  }

  if (req.method === 'POST' && /^\/qianyu\/(selfcheck|nearby|heat|reach|geo)$/.test(url.pathname)) {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= 64 * 1024) chunks.push(c); });
    await new Promise((resolve) => { req.on('end', resolve); req.on('close', resolve); });
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (e) { body = {}; }

    /* center 允许三种写法：数组、字符串 "lng,lat"、或只给地址（先 geo 换坐标）。
       页面拿的是数组，CLI 手敲的是字符串，别让调用方为格式写两遍。 */
    async function centerOf(b) {
      if (Array.isArray(b.center) && b.center.length >= 2) return { ok: true, center: b.center };
      if (typeof b.center === 'string' && b.center.includes(',')) return { ok: true, center: b.center };
      if (b.address || b.place) {
        const g = await qianyu.geo(b.address || b.place);
        if (!g.ok) return { ok: false, reason: g.reason, detail: g.detail, step: 'geo' };
        return { ok: true, center: g.location, geo: g };
      }
      return { ok: false, reason: 'no_center' };
    }

    let out;
    const route = url.pathname.slice('/qianyu/'.length);
    if (route === 'selfcheck') {
      out = await qianyu.selfcheck({ probe: body.probe !== false, address: body.address });
    } else if (route === 'geo') {
      out = await qianyu.geo(body.address || body.place || '');
    } else {
      const c = await centerOf(body);
      if (!c.ok) out = c;
      else if (route === 'nearby') {
        out = await qianyu.nearby({
          center: c.center, radius: body.radius || 3000,
          keywords: body.keywords || '', types: body.types || '',
        });
        if (out.ok) out = { ...out, center: c.center, radius: body.radius || 3000, keywords: body.keywords || '' };
      } else if (route === 'heat') {
        out = await qianyu.heat({ center: c.center, radius: body.radius || 3000 });
      } else {
        out = await qianyu.reach({ center: c.center, mode: body.mode || 'walk', minutes: body.minutes || 15 });
      }
    }
    /* 失败也回 200：reason 是给页面分支用的，不是 HTTP 错误。
       用 4xx 会让前端那套「先看 reason 再决定怎么说」的写法全废。 */
    res.writeHead(200, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/agent/chat') {
    if (!agentHost) {
      res.writeHead(503, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'agent host 未加载，请检查 mcp/src 路径或设置 LOCUS_AGENT_HOST' }));
      return;
    }
    return agentHost.runAgent(req, res);
  }

  if (req.method !== 'POST' || !isAllowedPath(url.pathname)) {
    res.writeHead(404, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '只支持 POST /v1/chat/completions' }));
    return;
  }

  const chunks = [];
  let size = 0;
  let aborted = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > 1024 * 1024) { aborted = true; req.destroy(); return; }
    chunks.push(c);
  });
  await new Promise((resolve) => { req.on('end', resolve); req.on('close', () => { if (!req.complete) resolve(); }); });
  if (aborted) {
    res.writeHead(413, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '请求体过大' }));
    return;
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  let body;
  try { body = JSON.parse(raw); } catch (e) {
    res.writeHead(400, { ...corsFor(req), 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '请求体不是合法 JSON' }));
    return;
  }

  console.log('[' + new Date().toISOString().slice(11, 19) + '] ' +
    (body.model || '?') + ' · stream=' + !!body.stream + ' · ' + raw.length + 'B');

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 180000);
  // 客户端断开（AbortController / 关页面）时才 abort 上游；
  // 注意 req 的 close 在请求体读完就会触发，必须用 res 的 close
  let clientGone = false;
  res.on('close', () => { clientGone = true; clearTimeout(timer); ac.abort(); });

  try {
    const up = await fetch(CRED.upstream, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + CRED.key,
        'Accept': body.stream ? 'text/event-stream' : 'application/json',
      },
      body: JSON.stringify(body),
      signal: ac.signal,
    });

    const ct = up.headers.get('content-type') || (body.stream ? 'text/event-stream' : 'application/json');
    const head = {
      ...corsFor(req),
      'Content-Type': ct,
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    };
    res.writeHead(up.status, head);

    if (!up.ok || !up.body) {
      const t = await up.text().catch(() => '');
      if (!clientGone) res.end(t);
      console.log('  上游返回 HTTP ' + up.status + ' · ' + t.slice(0, 120).replace(/\s+/g, ' '));
      return;
    }

    // 逐块透传，不缓冲、不解析，保证首字延迟和增量渲染
    const stream = Readable.fromWeb(up.body);
    stream.on('data', (c) => { if (!clientGone) res.write(c); });
    stream.on('end', () => { if (!clientGone) res.end(); clearTimeout(timer); });
    stream.on('error', () => { if (!clientGone) res.end(); clearTimeout(timer); });
  } catch (e) {
    clearTimeout(timer);
    if (!clientGone) {
      const msg = e.name === 'AbortError' ? '上游超时或被中断' : (e.message || '转发失败');
      if (!res.headersSent) res.writeHead(502, { ...corsFor(req), 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: msg }));
    }
    console.log('  转发失败：' + e.name + ' ' + (e.message || ''));
  }
});

server.listen(PORT, HOST, () => {
  process.send?.({ port: server.address().port, agent: Boolean(agentHost) });
  console.log('Locus LLM 代理已启动  http://' + HOST + ':' + PORT + '/v1/chat/completions');
  console.log('凭证来源：' + CRED.from + '（本机读取，前端不可见）');
  console.log('上游：' + new URL(CRED.upstream).host + new URL(CRED.upstream).pathname);
  console.log('MCP 工具：' + (agentHost ? '已挂载  POST /v1/agent/chat（按需注入 tools）  GET /agent/scope（能力清单）' : '未挂载，仅透传'));
  console.log('联网通道：' + (webSearch ? '已挂载  search_web（缺口才用，结果带站点与日期）' : '未配置（两通道作答）'));
  console.log('POI 计数：' + (aoiCounter.available
    ? '已挂载  POST /amap/aoi/count（Web服务 Key 来自 ' + aoiCounter.from + '）'
    : '未配置（抬头只显示库内已建数；配 AMAP_WEB_KEY 或 locus-proxy.json 的 amapWebKey 可开启）'));
  console.log('千舆：' + (qianyu.available
    ? '已挂载  /qianyu/{selfcheck,nearby,heat,reach,geo}（Key 来自 ' + qianyu.from
      + (qianyu.mock ? '，当前是示例数据模式' : '') + '）'
    : '未配置（QIANYU_API_KEY 或 locus-proxy.json 的 qianyuKey；配完 POST /qianyu/selfcheck 验一次）'));
  console.log('来源策略：默认仅本机 + 无 Origin 脚本'
    + '（本机端口 ' + ([...ALLOW_PORTS].join('/') || '无') + '）'
    + (ALLOW_FILE_ORIGIN ? ' + file://(null)' : '')
    + (ALLOW_LAN ? ' + 局域网' : '')
    + '；公网域名 403，CORS 只回显给放行来源');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    try { await agentHost?.close(); } catch (e) { /* ignore */ }
    process.exit(0);
  });
}
