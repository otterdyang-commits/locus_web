/**
 * place-context 查询层：统一事实读取 + 证据链 + 状态语义。
 *
 * 与 store.mjs / academic.mjs 的关系：
 *   store.mjs    旧四表（venue/org/event/zone），供界面与既有工具用；
 *   academic.mjs 上一批学术扩展（人物/论文/奖项），自带元字段；
 *   context.mjs  本批 place-context 快照（实体/主张/证据/来源），
 *                **唯一持有「凭什么这么说」的一层**。
 *
 * 三条硬约束写死在代码里，不靠提示词自觉：
 *   1) 任何主张都和证据、来源一起返回；没有证据可指的主张降级标注，不静默当事实。
 *   2) 状态只能是 STATUS 里那七个；本层**永不返回 ok** —— 全校完整度是 null，
 *      "ok" 等于宣称普查完毕，我们没有这个资格。
 *   3) 分页按预算在条目边界切割，游标绑定查询+scope+修订；
 *      不合法游标返回 conflict，绝不悄悄从头开始。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = join(ROOT, "data", "place-context");

export const PROVIDER_ID = "zju-yuquan-context";
export const CONTRACT = "context-0.1";
export const STATUS = Object.freeze([
  "ok",
  "partial",
  "empty",
  "unknown",
  "conflict",
  "blocked",
  "failed",
]);
export const MAX_HOPS = 2;
const DEFAULT_MAX_BYTES = 24000;
const VALUE_CAP = 600;

let cache = null;

export function resetContextCache() {
  cache = null;
}

function readJson(p) {
  return JSON.parse(readFileSync(p, "utf8"));
}

export function contextAvailable() {
  return existsSync(join(DIR, "meta.json"));
}

export function loadContext() {
  if (cache) return cache;
  if (!contextAvailable()) return null;
  const meta = readJson(join(DIR, "meta.json"));
  const entities = readJson(join(DIR, "entities.json"));
  const claims = readJson(join(DIR, "claims.json"));
  const evidence = readJson(join(DIR, "evidence.json"));
  const sources = readJson(join(DIR, "sources.json"));
  const coverage = readJson(join(DIR, "coverage.json"));
  const gaps = readJson(join(DIR, "coverage-gaps.json"));
  const conflicts = readJson(join(DIR, "conflicts.json"));

  const entById = new Map(entities.map((e) => [e.id, e]));
  const claimById = new Map(claims.map((c) => [c.id, c]));
  const bySubject = new Map();
  const byObject = new Map();
  const byPredicate = new Map();
  for (const c of claims) {
    if (!bySubject.has(c.subject_id)) bySubject.set(c.subject_id, []);
    bySubject.get(c.subject_id).push(c);
    if (c.object_id) {
      if (!byObject.has(c.object_id)) byObject.set(c.object_id, []);
      byObject.get(c.object_id).push(c);
    }
    if (!byPredicate.has(c.predicate)) byPredicate.set(c.predicate, []);
    byPredicate.get(c.predicate).push(c);
  }
  const evById = new Map(evidence.map((e) => [e.id, e]));
  const srcById = new Map(sources.map((s) => [s.id, s]));

  /* 名称索引：全名 + 别名，方向双向匹配由查询时处理 */
  const nameIndex = new Map(); // casefold term -> Set<entity id>
  const addTerm = (term, id) => {
    const k = String(term ?? "").trim().toLowerCase();
    if (k.length < 2) return;
    if (!nameIndex.has(k)) nameIndex.set(k, new Set());
    nameIndex.get(k).add(id);
  };
  for (const e of entities) {
    addTerm(e.name, e.id);
    for (const a of e.aliases ?? []) addTerm(a, e.id);
  }

  cache = {
    meta,
    entities,
    claims,
    evidence,
    sources,
    coverage,
    gaps: Array.isArray(gaps) ? gaps : (gaps.items ?? []),
    conflicts: Array.isArray(conflicts) ? conflicts : (conflicts.items ?? []),
    entById,
    claimById,
    evById,
    srcById,
    bySubject,
    byObject,
    byPredicate,
    nameIndex,
    today: todayInTz(meta.timezone),
  };
  return cache;
}

function todayInTz(tz = "Asia/Shanghai") {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/* ── 时间语义 ─────────────────────────────────────────────
   四件事必须分开：抓取日(checked_date)、事实发生(observed_at / value.start_at)、
   声明有效期(valid_from/valid_until)、以及"现在能不能用"。
   抓取日永远不能把旧地址变新 —— 这是本层最容易写坏的地方。 */
export function classifyClaim(c, today = todayInTz()) {
  const from = c.valid_from ?? null;
  const until = c.valid_until ?? null;
  if (until && until < today) return { state: "window_expired", usable_now: false };
  if (from && from > today) return { state: "not_yet_valid", usable_now: false };
  if (from || until) return { state: "current_window", usable_now: true };
  switch (c.temporal_status) {
    case "historical":
      return { state: "historical", usable_now: false };
    case "undated_source_statement":
      return { state: "undated_source_statement", usable_now: null };
    case "undated_or_unverified_current":
      return { state: "undated_current_claim", usable_now: null };
    default:
      return { state: "unknown_temporal", usable_now: null };
  }
}

const TEMPORAL_NOTE = {
  window_expired: "声明有效期已过，只能作为历史记录引用",
  not_yet_valid: "声明有效期尚未开始",
  current_window: "在声明有效期内",
  historical: "历史事实，可引用但不能当作现状",
  undated_source_statement: "来源有陈述但未标注日期，不能推定现在成立",
  undated_current_claim: "旧资料列为现状但无更新日期，不能推定今天仍成立",
  unknown_temporal: "时间语义未知",
};

export function claimView(c, ctx = loadContext(), valueCap = VALUE_CAP) {
  const t = classifyClaim(c, ctx.today);
  const raw = c.value === null || c.value === undefined ? null : JSON.stringify(c.value);
  /* 超长值（如 legacy.narrative）截断成字符串并显式标注：
     不静默丢、不假装完整，也不把半截 JSON 当真值返回。 */
  const long = raw && raw.length > valueCap;
  return {
    id: c.id,
    subject_id: c.subject_id,
    predicate: c.predicate,
    object_id: c.object_id ?? null,
    value: long ? raw.slice(0, valueCap) : c.value,
    value_truncated: long || undefined,
    value_bytes: long ? Buffer.byteLength(raw, "utf8") : undefined,
    qualifiers: c.qualifiers ?? {},
    claim_kind: c.claim_kind ?? null,
    temporal_status: c.temporal_status ?? null,
    temporal: { ...t, note: TEMPORAL_NOTE[t.state] ?? null },
    valid_from: c.valid_from ?? null,
    valid_until: c.valid_until ?? null,
    checked_date: c.checked_date ?? null,
    observed_at: c.observed_at ?? null,
    review_status: c.review_status ?? null,
    current_use: c.current_use ?? null,
    evidence_ids: c.evidence_ids ?? [],
    revision_id: c.revision_id ?? null,
  };
}

function evidenceView(e) {
  if (!e) return null;
  const v = e.value === null || e.value === undefined ? null : String(e.value);
  return {
    id: e.id,
    entity_id: e.entity_id,
    field: e.field,
    value: v && v.length > 400 ? v.slice(0, 400) : v,
    value_truncated: v && v.length > 400 ? true : undefined,
    /* 两批证据字段不同：旧输入有 claim_type/temporal_status，新采集用
       evidence_type/checked_date。两种都要原样保留，不能统一成一种。 */
    claim_type: e.claim_type ?? null,
    evidence_type: e.evidence_type ?? null,
    temporal_status: e.temporal_status ?? null,
    retrieved_at: e.retrieved_at ?? e.checked_date ?? null,
    checked_date: e.checked_date ?? null,
    review_status: e.review_status ?? null,
    confidence: e.confidence ?? null,
    record_origin: e.record_origin ?? null,
    source_snapshot_key: e.source_snapshot_key ?? null,
    migration_review: e.migration_review ?? null,
    source_ids: e.source_ids ?? [],
  };
}

function sourceView(s) {
  if (!s) return null;
  return {
    id: s.id,
    title: s.title,
    url: s.url,
    retrieved_at: s.retrieved_at ?? null,
    published_at: s.published_at ?? null,
    access_status: s.access_status ?? null,
    source_type: s.source_type ?? null,
    grade: s.grade ?? null,
    permission_status: s.permission_status ?? null,
    usage_scope: s.usage_scope ?? null,
    commercial_reuse_authorization: s.commercial_reuse_authorization ?? null,
    note: s.note ?? null,
  };
}

/* ── 信封 ───────────────────────────────────────────────── */
function baseEnvelope(ctx, status, { query = {}, claims = [], limitations = [], payload = null, pagination = null }) {
  if (!STATUS.includes(status)) throw new Error(`非法状态：${status}`);
  if (status === "unknown" && payload && Object.keys(payload).length) {
    /* unknown 不许带业务载荷：带了就等于"不确定但又给了结论"，调用方无从判断。 */
    payload = null;
  }
  const usedClaims = claims.map((c) => (c.predicate ? claimView(c, ctx) : c));
  const evIds = new Set();
  for (const c of usedClaims) for (const e of c.evidence_ids ?? []) evIds.add(e);
  const srcIds = new Set();
  for (const id of evIds) {
    const e = ctx.evById.get(id);
    if (!e) continue;
    for (const s of e.source_ids ?? []) srcIds.add(s);
  }
  return {
    contract_version: CONTRACT,
    provider_id: PROVIDER_ID,
    resource_id: ctx.meta.scope_id,
    scope_id: ctx.meta.scope_id,
    revision: ctx.meta.knowledge_revision,
    knowledge_revision: ctx.meta.knowledge_revision,
    data_as_of: ctx.meta.data_as_of,
    status,
    query,
    payload,
    claims: usedClaims,
    evidence: [...evIds].sort().map((id) => evidenceView(ctx.evById.get(id))).filter(Boolean),
    sources: [...srcIds].sort().map((id) => sourceView(ctx.srcById.get(id))).filter(Boolean),
    limitations,
    coverage: {
      whole_campus_completeness: ctx.coverage?.whole_campus_completeness ?? null,
      open_gap_ids: ctx.coverage?.open_gap_ids ?? [],
    },
    pagination,
    provenance: {
      snapshot_schema: ctx.meta.schema_version,
      projection_imported_at: ctx.meta.imported_at,
      legacy_fingerprint: ctx.meta.legacy_fingerprint,
      release_kind: ctx.meta.release_kind,
    },
  };
}

function unavailable(toolName) {
  /* 形状必须与正常信封一致：声明了 outputSchema 的工具，缺字段会直接变成协议错误，
     调用方看到的是"工具坏了"而不是"没导入数据"。 */
  return {
    contract_version: CONTRACT,
    provider_id: PROVIDER_ID,
    resource_id: "z_yuquan",
    scope_id: "z_yuquan",
    revision: "unavailable",
    knowledge_revision: "unavailable",
    data_as_of: null,
    status: "failed",
    query: { tool: toolName },
    payload: null,
    claims: [],
    evidence: [],
    sources: [],
    limitations: [
      "place-context 投影未导入：先运行 node scripts/import-context.mjs <快照目录> --write",
    ],
    coverage: { whole_campus_completeness: null, open_gap_ids: [] },
    pagination: null,
    provenance: null,
  };
}

/* ── 分页与预算 ─────────────────────────────────────────── */
function bytes(o) {
  return Buffer.byteLength(JSON.stringify(o), "utf8");
}

function fingerprint(query) {
  return createHash("sha256").update(JSON.stringify(query)).digest("hex").slice(0, 16);
}

function encodeCursor({ offset, key, revision, scope }) {
  return Buffer.from(JSON.stringify({ o: offset, k: key, r: revision, s: scope }), "utf8").toString("base64url");
}

function decodeCursor(cursor) {
  try {
    const o = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
    if (typeof o.o !== "number" || typeof o.k !== "string") return null;
    return o;
  } catch {
    return null;
  }
}

/**
 * 按字节预算分页：**先按条目边界取一段，再整包测量，超了就按比例回退**。
 * 不能只算条目本身——claim/evidence/sources 是随结果一起返回的，
 * 只量 payload 必然超（实测 8KB 预算出了 16KB 包，被连接器 RESULT_TOO_LARGE 拒掉）。
 * 也不能整体截断 JSON：那等于悄悄丢证据。这里只在条目边界收手，并如实给出 cursor。
 */
function pack(ctx, status, opts, items, { cursor, key, scope, maxBytes, claimsOf = () => [], build }) {
  const limit = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_BYTES);
  const offset = Math.min(cursor?.o ?? 0, items.length);
  const total = items.length;
  let n = Math.min(total - offset, 200);
  let env;
  let size;
  const make = (k) => {
    const slice = items.slice(offset, offset + k);
    return baseEnvelope(ctx, status, { ...opts, payload: build(slice), claims: claimsOf(slice) });
  };
  if (n <= 0) {
    env = make(0);
    size = bytes(env);
    return { envelope: env, hasMore: false, nextCursor: null, offset, returned: 0, limit, bytes: size };
  }
  env = make(n);
  size = bytes(env);
  let guard = 0;
  while (size > limit && n > 1 && guard++ < 40) {
    const next = Math.max(1, Math.min(n - 1, Math.floor((n * limit) / size)));
    n = next;
    env = make(n);
    size = bytes(env);
  }
  const nextIndex = offset + n;
  const hasMore = nextIndex < total;
  if (hasMore) {
    env.pagination = {
      cursor: encodeCursor({ offset: nextIndex, key, revision: ctx.meta.knowledge_revision, scope }),
      has_more: true,
      returned: n,
      offset,
      total,
      max_bytes: limit,
      bytes: size,
    };
  } else {
    env.pagination = {
      cursor: null,
      has_more: false,
      returned: n,
      offset,
      total,
      max_bytes: limit,
      bytes: size,
    };
  }
  return { envelope: env, hasMore, nextCursor: env.pagination.cursor, offset, returned: n, limit, bytes: size };
}

function cursorProblem(ctx, cursor, key, scope) {
  if (!cursor) return null;
  const c = decodeCursor(cursor);
  if (!c) return "游标不可解析";
  if (c.r !== ctx.meta.knowledge_revision) return `游标属于修订 ${c.r}，当前修订 ${ctx.meta.knowledge_revision}`;
  if (c.s !== scope) return `游标作用域为 ${c.s}，当前 ${scope}`;
  if (c.k !== key) return "游标绑定的查询条件与本次不同（翻页必须沿用同一查询）";
  return null;
}

function scopeGate(ctx, scope) {
  if (!scope) return null;
  const wanted = String(scope).trim().toLowerCase();
  const ok = ["z_yuquan", "yuquan", "浙江大学玉泉校区", "玉泉校区"];
  if (!ok.includes(wanted)) {
    return `本投影只覆盖玉泉校区（z_yuquan），收到的 scope 是「${scope}」`;
  }
  return null;
}

/* ── 实体摘要 ───────────────────────────────────────────── */
function orgNameOf(ctx, id) {
  if (!id) return null;
  const o = ctx.entById.get(id);
  return o ? { id: o.id, name: o.name } : { id, name: null };
}

function briefEntity(ctx, e, matchedOn = []) {
  const out = {
    id: e.id,
    kind: e.kind,
    name: e.name,
    aliases: e.aliases?.length ? e.aliases : undefined,
    subtype: e.subtype ?? undefined,
    matched_on: matchedOn.length ? matchedOn : undefined,
  };
  if (e.kind === "person") {
    const org = e.organization_context ? ctx.entById.get(e.organization_context) : null;
    out.organization = e.organization_context
      ? { id: e.organization_context, name: org?.name ?? null }
      : null;
    out.identity_status = e.identity_status ?? null;
  }
  if (e.kind === "place") {
    const parent = (ctx.bySubject.get(e.id) ?? []).find((c) => c.predicate === "part_of");
    if (parent?.object_id) out.parent = orgNameOf(ctx, parent.object_id);
  }
  return out;
}

const KIND_LABEL = {
  scope: "校区范围",
  place: "场所/房间",
  person: "人物",
  organization: "机构",
  work: "成果",
  event: "事件/活动",
  recognition: "荣誉",
  rule: "规则",
  service: "服务",
  topic: "主题",
  legacy_reference: "旧资料引用",
};

/* 谓词是英文的，用户是中文的。「专利」「开放时间」这类词不会出现在任何 name 或 value 里，
   但对应用户真正要找的那批对象。所以给一张谓词提示表——只做"去哪类主张里找"，
   不改任何取值，也不替用户下结论。 */
const PREDICATE_HINTS = [
  { term: "专利", predicates: ["college_listed_patent_metadata"] },
  { term: "论文", predicates: ["author_of", "bibliography.title"] },
  { term: "文章", predicates: ["author_of", "bibliography.title"] },
  { term: "活动", predicates: ["scheduled_event"] },
  { term: "讲座", predicates: ["scheduled_event"] },
  { term: "论坛", predicates: ["scheduled_event"] },
  { term: "开放时间", predicates: ["published_service_hours"] },
  { term: "几点", predicates: ["published_service_hours"] },
  { term: "关门", predicates: ["published_service_hours"] },
  { term: "规则", predicates: ["subject_to_rule", "published_entry_rule"] },
  { term: "须知", predicates: ["published_entry_rule", "subject_to_rule"] },
  { term: "办公室", predicates: ["published_office_address", "published_office_at"] },
  { term: "办公", predicates: ["published_office_address", "published_office_at"] },
  { term: "研究方向", predicates: ["profile.research_topics_text", "research_topics_text", "college_profile.research_topics_text"] },
  { term: "服务", predicates: ["published_service_terms", "published_service_hours"] },
];

/* ── 1. 检索 ────────────────────────────────────────────── */

/* 领域同义词表：只为"同一个东西的不同叫法"服务，不补任何事实。
   实测「访客Wi-Fi」查不到「玉泉访客无线网络」——中文用户不会照抄官方名。 */
const TERM_GLOSSARY = [
  [/wi[\s-]?fi|wlan|无线网|无线局域网/g, "无线网络"],
  [/咖啡店|咖啡厅|咖啡/g, "咖啡"],
];

function normalizeQuery(query) {
  let s = String(query ?? "").trim().toLowerCase();
  for (const [re, to] of TERM_GLOSSARY) s = s.replace(re, to);
  return s.replace(/\s+/g, "");
}

/** 最长公共子串长度（滚动数组，用于短串，成本可控） */
function lcsLen(a, b) {
  if (!a || !b) return 0;
  const m = a.length;
  const n = b.length;
  let prev = new Uint16Array(n + 1);
  let cur = new Uint16Array(n + 1);
  let best = 0;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : 0;
      if (cur[j] > best) best = cur[j];
    }
    [prev, cur] = [cur, prev];
    cur.fill(0);
  }
  return best;
}

export function searchContext({ query, kinds, limit = 20, cursor, max_bytes, scope } = {}) {
  const ctx = loadContext();
  if (!ctx) return unavailable("search_context");
  const blocked = scopeGate(ctx, scope);
  if (blocked) {
    return baseEnvelope(ctx, "blocked", {
      query: { query, kinds: kinds ?? null },
      limitations: [blocked, "跨校区/跨作用域查询需要重新采集该范围的快照，不能用玉泉数据代替。"],
    });
  }
  const q = normalizeQuery(query);
  if (q.length < 2) {
    return baseEnvelope(ctx, "failed", {
      query: { query },
      limitations: ["检索词至少 2 个字符"],
    });
  }
  const key = fingerprint({ t: "search", q, kinds: kinds ?? null });
  const bad = cursorProblem(ctx, cursor, key, "z_yuquan");
  if (bad) {
    return baseEnvelope(ctx, "conflict", {
      query: { query, cursor },
      limitations: [bad, "游标不合法时不返回任何条目，避免重复或漏项被当成完整结果。"],
    });
  }

  const wantKinds = kinds?.length ? new Set(kinds) : null;
  const scored = new Map();
  const whyClaim = new Map(); // 实体 id -> 让它命中的那条主张，用于回答"为什么搜到它"
  const bump = (id, field, weight, claim = null) => {
    if (!scored.has(id)) scored.set(id, { id, score: 0, fields: new Set() });
    const s = scored.get(id);
    s.score += weight;
    s.fields.add(field);
    if (claim && !whyClaim.has(id)) whyClaim.set(id, claim.id);
  };

  /* ① 名称/别名：正向包含 + 反向包含（模型常把口语名规范化成长名）
        + 双字覆盖兜底（「访客网络」对「玉泉访客无线网络」这种断了两个字的说法）。
        中文没有空格，只做 substring 必然漏 —— 双字覆盖率是这里性价比最高的一招。 */
  const bigrams = (s) => {
    const out = [];
    for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
    return out;
  };
  const qB = q.length >= 3 ? bigrams(q) : [];
  const qThreshold = qB.length <= 2 ? 0.5 : 0.6;
  for (const [term, ids] of ctx.nameIndex) {
    if (term === q) for (const id of ids) bump(id, "name_exact", 10);
    else if (term.includes(q)) for (const id of ids) bump(id, "name_contains", 6);
    else if (q.includes(term) && term.length >= 3) for (const id of ids) bump(id, "name_reverse_contains", 5);
    else if (qB.length && term.length >= 3) {
      const hit = qB.filter((b) => term.includes(b)).length;
      if (hit / qB.length >= qThreshold) for (const id of ids) bump(id, "name_bigram_overlap", 3);
    }
  }

  /* ①-b 谓词提示：中文问法 → 英文谓词（"专利"去 patent 主张里找） */
  for (const hint of PREDICATE_HINTS) {
    if (!q.includes(hint.term)) continue;
    let n = 0;
    for (const p of hint.predicates) {
      for (const c of ctx.byPredicate.get(p) ?? []) {
        if (n++ > 120) break;
        bump(c.subject_id, `predicate:${p}`, 2, c);
      }
      if (n > 120) break;
    }
  }

  /* ② 主张原文：补「磁定位」「访客无线网络」这类描述性词 */
  if (scored.size < 40) {
    let scanned = 0;
    for (const c of ctx.claims) {
      if (scanned++ > 9000) break;
      if (typeof c.value !== "string") continue;
      if (c.value.length > 160) continue;
      const v = c.value.toLowerCase();
      if (v.includes(q)) {
        bump(c.subject_id, `claim:${c.predicate}`, 2, c);
        continue;
      }
      if (qB.length && v.length >= 3) {
        const hit = qB.filter((b) => v.includes(b)).length;
        if (hit / qB.length >= 0.7) {
          bump(c.subject_id, `claim_bigram:${c.predicate}`, 1, c);
          continue;
        }
      }
      /* 短值整段落在长问句里：「磁定位医疗机器人」要能命中值「磁定位」。
         只看"值的多少比例被问句覆盖"，不看问句有多长——反之必然漏。 */
      if (v.length >= 3 && v.length <= 40 && q.length >= 3) {
        const L = lcsLen(v, q);
        if (L >= 3 && L / v.length >= 0.5) bump(c.subject_id, `claim_partial:${c.predicate}`, 1, c);
      }
    }
  }

  /* ③ 长问句兜底：整句撞不上时，切 3 字窗，只收"够具体"的窗（命中 ≤8 条）。
        不这么做，用户问「磁定位医疗机器人」这种带修饰词的长短语就一条都出不来；
        但全收又会把「机器人」这类高频词的结果灌满，所以用命中数当特异性闸门。 */
  if (scored.size === 0 && q.length >= 6) {
    const windows = new Set();
    for (let i = 0; i + 3 <= q.length; i++) windows.add(q.slice(i, i + 3));
    for (const w of windows) {
      const hits = [];
      for (const c of ctx.claims) {
        if (typeof c.value !== "string" || c.value.length > 160) continue;
        if (c.value.toLowerCase().includes(w)) hits.push(c);
        if (hits.length > 8) break;
      }
      if (hits.length && hits.length <= 8) for (const c of hits) bump(c.subject_id, `window:${w}`, 2, c);
    }
  }

  let items = [...scored.values()]
    .map((s) => ({ ...s, entity: ctx.entById.get(s.id) }))
    .filter((s) => s.entity)
    .filter((s) => !wantKinds || wantKinds.has(s.entity.kind))
    .sort((a, b) => b.score - a.score || a.entity.name.localeCompare(b.entity.name, "zh"))
    .map((s) => ({ ...briefEntity(ctx, s.entity, [...s.fields]), score: s.score }));
  if (limit) items = items.slice(0, Math.min(Number(limit) || 20, 50));

  const status = items.length ? "partial" : "empty";
  const limitations = [
    "检索只覆盖本快照收录的对象；命中数为 0 表示本批未收录，不代表现实中没有。",
    "本快照未做全校穷尽，whole_campus_completeness 为 null。",
  ];
  const opts = {
    query: { query, kinds: kinds ?? null, limit: limit ?? 20 },
    limitations,
  };
  const packed = pack(ctx, status, opts, items, {
    cursor: bad ? null : decodeCursor(cursor),
    key,
    scope: "z_yuquan",
    maxBytes: max_bytes,
    claimsOf: (slice) => slice.map((x) => ctx.claimById.get(whyClaim.get(x.id))).filter(Boolean),
    build: (slice) => ({
      items: slice,
      total_matched: items.length,
      kinds_present: [...new Set(items.map((i) => i.kind))],
      kind_labels: KIND_LABEL,
    }),
  });
  return packed.envelope;
}

/* ── 2. 实体详情 ────────────────────────────────────────── */
export function getContextEntity({ id, include_evidence = true, cursor, max_bytes, scope } = {}) {
  const ctx = loadContext();
  if (!ctx) return unavailable("get_context_entity");
  const blocked = scopeGate(ctx, scope);
  if (blocked) return baseEnvelope(ctx, "blocked", { query: { id }, limitations: [blocked] });

  const e = ctx.entById.get(String(id ?? "").trim());
  if (!e) {
    return baseEnvelope(ctx, "unknown", {
      query: { id },
      limitations: [
        `实体 ${id} 不在本批快照中。可能是未收录、或 id 来自旧四表但未进快照——不要用同名实体替代。`,
      ],
    });
  }
  const key = fingerprint({ t: "entity", id: e.id, ev: !!include_evidence });
  const bad = cursorProblem(ctx, cursor, key, "z_yuquan");
  if (bad) return baseEnvelope(ctx, "conflict", { query: { id }, limitations: [bad] });

  const mine = ctx.bySubject.get(e.id) ?? [];
  const attributes = [];
  const relations = [];
  for (const c of mine) {
    const v = claimView(c, ctx);
    if (c.object_id) {
      const target = ctx.entById.get(c.object_id);
      relations.push({
        ...v,
        to: target ? { id: target.id, name: target.name, kind: target.kind } : null,
        to_missing: !target,
      });
    } else {
      attributes.push(v);
    }
  }
  const inherited = mine.filter((c) => String(c.predicate).startsWith("legacy.")).length;
  const temporalSummary = {};
  for (const c of [...attributes, ...relations]) {
    temporalSummary[c.temporal.state] = (temporalSummary[c.temporal.state] ?? 0) + 1;
  }
  /* 真正的 payload 由 pack().build 按页生成，这里只留全量统计 */
  const limitations = [
    "字段按条带 temporal：historical 只能当历史引用，undated 不能推定现在成立。",
    "legacy.* 主张继承旧资料，未重新核实，保留原始限制。",
  ];
  if (inherited) limitations.push(`本实体有 ${inherited} 条 legacy.* 继承主张，不能整体称作"已重新核实"。`);
  if (relations.some((r) => r.to_missing)) limitations.push("存在指向未收录实体或空值的关系，已在 to_missing 标出。");

  const opts = { query: { id: e.id }, limitations };
  const items = [...attributes, ...relations];
  /* claims 必须跟着返回：payload 里的 evidence_ids 若在顶层证据数组里找不到，
     调用方就只能拿到一串点不开的 id——「有证据」变成一句空话。 */
  const claimById = new Map(mine.map((c) => [c.id, c]));
  const packed = pack(ctx, "partial", opts, items, {
    cursor: bad ? null : decodeCursor(cursor),
    key,
    scope: "z_yuquan",
    maxBytes: max_bytes,
    claimsOf: (slice) => slice.map((x) => claimById.get(x.id)).filter(Boolean),
    build: (slice) => ({
      entity: briefEntity(ctx, e),
      organization: e.organization_context ? orgNameOf(ctx, e.organization_context) : undefined,
      attributes: slice.filter((x) => !x.to),
      relations: slice.filter((x) => x.to),
      counts: {
        attributes: attributes.length,
        relations: relations.length,
        inherited_legacy: inherited,
        evidence_ids: new Set(mine.flatMap((c) => c.evidence_ids ?? [])).size,
      },
      temporal_summary: temporalSummary,
    }),
  });
  if (packed.hasMore) {
    packed.envelope.limitations.push("结果已分页：本页不是全部主张，续页用 pagination.cursor，不要据此说某些字段不存在。");
  }
  return packed.envelope;
}

/* ── 3. 关系（≤2 跳） ───────────────────────────────────── */
export function getContextRelations({ id, predicate, direction = "both", hops = 1, max_nodes = 24, cursor, max_bytes, scope } = {}) {
  const ctx = loadContext();
  if (!ctx) return unavailable("get_context_relations");
  const blocked = scopeGate(ctx, scope);
  if (blocked) return baseEnvelope(ctx, "blocked", { query: { id }, limitations: [blocked] });

  const want = Number(hops) || 1;
  if (want > MAX_HOPS) {
    return baseEnvelope(ctx, "failed", {
      query: { id, hops: want },
      limitations: [
        `本层只支持 1~${MAX_HOPS} 跳。深层路径要拆成多次 2 跳查询，或改用 get_office_path 这类固定路径能力——不做无限遍历。`,
      ],
    });
  }
  const e = ctx.entById.get(String(id ?? "").trim());
  if (!e) return baseEnvelope(ctx, "unknown", { query: { id }, limitations: [`实体 ${id} 不在本快照中。`] });

  const edgesOf = (nodeId) => {
    const out = [];
    if (direction !== "in") for (const c of ctx.bySubject.get(nodeId) ?? []) if (c.object_id) out.push({ c, from: c.subject_id, to: c.object_id });
    if (direction !== "out") for (const c of ctx.byObject.get(nodeId) ?? []) out.push({ c, from: c.subject_id, to: c.object_id });
    return out.filter((x) => !predicate || x.c.predicate === predicate);
  };

  const paths = [];
  const visited = new Set([e.id]);
  const walk = (nodeId, depth, nodePath, edgePath) => {
    if (depth === want) {
      if (edgePath.length) paths.push({ hops: edgePath.length, nodes: [...nodePath], edges: [...edgePath] });
      return;
    }
    for (const step of edgesOf(nodeId)) {
      const next = step.from === nodeId ? step.to : step.from;
      if (nodePath.includes(next)) continue; // 不走回头路，避免自环爆炸
      if (visited.has(next) && depth + 1 < want) continue;
      visited.add(next);
      const target = ctx.entById.get(next);
      nodePath.push({ id: next, name: target?.name ?? null, kind: target?.kind ?? null });
      edgePath.push({
        claim_id: step.c.id,
        predicate: step.c.predicate,
        from: step.from,
        to: step.to,
        direction: step.from === nodeId ? "out" : "in",
        qualifiers: step.c.qualifiers ?? {},
        temporal: claimView(step.c, ctx).temporal,
        evidence_ids: step.c.evidence_ids ?? [],
      });
      walk(next, depth + 1, nodePath, edgePath);
      nodePath.pop();
      edgePath.pop();
    }
  };
  walk(e.id, 0, [{ id: e.id, name: e.name, kind: e.kind }], []);
  paths.sort((a, b) => a.hops - b.hops || a.edges.length - b.edges.length);
  const cap = Math.min(Number(max_nodes) || 24, 60);
  const pool = paths.slice(0, cap);

  const key = fingerprint({ t: "relations", id: e.id, predicate: predicate ?? null, direction, hops: want });
  const bad = cursorProblem(ctx, cursor, key, "z_yuquan");
  if (bad) return baseEnvelope(ctx, "conflict", { query: { id: e.id, cursor }, limitations: [bad] });

  /* 有边就算 partial；无边说明本批没收录这类关系，不是"现实中没有" */
  const status = paths.length ? "partial" : "unknown";
  const limitations = [
    `关系方向按 subject→object 记录；共命中 ${paths.length} 条路径${paths.length > pool.length ? `，按上限保留前 ${pool.length} 条` : ""}。`,
    "每条边都带 evidence_ids，回答时须能回到来源；仅凭边存在不能推断因果或现实中的因果强度。",
  ];
  if (!paths.length) {
    limitations.push("本批未收录该对象在给定条件下的关系（可能是未采集，也可能是关系类型不同），不能说成现实中不存在。");
  }
  if (!paths.length) {
    return baseEnvelope(ctx, status, {
      query: { id: e.id, predicate: predicate ?? null, direction, hops: want },
      payload: null,
      limitations,
    });
  }

  const opts = {
    query: { id: e.id, predicate: predicate ?? null, direction, hops: want },
    limitations,
  };
  const claimById = new Map();
  for (const p of pool) for (const x of p.edges) {
    const c = ctx.claimById.get(x.claim_id);
    if (c) claimById.set(c.id, c);
  }
  const packed = pack(ctx, status, opts, pool, {
    cursor: bad ? null : decodeCursor(cursor),
    key,
    scope: "z_yuquan",
    maxBytes: max_bytes,
    claimsOf: (slice) => {
      const ids = new Set(slice.flatMap((p) => p.edges.map((x) => x.claim_id)));
      return [...ids].map((id) => claimById.get(id)).filter(Boolean);
    },
    build: (slice) => ({
      origin: { id: e.id, name: e.name, kind: e.kind },
      paths: slice,
      total_paths: paths.length,
      predicate_tree: Object.fromEntries(
        [...new Set(slice.flatMap((p) => p.edges.map((x) => x.predicate)))].map((p) => [
          p,
          slice.filter((x) => x.edges.some((ed) => ed.predicate === p)).length,
        ]),
      ),
    }),
  });
  if (packed.envelope.pagination) {
    packed.envelope.pagination.note =
      "按路径边界分页，每条路径的证据随页返回；结果过多时请收窄 predicate，而不是提高预算。";
  }
  return packed.envelope;
}

/* ── 4. 办公室路径（固定三段，不开放遍历） ──────────────── */
export function getOfficePath({ name, id, organization_id, scope } = {}) {
  const ctx = loadContext();
  if (!ctx) return unavailable("get_office_path");
  const blocked = scopeGate(ctx, scope);
  if (blocked) return baseEnvelope(ctx, "blocked", { query: { name, id }, limitations: [blocked] });

  let people = [];
  if (id) {
    const e = ctx.entById.get(String(id).trim());
    if (e && e.kind === "person") people = [e];
  } else if (name) {
    const n = String(name).trim().toLowerCase();
    people = ctx.entities.filter(
      (e) => e.kind === "person" && (e.name.toLowerCase() === n || (e.aliases ?? []).some((a) => a.toLowerCase() === n)),
    );
  }
  /* 同名不自动合并：只在调用方显式给了单位时才过滤 */
  if (organization_id) {
    people = people.filter((p) => p.organization_context === organization_id);
  }
  if (!people.length) {
    return baseEnvelope(ctx, "unknown", {
      query: { name, id, organization_id: organization_id ?? null },
      limitations: [
        "本批快照未收录该姓名/ID 的人物实体。名录条目与独立身份不是一回事，不要用同名者替代。",
      ],
    });
  }

  const answers = [];
  const used = [];
  const addrLimitations = [];
  for (const p of people) {
    const mine = ctx.bySubject.get(p.id) ?? [];
    const addrTexts = mine.filter((c) => c.predicate === "published_office_address");
    const addrLinks = mine.filter((c) => c.predicate === "published_office_at");
    if (!addrTexts.length && !addrLinks.length) {
      answers.push({
        person: briefEntity(ctx, p),
        published_addresses: [],
        address_records: [],
        paths: [],
        resolved: false,
        reason: "该人物已收录，但本批没有公开办公地址主张（未采集或来源未写地址）",
        current_presence: null,
        visit_permission: null,
      });
      used.push(...mine.slice(0, 3));
      continue;
    }
    used.push(...addrTexts, ...addrLinks);
    const paths = [];
    for (const link of addrLinks) {
      const room = ctx.entById.get(link.object_id);
      if (!room) continue;
      const segments = [
        {
          step: 1,
          from: { id: p.id, name: p.name, kind: p.kind },
          predicate: "published_office_at",
          to: { id: room.id, name: room.name, kind: room.kind },
          claim_id: link.id,
          qualifiers: link.qualifiers ?? {},
          temporal: claimView(link, ctx).temporal,
          evidence_ids: link.evidence_ids ?? [],
        },
      ];
      const partOf = (ctx.bySubject.get(room.id) ?? []).filter((c) => c.predicate === "part_of" && c.object_id);
      let building = null;
      for (const po of partOf) {
        const b = ctx.entById.get(po.object_id);
        if (!b) continue;
        building = b;
        segments.push({
          step: 2,
          from: { id: room.id, name: room.name, kind: room.kind },
          predicate: "part_of",
          to: { id: b.id, name: b.name, kind: b.kind },
          claim_id: po.id,
          qualifiers: po.qualifiers ?? {},
          temporal: claimView(po, ctx).temporal,
          evidence_ids: po.evidence_ids ?? [],
        });
        used.push(po);
        break;
      }
      let complete = false;
      let breakReason = null;
      if (!building) {
        breakReason = "地址只解析到房间，未收录房间→楼宇的 part_of 关系";
      } else {
        const mapped = (ctx.bySubject.get(building.id) ?? []).filter((c) => c.predicate === "mapped_in_scope" && c.object_id);
        if (mapped.length) {
          const scopeEnt = ctx.entById.get(mapped[0].object_id);
          segments.push({
            step: 3,
            from: { id: building.id, name: building.name, kind: building.kind },
            predicate: "mapped_in_scope",
            to: { id: scopeEnt?.id ?? mapped[0].object_id, name: scopeEnt?.name ?? null, kind: scopeEnt?.kind ?? "scope" },
            claim_id: mapped[0].id,
            qualifiers: mapped[0].qualifiers ?? {},
            temporal: claimView(mapped[0], ctx).temporal,
            evidence_ids: mapped[0].evidence_ids ?? [],
          });
          used.push(mapped[0]);
          complete = true;
        } else {
          breakReason = "楼宇未收录 mapped_in_scope 关系，无法证明该楼在玉泉范围内（可能是其他校区或旧址）";
        }
      }
      paths.push({ segments, complete, break_reason: breakReason });
    }
    /* 有地址原文但没有任何 published_office_at 链接：这不是"没地址"，
       是"地址没能解析到房间/楼宇"——两种情况的回答措辞必须不同。 */
    const unresolved = addrTexts.length > 0 && paths.length === 0;
    const addrNotes = [...new Set(addrTexts.map((c) => c.qualifiers?.limitation).filter(Boolean))];
    answers.push({
      person: briefEntity(ctx, p),
      published_addresses: [...new Set(addrTexts.map((c) => c.value).filter(Boolean))],
      address_records: addrTexts.map((c) => ({
        value: c.value,
        claim_id: c.id,
        temporal: claimView(c, ctx).temporal,
        qualifiers: c.qualifiers ?? {},
        link_precision: c.qualifiers?.venue_link_precision ?? null,
        source_updated_at: c.qualifiers?.profile_updated_at ?? c.qualifiers?.source_updated_at ?? null,
        current_address_independently_confirmed:
          c.qualifiers?.current_address_independently_confirmed ?? null,
        checked_date: c.checked_date ?? null,
      })),
      paths,
      path_complete: paths.some((x) => x.complete),
      unresolved_reason: unresolved ? "地址原文存在，但本批没有解析到房间或楼宇实体——只能给原文，不能给门牌链路" : null,
      current_presence: null,
      visit_permission: null,
      entrance_eligibility: null,
    });
    for (const n of addrNotes) if (!addrLimitations.includes(n)) addrLimitations.push(n);
  }

  const disambig = people.length > 1 && !organization_id;
  const limitations = [
    "公开工作地址 ≠ 此刻在场 ≠ 可以接待访客 ≠ 可以进楼；四项分别表达，未核实的一律为 null。",
    "地址若未标注来源更新日期，不能因为本次抓取日期较新就当作现行地址。",
    "学院地址不能自动补成个人办公室；房号不能反推楼层。",
  ];
  if (disambig) {
    limitations.unshift(
      `同名有 ${people.length} 个身份，未做合并。请带 organization_id 再查一次，或在回答里分别列出并注明各自单位。`,
    );
  }
  for (const n of addrLimitations.slice(0, 6)) limitations.push(`来源自带限制：${n}`);
  if (answers.some((a) => a.published_addresses.length && !a.path_complete)) {
    limitations.push("有地址但路径不完整（缺房间→楼宇或楼宇→校区），只能给地址原文，不能给「门牌到校区」的完整链路。");
  }
  const status = answers.some((a) => a.published_addresses.length) ? "partial" : "unknown";
  return baseEnvelope(ctx, status, {
    query: { name: name ?? null, id: id ?? null, organization_id: organization_id ?? null },
    payload: {
      answers,
      disambiguation: {
        needed: disambig,
        candidates: disambig
          ? people.map((p) => ({
              id: p.id,
              name: p.name,
              organization: p.organization_context ? orgNameOf(ctx, p.organization_context) : null,
            }))
          : [],
      },
    },
    claims: [...new Map(used.map((c) => [c.id, c])).values()],
    limitations,
    pagination: { cursor: null, has_more: false, returned: answers.length, offset: 0 },
  });
}

/* ── 5. 覆盖与缺口 ──────────────────────────────────────── */
export function getContextCoverage() {
  const ctx = loadContext();
  if (!ctx) return unavailable("get_context_coverage");
  const payload = {
    as_of: ctx.coverage?.as_of ?? ctx.meta.data_as_of,
    domains: ctx.coverage?.domains ?? [],
    matrix: ctx.coverage?.matrix ?? null,
    whole_campus_completeness: ctx.coverage?.whole_campus_completeness ?? null,
    open_gaps: ctx.gaps.filter((g) => (g.status ?? "open") === "open"),
    conflicts: ctx.conflicts,
    not_claimed: ctx.meta.not_claimed ?? [],
    counts: ctx.meta.counts,
    roster_entries_by_organization: ctx.coverage?.roster_entries_by_organization ?? null,
  };
  return baseEnvelope(ctx, "partial", {
    query: { tool: "coverage" },
    payload,
    limitations: [
      "覆盖是分领域的分母，不是全校完整度百分比；whole_campus_completeness 恒为 null。",
      "名录条目数 ≠ 现任人数；同一人可能出现在多个名录。",
      "open_gaps 是当前明确不知道的部分，回答里应当能说出来。",
    ],
  });
}

export const __test = { KIND_LABEL, TEMPORAL_NOTE, orgNameOf };
