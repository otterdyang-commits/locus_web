#!/usr/bin/env node
/**
 * 地点知识库 · 入库脚本
 *
 * 输入是外部采集 AI 按《地点知识库采集标准》产出的交付目录（docs/PLACE-KNOWLEDGE-SPEC.md §9）。
 * 这个脚本负责：合并 → 五道校验 → 出报告 → 你点头才写盘。
 *
 * 用法：
 *   node scripts/import-knowledge.mjs <交付目录>                    # 干跑，只出报告
 *   node scripts/import-knowledge.mjs <交付目录> --write             # 校验全过才写
 *   node scripts/import-knowledge.mjs <交付目录> --json              # 机器可读报告
 *   node scripts/import-knowledge.mjs venue.json                     # 单文件也能导
 *   node scripts/import-knowledge.mjs <交付目录> --allow-name-mismatch v_yq_j1,v_yq_j3
 *
 * 设计上的三个取舍：
 *
 * 1) **缺失即保留，null 即不改**。增量交付最常见的翻车是"更完整的新版本把上次核实过的
 *    字段清空了"（标准 §11 第 8 条）。所以合并是字段级的：没提到的字段原样保留，
 *    显式写 null 表示"查不到但别覆盖旧值"，不是"删除"。
 *
 * 2) **数组默认替换，三个例外做并集**。aliases / tags / open_questions 只增不减——
 *    丢一个别名就等于丢一条检索路径，而检索失败是静默的。
 *    history / lore 按内容指纹追加，不覆盖旧节点（标准 §8：历史永久，只追加）。
 *
 * 3) **校验分错误与警告**。错误一律拒绝整批（脏数据进库后表现成"答得头头是道但是错的"，
 *    比报错难查十倍）；警告只提示，因为有些项确实拿不到证据，人工判断比脚本判断可靠。
 */
import {
  readFileSync,
  writeFileSync,
  copyFileSync,
  existsSync,
  readdirSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { meters, poiMatchesVenue, orgsByVenueId } from "./lib/poi-match.mjs";
import { CATEGORY_LABEL, ACCESS_MODE_LABEL } from "../src/tools.mjs";
import { CAMPUS_LABEL } from "../src/store.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/* ---------- 参数 ---------- */
const argv = process.argv.slice(2);
const flag = (name) => argv.includes("--" + name);
const opt = (name, fallback = null) => {
  const i = argv.indexOf("--" + name);
  return i > -1 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const INPUT = argv.find((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));
const WRITE = flag("write");
const AS_JSON = flag("json");
const ALLOW_MISMATCH = new Set(String(opt("allow-name-mismatch", "")).split(",").map((s) => s.trim()).filter(Boolean));
const DUP_M = Number(opt("max-duplicate-m", 5));
/* 数据目录可换，方便先用副本试写（和 apply-coords 的 --venue 同一个思路） */
const DATA_DIR = resolve(opt("data", join(ROOT, "data")));

const TABLES = ["venue", "event", "org", "zone"];

const PREFIX = { venue: "v_", event: "e_", org: "o_", zone: "z_" };
const ID_RE = /^(v|e|o|z)_[a-z0-9_]+$/;

/* 校区 → 地理范围。杭州四个校区与紫金港共用杭州 bbox；海宁、舟山不在杭州，
   各给一块粗框——校验目的是拦"坐标跑到别的城市"，不是精度定位。 */
const HZ = { lng: [118.0, 120.9], lat: [29.1, 30.7] };
const CAMPUS_BBOX = {
  yuquan: { ...HZ, label: "杭州" },
  zijingang: { ...HZ, label: "杭州" },
  xixi: { ...HZ, label: "杭州" },
  huajiachi: { ...HZ, label: "杭州" },
  zhijiang: { ...HZ, label: "杭州" },
  haining: { lng: [120.3, 120.9], lat: [30.2, 30.7], label: "海宁" },
  zhoushan: { lng: [121.8, 122.6], lat: [29.7, 30.3], label: "舟山" },
  off_campus: null,
};

/* 只增不减的数组字段：丢一条就是丢一条检索路径，而且失败是静默的 */
const UNION_FIELDS = new Set(["aliases", "tags", "open_questions"]);
const FINGERPRINT_FIELDS = { history: (x) => `${x?.year ?? ""}|${x?.type ?? ""}|${x?.event ?? ""}`, lore: (x) => String(x?.text ?? "") };
const DAYS = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?\+08:00$/;
const CONFIDENCE = new Set(["verified", "reported", "inferred"]);
const HISTORY_TYPES = new Set(["founding", "naming", "renovation", "expansion", "event", "people", "closure"]);
const TIME_PRECISION = new Set(["minute", "day", "unknown"]);

if (!INPUT) {
  console.error("用法：node scripts/import-knowledge.mjs <交付目录|表文件.json> [--write] [--json]");
  console.error("交付目录结构见 docs/PLACE-KNOWLEDGE-SPEC.md §9.1");
  process.exit(2);
}

const problems = [];
const addErr = (table, id, code, msg) => problems.push({ level: "error", table, id, code, msg });
const addWarn = (table, id, code, msg) => problems.push({ level: "warn", table, id, code, msg });
const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);

/* ---------- 读入 ---------- */
const target = resolve(INPUT);
if (!existsSync(target)) {
  console.error("找不到输入：" + target);
  process.exit(2);
}
const isSingleFile = statSync(target).isFile();
const batchDir = isSingleFile ? dirname(target) : target;

/** 读一张表，返回 { doc, items, file } 或 null */
function readTable(name) {
  const file = isSingleFile
    ? basename(target, extname(target)) === name
      ? target
      : null
    : join(batchDir, name + ".json");
  if (!file || !existsSync(file)) return null;
  let doc;
  try {
    doc = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    addErr(name, "-", "S0", `文件不是合法 JSON：${e.message}`);
    return { doc: { items: [] }, items: [], file };
  }
  const items = Array.isArray(doc.items) ? doc.items : Array.isArray(doc) ? doc : [];
  if (!items.length) addWarn(name, "-", "S0", "文件存在但 items 为空");
  return { doc, items, file };
}

const batch = {};
for (const t of TABLES) batch[t] = readTable(t);

/* L1 知识层：knowledge/<id>.json，一场所一文件，合并进 venue 条目 */
const knowledge = new Map();
const kDir = join(batchDir, "knowledge");
if (existsSync(kDir) && statSync(kDir).isDirectory()) {
  for (const f of readdirSync(kDir).filter((x) => x.endsWith(".json")).sort()) {
    const p = join(kDir, f);
    let obj;
    try {
      obj = JSON.parse(readFileSync(p, "utf8"));
    } catch (e) {
      addErr("venue", basename(f, ".json"), "S0", `knowledge/${f} 不是合法 JSON：${e.message}`);
      continue;
    }
    const id = obj.id || obj.venue_id || basename(f, ".json");
    if (obj.id) delete obj.id;
    if (obj.venue_id) delete obj.venue_id;
    if (knowledge.has(id)) addWarn("venue", id, "S1", `knowledge 里有两份 ${id}，后者覆盖前者`);
    knowledge.set(id, obj);
  }
}

const incoming = new Map(); // table → Map(id → item)
for (const t of TABLES) {
  incoming.set(t, new Map());
  for (const it of batch[t]?.items ?? []) {
    const id = String(it?.id ?? "");
    if (!id) {
      addErr(t, "-", "V1", "有一条缺 id，无法入库");
      continue;
    }
    if (incoming.get(t).has(id)) {
      addErr(t, id, "V1", "同一批次里 id 重复，后者会被前一条悄悄覆盖");
      continue;
    }
    incoming.get(t).set(id, it);
  }
}

/* knowledge 并入 venue：批次里没有就先建一个只有 id 的壳（L1 补充既有场所时是常态）
   z_ 开头的是**校区级知识**（校史、地址、总机、办学格局），不是场所。
   2026-11-30 实测：交付包按"一场所一文件"放了一份 knowledge/z_yuquan.json，
   旧逻辑把它当 venue 处理，撞出 V1（id 前缀不对）+ V5（指向不存在的场所）两条硬错，
   整批 43 个场所被连坐拒收。校区知识该并进 zone 表，不该走 venue 通道。 */
const l1Only = new Set();
const zoneKnowledge = new Set();
for (const [id, obj] of knowledge) {
  /* 只认两个信号：id 前缀 z_、或单数 zone_id（场所用的是复数 zone_ids）。
     不用启发式猜——猜错的代价是把一份场所知识塞进 zone 表，静默丢字段。 */
  const isZone = id.startsWith("z_") || (typeof obj.zone_id === "string" && !obj.zone_ids);
  if (isZone) {
    const zid = obj.zone_id || id;
    delete obj.zone_id;
    const list = incoming.get("zone");
    if (list.has(zid)) list.set(zid, { ...list.get(zid), ...obj });
    else list.set(zid, { id: zid, ...obj });
    zoneKnowledge.add(zid);
    continue;
  }
  const list = incoming.get("venue");
  if (list.has(id)) {
    list.set(id, { ...list.get(id), ...obj });
  } else {
    list.set(id, { id, ...obj });
    l1Only.add(id);
  }
}

/* ---------- 现有数据 ---------- */
const existing = {};
const orgsByVenue = orgsByVenueId(existsSync(join(DATA_DIR, "org.json")) ? JSON.parse(readFileSync(join(DATA_DIR, "org.json"), "utf8")) : { items: [] });
for (const t of TABLES) {
  const p = join(DATA_DIR, t + ".json");
  existing[t] = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : { schema_version: "0.1.0", data_as_of: null, items: [] };
}
const existingById = Object.fromEntries(TABLES.map((t) => [t, new Map(existing[t].items.map((x) => [x.id, x]))]));

/* 合并后会存在哪些 id（用于外键校验：新点位可以先于引用它的事件交付） */
const finalIds = Object.fromEntries(
  TABLES.map((t) => {
    const s = new Set(existingById[t].keys());
    for (const id of incoming.get(t).keys()) s.add(id);
    return [t, s];
  }),
);

/* ---------- 合并 ---------- */

/* 降级保护（2026-11-30 实测驱动，最重要的一条合并语义）
   研究型交付包习惯用 unknown / pending 表达"这一轮没查到"，那**不等于**库里原有的是错的。
   实测案：玉泉交付包里 v_yq_library 的 coord_status 从 verified 变 pending、access.mode
   从 always_open 变 unknown，v_yq_j1 的 access.mode 从 scheduled 变 unknown，rooms 从
   具名房间变 null。照单全收的后果是：图书馆本来能导航、能答"现在开吗"，导入后变成
   "建议自行确认"——导入反而让系统变笨，而且没有任何报错。
   所以这里显式定义"哪些值算降级"，降级时保留原值，另记一条 open_question 待核。 */
const DEGRADE_RULES = {
  "access.mode": (v) => v === "unknown",
  coord_status: (v) => v === "pending",
};
const downgrades = [];

function isDowngrade(path, base, inc) {
  const rule = DEGRADE_RULES[path];
  if (!rule || !rule(inc)) return false;
  if (base === null || base === undefined) return false;
  return !rule(base); // 原值本身也是 unknown/pending 就不算降级
}

function mergeDeep(base, inc, path = "") {
  if (inc === null || inc === undefined) return base;
  if (Array.isArray(inc)) {
    if (UNION_FIELDS.has(path)) {
      const b = Array.isArray(base) ? base : [];
      const seen = new Set(b.map((x) => JSON.stringify(x)));
      return [...b, ...inc.filter((x) => !seen.has(JSON.stringify(x)))];
    }
    const fp = FINGERPRINT_FIELDS[path];
    if (fp) {
      const b = Array.isArray(base) ? base : [];
      const seen = new Set(b.map((x) => fp(x)));
      return [...b, ...inc.filter((x) => !seen.has(fp(x)))];
    }
    return inc;
  }
  if (isObj(inc)) {
    const out = { ...(isObj(base) ? base : {}) };
    for (const [k, v] of Object.entries(inc)) {
      const sub = path ? `${path}.${k}` : k;
      const merged = mergeDeep(out[k], v, sub);
      if (merged !== undefined) out[k] = merged;
    }
    return out;
  }
  if (isDowngrade(path, base, inc)) {
    downgrades.push({ path, from: base, to: inc });
    return base;
  }
  return inc;
}

/** 预览用：列出顶层发生了哪些变化 */
function changedFields(base, inc) {
  const out = [];
  for (const [k, v] of Object.entries(inc)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      const b = Array.isArray(base?.[k]) ? base[k] : null;
      if (!b) out.push(`${k}(${v.length})`);
      else {
        const n = v.filter((x) => !b.some((y) => JSON.stringify(x) === JSON.stringify(y))).length;
        if (n) out.push(`${k}(+${n})`);
      }
    } else if (isObj(v)) {
      const b = isObj(base?.[k]) ? base[k] : {};
      const sub = Object.keys(v).filter((x) => v[x] !== null && JSON.stringify(b[x]) !== JSON.stringify(v[x]));
      if (sub.length) out.push(`${k}{${sub.join(",")}}`);
    } else if (JSON.stringify(base?.[k]) !== JSON.stringify(v)) {
      out.push(k);
    }
  }
  return out;
}

const plan = [];
for (const t of TABLES) {
  for (const [id, inc] of incoming.get(t)) {
    const base = existingById[t].get(id);
    const l1 = t === "venue" && l1Only.has(id);
    let merged = inc;
    let dg = [];
    if (base) {
      const before = downgrades.length;
      merged = mergeDeep(structuredClone(base), inc);
      dg = downgrades.slice(before);
      /* 降级被拦下这件事必须写进数据本身，否则下次采集又提一遍、又被静默拦一次。 */
      if (dg.length) {
        const notes = dg.map((d) => `${d.path} 本批未核实（提出 ${d.to}），沿用库中原值 ${d.from}`);
        merged.open_questions = [...new Set([...(merged.open_questions ?? []), ...notes])];
      }
    }
    plan.push({
      table: t,
      id,
      action: base ? "更新" : l1 ? "补知识" : "新增",
      base: base ?? null,
      inc,
      merged,
      downgrades: dg,
      fields: base || l1 ? changedFields(base, inc) : [],
      fieldCount: Object.keys(inc).filter((k) => inc[k] !== null).length,
    });
  }
}


/* ---------- 校验 ---------- */
const isNew = (p) => !p.base;
const today = new Date().toISOString().slice(0, 10);

function checkSource(table, id, obj, required) {
  const s = obj.source;
  if (!isObj(s)) {
    if (required) addErr(table, id, "S2", "缺 source{title,url,retrieved_at}，事实无法追溯");
    return;
  }
  if (!s.retrieved_at) {
    if (required) addErr(table, id, "S2", "source 缺 retrieved_at，无法判断时效");
    else addWarn(table, id, "S2", "source 缺 retrieved_at");
  } else if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s.retrieved_at))) {
    addErr(table, id, "S2", `source.retrieved_at 应为 YYYY-MM-DD，实际「${s.retrieved_at}」`);
  }
  if (!s.title) addWarn(table, id, "S2", "source 缺 title，出问题时无法回溯到具体页面");
}

function checkVenue(p) {
  const v = p.merged;
  const id = p.id;
  const l1 = l1Only.has(id);

  /* V1 id */
  if (!ID_RE.test(id) || !id.startsWith("v_")) addErr("venue", id, "V1", `id 应为 v_<校区缩写>_<slug>（小写+下划线），实际「${id}」`);
  const seg = id.split("_")[1];
  if (seg && !CAMPUS_LABEL[seg] && seg !== "off" && !["yq", "zjg", "xx", "hjc", "zj", "hn", "zs"].includes(seg)) {
    addWarn("venue", id, "V1", `id 里的校区缩写「${seg}」不在约定表内（yq/zjg/xx/hjc/zj/hn/zs）`);
  }

  if (l1) {
    /* 只补 L1 知识的条目：不要求 L0 必填项，但必须能对上既有场所 */
    if (!existingById.venue.has(id)) addErr("venue", id, "V5", "knowledge 指向的场所在库里不存在，且批次里也没提供它的 venue 条目");
  } else if (isNew(p)) {
    if (!v.name) addErr("venue", id, "S1", "缺 name");
    if (!CAMPUS_LABEL[v.campus]) addErr("venue", id, "S1", `campus「${v.campus}」不在枚举内`);
    if (!Array.isArray(v.aliases) || !v.aliases.length) addErr("venue", id, "S1", "aliases 为空：用户用简称搜不到这个点位");
    if (!Array.isArray(v.zone_ids) || !v.zone_ids.length) addErr("venue", id, "V5", "缺 zone_ids");
    if (!v.address) addWarn("venue", id, "S1", "缺 address");
    checkSource("venue", id, v, true);
  }

  /* category：枚举来自 tools.mjs，单一真相源 */
  if (v.category && !CATEGORY_LABEL[v.category]) {
    addErr("venue", id, "S1", `category「${v.category}」不在枚举内（可选：${Object.keys(CATEGORY_LABEL).join(" / ")}）`);
  }

  /* tags：检索可达的唯一保证（只补知识的条目不做要求，L0 早在库里） */
  const tags = Array.isArray(v.tags) ? v.tags : [];
  if (!l1) {
    if (tags.length < 3) addWarn("venue", id, "S3", `tags 只有 ${tags.length} 个，少于 3 个时关键词检索会漏`);
    if (tags.length > 8) addWarn("venue", id, "S3", `tags ${tags.length} 个，超过 8 个会让检索命中变得随机`);
  }

  /* access 结构 */
  const a = v.access;
  if (isObj(a)) {
    if (a.mode && !ACCESS_MODE_LABEL[a.mode]) addErr("venue", id, "S1", `access.mode「${a.mode}」不在枚举内`);
    if (!a.mode) addWarn("venue", id, "S1", "access 缺 mode，工具会按「未知」回答");
    for (const [i, h] of (a.hours ?? []).entries()) {
      for (const d of h.days ?? []) if (!DAYS.has(d)) addErr("venue", id, "S1", `access.hours[${i}].days 含「${d}」，只能是 mon…sun 三字母`);
      for (const k of ["open", "close"]) {
        if (h[k] && !TIME_RE.test(h[k])) addErr("venue", id, "S1", `access.hours[${i}].${k}「${h[k]}」不是 HH:MM`);
      }
    }
  } else if (!l1) {
    addErr("venue", id, "S1", "缺 access 对象");
  }

  /* V2 坐标。只校验"这次真的动了坐标"的条目：
     只补 L1 知识的更新不该被既有坐标问题连坐，否则改一句简介都写不进去。 */
  const touchesCoord =
    !l1 && (isNew(p) || ["coord", "coord_status", "amap_poi_id", "amap_poi_name", "amap_search_hint"].some((k) => k in (p.inc ?? {})));
  const cs = v.coord_status;
  if (cs && !["verified", "approx", "manual", "pending"].includes(cs)) {
    addErr("venue", id, "S1", `coord_status「${cs}」不在四档内`);
  }
  if (!touchesCoord) {
    /* 不动坐标 → 跳过 V2/V3/V4 */
  } else if (cs === "pending") {
    if (v.coord) addWarn("venue", id, "V2", "coord_status=pending 但写了 coord，两者矛盾（pending 应无坐标）");
  } else {
    const c = v.coord;
    const lng = isObj(c) ? Number(c.lng) : Array.isArray(c) ? Number(c[0]) : NaN;
    const lat = isObj(c) ? Number(c.lat) : Array.isArray(c) ? Number(c[1]) : NaN;
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
      addErr("venue", id, "V2", "coord 缺失或不是 {lng,lat}");
    } else {
      if (isObj(c) && c.crs && c.crs !== "GCJ-02") {
        addErr("venue", id, "V2", `crs「${c.crs}」不是 GCJ-02（WGS-84 需先转换，否则整体偏 300m 以上）`);
      } else if (isObj(c) && !c.crs) {
        addWarn("venue", id, "V2", "coord 没写 crs，按 GCJ-02 处理但建议显式声明");
      }
      const box = CAMPUS_BBOX[v.campus];
      if (box) {
        if (lng < box.lng[0] || lng > box.lng[1] || lat < box.lat[0] || lat > box.lat[1]) {
          addErr("venue", id, "V2", `坐标 (${lng}, ${lat}) 不在${box.label}范围内，八成是坐标系或城市错了`);
        }
      }
      /* V3 与库里其他点位重复 */
      for (const other of existing[ "venue" ].items) {
        if (other.id === id || !isObj(other.coord)) continue;
        const d = meters([lng, lat], [Number(other.coord.lng), Number(other.coord.lat)]);
        if (d < DUP_M) {
          addErr("venue", id, "V3", `与 ${other.id}（${other.name}）相距 ${d.toFixed(1)}m，判定为重复点位`);
          break;
        }
      }
    }
  }

  /* V4 名称一致性：verified 必须有 POI 证据 */
  if (touchesCoord && cs === "verified") {
    if (!v.amap_poi_id && !v.amap_search_hint) {
      addErr("venue", id, "V4", "coord_status=verified 但既无 amap_poi_id 也无 amap_search_hint，无法证明命中的是这栋楼");
    }
    const poiName = v.amap_poi_name;
    if (!poiName) {
      addWarn("venue", id, "V4", "没提供 amap_poi_name，无法离线核对 POI 与场所是否同一处（标准 §10.2 第 4 道）");
    } else if (!poiMatchesVenue(v, poiName, orgsByVenue) && !ALLOW_MISMATCH.has(id)) {
      addErr("venue", id, "V4", `命中的 POI 是「${poiName}」，与场所名对不上，疑似命错（人工确认无误可加 --allow-name-mismatch ${id}）`);
    }
  }

  /* V5 外键 */
  for (const z of v.zone_ids ?? []) {
    if (!finalIds.zone.has(z)) addErr("venue", id, "V5", `zone_ids 指向不存在的区域 ${z}`);
  }
  for (const n of v.nearby ?? []) {
    if (n?.venue_id && !finalIds.venue.has(n.venue_id)) addErr("venue", id, "V5", `nearby 指向不存在的点位 ${n.venue_id}`);
  }

  /* L1 结构 */
  for (const [i, h] of (v.history ?? []).entries()) {
    if (!h?.event) addErr("venue", id, "S4", `history[${i}] 缺 event 描述`);
    if (h?.type && !HISTORY_TYPES.has(h.type)) addWarn("venue", id, "S4", `history[${i}].type「${h.type}」不在七类内`);
    if (h?.confidence && !CONFIDENCE.has(h.confidence)) addErr("venue", id, "S4", `history[${i}].confidence「${h.confidence}」不合法`);
    if (!h?.source?.url && !h?.source?.title) addWarn("venue", id, "S4", `history[${i}] 没有 source，历史必须有出处`);
  }
  for (const [i, l] of (v.lore ?? []).entries()) {
    if (!l?.text) addErr("venue", id, "S4", `lore[${i}] 缺 text`);
    if (l?.confidence === "inferred") addWarn("venue", id, "S4", `lore[${i}] 是 inferred，应同时进 open_questions`);
  }
  const inferred = [...(v.history ?? []), ...(v.lore ?? [])].filter((x) => x?.confidence === "inferred");
  if (inferred.length && !(v.open_questions ?? []).length) {
    addWarn("venue", id, "S4", `有 ${inferred.length} 条 inferred 内容，但 open_questions 为空——推断应当被显式标出来待核`);
  }
  if (v.visibility && !["public", "internal"].includes(v.visibility)) {
    addWarn("venue", id, "S1", `visibility「${v.visibility}」不在 public/internal 内`);
  }
}

function checkEvent(p) {
  const e = p.merged;
  const id = p.id;
  if (!ID_RE.test(id) || !id.startsWith("e_")) addErr("event", id, "V1", `id 应为 e_<yyyymmdd>_<slug>，实际「${id}」`);
  if (isNew(p)) {
    for (const k of ["title", "venue_name_raw", "campus", "start_at", "time_precision"]) {
      if (!e[k]) addErr("event", id, "S1", `缺必填字段 ${k}`);
    }
    if (e.campus && !CAMPUS_LABEL[e.campus]) addErr("event", id, "S1", `campus「${e.campus}」不在枚举内`);
    if (typeof e.public !== "boolean") addErr("event", id, "S1", "public 必须是 true/false（公开与否直接影响能不能答）");
    checkSource("event", id, e, true);
  }
  if (e.start_at && !ISO_TZ_RE.test(e.start_at)) {
    addErr("event", id, "S1", `start_at「${e.start_at}」必须是带 +08:00 的 ISO 8601`);
  }
  if (e.time_precision && !TIME_PRECISION.has(e.time_precision)) {
    addErr("event", id, "S1", `time_precision「${e.time_precision}」只能是 minute/day/unknown`);
  }
  if (e.start_at && e.end_at && e.end_at < e.start_at) addErr("event", id, "S1", "end_at 早于 start_at");
  if (e.start_at && e.start_at.slice(0, 10) < today) {
    addWarn("event", id, "S5", `活动日期 ${e.start_at.slice(0, 10)} 已过去，入库后会被默认过滤掉`);
  }
  const tags = Array.isArray(e.tags) ? e.tags : [];
  if (!tags.length) addErr("event", id, "S1", "tags 为空：活动检索只认 title/tags/venue_name_raw");
  /* V5 */
  if (e.venue_id && !finalIds.venue.has(e.venue_id)) addErr("event", id, "V5", `venue_id 指向不存在的点位 ${e.venue_id}`);
  if (e.organizer_org_id && !finalIds.org.has(e.organizer_org_id)) addErr("event", id, "V5", `organizer_org_id 指向不存在的单位 ${e.organizer_org_id}`);
  /* 主办方名字现在会被检索到，但 tags 里没有仍会让"数学学院的活动"漏掉旧数据 */
  const org = e.organizer_org_id ? existingById.org.get(e.organizer_org_id) ?? incoming.get("org").get(e.organizer_org_id) : null;
  if (org && tags.length && !tags.some((t) => String(t).includes(org.short_name ?? "") || String(org.short_name ?? "x").includes(String(t)))) {
    addWarn("event", id, "S3", `tags 里没有主办单位「${org.short_name}」，按单位搜活动会漏掉这一条`);
  }
}

function checkOrg(p) {
  const o = p.merged;
  const id = p.id;
  if (!ID_RE.test(id) || !id.startsWith("o_")) addErr("org", id, "V1", `id 应为 o_<slug>，实际「${id}」`);
  if (isNew(p)) {
    if (!o.name) addErr("org", id, "S1", "缺 name");
    if (!o.short_name) addErr("org", id, "S1", "缺 short_name（回答里用它，不该直接念全称）");
    if (o.campus && !CAMPUS_LABEL[o.campus]) addErr("org", id, "S1", `campus「${o.campus}」不在枚举内`);
  }
  if (o.building_venue_id && !finalIds.venue.has(o.building_venue_id)) {
    addErr("org", id, "V5", `building_venue_id 指向不存在的点位 ${o.building_venue_id}`);
  }
}

function checkZone(p) {
  const z = p.merged;
  const id = p.id;
  if (!ID_RE.test(id) || !id.startsWith("z_")) addErr("zone", id, "V1", `id 应为 z_<名称>，实际「${id}」`);
  if (isNew(p) && !z.name) addErr("zone", id, "S1", "缺 name");
  /* 校区知识只能给已有区域补知识，不能凭空造一个区域——新区域要单独走 zone.json 交付 */
  if (zoneKnowledge.has(id) && !existingById.zone.has(id)) {
    addErr("zone", id, "V5", `knowledge/${id}.json 是校区级知识，但库里没有这个区域；新增区域请走 zone.json`);
  }
  if (z.campus && !CAMPUS_LABEL[z.campus]) addErr("zone", id, "S1", `campus「${z.campus}」不在枚举内`);
  if (z.parent_id && !finalIds.zone.has(z.parent_id) && z.parent_id !== id) {
    addErr("zone", id, "V5", `parent_id 指向不存在的区域 ${z.parent_id}`);
  }
}

for (const p of plan) {
  if (p.table === "venue") checkVenue(p);
  else if (p.table === "event") checkEvent(p);
  else if (p.table === "org") checkOrg(p);
  else if (p.table === "zone") checkZone(p);
}

/* 批次级：跨表 id 撞车（v_/e_/o_/z_ 前缀已隔离，这里防手写错前缀） */
const seenIds = new Map();
for (const p of plan) {
  if (seenIds.has(p.id) && seenIds.get(p.id) !== p.table) {
    addErr(p.table, p.id, "V1", `id 同时出现在 ${seenIds.get(p.id)} 与 ${p.table} 两张表`);
  }
  seenIds.set(p.id, p.table);
}

/* ---------- 报告 ---------- */
const errors = problems.filter((p) => p.level === "error");
const warns = problems.filter((p) => p.level === "warn");
const pad = (s, n) => {
  const w = [...String(s)].reduce((a, c) => a + (/[\u4e00-\u9fff\uff00-\uffef\u3000-\u303f]/.test(c) ? 2 : 1), 0);
  return String(s) + " ".repeat(Math.max(1, n - w));
};

const counts = Object.fromEntries(TABLES.map((t) => [t, batch[t]?.items.length ?? 0]));
const stat = (code) => ({
  total: problems.filter((p) => p.code === code).length,
  err: problems.filter((p) => p.code === code && p.level === "error").length,
});

const CHECKS = [
  ["V1", "id 存在性与格式"],
  ["V2", "坐标合法性（bbox + GCJ-02）"],
  ["V3", "重复点（<" + DUP_M + "m）"],
  ["V4", "POI 名称一致性"],
  ["V5", "引用完整性（外键）"],
  ["S1", "必填字段与枚举"],
  ["S2", "信源与时效"],
  ["S3", "检索可达（tags）"],
  ["S4", "L1 知识结构"],
  ["S5", "时效（活动是否已过期）"],
];

if (AS_JSON) {
  console.log(JSON.stringify({
    ok: errors.length === 0,
    wrote: false,
    input: target,
    counts,
    knowledge: knowledge.size,
    plan: plan.map((p) => ({ table: p.table, id: p.id, action: p.action, fields: p.fields })),
    errors,
    warnings: warns,
  }, null, 2));
} else {
  console.log("\n地点知识入库 · " + (WRITE ? "写入模式" : "干跑（不写盘）"));
  console.log("输入：" + target);
  console.log(
    `读入：venue ${counts.venue} / event ${counts.event} / org ${counts.org} / zone ${counts.zone}` +
      (knowledge.size ? ` ｜ knowledge ${knowledge.size} 份` : ""),
  );

  if (!plan.length) {
    console.log("\n没有可合并的条目。确认交付目录里有 venue.json / event.json 或 knowledge/*.json。");
  } else {
    console.log("\n【合并预览】");
    console.log(pad("id", 26) + pad("表", 8) + pad("动作", 8) + "变化字段");

    console.log("-".repeat(88));
    for (const p of plan) {
      console.log(
        pad(p.id, 26) + pad(p.table, 8) + pad(p.action, 8) +
          (p.action === "新增"
            ? `${p.fieldCount} 个字段`
            : p.fields.length
              ? p.fields.join(", ")
              : "（无字段变化）"),
      );
    }

  }

  console.log("\n【十道校验】");
  for (const [code, label] of CHECKS) {
    const s = stat(code);
    const mark = s.err ? `✗ ${s.err} 条不过` : s.total ? `✅ 通过（${s.total} 条警告）` : "✅ 通过";
    console.log("  " + pad(code, 4) + pad(label, 26) + mark);
  }

  if (errors.length) {
    console.log(`\n✗ ${errors.length} 个错误（拒绝整批写入）`);
    for (const e of errors) console.log(`  [${e.code}] ${e.table}/${e.id}：${e.msg}`);
  }
  if (warns.length) {
    console.log(`\n⚠ ${warns.length} 个警告（不阻断，建议人工确认）`);
    for (const w of warns) console.log(`  [${w.code}] ${w.table}/${w.id}：${w.msg}`);
  }

  const degr = plan.filter((p) => p.downgrades?.length);
  if (degr.length) {
    console.log(`\n🛡  降级拦截：${degr.reduce((n, p) => n + p.downgrades.length, 0)} 处（已保留库中原值，并写进 open_questions）`);
    for (const p of degr) {
      for (const d of p.downgrades) console.log(`  ${p.id}  ${d.path}：拒绝 ${d.to}，保留 ${d.from}`);
    }
    console.log("  说明：研究快照的 unknown/pending 表示「这轮没查到」，不代表库里的值是错的。");
  }
}

if (errors.length) {
  if (!AS_JSON) console.log("\n修完再跑。规则出处：docs/PLACE-KNOWLEDGE-SPEC.md §10.2");
  process.exit(1);
}
if (!WRITE) {
  if (!AS_JSON) console.log("\n干跑结束。确认无误后加 --write 写入 data/（写前自动备份）。");
  process.exit(0);
}

/* ---------- 写入 ---------- */
const stamp = new Date().toISOString();
const tag = stamp.replace(/[:.]/g, "").slice(0, 15);
const written = [];

for (const t of TABLES) {
  const items = incoming.get(t);
  if (!items.size) continue;
  const doc = existing[t];
  const path = join(DATA_DIR, t + ".json");

  const patches = plan.filter((p) => p.table === t);
  const nextItems = doc.items.map((x) => {
    const p = patches.find((q) => q.id === x.id);
    return p ? p.merged : x;
  });
  for (const p of patches) if (!p.base) nextItems.push(p.merged);

  const batchAsOf = batch[t]?.doc?.data_as_of;
  /* 文件级 data_as_of = max(原值, 批次声明, 条目自述)。
     条目自述有两个来源：source.retrieved_at（常规）和条目自己的 data_as_of
     （校区级知识文件只带后者，实测 zone.json 因此停在旧日期，界面"数据截至"少了两天）。 */
  const itemAsOf = patches
    .flatMap((p) => [p.merged?.source?.retrieved_at, p.merged?.data_as_of])
    .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x)))
    .sort()
    .at(-1);
  const asOf = [doc.data_as_of, batchAsOf, itemAsOf].filter(Boolean).sort().at(-1) ?? today;

  const nextDoc = {
    ...doc,
    schema_version: "1.1",
    data_as_of: asOf,
    items: nextItems,
  };

  const backup = path + ".bak-" + tag;
  copyFileSync(path, backup);
  writeFileSync(path, JSON.stringify(nextDoc, null, 2) + "\n");
  written.push({ table: t, path, backup, count: patches.length, asOf });
}

if (AS_JSON) {
  console.log(JSON.stringify({ ok: true, wrote: true, written, errors: [], warnings: warns }, null, 2));
} else {
  console.log("\n✓ 已写入：");
  for (const w of written) {
    console.log(`  ${w.table}.json  ${w.count} 条  data_as_of=${w.asOf}  备份 ${basename(w.backup)}`);
  }
  console.log("  回滚：cp \"<文件>.bak-" + tag + "\" \"<文件>.json\"");
  console.log("\n下一步：");
  console.log("  npm run guards && npm run try        # 回归");
  console.log("  curl -X POST http://127.0.0.1:8788/agent/reload   # 让运行中的代理重读数据");
}
