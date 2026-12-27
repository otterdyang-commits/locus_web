#!/usr/bin/env node
/**
 * 不开 MCP、不装依赖也能跑的冒烟测试。
 * 直接调用工具实现，用来验证数据与查询逻辑，比走协议快得多。
 *
 *   npm run try            # 跑全部用例
 *   npm run try -- --raw   # 打印完整 JSON
 */
import * as T from "../src/tools.mjs";

const RAW = process.argv.includes("--raw");

const CASES = [
  ["别名解析：只说「永谦」", T.resolvePlace, { name: "永谦" }],
  ["全称带校区前缀", T.resolvePlace, { name: "浙江大学玉泉校区永谦学生活动中心" }],
  ["高德式 POI 名", T.resolvePlace, { name: "浙江大学玉泉校区 永谦学生活动中心" }],
  ["教三 231", T.resolvePlace, { name: "教三" }],
  ["不存在的楼", T.resolvePlace, { name: "玉泉太空舱" }],

  ["玉泉全部场地", T.searchVenues, { campus: "yuquan", limit: 20 }],
  ["按类型查图书馆", T.searchVenues, { category: "library" }],

  ["永谦详情", T.getVenueDetail, { id: "v_yq_yongqian" }],
  ["非法 id", T.getVenueDetail, { id: "v_不存在" }],

  ["图书馆今天开不开", T.getOpeningInfo, { id: "v_yq_library" }],
  ["永谦排期型", T.getOpeningInfo, { id: "v_yq_yongqian" }],
  ["体育馆预约型", T.getOpeningInfo, { id: "v_yq_tiyuguan" }],
  ["游泳池查 12 月（淡季）", T.getOpeningInfo, { id: "v_yq_pool", date: "2026-12-15" }],
  ["游泳池查 7 月（旺季）", T.getOpeningInfo, { id: "v_yq_pool", date: "2026-07-15" }],

  ["玉泉本周公开活动", T.searchEvents, { campus: "yuquan", only_public: true }],
  ["玉泉含不公开", T.searchEvents, { campus: "yuquan", only_public: false }],
  ["紫金港本周", T.searchEvents, { campus: "zijingang" }],
  ["光电学院的活动（含已结束）", T.searchEvents, { org: "光电学院", include_past: true }],
  ["未来 30 天", T.searchEvents, { date_from: "2026-11-27", date_to: "2026-12-27" }],

  /* --- 作用域（scope）：选哪个区域就只答哪个区域 --- */
  ["能力清单·玉泉", T.getScopeSummary, { scope: "z_yuquan", include_events: true }],
  ["能力清单·全校", T.getScopeSummary, { scope: "浙大" }],
  ["能力清单·未指定", T.getScopeSummary, {}],
  ["玉泉范围内问永谦", T.resolvePlace, { name: "永谦", scope: "z_yuquan" }],
  ["玉泉范围内问图书馆开门", T.getOpeningInfo, { id: "v_yq_library", scope: "z_yuquan" }],
  ["玉泉范围内的活动", T.searchEvents, { scope: "z_yuquan" }],
  ["玉泉范围内的场地", T.searchVenues, { scope: "z_yuquan", limit: 20 }],
  ["越界·紫金港里问永谦", T.resolvePlace, { name: "永谦", scope: "z_zijingang" }],
  ["越界·紫金港里查玉泉场地详情", T.getVenueDetail, { id: "v_yq_yongqian", scope: "z_zijingang" }],
  ["越界·紫金港里查玉泉开放信息", T.getOpeningInfo, { id: "v_yq_library", scope: "z_zijingang" }],
  ["越界·玉泉里指定紫金港校区", T.searchVenues, { campus: "zijingang", scope: "z_yuquan" }],
  ["未知作用域", T.searchEvents, { scope: "西溪校区" }],
  /* 范围查空但别处真有：不能吞掉，要单独标注"范围外"给出来（P3.4 方案 B） */
  ["玉泉查 11-28（校外有会）", T.searchEvents, { scope: "z_yuquan", date_from: "2026-11-28", date_to: "2026-11-28", include_past: true }],
];

let pass = 0;
let fail = 0;

for (const [label, fn, args] of CASES) {
  try {
    const out = fn(args);
    pass++;
    if (RAW) {
      console.log(`\n=== ${label} ===\n${JSON.stringify(out, null, 2)}`);
    } else {
      const summary = summarize(out);
      console.log(`✓ ${label.padEnd(28, " ")} → ${summary}`);
    }
  } catch (err) {
    fail++;
    console.log(`✗ ${label.padEnd(28, " ")} → ${err.message}`);
  }
}

function summarize(out) {
  if (out.out_of_scope) {
    return `⛔ 越界拒绝（${out.error ?? out.scope?.name ?? "unknown"}）`;
  }
  if (out.scoped !== undefined && out.counts) {
    return `清单：${out.scope.name} ｜ 场地 ${out.counts.venues} / 活动 ${out.counts.events} / 单位 ${out.counts.orgs}`;
  }
  if (out.scoped === false) {
    return `未指定作用域，可选 ${out.known_scopes.length} 个区域`;
  }
  if (out.count !== undefined) {
    const names = (out.items ?? []).slice(0, 3).map((i) => i.name ?? i.title).join(" / ");
    const rel = (out.related_elsewhere ?? []).length;
    return `count=${out.count}${names ? ` ｜ ${names}${out.count > 3 ? " …" : ""}` : ""}` +
      (rel ? ` ｜ 范围外另有 ${rel} 条（${out.related_elsewhere[0].title}）` : "");
  }
  if (out.matched !== undefined) {
    return out.matched
      ? `matched=${out.confidence} → ${out.venue?.name ?? out.venue?.id}`
      : `未命中（${out.confidence}）${out.candidates?.length ? "，候选 " + out.candidates.map((c) => c.name).join("/") : ""}`;
  }
  if (out.found !== undefined && out.found === false) return "未找到";
  if (out.status) return `status=${out.status}${out.hours_detail ? ` ｜ ${out.hours_detail}` : ""}`;
  if (out.found) return `found → ${out.venue?.name ?? out.id}`;
  return "ok";
}

console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
