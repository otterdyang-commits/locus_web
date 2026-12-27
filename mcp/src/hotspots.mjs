/**
 * 周边地点热点事件 —— 时间四态判定与分档扫描
 *
 * 为什么单独一个模块：判定规则（时区日界、缺省时长、"很热"门槛）会反复调，
 * 散在宿主里没法单测，宿主一重载就得靠问答去验。这里全是纯函数，守卫直接 import。
 *
 * 四态（用户 2026-12-24 定名）：
 *   now    正在发生      start ≤ now ≤ end
 *   today  今天将要发生  now < start 且 start 落在北京时间同一天
 *   future 未来很热      now < start 且 start 晚于今天（仅 heat≥HOT_MIN 入选）
 *   past   发生过的热点  now > end（仅 heat≥HOT_MIN 入选，"特别热的"才值得回头说）
 *
 * 时间口径：
 *   · 一律按 Asia/Shanghai 自然日切分，不随运行机器时区漂移（用户机器是 +08:00，
 *     但部署可能在 UTC，靠 getDate() 会差 8 小时——这类错在"今天/明天"上最刺眼）。
 *   · 缺 endAt 时给默认窗口：event 2 小时（一场活动的一般时长），fresh 24 小时（新鲜事的新鲜期）。
 *   · heat 为 0–100 热度分，HOT_MIN=80 记「很热」。
 */
export const RING_KM = [1, 3, 5, 10];
export const HOT_MIN = 80;
export const DEFAULT_EVENT_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_FRESH_MS = 24 * 60 * 60 * 1000;
export const PHASE_LABEL = { now: "正在发生", today: "今天将发生", future: "未来很热", past: "已过热事" };

const dayFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});

/** 北京时间自然日，形如 2026-12-24 */
export function shanghaiDay(ms) {
  const p = dayFmt.formatToParts(new Date(ms));
  const g = (t) => p.find((x) => x.type === t).value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}

/** 解析起止；返回毫秒或 null（解析失败按缺字段处理，不抛） */
export function windowOf(item) {
  const s = item?.startAt ? Date.parse(item.startAt) : NaN;
  if (!Number.isFinite(s)) return null;
  const e = item?.endAt ? Date.parse(item.endAt) : NaN;
  if (Number.isFinite(e) && e >= s) return { start: s, end: e };
  return { start: s, end: s + (item.kind === "fresh" ? DEFAULT_FRESH_MS : DEFAULT_EVENT_MS) };
}

/** 时间四态；缺开始时间时：fresh 视为当下持续，event 视为不可判定（null，扫描时丢弃） */
export function phaseOf(item, now = Date.now()) {
  const w = windowOf(item);
  if (!w) return item?.kind === "fresh" ? "now" : null;
  if (now < w.start) return shanghaiDay(w.start) === shanghaiDay(now) ? "today" : "future";
  if (now <= w.end) return "now";
  return "past";
}

export function isHot(item) {
  return Number(item?.heat) >= HOT_MIN;
}

/** 该条目在当前时刻是否进入扫描结果：已过/未来只留很热的；now/today 不限 */
export function isVisible(item, now = Date.now()) {
  const ph = phaseOf(item, now);
  if (!ph) return false;
  if (ph === "past" || ph === "future") return isHot(item);
  return true;
}

/** 球面距离（km），与高德/千舆口径一致即可，只用于分档 */
export function distKm(a, b) {
  const R = 6371.0088;
  const toR = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toR;
  const dLng = (b.lng - a.lng) * toR;
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** 落在哪一档：第一个 ≥ 距离的环，超过最外档返 0（不入选） */
export function ringOf(km) {
  for (const r of RING_KM) if (km <= r) return r;
  return 0;
}

const PHASE_ORDER = { now: 0, today: 1, future: 2, past: 3 };

/**
 * 扫描某一档：返回该环内（上一档 < d ≤ ringKm）可见的热点，按 时段→热度→距离 排序。
 * @param {{items:object[]}} doc   hotspots.json 内容
 * @param {{lat:number,lng:number,ringKm:number,now?:number}} q
 */
export function scanRing(doc, { lat, lng, ringKm, now = Date.now() }) {
  const ring = RING_KM.includes(Number(ringKm)) ? Number(ringKm) : 0;
  if (!ring || !Number.isFinite(lat) || !Number.isFinite(lng)) return [];
  const me = { lat, lng };
  const out = [];
  for (const it of doc?.items ?? []) {
    if (!Number.isFinite(it.lat) || !Number.isFinite(it.lng)) continue;
    const km = distKm(me, it);
    if (ringOf(km) !== ring) continue;
    if (!isVisible(it, now)) continue;
    const phase = phaseOf(it, now);
    out.push({
      id: it.id, title: it.title, kind: it.kind === "fresh" ? "fresh" : "event",
      phase, hot: isHot(it), heat: Number(it.heat) || 0,
      startAt: it.startAt ?? null, endAt: it.endAt ?? null,
      place: it.place ?? "", lng: it.lng, lat: it.lat,
      km: Math.round(km * 10) / 10, ringKm: ring,
      source: it.source ?? null, demo: !!it.demo,
    });
  }
  out.sort((a, b) =>
    (PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase]) || (b.heat - a.heat) || (a.km - b.km));
  return out;
}

/** 整轮概览：每档计数，给前端做"扫完还没扫"的状态条 */
export function ringSummary(doc, { lat, lng, now = Date.now() } = {}) {
  return RING_KM.map((ringKm) => ({
    ringKm,
    count: Number.isFinite(lat) && Number.isFinite(lng) ? scanRing(doc, { lat, lng, ringKm, now }).length : 0,
  }));
}

/**
 * 演示数据按天平移（用户 12-24 后：修「演示库会过期」）。
 * hotspots.json 里的时间写死在 data_as_of 那天，过了 1/5 所有条目都会变成「已过热事」。
 * 做法：仅当整库都是 demo=true 且带 data_as_of 时，把每条 startAt/endAt 整体平移
 * N 天 = 今天(北京时间) − data_as_of，保持时刻与相对分布不变；真实数据不挪。
 * 返回新对象，不改原缓存文档。
 */
function ymdUtc(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(typeof s === "string" ? s : "");
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
}
function shanghaiIso(ms) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 19) + "+08:00";
}
export function rebaseDemo(doc, now = Date.now()) {
  const items = Array.isArray(doc?.items) ? doc.items : [];
  const allDemo = items.length > 0 && items.every((x) => x && x.demo === true);
  const base = ymdUtc(doc?.data_as_of);
  if (!allDemo || !Number.isFinite(base)) return doc;
  const days = Math.round((ymdUtc(shanghaiDay(now)) - base) / 86400000);
  if (!days) return doc;
  const shift = days * 86400000;
  const move = (v) => {
    if (!v) return v;
    const t = Date.parse(v);
    return Number.isFinite(t) ? shanghaiIso(t + shift) : v;
  };
  return {
    ...doc,
    data_as_of: shanghaiDay(now),
    items: items.map((x) => {
      const o = { ...x };
      if (o.startAt) o.startAt = move(o.startAt);
      if (o.endAt) o.endAt = move(o.endAt);
      return o;
    }),
  };
}

export const __test = { shanghaiDay, windowOf, phaseOf, isHot, isVisible, ringOf, PHASE_ORDER, ymdUtc, shanghaiIso };
