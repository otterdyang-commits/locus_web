#!/usr/bin/env node
/**
 * 场馆坐标回填 · 写库脚本
 *
 * 输入是 amap-explorer/tools/coords-backfill.html 导出的 JSON（浏览器内用高德 JS API
 * 的 PlaceSearch / Geocoder 得到，坐标系 GCJ-02，与地图同源）。
 *
 * 用法：
 *   node scripts/apply-coords.mjs coords.json              # 只校验 + 打印 diff（默认）
 *   node scripts/apply-coords.mjs coords.json --write       # 校验通过才写回 venue.json
 *   node scripts/apply-coords.mjs coords.json --max-dist 1500
 *   node scripts/apply-coords.mjs coords.json --venue data/venue.json   # 换数据文件（测试用）
 *
 * 为什么要有这一步而不是让页面直接写：页面是全前端，坐标错了没有任何东西拦得住；
 * 写库前必须过一遍 id 存在性、地理范围、重复点、离群距离、**POI 名称一致性** 这五道校验。
 *
 * 第五道是最重要的：高德的 PlaceSearch 会返回"名字最像"的结果，而不是"对的那个"。
 * 实测踩到两次——「第一教学大楼」被匹配到「浙江大学附属中学玉泉校区求是楼」，
 * 「曹光彪大楼」被匹配到「浙江大学玉泉校区软件楼」。两者都在 1000m 圈内、坐标格式完全合法，
 * 前四道校验一条都拦不住，但写进去就是错的楼。所以必须核对 POI 名称与场馆名是否指同一处。
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
/* 名称匹配与入库脚本共用一份实现，避免两边漂移 */
import { meters, poiMatchesVenue, orgsByVenueId } from "./lib/poi-match.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HZ_BBOX = { lng: [118.0, 120.9], lat: [29.1, 30.7] };
const ZONE_CENTER = { id: "z_yuquan", lng: 120.1256, lat: 30.2635, radius_m: 1000 };

function arg(name, fallback = null) {
  const i = process.argv.indexOf("--" + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const WRITE = process.argv.includes("--write");
const MAX_DIST = Number(arg("max-dist", 1500));
/* 人工核对过、确认"这个名字就是那栋楼"时用的逃生口，按 id 逐个放行，不做全局开关 */
const ALLOW_MISMATCH = new Set(
  String(arg("allow-name-mismatch", "") || "").split(",").map((x) => x.trim()).filter(Boolean),
);
const VENUE_PATH = resolve(arg("venue", join(ROOT, "data", "venue.json")));
const INPUT = process.argv[2];

if (!INPUT || INPUT.startsWith("--")) {
  console.error("用法：node scripts/apply-coords.mjs <coords.json> [--write] [--max-dist 1500]");
  process.exit(2);
}

const venueDoc = JSON.parse(readFileSync(VENUE_PATH, "utf8"));
/* 楼里驻着哪些单位：高德的 POI 常常只有单位名、没有楼名
   （实测「曹光彪大楼」在 POI 库里叫「浙江大学玉泉校区计算机学院」）。
   这是结构性事实，从 org.json 读，不写死字符串。 */
const ORG_PATH = join(dirname(VENUE_PATH), "org.json");
const orgDoc = existsSync(ORG_PATH) ? JSON.parse(readFileSync(ORG_PATH, "utf8")) : { items: [] };
const orgsByVenue = orgsByVenueId(orgDoc);
const inputDoc = JSON.parse(readFileSync(resolve(INPUT), "utf8"));
const items = Array.isArray(inputDoc.items) ? inputDoc.items : [];
if (!items.length) {
  console.error("输入里没有 items，确认是从 tools/coords-backfill.html 导出的 JSON。");
  process.exit(2);
}

/* 位置词与通用词、两路名称匹配逻辑已移到 scripts/lib/poi-match.mjs，
   与知识入库脚本共用一份，边界注释见那里。 */

const byId = new Map(venueDoc.items.map((v) => [v.id, v]));
const errors = [];
const warnings = [];
const plan = [];
const seen = new Map();

for (const it of items) {
  const v = byId.get(it.id);
  if (!v) { errors.push(`${it.id}：venue.json 里没有这个 id`); continue; }

  const c = it.coord;
  const isArr = Array.isArray(c) && c.length === 2;
  const isObj = c && typeof c === "object" && !Array.isArray(c) && "lng" in c && "lat" in c;
  const lng = isArr ? c[0] : isObj ? c.lng : NaN;
  const lat = isArr ? c[1] : isObj ? c.lat : NaN;
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
    errors.push(`${it.id}：coord 不是 [lng, lat] 或 {lng, lat}`);
    continue;
  }
  if (lng < HZ_BBOX.lng[0] || lng > HZ_BBOX.lng[1] || lat < HZ_BBOX.lat[0] || lat > HZ_BBOX.lat[1]) {
    errors.push(`${it.id}：坐标 (${lng}, ${lat}) 不在杭州范围内`);
    continue;
  }

  const key = lng.toFixed(5) + "," + lat.toFixed(5);
  if (seen.has(key)) {
    errors.push(`${it.id}：坐标与 ${seen.get(key)} 重复（两个场馆落到同一个点，八成是 POI 命错）`);
    continue;
  }
  seen.set(key, it.id);

  /* ---- 第五道：POI 名称必须和场馆对得上 ---- */
  const poiNorm = String(it.amap_poi_name || "").replace(/\s+/g, "");
  if (!poiNorm) {
    errors.push(`${it.id}：没有 amap_poi_name，无法核对命中的是不是同一个地方`);
    continue;
  }
  if (!poiMatchesVenue(v, poiNorm, orgsByVenue) && !ALLOW_MISMATCH.has(it.id)) {
    errors.push(
      `${it.id}（${v.name}）：命中的是「${poiNorm}」，名称对不上，疑似 POI 命错` +
        `（如确认无误可加 --allow-name-mismatch ${it.id}）`,
    );
    continue;
  }

  const d = meters([ZONE_CENTER.lng, ZONE_CENTER.lat], [lng, lat]);
  if (d > MAX_DIST) {
    warnings.push(`${it.id}：距玉泉估计圆心 ${Math.round(d)}m，超过阈值 ${MAX_DIST}m`);
  }
  plan.push({ v, lng, lat, dist: Math.round(d), poi: it.amap_poi_name || null, poiId: it.amap_poi_id || null });
}

const pad = (s, n) => String(s).padEnd(n);
console.log("\n待回填 " + plan.length + " / 输入 " + items.length + " 条\n");
console.log(pad("id", 20) + pad("场馆", 18) + pad("坐标", 26) + pad("距圆心", 9) + "命中的 POI");
console.log("-".repeat(92));
for (const p of plan) {
  console.log(
    pad(p.v.id, 20) + pad(p.v.name, 18) +
    pad(p.lng.toFixed(6) + ", " + p.lat.toFixed(6), 26) +
    pad(p.dist + "m", 9) + (p.poi || "—")
  );
}

if (warnings.length) {
  console.log("\n⚠ 警告（不阻断，但请人工确认）：");
  warnings.forEach((w) => console.log("  · " + w));
}
if (errors.length) {
  console.log("\n✗ 校验失败，拒绝写入：");
  errors.forEach((e) => console.log("  · " + e));
  process.exit(1);
}

if (!WRITE) {
  console.log("\n干跑结束。确认无误后加 --write 写入 " + VENUE_PATH);
  process.exit(0);
}

const stamp = new Date().toISOString();
const backup = VENUE_PATH + ".bak-" + stamp.replace(/[:.]/g, "").slice(0, 15);
copyFileSync(VENUE_PATH, backup);

for (const p of plan) {
  // 结构沿用既定 schema：坐标是对象不是数组，坐标系必须显式写出来（GCJ-02）
  p.v.coord = { lng: Number(p.lng.toFixed(6)), lat: Number(p.lat.toFixed(6)), crs: "GCJ-02" };
  p.v.amap_poi_id = p.poiId;
  /* 有 POI id = 命中了具体地点，可直接用于导航；只有地址解析（poi_id 为空）
     误差可能上百米，按 approx 记，免得被当成精确点位做 3km 判定。 */
  p.v.coord_status = p.poiId ? "verified" : "approx";
  p.v.coord_source = {
    method: p.poiId ? "amap-jsapi-place-search" : "amap-jsapi-geocoder",
    at: stamp,
    poi_name: p.poi,
    distance_to_zone_center_m: p.dist,
  };
}
const today = stamp.slice(0, 10);
if (!venueDoc.coords_as_of || venueDoc.coords_as_of < today) venueDoc.coords_as_of = today;

writeFileSync(VENUE_PATH, JSON.stringify(venueDoc, null, 2) + "\n");
console.log("\n✓ 已写入 " + VENUE_PATH);
console.log("  备份：" + backup);
if (existsSync(backup)) console.log("  回滚：cp \"" + backup + "\" \"" + VENUE_PATH + "\"");
console.log("  下一步：npm run guards && npm run try（坐标新增不应影响既有用例）");
