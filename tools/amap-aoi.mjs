/* 高德 AOI 内的 POI 总量（对话抬头那个「多少 POI」）
 *
 * 为什么要单独走代理，而不是页面里直接 REST：
 *   页面里存的是「Web端(JS API)」Key，它加载地图脚本，但调 restapi.amap.com
 *   一律 INVALID_USER_KEY —— 两类 Key 不通用。计数必须换成「Web服务」Key，
 *   而这把 Key 不该进浏览器（会随页面分享泄漏，也没必要让用户在本机浏览器里存两份）。
 *
 * 口径（写死在这里，不随调用方漂）：
 *   - 给 ring（区块多边形）→ place/polygon，数"这块面里的"；
 *   - 只给 center/radius → place/around，数"这个圈里的"。
 *     高德不提供 AOI 边界查询，没边界的场所（如天目里）只能用圈近似，数字会略偏高。
 *   - 只传 types（一级分类并集），不传 keywords：
 *     带关键词数的是"名字里含这几个字"的一小撮，不是这片地方的全量。
 *
 * Key 来源（就近优先）：
 *   1. 环境变量 AMAP_WEB_KEY
 *   2. ~/.workbuddy/locus-proxy.json 的 amapWebKey
 * 没有 Key 就返回 null，前端整段不渲染——绝不给 0 或估算值。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* 高德一级分类并集：不传关键词，靠类型框住"所有类别的 POI" */
const POI_TYPES = [
  '010000', '020000', '030000', '040000', '050000', '060000', '070000',
  '080000', '090000', '100000', '110000', '120000', '130000', '140000',
  '150000', '160000', '170000', '180000', '190000', '200000', '220000',
].join('|');

const TTL = 24 * 3600 * 1000;   // POI 总量变化很慢，一天足够
const CACHE = new Map();        // key -> { count, mode, at }
const CACHE_CAP = 200;          // 代理是常驻的，不清表就会一直攒

const CONF_PATH = path.join(os.homedir(), '.workbuddy', 'locus-proxy.json');

export function readAmapKey() {
  if (process.env.AMAP_WEB_KEY) return { key: process.env.AMAP_WEB_KEY, from: 'env' };
  try {
    const c = JSON.parse(fs.readFileSync(CONF_PATH, 'utf8'));
    if (c.amapWebKey) return { key: c.amapWebKey, from: 'locus-proxy.json' };
  } catch (e) { /* 没这个文件很正常 */ }
  return null;
}

/* 从设置面板存 Key：写进本机配置，权限 600。
   只认 16–64 位字母数字（高德 Key 是 32 位十六进制），挡住把整段文档粘进来的手误。 */
export function saveAmapKey(input) {
  const key = String(input == null ? '' : input).trim();
  if (!/^[0-9a-zA-Z]{16,64}$/.test(key)) return { ok: false, reason: 'bad_format' };
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(CONF_PATH, 'utf8')) || {}; } catch (e) { cur = {}; }
  if (typeof cur !== 'object' || Array.isArray(cur)) cur = {};
  cur.amapWebKey = key;
  try {
    fs.mkdirSync(path.dirname(CONF_PATH), { recursive: true });
    fs.writeFileSync(CONF_PATH, JSON.stringify(cur, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(CONF_PATH, 0o600); } catch (e) {}
  } catch (e) {
    return { ok: false, reason: 'write_failed', detail: e.message };
  }
  return { ok: true, path: CONF_PATH };
}

/* 撤回：只删自己那一笔，配置文件里别的东西（模型凭证之类）不能跟着没了 */
export function clearAmapKey() {
  try {
    const cur = JSON.parse(fs.readFileSync(CONF_PATH, 'utf8')) || {};
    if (cur && typeof cur === 'object' && 'amapWebKey' in cur) {
      delete cur.amapWebKey;
      fs.writeFileSync(CONF_PATH, JSON.stringify(cur, null, 2) + '\n', { mode: 0o600 });
    }
    return { ok: true };
  } catch (e) {
    return { ok: true };
  }
}

function cacheKeyOf(body) {
  const ring = Array.isArray(body.ring) ? body.ring : null;
  if (ring && ring.length >= 3) {
    /* 取首尾与质心做指纹：同一块面重复问不该重复打高德 */
    const mid = ring[Math.floor(ring.length / 2)];
    return 'r:' + ring.length + ':' + ring[0].join(',') + ':' + mid.join(',');
  }
  if (Array.isArray(body.center) && body.center.length === 2) {
    return 'c:' + Number(body.center[0]).toFixed(4) + ',' + Number(body.center[1]).toFixed(4)
      + '@' + Math.round(Number(body.radius) || 300);
  }
  return '';
}

export function createAoiCounter({ key, timeoutMs = 6000 } = {}) {
  const cred = key ? { key, from: 'passed' } : readAmapKey();

  async function call(apiPath, params) {
    const u = new URL('https://restapi.amap.com/' + apiPath);
    u.searchParams.set('key', cred.key);
    u.searchParams.set('types', POI_TYPES);
    /* offset=1：只要总数，不要那一条 poi —— 省流量也省解析 */
    u.searchParams.set('offset', '1');
    u.searchParams.set('page', '1');
    u.searchParams.set('extensions', 'base');
    for (const k of Object.keys(params || {})) u.searchParams.set(k, params[k]);

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(u.toString(), { signal: ac.signal });
      if (!r.ok) return { n: null, info: 'HTTP_' + r.status };
      const j = await r.json();
      /* 失败原因要带出来：Key 类型不对和「网络抖了一下」是两件事，
         都压成一句 upstream_failed，用户只能猜。 */
      if (!j || String(j.status) !== '1') return { n: null, info: (j && (j.info || j.infocode)) || 'UNKNOWN' };
      const n = parseInt(j.count, 10);
      return { n: Number.isFinite(n) && n > 0 ? n : null, info: 'OK' };
    } catch (e) {
      return { n: null, info: e && e.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK' };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    available: Boolean(cred),
    from: cred ? cred.from : null,

    async count(body = {}) {
      if (!cred) return { ok: false, reason: 'no_key' };
      const ck = cacheKeyOf(body);
      if (!ck) return { ok: false, reason: 'no_area' };

      const hit = CACHE.get(ck);
      if (hit && Date.now() - hit.at < TTL) return { ok: true, ...hit, cached: true };

      const ring = Array.isArray(body.ring) ? body.ring : null;
      let count = null;
      let mode = 'circle';
      let info = null;

      if (ring && ring.length >= 3) {
        const poly = ring.map((p) => p[0] + ',' + p[1]).join(';');
        const got = await call('v3/place/polygon', { polygon: poly });
        info = got.info;
        if (got.n) { count = got.n; mode = 'polygon'; }
      }
      if (!count && Array.isArray(body.center) && body.center.length === 2) {
        const radius = Math.min(50000, Math.round(Number(body.radius) || 300));
        const got = await call('v3/place/around', {
          location: body.center[0] + ',' + body.center[1],
          radius: String(radius),
        });
        /* 面那次已经说明 Key 不行的话，别被后面圈的 OK 覆盖成正常 */
        if (!info || info === 'OK' || info === 'UNKNOWN') info = got.info;
        if (got.n) { count = got.n; mode = 'circle'; }
      }
      if (!count) {
        const t = String(info || '');
        const badKey = /INVALID_USER_KEY|INVALID_USER_SCODE|USER_KEY|SERVICE_NOT_AVAILABLE|INVALID_USER_DOMAIN|INVALID_USER_IP/i.test(t);
        const quota = /OVER_LIMIT|DAILY_QUERY/i.test(t);
        return { ok: false, reason: badKey ? 'invalid_key' : quota ? 'quota' : 'upstream_failed', info: info || null };
      }

      const out = { count, mode, at: Date.now() };
      /* 先清过期的，仍满就丢最早那条：这是个常驻进程，表不封顶就是慢性泄漏 */
      if (!CACHE.has(ck) && CACHE.size >= CACHE_CAP) {
        for (const [k, v] of CACHE) if (!v || Date.now() - v.at >= TTL) CACHE.delete(k);
        if (CACHE.size >= CACHE_CAP) CACHE.delete(CACHE.keys().next().value);
      }
      CACHE.set(ck, out);
      return { ok: true, ...out };
    },

    stats() {
      return { available: Boolean(cred), from: cred ? cred.from : null, cached: CACHE.size };
    },
  };
}
