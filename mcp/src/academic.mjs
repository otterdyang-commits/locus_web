/**
 * 学术命名空间：人物 / 学院 / 论文 / 奖项 / 问答卡
 *
 * 这一层和 store.mjs 是**并列关系，不是嵌入关系**。
 * 学术扩展自己的 MANIFEST 写着 auto_import:false、base_place_records_modified:false，
 * 所以它只读自己的 data/academic.json，永远不写 venue/org/event。
 *
 * 三条不可妥协的设计：
 *   1. 答案必须能回到证据。detail 返回的 provenance 是
 *      field → evidence(claim_type) → source(url/日期) 的完整链，不是一句"来源见官网"。
 *   2. 元字段不许丢。claim_type / verification_status / freshness / limitation
 *      是这批数据真正的价值，打印时一律带上。
 *   3. 不推断。没有的字段就是 null，不用常识补。
 */
import { readFileSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILE = join(ROOT, "data", "academic.json");

let cache = null;

export function resetAcademicCache() {
  cache = null;
}

export function loadAcademic() {
  if (cache) return cache;
  if (!existsSync(FILE)) {
    cache = null;
    return null;
  }
  const j = JSON.parse(readFileSync(FILE, "utf8"));
  const byId = new Map();
  for (const k of ["people", "organizations", "papers", "achievements", "qa_cards", "sources", "evidence"]) {
    for (const it of j[k] ?? []) byId.set(it.id, { ...it, __kind: k });
  }
  cache = {
    ...j,
    byId,
    sourcesById: new Map((j.sources ?? []).map((s) => [s.id, s])),
    evidenceById: new Map((j.evidence ?? []).map((e) => [e.id, e])),
  };
  return cache;
}

/* ── 新鲜度自检 ──────────────────────────────────────────
   用户的规则是"每次查询前检查 MANIFEST.json"。这里做成：
   源包还在本机 → 重算 MANIFEST 的 hash 比对，明确回答"要不要重导"；
   源包不在（换机器了）→ 返回 null，表示"无法判断"，不假装新鲜。 */
export function sourceFreshness(a = loadAcademic()) {
  if (!a) return null;
  const pkg = a.source_package;
  const manPath = pkg ? join(pkg, "academic-20261130", "MANIFEST.json") : null;
  if (!manPath || !existsSync(manPath)) {
    return {
      checked: false,
      reason: "源资料包不在本机，无法比对",
      data_as_of: a.data_as_of,
      imported_at: a.imported_at,
    };
  }
  const h = createHash("sha256").update(readFileSync(manPath)).digest("hex");
  const changed = h !== a.source_manifest_sha256;
  return {
    checked: true,
    changed,
    data_as_of: a.data_as_of,
    imported_at: a.imported_at,
    source_manifest_mtime: statSync(manPath).mtime.toISOString().slice(0, 10),
    hint: changed
      ? "源包 MANIFEST 已变，需重跑 scripts/import-academic.mjs --write"
      : "源包与已导入版本一致",
  };
}

/* ── 检索 ───────────────────────────────────────────────── */
const KIND_LABEL = {
  person: "教师",
  organization: "学院/研究组",
  paper: "论文",
  achievement: "奖项",
  qa_cards: "问答卡",
};

/* 楼宇 id → 名称与别名。人物记录里只有 base_venue_id，
   没有这张表就答不了「工控新楼里有哪些老师」——只能单向从人找楼，反向是断的。 */
let venueNameCache = null;
function venueNames(vid) {
  if (!venueNameCache) {
    try {
      const j = JSON.parse(readFileSync(join(ROOT, "data", "venue.json"), "utf8"));
      venueNameCache = new Map(j.items.map((v) => [v.id, [v.name, ...(v.aliases ?? [])].filter(Boolean)]));
    } catch {
      venueNameCache = new Map();
    }
  }
  return venueNameCache.get(vid) ?? [];
}

/* 学院名的口语简称：控制科学与工程学院 → 控制学院。
   不做这一步，「控制学院有哪些老师」永远命中不了全称。 */
function orgAliases(name) {
  if (!name) return [];
  const out = new Set([name]);
  for (const cut of ["科学与技术", "科学与工程", "工程"]) {
    if (name.includes(cut)) out.add(name.replaceAll(cut, ""));
  }
  return [...out].filter((s) => s.length >= 3);
}

function tokens(q) {
  const base = String(q ?? "").trim();
  const outs = new Set([base]);
  for (const t of base.split(/[\s,，、;；/|·]+/)) if (t.length >= 2) outs.add(t);
  return [...outs].filter(Boolean);
}

/* 实体词表：把「已知的名字」拿去问句里找，而不是把问句当关键词去撞字段。
   为什么必须这样：中文长句没有空格，「工控新楼里有哪些老师」切完就一个 token，
   拿它去 includes 任何字段都是 false —— 用户的自然问法会全军覆没。 */
let dictCache = null;
function dictionary(a) {
  if (dictCache) return dictCache;
  const terms = [];
  const push = (term, kind, id, field, weight) => {
    if (typeof term === "string" && term.trim().length >= 2) terms.push({ term: term.trim(), kind, id, field, weight });
  };

  for (const p of a.people) {
    push(p.name, "person", p.id, "name", 6);
    push(p.english_name, "person", p.id, "english_name", 4);
  }
  for (const o of a.organizations) {
    for (const n of orgAliases(o.name)) {
      push(n, "organization", o.id, "name", 4);
      /* 学院命中时，成员教师也要一起进结果 —— 否则「控制学院有哪些老师」
         只返回一个学院条目，等于没回答问题。 */
      for (const pid of o.person_ids ?? []) push(n, "person", pid, "organization", 3);
    }
  }
  for (const p of a.papers) {
    push(p.title, "paper", p.id, "title", 6);
    /* 冒号前的短名：MoiréEar、AVA、Spatula、Confidant —— 没人会念完整副标题，
       而按完整标题建词表等于这批论文在自然提问下一次都命中不了。 */
    const short = String(p.title ?? "").split(/[:：]/)[0].trim();
    if (short && short !== p.title && short.length >= 3) push(short, "paper", p.id, "title_short", 6);
    push(p.doi, "paper", p.id, "doi", 6);
  }
  for (const x of a.achievements) {
    push(x.title, "achievement", x.id, "title", 5);
    push(x.award, "achievement", x.id, "award", 4);
  }
  /* 楼 → 人：把楼名/别名映射到以它为公开地址的教师 */
  const byVenue = new Map();
  for (const p of a.people) {
    const vid = p.campus_association?.base_venue_id;
    if (!vid) continue;
    if (!byVenue.has(vid)) byVenue.set(vid, []);
    byVenue.get(vid).push(p.id);
  }
  for (const [vid, pids] of byVenue) {
    for (const name of venueNames(vid)) {
      for (const pid of pids) push(name, "person", pid, "campus_venue", 3);
    }
  }

  /* 同名校验：名字太短（2 字）容易撞普通词，保留但降权 */
  dictCache = terms.map((t) => (t.term.length <= 2 ? { ...t, weight: Math.max(1, t.weight - 2) } : t));
  return dictCache;
}

function hitFields(rec, qs, kind) {
  const hits = [];
  const test = (field, values, weight = 1) => {
    const arr = (Array.isArray(values) ? values : [values]).filter(Boolean).map(String);
    for (const v of arr) {
      for (const q of qs) {
        if (v && v.includes(q)) {
          hits.push({ field, weight, matched: q });
          break;
        }
      }
    }
  };
  if (kind === "person") {
    test("name", rec.name, 5);
    test("english_name", rec.english_name, 3);
    test("source_listed_title", rec.source_listed_title, 3);
    test("research_topics", rec.research_topics, 2);
    test("campus_address", rec.campus_association?.published_address, 2);
    test("tags", rec.tags, 1);
  } else if (kind === "organization") {
    test("name", rec.name, 5);
    test("affiliation_scope", rec.affiliation_scope, 1);
  } else if (kind === "paper") {
    test("title", rec.title, 5);
    test("venue", rec.venue, 2);
    test("contribution_summary_zh", rec.contribution_summary_zh, 2);
    test("doi", rec.doi, 3);
  } else if (kind === "achievement") {
    test("title", rec.title, 4);
    test("award", rec.award, 5);
    test("project_number", rec.project_number, 3);
  } else if (kind === "qa_cards") {
    test("question", rec.question, 4);
    test("answer", rec.answer, 2);
  }
  return hits;
}

function brief(rec, kind) {
  if (kind === "person") {
    const a = loadAcademic();
    const org = a?.byId.get(rec.organization_id);
    const vid = rec.campus_association?.base_venue_id;
    return {
      id: rec.id,
      kind,
      name: rec.name,
      english_name: rec.english_name,
      title: rec.source_listed_title,
      /* 一定要给中文名。只给 ao_cse 这种 id，模型会照着 cs 猜成「计算机学院」——
         实测就这么错过一次，而错的是输出格式不是模型。 */
      organization_id: rec.organization_id,
      organization: org?.name ?? null,
      topics: rec.research_topics,
      campus: rec.campus_association
        ? {
            address_published: rec.campus_association.published_address,
            venue_id: vid ?? null,
            venue_name: vid ? (venueNames(vid)[0] ?? null) : null,
            freshness: rec.campus_association.freshness,
            current_address_independently_confirmed:
              rec.campus_association.current_address_independently_confirmed,
          }
        : null,
      papers: rec.paper_ids ?? [],
      achievements: rec.achievement_ids ?? [],
    };
  }
  if (kind === "organization") {
    const a = loadAcademic();
    return {
      id: rec.id,
      kind,
      name: rec.name,
      type: rec.type,
      base_org_id: rec.base_org_id,
      scope: rec.affiliation_scope,
      people: (rec.person_ids ?? []).map((pid) => a?.byId.get(pid)?.name ?? pid),
    };
  }
  if (kind === "paper") {
    return {
      id: rec.id,
      kind,
      title: rec.title,
      venue: rec.venue,
      year: rec.year,
      doi: rec.doi,
      published_online: rec.published_online,
      first_listed_author: rec.first_listed_author,
      corresponding_authors: rec.corresponding_authors,
      local_author_roles: rec.local_author_roles,
      contribution: rec.contribution_summary_zh,
      campus_attribution: rec.campus_attribution,
    };
  }
  if (kind === "achievement") {
    return {
      id: rec.id,
      kind,
      title: rec.title,
      award: rec.award,
      award_year: rec.award_year,
      announcement_date: rec.announcement_date,
      project_number: rec.project_number,
      local_contributor_positions: rec.local_contributor_positions,
      verification_status: rec.verification_status,
      limitation: rec.limitation,
    };
  }
  return {
    id: rec.id,
    kind: "qa_cards",
    question: rec.question,
    answer: rec.answer,
    record_ids: rec.record_ids,
    answer_type: rec.answer_type,
    limitations: rec.limitations,
  };
}

const ORDER = ["qa_cards", "person", "achievement", "paper", "organization"];

/* 对外类别名 ≠ 数据键名（person/people、paper/papers…）。
   第一次写漏了这层映射，结果 search_academics 只命中问答卡——
   人物、论文、奖项一条都进不来，而 total_matched 还是"看起来有结果"的数字。 */
const KIND_TO_KEY = {
  person: "people",
  organization: "organizations",
  paper: "papers",
  achievement: "achievements",
  qa_cards: "qa_cards",
};

export function searchAcademics({ query, kind, limit = 8 } = {}) {
  const a = loadAcademic();
  if (!a) {
    return {
      available: false,
      note: "学术扩展未导入：先运行 node scripts/import-academic.mjs <交付包> --write",
    };
  }
  const qs = tokens(query);
  const kinds = kind && kind !== "all" ? [kind] : ["person", "organization", "paper", "achievement", "qa_cards"];

  const scored = new Map();
  const addHit = (rec, k, field, weight, matched) => {
    if (kind && kind !== "all" && k !== kind) return;
    const key = `${k}:${rec.id}`;
    if (!scored.has(key)) scored.set(key, { rec, kind: k, hits: [], score: 0 });
    const e = scored.get(key);
    e.hits.push({ field, weight, matched });
    e.score += weight;
  };

  /* ① 实体词表：已知名字出现在问句里就直连（中文长句唯一可靠的路子） */
  const ql = String(query).toLowerCase();
  for (const d of dictionary(a)) {
    if (!ql.includes(d.term.toLowerCase())) continue;
    const rec = a.byId.get(d.id);
    if (!rec) continue;
    addHit(rec, d.kind, d.field, d.weight, d.term);
  }

  /* ①-b 反向包含：模型常把口语楼名规范化后再传（「工控新楼」→「工业控制研究所」），
     而词表里存的是全名「工业控制研究所楼」。只在查询较短时做，避免长句被单个楼名吃掉。 */
  if (ql.length >= 4) {
    for (const p of a.people) {
      const vid = p.campus_association?.base_venue_id;
      if (!vid) continue;
      for (const name of venueNames(vid)) {
        const nl = name.toLowerCase();
        if (nl.length > ql.length && nl.includes(ql)) {
          addHit(p, "person", "campus_venue", 3, name);
        }
      }
    }
  }

  /* ② 描述性关键词：中文没空格，整句当一个 token 必然撞不上，
     所以这里滑 3 字窗去撞研究方向/标签，取最长命中窗口计分——
     「机器人」能中，「智能」这种 2 字噪声不进。 */
  const topicHit = (values, weight = 2) => {
    const hits = [];
    for (const raw of values ?? []) {
      const segs = String(raw).split(/[、，,；;/（）()\s·]+/).filter((s) => s.length >= 3);
      for (const seg of segs) {
        if (query.includes(seg)) {
          hits.push({ field: "research_topics", weight: weight + 1, matched: seg });
          continue;
        }
        for (let len = Math.min(6, seg.length); len >= 3; len--) {
          let found = null;
          for (let i = 0; i + len <= seg.length; i++) {
            const w = seg.slice(i, i + len);
            if (query.includes(w)) {
              found = w;
              break;
            }
          }
          if (found) {
            hits.push({ field: "research_topics", weight, matched: found });
            break;
          }
        }
      }
    }
    return hits;
  };

  for (const rec of a.people) {
    for (const h of topicHit([...(rec.research_topics ?? []), ...(rec.tags ?? []).filter((t) => t !== rec.name)])) {
      addHit(rec, "person", h.field, h.weight, h.matched);
    }
  }

  /* ③ 字段词匹配：多词/带空格的查询走原来那套 */
  for (const k of kinds) {
    for (const rec of a[KIND_TO_KEY[k]] ?? []) {
      for (const h of hitFields(rec, qs, k)) addHit(rec, k, h.field, h.weight, h.matched);
    }
  }

  /* ④ 人物命中后按问句意图连带：问「论文/作者」带上他的论文，问「奖」带上他的奖项。
     少这一步模型要多跑一轮 get_academic_detail 才拿得到，而轮次是有上限的
     （实测连跑两轮后第三轮被强制给最终答案，一旦没拿到就会答空）。 */
  if (/论文|文章|paper|发表|作者/i.test(query)) {
    for (const e of [...scored.values()]) {
      if (e.kind !== "person") continue;
      for (const pid of e.rec.paper_ids ?? []) {
        const p = a.byId.get(pid);
        if (p) addHit(p, "paper", "linked_from_person", 2, e.rec.name);
      }
    }
  }
  if (/奖|荣誉|获奖/.test(query)) {
    for (const e of [...scored.values()]) {
      if (e.kind === "person") {
        for (const aid of e.rec.achievement_ids ?? []) {
          const x = a.byId.get(aid);
          if (x) addHit(x, "achievement", "linked_from_person", 2, e.rec.name);
        }
      }
      /* 论文命中后也要带出与它相关的奖项，否则「MoiréEar 获奖了吗」
         只拿到论文、拿不到那条荣誉提名 */
      if (e.kind === "paper") {
        for (const x of a.achievements ?? []) {
          if ((x.related_paper_ids ?? []).includes(e.rec.id)) {
            addHit(x, "achievement", "linked_from_paper", 2, e.rec.id);
          }
        }
      }
    }
  }

  const scoredList = [...scored.values()];
  scoredList.sort((x, y) => {
    if (y.score !== x.score) return y.score - x.score;
    return ORDER.indexOf(x.kind) - ORDER.indexOf(y.kind);
  });

  const top = scoredList.slice(0, limit);
  return {
    available: true,
    query,
    data_as_of: a.data_as_of,
    source_check: sourceFreshness(a),
    total_matched: scoredList.length,
    coverage_note:
      "本批为公开来源首批样本（10 位教师 / 5 学院 / 2 团队 / 8 篇论文），不是全量普查；" +
      "匹配数为 0 只说明本批没收录，不代表该校区没有此人或此方向。",
    items: top.map((s) => ({
      ...brief(s.rec, s.kind),
      matched_on: s.hits.map((h) => h.field).filter((v, i, arr) => arr.indexOf(v) === i),
    })),
  };
}

/* ── 详情：把 field_evidence 走通到 sources ─────────────── */
export function getAcademicDetail({ id } = {}) {
  const a = loadAcademic();
  if (!a) return { available: false, note: "学术扩展未导入" };
  const rec = a.byId.get(id);
  if (!rec) {
    return {
      available: true,
      found: false,
      id,
      note: "本批学术扩展没有这个 id。不要凭相似姓名推断。",
    };
  }

  const kind = rec.__kind;
  const resolveSource = (sid) => {
    const s = a.sourcesById.get(sid);
    if (!s) return { source_id: sid, missing: true };
    return {
      source_id: s.id,
      title: s.title,
      url: s.url,
      source_type: s.source_type,
      retrieved_at: s.retrieved_at,
      source_updated_at: s.source_updated_at,
      access_status: s.access_status,
      limitations: s.limitations,
    };
  };

  /* 逐字段回溯：field → evidence → source */
  const provenance = [];
  const fieldEvidence = rec.field_evidence ?? {};
  for (const [field, ids] of Object.entries(fieldEvidence)) {
    const list = Array.isArray(ids) ? ids : [ids];
    const evs = list.map((eid) => a.evidenceById.get(eid)).filter(Boolean);
    provenance.push({
      field,
      value: evs.length === 1 ? truncate(evs[0].value) : list.map((eid) => truncate(a.evidenceById.get(eid)?.value)),
      claim_type: evs.map((e) => e.claim_type).filter((v, i, arr) => arr.indexOf(v) === i),
      checked_at: evs[0]?.checked_at ?? null,
      evidence_limitations: evs.map((e) => e.limitations).filter(Boolean),
      sources: [...new Set(evs.flatMap((e) => e.source_ids ?? []))].map(resolveSource),
    });
  }

  const related = {};
  if (kind === "people") {
    related.papers = (rec.paper_ids ?? []).map((pid) => {
      const p = a.byId.get(pid);
      return p ? { id: p.id, title: p.title, venue: p.venue, year: p.year, role: (p.local_author_roles ?? []).find((r) => r.person_id === id)?.role ?? null } : { id: pid, missing: true };
    });
    related.achievements = (rec.achievement_ids ?? []).map((aid) => {
      const x = a.byId.get(aid);
      if (!x) return { id: aid, missing: true };
      const pos = (x.local_contributor_positions ?? []).find((p) => p.person_id === id);
      return {
        id: x.id,
        title: x.title,
        award: x.award,
        award_year: x.award_year,
        contributor_position: pos?.position ?? null,
        verification_status: x.verification_status,
      };
    });
    const org = a.byId.get(rec.organization_id);
    related.organization = org ? { id: org.id, name: org.name, type: org.type } : null;
    const qa = (a.qa_cards ?? []).filter((q) => (q.record_ids ?? []).includes(id));
    related.qa = qa.map((q) => ({ id: q.id, question: q.question }));
  }
  if (kind === "papers") {
    related.authors = (rec.local_author_roles ?? []).map((r) => {
      const p = a.byId.get(r.person_id);
      return { id: r.person_id, name: p?.name ?? null, role: r.role };
    });
    related.achievements = (a.achievements ?? [])
      .filter((x) => (x.related_paper_ids ?? []).includes(id))
      .map((x) => ({ id: x.id, award: x.award, verification_status: x.verification_status }));
  }
  if (kind === "achievements") {
    related.contributors = (rec.local_contributor_positions ?? []).map((p) => {
      const person = a.byId.get(p.person_id);
      return { id: p.person_id, name: person?.name ?? null, position: p.position };
    });
    related.papers = (rec.related_paper_ids ?? []).map((pid) => {
      const p = a.byId.get(pid);
      return p ? { id: p.id, title: p.title } : { id: pid, missing: true };
    });
  }

  return {
    available: true,
    found: true,
    kind: KIND_LABEL[kind] ?? kind,
    data_as_of: a.data_as_of,
    source_check: sourceFreshness(a),
    record: stripInternal(rec),
    /* id 要翻译成中文名再交给模型：原始记录里只有 organization_id / base_venue_id，
       直接给它就会照着 id 的字面去猜单位。 */
    resolved: (() => {
      const out = {};
      if (rec.organization_id) out.organization = a.byId.get(rec.organization_id)?.name ?? null;
      const vid = rec.campus_association?.base_venue_id;
      if (vid) {
        out.venue_id = vid;
        out.venue_name = venueNames(vid)[0] ?? null;
      }
      return out;
    })(),
    provenance,
    related,
    reading_rules: [
      "claim_type=source_fact 是来源直述；editorial_summary 是本批整理者的概括，引用时要说清。",
      kind === "people"
        ? "教师主页为自维护；campus_association.published_address 是公开工作地址，不等于实时在场、有接待权限或能预约。"
        : null,
      kind === "papers"
        ? "local_author_roles 是本校作者角色；campus_attribution 说明「署名关联」不等于「实验在玉泉完成」。"
        : null,
      kind === "achievements"
        ? rec.verification_status === "government_register_verified"
          ? "政府目录已核实：可称获奖，但要按 contributors_in_source_order 说明完成人位次。"
          : "作者主页自报：不得称为已由颁奖机构核验；荣誉提名不得写成最佳论文主奖。"
        : null,
    ].filter(Boolean),
  };
}

function truncate(v) {
  if (v == null) return null;
  if (typeof v === "string") return v.length > 160 ? v.slice(0, 160) + "…" : v;
  return v;
}

function stripInternal(rec) {
  const { __kind, ...rest } = rec;
  return rest;
}

export const ACADEMIC_KIND_LABEL = KIND_LABEL;
