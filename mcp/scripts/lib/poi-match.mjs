/**
 * POI 名称匹配 · 共用实现
 *
 * 为什么抽出来：坐标回填（apply-coords）和知识入库（import-knowledge）都要回答
 * 同一个问题——「这个 POI 名指的是不是这栋楼」。这份逻辑有实测出来的边界
 * （见下），两边各写一遍就会漂移，改了一处忘另一处。
 *
 * 核心事实：高德 PlaceSearch 永远返回「名字最像的」，从不报错。实测踩过三次：
 *   · 第一教学大楼 → 浙江大学附属中学玉泉校区求是楼（更小）
 *   · 曹光彪大楼   → 浙江大学玉泉校区软件楼          （无关）
 *   · 第一教学大楼 → 浙江大学(玉泉校区)              （更大，整片校区）
 * 三者坐标都合法、都在圈内，只能靠名字拦。
 */

const LOC_WORDS = [
  "浙江大学", "浙大", "玉泉校区", "紫金港校区", "西溪校区", "华家池校区", "之江校区",
  "玉泉", "紫金港", "西溪", "华家池", "之江", "校区",
];

const GENERIC = [
  "学生活动中心", "活动中心", "教学大楼", "第一教学楼", "科学馆", "图书馆",
  "体育馆", "田径场", "游泳池", "室外", "学生", "大楼", "中心", "馆", "楼", "场", "池",
];

/** 两点间大圆距离（米） */
export function meters(a, b) {
  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b[1] - a[1]);
  const dLng = rad(b[0] - a[0]);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** 名字片段集合：全名 + 别名 + 去掉位置词/通用词后剩下的「特征字」 */
export function tokensOf(venue) {
  const out = new Set();
  const push = (t) => {
    const x = String(t || "").replace(/\s+/g, "");
    if (x.length >= 2) out.add(x);
  };
  push(venue.name);
  (venue.aliases ?? []).forEach(push);

  let core = String(venue.name || "");
  for (const w of LOC_WORDS) core = core.split(w).join("");
  for (const g of GENERIC) core = core.split(g).join("");
  push(core);
  return [...out];
}

/**
 * 第一路：POI 名里含任一名字片段即算同一处。
 * 边界（实测）：第三教学大楼 vs 「第三教学大楼」地址解析 → 全名重合 → 过；
 *              第一教学大楼 vs 「求是楼」→ 无重合 → 拒（正确）。
 */
export function nameMatchesPoi(venue, poiName) {
  const poiNorm = String(poiName || "").replace(/\s+/g, "");
  if (!poiNorm) return false;
  return tokensOf(venue).some((t) => poiNorm.includes(t));
}

/** orgDoc → Map<venue_id, org[]>，只收 building_venue_id 明确指向的 */
export function orgsByVenueId(orgDoc) {
  const map = new Map();
  for (const o of orgDoc?.items ?? []) {
    if (!o.building_venue_id) continue;
    const list = map.get(o.building_venue_id) ?? [];
    list.push(o);
    map.set(o.building_venue_id, list);
  }
  return map;
}

/**
 * 第二路：POI 用的是「入驻单位名」而不是楼名时也算同一处
 * （实测：曹光彪大楼在 POI 库里叫「浙江大学玉泉校区计算机学院」）。
 * 只认 org.json 里 building_venue_id 指向本楼的单位，不做任何模糊放宽。
 */
export function hostedOrgMatches(venue, poiName, orgsByVenue) {
  const poiNorm = String(poiName || "").replace(/\s+/g, "");
  if (!poiNorm) return false;
  return (orgsByVenue?.get(venue.id) ?? []).some((o) => {
    const names = [o.short_name, o.name].filter((x) => typeof x === "string" && x.length >= 3);
    return names.some((n) => poiNorm.includes(n.replace(/^浙江大学/, "")));
  });
}

/** 两路任一命中即通过 */
export function poiMatchesVenue(venue, poiName, orgsByVenue) {
  return nameMatchesPoi(venue, poiName) || hostedOrgMatches(venue, poiName, orgsByVenue);
}
