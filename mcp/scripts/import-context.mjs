#!/usr/bin/env node
/**
 * 把「place-context 离线快照」导入为本 MCP 的统一事实投影。
 *
 *   node scripts/import-context.mjs <快照目录>            # 干跑：只校验，不写盘
 *   node scripts/import-context.mjs <快照目录> --write    # 写入 data/place-context/
 *   node scripts/import-context.mjs <快照目录> --check    # 只比对是否漂移，不写盘
 *
 * 三个设计要点，都是踩过坑才这么写的：
 *
 * 1) **投影不是拷贝**。原始快照按可读性带缩进，写进本仓库时压成单行；
 *    内容一字不改，只改序列化方式。claims/evidence/sources 是证据链本体，
 *    裁字段就等于裁掉「这句话凭什么能说」。
 * 2) **写盘前先证明引用闭合**。claim → evidence → source 三级都要能在本批内解析；
 *    断一环，工具就会输出一个点不开的证据，而答案看起来完全正常。
 * 3) **记下旧四表指纹**。学术/场所工具仍读 data/venue.json 那套四表，
 *    如果它们和快照表述不一致，就是「两套事实副本」——这里把指纹写进 meta，
 *    并加 --check 比对，漂移能立刻发现，而不是等答案自相矛盾。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = join(ROOT, "data");
const OUT = join(DATA, "place-context");

const CONTRACT_SCHEMA = "place-context-snapshot-0.1";
const REV_RE = /^[a-z0-9_]{6,64}$/i;

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const srcArg = args.find((a) => !a.startsWith("--"));
const WRITE = flags.has("--write");
const CHECK = flags.has("--check");

if (!srcArg) {
  console.error("用法: node scripts/import-context.mjs <快照目录> [--write|--check]");
  process.exit(2);
}
const SRC = resolve(srcArg);

/* ---------- 读取 ---------- */
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const sha256 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const sha256Text = (t) => createHash("sha256").update(t).digest("hex");

if (!existsSync(join(SRC, "MANIFEST.json"))) {
  console.error(`不是有效的快照目录：缺 MANIFEST.json（${SRC}）`);
  process.exit(2);
}

const errors = [];
const warns = [];
const err = (code, msg) => errors.push({ code, msg });
const warn = (code, msg) => warns.push({ code, msg });

const manifest = readJson(join(SRC, "MANIFEST.json"));
if (manifest.schema_version !== CONTRACT_SCHEMA) {
  warn(
    "S0",
    `schema_version 是「${manifest.schema_version}」，本导入器按 ${CONTRACT_SCHEMA} 编写——字段新增通常无碍，语义变更需先看 SCHEMA.md`,
  );
}
if (!REV_RE.test(String(manifest.knowledge_revision ?? ""))) {
  err("S1", `knowledge_revision 不合法：「${manifest.knowledge_revision}」`);
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(String(manifest.as_of ?? ""))) {
  err("S1", `as_of 应为 YYYY-MM-DD，实际「${manifest.as_of}」`);
}
if (manifest.scope_id !== "z_yuquan") {
  err("S2", `scope_id 应为 z_yuquan，实际「${manifest.scope_id}」——导入器只处理玉泉快照`);
}

const FILES = {
  entities: "entities.json",
  claims: "claims.json",
  evidence: "evidence.json",
  sources: "sources.json",
  coverage: "coverage.json",
  gaps: "coverage-gaps.json",
  conflicts: "conflicts.json",
};
const raw = {};
for (const [k, f] of Object.entries(FILES)) {
  const p = join(SRC, f);
  if (!existsSync(p)) {
    if (k === "conflicts" || k === "gaps") {
      warn("S3", `${f} 不存在，按空处理`);
      raw[k] = [];
    } else {
      err("S3", `${f} 不存在（必需）`);
      raw[k] = null;
    }
    continue;
  }
  raw[k] = readJson(p);
}
if (errors.length) {
  report();
  process.exit(1);
}

const entities = raw.entities;
const claims = raw.claims;
const evidence = raw.evidence;
const sources = raw.sources;

/* ---------- 结构检查 ---------- */
const REQUIRED_KEYS = {
  entities: ["id", "name", "kind"],
  claims: ["id", "subject_id", "predicate", "evidence_ids", "revision_id"],
  evidence: ["id", "source_ids", "claim_type"],
  sources: ["id", "url", "retrieved_at"],
};
for (const [k, keys] of Object.entries(REQUIRED_KEYS)) {
  const arr = raw[k];
  if (!Array.isArray(arr)) {
    err("S4", `${k} 应为数组，实际 ${typeof arr}`);
    continue;
  }
  const miss = keys.filter((key) => !(key in (arr[0] ?? {})));
  if (miss.length) err("S4", `${k} 缺字段：${miss.join(", ")}`);
}

const entById = new Map(entities.map((e) => [e.id, e]));
const evById = new Map(evidence.map((e) => [e.id, e]));
const srcById = new Map(sources.map((s) => [s.id, s]));

if (entById.size !== entities.length) err("S5", `实体 id 重复：${entities.length - entById.size} 个`);
if (evById.size !== evidence.length) err("S5", `证据 id 重复：${evidence.length - evById.size} 个`);
if (srcById.size !== sources.length) err("S5", `来源 id 重复：${sources.length - srcById.size} 个`);

/* 计数与 MANIFEST 对齐：不对齐说明快照是拼接出来的，不是同一修订的完整发布 */
const countMap = { entities: entities.length, claims: claims.length, evidence: evidence.length, sources: sources.length };
for (const [k, n] of Object.entries(manifest.counts ?? {})) {
  if (countMap[k] != null && countMap[k] !== n) {
    err("S6", `计数不符：MANIFEST 说 ${k}=${n}，实际 ${countMap[k]}——快照可能被改过或拼接，先查 MANIFEST 而不是硬导`);
  }
}

/* ---------- 引用闭合 ---------- */
let danglingSubject = 0;
let danglingObject = 0;
let danglingEvidence = 0;
let danglingSource = 0;
let revMismatch = 0;
for (const c of claims) {
  if (!entById.has(c.subject_id)) danglingSubject++;
  if (c.object_id && !entById.has(c.object_id)) danglingObject++;
  for (const e of c.evidence_ids ?? []) if (!evById.has(e)) danglingEvidence++;
  if (c.revision_id && c.revision_id !== manifest.knowledge_revision) revMismatch++;
}
for (const e of evidence) {
  for (const s of e.source_ids ?? []) if (!srcById.has(s)) danglingSource++;
}
if (danglingSubject) err("R1", `${danglingSubject} 条 claim 的 subject_id 在 entities 里不存在`);
if (danglingObject) err("R2", `${danglingObject} 条 claim 的 object_id 在 entities 里不存在（关系会指向空实体）`);
if (danglingEvidence) err("R3", `${danglingEvidence} 处 claim→evidence 引用断裂（证据链会点不开）`);
if (danglingSource) err("R4", `${danglingSource} 处 evidence→source 引用断裂（来源会点不开）`);
if (revMismatch) err("R5", `${revMismatch} 条 claim 的 revision_id 与 MANIFEST 不一致——不是同一修订，不能混装`);

/* 无证据的主张：不是硬错，但必须在报告里看得见 */
const noEvidence = claims.filter((c) => !(c.evidence_ids ?? []).length);
if (noEvidence.length) {
  warn("R6", `${noEvidence.length} 条 claim 没有 evidence_ids（如 ${noEvidence.slice(0, 3).map((c) => c.id).join(", ")}）`);
}

/* 语义红线：这几类内容最容易在工程里被写坏，导入时只做"存在性"提醒 */
const legacyOnly = claims.filter((c) => String(c.predicate).startsWith("legacy.")).length;
const authorOf = claims.filter((c) => c.predicate === "author_of");
const roleMissing = authorOf.filter((c) => !c.qualifiers?.role);
if (roleMissing.length) warn("L1", `${roleMissing.length} 条 author_of 没写作者角色，回答时无法区分第一/通讯作者`);
const events = claims.filter((c) => c.predicate === "scheduled_event");
const noWindow = events.filter((c) => !c.value?.start_at || !c.value?.end_at);
if (noWindow.length) warn("L2", `${noWindow.length} 条 scheduled_event 缺完整起止时间`);

/* ---------- 旧四表指纹（统一事实来源的可核对锚点） ---------- */
const LEGACY = ["venue.json", "org.json", "event.json", "zone.json"];
const legacyPrint = {};
for (const f of LEGACY) {
  const p = join(DATA, f);
  if (existsSync(p)) legacyPrint[f] = sha256(p);
}
const legacyFingerprint = sha256Text(JSON.stringify(legacyPrint));

/* ---------- 投影 ---------- */
const minify = (o) => JSON.stringify(o);
const payload = {
  "entities.json": minify(entities),
  "claims.json": minify(claims),
  "evidence.json": minify(evidence),
  "sources.json": minify(sources),
  "coverage.json": minify(raw.coverage),
  "coverage-gaps.json": minify(raw.gaps),
  "conflicts.json": minify(raw.conflicts),
};
const fileMeta = {};
for (const [f, text] of Object.entries(payload)) {
  fileMeta[f] = { bytes: Buffer.byteLength(text), sha256: sha256Text(text) };
}

const meta = {
  contract_version: "place-context-projection-0.1",
  schema_version: manifest.schema_version,
  knowledge_revision: manifest.knowledge_revision,
  scope_id: manifest.scope_id,
  data_as_of: manifest.as_of,
  timezone: manifest.timezone ?? "Asia/Shanghai",
  release_kind: manifest.release_kind ?? null,
  runtime_deployed: manifest.runtime_deployed ?? null,
  imported_at: new Date().toISOString().slice(0, 10),
  source_dir: SRC,
  counts: countMap,
  not_claimed: manifest.not_claimed ?? [],
  files: fileMeta,
  legacy_fingerprint: legacyFingerprint,
  legacy_files: legacyPrint,
  legacy_claims: legacyOnly,
};

/* ---------- 输出 ---------- */
function report() {
  console.log(`快照：${SRC}`);
  console.log(
    `修订：${manifest.knowledge_revision} | 截止：${manifest.as_of} | 实体 ${countMap.entities} / 主张 ${countMap.claims} / 证据 ${countMap.evidence} / 来源 ${countMap.sources}`,
  );
  console.log(`旧输入继承主张（legacy.*）：${legacyOnly} 条 | 活动排期：${events.length} 条 | 作者关系：${authorOf.length} 条`);
  console.log(`旧四表指纹：${legacyFingerprint.slice(0, 16)}…`);
  if (errors.length) {
    console.log(`\n✗ ${errors.length} 个错误（阻断）`);
    for (const e of errors) console.log(`  [${e.code}] ${e.msg}`);
  } else {
    console.log("\n✓ 引用闭合与修订一致性检查通过");
  }
  if (warns.length) {
    console.log(`\n⚠ ${warns.length} 个警告（不阻断）`);
    for (const w of warns) console.log(`  [${w.code}] ${w.msg}`);
  }
}

if (!WRITE && !CHECK) {
  report();
  console.log("\n（干跑：未写盘。确认无误后加 --write）");
  process.exit(errors.length ? 1 : 0);
}

if (CHECK) {
  report();
  const metaPath = join(OUT, "meta.json");
  if (!existsSync(metaPath)) {
    console.log(`\n当前尚未导入（${OUT} 不存在）→ 用 --write 首次导入`);
    process.exit(errors.length ? 1 : 0);
  }
  const old = readJson(metaPath);
  const sameRev = old.knowledge_revision === meta.knowledge_revision;
  const drift = Object.keys(fileMeta).filter((f) => old.files?.[f]?.sha256 !== fileMeta[f].sha256);
  console.log(`\n已导入修订：${old.knowledge_revision} | 导入日期：${old.imported_at}`);
  if (sameRev && !drift.length) {
    console.log("✓ 内容与磁盘投影一致，无需重导");
  } else {
    console.log(`✗ 已漂移：修订${sameRev ? "相同" : "变更"}；文件差异 ${drift.length} 个${drift.length ? "：" + drift.join(", ") : ""}`);
    if (sameRev && drift.length) {
      console.log("  修订号相同但内容变了 —— 这是快照被就地改过，先问采集方要新修订号，不要直接覆盖。");
    }
  }
  const legacyDrift = LEGACY.filter((f) => existsSync(join(DATA, f)) && legacyPrint[f] !== old.legacy_files?.[f]);
  if (legacyDrift.length) {
    console.log(`✗ 旧四表已变更（${legacyDrift.join(", ")}）→ 快照投影与场所/学术工具事实不同源，需重导或重新投影`);
  }
  process.exit(sameRev && !drift.length && !legacyDrift.length ? 0 : 1);
}

if (errors.length) {
  report();
  console.error("\n存在阻断错误，未写盘。");
  process.exit(1);
}

mkdirSync(OUT, { recursive: true });
for (const [f, text] of Object.entries(payload)) writeFileSync(join(OUT, f), text);
writeFileSync(join(OUT, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
report();
console.log(`\n✓ 已写入 ${OUT}`);
console.log(`  ${Object.entries(fileMeta).map(([f, m]) => `${f} ${(m.bytes / 1e6).toFixed(2)}MB`).join(" | ")}`);
