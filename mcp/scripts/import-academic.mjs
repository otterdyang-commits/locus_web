#!/usr/bin/env node
/**
 * 学术扩展（academic-*）导入器
 *
 * 用法：
 *   node scripts/import-academic.mjs <交付包或扩展目录>            # 干跑：校验 + 报告
 *   node scripts/import-academic.mjs <目录> --write                # 写 data/academic.json
 *   node scripts/import-academic.mjs <目录> --check                # 只比对指纹，判断是否需要重导
 *
 * 设计原则（和 import-knowledge.mjs 一致，但更保守）：
 *   1. **逐字段原样搬运，不做转换**。学术记录的价值全在 claim_type、limitation、
 *      verification_status 这些元字段上，任何"顺手规整"都会把它们抹平。
 *   2. **不写 venue/org/event 任何主表**。扩展自己的 MANIFEST 写着 auto_import:false、
 *      base_place_records_modified:false —— 它只允许作为独立命名空间存在。
 *   3. **跨包外键必须验**。base_venue_id / base_org_id 指向父包，父包又已经进了
 *      data/venue.json 和 data/org.json。不验就会出现"人物挂在一栋不存在的楼上"。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = join(ROOT, "data");
const OUT = join(DATA_DIR, "academic.json");

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const target = args.find((a) => !a.startsWith("--"));
const WRITE = flags.has("--write");
const CHECK = flags.has("--check");

if (!target) {
  console.error("用法: node scripts/import-academic.mjs <交付包或扩展目录> [--write|--check]");
  process.exit(2);
}

/* 允许直接传父交付包，自动下沉到 extensions 里的学术目录 */
function resolveExtDir(p) {
  const abs = resolve(p);
  const man = join(abs, "MANIFEST.json");
  if (existsSync(man)) {
    const m = JSON.parse(readFileSync(man, "utf8"));
    if (Array.isArray(m.extensions) && m.extensions.length) {
      const d = join(abs, dirname(m.extensions[0].manifest));
      if (existsSync(d)) return { dir: d, parent: abs, ext: m.extensions[0] };
    }
    /* 自身就是扩展目录 */
    if (m.schema_version?.startsWith("academic")) return { dir: abs, parent: dirname(abs), ext: null };
  }
  throw new Error(`目录里没有可识别的 MANIFEST.json：${abs}`);
}

const { dir, parent, ext } = resolveExtDir(target);
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

const FILES = {
  people: "people.json",
  organizations: "organizations.json",
  papers: "papers.json",
  achievements: "achievements.json",
  qaCards: "qa-cards.json",
  sources: "sources.json",
  evidence: "evidence.json",
  coverageGaps: "coverage-gaps.json",
};

const errors = [];
const warns = [];
const err = (code, msg) => errors.push({ code, msg });
const warn = (code, msg) => warns.push({ code, msg });

/* ── 读入 ─────────────────────────────────────────────── */
const raw = {};
const fingerprints = {};
for (const [key, file] of Object.entries(FILES)) {
  const p = join(dir, file);
  if (!existsSync(p)) {
    err("F1", `缺文件 ${file}`);
    continue;
  }
  const buf = readFileSync(p);
  fingerprints[file] = sha(buf);
  try {
    const j = JSON.parse(buf.toString("utf8"));
    raw[key] = Array.isArray(j) ? j : (j.items ?? []);
  } catch (e) {
    err("F2", `${file} 不是合法 JSON：${e.message}`);
  }
}

const manPath = join(dir, "MANIFEST.json");
const manifest = existsSync(manPath) ? JSON.parse(readFileSync(manPath, "utf8")) : null;
if (!manifest) err("F1", "缺 MANIFEST.json");
else fingerprints["MANIFEST.json"] = sha(readFileSync(manPath));

if (errors.length) {
  console.error("读取阶段失败：");
  for (const e of errors) console.error(`  [${e.code}] ${e.msg}`);
  process.exit(1);
}

/* ── 计数核对 ─────────────────────────────────────────── */
const c = manifest.counts ?? {};
const countMap = [
  ["people", raw.people.length, c.people],
  ["colleges+groups", raw.organizations.length, (c.colleges ?? 0) + (c.research_groups ?? 0)],
  ["papers", raw.papers.length, c.papers],
  ["achievements", raw.achievements.length, c.achievements],
  ["qa_cards", raw.qaCards.length, c.qa_cards],
  ["sources", raw.sources.length, c.sources],
  ["evidence", raw.evidence.length, c.evidence_records],
];
for (const [name, got, want] of countMap) {
  if (want != null && got !== want) err("C1", `${name} 实际 ${got}，MANIFEST 写 ${want}`);
}

/* ── id 唯一性 ────────────────────────────────────────── */
const seen = new Map();
for (const [key, arr] of Object.entries(raw)) {
  for (const it of arr) {
    if (!it.id) {
      err("I1", `${key} 有条目缺 id`);
      continue;
    }
    if (seen.has(it.id)) err("I2", `id 重复：${it.id}（${seen.get(it.id)} / ${key}）`);
    seen.set(it.id, key);
  }
}

/* ── 包内引用 ─────────────────────────────────────────── */
const peopleIds = new Set(raw.people.map((p) => p.id));
const orgIds = new Set(raw.organizations.map((o) => o.id));
const paperIds = new Set(raw.papers.map((p) => p.id));
const achIds = new Set(raw.achievements.map((a) => a.id));
const srcIds = new Set(raw.sources.map((s) => s.id));
const evIds = new Set(raw.evidence.map((e) => e.id));

for (const p of raw.people) {
  if (p.organization_id && !orgIds.has(p.organization_id))
    err("R1", `${p.id} 的 organization_id ${p.organization_id} 不存在`);
  for (const pid of p.paper_ids ?? [])
    if (!paperIds.has(pid)) err("R1", `${p.id} 引用不存在的论文 ${pid}`);
  for (const aid of p.achievement_ids ?? [])
    if (!achIds.has(aid)) err("R1", `${p.id} 引用不存在的奖项 ${aid}`);
}

for (const pa of raw.papers) {
  for (const r of pa.local_author_roles ?? [])
    if (!peopleIds.has(r.person_id)) err("R2", `${pa.id} 作者角色指向不存在的教师 ${r.person_id}`);
}

for (const a of raw.achievements) {
  for (const pos of a.local_contributor_positions ?? [])
    if (!peopleIds.has(pos.person_id)) err("R2", `${a.id} 完成人指向不存在的教师 ${pos.person_id}`);
  for (const pid of a.related_paper_ids ?? [])
    if (!paperIds.has(pid)) err("R2", `${a.id} 关联不存在的论文 ${pid}`);
}

for (const q of raw.qaCards) {
  for (const rid of q.record_ids ?? []) if (!seen.has(rid)) err("R3", `${q.id} 引用不存在的记录 ${rid}`);
}

for (const e of raw.evidence) {
  if (!seen.has(e.entity_id)) err("E1", `${e.id} 的 entity_id ${e.entity_id} 不存在`);
  for (const sid of e.source_ids ?? [])
    if (!srcIds.has(sid)) err("E1", `${e.id} 引用不存在的来源 ${sid}`);
  if (!e.claim_type) err("E2", `${e.id} 缺 claim_type（source_fact / editorial_summary 必须显式）`);
}

/* 字段级证据：记录里 field_evidence 指向的 id 必须能解到 evidence */
for (const arr of [raw.people, raw.papers, raw.achievements]) {
  for (const it of arr) {
    for (const [field, ids] of Object.entries(it.field_evidence ?? {})) {
      for (const id of Array.isArray(ids) ? ids : [ids]) {
        if (!evIds.has(id)) err("E3", `${it.id}.${field} 指向不存在的证据 ${id}`);
      }
    }
  }
}

/* ── 跨包外键：人物的楼、学院的组织，必须在父包已入库 ── */
const venuePath = join(DATA_DIR, "venue.json");
const orgPath = join(DATA_DIR, "org.json");
const venueIds = existsSync(venuePath)
  ? new Set(JSON.parse(readFileSync(venuePath, "utf8")).items.map((v) => v.id))
  : null;
const baseOrgIds = existsSync(orgPath)
  ? new Set(JSON.parse(readFileSync(orgPath, "utf8")).items.map((o) => o.id))
  : null;

if (!venueIds) warn("X0", "data/venue.json 不存在，跳过楼宇外键校验");
if (!baseOrgIds) warn("X0", "data/org.json 不存在，跳过组织外键校验");

for (const p of raw.people) {
  const vid = p.campus_association?.base_venue_id;
  if (vid && venueIds && !venueIds.has(vid))
    err("X1", `${p.id} 的 base_venue_id ${vid} 不在 venue.json 里（会变成挂空楼）`);
}
for (const o of raw.organizations) {
  const bid = o.base_org_id;
  if (bid && baseOrgIds && !baseOrgIds.has(bid))
    err("X2", `${o.id} 的 base_org_id ${bid} 不在 org.json 里`);
}

/* ── 语义红线抽查（这些是本批刻意保护的"不能升级"结论）── */
const achById = new Map(raw.achievements.map((a) => [a.id, a]));
for (const a of raw.achievements) {
  if (!a.verification_status) err("S1", `${a.id} 缺 verification_status`);
  if (a.verification_status === "author_homepage_reported_pending_organizer_confirmation") {
    if (!a.limitation) err("S2", `${a.id} 是作者自报，必须写 limitation`);
  }
}
/* 2026 年这批论文里有会议奖，不能带出 ranking / citation_count */
for (const pa of raw.papers) {
  if (pa.ranking != null) warn("S3", `${pa.id} 带 ranking=${pa.ranking}，扩展声明不采排名`);
  if (pa.citation_count != null) warn("S3", `${pa.id} 带 citation_count，扩展声明不采引用数`);
}

/* ── 报告 ─────────────────────────────────────────────── */
const stamp = new Date().toISOString();
const payload = {
  schema: "academic-namespace-1.0",
  extension_id: basename(dir),
  data_as_of: manifest.data_as_of,
  imported_at: stamp,
  source_package: parent,
  source_manifest_sha256: fingerprints["MANIFEST.json"] ?? null,
  source_file_sha256: fingerprints,
  counts: {
    people: raw.people.length,
    organizations: raw.organizations.length,
    papers: raw.papers.length,
    achievements: raw.achievements.length,
    qa_cards: raw.qaCards.length,
    sources: raw.sources.length,
    evidence: raw.evidence.length,
  },
  coverage: manifest.coverage ?? null,
  limitations: manifest.limitations ?? [],
  coverage_gaps: raw.coverageGaps ?? [],
  /* 原样搬运，不做规整 */
  people: raw.people,
  organizations: raw.organizations,
  papers: raw.papers,
  achievements: raw.achievements,
  qa_cards: raw.qaCards,
  sources: raw.sources,
  evidence: raw.evidence,
};

if (CHECK) {
  if (!existsSync(OUT)) {
    console.log("academic.json 不存在 → 需要导入");
    process.exit(0);
  }
  const old = JSON.parse(readFileSync(OUT, "utf8"));
  const same =
    old.source_manifest_sha256 === payload.source_manifest_sha256 &&
    JSON.stringify(old.source_file_sha256) === JSON.stringify(payload.source_file_sha256);
  console.log(same ? "资料未变，无需重导" : "资料已变 → 需要重导");
  process.exit(same ? 0 : 1);
}

console.log(`学术扩展：${basename(dir)}  （基准 ${payload.data_as_of}）`);
console.log(
  `  教师 ${payload.counts.people} | 单位 ${payload.counts.organizations} | 论文 ${payload.counts.papers} | ` +
    `奖项 ${payload.counts.achievements} | 问答卡 ${payload.counts.qa_cards} | 来源 ${payload.counts.sources} | 证据 ${payload.counts.evidence}`,
);

if (warns.length) {
  console.log(`\n⚠ ${warns.length} 个提醒`);
  for (const w of warns) console.log(`  [${w.code}] ${w.msg}`);
}

if (errors.length) {
  console.log(`\n✗ ${errors.length} 个错误，拒绝写入`);
  for (const e of errors) console.log(`  [${e.code}] ${e.msg}`);
  process.exit(1);
}

console.log("\n✓ 引用完整性、跨包外键、语义红线全部通过");

if (!WRITE) {
  console.log("\n干跑结束。加 --write 才会写 data/academic.json（不触碰 venue/org/event 主表）。");
  process.exit(0);
}

if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
writeFileSync(OUT, JSON.stringify(payload, null, 1));
console.log(`\n已写入 ${OUT}`);
