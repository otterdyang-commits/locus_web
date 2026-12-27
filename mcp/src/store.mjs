import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/* 数据目录可换，方便先在副本上预演（和 import-knowledge 的 --data、apply-coords 的 --venue
   同一思路）。不设 YUQUAN_DATA_DIR 时行为与改动前完全一致。 */
const DATA_DIR = process.env.YUQUAN_DATA_DIR
  ? resolve(process.env.YUQUAN_DATA_DIR)
  : join(ROOT, "data");

const CAMPUS_LABEL = {
  yuquan: "玉泉校区",
  zijingang: "紫金港校区",
  xixi: "西溪校区",
  huajiachi: "华家池校区",
  zhijiang: "之江校区",
  haining: "海宁校区",
  zhoushan: "舟山校区",
  off_campus: "校外场地",
};

let cache = null;

/**
 * 清空进程内缓存，下次 load() 重新读盘。
 * 两处需要它：MCP 子进程被重建时（子进程自己退出即失效）、
 * 以及 **宿主进程**（agent-host 也会 load()，用于作用域判定和路由词表）——
 * 宿主不重启的话，它手里的点位别名、作用域、功能词会一直停在旧数据上。
 */
export function resetCache() {
  cache = null;
}


function readJson(name) {
  return JSON.parse(readFileSync(join(DATA_DIR, name), "utf8"));
}

export function load() {
  if (cache) return cache;

  const orgs = readJson("org.json");
  const venues = readJson("venue.json");
  const events = readJson("event.json");
  const zones = readJson("zone.json");

  const orgById = new Map(orgs.items.map((o) => [o.id, o]));
  const venueById = new Map(venues.items.map((v) => [v.id, v]));
  const zoneById = new Map(zones.items.map((z) => [z.id, z]));

  const venueIndex = new Map();
  for (const v of venues.items) {
    for (const key of [v.id, v.name, ...(v.aliases ?? [])]) {
      const k = normalizeName(key);
      if (k && !venueIndex.has(k)) venueIndex.set(k, v.id);
    }
  }

  /* 作用域名字索引：id / name / alias 都能命中，和场地一样不维护第二份词表。
     注意这里用 normalizeKey 而不是 normalizeName——后者会剥掉「浙江大学」「玉泉校区」
     这类前缀，而作用域名本身就是这些前缀，剥完就变成空串了。 */
  const zoneIndex = new Map();
  for (const z of zones.items) {
    for (const key of [z.id, z.name, ...(z.aliases ?? [])]) {
      const k = normalizeKey(key);
      if (k && !zoneIndex.has(k)) zoneIndex.set(k, z.id);
    }
  }

  /* 归属聚合（真相源是 venue.zone_ids 与 event.campus，不在 zone.json 里重复写）：
     - 场地：自身 zone_ids + 子作用域的场地（只汇总一层，够用不递归）
     - 活动：按 zone.campus 匹配 event.campus，再做子作用域汇总 */
  const childZones = new Map();
  for (const z of zones.items) {
    if (!z.parent_id) continue;
    if (!childZones.has(z.parent_id)) childZones.set(z.parent_id, []);
    childZones.get(z.parent_id).push(z.id);
  }

  const zoneScope = new Map(); // zoneId -> { zone, venueIds:Set, campuses:Set }
  const build = (z, depth = 0) => {
    const cached = zoneScope.get(z.id);
    if (cached) return cached;

    const venueIds = new Set();
    const campuses = new Set();

    for (const v of venues.items) {
      if ((v.zone_ids ?? []).includes(z.id)) venueIds.add(v.id);
    }
    if (z.campus) campuses.add(z.campus);

    if (depth < 3) {
      for (const cid of childZones.get(z.id) ?? []) {
        const child = zoneById.get(cid);
        if (!child) continue;
        const sub = build(child, depth + 1);
        for (const v of sub.venueIds) venueIds.add(v);
        for (const c of sub.campuses) campuses.add(c);
      }
    }

    const scope = { zone: z, venueIds, campuses };
    zoneScope.set(z.id, scope);
    return scope;
  };
  for (const z of zones.items) build(z);

  const dataAsOf = [orgs.data_as_of, venues.data_as_of, events.data_as_of, zones.data_as_of]
    .filter(Boolean)
    .sort()
    .at(-1);

  /* 分表截止日：全库取最大值只是"最近一次有人动过库"的信号，不能当某张表的覆盖边界。
     实测风险：venue 更新到 12-15、event 还停在 11-27，活动回答却报 data_as_of=12-15，
     等于用最新的日期给最旧的数据背书——问"这周有什么活动"时模型会说"数据截止 12-15，
     本周应已覆盖"，把接入时间差说成了真实空集。活动检索必须用 eventsAsOf 自证。 */
  const byTableAsOf = {
    venue: venues.data_as_of ?? null,
    event: events.data_as_of ?? null,
    org: orgs.data_as_of ?? null,
    zone: zones.data_as_of ?? null,
  };

  cache = {
    orgs: orgs.items,
    venues: venues.items,
    events: events.items,
    zones: zones.items,
    orgById,
    venueById,
    zoneById,
    venueIndex,
    zoneIndex,
    zoneScope,
    dataAsOf,
    byTableAsOf,
    campusLabel: CAMPUS_LABEL,
  };
  return cache;
}

/**
 * 名称归一化：去掉校区前缀、括号注释、空白，全角转半角，英文小写。
 * 目的是让「浙江大学玉泉校区永谦学生活动中心」和「永谦」落到同一个 key。
 */
export function normalizeName(input) {
  if (!input || typeof input !== "string") return "";
  let s = input.normalize("NFKC");
  s = s.replace(/\([^)]*\)/g, "").replace(/（[^）]*）/g, "");
  s = s.replace(/\s+/g, "");
  s = s.replace(/^(浙江大学|浙大)?(玉泉校区|紫金港校区|西溪校区|华家池校区|之江校区)?/u, "");
  s = s.replace(/^(玉泉|紫金港|西溪|华家池|之江)/u, "");
  return s.toLowerCase();
}

/**
 * 轻度归一化：只做全角转半角、去括号注释、去空白、小写，**不剥地名前缀**。
 * 用于作用域名（「浙江大学玉泉校区」本身就是完整名字，剥前缀会变空串）。
 */
export function normalizeKey(input) {
  if (!input || typeof input !== "string") return "";
  let s = input.normalize("NFKC");
  s = s.replace(/\([^)]*\)/g, "").replace(/（[^）]*）/g, "");
  s = s.replace(/\s+/g, "");
  return s.toLowerCase();
}

/**
 * 模糊解析地点名 → venue 实体。
 * 返回 { matched, confidence, venue, candidates }，confidence ∈ exact | contains | fuzzy | none
 */
export function resolveVenue(input) {
  const { venues, venueIndex } = load();
  if (!input || typeof input !== "string") {
    return { matched: false, confidence: "none", venue: null, candidates: [] };
  }

  const raw = input.normalize("NFKC").trim();
  const key = normalizeName(raw);

  if (venueIndex.has(raw)) {
    const v = venueIndex.get(raw);
    return { matched: true, confidence: "exact", venue: findVenue(v), candidates: [] };
  }
  if (venueIndex.has(key)) {
    const v = venueIndex.get(key);
    return { matched: true, confidence: "exact", venue: findVenue(v), candidates: [] };
  }

  const scored = [];
  for (const v of venues) {
    const names = [v.name, ...(v.aliases ?? [])].map(normalizeName).filter(Boolean);
    let score = 0;
    for (const n of names) {
      if (!n || !key) continue;
      if (n.includes(key) || key.includes(n)) {
        score = Math.max(score, Math.min(n.length, key.length) / Math.max(n.length, key.length));
      } else {
        const common = longestCommonSubstring(n, key);
        if (common >= 2) score = Math.max(score, (common / Math.max(n.length, key.length)) * 0.6);
      }
    }
    if (score > 0) scored.push({ venue: v, score: Math.round(score * 100) / 100 });
  }

  scored.sort((a, b) => b.score - a.score);

  if (scored.length && scored[0].score >= 0.45) {
    return {
      matched: true,
      confidence: "contains",
      venue: scored[0].venue,
      candidates: scored.slice(1, 4).map((s) => s.venue),
    };
  }
  if (scored.length) {
    return {
      matched: false,
      confidence: "fuzzy",
      venue: null,
      candidates: scored.slice(0, 3).map((s) => s.venue),
    };
  }
  return { matched: false, confidence: "none", venue: null, candidates: [] };
}

function longestCommonSubstring(a, b) {
  if (!a || !b) return 0;
  let best = 0;
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      if (a[i - 1] === b[j - 1]) {
        prev[j] = diagonal + 1;
        if (prev[j] > best) best = prev[j];
      } else {
        prev[j] = 0;
      }
      diagonal = tmp;
    }
  }
  return best;
}

export function findVenue(id) {
  return load().venueById.get(id) ?? null;
}

export function findZone(id) {
  return load().zoneById.get(id) ?? null;
}

/**
 * 解析用户选中的作用域（zone id / 全名 / 简称）。
 * 多个候选命中时取「名字最长」的那个——更具体优先，
 * 例如「浙江大学玉泉」应落到玉泉校区而不是浙江大学。
 */
export function resolveZone(input) {
  const { zones, zoneIndex, zoneById } = load();
  if (!input || typeof input !== "string") {
    return { matched: false, confidence: "none", zone: null, candidates: [] };
  }
  const raw = input.normalize("NFKC").trim();
  const key = normalizeKey(raw);

  if (zoneById.has(raw)) {
    return { matched: true, confidence: "exact", zone: zoneById.get(raw), candidates: [] };
  }
  if (zoneIndex.has(key)) {
    return { matched: true, confidence: "exact", zone: zoneById.get(zoneIndex.get(key)), candidates: [] };
  }

  const hits = zones.filter((z) => {
    const names = [z.id, z.name, ...(z.aliases ?? [])].map(normalizeKey).filter(Boolean);
    return names.some((n) => n.includes(key) || key.includes(n));
  });

  if (hits.length) {
    hits.sort((a, b) => String(b.name).length - String(a.name).length);
    return {
      matched: true,
      confidence: "contains",
      zone: hits[0],
      candidates: hits.slice(1, 4),
    };
  }
  return { matched: false, confidence: "none", zone: null, candidates: [] };
}

/** 作用域内的场地 id 集合与校区集合（已含子作用域汇总） */
export function zoneScopeOf(zoneId) {
  return load().zoneScope.get(zoneId) ?? null;
}

/** 到圆心的大圆距离（米）。只做粗归校区用，不做距离播报 */
function metersBetween(a, b) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** 本校存在、但本库尚无数据的校区。命中即判为范围外，避免被"浙江大学"前缀吞成全校 */
const UNCOLLECTED_CAMPUS = ["西溪", "华家池", "之江", "海宁", "舟山", "国际联合学院"];

/** 名称里出现的已收录校区词（长词优先：「紫金港校区」先于「紫金港」） */
function campusWordIn(name, zones) {
  const words = [];
  for (const z of zones) {
    if (!z.campus) continue;
    const label = CAMPUS_LABEL[z.campus] ?? "";
    if (!label) continue;
    for (const w of [label, label.replace(/校区$/, "")]) {
      if (w && w.length >= 2) words.push([w, z]);
    }
  }
  words.sort((a, b) => b[0].length - a[0].length);
  const hit = words.find(([w]) => name.includes(w));
  return hit ? hit[1] : null;
}

/**
 * 把「用户在地图上选中的地点」判定到一个作用域。
 * 这是前端的 scope 从哪来的唯一入口——不由模型决定，也不跟视野 bbox 走。
 *
 * 判定优先级（越靠前越可信）：
 *   venue          选中的正是本库已收录点位（点地图上的标记）
 *   exact/contains 名称命中作用域名或别名（"浙江大学紫金港校区"）
 *   approx_circle  落在作用域近似圆心+半径内（未收录的普通 POI，如玉泉里的第七教学楼）
 *   unknown_campus 名称里带本校其它校区（西溪/华家池/之江…）但该校区未收录
 *   outside        以上都不成立 → 落到 z_outside，所有查询返回 0 条
 */
export function zoneForPlace(input = {}) {
  const { name = "", lng = null, lat = null } = input;
  const { zones, zoneById } = load();

  if (name && typeof name === "string") {
    /* 名称里显式写了校区，就以校区为准。
       反例（实测）：高德 POI「浙江大学紫金港校区第一教学楼」会被场地别名
       「第一教学楼」吃到玉泉的 v_yq_j1；校区词优先级高于场地别名才判得对。 */
    const campusHit = campusWordIn(name, zones);
    if (campusHit) {
      return {
        zone: campusHit,
        confidence: "campus_word",
        reason: `名称里写着「${campusHit.name}」`,
      };
    }

    /* 本校但未收录的校区：不能因为名字里有「浙江大学」就笼统落到全校，
       否则选西溪会被当成全校、拿玉泉的信息回答。 */
    const other = UNCOLLECTED_CAMPUS.find((w) => name.includes(w));
    if (other) {
      return {
        zone: zoneById.get("z_outside") ?? null,
        confidence: "unknown_campus",
        reason: `「${other}」尚未收录，当前只收录玉泉校区的点位`,
      };
    }

    /* 只认 exact：模糊命中会把「紫金港第一教学楼」认成玉泉的「第一教学大楼」，
       名字差一个字，校区就错了。宁可不认，交给后面的规则。 */
    const v = resolveVenue(name);
    if (v.matched && v.confidence === "exact" && v.venue) {
      const zid = (v.venue.zone_ids ?? [])[0];
      const zone = zid ? zoneById.get(zid) : null;
      if (zone) {
        return {
          zone,
          confidence: "venue",
          reason: `选中的「${v.venue.name}」是本库已收录点位`,
        };
      }
    }

    const z = resolveZone(name);
    if (z.matched && z.zone && z.zone.type !== "negative") {
      return {
        zone: z.zone,
        confidence: z.confidence,
        reason: `名称命中「${z.zone.name}」`,
      };
    }
  }

  const pt = toPoint(lng, lat);
  if (pt) {
    /* 多边形优先于圆：环是有意描出来的轮廓，能表达校区真实形状；
       圆只是历史兜底。两者都命中时，取包围盒更小的那个——
       大区（z_zju）若给了近似轮廓，不能把校区里的点吃掉。 */
    let polyHit = null;
    for (const z of zones) {
      const ring = ringOf(z.boundary);
      if (!ring || !pointInRing(pt, ring)) continue;
      const area = ringArea(ring);
      if (!polyHit || area < polyHit.area) polyHit = { zone: z, area };
    }
    if (polyHit) {
      return {
        zone: polyHit.zone,
        confidence: "polygon",
        reason: `落点在「${polyHit.zone.name}」的轮廓范围内`,
      };
    }

    /* 轮廓外但贴着边界：校门、门卫室、沿路中心线画出来的环都会出现这种情况。
       既不静默吞进来（那是把"区域"做回近似），也不一口判到校外——
       给一个明说"可能不准"的归属，让上层自己决定要不要追问。 */
    let edgeHit = null;
    for (const z of zones) {
      const ring = ringOf(z.boundary);
      if (!ring) continue;
      const d = distToRingM(pt, ring);
      if (d <= EDGE_TOLERANCE_M && (!edgeHit || d < edgeHit.d)) edgeHit = { zone: z, d };
    }
    if (edgeHit) {
      return {
        zone: edgeHit.zone,
        confidence: "polygon_edge",
        reason: `落点在「${edgeHit.zone.name}」轮廓外侧约 ${Math.round(edgeHit.d)} 米，紧贴边界，归属可能不准`,
      };
    }

    /* 圆兜底只服务于还没有轮廓的 zone。一旦某个 zone 有了实测环，环就是权威；
       再让圆把轮廓外的点拉进来，等于用近似覆盖精确——实测玉古路东侧 200 米处
       就曾被 1000 米圆判成玉泉，这正是"区域不对"的来源。 */
    let best = null;
    for (const z of zones) {
      if (ringOf(z.boundary)) continue;
      const c = z.boundary?.center;
      const r = Number(z.boundary?.radius_m);
      if (!Array.isArray(c) || c.length !== 2 || !(r > 0)) continue;
      const d = metersBetween(c, pt);
      if (d <= r && (!best || d < best.d)) best = { zone: z, d };
    }
    if (best) {
      return {
        zone: best.zone,
        confidence: "approx_circle",
        reason: `距「${best.zone.name}」估计圆心约 ${Math.round(best.d)} 米（圆心为估计值）`,
      };
    }
  }

  const outside = zoneById.get("z_outside") ?? null;
  return {
    zone: outside,
    confidence: "outside",
    reason: name
      ? `「${name}」不在本库收录的点位与校区里`
      : "没有可判定的地点信息",
  };
}

function toPoint(lng, lat) {
  const x = Number(lng);
  const y = Number(lat);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (Math.abs(x) > 180 || Math.abs(y) > 90) return null;
  return [x, y];
}

/**
 * 取 zone.boundary 里的环，非法就返回 null。
 * 校验放在这里而不是数据里，是因为环以后可能来自高德圈选工具的手工导出，
 * 多一个点、少一个点、写成字符串数字都会发生；脏环不能静默参与判定。
 */
function ringOf(boundary) {
  const ring = boundary?.ring;
  if (!Array.isArray(ring) || ring.length < 3) return null;
  const out = [];
  for (const p of ring) {
    const pt = toPoint(p?.[0], p?.[1]);
    if (!pt) return null;
    out.push(pt);
  }
  return out;
}

/* 射线法（ray casting）：从点向右引水平射线，数穿过的边，奇数即在内部。
   选它而不是绕数法，是因为环由人工勾画，会有轻微自交；射线法在这种环上更保守。 */
function pointInRing(pt, ring) {
  const [x, y] = pt;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/* 只要"谁比谁小"，不需要真实面积，所以直接用度²，不做投影换算。 */
function ringArea(ring) {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    s += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return Math.abs(s / 2);
}

/* 轮廓外的容差（米）：环是贴着道路中心线画的，校门、门卫室、路边设施
   会落在环外十几米。60 米约等于一个街区口的宽度，再大就会把对街判进来。 */
const EDGE_TOLERANCE_M = 60;

/* 点到环的最短距离（米）。平面近似——在该点纬度把经度按 cos 缩放，
   只用于"是否贴着边界"这类米级判断，不用于距离播报。 */
function distToRingM(pt, ring) {
  const kx = 111320 * Math.cos((pt[1] * Math.PI) / 180);
  const ky = 110540;
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const ax = (ring[j][0] - pt[0]) * kx;
    const ay = (ring[j][1] - pt[1]) * ky;
    const bx = (ring[i][0] - pt[0]) * kx;
    const by = (ring[i][1] - pt[1]) * ky;
    const vx = bx - ax;
    const vy = by - ay;
    const len2 = vx * vx + vy * vy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * vx + ay * vy) / len2)) : 0;
    const d = Math.hypot(ax + t * vx, ay + t * vy);
    if (d < best) best = d;
  }
  return best;
}

export function findOrg(id) {
  return load().orgById.get(id) ?? null;
}

export function campusLabel(code) {
  return load().campusLabel[code] ?? code ?? "未知校区";
}

export { CAMPUS_LABEL };
