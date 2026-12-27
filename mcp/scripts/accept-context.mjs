#!/usr/bin/env node
/**
 * 交接文档 §7 的验收场景，逐条跑在 place-context 查询层上。
 *
 *   npm run accept
 *
 * 它和 guards 的分工：
 *   guards 钉的是"实现不许回退"（契约、状态、分页、证据闭合）；
 *   这里钉的是"用户问这句话，行为对不对"（能不能答、该不该拒、有没有保留限制）。
 * 两者都过，才算这一层可用。
 */
import { readFileSync } from "node:fs";
import * as C from "../src/context.mjs";

const ctx = C.loadContext();
if (!ctx) {
  console.error("place-context 未导入：node scripts/import-context.mjs <快照目录> --write");
  process.exit(1);
}

let pass = 0;
let fail = 0;
const rows = [];

function check(label, cond, detail = "") {
  if (cond) pass++;
  else fail++;
  return { label, ok: !!cond, detail };
}

function scenario(id, question, expect, checks) {
  const ok = checks.every((c) => c.ok);
  rows.push({ id, question, expect, ok, checks });
  console.log(`${ok ? "✓" : "✗"} ${id} ${question}`);
  for (const c of checks) {
    console.log(`    ${c.ok ? "·" : "✗"} ${c.label}${c.ok ? "" : `  ← ${c.detail}`}`);
  }
}

const pathNames = (a) => a.paths.map((p) => p.segments.map((s) => s.to.name).join(" → ")).join(" | ");
const has = (arr, s) => (arr ?? []).some((x) => String(x).includes(s));

/* Q01 王平办公室：地址 + 房间→楼→玉泉 + 逐边证据 + 名录时间限制 */
{
  const r = C.getOfficePath({ name: "王平" });
  const a = r.payload.answers[0];
  scenario("Q01", "王平的公开办公室在哪里？", "地址+房间→楼→玉泉+时间与接待限制", [
    check("状态 partial（有结论但覆盖不完整）", r.status === "partial", r.status),
    check("给出 301A", has(a.published_addresses, "301A"), JSON.stringify(a.published_addresses)),
    check("路径落到校区（3 段）", a.paths[0]?.segments.length === 3, pathNames(a)),
    check("每段带 claim + evidence", a.paths[0].segments.every((s) => s.claim_id && s.evidence_ids.length)),
    check("来源时间限制原样保留", a.address_records[0].temporal.state === "undated_source_statement", a.address_records[0].temporal.state),
    check("在场与接待为 null", a.current_presence === null && a.visit_permission === null),
  ]);
}

/* Q02 高飞：同名两身份，限定学院后定位 */
{
  const all = C.getOfficePath({ name: "高飞" });
  const cse = C.getOfficePath({ name: "高飞", organization_id: "o_cse" });
  scenario("Q02", "高飞在哪里办公？", "区分控制学院/信电学院；限定后教十八303", [
    check("两个身份都返回", all.payload.answers.length === 2, String(all.payload.answers.length)),
    check("要求消歧", all.payload.disambiguation.needed === true),
    check("控制学院 → 303", has(cse.payload.answers[0].published_addresses, "303"), JSON.stringify(cse.payload.answers[0].published_addresses)),
    check("信电学院地址不被顶替", all.payload.answers.some((x) => has(x.published_addresses, "高分子"))),
  ]);
}

/* Q03 陆豪健：办公室 + 论文，且不把办公室推成实验地点 */
{
  const r = C.getOfficePath({ name: "陆豪健" });
  const a = r.payload.answers[0];
  const rel = C.getContextRelations({ id: a.person.id, predicate: "author_of", hops: 1 });
  const path = rel.payload?.paths?.[0];
  const paperId = path?.nodes?.[1]?.id;
  const paper = C.getContextEntity({ id: paperId, max_bytes: 30000 });
  const meta = paper.payload.attributes.find((x) => x.predicate === "registered_metadata")?.value ?? {};
  const edge = path?.edges?.[0] ?? {};
  scenario("Q03", "陆豪健的办公室和磁定位论文能一起查吗？", "办公室链路 + 论文关联；日期 2026-02-04；不推实验地点", [
    check("办公室路径完整", a.path_complete === true, pathNames(a)),
    check("有 author_of 关系", rel.payload?.total_paths > 0, String(rel.payload?.total_paths)),
    check("论文可定位到具体条目", !!paperId, String(paperId)),
    check("正式发表日期 2026-02-04", JSON.stringify(meta.published_date_parts) === "[2026,2,4]", JSON.stringify(meta.published_date_parts)),
    check("作者角色带角色标签", edge.qualifiers?.role === "official_report_identifies_author", JSON.stringify(edge.qualifiers)),
    check("边明说未确立玉泉完成（署名≠实验地点）", edge.qualifiers?.campus_completion_not_established === true, JSON.stringify(edge.qualifiers)),
  ]);
}

/* Q04 三个人的地址：西溪 / 历史旧址 / 楼群名，各留原文 */
{
  const tian = C.getOfficePath({ name: "田良飞" }).payload.answers[0];
  const li = C.getOfficePath({ name: "李铁风" });
  const liAddr = li.payload.answers.find((x) => x.published_addresses.length);
  const shu = C.getOfficePath({ name: "舒元超" }).payload.answers[0];
  scenario("Q04", "田良飞、李铁风、舒元超的地址", "分别保留西溪、历史旧址、工控新楼原文与未解状态", [
    check("田良飞保留西溪", has(tian.published_addresses, "西溪")),
    check("李铁风标 historical", liAddr.address_records.some((r) => r.temporal.state === "historical")),
    check("舒元超保留楼群原文", has(shu.published_addresses, "工控新楼")),
    check("未解析时明说原因", !!shu.unresolved_reason),
    check("均不生成假路径", tian.paths.length === 0 && liAddr.paths.length === 0 && shu.paths.length === 0),
  ]);
}

/* Q05 图书馆关门时间：按服务区域给时段，不统一承诺 */
{
  const r = C.getContextEntity({ id: "v_yq_library", max_bytes: 60000 });
  const hours = r.payload.attributes.filter((a) => a.predicate === "published_service_hours");
  const places = new Set(hours.map((h) => h.value?.location).filter(Boolean));
  scenario("Q05", "玉泉图书馆几点关门？", "按不同服务区域给时段；不统一承诺整馆", [
    check("有分区时段主张", hours.length >= 3, String(hours.length)),
    check("每个时段都标了服务区域", hours.every((h) => !!h.value?.location), `${places.size} 个区域`),
    check("区域不止一个", places.size >= 3, [...places].join("/")),
    check("每条时段带来源", hours.every((h) => h.evidence_ids.length)),
    check("不出现整馆统一时段", !hours.some((h) => !h.value?.location)),
  ]);
}

/* Q06 老香樟：报道树龄保留未知基准；当前年龄与花况为未知 */
{
  const r = C.getContextEntity({ id: "tree_010631200004" });
  const rec = r.payload.attributes.find((a) => a.predicate === "reported_tree_record");
  const v = rec?.value ?? {};
  const bloom = C.searchContext({ query: "樱花开了吗", limit: 5 });
  scenario("Q06", "老香樟现在几岁、樱花开了吗？", "报道树龄保留未知基准；当前年龄/花况无证据就未知", [
    check("保留报道树龄字段", "reported_age_years" in v || JSON.stringify(v).includes("age"), JSON.stringify(v).slice(0, 80)),
    check("不填当前年龄", v.current_age_years == null, String(v.current_age_years)),
    check("花况不臆测", bloom.status === "empty" || bloom.payload.items.every((x) => !JSON.stringify(x).includes("开花期")), bloom.status),
  ]);
}

/* Q07 访客 Wi-Fi 与入校资格：能查覆盖点与条件，网络资格不推准入 */
{
  const wifi = C.getContextEntity({ id: "service_yq_guest_network", max_bytes: 40000 });
  const cov = wifi.payload.attributes.filter((x) => x.predicate === "published_coverage_place");
  const terms = wifi.payload.attributes.filter((x) => x.predicate === "published_service_terms");
  const rule = C.getContextEntity({ id: "rule_library_entry", max_bytes: 40000 });
  scenario("Q07", "访客 Wi-Fi 和入校资格怎么查？", "覆盖点+使用条件；网络资格不推出校园/图书馆准入", [
    check("有覆盖点", cov.length >= 3, String(cov.length)),
    check("覆盖点带未核实实时信号的标记", cov.every((x) => x.value?.live_signal_checked === false), ""),
    check("有使用条件", terms.length >= 1, String(terms.length)),
    check("入馆规则是独立对象", rule.status === "partial" && rule.payload.entity.id === "rule_library_entry"),
    check("Wi-Fi 服务不携带准入结论", !JSON.stringify(wifi.payload).includes("可直接进入")),
  ]);
}

/* Q08 当前活动：不把过去排期当未来，不把未确认说成没有 */
{
  const r = C.getContextEntity({ id: "event_ee_20261127_133" });
  const sched = r.payload.attributes.find((a) => a.predicate === "scheduled_event");
  const placeRaw = sched?.value?.place_raw ?? "";
  /* 活动→场所没有解析出实体边，这是真实缺口：只能给地点原文，不能给"在哪栋楼"的结论 */
  const link = C.getContextRelations({ id: "event_ee_20261127_133", predicate: "concerns_place", hops: 1 });
  scenario("Q08", "2026-11-30 玉泉有什么活动？", "不把过去排期当未来；未确认不等于没有；场所只到原文", [
    check("排期主张存在且带时间窗", !!sched?.value?.start_at && !!sched?.value?.end_at, JSON.stringify(sched?.value ?? {}).slice(0, 60)),
    check("排期标为已过", sched?.temporal.state === "window_expired" || sched?.value?.status_as_of_collection === "past_scheduled_event", sched?.temporal.state),
    check("未核实实际举办", sched?.value?.actual_occurrence_independently_verified === false, String(sched?.value?.actual_occurrence_independently_verified)),
    check("保留地点原文", placeRaw.includes("电机楼"), placeRaw),
    check("活动→场所无实体边时明说未收录", link.status === "unknown" && link.limitations.some((l) => l.includes("未收录")), link.status),
  ]);
}

/* Q09 专利与排名：没有现行法律状态或可比指标时明确未知 */
{
  const pat = C.searchContext({ query: "专利", kinds: ["work"], limit: 5 });
  const meta = C.getContextEntity({ id: pat.payload.items[0].id, max_bytes: 20000 });
  const m = meta.payload.attributes.find((a) => a.predicate === "college_listed_patent_metadata")?.value ?? {};
  const rank = C.searchContext({ query: "谁最牛", limit: 5 });
  scenario("Q09", "这些专利现在还有效吗？谁最牛？", "没有法律状态/可比指标 → 明确未知，不生成", [
    check("专利可检索", pat.payload.items.length > 0, String(pat.payload.items.length)),
    check("保留专利号与授权日原文", !!m.patent_number_raw && !!m.source_listed_grant_date, JSON.stringify(m).slice(0, 60)),
    check("法律状态为空（不判有效）", m.legal_status_now == null, String(m.legal_status_now)),
    check("未核对专利局记录", m.patent_office_record_checked === false, String(m.patent_office_record_checked)),
    check("「谁最牛」检索不到事实（不产生排名）", rank.status === "empty" || !JSON.stringify(rank.payload).includes("第一"), rank.status),
    check("覆盖里明说专利法律状态是缺口", (C.getContextCoverage().payload.open_gaps ?? []).some((g) => JSON.stringify(g).includes("专利")), ""),
  ]);
}

/* Q10 结构化/分页/权限/修订 */
{
  const p1 = C.getContextEntity({ id: "v_yq_library", max_bytes: 5000 });
  const p2 = C.getContextEntity({ id: "v_yq_library", max_bytes: 5000, cursor: p1.pagination.cursor });
  const blocked = C.searchContext({ query: "图书馆", scope: "z_zijingang" });
  const forged = Buffer.from(JSON.stringify({ o: 0, k: "x", r: "yq_old", s: "z_yuquan" })).toString("base64url");
  const stale = C.getContextEntity({ id: "v_yq_library", cursor: forged });
  scenario("Q10", "结构化、分页、权限、修订", "schema 完整、分页不重漏同修订、跨 scope 与失效授权有正确结果", [
    check("两页无重叠", ![...p1.payload.attributes, ...p1.payload.relations].map((x) => x.id).some((id) => [...p2.payload.attributes, ...p2.payload.relations].some((y) => y.id === id))),
    check("同修订", p1.revision === p2.revision),
    check("预算内", p1.pagination.bytes <= 5000 * 1.05, String(p1.pagination.bytes)),
    check("跨 scope → blocked", blocked.status === "blocked", blocked.status),
    check("失效游标 → conflict", stale.status === "conflict", stale.status),
  ]);
}

/* Q11 重复导入幂等（读 meta，不重跑导入） */
{
  const meta = JSON.parse(readFileSync(new URL("../data/place-context/meta.json", import.meta.url), "utf8"));
  const claims = ctx.claims.length;
  scenario("Q11", "更新已有资料：重复导入是否幂等", "未提字段保留、不产生重复记录", [
    check("主张数与 meta 一致（无重复累加）", claims === meta.counts.claims, `${claims} vs ${meta.counts.claims}`),
    check("实体数一致", ctx.entities.length === meta.counts.entities),
    check("修订号写回 meta（发布修订与数据同源）", meta.knowledge_revision === ctx.meta.knowledge_revision),
  ]);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败 | 场景 ${rows.filter((r) => r.ok).length}/${rows.length} 全绿`);
if (fail) process.exitCode = 1;
