/* 高德千舆（aicloud.amap.com）适配层
 *
 * 它跟 tools/amap-aoi.mjs 是两个东西，别混：
 *   · amap-aoi.mjs 走 restapi.amap.com，Key 放 query，是「Web服务」Key
 *   · 这里走 aicloud.amap.com，Key 放**请求头** key，是千舆 Key
 * 两把凭证不通用。
 *
 * ── 2026-12-02 的重要更正 ────────────────────────────────────────
 * 此前按「每个能力一条 REST 路径」的假设做了 6 条猜测路径，实测 5 条全 404。
 * 真相是：千舆把这个端点做成了 **MCP over HTTP** ——
 *   POST /rest/api/qianyu/mcp   {jsonrpc:"2.0", method:"tools/list"|"tools/call"}
 * 用 tools/list 拿到 24 个工具及其完整 JSON Schema，工具名和入参都由服务端给，
 * 不需要（也不该）再猜路径。所以本文件现在只做三件事：
 *   1. 握手/鉴权（一次 tools/list 就能判断 Key 与网络）
 *   2. 把 MCP 工具的入参包装成项目里那几个语义动作（geo / poiStats / textSearch）
 *   3. 把业务失败码翻译成前端和模型能看懂的原因，绝不返回估算值
 *
 * 失败一律 {ok:false, reason}，reason 直接给前端和模型看：
 *   no_key / invalid_key / quota / too_broad / async_pending / upstream / timeout / bad_cap
 * 其中 too_broad 是千舆的真实边界（围栏内候选 >10000 时拒绝），要如实转达，
 * 让用户「缩小半径」而不是让模型编一个数。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CONF_PATH = path.join(os.homedir(), '.workbuddy', 'locus-proxy.json');
const CAPS_PATH = process.env.LOCUS_QIANYU_CAPS ||
  fileURLToPath(new URL('./qianyu-caps.json', import.meta.url));

const CACHE = new Map();      // 查询键 → { data, at, ttl }
const NEG = new Map();        // 失败短缓存：同一个错不该被问一次打一次
const NEG_TTL = 5 * 60 * 1000;
const CACHE_CAP = 120;
const DEFAULT_TIMEOUT = 12000;

/* ── 凭证 ─────────────────────────────────────────────────────── */

export function readQianyuKey() {
  for (const k of ['QIANYU_API_KEY', 'QIANYU_KEY', 'AMAP_QIANYU_KEY']) {
    if (process.env[k]) return { key: process.env[k], from: 'env:' + k };
  }
  try {
    const c = JSON.parse(fs.readFileSync(CONF_PATH, 'utf8'));
    if (c && c.qianyuKey) return { key: c.qianyuKey, from: 'locus-proxy.json' };
  } catch (e) { /* 没这个文件很正常 */ }
  return null;
}

function patchConf(mutate) {
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(CONF_PATH, 'utf8')) || {}; } catch (e) { cur = {}; }
  if (typeof cur !== 'object' || Array.isArray(cur)) cur = {};
  const next = mutate(cur);
  if (next === null) return { ok: true, removed: true };
  try {
    fs.mkdirSync(path.dirname(CONF_PATH), { recursive: true });
    fs.writeFileSync(CONF_PATH, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(CONF_PATH, 0o600); } catch (e) {}
    return { ok: true, removed: false };
  } catch (e) {
    return { ok: false, reason: 'write_failed', detail: e.message };
  }
}

export function saveQianyuKey(input) {
  const key = String(input == null ? '' : input).trim();
  /* 千舆 Key 也是长串字母数字；挡住把整段 curl 粘进来的手误 */
  if (!/^[0-9a-zA-Z_\-]{16,128}$/.test(key)) return { ok: false, reason: 'bad_format' };
  const out = patchConf((c) => ({ ...c, qianyuKey: key }));
  if (out.ok) console.log('[qianyu] 收到千舆 Key（尾号 ' + key.slice(-4) + '）→ 已写入 ' + CONF_PATH);
  return out;
}

export function clearQianyuKey() {
  const out = patchConf((c) => { const n = { ...c }; delete n.qianyuKey; return n; });
  if (out.ok) console.log('[qianyu] 已撤回本机千舆 Key');
  return out;
}

/* ── 能力表（工具白名单）─────────────────────────────────────── */

let capsCache = { at: 0, data: null, mtime: 0 };

export function readCaps() {
  try {
    const st = fs.statSync(CAPS_PATH);
    if (capsCache.data && capsCache.mtime === st.mtimeMs) return capsCache.data;
    const j = JSON.parse(fs.readFileSync(CAPS_PATH, 'utf8'));
    capsCache = { at: Date.now(), data: j, mtime: st.mtimeMs };
    return j;
  } catch (e) {
    return { base: 'https://aicloud.amap.com/rest/api/qianyu/', endpoint: 'mcp', items: [], error: e.message };
  }
}

/* ── MCP 传输 ─────────────────────────────────────────────────── */

/* 业务码 → 原因。千舆 HTTP 200 也可能带 code≠0，这两种要分开判。 */
function classifyBiz(code, message) {
  const msg = String(message || '');
  const n = Number(code);
  if (n === 0) return null;
  if (n === 4075 || /超过\s*\d+\s*个|缩小范围/.test(msg)) {
    return { reason: 'too_broad', detail: msg || '围栏内候选过多，请缩小范围' };
  }
  if (n === 2001 && /余额不足|余额耗尽/.test(msg)) return { reason: 'credits_exhausted', detail: msg };
  if (/配额|积分不足|qps|quota|限流|频次/i.test(msg)) return { reason: 'quota', detail: msg };
  /* 参数类错误先判：上游校验 categoryIds / nameKeywords 的提示里带「关键词」「Keywords」，
     会被下面的 key 正则误吞成 invalid_key（用户会以为 Key 失效，其实是参数没给对）。 */
  if (/至少需要|至少提供|缺少|必填|参数|格式|不合法|无效|不能为空|too long|exceed/i.test(msg)
      && !/(^|\W)key(\W|$)|密钥|鉴权|未授权/i.test(msg)) {
    return { reason: 'bad_param', detail: msg };
  }
  if (/(^|\W)key(\W|$)|密钥|鉴权|未授权|invalid[_\s-]?key|unauthor/i.test(msg)) return { reason: 'invalid_key', detail: msg };
  return { reason: 'upstream', detail: msg || ('code ' + code) };
}

function endpointUrl() {
  const c = readCaps();
  const base = String(c.base || 'https://aicloud.amap.com/rest/api/qianyu/').replace(/\/+$/, '') + '/';
  return base + String(c.endpoint || 'mcp').replace(/^\/+/, '');
}

export function createQianyuClient(opts = {}) {
  const mock = opts.mock ?? (process.env.LOCUS_QIANYU_MOCK === '1');
  const cred = readQianyuKey();
  let seq = 0;

  /* 一次 JSON-RPC。HTTP 层与 JSON-RPC 层分开判错：
     - 网络/HTTP 失败 → reason=upstream/timeout
     - jsonrpc.error  → 协议层错误（鉴权、参数、方法不存在）
     result 里的业务 code 由 toolCall 再判一层 */
  async function rpc(method, params, { timeoutMs } = {}) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs || DEFAULT_TIMEOUT);
    const t0 = Date.now();
    try {
      const r = await fetch(endpointUrl(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          key: cred.key,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params: params || {} }),
        signal: ac.signal,
      });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch (e) { json = null; }
      const out = { http: r.status, elapsed_ms: Date.now() - t0, json };
      if (r.status === 401 || r.status === 403) {
        return { ...out, ok: false, reason: 'invalid_key', detail: (json && json.message) || ('HTTP ' + r.status) };
      }
      if (r.status === 429) {
        return { ...out, ok: false, reason: 'quota', detail: (json && json.message) || 'HTTP 429' };
      }
      if (!json) {
        return { ...out, ok: false, reason: 'upstream', detail: '回执不是 JSON：' + text.slice(0, 120) };
      }
      if (json.error) {
        const em = json.error.message || '';
        const reason = /key|鉴权|未授权/i.test(em) ? 'invalid_key'
          : (/method|not allowed/i.test(em) ? 'path_missing' : 'upstream');
        return { ...out, ok: false, reason, detail: em, code: json.error.code };
      }
      return { ...out, ok: true };
    } catch (e) {
      return {
        ok: false,
        reason: e.name === 'AbortError' ? 'timeout' : 'upstream',
        detail: e.message,
        elapsed_ms: Date.now() - t0,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function listTools(o) {
    if (!cred && !mock) return { ok: false, reason: 'no_key' };
    if (mock) {
      return { ok: true, mock: true, tools: (readCaps().items || []).map((c) => ({ name: c.tool, description: c.purpose })) };
    }
    const r = await rpc('tools/list', {}, o);
    if (!r.ok) return r;
    const tools = (r.json.result && r.json.result.tools) || [];
    return { ok: true, tools, elapsed_ms: r.elapsed_ms };
  }

  /* tools/call 的统一出口：把 content[0].text 里的 JSON 摊平，并把业务码翻成 reason */
  async function toolCall(name, args, o = {}) {
    if (!cred && !mock) return { ok: false, reason: 'no_key' };
    const r = await rpc('tools/call', { name, arguments: args || {} }, o);
    if (!r.ok) return r;
    const res = r.json.result || {};
    const part = Array.isArray(res.content) ? res.content.find((p) => p && p.type === 'text') : null;
    let data = null;
    if (part && typeof part.text === 'string') {
      try { data = JSON.parse(part.text); } catch (e) { data = { text: part.text }; }
    }
    if (data && typeof data === 'object' && data.code !== undefined) {
      const bad = classifyBiz(data.code, data.message);
      if (bad) return { ok: false, http: r.http, code: data.code, tool: name, elapsed_ms: r.elapsed_ms, ...bad };
    }
    if (res.isError) {
      return { ok: false, http: r.http, tool: name, reason: 'upstream', detail: (data && data.message) || 'tool isError' };
    }
    return { ok: true, tool: name, http: r.http, elapsed_ms: r.elapsed_ms, data: data || {}, as_of: new Date().toISOString().slice(0, 10) };
  }

  function cacheGet(ck) {
    const hit = CACHE.get(ck);
    if (!hit) return null;
    if (Date.now() - hit.at > hit.ttl) { CACHE.delete(ck); return null; }
    return hit.data;
  }

  function cacheSet(ck, data, ttl) {
    if (CACHE.size >= CACHE_CAP) {
      const now = Date.now();
      for (const [k, v] of CACHE) if (now - v.at > v.ttl) CACHE.delete(k);
      if (CACHE.size >= CACHE_CAP) CACHE.delete(CACHE.keys().next().value);
    }
    CACHE.set(ck, { data, at: Date.now(), ttl });
    return data;
  }

  const unavailable = (reason, extra) => ({ ok: false, reason, ...(extra || {}) });
  const centerStr = (c) => (Array.isArray(c) ? c[0] + ',' + c[1] : (typeof c === 'string' ? c : ''));

  /* 地址 → 坐标。鉴权探针也用它：这一步通，说明 Key 与网络都通 */
  async function geo(address, city) {
    if (!cred && !mock) return unavailable('no_key');
    if (mock) return { ok: true, mock: true, location: [120.099378, 30.266388], formatted: address, level: '兴趣点' };
    const ck = 'geo|' + address + '|' + (city || '');
    const hit = cacheGet(ck);
    if (hit) return { ok: true, ...hit, cached: true };
    const r = await toolCall('geo', { address: String(address || ''), ...(city ? { city } : {}) }, { timeoutMs: 10000 });
    if (!r.ok) return r;
    const d = r.data || {};
    const g = Array.isArray(d.geocodes) ? d.geocodes[0] : null;
    const loc = (g && g.location) || d.location || '';
    const [a, b] = String(loc).split(',').map(Number);
    if (!isFinite(a) || !isFinite(b)) {
      return { ok: false, reason: 'upstream', detail: '回执里没找到坐标（count=' + (d.count ?? '?') + '）', code: d.code };
    }
    const out = {
      location: [a, b],
      formatted: (g && g.formattedAddress) || d.formatted || address,
      level: (g && g.level) || null,
      adcode: (g && g.adcode) || null,
    };
    cacheSet(ck, out, 30 * 86400e3);
    return { ok: true, ...out, as_of: r.as_of };
  }

  /* 千舆的 nameKeywords 是「名称包含」而不是语义检索：「咖啡馆」只命中店名带这三个字的，
     而真实店名几乎都叫「咖啡」（瑞幸咖啡 / 库迪咖啡）。实测同一个玉泉校区轮廓：
     「咖啡馆」= 0 家，「咖啡」= 3 家。所以这里把常见后缀去掉，
     换成更短的业态核心词——是替换不是追加，追加会让重叠词把同一家店数两遍。 */
  function normalizeKeywords(kw) {
    const parts = String(kw || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    const mapped = parts.map((k) => k
      .replace(/(咖啡馆|咖啡店|咖啡厅)$/u, '咖啡')
      .replace(/(餐厅|餐馆|饭店)$/u, '餐厅')
      .replace(/(便利店|小卖部)$/u, '便利'));
    /* 最多 20 个：单类查询用 1 个；「这一带什么业态最多」用一组大类词粗分（见 QY_BASKET）。
       上限来自上游 schema（nameKeywords 最多 20 项）。 */
    return [...new Set(mapped)].slice(0, 20).join(',');
  }

  /* 围栏 POI 统计：「3km 内有多少家咖啡馆」走这条。
     area 支持圆形（location+radius）/ poiId / polygon / geojson。
     polygon 是「只答这个校区」的正解：实测玉泉轮廓 3 家咖啡，
     同样半径 500 米的圆只圈到 1 家（圆心在校区中部，边缘店全在圈外），
     1000 米的圆则因周边商圈候选过万被上游拒绝。形状不对，数就是错的。 */
  async function poiStats({ center, radius = 1000, keywords = '', categoryIds = '', polygon = '' }, o = {}) {
    if (!cred && !mock) return unavailable('no_key');
    const poly = String(polygon || '').trim();
    const loc = centerStr(center);
    if (!poly && !loc) return unavailable('bad_cap', { detail: '缺少圆心坐标或围栏多边形' });
    const r = Math.max(100, Math.min(10000, Number(radius) || 1000));
    const kw = normalizeKeywords(keywords);
    const area = poly ? { polygon: poly } : { location: loc, radius: r };
    const req = { area };
    if (kw) req.nameKeywords = kw;
    if (categoryIds) req.categoryIds = String(categoryIds);
    const place = poly ? 'poly:' + poly : loc + '|' + r;
    const ck = 'poi|' + place + '|' + kw + '|' + categoryIds;
    const neg = NEG.get(ck);
    if (neg && Date.now() - neg.at < NEG_TTL) return { ...neg.data, cached_failure: true };
    const hit = cacheGet(ck);
    if (hit && !o.noCache) return { ok: true, ...hit, cached: true };

    if (mock) {
      const t = Math.round(20 + r / 40);
      const fake = {
        total: t, radius_m: poly ? null : r, center: poly ? null : loc,
        basis: poly ? 'polygon' : 'circle',
        records: [{ category: 'name_keyword:' + (kw || keywords), count: t, items: [] }],
      };
      cacheSet(ck, fake, 3600e3);
      return { ok: true, ...fake, mock: true };
    }

    const t = await toolCall('poi_category_stats', { request: req, requestId: 'locus-' + Date.now() }, { timeoutMs: 15000 });
    if (!t.ok) {
      if (NEG.size > CACHE_CAP) NEG.clear();
      NEG.set(ck, { at: Date.now(), data: t });
      return t;
    }
    const d = t.data || {};
    if (!Array.isArray(d.records) || d.records.some(rec => !/^\d+$/.test(String(rec?.poiCount)))) {
      return { ok: false, reason: 'upstream', detail: '统计字段缺失或格式异常' };
    }
    const recs = d.records;
    let total = 0;
    const records = recs.map((rec) => {
      const n = Number(rec.poiCount) || 0;
      total += n;
      return {
        category: rec.categoryId || rec.category || '未分类',
        count: n,
        items: (rec.poiList || []).slice(0, 50).map((p) => ({ name: p.poiName, addr: p.addrAlias, id: p.poiId })),
      };
    });
    const out = {
      total, records,
      basis: poly ? 'polygon' : 'circle',
      ...(poly ? { polygon_points: (poly.match(/;/g) || []).length + 1 } : { radius_m: r, center: loc }),
      keywords: kw || keywords || '',
      ...(categoryIds ? { category_ids: String(categoryIds) } : {}),
    };
    out.as_of = t.as_of;
    cacheSet(ck, out, 86400e3);
    return { ok: true, ...out, as_of: t.as_of };
  }

  async function nearby({ center, radius = 1000, keywords = '', polygon = '' } = {}) {
    return poiStats({ center, radius, keywords, polygon });
  }

  /* 「圆 + 被圆切开的片区」并集统计。
     口径来源（2026-12-03 用户定）：选 0.5 公里时，只要 POI 落在圆内就算；
     如果某片 AOI 只有一部分落在圆里，这片 AOI 也要整片纳入。
     千舆的 area 一次只接受一个围栏，所以只能分开查再合并——
     圆形一次，每个相交 AOI 各一次（并发的），最后按 poiId 去重。

     为什么不在前端画个更大的圆了事：那会把「圆外但同属一个校区」的店
     当成圆心附近的店，距离口径全错。分开查、分开记账，回答里才说得清
     「其中 N 家来自与圆相交的玉泉校区」。 */
  async function nearbyUnion({ center, radius = 1000, keywords = '', aois = [] } = {}) {
    const list = (aois || []).filter((a) => a && a.polygon);
    if (!list.length) return poiStats({ center, radius, keywords });

    const tasks = [poiStats({ center, radius, keywords })];
    for (const a of list) {
      tasks.push(poiStats({ polygon: a.polygon, keywords }));
    }
    const settled = await Promise.all(tasks);
    const circleRes = settled[0];
    const aoiRes = settled.slice(1);

    const okParts = [];
    const failed = [];
    if (circleRes && circleRes.ok) {
      okParts.push({ res: circleRes, meta: { kind: 'circle', id: null, name: '圆 ' + Math.round(radius) + ' 米', radius_m: r6(radius) } });
    } else if (circleRes) {
      failed.push({ id: null, name: '圆', reason: circleRes.reason || 'upstream' });
    }
    aoiRes.forEach((res, i) => {
      const a = list[i];
      if (res && res.ok) {
        okParts.push({ res, meta: { kind: 'aoi', id: a.id || '', name: a.name || '未命名区域', span_m: a.span_m || null } });
      } else if (res) {
        failed.push({ id: a.id || '', name: a.name || '未命名区域', reason: res.reason || 'upstream' });
      }
    });

    if (!okParts.length) {
      const first = failed[0] || {};
      return { ok: false, reason: first.reason || 'upstream', detail: '圆形与 ' + list.length + ' 个相交片区都没拿到数据' };
    }

    /* 合并：同一家店可能同时被圆和它所在的片区查到，必须按 poiId 去重，
       否则「23 家」会变成「26 家」，而用户数出来的就是 23 家。 */
    const seen = new Set();
    const catMap = new Map();
    let dupItems = 0;
    let exact = true;
    okParts.forEach(({ res, meta }) => {
      meta.total = res.total;
      if (res.basis === 'circle') meta.radius_m = res.radius_m;
      (res.records || []).forEach((rec) => {
        /* items 被 poiStats 截到 50 条；截过就说明这个 part 没有全量条目，
           总量只能靠上游的 total 相加，属于估计值，要在回执里标出来 */
        if (rec.items.length < rec.count) exact = false;
        let bucket = catMap.get(rec.category);
        if (!bucket) { bucket = { category: rec.category, count: 0, items: [] }; catMap.set(rec.category, bucket); }
        rec.items.forEach((it) => {
          const k = it.id ? 'i:' + it.id : 'n:' + (it.name || '') + '|' + (it.addr || '');
          if (seen.has(k)) { dupItems++; return; }
          seen.add(k);
          bucket.items.push(it);
        });
      });
    });

    const records = [...catMap.values()].map((b) => ({ ...b, count: b.items.length }));
    const sumTotal = okParts.reduce((n, p) => n + (Number(p.res.total) || 0), 0);
    const total = exact ? seen.size : Math.max(seen.size, sumTotal - dupItems);

    return {
      ok: true,
      total,
      total_exact: exact,
      records,
      basis: 'circle+aoi',
      radius_m: r6(radius),
      center: centerStr(center),
      keywords: keywords || '',
      parts: okParts.map((p) => p.meta),
      failed,
      deduped: dupItems,
      as_of: okParts[0].res.as_of,
    };
  }

  function r6(n) {
    const v = Number(n);
    return Number.isFinite(v) ? Math.round(v) : null;
  }

  /* 名单 → 坐标。poi_category_stats 的 poiList 只回 poiName/addrAlias/poiId，
     **不含经纬度**（2026-12-02 实测三个字段，没有 location）。所以「把点标到地图」
     必须在统计之后再补一次坐标：text_search 按店名查，回的是 {id, location}，
     而且它的 id 与统计里的 poiId 是同一套编码。

     关键在于只认 poiId 相等，不做名字模糊匹配：
       · 命中即精确，不会把「瑞幸·玉泉店」错标到「瑞幸·东山弄店」；
       · 未命中就承认没有坐标，前端不画点——绝不按名字猜一个位置。
     实测玉泉 9 家咖啡：首轮 8 命中，1 家（名字很长带商圈前缀）MISS，
     第二轮去掉括号后缀后命中。按 10 个/批（接口上限），22 家最多 3 批。 */
  async function resolveCoords(items, { city = '' } = {}) {
    const src = (items || []).filter((x) => x && x.id && x.name);
    if (!src.length) return { ok: true, hits: [], misses: [], tried: 0 };
    if (!cred && !mock) return unavailable('no_key');
    if (mock) {
      return {
        ok: true, mock: true, tried: src.length,
        hits: src.map((x, i) => ({ ...x, lng: 120.124 + i * 0.0012, lat: 30.262 + i * 0.0008 })),
        misses: [],
      };
    }
    const uniq = [];
    const seen = new Set();
    for (const x of src) { if (!seen.has(x.id)) { seen.add(x.id); uniq.push(x); } }

    const ck = 'coords|' + uniq.map((x) => x.id).sort().join(',');
    const cachedHit = cacheGet(ck);
    if (cachedHit) return { ok: true, ...cachedHit, cached: true };

    const found = new Map();
    let tried = 0;
    let pending = uniq;
    /* 三轮，一轮比一轮宽松。每轮都只认 poiId 相等，所以"放宽查询"不会放宽准确性。 */
    const plans = [
      (x) => ({ keywords: x.name, ...(city ? { city } : {}) }),
      (x) => ({ keywords: String(x.name).replace(/[（(【[].*$/, '').trim() || x.name, ...(city ? { city } : {}) }),
      (x) => ({ keywords: x.name }),
    ];
    for (const plan of plans) {
      if (!pending.length) break;
      const next = [];
      /* 同一轮的批次并发发出去。串行时 23 个点要 3 次往返、每次 1.3 秒，
         实测正好卡在宿主的 6 秒兜底上，图层就整块丢了。
         并发数 = ceil(点数/10)，最多 6 个（60 个点时），千舆这边扛得住；
         真被限流也只是这一轮 null，下一轮会重试，不会写坏数据。 */
      const batches = [];
      for (let i = 0; i < pending.length; i += 10) batches.push(pending.slice(i, i + 10));
      tried += batches.length;
      const rowsList = await Promise.all(batches.map(async (batch) => {
        try {
          const t = await toolCall(
            'text_search',
            { queries: batch.map(plan), ...(city ? { city } : {}) },
            { timeoutMs: 12000 },
          );
          return t.ok ? ((t.data && t.data.results) || []) : null;
        } catch (e) {
          return null;
        }
      }));
      batches.forEach((batch, bi) => {
        const rows = rowsList[bi];
        if (!rows) { next.push(...batch); return; }
        batch.forEach((x, k) => {
          const row = rows[k] || null;
          const pois = (row && row.result && row.result.pois) || [];
          const me = pois.find((p) => p.id === x.id);
          const ll = me ? String(me.location || '').split(',') : [];
          const lng = Number(ll[0]);
          const lat = Number(ll[1]);
          if (Number.isFinite(lng) && Number.isFinite(lat)) {
            found.set(x.id, { ...x, lng, lat, name: me.name || x.name, addr: me.address || x.addr || '' });
          } else next.push(x);
        });
      });
      pending = next;
    }
    const out = {
      hits: uniq.filter((x) => found.has(x.id)).map((x) => found.get(x.id)),
      misses: pending.map((x) => ({ name: x.name, addr: x.addr || '', id: x.id })),
      tried,
    };
    /* 全 miss 只短缓存 10 分钟：一次网络抖动不该把"没有坐标"钉一整天 */
    cacheSet(ck, out, out.hits.length ? 86400e3 : 10 * 60e3);
    return { ok: true, ...out };
  }

  /* 关键词地点检索（城市级，用于「这个品牌在这座城市有哪些点」） */
  async function search({ keywords, city } = {}) {
    if (!cred && !mock) return unavailable('no_key');
    if (mock) return { ok: true, mock: true, count: 2, pois: [{ name: '示例咖啡(天目里店)', location: '120.099378,30.266388' }] };
    const t = await toolCall('text_search', { keywords: String(keywords || ''), ...(city ? { city } : {}), requestId: 'locus-' + Date.now() }, { timeoutMs: 12000 });
    if (!t.ok) return t;
    const d = (t.data && t.data.result) || {};
    const pois = Array.isArray(d.pois) ? d.pois : [];
    return {
      ok: true,
      count: Number(d.count) || pois.length,
      pois: pois.slice(0, 20).map((p) => ({
        name: p.name, addr: p.address, location: p.location, type: p.type, id: p.id,
      })),
      as_of: t.as_of,
    };
  }

  /* ── 异步任务（等时圈 / 网格客流）──────────────────────────────
     千舆的 isochrone、grid_traffic_stats 都是「提交拿 taskId → get_task_status 轮询 →
     get_task_result 取结果」的异步任务，实测一个等时圈约 30–40 秒、网格客流 10 天约 30 秒，
     超过一次对话能等的时长。所以这里做成后台 Job：提交立刻返回 jobId，
     轮询在后台跑，前端拿 jobId 去 /agent/qy-job 取进度与结果。
     任务失败/空结果如实记下，不拿圆或常识顶替。 */
  const JOBS = new Map();
  const JOB_TTL = 15 * 60 * 1000;
  const JOB_MAX = 40;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function pruneJobs() {
    const now = Date.now();
    for (const [k, j] of JOBS) if (j.finished && now - j.finished > JOB_TTL) JOBS.delete(k);
    if (JOBS.size > JOB_MAX) {
      const done = [...JOBS.values()].filter((j) => j.finished).sort((a, b) => a.finished - b.finished);
      done.slice(0, JOBS.size - JOB_MAX).forEach((j) => JOBS.delete(j.id));
    }
  }

  function publicJob(j) {
    return {
      id: j.id, kind: j.kind, status: j.status, progress: j.progress ?? null,
      created_at: new Date(j.at).toISOString(), updated_at: new Date(j.updated).toISOString(),
      error: j.error || null,
      ...(j.result ? { result: j.result } : {}),
      ...(j.extra ? { meta: j.extra } : {}),
    };
  }

  function pickTask(d) {
    const o = d && typeof d === 'object' ? (d.data && typeof d.data === 'object' ? d.data : d) : null;
    const taskId = o && (o.taskId || o.task_id);
    return taskId ? { taskId: String(taskId), taskType: String(o.taskType || o.task_type || '') } : null;
  }

  async function taskStatus(taskId, taskType) {
    const t = await toolCall('get_task_status', { taskId, ...(taskType ? { taskType } : {}) }, { timeoutMs: 10000 });
    if (!t.ok) return t;
    const d = t.data || {};
    return { ok: true, status: Number(d.status), phase: d.phase || '', percent: d.percent ?? null, statusName: d.statusName || '' };
  }

  async function taskResult(taskId, taskType) {
    const t = await toolCall('get_task_result', { taskId, ...(taskType ? { taskType } : {}) }, { timeoutMs: 20000 });
    if (!t.ok) return t;
    const d = t.data || {};
    return { ok: true, status: Number(d.status), result: d.result || d.data || null };
  }

  /* 最小 CSV 解析：只处理逗号分隔、双引号转义、CRLF/LF */
  function parseCsv(text) {
    const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) return { head: [], rows: [] };
    const split = (line) => {
      const out = []; let cur = '', q = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
        else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
      }
      out.push(cur); return out;
    };
    const head = split(lines[0]);
    const rows = lines.slice(1).map((l) => { const c = split(l); const o = {}; head.forEach((h, i) => { o[h] = c[i] ?? ''; }); return o; });
    return { head, rows };
  }

  /* 网格客流汇总：把 100m 网格的 totalCount / 日均 / 24 小时桶加总，回答只说汇总口径 */
  function summarizeTrafficCsv(text) {
    const { rows } = parseCsv(text);
    const num = (v) => Number(String(v).replace(/[",\s]/g, '')) || 0;
    /* totalCount = 网格内常驻+办公人数规模（homeCount+companyCount），不等于日均客流；
       日均看 workdayDailyCount / holidayDailyCount。两者单位不同，不要混说成一个「总客流」。 */
    const out = { grids: rows.length, population: 0, workday_daily: 0, holiday_daily: 0, hours: new Array(24).fill(0) };
    for (const r of rows) {
      out.population += num(r.totalCount);
      out.workday_daily += num(r.workdayDailyCount);
      out.holiday_daily += num(r.holidayDailyCount);
      for (let i = 0; i < 24; i++) out.hours[i] += num(r['h' + i]);
    }
    if (out.grids) {
      let peak = 0;
      for (let i = 1; i < 24; i++) if (out.hours[i] > out.hours[peak]) peak = i;
      out.peak_hour = peak;
      out.peak_value = out.hours[peak];
    }
    return out;
  }

  async function fetchCsvSummary(url) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 20000);
    try {
      const r = await fetch(url, { signal: ac.signal });
      if (!r.ok) return { ok: false, detail: '结果文件下载失败 HTTP ' + r.status };
      const txt = await r.text();
      if (txt.length > 6 * 1024 * 1024) return { ok: false, detail: '结果文件过大，已跳过解析' };
      return { ok: true, ...summarizeTrafficCsv(txt) };
    } catch (e) {
      return { ok: false, detail: e.name === 'AbortError' ? '结果文件下载超时' : e.message };
    } finally { clearTimeout(timer); }
  }

  async function finalizeJob(job) {
    const rs = await taskResult(job.taskId, job.taskType);
    if (!rs.ok) { job.status = 'failed'; job.error = rs.detail || rs.reason || '取结果失败'; return; }
    const r = rs.result || {};
    if (job.kind === 'isochrone') {
      const raw = r.polygon || (Array.isArray(r.polygons) && r.polygons[0]) || '';
      const pts = String(raw || '').split(';').map((s) => s.split(',')).filter((a) => a.length >= 2)
        .map((a) => [Number(a[0]), Number(a[1])]).filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
      if (pts.length < 3) { job.status = 'failed'; job.error = '任务完成但没有返回等时圈边界'; return; }
      job.result = { kind: 'isochrone', points: pts.length, polygon: raw, mode: job.extra.mode, minutes: job.extra.minutes };
      job.status = 'done';
      return;
    }
    if (job.kind === 'traffic') {
      const url = r.downloadUrl || r.download_url || r.url || '';
      if (!url) { job.status = 'failed'; job.error = '任务完成但没有返回结果文件'; return; }
      const sum = await fetchCsvSummary(url);
      if (!sum.ok) { job.status = 'failed'; job.error = sum.detail; return; }
      job.result = { kind: 'traffic', range: job.extra.range || null, ...sum, hours: undefined };
      job.result.hourly_peak = sum.peak_hour ?? null;
      job.result.hours = sum.hours || [];
      if (!sum.grids) { job.status = 'empty'; job.error = '所选日期范围内该区域没有客流网格记录（范围过小或当日数据尚未发布）'; return; }
      job.status = 'done';
      return;
    }
    job.result = { kind: job.kind, raw: r };
    job.status = 'done';
  }

  async function pollJob(job) {
    const deadline = Date.now() + 4 * 60 * 1000;
    let wait = 1500;
    while (Date.now() < deadline && JOBS.has(job.id) && job.status === 'pending') {
      await sleep(wait);
      wait = Math.min(4000, Math.round(wait * 1.25));
      let st;
      try { st = await taskStatus(job.taskId, job.taskType); } catch (e) { job.error = e?.message || String(e); continue; }
      if (!st.ok) {
        job.error = st.detail || st.reason || '状态查询失败';
        if (st.reason === 'invalid_key' || st.reason === 'quota' || st.reason === 'path_missing') { job.status = 'failed'; break; }
        continue;
      }
      job.updated = Date.now();
      job.progress = st.percent ?? job.progress ?? null;
      if (st.status === 2) { await finalizeJob(job); break; }
      if (st.status === 3) { job.status = 'failed'; job.error = st.statusName || '任务失败'; break; }
    }
    if (job.status === 'pending' && Date.now() >= deadline) { job.status = 'failed'; job.error = '任务超过 4 分钟仍未完成'; }
    job.finished = Date.now();
  }

  async function startJob(kind, tool, requestObj, extra = {}) {
    if (!cred && !mock) return unavailable('no_key');
    if (mock) {
      const job = { id: 'qjmock' + Date.now().toString(36), kind, status: 'done', at: Date.now(), updated: Date.now(), finished: Date.now(), extra, result: { kind, mock: true }, error: null };
      JOBS.set(job.id, job);
      return { ok: true, pending: false, job: publicJob(job), mock: true };
    }
    const t = await toolCall(tool, { request: requestObj, requestId: 'locus-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7) }, { timeoutMs: 20000 });
    if (!t.ok) return t;
    const tk = pickTask(t.data);
    if (!tk) return unavailable('upstream', { detail: '提交成功但没拿到 taskId', raw: t.data });
    pruneJobs();
    const job = { id: 'qj' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), kind, taskId: tk.taskId, taskType: tk.taskType, status: 'pending', at: Date.now(), updated: Date.now(), finished: 0, progress: null, extra, result: null, error: null };
    JOBS.set(job.id, job);
    pollJob(job).catch((e) => { job.status = 'failed'; job.error = e?.message || String(e); job.finished = Date.now(); });
    return { ok: true, pending: true, job: publicJob(job) };
  }

  function jobStatus(id) {
    pruneJobs();
    const j = JOBS.get(String(id || ''));
    return j ? publicJob(j) : null;
  }

  function ymd(d) {
    return '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  }

  /* 片区客流（按天）：grid_traffic_stats 网格客流，默认取最近 10 天到前天的已发布业务日。
     不是「此刻实时」——回答里必须写日期范围与「按天」。 */
  async function heat({ center, radius = 500 } = {}) {
    if (!cred && !mock) return unavailable('no_key');
    if (!center) return unavailable('bad_param', { detail: '缺少圆心坐标' });
    const r = Math.max(100, Math.min(10000, Math.round(Number(radius) || 500)));
    const end = new Date(Date.now() - 2 * 86400e3);
    const start = new Date(end.getTime() - 9 * 86400e3);
    const range = [ymd(start), ymd(end)];
    const res = await startJob('traffic', 'grid_traffic_stats', { area: { location: String(center), radius: r }, startTime: range[0], endTime: range[1] }, { center: String(center), radius: r, range });
    if (res.ok) { res.range = range; res.radius_m = r; }
    return res;
  }

  /* 等时圈：isochrone 异步任务，交通方式 2=步行导航 / 3=骑行 / 5=驾车 */
  async function reach({ center, mode = 'walk', minutes = 15, keywords = '' } = {}) {
    if (!cred && !mock) return unavailable('no_key');
    if (!center) return unavailable('bad_param', { detail: '缺少起点坐标' });
    const code = mode === 'bike' ? 3 : (mode === 'drive' ? 5 : 2);
    const mins = Math.max(5, Math.min(60, Math.round(Number(minutes) || 15)));
    const res = await startJob('isochrone', 'isochrone', { location: String(center), travelTimeMinutes: mins, transportModeCode: code, smooth: true }, { center: String(center), mode, minutes: mins, keywords: String(keywords || '') });
    if (res.ok) { res.mode = mode; res.minutes = mins; }
    return res;
  }

  /* 品牌统计：brand_search 拿品牌编码 → poi_brand_stats 在围栏内按品牌计数（同步） */
  async function brands({ names } = {}) {
    if (!cred && !mock) return unavailable('no_key');
    const raw = String(names || '').trim();
    if (!raw) return unavailable('bad_param', { detail: '缺少品牌名称' });
    const t = await toolCall('brand_search', { request: { brandNames: raw.slice(0, 400) }, requestId: 'locus-' + Date.now() }, { timeoutMs: 12000 });
    if (!t.ok) return t;
    const d = t.data || {};
    const groups = Array.isArray(d.result) ? d.result : (Array.isArray(d.records) ? d.records : []);
    const items = [];
    for (const g of groups) {
      for (const rec of (Array.isArray(g.records) ? g.records : [])) {
        const code = rec.brandcode || rec.brandCode || '';
        if (code) items.push({ query: String(g.queryName || ''), code: String(code), name: String(rec.brandname || rec.brandName || '') });
      }
    }
    return { ok: true, items: items.slice(0, 20), as_of: t.as_of, mock };
  }

  async function brandStats({ center, radius = 1000, brandCodes } = {}) {
    if (!cred && !mock) return unavailable('no_key');
    const codes = String(brandCodes || '').trim();
    if (!codes) return unavailable('bad_param', { detail: '缺少品牌编码' });
    if (!center) return unavailable('bad_param', { detail: '缺少圆心坐标' });
    const r = Math.max(100, Math.min(10000, Math.round(Number(radius) || 1000)));
    if (mock) return { ok: true, mock: true, counts: { AL0014850: 2 }, recordCount: 2, radius_m: r };
    const t = await toolCall('poi_brand_stats', { request: { area: { location: String(center), radius: r }, brandCodes: codes }, requestId: 'locus-' + Date.now() }, { timeoutMs: 15000 });
    if (!t.ok) return t;
    const d = t.data || {};
    return { ok: true, counts: d.brandCountMap || d.brand_counts || d.counts || {}, recordCount: d.recordCount ?? null, limit: d.limit ?? null, possiblyTruncated: Boolean(d.possiblyTruncated), radius_m: r, as_of: t.as_of };
  }

  /* 两点路径规划（同步）：origin / destination 必须已是 GCJ-02 的 "lng,lat" */
  async function direction({ mode = 'walking', origin, destination, city } = {}) {
    if (!cred && !mock) return unavailable('no_key');
    if (!origin || !destination) return unavailable('bad_param', { detail: '缺少起点或终点坐标' });
    const m = ['walking', 'driving', 'transit', 'bicycling'].includes(mode) ? mode : 'walking';
    const t = await toolCall('direction', { mode: m, origin: String(origin), destination: String(destination), ...(m === 'transit' && city ? { city } : {}) }, { timeoutMs: 12000 });
    if (!t.ok) return t;
    const d = t.data || {};
    const route = d.route || {};
    const path = (route.paths && route.paths[0]) || null;
    if (!path) return unavailable('upstream', { detail: '路径接口没有返回可用路线', raw: d });
    const steps = (path.steps || []).slice(0, 12).map((s) => ({ instruction: s.instruction || '', distance: Number(s.distance) || 0, duration: Number(s.duration) || 0 }));
    return {
      ok: true, mode: m,
      distance_m: Number(path.distance) || 0,
      duration_s: Number(path.duration) || 0,
      steps_total: (path.steps || []).length,
      steps: steps.slice(0, 6),
      as_of: t.as_of,
    };
  }

  /* 自检：凭证 → MCP 握手 → 真实调用（geo / 500m 统计 / 3km 边界） */
  async function selfcheck({ probe = true, address } = {}) {
    const steps = [];
    const push = (name, ok, detail, extra) => steps.push({ name, ok, detail, ...(extra || {}) });

    push('凭证', Boolean(cred) || mock,
      cred ? '已读到 Key（' + cred.from + '，尾号 ' + cred.key.slice(-4) + '）'
        : (mock ? '示例数据模式：不发真实请求' : '本机没有千舆 Key'));
    if (!cred && !mock) return { ok: false, mock, steps, caps: readCaps().items || [] };

    const tl = await listTools({ timeoutMs: 10000 });
    push('鉴权 + 工具清单', tl.ok, tl.ok
      ? 'MCP 握手成功，服务端暴露 ' + tl.tools.length + ' 个工具'
      : '握手失败：' + tl.reason + (tl.detail ? '（' + tl.detail + '）' : ''), { reason: tl.reason });

    const g = await geo(address || '杭州市西湖区天目山路398号 天目里');
    push('geo 实测', g.ok, g.ok
      ? '地址解析成功：' + g.location.join(', ') + '（' + (g.formatted || '') + '）'
      : 'geo 失败：' + g.reason + (g.detail ? '（' + g.detail + '）' : ''), { reason: g.reason });

    if (probe && g.ok && !mock) {
      const c = g.location;
      const s1 = await poiStats({ center: c, radius: 500, keywords: '咖啡' });
      push('POI 统计实测（500m 咖啡）', s1.ok, s1.ok
        ? '围栏内 ' + s1.total + ' 家 · ' + s1.basis + ' · 半径 ' + s1.radius_m + 'm'
        : '统计失败：' + s1.reason + (s1.detail ? '（' + s1.detail + '）' : ''), { reason: s1.reason, total: s1.total });

      const s2 = await poiStats({ center: c, radius: 3000, keywords: '咖啡' });
      push('范围上限实测（3km 咖啡）', s2.ok, s2.ok
        ? '3km 也能算：' + s2.total + ' 家'
        : '3km 被拒：' + s2.reason + (s2.detail ? '（' + s2.detail + '）' : '') + '——这是千舆的真实边界，不是本机故障',
        { reason: s2.reason, total: s2.total });
    }

    const tools = (readCaps().items || []).map((c) => c.tool);
    return { ok: g.ok && tl.ok, mock, steps, caps: readCaps().items || [], tools_checked: tools };
  }

  return {
    get available() { return Boolean(cred) || mock; },
    get from() { return cred ? cred.from : (mock ? 'mock' : null); },
    get mock() { return mock; },
    get keyTail() { return cred ? cred.key.slice(-4) : null; },
    geo, nearby, nearbyUnion, poiStats, search, heat, reach, selfcheck, resolveCoords,
    brands, brandStats, direction, jobStatus,
    listTools,
    caps: () => readCaps(),
    rpc,
  };
}

/* 演示数据：只在 LOCUS_QIANYU_MOCK=1 时启用，任何出口都带 mock:true。
   存在的意义是让交互能走通、能被截图核对，绝不能被当成真实数据。 */
export function mockData(kind, vars) {
  const r = Number(vars && vars.radius) || 1000;
  if (kind === 'poi_stats') {
    const total = Math.round(20 + r / 40);
    return { total, radius_m: r, basis: 'circle', records: [{ category: 'name_keyword:示例', count: total, items: [] }] };
  }
  return { note: '示例数据' };
}

/* 仅供回归测试：失败归因分类器（纯函数，不外发）。 */
export const __test = { classifyBiz };
