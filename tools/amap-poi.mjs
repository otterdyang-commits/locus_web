/* 高德 POI 收录计数：千舆实测额度不可用时的兜底口径。
 *
 * 为什么放在代理/宿主侧，而不是页面：
 *   页面里只有「Web端(JS API)」Key，直接调 restapi 会被拒（USERKEY_PLAT_NOMATCH）；
 *   但带上 platform=JS / s=rsv3 与安全密钥 jscode 走服务端就能通，且 Key 不进浏览器。
 *
 * 口径写死，不随调用方漂：
 *   - 数字是高德地图 POI 收录数量（按关键词检索命中），不是千舆实测，也不是工商登记的营业店铺数；
 *   - 给 polygon → place/polygon（面内）；只给 center + radius → place/around（圈内，半径夹在 100–50000 米）；
 *   - keywords 可为单个词（返回 count + 前几条店名）或一组业态词（逐个计数，返回分项；各项可能重叠，不相加当总数）；
 *   - 失败一律 { ok:false, reason }，绝不给估算值；
 *   - 同口径结果缓存 10 分钟，避免连续追问反复打上游。
 *
 * 开关：只有 LOCUS_AMAP_FALLBACK=1 时 llm-proxy 才会创建并使用它；没开时行为与原来完全一致。
 */

const BASE = 'https://restapi.amap.com/v3/place/';
const TTL = 10 * 60 * 1000;
const CACHE_CAP = 200;

export function createAmapPoi({ key = '', jscode = '', timeoutMs = 8000 } = {}) {
  const credOk = Boolean(String(key).trim() && String(jscode).trim());
  const cache = new Map();
  const cacheGet = (k) => {
    const h = cache.get(k);
    if (!h) return null;
    if (Date.now() - h.at >= TTL) { cache.delete(k); return null; }
    return h.v;
  };
  const cacheSet = (k, v) => {
    if (cache.size >= CACHE_CAP) cache.delete(cache.keys().next().value);
    cache.set(k, { at: Date.now(), v });
  };

  async function call(apiPath, params) {
    const u = new URL(BASE + apiPath);
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    }
    u.searchParams.set('key', key);
    u.searchParams.set('jscode', jscode);
    u.searchParams.set('platform', 'JS');
    u.searchParams.set('s', 'rsv3');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(u.toString(), { signal: ac.signal });
      if (!r.ok) return { ok: false, reason: 'http_' + r.status };
      const j = await r.json();
      if (!j || String(j.status) !== '1') {
        const info = String((j && (j.info || j.infocode)) || '');
        return { ok: false, reason: /INVALID|USERKEY|SCODE|KEY/i.test(info) ? 'key' : 'upstream' };
      }
      const list = Array.isArray(j.pois) ? j.pois : [];
      const n = /^\d+$/.test(String(j.count)) ? Number(j.count) : list.length;
      const names = list.slice(0, 8)
        .map((p) => String((p && p.name) || '').slice(0, 60))
        .filter(Boolean);
      return { ok: true, count: n, names };
    } catch (e) {
      return { ok: false, reason: e && e.name === 'AbortError' ? 'timeout' : 'network' };
    } finally {
      clearTimeout(timer);
    }
  }

  function areaOf({ center, radius, polygon }) {
    const poly = String(polygon || '').trim();
    if (poly) {
      /* 千舆/宿主的多边形串是 "lng,lat;lng,lat;…"，高德 place/polygon 要竖线分隔 */
      return { path: 'polygon', params: { polygon: poly.split(';').join('|'), page: 1, extensions: 'base' } };
    }
    /* 宿主传进来的圆心可能是数组，也可能是 "lng,lat" 字符串（两种都认） */
    let lng = NaN;
    let lat = NaN;
    if (Array.isArray(center) && center.length >= 2) {
      lng = Number(center[0]);
      lat = Number(center[1]);
    } else if (typeof center === 'string' && center.includes(',')) {
      const parts = center.split(',');
      lng = Number(parts[0]);
      lat = Number(parts[1]);
    }
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
    const r = Math.max(100, Math.min(50000, Math.round(Number(radius) || 1000)));
    return {
      path: 'around',
      params: { location: lng.toFixed(6) + ',' + lat.toFixed(6), radius: r, page: 1, extensions: 'base' },
    };
  }

  async function one(area, kw) {
    const ck = area.path + '|' + JSON.stringify(area.params) + '|' + (kw || '');
    const hit = cacheGet(ck);
    if (hit) return { ...hit, cached: true };
    const params = { ...area.params, offset: kw ? 8 : 1 };
    if (kw) params.keywords = kw;
    const r = await call(area.path, params);
    if (!r.ok) return r;
    const v = { ok: true, count: r.count, names: r.names };
    cacheSet(ck, v);
    return v;
  }

  return {
    available: credOk,

    /* countNearby({ center, radius, polygon, keywords }) → { ok, count, items } 或 { ok, sum, categories } */
    async countNearby({ center, radius, polygon, keywords } = {}) {
      if (!credOk) return { ok: false, reason: 'no_key' };
      const area = areaOf({ center, radius, polygon });
      if (!area) return { ok: false, reason: 'bad_param' };
      const list = Array.isArray(keywords)
        ? keywords.map((s) => String(s || '').trim()).filter(Boolean)
        : [String(keywords || '').trim()];

      if (list.length <= 1) {
        const r = await one(area, list[0] || '');
        if (!r.ok) return r;
        return { ok: true, count: r.count, items: r.names, ...(r.cached ? { cached: true } : {}) };
      }

      /* 业态篮子：4 路并发逐个词计数；单项失败不拖垮整体，但全失败就如实报错 */
      const categories = [];
      let sum = 0;
      let cachedAll = true;
      for (let i = 0; i < list.length; i += 4) {
        const batch = list.slice(i, i + 4);
        const rs = await Promise.all(batch.map((kw) => one(area, kw)));
        rs.forEach((r, j) => {
          if (r.ok) {
            categories.push({ name: batch[j], count: r.count });
            sum += r.count;
            if (!r.cached) cachedAll = false;
          } else {
            cachedAll = false;
          }
        });
      }
      if (!categories.length) return { ok: false, reason: 'upstream' };
      return { ok: true, sum, categories, items: [], ...(cachedAll ? { cached: true } : {}) };
    },
  };
}
