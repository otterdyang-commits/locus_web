/* 防护层回归：路由判定 + 工具调用标记清洗。
   起因：模型在没注入 tools 时，会把调用写成正文——
     <tool_call>{"name":"resolve_place","arguments":{"query":"永谦"}}</tool_call>
     ｜｜DSML｜｜ invoke name="resolve_place" / parameter name="query">永谦
   这段标记曾经直接渲染给用户。这里把"下次别再漏"变成可跑的用例。
   用法：npm run guards */

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { __test } from "../src/agent-host.mjs";
import * as T from "../src/tools.mjs";
import * as A from "../src/academic.mjs";
import * as C from "../src/context.mjs";
import { __test as W } from "../src/websearch.mjs";
import { __test as QY } from "../../tools/qianyu-lbs.mjs";
import { buildPlaceModel, PLACE_MODEL_RULES } from "../src/place-model.mjs";
import * as HOT from "../src/hotspots.mjs";
import { createAmapPoi } from "../../tools/amap-poi.mjs";

const H = __test;
const { route, parseTextToolCalls, stripToolMarkup, hasToolMarkup, placeAliases, cleanFinalText, QY_TOOLS, QY_TOOL_NAMES } = __test;

let pass = 0;
let fail = 0;

function ok(name, cond, detail = "") {
  if (cond) {
    pass++;
    console.log("  ✓ " + name);
  } else {
    fail++;
    console.log("  ✗ " + name + (detail ? "  → " + detail : ""));
  }
}

/* 按大括号配平取一段函数体。
   用正则的惰性量词判断"这个函数里有没有 new AMap.Marker"会误判：
   [\s\S]*? 只是"尽可能短"，找不到就近的就一路扫到文件末尾，
   后面别处只要有一个 Marker 就永远为真。 */
function fnBody(src, name) {
  const i = src.indexOf("function " + name + "(");
  if (i < 0) return "";
  let d = 0;
  for (let k = src.indexOf("{", i); k < src.length; k++) {
    if (src[k] === "{") d++;
    else if (src[k] === "}") { d--; if (!d) return src.slice(i, k + 1); }
  }
  return "";
}

console.log("\n[1] 路由：该调工具的必须命中（含踩过的坑）");
const mustRoute = [
  "永谦今天开吗",      // 原名 bug：词表只有「开不开」，漏判
  "永谦开吗",
  "今天开吗",
  "图书馆几点关门",
  "体育馆怎么预约",
  "曹楼在哪栋",
  "玉泉本周有什么活动",
  "教三有讲座吗",
  "游泳池开放了吗",
  "永谦今天有什么",
];
for (const q of mustRoute) {
  const r = route(q);
  ok(`命中「${q}」`, r.needTools === true, `reason=${r.reason}`);
}

console.log("\n[2] 路由：不该调工具的不许乱调");
const mustNotRoute = [
  "你好，你是谁",
  "谢谢",
  "帮我写一首关于秋天的诗",
  "1+1 等于几",
];
for (const q of mustNotRoute) {
  const r = route(q);
  ok(`不命中「${q}」`, r.needTools === false, `reason=${r.reason}`);
}

console.log("\n[3] 解析：文本形式的工具调用应被救回");
const caseA = '我需要先查一下。\n\n<tool_call>\n{"name": "resolve_place", "arguments": {"query": "永谦"}}\n</tool_call>';
const a = parseTextToolCalls(caseA);
ok("格式A <tool_call>JSON", a.length === 1 && a[0].name === "resolve_place" && a[0].arguments.query === "永谦", JSON.stringify(a));

const caseB = `<||DSML|| calls>
<||DSML|| invoke name="resolve_place">
<||DSML|| parameter name="query" string="true">永谦</||DSML|| parameter>
</||DSML|| invoke>
</||DSML|| calls>`;
const b = parseTextToolCalls(caseB);
ok("格式B DSML 伪 XML", b.length >= 1 && b[0].name === "resolve_place" && b[0].arguments.query === "永谦", JSON.stringify(b));

ok("普通文本不误判", parseTextToolCalls("永谦今天没有活动记录。").length === 0);

console.log("\n[4] 清洗：任何变体都不许漏到正文");
const variants = [
  ['<tool_call>\n{"name":"x","arguments":{}}\n</tool_call>', "格式A"],
  ["<||DSML|| invoke name=\"x\">\n<||DSML|| parameter name=\"a\">1</||DSML|| parameter>", "格式B"],
  ["正文在前面。\n\n｜｜DSML｜｜ calls>\n｜｜DSML｜｜ invoke name=\"x\">", "格式B全角"],
  ['正常回答。\n<tool_calls>{"name":"y"}</tool_calls>', "复数标签"],
];
for (const [raw, label] of variants) {
  const out = stripToolMarkup(raw);
  ok(`${label} 清洗后无标记`, !hasToolMarkup(out), JSON.stringify(out));
}
ok("保留正文，不连坐", stripToolMarkup("正文在前面。\n\n<tool_call>{\"name\":\"x\"}</tool_call>").includes("正文在前面"));
ok("空输入不炸", stripToolMarkup("") === "");

console.log("\n[5] 别名来自数据层（新增场地自动生效）");
const aliases = placeAliases();
ok("别名已加载", aliases.length >= 10, `count=${aliases.length}`);
ok("含「永谦」", aliases.includes("永谦"));
ok("含「教三」", aliases.includes("教三"));

console.log("\n[6] 空结果的解释力：必须带 coverage（否则模型会编场所、假承诺）");
const empty = T.searchEvents({ campus: "yuquan" });
ok("count=0 时带 coverage", Boolean(empty.coverage), JSON.stringify(empty.coverage));
ok("coverage 有总数与区间",
  typeof empty.coverage?.total_in_library === "number" &&
  Boolean(empty.coverage?.earliest) && Boolean(empty.coverage?.latest),
  JSON.stringify(empty.coverage));
ok("note 里写明覆盖区间", /覆盖.*至/.test(empty.note ?? ""), empty.note);
const future = T.searchEvents({ campus: "yuquan", date_from: "2026-12-05", date_to: "2026-12-31" });
ok("查询超出库覆盖时标注 latest_is_before_query", future.coverage?.latest_is_before_query === true);
ok("note 明确说更晚的尚未收录", /尚未收录/.test(future.note ?? ""), future.note);

console.log("\n[7] 校区取值一致性（曾把 zijingang 误写成 ziji'gang）");
/* 只断言「过滤是否严格」，不断言「库里有没有未来活动」：
   后者会随数据新鲜度腐化——2026-11-30 起库里活动全部过期，默认
   include_past=false 让 count 归零，这条断言曾误报成代码缺陷。
   数据新鲜度另设哨兵（见 [12]），不与逻辑断言混在一起。 */
const CAMPUSES = ["yuquan", "zijingang", "off_campus"];
const filtered = CAMPUSES.map((c) => [c, T.searchEvents({ campus: c, include_past: true, limit: 50 })]);
ok("campus 过滤不串味", filtered.every(([c, r]) => (r.items ?? []).every((e) => e.campus === c)), filtered.map(([c, r]) => `${c}:${r.count}`).join(" "));
const zjg = filtered.find(([c]) => c === "zijingang")[1];
ok("校区标签能解析", (zjg.items ?? []).every((e) => e.campus_label && e.campus_label !== e.campus), JSON.stringify((zjg.items ?? []).map((e) => e.campus_label)));
ok("数据里无带引号的错误拼写", JSON.stringify(T.searchEvents({ include_past: true, limit: 50 })).includes("zijin'gang") === false);

console.log("\n[8] 当前日期必须动态注入（否则模型把「11月24日」补成 2025 年）");
const tp = __test.systemPrompt();
const todayLocal = __test.todayInShanghai().date;
ok("提示词含今天日期", tp.includes(todayLocal), `期望含 ${todayLocal}`);
const weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
ok("提示词含星期", weekdays.some((w) => tp.includes(w)));
ok("提示词有日期补全规则", /不带年份/.test(tp) && /不要擅自换成其它年份/.test(tp), "缺少日期理解规则");
ok("日期不是硬编码（随系统时间走）", /^\d{4}-\d{2}-\d{2}$/.test(todayLocal) && todayLocal === new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }), todayLocal);

console.log("\n[8a] 土地公上下文：限定地点、保留边界、控制体积");
const placeFixture = {
  scoped: true,
  scope: { id: "z_test", name: "测试地点", description: "测试介绍" },
  data_as_of: "2026-12-16",
  zone_knowledge: { identity: { address: "测试地址" }, narrative: "测试叙事", history: ["沿革"], source: { name: "官方介绍" } },
  counts: { venues: 1, events: 0 },
  venues: [{ id: "v1", name: "测试场馆", category: "文化" }],
};
const placeContext = buildPlaceModel(placeFixture, "z_test");
ok("只接受匹配作用域", buildPlaceModel(placeFixture, "z_other") === null);
ok("传入已存在的地点情景资料", placeContext?.role === "place_context" && placeContext?.narrative === "测试叙事");
ok("保留来源日期和细节检索边界", placeContext?.data_as_of === "2026-12-16" && /仍需检索核实/.test(placeContext?.limitation));
ok("系统规则避免来源盲目排序和自动写回", /不能仅因来自土地公就优先/.test(PLACE_MODEL_RULES) && /不能自动写回/.test(PLACE_MODEL_RULES));
ok("上下文长度受限", JSON.stringify(buildPlaceModel({ ...placeFixture, zone_knowledge: { narrative: "x".repeat(30000) } }, "z_test")).length < 8000);

console.log("\n[9] 作用域：选区必须真正约束回答范围（否则「选哪都答玉泉」）");
const S = await import("../src/store.mjs");
const allZones = S.load().zones.map((z) => z.id);
ok("zone 表已加载", allZones.length >= 2, allZones.join(","));

/* 归属完整性：venue.zone_ids 必须都能在 zone 表里找到，否则那个场地永远查不到 */
const orphan = S.load().venues.flatMap((v) =>
  (v.zone_ids ?? []).filter((id) => !allZones.includes(id)).map((id) => `${v.id}→${id}`),
);
ok("每个场地的 zone_ids 都指向存在的 zone", orphan.length === 0, orphan.join(","));
ok("每个场地都有 zone_ids", S.load().venues.every((v) => (v.zone_ids ?? []).length > 0));

/* 越界必须是显式拒绝，不能静默返回空数组——静默空会被模型当成"这里没有" */
const crossVenue = T.resolvePlace({ name: "永谦", scope: "z_zijingang" });
ok("跨作用域解析被拒", crossVenue.matched === false && crossVenue.out_of_scope === true);
ok("拒绝时带可照读的 hint", typeof crossVenue.hint === "string" && crossVenue.hint.includes("不在"));
const crossDetail = T.getVenueDetail({ id: "v_yq_yongqian", scope: "z_zijingang" });
ok("跨作用域查详情被拒", crossDetail.found === false && crossDetail.out_of_scope === true);
const crossOpen = T.getOpeningInfo({ id: "v_yq_library", scope: "z_zijingang" });
ok("跨作用域查开放信息被拒", crossOpen.found === false && crossOpen.out_of_scope === true);

/* 范围内要正常工作，不能因为加了 scope 就全拒了 */
const inScope = T.resolvePlace({ name: "永谦", scope: "z_yuquan" });
ok("范围内解析正常", inScope.matched === true && inScope.venue?.id === "v_yq_yongqian");

/* coverage 必须按作用域统计：玉泉只有 4 条，不能说成全库 8 条 */
const scopedEv = T.searchEvents({ scope: "z_yuquan" });
ok("作用域内覆盖数小于全库", scopedEv.coverage.total_in_scope < scopedEv.coverage.total_in_library,
  `${scopedEv.coverage.total_in_scope} < ${scopedEv.coverage.total_in_library}`);
ok("玉泉作用域内活动数为 4", scopedEv.coverage.total_in_scope === 4, String(scopedEv.coverage.total_in_scope));
ok("coverage 里带上作用域", scopedEv.coverage.scope?.id === "z_yuquan");

/* 不传 scope 时要与旧行为完全一致，保证向后兼容 */
const noScope = T.searchEvents({});
ok("无 scope 时覆盖数等于全库", noScope.coverage.total_in_scope === noScope.coverage.total_in_library);
ok("无 scope 时不分作用域", noScope.query.scope === null);

/* 场地过滤要真的生效：玉泉范围查出来的每个场地都归属玉泉 */
const scopedVs = T.searchVenues({ scope: "z_yuquan", limit: 50 });
ok("范围内场地全都归属该 zone", (scopedVs.items ?? []).every((v) => S.findVenue(v.id)?.zone_ids?.includes("z_yuquan")));
/* 不写死条数：库会随采集增长（43 场地那轮就把 `=== 9` 打红了）。
   真正要守的是"原有那批一个都没丢"，以及作用域过滤不是空跑。 */
const SEED_VENUES = ["v_yq_yongqian", "v_yq_library", "v_yq_tiyuguan", "v_yq_cgb", "v_yq_science", "v_yq_track", "v_yq_pool", "v_yq_j1", "v_yq_j3"];
ok("原有 9 个场地一个都没丢", SEED_VENUES.every((id) => S.findVenue(id)), SEED_VENUES.filter((id) => !S.findVenue(id)).join(","));
ok("范围内场地数不少于 9 且过滤生效", scopedVs.count >= 9 && scopedVs.count <= 50, String(scopedVs.count));

/* 父作用域要汇总子作用域：选「浙江大学」应包含玉泉 + 紫金港 */
const parent = T.getScopeSummary({ scope: "z_zju" });
const child = T.getScopeSummary({ scope: "z_yuquan" });
ok("父作用域场地数不少于子作用域", parent.counts.venues >= child.counts.venues);
ok("父作用域活动数不少于子作用域", parent.counts.events >= child.counts.events);

/* 能力清单是给用户看的，必须能列出点位 */
ok("能力清单列出全部场地", child.venues.length === child.counts.venues && child.venues.length >= 9, `${child.venues.length}/${child.counts.venues}`);
ok("能力清单带中文类别与开放方式", child.venues.every((v) => v.category_label && v.access_mode_label));

console.log("\n[10] 能力询问必须命中路由（否则「你能查什么」会漏工具调用标记）");
for (const q of ["你能查什么", "能查什么", "这里有哪些点位", "有哪些场地", "你收录了什么", "支持哪些"]) {
  ok(`命中：${q}`, route(q).needTools === true, route(q).reason);
}
for (const q of ["你好", "谢谢", "今天心情不错", "讲个笑话"]) {
  ok(`不该命中：${q}`, route(q).needTools === false, route(q).reason);
}

console.log("\n[11] 流式前缀识别：拆块的标记也要兜住");
ok("完整标记会被认出", hasToolMarkup("<tool_call>{\"name\":\"x\"}</tool_call>"));
ok("<t 是潜在前缀，需扣住", H.heldPrefixLen("<t") === 2, String(H.heldPrefixLen("<t")));
ok("<tool_c 是潜在前缀", H.heldPrefixLen("abc<tool_c") === 7, String(H.heldPrefixLen("abc<tool_c")));
ok("< 单独也扣", H.heldPrefixLen("答案<") === 1, String(H.heldPrefixLen("答案<")));
ok("全角竖线也扣", H.heldPrefixLen("答案｜") === 1, String(H.heldPrefixLen("答案｜")));
ok("普通中文不扣", H.heldPrefixLen("图书馆八点半开门") === 0, String(H.heldPrefixLen("图书馆八点半开门")));
ok("普通英文不扣", H.heldPrefixLen("open at 8:30") === 0, String(H.heldPrefixLen("open at 8:30")));

console.log("\n[12] 作用域参数归一化");
ok("null → null", H.normalizeScope(null) === null);
ok("空串 → null", H.normalizeScope("") === null);
ok("字符串直通", H.normalizeScope("z_yuquan") === "z_yuquan");
ok("对象取 id", H.normalizeScope({ id: "z_yuquan" }) === "z_yuquan");
ok("对象取 zone_id", H.normalizeScope({ zone_id: "z_zju" }) === "z_zju");
ok("两侧空白被裁掉", H.normalizeScope("  z_zju  ") === "z_zju");


console.log("\n[13] 非流式一次性清洗：残缺标记与纯残渣");
/* 实测来源：MCP 子进程被杀后降级成纯对话，模型吐了一个残缺的「<｜」，
   非流式分支只跑 stripToolMarkup 切不干净，用户就看到了那个符号。 */
ok("残缺「<｜」被清空", cleanFinalText("<｜") === "", JSON.stringify(cleanFinalText("<｜")));
ok("残缺「<|」被清空", cleanFinalText("<|") === "", JSON.stringify(cleanFinalText("<|")));
ok("空串仍为空", cleanFinalText("") === "");
ok("纯标点当没答", cleanFinalText("。。。") === "", JSON.stringify(cleanFinalText("。。。")));
ok("正文+残缺尾巴只留正文", cleanFinalText("图书馆 22:30 关门<｜") === "图书馆 22:30 关门", JSON.stringify(cleanFinalText("图书馆 22:30 关门<｜")));
ok("完整标记整段砍掉", cleanFinalText("结论如上。<tool_call>{\"name\":\"x\"}</tool_call>") === "结论如上。", JSON.stringify(cleanFinalText("结论如上。<tool_call>{\"name\":\"x\"}</tool_call>")));
ok("DSML 尾段砍掉", cleanFinalText("开放到 22:30\n<||DSML||>tool_calls") === "开放到 22:30", JSON.stringify(cleanFinalText("开放到 22:30\n<||DSML||>tool_calls")));
ok("正常中文不动", cleanFinalText("阅览区 08:30–22:30") === "阅览区 08:30–22:30");

console.log("\n[14] 数据新鲜度哨兵（只报告，不算断言失败）");
/* 与逻辑断言分开：数据停更是运维问题，不是代码缺陷。
   但如果这里长期为 0，说明「这周有什么活动」必然答空——那是产品失效，
   所以让它每次都显眼地打印出来，而不是等用户来问。 */
const fresh = T.searchEvents({ limit: 50 });
if (fresh.count === 0) {
  console.log(`  ⚠ 库里没有今天之后的活动（覆盖 ${fresh.coverage?.earliest} ~ ${fresh.coverage?.latest}）`);
  console.log("  ⚠ 「这周有什么活动」会答空，需跑活动采集管道更新 event.json");
} else {
  console.log(`  ✓ 未来活动 ${fresh.count} 条（覆盖 ${fresh.coverage?.earliest} ~ ${fresh.coverage?.latest}）`);
}

console.log("\n[15] 检索可达：采了就要搜得到（标准 §1 铁律 5）");
/* 这一组守的是《采集标准》与代码的一致性。
   起因：文档写「写进 floors 的内容搜不到」，采集方就得把功能词抄进 tags；
   后来扩了检索字段，如果哪天被改回去，这些断言会立刻红。 */
/* 这一组守的是"功能词能不能搜到"，不是"必须命中某个字段"。
   2026-11-30 采回 43 个场所后，琴房也被补进了 tags，命中字段从 floors 变 tags，
   旧断言 `=== "floors"` 就红了——但它红的原因恰恰是检索变好了。
   所以断言收敛为：命中存在、且命中的是白名单字段之一（不能让 note/rules 这类噪音命中）。 */
const HIT_FIELDS = new Set(["name", "aliases", "category", "tags", "rooms", "floors", "practical", "narrative", "history", "address"]);
const qQin = T.searchVenues({ query: "琴房" });
const qinHit = qQin.items.find((x) => x.id === "v_yq_yongqian");
ok("「琴房」能搜到永谦", Boolean(qinHit), `count=${qQin.count}`);
ok("琴房命中的是白名单字段", HIT_FIELDS.has(qinHit?.matched_on), String(qinHit?.matched_on));
const qHall = T.searchVenues({ query: "报告厅" });
ok("「报告厅」能搜到场地且命中白名单字段", qHall.items.some((x) => HIT_FIELDS.has(x.matched_on)), JSON.stringify(qHall.items.map((x) => `${x.name}:${x.matched_on}`).slice(0, 4)));
const qNone = T.searchVenues({ limit: 3 });
ok("不带关键词时 matched_on 为空", qNone.items.every((x) => x.matched_on === null));
/* 模型常把概念写成多个词（"琴房 钢琴"），整串匹配会落空 —— 实测返回过 0 条 */
const qMulti = T.searchVenues({ query: "琴房 钢琴" });
ok("多词查询按分词回退", qMulti.items.some((x) => x.id === "v_yq_yongqian"), `count=${qMulti.count}`);
const qOrg = T.searchEvents({ keyword: "数学学院", include_past: true });
ok("活动可按主办单位名搜到", qOrg.items.some((e) => String(e.organizer).includes("数学")), `count=${qOrg.count}`);
ok("类别枚举覆盖跨类型场景", ["mall", "scenic", "museum", "station"].every((c) => c in T.CATEGORY_LABEL));

console.log("\n[16] 路由必须认识功能词（否则「哪里能练琴」走不到检索）");
/* 实测来源：数据里永谦有琴房、search_venues 也搜得到，但问「玉泉哪里能练琴」时
   路由判出 no_rule_hit（句子既没有场地名、也没有"开放/几点"），工具压根没挂上，
   模型手上没数据只能哑火。检索能力做完了却被路由挡在门外，比搜不到更隐蔽。 */
for (const q of ["玉泉哪里能练琴", "哪里能自习", "有没有琴房", "能打羽毛球吗", "有地方复印吗"]) {
  ok(`命中：${q}`, route(q).needTools === true, route(q).reason);
}
/* 校区级问题（校史/地址/总机）答案只在 get_scope_summary 的 zone_knowledge 里。
   实测「玉泉校区什么来头？学校总机多少」判 no_rule_hit → 不挂工具 → 回答为空。 */
for (const q of ["玉泉校区什么来头", "学校总机多少", "浙大玉泉哪年建的", "这个校区的历史"]) {
  ok(`校区级命中：${q}`, route(q).needTools === true, route(q).reason);
}
for (const q of ["你好", "谢谢", "今天心情不错", "讲个笑话", "帮我写首诗"]) {
  ok(`不该命中：${q}`, route(q).needTools === false, route(q).reason);
}

console.log("\n[17] 活动时效必须自证（不能拿全库截止日给活动背书）");
/* 起因：store 的 dataAsOf 是四张表取最大。venue 一动，活动回答也会显示新的截止日，
   模型就会说"数据截止 12-15，本周已覆盖"——把接入时间差说成真实空集。
   search_events 必须带 events_as_of，且它等于 event.json 自己的 data_as_of。 */
const evTable = JSON.parse(readFileSync(new URL("../data/event.json", import.meta.url), "utf8"));
const evProbe = T.searchEvents({ limit: 5 });
ok("search_events 的 data_as_of 取自活动表", evProbe.data_as_of === evTable.data_as_of, `got=${evProbe.data_as_of} expect=${evTable.data_as_of}`);
ok("coverage 暴露 events_as_of", evProbe.coverage?.events_as_of === evTable.data_as_of, `got=${evProbe.coverage?.events_as_of}`);
ok("coverage 暴露 events_stale_days", Number.isInteger(evProbe.coverage?.events_stale_days), `got=${evProbe.coverage?.events_stale_days}`);

console.log("\n[18] 学术扩展：检索可达 + 证据链 + 语义红线");
/* 这批数据的价值全在元字段（claim_type / verification_status / freshness / limitation）。
   它们一旦被"顺手规整"掉，答案就会从"有保留的准确"退化成"没保留的过度断言"。
   所以断言直接钉在元字段上，而不是钉在文案上。 */
const acad = A.loadAcademic();
ok("学术扩展已导入", acad != null);
if (acad) {
  ok("学术计数：教师 10 / 论文 8 / 奖项 5", acad.counts.people === 10 && acad.counts.papers === 8 && acad.counts.achievements === 5, JSON.stringify(acad.counts));

  /* 检索必须真的到得了人和奖，而不是只剩问答卡
     （第一版把类别名当数据键名用，person → a["person"] 恒 undefined，
     结果只命中 qa_cards，而 total_matched 看上去"有结果"） */
  const s1 = A.searchAcademics({ query: "赵春晖 国家奖" });
  ok("「赵春晖 国家奖」命中教师本人", s1.items.some((x) => x.id === "ap_zhao"), s1.items.map((x) => x.id).join(","));
  const s2 = A.searchAcademics({ query: "李铁风 深海" });
  ok("「李铁风 深海」命中教师与论文", s2.items.some((x) => x.id === "ap_litf") && s2.items.some((x) => x.id === "pub_robot2021"), s2.items.map((x) => x.id).join(","));
  const s3 = A.searchAcademics({ query: "薄拯 储能" });
  ok("「薄拯 储能」能命中", s3.items.some((x) => x.id === "ap_bo"), s3.items.map((x) => x.id).join(","));

  /* 中文长句没有空格：把问句当关键词撞字段必然全军覆没。
     「工控新楼里有哪些老师」曾经让模型连查 6 轮后答空——不是模型笨，是检索反查不到。 */
  const sBuilding = A.searchAcademics({ query: "工控新楼里有哪些老师" });
  const peopleAtControl = sBuilding.items.filter((x) => x.kind === "person");
  ok("「工控新楼里有哪些老师」能反查到人", peopleAtControl.length >= 3, sBuilding.items.map((x) => x.id).join(","));
  ok(
    "反查出来的人确实以该楼为公开地址",
    peopleAtControl.every((x) => acad.people.find((p) => p.id === x.id)?.campus_association?.base_venue_id === "v_yq_control"),
  );
  const sJ9 = A.searchAcademics({ query: "第九教学楼有谁" });
  ok("「第九教学楼有谁」命中李铁风", sJ9.items.some((x) => x.id === "ap_litf"), sJ9.items.map((x) => x.id).join(","));
  const sCollege = A.searchAcademics({ query: "控制学院有哪些老师" });
  ok(
    "「控制学院有哪些老师」同时给出学院与成员",
    sCollege.items.some((x) => x.id === "ao_cse") && sCollege.items.some((x) => x.kind === "person"),
    sCollege.items.map((x) => x.id).join(","),
  );
  const sRobot = A.searchAcademics({ query: "玉泉有哪些做机器人的老师" });
  ok("「做机器人的老师」靠研究方向命中而非靠空格切词", sRobot.items.some((x) => x.id === "ap_zhang"), sRobot.items.map((x) => x.id).join(","));
  const sShort = A.searchAcademics({ query: "MoiréEar 真的拿最佳论文了吗" });
  ok("论文短标题（冒号前）可检索", sShort.items.some((x) => x.id === "pub_moireear2026"), sShort.items.map((x) => x.id).join(","));

  /* 单位必须给中文名。只给 ao_cse，模型会照着 cs 猜成「计算机学院」——
     实测错过一次，错在输出格式不在模型。 */
  const zhang = A.searchAcademics({ query: "张宇" }).items.find((x) => x.id === "ap_zhang");
  ok("人物结果带中文单位名", zhang?.organization === "控制科学与工程学院", String(zhang?.organization));
  ok("人物结果带中文楼宇名", zhang?.campus?.venue_name === "工业控制研究所楼", String(zhang?.campus?.venue_name));
  const dZhang = A.getAcademicDetail({ id: "ap_zhang" });
  ok("详情 resolved 给出单位中文名", dZhang.resolved?.organization === "控制科学与工程学院", String(dZhang.resolved?.organization));

  /* 证据链：每个有 frozen provenance 的字段都要能落到真实来源 URL */
  const dAward = A.getAcademicDetail({ id: "aa_zhao_nat" });
  ok("奖项详情返回 provenance", (dAward.provenance ?? []).length > 0, String(dAward.provenance?.length));
  ok(
    "provenance 每个字段都能回溯到带 URL 的来源",
    (dAward.provenance ?? []).every((p) => p.sources.length > 0 && p.sources.every((s) => s.url && s.retrieved_at)),
  );
  ok("政府核实奖项保留 verification_status", dAward.record.verification_status === "government_register_verified", dAward.record.verification_status);
  ok("赵春晖在国家奖中为第三完成人", dAward.related.contributors.find((c) => c.id === "ap_zhao")?.position === 3);

  /* 作者自报奖项不得升级 */
  const dMo = A.getAcademicDetail({ id: "aa_moireear" });
  ok("作者自报奖项状态未被升级", dMo.record.verification_status === "author_homepage_reported_pending_organizer_confirmation", dMo.record.verification_status);
  ok("作者自报奖项带 limitation", Boolean(dMo.record.limitation));
  ok("作者自报奖项的阅读规则禁止称已核验", dMo.reading_rules.some((r) => r.includes("不得") || r.includes("自报")));

  /* 论文作者角色：通讯作者 ≠ 第一作者 */
  const dPaper = A.getAcademicDetail({ id: "pub_robot2021" });
  ok("论文标注本校作者通讯作者角色", dPaper.record.local_author_roles.some((r) => r.person_id === "ap_litf" && r.role === "corresponding_author"));
  ok("论文第一署名作者与本校角色分列", dPaper.record.first_listed_author === "Guorui Li");
  ok("论文带 campus_attribution（署名≠实验地点）", typeof dPaper.record.campus_attribution === "string" && dPaper.record.campus_attribution.length > 0);

  /* 在场性：旧址待核实的必须自曝 */
  const dLitf = A.getAcademicDetail({ id: "ap_litf" });
  ok("李铁风旧址标记为待核实", dLitf.record.campus_association.freshness === "older_address_needs_recheck", dLitf.record.campus_association.freshness);
  ok("在场性一律未独立确认", dLitf.record.campus_association.current_address_independently_confirmed === false);

  /* 跨包外键：人物挂的楼必须在场地库真实存在 */
  const venueIds = new Set(T.searchVenues({ limit: 50 }).items.map((v) => v.id));
  const linked = acad.people.map((p) => p.campus_association?.base_venue_id).filter(Boolean);
  ok("人物关联楼宇全部存在于场地库", linked.every((id) => venueIds.has(id)), linked.filter((id) => !venueIds.has(id)).join(","));

  /* 路由：数据接进来但路由不认 = 白接（本项目已踩三次） */
  for (const q of ["赵春晖拿了什么国家奖", "玉泉有哪些做机器人的老师", "李铁风的Nature论文他是第几作者", "薄拯研究什么"]) {
    ok(`学术问题命中路由：${q}`, route(q).needTools === true, route(q).reason);
  }
  ok("闲聊不被学术词误伤：你好", route("你好").needTools === false, route("你好").reason);
}

console.log("\n[19] place-context：状态语义 + 证据闭合 + 分页/游标 + 路径与同名");
/* 这一层最容易"看起来能用"：返回 JSON、有字段、没报错，
   但状态写错、证据断链、分页重漏、同名合并——用户看到的仍是流畅的错误答案。
   所以断言全部钉在契约上，不钉在文案上。 */
const ctx = C.loadContext();
ok("place-context 投影已导入", ctx != null);
if (ctx) {
  const rev = ctx.meta.knowledge_revision;
  const allStatus = new Set(C.STATUS);

  /* ① 状态合法性：所有出口都只能给这七个，且**不许出现 ok** */
  const outs = [
    C.searchContext({ query: "图书馆", limit: 3 }),
    C.searchContext({ query: "zzz本批不存在的东西", limit: 3 }),
    C.getContextEntity({ id: "v_yq_library" }),
    C.getContextEntity({ id: "不存在的实体id" }),
    C.getContextRelations({ id: "v_yq_library", hops: 1 }),
    C.getContextRelations({ id: "v_yq_library", hops: 3 }),
    C.getOfficePath({ name: "王平" }),
    C.getOfficePath({ name: "无此人甲乙丙" }),
    C.getContextCoverage(),
    C.searchContext({ query: "图书馆", scope: "z_zijingang" }),
  ];
  ok("所有出口状态都在枚举内", outs.every((o) => allStatus.has(o.status)), outs.map((o) => o.status).join(","));
  ok("本层永不返回 ok（完整度未知，没资格宣称齐全）", outs.every((o) => o.status !== "ok"));
  ok("unknown 不带业务载荷", outs.filter((o) => o.status === "unknown").every((o) => o.payload == null));
  ok("所有出口带同一修订", outs.every((o) => o.revision === rev), rev);

  /* ② 证据闭合：返回的每条证据都必须能点到来源，每个 evidence_id 都要有实体 */
  const closure = outs.every((o) => {
    const evIds = new Set(o.evidence.map((e) => e.id));
    const srcIds = new Set(o.sources.map((s) => s.id));
    const claimsOk = o.claims.every((c) => (c.evidence_ids ?? []).every((e) => evIds.has(e)));
    const evOk = o.evidence.every((e) => (e.source_ids ?? []).every((s) => srcIds.has(s)));
    return claimsOk && evOk;
  });
  ok("claim→evidence→source 三级闭合", closure);
  /* 两批证据字段不同：旧输入用 claim_type，新采集用 evidence_type/checked_date。
     断言钉"有没有类型与日期标注"，不钉具体字段名——钉字段名会让新数据一律不达标。 */
  const allEv = outs.flatMap((o) => o.evidence);
  ok("证据条目都带类型标注", allEv.every((e) => e.claim_type || e.evidence_type));
  ok("证据条目都带取回/核对日期", allEv.every((e) => !!e.retrieved_at));

  /* ③ 状态语义对得上：命中有结果=partial、无命中=empty、证据不足=unknown */
  ok("检索有命中 → partial", C.searchContext({ query: "图书馆" }).status === "partial");
  ok("检索无命中 → empty（不是 unknown）", C.searchContext({ query: "zzz本批不存在的东西" }).status === "empty");
  ok("实体未收录 → unknown", C.getContextEntity({ id: "不存在的实体id" }).status === "unknown");
  ok("超 2 跳 → failed 并说明要拆查询", C.getContextRelations({ id: "v_yq_library", hops: 3 }).status === "failed");
  ok("跨作用域 → blocked", C.searchContext({ query: "图书馆", scope: "z_zijingang" }).status === "blocked");

  /* ④ 办公室路径：三段固定路径 + 逐段证据 + 未破链路 */
  const wang = C.getOfficePath({ name: "王平" });
  const wangPath = wang.payload.answers[0].paths[0];
  ok("王平路径为人物→房间→楼宇→校区四节点", wangPath.segments.length === 3, String(wangPath.segments?.length));
  ok("王平路径谓词顺序正确", wangPath.segments.map((s) => s.predicate).join(",") === "published_office_at,part_of,mapped_in_scope", wangPath.segments.map((s) => s.predicate).join(","));
  ok("王平路径完整", wangPath.complete === true);
  ok("王平地址含周亦卿301A", wang.payload.answers[0].published_addresses.some((a) => a.includes("301A")), JSON.stringify(wang.payload.answers[0].published_addresses));
  ok("每段都带 claim_id 与 evidence", wangPath.segments.every((s) => s.claim_id && (s.evidence_ids ?? []).length));
  ok("在场/接待/入楼三项恒为 null（不猜）", wang.payload.answers[0].current_presence === null && wang.payload.answers[0].visit_permission === null);

  /* ⑤ 同名不合并：高飞两个身份必须同时出现且要求消歧 */
  const gao = C.getOfficePath({ name: "高飞" });
  ok("同名高飞返回 2 个身份", gao.payload.answers.length === 2, String(gao.payload.answers.length));
  ok("高飞标记需要消歧", gao.payload.disambiguation.needed === true);
  const gaoCse = C.getOfficePath({ name: "高飞", organization_id: "o_cse" });
  ok("限定控制学院后只剩 1 个身份", gaoCse.payload.answers.length === 1);
  ok("限定后地址为教十八 303", gaoCse.payload.answers[0].published_addresses.some((a) => a.includes("303")));
  ok("另一身份地址保留原文（高分子楼606）", C.getOfficePath({ name: "高飞" }).payload.answers.some((a) => a.published_addresses.some((x) => x.includes("高分子"))));

  /* ⑥ 跨校区/旧址/未解析：三种断裂要能区分，不能都当"有地址" */
  const tian = C.getOfficePath({ name: "田良飞" }).payload.answers[0];
  ok("田良飞西溪地址原样保留", tian.published_addresses.some((a) => a.includes("西溪")), JSON.stringify(tian.published_addresses));
  ok("西溪地址不产生玉泉路径", tian.paths.length === 0);
  ok("未解析地址给出 unresolved_reason", !!tian.unresolved_reason);
  const shu = C.getOfficePath({ name: "舒元超" }).payload.answers[0];
  ok("舒元超只有楼群名、路径不完整", shu.path_complete === false && shu.published_addresses.some((a) => a.includes("工控新楼")));

  /* ⑦ 时间语义：抓取日不能把旧地址变新 */
  const litf = C.getOfficePath({ name: "李铁风" });
  const litfAddr = litf.payload.answers.find((a) => a.published_addresses.length);
  ok("李铁风旧址标 historical", litfAddr.address_records.some((r) => r.temporal.state === "historical"), litfAddr.address_records.map((r) => r.temporal.state).join(","));
  const undated = wang.payload.answers[0].address_records[0];
  ok("无日期地址不得标成 current_window", undated.temporal.state !== "current_window", undated.temporal.state);
  ok("抓取日期单独保留（checked_date）", !!undated.checked_date);

  /* ⑧ 分页：按条目边界切分，不重不漏，游标绑修订与查询 */
  const p1 = C.getContextEntity({ id: "v_yq_library", max_bytes: 4000 });
  ok("小预算触发分页", p1.pagination.has_more === true && !!p1.pagination.cursor);
  const p2 = C.getContextEntity({ id: "v_yq_library", max_bytes: 4000, cursor: p1.pagination.cursor });
  const ids1 = [...p1.payload.attributes, ...p1.payload.relations].map((x) => x.id);
  const ids2 = [...p2.payload.attributes, ...p2.payload.relations].map((x) => x.id);
  ok("两页不重复", ids1.every((id) => !ids2.includes(id)));
  ok("两页连续（条数合计 ≤ 总数）", ids1.length + ids2.length <= p1.payload.counts.attributes + p1.payload.counts.relations);
  const forged = Buffer.from(JSON.stringify({ o: 0, k: "other", r: rev, s: "z_yuquan" })).toString("base64url");
  ok("游标绑定查询条件：换查询 → conflict", C.getContextEntity({ id: "v_yq_library", cursor: forged }).status === "conflict");
  const oldRev = Buffer.from(JSON.stringify({ o: 0, k: "x", r: "yq_old", s: "z_yuquan" })).toString("base64url");
  ok("游标绑定修订：旧修订 → conflict", C.getContextEntity({ id: "v_yq_library", cursor: oldRev }).status === "conflict");
  ok("预算内返回（≤ max_bytes 的 1.2 倍）", Buffer.byteLength(JSON.stringify(C.getContextRelations({ id: "v_yq_library", hops: 2, max_bytes: 8000 }))) < 8000 * 1.2);

  /* ⑨ 关系：2 跳上限 + 逐边证据 + 无路径说"未收录" */
  const rel2 = C.getContextRelations({ id: "v_yq_library", hops: 2 });
  ok("2 跳返回路径", rel2.payload.total_paths > 0, String(rel2.payload?.total_paths));
  ok("每条边都带证据", rel2.payload.paths.every((p) => p.edges.every((e) => (e.evidence_ids ?? []).length)));
  const relNone = C.getContextRelations({ id: "z_yuquan", predicate: "no_such_predicate" });
  ok("无路径 → unknown 且明说未收录", relNone.status === "unknown" && relNone.limitations.some((l) => l.includes("未收录")), relNone.status);

  /* ⑩ 检索召回：这几句都是从真实问法里挑出来的（断字/口语/长短语） */
  const recall = {
    老香樟: "tree_010631200004",
    樱花: "tree",
    访客网络: "service_yq_guest_network",
    磁定位医疗机器人: "p_",
  };
  for (const [q, want] of Object.entries(recall)) {
    const r = C.searchContext({ query: q, limit: 8 });
    ok(`召回：${q}`, r.payload.items.some((x) => x.id.includes(want) || x.name.includes("香樟") || x.name.includes("樱花")), r.payload.items.map((x) => x.name).join(","));
  }
  ok("同义词：访客Wi-Fi 命中访客无线网络", C.searchContext({ query: "访客Wi-Fi" }).payload.items.some((x) => x.id === "service_yq_guest_network"));

  /* ⑪ 统一事实来源：旧四表指纹必须与本投影导入时一致 */
  const venueFile = readFileSync(new URL("../data/venue.json", import.meta.url));
  const nowPrint = createHash("sha256").update(venueFile).digest("hex");
  ok("旧四表与投影同源（venue.json 指纹一致）", ctx.meta.legacy_files["venue.json"] === nowPrint, "重跑 import-context.mjs --write 重新投影");

  /* ⑫ 覆盖：完整度必须是 null，缺口必须能列出来 */
  const cov = C.getContextCoverage();
  ok("全校完整度恒为 null", cov.coverage.whole_campus_completeness === null);
  ok("能列出 open gaps", cov.payload.open_gaps.length > 0, String(cov.payload.open_gaps.length));
  ok("冲突记录被保留", cov.payload.conflicts.length > 0, String(cov.payload.conflicts.length));

  /* ⑬ 路由：这是本项目第四次"数据接进来但路由不认"（练琴→校区来头→学术→景观/服务） */
  for (const q of ["老香樟现在几岁", "访客Wi-Fi怎么连", "王平办公室在哪里", "玉泉图书馆几点关门"]) {
    ok(`context 问题命中路由：${q}`, route(q).needTools === true, route(q).reason);
  }
  ok("闲聊不被 context 词误伤：今天天气不错", route("今天天气不错").needTools === false, route("今天天气不错").reason);
}

/* [20] 校区轮廓：环是权威，圆只是"还没有环"时的兜底。
   起因：1000 米近似圆把玉古路东侧 200 米的校外点判成玉泉，
   用户指着地图说"这个区域不是玉泉校区"——近似一旦覆盖精确，区域就不可信了。 */
{
  const boundary = S.load().zoneById.get("z_yuquan").boundary;
  ok(
    "玉泉轮廓是实测面，不再是 12 边形近似",
    boundary.status === "polygon" && (boundary.point_count ?? 0) >= 60,
    `${boundary.status} / ${boundary.point_count} 点`,
  );
  ok("轮廓坐标系与库内点位一致（GCJ-02）", boundary.crs === "GCJ-02", String(boundary.crs));

  const center = S.zoneForPlace({ lng: 120.121703, lat: 30.264273 });
  ok("轮廓中心 → polygon", center.confidence === "polygon" && center.zone?.id === "z_yuquan", center.confidence);

  const offCampus = S.zoneForPlace({ lng: 120.13, lat: 30.264 });
  ok(
    "轮廓外 200 米不被近似圆拉进来",
    offCampus.confidence === "outside",
    `${offCampus.confidence} → ${offCampus.zone?.id}`,
  );

  const edge = S.zoneForPlace({ lng: 120.124, lat: 30.2705 });
  ok("紧贴边界的点给带不确定性的归属", edge.confidence === "polygon_edge" && edge.zone?.id === "z_yuquan", edge.reason);

  const zjg = S.zoneForPlace({ lng: 120.0868, lat: 30.3045 });
  ok("还没有轮廓的校区仍走圆兜底", zjg.confidence === "approx_circle" && zjg.zone?.id === "z_zijingang", zjg.confidence);

  /* 最强的一条：库里已校准的高德点位必须全部判进玉泉。
     8/8 说明环与高德坐标体系真对齐了；以后换环、改投影、坐标系搞错，这条会立刻报警。 */
  const checked = S.load().venues.filter((v) => v.coord && v.coord_status && v.coord_status !== "pending");
  const hit = checked.filter((v) => S.zoneForPlace({ lng: v.coord.lng, lat: v.coord.lat }).zone?.id === "z_yuquan");
  ok(
    "已校准点位全部落在轮廓内（对齐校验）",
    checked.length > 0 && hit.length === checked.length,
    `${hit.length}/${checked.length}`,
  );
}

/* [21] 三通道：网络证据这一环最容易"看起来接上了、其实把脏东西带进来"。
   四个必测点：检索回显会不会跟着证据进上下文、URL 会不会重复、
   空结果识别准不准（不准就不会触发联网）、以及没有凭证时是否真的降级而不是假装。 */
{
  const leaked = "Search results for query: 玉泉 讲座 活动\n目前未检索到玉泉校区 12 月讲座。";
  const clean = W.stripSearchArtifacts(leaked);
  ok("剥掉检索回显、保留证据正文", !/Search results for query/.test(clean) && clean.includes("未检索到"), JSON.stringify(clean.slice(0, 40)));

  const markup = "Search results for query: x<|open|>tools<|sep|><|open|>call tool=\"web_search\"<|sep|><|close|>message<|sep|>";
  ok("纯标记泄漏被清成空（不留半截符号）", W.stripSearchArtifacts(markup) === "", JSON.stringify(W.stripSearchArtifacts(markup)));

  const blocks = [
    { type: "web_search_tool_result", content: [
      { type: "web_search_result", url: "https://www.isee.zju.edu.cn/a.htm", title: "笃信论坛", page_age: "2026-11-25" },
      { type: "web_search_result", url: "https://www.isee.zju.edu.cn/a.htm", title: "重复项", page_age: "2026-11-25" },
      { type: "web_search_result", url: "https://example.com/b.htm", title: "校外新闻", page_age: null },
    ] },
  ];
  const rs = W.extractResults(blocks);
  ok("检索结果结构化 + 去重", rs.length === 2, "n=" + rs.length);
  ok("站点名去掉 www 前缀", rs[0]?.site === "isee.zju.edu.cn", rs[0]?.site);
  ok("官方域名排在前面", W.rankResults(rs)[0].site === "isee.zju.edu.cn", W.rankResults(rs)[0].site);

  const html = "<li class=\"b_algo\"><h2><a href=\"https://zju.edu.cn/x\">讲座通知</a></h2><p class=\"b_lineclamp2\">11月25日&lt;b&gt;玉泉&lt;/b&gt;</p></li>";
  const bs = W.parseBingHtml(html);
  ok("Bing 兜底能解出标题/链接/片段", bs.length === 1 && bs[0].title === "讲座通知" && /玉泉/.test(bs[0].snippet), JSON.stringify(bs[0] ?? null));

  ok("空结果识别：count=0", H.isEmptyToolResult({ count: 0 }) === true);
  ok("空结果识别：matched=false", H.isEmptyToolResult({ matched: false }) === true);
  ok("空结果识别：status=empty", H.isEmptyToolResult({ status: "empty", claims: [] }) === true);
  ok("非空结果不误判", H.isEmptyToolResult({ count: 3, venues: [{ name: "永谦" }] }) === false);

  ok("时效判定：今天有什么活动", H.isTimeSensitive("玉泉今天有什么活动") === true);
  ok("时效判定：图书馆几点关门不算（库内稳定事实，不该为它联网）", H.isTimeSensitive("图书馆几点关门") === false);

  ok("站点头去重并最多三个", H.webSitesHeader(["a.cn", "a.cn", "b.cn", "c.cn", "d.cn"]) === "a.cn,b.cn,c.cn", H.webSitesHeader(["a.cn", "a.cn", "b.cn", "c.cn", "d.cn"]));
  ok("宿主工具名固定为 search_web", H.WEB_SEARCH_TOOL.function.name === "search_web");
  ok("工具描述写明「库内已有不要覆盖」", /不要.*覆盖/.test(H.WEB_SEARCH_TOOL.function.description));

  const src = readFileSync(new URL("../src/agent-host.mjs", import.meta.url), "utf8");
  ok("提示词融合地点情景资料与联网", src.includes("地点资料与联网作答规则"));
  ok("本地空结果会带联网提示", src.includes("_web_hint"));
  ok("末轮有宿主兜底检索（模型不搜也不会答成没收录）", src.includes("auto web fill"));
  /* 这条断言看着脆，但它锁的是一个容易退化的决策：
     两个条件要用「或」，写成「与」就等于只有"本地空 + 时效"才补，
     校外问题又回到"模型自觉"也就不稳了。 */
  ok("兜底触发是「或」：时效且查空，或校外意图", /\(sawEmptyLocal && isTimeSensitive\(question\)\) \|\| hasOffCampusIntent\(question\)/.test(src));

  /* 没有凭证时必须真的降级：返回 unavailable，而不是抛错或假装查过。 */
  const noKey = (await import("../src/websearch.mjs")).createWebSearch({ kimi: null, bing: false });
  ok("无凭证时 enabled=false", noKey.enabled() === false);
  const r = await noKey.search({ query: "玉泉 讲座" });
  ok("无凭证时返回 unavailable 并说明原因", r.status === "unavailable" && (r.limitations ?? []).length > 0, r.status);
}

/* [22] 检索主通道换成 DeepSeek。两个必测点：
   ① DeepSeek 不填 page_age，日期缺口只能靠 date_hint 从片段里抽——
      抽错比不抽更糟（会把去年的旧通知说成今年的活动），所以要测"抽不到就留空"；
   ② 它偶尔把搜索引擎自己的结果页（soso.com/searchList.jsp）当网页返回，
      这类条目必须沉底，不能占着官方域名该在的位置。 */
{
  ok("抽带年份的完整日期", W.inferDateHint("报名截止 2026年12月18日") === "2026-12-18", W.inferDateHint("报名截止 2026年12月18日"));
  ok("抽短横线日期", W.inferDateHint("发布 2026-11-30 10:00") === "2026-11-30", W.inferDateHint("发布 2026-11-30 10:00"));
  ok("只有月日也抽（返回 MM-DD，调用方自行降权）", W.inferDateHint("12月6日社团嘉年华") === "12-06", W.inferDateHint("12月6日社团嘉年华"));
  ok("没有日期就返回 null，不硬凑", W.inferDateHint("信息与电子工程学院中文网") === null, String(W.inferDateHint("信息与电子工程学院中文网")));
  ok("不把电话数字误判成日期", W.inferDateHint("电 87951234 转 608") === null, String(W.inferDateHint("电 87951234 转 608")));

  const dsBlocks = [{ type: "web_search_tool_result", content: [
    { type: "web_search_result", url: "https://atc.zju.edu.cn/n.htm", title: "12月上机培训通告", snippet: "发布时间 2026-11-30", page_age: null },
  ] }];
  const d1 = W.extractResults(dsBlocks)[0];
  ok("page_age 为空时补 date_hint", d1.page_age === null && d1.date_hint === "2026-11-30", JSON.stringify({ age: d1.page_age, hint: d1.date_hint }));
  ok("snippet 原样保留（DeepSeek 给正文，Kimi 不给）", d1.snippet === "发布时间 2026-11-30", JSON.stringify(d1.snippet ?? null));

  const withAge = W.extractResults([{ type: "web_search_tool_result", content: [
    { type: "web_search_result", url: "https://www.isee.zju.edu.cn/a.htm", title: "笃信论坛", page_age: "2026-11-25" },
  ] }])[0];
  ok("上游给了 page_age 就不再抽 date_hint（避免两套日期打架）", withAge.page_age === "2026-11-25" && withAge.date_hint === undefined, JSON.stringify(withAge));

  const mixed = W.rankResults([
    { site: "soso.com", url: "https://m.soso.com/web/searchList.jsp?kw=x", page_age: null },
    { site: "zhubian.com", url: "https://www.zhubian.com/a.html", page_age: null },
    { site: "isee.zju.edu.cn", url: "https://www.isee.zju.edu.cn/b.htm", page_age: null },
  ]);
  ok("搜索引擎自己的结果页沉到最后", mixed[2].site === "soso.com", mixed.map((x) => x.site).join(" > "));
  ok("官方域名仍然第一", mixed[0].site === "isee.zju.edu.cn", mixed[0].site);

  const mod = await import("../src/websearch.mjs");
  const dsOnly = mod.createWebSearch({ deepseek: { apiKey: "sk-test" }, bing: false });
  ok("传 deepseek 凭证时 provider 报 deepseek", dsOnly.status().provider === "deepseek" && dsOnly.enabled() === true, JSON.stringify(dsOnly.status()));
  const kimiOnly = mod.createWebSearch({ kimi: { apiKey: "sk-test" }, bing: false });
  ok("Kimi 保留为备用通道（传了才生效）", kimiOnly.status().provider === "kimi", JSON.stringify(kimiOnly.status()));
  ok("两家都不传、只留 Bing 时 provider 报 bing", mod.createWebSearch({ bing: true }).status().provider === "bing");

  /* 校外意图判定：扩兜底触发范围的前提是判得准。
     判松了每次都白等 8 秒，判紧了又回到"模型不搜就答半截"。 */
  ok("「附近有什么咖啡馆」算校外意图", H.hasOffCampusIntent("玉泉附近有什么咖啡馆") === true);
  ok("「周边适合散步的地方」算校外意图", H.hasOffCampusIntent("玉泉周边适合散步的地方") === true);
  ok("「附近的教学楼怎么走」不算——答案在院墙里，联网是浪费", H.hasOffCampusIntent("附近的教学楼怎么走") === false, String(H.hasOffCampusIntent("附近的教学楼怎么走")));
  ok("「永谦几点关门」不算校外意图", H.hasOffCampusIntent("永谦学生活动中心几点关门") === false);
}

/* [23] 未收录区域（z_outside）：文案与行为不能再自证"答不了"。
   起因：对话框里三行都在说"未收录/答不了"，模型照着拒答，还把用户推回地图搜索。
   三通道接上之后"答不了"已经是假话，所以这段锁两件事：
   ① 提示词不再把范围外一律拒答，也不再禁止补充；
   ② 未收录区域在两条链路（工具环 / 纯对话）都要能触发联网补证。 */
{
  const out = H.systemPrompt({ scopeId: "z_outside", scopeLabel: "未收录区域" });
  const normal = H.systemPrompt({ scopeId: "z_yuquan", scopeLabel: "浙江大学玉泉校区" });

  ok("未收录区域不再下令「只回答这个范围内」", !out.includes("你只回答这个范围内的地点与活动"), out.slice(0, 40));
  ok("未收录区域明确要求不要拒答", out.includes("不要因为本地没资料就拒答"));
  ok("未收录区域禁止把用户推回地图搜索", out.includes("把用户推回地图搜索"));
  ok("未收录区域要求标明「库内没有」的界限", out.includes("不要假装知道这里的点位") && out.includes("也不要用别处的场地凑答案"));
  ok("未收录区域仍禁止把库外内容说成本库收录（不入库口径）", out.includes("不要假装知道这里的点位") && out.includes("不要因为本地没资料就拒答"));
  ok("正常作用域保持原严格口径（不能被顺手改掉）", normal.includes("你只回答这个范围内的地点与活动"));

  const src = readFileSync(new URL("../src/agent-host.mjs", import.meta.url), "utf8");
  ok("兜底检索对 z_outside 无条件生效", /scopeEmpty \|\| /.test(src));
  ok("联网补证抽成一处，两条链路共用", (src.match(/await fillWebEvidence/g) ?? []).length === 2,
    "调用 " + (src.match(/await fillWebEvidence/g) ?? []).length + " 次");
  ok("未收录区域的检索词带上地点名", src.includes("placeCtx.name + \" \" + q"));

  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  ok("页面不再出现「这个范围我答不了」", !page.includes("这个范围我答不了"));
  ok("页面说明地点资料可由土地公补充", page.includes("土地公资料待积累 · 可联网了解"));
  ok("空态说明不再重复三遍（长句已删）", !page.includes("这里没有收录任何点位。切到一个已收录的区域"));
  ok("未收录态不再渲染空的「点位」标题行", page.includes("capRow.style.display = outside ? 'none' : ''"));
  ok("未发布地点资料时明确仍可联网", page.includes("这里暂时没有已发布的地点资料，回答会按需结合联网信息"));
  ok("请求体带上当前地点，供联网定位", page.includes("body.place = { name: pd.name"));
}


/* [24] 对话抬头：地点名 + 一组数字。
   原来抬头那个「绿点 Locus 助手」是卡片里唯一在自我介绍的文案，位置让给真正的信息。
   数字拆两层，锁 4 件事：
   ① 身份行不能借尸还魂（用户明确要求去掉）；
   ② 「多少 POI」（高德收录量）与「已建 N」（库内点位）是两件事，不许合并成一个数；
      但「已建 N」全页只由作用域条说一次，抬头不再复读（2026-12-03）；
   ③ 高德数拿不到时整段留空，绝不渲染 0 或占位（宁可少一行字也不给假数）；
   ④ 有边界按面数、没边界按圆数，两条路径都要在。 */
{
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

  ok("抬头不再有「Locus 助手」身份行", !page.includes("who.innerHTML = '<span class=\"k\">"));
  ok("抬头留出了数字槽", page.includes("poi.className = 'ch-poi'"));
  ok("空槽自动收起，不占位不留白", page.includes(".ch-poi:empty{display:none}"));
  ok("换地点会重算数字", /function rebindChatPlace[\s\S]{0,400}paintHeadPoi\(d\);/.test(page));
  ok("区域判定完再重绘抬头", /chat\.scopeInfo = \{ zone: zone[\s\S]{0,200}paintHeadPoi\(d\);/.test(page));

  /* 2026-12-21 用户要求抬头不再显示「N POI」：总量仍查、仍缓存给来源行用，只是抬头不重复摆。 */
  ok("抬头不再摆 POI 总数，但总量仍缓存给来源行", !page.includes("fmtInt(c.count) + '</span> POI'")
    && /chat\.poiCount = r;/.test(page) && page.includes("refreshAnswerSourcesPoi();")
    && page.includes("const why = !c ? chat.poiWhy : null;"));
  /* 2026-12-03：抬头的「已建 N / 未建库」和作用域条「已收录 N 个点位」同数同事，
     同屏读两遍是噪音，抬头那份已删。锁住"只在一处出现"，别又被加回来。 */
  ok("POI 抬头不重复显示地点资料计数",
    !page.includes("seg.push('<span class=\"ok\">已建 ")
    && !page.includes("seg.push('<span class=\"none\">未建库")
    && page.includes("'土地公 · ' + (counts.venues == null ? '地点资料已连接' : counts.venues + ' 处地点资料')"));
  /* 地区名同理：作用域条和抬头写的是同一个地方时，条上那个名字收起来。
     比较要抹掉括号（「浙江大学（玉泉校区）」vs「浙江大学玉泉校区」），
     否则同名却判成不同名，收了等于没收。 */
  ok("作用域条的地区名与抬头同名时收起",
    page.includes("function normPlaceName")
    && page.includes("normPlaceName(full) === normPlaceName(head)")
    && page.includes("el.hidden = same")
    && page.includes("syncScopeName(bar)"));
  ok("换落点后重判是否同名（否则停在上一处的结论）",
    /paintHeadPoi\(d\);[\s\S]{0,240}syncScopeName\(chat\.scopeBar\)/.test(page));
  /* 失败也重画：数字照旧不出现，但要把原因写到它该在的位置。
     只 if(!r) return 的话，原因是记下了却永远画不出来（上一版的坑）。 */
  ok("查不到不留数字，但要把原因画出来",
    /if \(!r\) \{[\s\S]{0,400}render\(\);\s*return;/.test(page)
    && page.includes("const why = !c ? chat.poiWhy : null;"));
  ok("抬头放不下口径，落进 title", page.includes("box.title = c"));
  ok("计数带千分位", page.includes("replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',')"));

  ok("有边界的区域按面数（place/polygon）", page.includes("'v3/place/polygon'"));
  ok("没边界的区域按圆兜底（place/around）", page.includes("'v3/place/around'"));
  ok("圆兜底默认 300 米，可用区域自带 radius_m 覆盖", page.includes("|| 300"));
  ok("118 点边界抽稀后再送高德", page.includes("thinRing(ring, 20)"));
  ok("按区域 / 坐标缓存，一天内不重复打高德", page.includes("const POI_TTL = 24 * 3600 * 1000"));
  ok("只传 types 不传关键词，取全类目而非名称匹配", page.includes("const POI_TYPES"));
}

/* [25] 抬头 POI 计数的数据源：走代理、不把 Web服务 Key 放浏览器。
   页面里那把是「Web端(JS API)」Key，调 restapi.amap.com 一律 INVALID_USER_KEY，
   两类 Key 不通用——所以计数必须在代理侧做，前端只拿结果。 */
{
  const proxy = readFileSync(new URL("../../tools/llm-proxy.mjs", import.meta.url), "utf8");
  const aoi = readFileSync(new URL("../../tools/amap-aoi.mjs", import.meta.url), "utf8");
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

  ok("代理挂上了计数路由", proxy.includes("'/amap/aoi/count'"));
  ok("代理启动时会说明计数是否可用", proxy.includes("POI 计数："));
  ok("Key 先从环境变量取，再读本机配置", aoi.includes("process.env.AMAP_WEB_KEY") && aoi.includes("amapWebKey"));
  ok("没 Key 明确回 no_key，而不是回 0", aoi.includes("reason: 'no_key'"));
  ok("上游失败单独一态，不冒充 0 条", aoi.includes("'upstream_failed'"));
  ok("有面按面数，没面按圈数", aoi.includes("v3/place/polygon") && aoi.includes("v3/place/around"));
  ok("只传 types，不向接口传 keywords",
    aoi.includes("u.searchParams.set('types', POI_TYPES)") && !aoi.includes("set('keywords'"));
  ok("计数结果缓存一天，别为同一片反复打高德", aoi.includes("const TTL = 24 * 3600 * 1000"));
  ok("前端先走代理，再回落页面自己的 Key（顺序不能反）",
    page.indexOf("await aoiCountProxy(") < page.indexOf("await enhRest('v3/place/polygon'"));
  ok("代理超时兜底，接口挂了不影响对话", page.includes("abort(), 6500"));
}


/* [26] 折叠态的「展开对话记录」入口：从工具栏那颗裸箭头改成带内容的摘要条。
   动它是因为三个问题叠在一起——同排两个向下箭头含义不同、箭头朝下而内容在上方、
   离发送只有一指宽。锁 6 件事：
   ① 工具栏里不再有第二个箭头；② 摘要条与输入区同一张卡、贴在上沿；
   ③ 没地点或没记录时整条不出现；④ 展开态自己也收起（避免与抬头重复信息）；
   ⑤ 条子要能读出「聊到哪」和「几条」，不是空壳；⑥ 有新回答时只换底色。 */
{
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

  ok("地点与范围合并在输入工具栏",
    page.includes("tools.append(plus, filt, grow, modelBtn, send)") && page.includes('const filtBtn = place;'));
  ok("旧的可折叠箭头样式已彻底移除", !page.includes(".ch-toggle"));
  ok("摘要条是输入卡的第一个子元素", page.includes("form.append(peek, area, tools)"));
  ok("选定地点即可用同一个按钮展开和收起对话",
    page.includes("if (!d) { s.hidden = true; return; }") && page.includes("open ? '收起对话'"));
  ok("条子写出「上次聊到哪」，不是只有箭头",
    page.includes("'上次聊到「' + clipLine(last.content, 16) + '」'"));
  ok("条子报出条数", page.includes("hist.length + ' 条'"));
  ok("取用户问的那句，不取回答的最后一句",
    page.includes(".reverse().find((m) => m.role === 'user')"));
  ok("长问句折成一行并截断", /function clipLine[\s\S]{0,220}slice\(0, max\) \+ '…'/.test(page));
  ok("箭头朝上，方向与展开一致", page.includes('M6 15l6-6 6 6'));
  ok("有新回答只换底色，不动文字色",
    page.includes('.ch-peek[data-fresh="1"]{background:var(--accent-soft)}')
      && !page.includes('.ch-peek[data-fresh="1"]{background:var(--accent-soft);color:'));
  ok("展开后清掉「有新回答」标记", page.includes("delete chat.peek.dataset.fresh"));
  ok("记录清空后摘要条同步消失", /chat\.history = \[\];[\s\S]{0,220}paintPeek\(\);/.test(page));
  ok("条子不在时焦点落回输入框", page.includes("focusBack('.ch-peek', el.kwInput)"));
  ok("条子由 form 内承载，点击不会提交表单", page.includes("const peek = document.createElement('button')")
    && page.includes("peek.type = 'button'"));
}


/* [27] 折叠态的展开入口不能只有摘要条。
   摘要条要「有记录」才出现，而首次认领地点时 bar 是折叠的、抬头被 display:none 藏起来——
   于是「选了地点但还没聊过」的用户看不到任何入口，抬头里的地点名与 POI 数字永远不露面。
   现在点输入框即展开：这是把口子补回来，不是新功能。
   同时锁住「数字缺席时要说清原因」，否则抬头少一段数字没法判断是坏了还是没配。 */
{
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

  ok("输入框聚焦不改变对话展开状态", !page.includes("input.addEventListener('focus', expandOnType)"));
  ok("没有地点时不展开对话", page.includes("if (open && bar.dataset.bound === 'none') open = false;"));
  const collapse = page.slice(page.indexOf('function collapseChatPanel()'), page.indexOf('function resetChat()'));
  ok("折叠面板不停止生成或清空地点", collapse.includes('setBarOpen(false)') && !collapse.includes('.abort()') && !collapse.includes('clearArea()'));
  ok("范围菜单关闭监听使用当前按钮", page.includes('const filtBtn = chat.filtBtn;'));
  ok("展开态不再切换到右侧布局", !page.includes('.locus-bar[data-open="true"]{'));
  ok("数字缺席时 title 说明原因，不留空",
    page.includes("这一片的高德收录量没取到"));
  ok("抬头先同步渲染（含 Key 缺席态），再异步补高德数",
    /render\(\);\s*fetchAoiCount\(d, zone\)\.then/.test(page));
}


/* [28] 「Web服务」Key 不再靠开终端写 JSON。
   用户在页面「连接高德地图」里配的那把是 JS API 类型，只能加载地图，
   调 restapi 一律 INVALID_USER_KEY——两类 Key 不通用是这件事反复卡住的根源。
   现在设置面板能直接存，代理侧落盘 + 热加载；并且把「存上了」和「能用」分开报。
   锁 7 件：① 有读写口；② 回显打码；③ 格式校验；④ 落盘 600；
   ⑤ 存完立刻试一次；⑥ 拒绝原因能区分类型不对；⑦ 页面仍不存这份 Key。 */
{
  const proxy = readFileSync(new URL("../../tools/llm-proxy.mjs", import.meta.url), "utf8");
  const aoi = readFileSync(new URL("../../tools/amap-aoi.mjs", import.meta.url), "utf8");
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

  ok("代理提供 Key 读写口", proxy.includes("'/amap/key'") && proxy.includes("saveAmapKey(body.key)"));
  ok("回显只给尾号 4 位，不回整把 Key", proxy.includes("tail: cred.key.slice(-4)"));
  ok("存完就地换 counter，不必重启代理", proxy.includes("aoiCounter = createAoiCounter()"));
  ok("格式校验挡住误粘贴", aoi.includes("/^[0-9a-zA-Z]{16,64}$/") && aoi.includes("bad_format"));
  ok("落盘权限 600", aoi.includes("mode: 0o600") && aoi.includes("chmodSync(CONF_PATH, 0o600)"));
  ok("撤回只删自己那一笔", aoi.includes("delete cur.amapWebKey"));
  ok("Key 类型不对时报 invalid_key 而不是笼统失败",
    aoi.includes("reason: badKey ? 'invalid_key'") && aoi.includes("INVALID_USER_KEY"));
  ok("配额与网络各自一态", aoi.includes("'quota'") && aoi.includes("'upstream_failed'"));
  ok("设置面板有这一栏", page.includes("id=\"amapWebKey\""));
  ok("存完立刻实弹试一次，把「存上了」和「能用」分开", page.includes("probeAoiKey().then"));
  ok("试不通时说清是类型不对，而不是「已保存」了事",
    page.includes("Key 被拒：多半不是「Web服务」类型"));
  ok("这份 Key 不进 localStorage（页面只往代理发）",
    !/localStorage\.setItem\([^)]*amapWebKey/.test(page) && !page.includes("LS.set('amap_web"));
}

/* [29] 「我配了 Key，为什么还是没数字」这类来回，一次都不该再发生。
   上一版的问题不是没做功能，而是失败态全沉默了：面板一关就当配好了，
   抬头少一段数字也不说为什么——用户只能靠猜，猜错就变成一轮争吵。
   锁 5 件：① 面板自报本机状态；② 没存上就留在原地别关；
   ③ 抬头把缺席原因写在数字该在的地方；④ 那句原因可点，直达设置；
   ⑤ 原因区分 no_key / invalid_key / quota / 代理没连。 */
{
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const proxy = readFileSync(new URL("../../tools/llm-proxy.mjs", import.meta.url), "utf8");

  ok("设置面板一打开就报「本机到底存没存上」",
    page.includes("id=\"aoiKeyState\"") && /function fillAiSheet[\s\S]{0,900}agentGet\('\/amap\/key'\)/.test(page));
  ok("没存上面板不关、字不清空（不留「点了保存=配好了」的错觉）",
    /if \(!r\.ok\) \{[\s\S]{0,260}sheet\.classList\.add\('open'\)/.test(page));
  ok("抬头把缺席原因写在数字该在的地方",
    page.includes("POI_WHY[why].t") && page.includes("box.dataset.why"));
  ok("那句原因可点，直达设置面板",
    page.includes("settingsHooks.open") && /poi\.addEventListener\('click'[\s\S]{0,160}settingsHooks\.open\(\)/.test(page));
  ok("四种原因各有各的说法，不压成一句「没取到」",
    page.includes("no_key:") && page.includes("invalid_key:") && page.includes("quota:") && page.includes("unreachable:"));
  ok("代理落盘时打一行日志（含尾号），方便核对有没有传到",
    proxy.includes("[amap] 收到 Web服务 Key") && proxy.includes("已撤回本机 Key"));
}

/* [30] 2026-12-02 一次自查补的五处：安全意识 / 键盘可达 / 配额 /
   挂死态 / 慢性泄漏。都是"不修也能跑，但迟早咬人"的那一类。 */
{
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const proxy = readFileSync(new URL("../../tools/llm-proxy.mjs", import.meta.url), "utf8");
  const aoi = readFileSync(new URL("../../tools/amap-aoi.mjs", import.meta.url), "utf8");

  /* 代理挂在 127.0.0.1 且 CORS 是 *，不做来源校验＝任何网页都能换掉你的 Key */
  ok("Key 写入口校验来源，跨站网页写不进来",
    /url\.pathname === '\/amap\/key'[\s\S]{0,160}isTrustedOrigin\(/.test(proxy));
  ok("来源不符返回 403 而不是静默写入", proxy.includes("origin_denied"));
  /* 比 Key 更要紧：代理手里有上游 API Key，对话端点原来谁都能调 */
  ok("所有写操作统一过来源闸（对话端点不再裸奔）",
    /req\.method !== 'GET' && !isTrustedOrigin\(req\.headers\.origin/.test(proxy));
  ok("局域网段保留但改成显式开关（[31] 收紧默认）",
    proxy.includes("192\\.168\\.") && proxy.includes("ALLOW_LAN"));

  /* 一点就跳设置，但键盘用户 Tab 不到它 —— 用 button 才有原生行为 */
  ok("抬头那句提示是真 button（可 Tab、可回车）",
    page.includes('<button type="button" class="hp"') && !page.includes('<span class="hp"'));
  ok("有键盘焦点样式", page.includes(".ch-poi .hp:focus-visible"));

  /* 每存一次 Key 打两次高德，配额是有限的 */
  ok("保存后探到的数直接进缓存，不再重复查一遍",
    /poiCacheSet\(poiKeyOf\(d0, z0\)[\s\S]{0,400}paintHeadPoi\(d0\)/.test(page));

  /* 代理卡住不回时，状态行会永远停在"核对中…" */
  ok("状态查询带超时，不会永远停在「核对中…」",
    /function agentGet[\s\S]{0,400}AbortController[\s\S]{0,200}signal/.test(page));

  /* 两级缓存都要有上限，否则常驻进程 / 长时间浏览会慢慢涨 */
  ok("页面侧 POI 缓存有容量上限", page.includes("POI_CAP") && page.includes("poiCacheSet"));
  ok("代理侧计数缓存也有上限", aoi.includes("CACHE_CAP"));
  ok("计数失败在终端留一行（同因 5 分钟一次）",
    proxy.includes("aoiLogAt") && proxy.includes("计数未成"));
}

/* [31] 2026-12-02 追问「安全问题有解决吗」时复查出来的：上一版闸是装上了，
   但白名单开得太宽 —— null Origin 任何网页都能用 sandbox iframe 造出来，
   局域网整段默认放行，CORS 还留着 '*' 让只读端点也能被任意网页读走。 */
{
  const proxy = readFileSync(new URL("../../tools/llm-proxy.mjs", import.meta.url), "utf8");

  ok("null Origin 默认拒绝，只认显式开关",
    /origin === 'null'\) return ALLOW_FILE_ORIGIN;/.test(proxy)
    && !/origin \|\| origin === 'null'\) return true;/.test(proxy));
  ok("file:// 放行开关默认关（必须显式 =1）",
    proxy.includes("process.env.LOCUS_ALLOW_FILE_ORIGIN === '1'"));
  ok("局域网默认拒绝，开关关着直接 return false",
    /if \(!ALLOW_LAN\) return false;/.test(proxy)
    && proxy.includes("process.env.LOCUS_ALLOW_LAN === '1'"));
  ok("CORS 不再通配 '*'，改成按请求回显",
    !proxy.includes("'Access-Control-Allow-Origin': '*'")
    && proxy.includes("function corsFor(req)"));
  ok("只有过了来源闸的请求才拿得到 Allow-Origin",
    /if \(isTrustedOrigin\(origin\)\) h\['Access-Control-Allow-Origin'\]/.test(proxy));
  ok("回显带了 Vary: Origin（防缓存串味）", proxy.includes("Vary: 'Origin'"));
  ok("所有响应头都走 corsFor，没有漏网的 ...CORS",
    !/\.\.\.CORS\b/.test(proxy) && (proxy.match(/corsFor\(req\)/g) || []).length >= 20);
  ok("OPTIONS 预检也走同一套回显", /writeHead\(204, corsFor\(req\)\)/.test(proxy));
  ok("403 文案不再许诺「局域网」", !proxy.includes("只接受本机 / 局域网页面调用"));
  ok("启动横幅把当前来源策略打出来，能自证",
    proxy.includes("来源策略：") && proxy.includes("ALLOW_LAN ? ' + 局域网'"));
}

/* [32] 千舆接入（2026-12-02）。锁三类事：
   ① 路由要认得「附近 N 公里多少家咖啡」这种问法，否则工具做了也不会被调用；
   ② 失败态必须完整且不编数（能力没开通≠估算一个数）；
   ③ 出网与凭证留在宿主：MCP 侧不许长出 qy_ 工具。 */
{
  const qyLib = readFileSync(new URL("../../tools/qianyu-lbs.mjs", import.meta.url), "utf8");
  const caps = JSON.parse(readFileSync(new URL("../../tools/qianyu-caps.json", import.meta.url), "utf8"));
  const proxy = readFileSync(new URL("../../tools/llm-proxy.mjs", import.meta.url), "utf8");
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const hostSrc = readFileSync(new URL("../src/agent-host.mjs", import.meta.url), "utf8");
  const mcpServer = readFileSync(new URL("../src/server.mjs", import.meta.url), "utf8");

  /* 路由：这是最容易漏的一环——词表原先围着「校内场地」建，
     「附近 3 公里有多少家咖啡馆」一个词都命不中，被判成不用查工具。 */
  ok("路由认得「附近 3 公里多少家咖啡」并标记片区意图",
    (() => { const r = route("这里附近 3 公里内有多少家咖啡馆？"); return r.needTools && r.qyIntent; })(),
    JSON.stringify(route("这里附近 3 公里内有多少家咖啡馆？")));
  ok("普通活动问题不被误判成片区意图",
    route("今天有什么讲座").qyIntent === false);
  ok("「人流/热度」这类问法也命中",
    (() => { const r = route("这一带现在人多吗"); return r.needTools && r.qyIntent; })());

  ok("五把千舆工具都带 qy_ 前缀，方便整组摘掉", QY_TOOL_NAMES.length === 5 && QY_TOOL_NAMES.every((n) => n.startsWith("qy_")),
    QY_TOOL_NAMES.join(","));
  ok("工具挂在宿主、MCP 侧没有出网工具", !/qy_/.test(mcpServer) && QY_TOOLS.length === 5);
  ok("工具说明写明「不许覆盖库内事实」", /不许覆盖库内的开放时间/.test(hostSrc));
  ok("无千舆时也提示不要估数", /片区实测不可用/.test(hostSrc));

  /* 能力表：只有 geo 是确定路径，其余必须还是 false。
     有人图省事把它们改成 true，等于让系统去调不存在的接口。 */
  /* 2026-12-02：千舆的真实身份是 MCP over HTTP（tools/list + tools/call），
     工具名与入参由服务端 schema 给出。于是「哪条路径已验证」这条断言作废，
     换成三条更硬的：不猜路径、工具名来自服务端、异步能力必须自己标 sync:false。 */
  ok("能力表里没有 path 字段（不再靠猜 REST 路径）",
    caps.items.every((c) => !("path" in c)) && caps.endpoint === "mcp",
    caps.items.map((c) => c.id).join(","));
  ok("能力表用 tool 名对齐 MCP tools/list",
    caps.items.every((c) => typeof c.tool === "string" && c.tool.length > 0)
    && caps.items.map((c) => c.tool).includes("poi_category_stats"));
  /* 工具层降级：千舆 3km 在密集城区必踩 too_broad，靠模型自己缩半径会烧掉一整轮 */
  ok("too_broad 在工具层自动缩小半径（并把实际半径交代给模型）",
    /reason === "too_broad"/.test(hostSrc)
    && hostSrc.includes("usedRadius")
    && hostSrc.includes("asked_radius_m"));
  ok("异步能力如实标 sync:false（等时圈/客流/人群画像）",
    caps.items.filter((c) => c.sync === false).map((c) => c.tool).sort().join(",")
      === "crowd_aggregate_profile,grid_traffic_stats,isochrone");
  ok("适配层说 MCP，不再拼 REST 路径", /tools\/call/.test(qyLib) && /tools\/list/.test(qyLib));

  /* 失败态：少一档，前端就只能说"失败了"，用户不知道该去配 Key 还是缩小半径 */
  ["no_key", "invalid_key", "quota", "too_broad", "bad_param", "pending", "path_missing", "upstream"].forEach((r) => {
    ok("适配层分出失败态 " + r, qyLib.includes("'" + r + "'"));
  });
  ok("示例数据必须自带 mock 标记（否则会被当成真数据）",
    /mock:\s*true/.test(qyLib) && /LOCUS_QIANYU_MOCK/.test(qyLib));
  ok("查询结果有缓存上限，常驻进程不会一直涨",
    qyLib.includes("CACHE_CAP") && qyLib.includes("NEG_TTL"));
  ok("Key 存本机且权限 600", /mode:\s*0o600/.test(qyLib));

  ok("代理暴露千舆端点",
    proxy.includes("'/qianyu/status'") && proxy.includes("selfcheck|nearby|heat|reach|geo"));
  ok("千舆 Key 走同一套来源闸（非 GET 已被统一拦截）", /isTrustedOrigin/.test(proxy));
  ok("启动横幅报千舆状态", proxy.includes("千舆："));

  ok("前端把半径与圆心带进请求",
    /body\.radius_m = chat\.range\.radius/.test(page) && /body\.center = \[/.test(page));
  ok("设置面板有千舆 Key 栏与自检按钮",
    page.includes('id="qianyuKey"') && page.includes('class="qy-run"'));
  ok("自检结果按行展示（能看出断在哪一跳）",
    page.includes("function renderQyCheck") && page.includes("qy-row"));
}

/* [33] 地图外观在「未连接地图」时的可用性（2026-12-02）。锁三件事：
   ① 卡片不能只在连上 Key 后才渲染（以前 renderThemes 躲在 initServices 里，面板打开是空的）；
   ② 控件层级必须压过连接遮罩（.gate z=30），否则点击命中遮罩，表现就是「点了没反应」；
   ③ 没有地图时不许说「已切换到」，也别把 setMapStyle 的异常吞掉。 */
{
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

  const bootAt = page.indexOf("async function boot(");
  const initApAt = page.indexOf("initAppearance();");
  const keyGuardAt = page.indexOf("if (!key) {", bootAt);
  ok("外观在 boot 里先于 Key 判定初始化",
    bootAt > -1 && initApAt > bootAt && keyGuardAt > initApAt);
  ok("initAppearance 负责渲染卡片", /function initAppearance\(\)\s*\{[\s\S]{0,120}?renderThemes\(\)/.test(page));

  const zOf = (sel) => {
    const m = page.match(new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{[^}]*?z-index:\\s*(\\d+)"));
    return m ? Number(m[1]) : NaN;
  };
  const gateZ = zOf(".gate");
  ok("连接遮罩仍是最上层之一（z=30 以上）", gateZ >= 30);
  ok("外观面板压过连接遮罩", zOf(".theme-panel") > gateZ);
  ok("图层胶囊压过连接遮罩（按钮才点得到）", zOf(".layer-pills") > gateZ);

  ok("未连接时收起图层类按钮，只留外观",
    page.includes("body.no-map .layer-pills .pill[data-layer]"));
  ok("切换提示不谎报（无地图说「已记下…连接后套用」）",
    page.includes("已记下「") && page.includes("连接地图后套用"));
  ok("setMapStyle 失败不再静默", /console\.warn\('\[theme\] setMapStyle/.test(page));
  /* file:// 直开时高德必然报 INVALID_USER_DOMAIN，但改白名单是死路：
     诊断必须先说「换地址」再说「加白名单」，否则用户会在控制台反复试。 */
  ok("file:// 直开单独成档，先让用户换 http 地址",
    page.includes("code: 'FILE_ORIGIN'")
    && /FILE_ORIGIN[\s\S]{0,400}?域名白名单永远过不了/.test(page)
    && /FILE_ORIGIN[\s\S]{0,900}?python3 -m http\.server 8080/.test(page));

  /* shell 里 $var 紧贴全角字符会被并进变量名（set -u 下直接退出）。
     安装脚本曾因此在"释放端口"那一步就挂掉，端口放开了、launchd 没接上。 */
  const installSh = readFileSync(new URL("../../tools/install-agents.sh", import.meta.url), "utf8");
  const risky = installSh.split("\n")
    .map((line, i) => ({ line, i: i + 1 }))
    .filter(({ line }) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line));
  ok("安装脚本没有「$var 紧跟全角字符」的写法（set -u 会直接退出）", risky.length === 0);
  if (risky.length) console.log("    需加花括号的行号：" + risky.map((r) => r.i).join(", "));

  /* ── [34] 服务范围 = 锚点 + 范围层 ──────────────────────────────
     这条链最容易做成"半径只画圈、不进边界定义"。一旦退回去，
     选「玉泉校区 + 3 公里」就会重新答成"只看玉泉校区"，而界面上还写着 3 公里。 */
  const hostSrc2 = readFileSync(new URL("../../mcp/src/agent-host.mjs", import.meta.url), "utf8");
  const qySrc2 = readFileSync(new URL("../../tools/qianyu-lbs.mjs", import.meta.url), "utf8");

  ok("[34] systemPrompt 接收半径，范围层进入服务边界定义",
    /function systemPrompt\(\{[^}]*radiusM/.test(hostSrc2));
  ok("[34] 叠加范围层时说明它是「以锚点为圆心的圆」而非锚点自身边界",
    hostSrc2.includes("并叠加了") && hostSrc2.includes("这不是「")
    && hostSrc2.includes("而是以它为圆心的一个范围层"));
  ok("[34] 范围外必须明说超出，并给出放宽路径",
    hostSrc2.includes("这超出了当前") && hostSrc2.includes("把范围层调大"));
  ok("[34] qy 工具不再默认 3000 米（会把「只看校区」偷放大成 3 公里）",
    /* 按代码形态匹配，不按文本：注释里保留着历史写法，扫全文会误报 */
    !/:\s*\(radiusM \|\| 3000\)/.test(hostSrc2)
    && hostSrc2.includes(": (radiusM || anchorR || 1000)"));
  ok("[34] 只选地点时优先用区域轮廓做围栏（圆只是退路）",
    hostSrc2.includes("anchorAreaOf") && hostSrc2.includes("usePoly") && qySrc2.includes("polygon"));
  ok("[34] 回执交代本次围栏形态与来源（circle/polygon + radius_basis）",
    hostSrc2.includes("radius_basis") && hostSrc2.includes('area: usePoly ? "polygon" : "circle"'));
  ok("[34] 响应头带服务范围（前端与日志能核对）",
    hostSrc2.includes('"X-Locus-Scope"') && hostSrc2.includes("X-Locus-Web-Sites, X-Locus-Scope"));
  ok("[34] too_broad 不许一路缩到 500 米报一个极小的数",
    hostSrc2.includes("不要自己一路缩到 500 米以下"));
  ok("[34] 关键词去后缀（「咖啡馆」会漏掉「瑞幸咖啡」）",
    qySrc2.includes("normalizeKeywords") && qySrc2.includes("咖啡馆|咖啡店|咖啡厅"));
  ok("[34] 前端锚点优先于辖区名（胶囊不能写「西湖区 · 3 公里内」）",
    page.includes("以「锚点」为准") && page.includes("const anchor = (zone && zone.id"));
  /* 刻度是 0 / 0.5 / 1 / 2 / 3 / 5：0 就是「本区轮廓」那一档。
     别再改回「本区」两个字——中文词混进数字轴，整条滑块就没法读了。 */
  ok("[34] 对话顶部范围条显示范围层徽章与滑块（6 档，0 起）",
    page.includes("RANGE_STOPS") && page.includes("short: '0'")
    && page.includes("paintRangeChips") && page.includes("buildRangeSlider")
    && !page.includes("short: '本区'"));
  ok("[34] 输入框提示语跟着锚点与半径走",
    page.includes("问问' + area + ' ' + radiusLabel(r)"));
  ok("[34] 前端把范围形态上报（zone+radius / point+radius）",
    page.includes("body.scope_mode = radiusOn"));
  /* 实测：同一句「玉泉校区内有多少家咖啡」，模型有时自己补 radius_m=1000，
     照办就从轮廓(3 家)变成 1km 圆(23 家)，校外店铺被算进来而界面无任何提示。 */
  ok("[34] 用户没说距离时，模型自造的半径不许顶掉锚点轮廓",
    hostSrc2.includes("const userSaidDistance")
    && /const explicitRadius = askedRadius > 0 && \(userSaidDistance \|\| !hasPoly\)/.test(hostSrc2)
    && hostSrc2.includes("const usePoly = Boolean(!explicitRadius && hasPoly)"));
}

  /* ── [35] 回答图层：把查出来的点位标到地图上 ──────────────────
     用户问「能在地图上显示这些点吗」，第一版回答是"我做不到，你去搜"。
     根因不是模型，是链路上三处断点：统计不给坐标、回执没编号、前端没有画点的通道。
     这组断言锁住"坐标靠 poiId 对齐""没坐标就不画""三个出口都带帧"三件事。 */
  const hostSrc3 = readFileSync(new URL("../../mcp/src/agent-host.mjs", import.meta.url), "utf8");
  const qySrc3 = readFileSync(new URL("../../tools/qianyu-lbs.mjs", import.meta.url), "utf8");
  const page3 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

  ok("[35] 坐标按 poiId 精确对齐，不按店名模糊匹配",
    qySrc3.includes("p.id === x.id") && qySrc3.includes("resolveCoords"));
  ok("[35] 换不到坐标的点进 misses，不许给它们编位置",
    qySrc3.includes("misses: pending.map") && qySrc3.includes("hits: uniq.filter"));
  ok("[35] 一次最多标 60 个点（超出只统计，不硬塞地图）",
    hostSrc3.includes("MAP_MAX_POINTS") && hostSrc3.includes("slice(0, MAP_MAX_POINTS)"));
  /* 回执只能回元信息。坐标一旦进上下文，模型迟早开始复述、改写经纬度 */
  const mapLayerBlock = (hostSrc3.match(/map_layer:\s*\{[\s\S]{0,220}?\}/) || [""])[0];
  ok("[35] 回执里的 map_layer 只有元信息，不带经纬度",
    mapLayerBlock.includes("labeled") && !/\blng\b|\blat\b|\bx:|\by:/.test(mapLayerBlock),
    mapLayerBlock.slice(0, 80));
  ok("[35] 提示词禁止说做不到，且不许谎称「每个点都打了标记」",
    hostSrc3.includes("不要说做不到、也不要让他自己缩小视野去搜")
    && hostSrc3.includes("不许写「每个点都打了标记」"));
  ok("[35] 没有图层时不许让用户自己缩小视野去搜",
    hostSrc3.includes("不要让用户自己缩小视野去搜"));
  /* 三个出口：模型看到工具结果直接作答（主路径）、末轮补答、非流式。
     第一版只补了末轮，实测地图上什么都没有——因为模型走的是早退分支。 */
  ok("[35] 模型直接作答的早退分支也带图层帧",
    hostSrc3.includes("mapTailFrame(earlyMap)") && hostSrc3.includes("mapTailFrame(mapMeta)"),
    "两个流式出口都要有");
  ok("[35] 非流式出口把图层放进 locus.map",
    hostSrc3.includes("...(earlyMap ? { map: earlyMap } : {})")
    && hostSrc3.includes("...(mapMeta ? { map: mapMeta } : {})"));
  ok("[35] 帧写在 [DONE] 之前（否则客户端整段丢弃）",
    hostSrc3.indexOf("if (tailFrame) res.write(tailFrame);") > 0
    && hostSrc3.indexOf("if (tailFrame) res.write(tailFrame);") < hostSrc3.indexOf('res.write("data: [DONE]'),
    "顺序：" + hostSrc3.indexOf("if (tailFrame) res.write(tailFrame);") + " vs " + hostSrc3.indexOf('res.write("data: [DONE]'));
  ok("[35] 前端识别 locus_map 帧且不把它当正文渲染",
    page3.includes("j.locus_map") && page3.includes("mapMeta = j.locus_map; continue;"));
  ok("[35] 回答图层独立于本地搜索结果（不写 state.pois，也没有图钉数组）",
    page3.includes("agentLayer: null") && !page3.includes("state.agentMarkers"));
  const drawFn = (page3.match(/function drawAgentLayer\(layer\) \{[\s\S]*?\n\}\n/) || [""])[0];
  ok("[35] 画点只用后端给的坐标，不从名字反推位置", drawFn.length > 0 && !drawFn.includes("state.pois"),
    drawFn.length ? "" : "没匹配到 drawAgentLayer");
  ok("[35] 新一次搜索会清掉回答图层（避免两套编号）",
    /function drawResultMarkers\(\) \{[\s\S]{0,260}?clearAgentLayer\(\)/.test(page3));
  ok("[35] 图层条同时报「标出数」和「片区总数」",
    page3.includes("total > shown ? '/' + total") && page3.includes("ab-n"));

  /* ── [36] 没有底图时，图层必须有退路 ──────────────────────────
     和"外观切换点了没反应"是同一类错误：模型说"已标出"，屏幕上什么都没有。
     这组断言锁住——无图态不许把条藏掉、不许丢掉图层、必须给名单。 */
  ok("[36] 无底图时不许把回答图层条 display:none",
    !/body\.no-map \.agent-bar\{display:none\}/.test(page3) && page3.includes("body.no-map .agent-bar .ab-eye{display:none}"));
  ok("[36] 无底图也要报「地图未连接」，不能装作地图上有",
    page3.includes('class="ab-hint">地图未连接') && page3.includes("body.no-map .ab-hint{display:inline}"));
  ok("[36] drawAgentLayer 先存图层再判地图（无图不丢数据）",
    /function drawAgentLayer\(layer\) \{[\s\S]{0,900}?state\.agentLayer = layer;[\s\S]{0,600}?if \(!state\.map\) return;/.test(page3));
  ok("[36] 无图标不出点时就摊开名单，而不是只弹「已标出」",
    /if \(!state\.map\) \{[\s\S]{0,220}?toggleAgentList\(true\)/.test(page3));
  ok("[36] 名单行店名与地址分行（并排会把地址挤成省略号）",
    page3.includes(".agent-list .al-t{min-width:0;flex:1;display:flex;flex-direction:column"));
  ok("[36] paintAgentBar 与 toggleAgentList 不得互调（会死循环）",
    !/function paintAgentBar\(\)[\s\S]{0,1200}?toggleAgentList\(/.test(page3));

  /* ── [37] 图层细节：取不到图层时要说实话，字要看不清就不算设计 ──
     ① 404（图层过期）说成"上游没返回坐标"是撒谎，用户会以为数据不行；
     ② 锚点名一长就把按钮顶出屏幕，窄屏直接点不到清除；
     ③ 地址用 ink-4（2.3:1）在 11px 下扫不清，必须 ink-3（4.9:1）；
     ④ 名单行能点却用 div，键盘与读屏都够不着。 */
  ok("[37] 取图层失败按 404 / 非 2xx / 空 / 网络 四种状态分别说明",
    page3.includes("function agentMapFetch")
    && page3.includes("r.status === 404 || r.status === 410")
    && page3.includes("state: 'http'") && page3.includes("state: 'net'") && page3.includes("state: 'empty'"));
  ok("[37] 图层过期不许说成「上游没返回坐标」",
    /expired', note: '这批点位已过期/.test(page3)
    && !/agentGet\('\/agent\/map/.test(page3));
  ok("[37] 锚点名可截断（窄屏不许把按钮顶出屏幕）",
    /\.agent-bar b\{[^}]*text-overflow:ellipsis/.test(page3));
  ok("[37] 窄屏收起「地图未连接」并放宽名单宽度",
    /@media \(max-width:560px\)\{[\s\S]{0,220}?ab-hint\{display:none/.test(page3));
  ok("[37] 名单地址与编号用 ink-3（ink-4 只有 2.3:1）",
    /\.agent-list \.al-a\{color:var\(--ink-3\)/.test(page3)
    && /\.agent-list \.al-i\{[^}]*color:var\(--ink-3\)/.test(page3));
  ok("[37] 可点的名单行用 button（键盘可达）",
    page3.includes("const tag = state.map ? 'button' : 'div'"));
  ok("[37] 图层条语义为 group，只有数字格 aria-live",
    page3.includes("bar.setAttribute('role', 'group')")
    && page3.includes('class="ab-n" aria-live="polite"'));
  ok("[37] 超单层上限与缺坐标分开说明（不再混成一个数）",
    page3.includes("另有 ' + L.dropped + ' 个只计入总数、不在名单里"));

  /* ── [38] 首屏减法：核心（搜 / 问）要压得住，次要控件不许占正屏 ──
     ① 12 个分类平铺 = 4 行，把搜索压到下半屏；
     ② 城市独占一行只是"这次搜哪儿"的前缀；
     ③ 没结果时的"清除"、地图正常时的"诊断"，都是点了没用或排障用的。 */
  ok("[38] 首屏分类只放常用几个，其余收进「更多」",
    page3.includes("const QUICK_MAIN = 5;")
    && page3.includes("chipsOpen ? QUICK : QUICK.slice(0, QUICK_MAIN)"));
  ok("[38] 「更多」是折叠开关，带 aria-expanded",
    page3.includes("more.className = 'chip chip-more'")
    && page3.includes("more.setAttribute('aria-expanded'"));
  ok("[38] 命中折叠区外的分类会自动展开（高亮不能落在看不见的按钮上）",
    page3.includes("QUICK.indexOf(k) >= QUICK_MAIN"));
  ok("[38] 城市并进搜索条，不再单占一行",
    /<form class="search-row" id="searchForm"[^>]*>[\s\S]{0,600}id="cityInput"/.test(page3)
    && !page3.includes('class="city-row"') && !page3.includes("city-field"));
  ok("[38] 侧栏底部换成用户栏：头像 + 昵称，旁边是提醒与设置（旧的「定位我 / 清除」已下线）",
    page3.includes('id="userAvatar"') && page3.includes('id="userName"')
    && page3.includes('id="btnNotify"') && page3.includes('id="btnSettings"')
    && !page3.includes('id="btnLocate"') && !page3.includes('id="btnClear"'));
  ok("[38] 个人中心入口与提醒 / 设置同一套 hover 反馈（浅底 + 细边，可点击）",
    /\.user-id\{[\s\S]{0,260}?border:1px solid transparent/.test(page3)
    && /\.user-id:hover\{[^}]*background:var\(--line-2\)[^}]*border-color:var\(--line\)/.test(page3));
  ok("[38] 底栏三颗按钮同高（40px）：个人中心 hover 框占满左侧整块区域",
    /\.user-id\{[\s\S]{0,260}?height:40px;/.test(page3)
    && /\.user-id\{[\s\S]{0,260}?flex:1 1 auto/.test(page3)
    && /\.user-acts \.icon-btn\{width:40px;height:40px;border-radius:var\(--r-lg\)\}/.test(page3)
    && /\.user-acts\{[^}]*margin-left:auto/.test(page3));
  ok("[38] 点头像或用户名弹出账号浮层：登录 / 注册 / 个人资料",
    page3.includes('id="btnAccount"') && page3.includes('id="acctPop"')
    && page3.includes('id="acctLogin"') && page3.includes('id="acctReg"') && page3.includes('id="acctProfile"'));
  ok("[38] 账号窗是整页居中的模态：遮罩 + 居中卡片 + Locus 品牌抬头（放在 .app 之外）",
    /\.acct-modal\{[\s\S]{0,260}?position:fixed;inset:0;[\s\S]{0,160}?place-items:center/.test(page3)
    && /\.acct-card\{[\s\S]{0,160}?width:min\(392px,100%\)/.test(page3)
    && page3.includes('class="acct-modal" id="acctPop"')
    && page3.includes('id="acctCard"') && page3.includes('role="dialog" aria-modal="true"')
    && page3.includes('class="ap-logo"') && page3.includes('<b>Locus</b>'));
  ok("[38] 品牌标记统一用新的 L 标（纯图标、不垫色块底）并带 favicon",
    (page3.match(/M10\.79 1\.49/g) || []).length >= 4
    && page3.includes('rel="icon" type="image/svg+xml"')
    && !/class="brand-mark"[\s\S]{0,120}?M12 21s7-5\.6/.test(page3)
    && !/class="gate-mark"[\s\S]{0,120}?M12 21s7-5\.6/.test(page3)
    && !/class="ap-logo"[\s\S]{0,120}?M12 21s7-5\.6/.test(page3)
    && !/\.brand-mark\{[^}]*background/.test(page3)
    && !/\.gate-mark\{[^}]*background/.test(page3)
    && !/\.ap-logo\{[^}]*background/.test(page3)
    && !/\.connect-empty-mark\{[^}]*background/.test(page3));
  ok("[38] 对话里的助手头像用实心花瓣 L 标（镂空 L，无圆底）",
    /function locusSvg\(size\) \{[\s\S]{0,260}?fill="currentColor"/.test(page3)
    && page3.includes('M10.565 2.075a3.33 3.33 0 0 1 2.87 0')
    && page3.includes('M10.25 8a.75.75 0 0 0-1.5 0v7.5')
    && /\.ch-msg \.av\{[^}]*background:none/.test(page3)
    && !/\.ch-msg \.av\{[^}]*background:var\(--solid\)/.test(page3));
  ok("[38] 底栏头像图标用 hidden 属性隐藏（SVGElement 没有 hidden 属性，不能直接赋 .hidden）",
    /userAvatarIco\.setAttribute\('hidden', ''\)/.test(page3)
    && /userAvatarIco\.removeAttribute\('hidden'\)/.test(page3)
    && !/userAvatarIco\.hidden\s*=/.test(page3));
  ok("[38] 注册 / 验证码登录带验证码流程（获取 → 60s 倒计时 → 校验，另有密码登录可切换）",
    page3.includes('id="regCode"') && page3.includes('id="loginCode"')
    && page3.includes('id="loginModeSwitch"') && page3.includes('id="loginPassField"')
    && page3.includes('获取验证码')
    && /function acctCodeCheck\(kind, id, raw\)/.test(page3)
    && /acctCodeState\[kind\] = \{ id: id, code: code, exp: Date\.now\(\) \+ 5 \* 60 \* 1000 \}/.test(page3)
    && /btn\.textContent = left \+ 's 后重发'/.test(page3)
    && /if \(acctLoginMode === 'code'\)/.test(page3));
  ok("[38] 本机账号密码只存加盐 SHA-256 摘要，不存原文",
    page3.includes("crypto.subtle.digest('SHA-256'") && page3.includes("salt + ':' + pw")
    && !page3.includes('LS.set(ACCT_SESS_KEY, pw'));
  ok("[38] 地图正常时隐藏「诊断」按钮",
    page3.includes("body:not(.no-map) #btnDiag{display:none}"));
  ok("[38] 空态说明分「没连地图 / 连上了」两种口吻",
    page3.includes("EMPTY_DESC.noKey") && page3.includes("EMPTY_DESC.ready")
    && /function hideGate\(\) \{[\s\S]{0,420}?EMPTY_DESC\.ready[\s\S]{0,80}?EMPTY_DESC\.noKey/.test(page3));
  ok("[38] 已下线的区域按钮组不留残骸",
    !page3.includes("buildAreaBlock") && !page3.includes("syncAreaBtns")
    && !page3.includes("function toggleArea("));
  ok("[38] 手机竖屏：没连地图时整屏让给连接卡片（行数也要跟着改，否则高度塌成 0）",
    page3.includes("body.no-map .panel{display:none}")
    && page3.includes("body.no-map .app{grid-template-rows:1fr}"));
  ok("[38] 连接卡片比可视区高时能滚动，不把主按钮顶到屏幕外",
    /\.gate\{[\s\S]{0,420}?overflow-y:auto/.test(page3)
    && /\.gate-card\{[\s\S]{0,80}?margin:auto 0/.test(page3));

/* [39] 两种交互模式：就近（只按定位）/ 自选（自由选点）。
   用户 2026-12-03 定：两种模式功能一致，差别只在"地点从哪来"。
   锁 6 件：① 可切换且记住；② 就近模式不许被地图点击换掉锚点；
   ③ 想搜别处有路可走（点搜索框就切）；④ 定位失败必须说话；
   ⑤ 范围一条 6 档滑块；⑥ 两处滑块共用同一份状态。 */
{
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

  ok("[39] 模式可切换且记住偏好（只有用户亲手切换才写盘）",
    page.includes("const MODE_KEY = 'locus_mode_v2'")
    && page.includes("if (!(opts && (opts.keep || opts.silent))) {")
    && page.includes("localStorage.setItem(MODE_KEY, next)")
    && page.includes("setMode(readMode(),"));
  /* 2026-12-24 用户定：默认就用「我当前所在的位置」开启地图与对话，不再按设备猜。 */
  ok("[39] 默认就近：没存过偏好一律 simple，不再看设备指针",
    /function readMode\(\) \{[\s\S]{0,220}return 'simple';/.test(page)
    && !page.includes("(hover: none) and (pointer: coarse)"));
  ok("[39] 启动读默认不写盘（否则旧默认会把用户钉死）",
    page.includes("setMode(readMode(), { silent: true })"));
  ok("[39] 定位失败有两个出口：重新定位 / 改用我自己选",
    page.includes("data-act=\"retry-locate\"") && page.includes("data-act=\"pick-self\"")
    && /if \(el\.modeNote\)[\s\S]{0,260}pick-self/.test(page)
    && page.includes("setMode('advanced');")
    && page.includes("locateSimple();"));
  ok("[39] 就近模式下点地图不许偷偷换锚点",
    /function pickPoint\(ll\) \{[\s\S]{0,300}?state\.mode === 'simple'/.test(page));
  ok("[39] 就近模式下点搜索框会切到自选（不留死路）",
    /el\.kwInput\.addEventListener\('click'[\s\S]{0,180}?leaveSimpleMode\(\)/.test(page));
  ok("[39] 定位失败要说话，不许沉默",
    page.includes("定位没成功：") && page.includes("function paintGeoNote"));
  ok("[39] 范围滑块 6 档吸附（0 + 0.5/1/2/3/5，0 = 本区轮廓）",
    page.includes("const RANGE_STOPS")
    && page.includes("input.step = '1'")
    && page.includes("input.max = String(RANGE_STOPS.length - 1)")
    && page.includes("{ v: 500,") && page.includes("{ v: 2000,"));
  ok("[39] 两处滑块共用同一份状态（不会各说各的）",
    page.includes("function syncRangeSliders") && page.includes("syncRangeSliders();"));
}

/* [40] 半径范围的口径与标注：POI 在圆内就纳入，被圆切到的片区整片纳入。
   用户 2026-12-03 定：0.5 公里选下去，哪怕某个 AOI 只有一部分在圈里，
   它也要算进来——所以数字会比"纯圆"大，人得能看见为什么。
   锁 5 件：① 相交判定有顶点/圆心/边三条，不能只看顶点；
   ② 没有轮廓的假分区（全校聚合、校外场地）不许参与；
   ③ 并集按 poiId 去重，不许两部分直接相加；
   ④ 相交片区要画成面，而不是只留在回执文字里；
   ⑤ 0 档要真画出这片地的轮廓，不能"写着本区、图上是空的"。 */
{
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const host = readFileSync(new URL("../../mcp/src/agent-host.mjs", import.meta.url), "utf8");
  const qy = readFileSync(new URL("../../tools/qianyu-lbs.mjs", import.meta.url), "utf8");
  const geo = readFileSync(new URL("../../tools/geo-ring.mjs", import.meta.url), "utf8");

  ok("[40] 相交判定三条都要有（顶点内 / 圆心内 / 边相交）",
    geo.includes("① 顶点在圆内") && geo.includes("② 圆心在环内") && geo.includes("③ 边与圆相交")
    && geo.includes("export function ringIntersectsCircle"));
  ok("[40] 没有几何轮廓的假分区不参与相交（全校聚合 / 校外场地）",
    host.includes('z.id === "z_outside"')
    && /const ring = z\.boundary && z\.boundary\.ring;[\s\S]{0,80}?length < 3\) continue;/.test(host));
  ok("[40] 圆 + 相交片区分开查、按 poiId 去重（不许直接把总数相加）",
    qy.includes("async function nearbyUnion")
    && qy.includes("basis: 'circle+aoi'")
    && qy.includes("const k = it.id ? 'i:' + it.id")
    && qy.includes("dupItems"));
  ok("[40] 没有相交片区时退回单次圆查询（省一轮往返）",
    /nearAois\.length\s*\?\s*await qianyu\.nearbyUnion/.test(host)
    && /:\s*await qianyu\.nearby\(\{ center, radius: usedRadius/.test(host));
  ok("[40] 回执要求模型交代「圆 ∪ 相交片区」，不许简化成「N 米内」",
    host.includes("与圆相交的") && host.includes("别简化成"));
  ok("[40] 相交片区要画成面并贴名字", (() => {
    const fn = (page.match(/function drawAgentAois\(aois\) \{[\s\S]*?\n\}\n/) || [""])[0];
    return fn.includes("new AMap.Polygon({") && fn.includes("new AMap.Text({");
  })());
  /* 图上只画面不画点，是这一版的产品决定，不是实现细节：
     加回图钉就等于退回「几十颗点挤在一起、用户无从下手」。
     所以这里既锁「没有 Marker」，也锁「描面 + 视野只包面」。 */
  ok("[40] 回答图层不落 POI 图钉，只描范围面", (() => {
    const fn = fnBody(page, "drawAgentLayer");
    return !page.includes("numPinContent")
      && fn.includes("drawAgentAois(")
      && fn.includes("setFitView(aoiShapes")
      && !fn.includes("new AMap.Marker");
  })(), "drawAgentLayer 里出现了 Marker，或不再画面");
  ok("[40] 点名单一行只弹这一家的气泡，不把点画回图上", (() => {
    const fn = fnBody(page, "focusAgentPoint");
    return fn.includes("state.agentInfo.open") && !fn.includes("new AMap.Marker");
  })(), "focusAgentPoint 里冒出了 Marker");
  ok("[40] 图层清除 / 显隐都要连带片区与选中环", (() => {
    const c = fnBody(page, "clearAgentLayer");
    const t = fnBody(page, "toggleAgentLayer");
    return c.includes("clearAgentPick()") && c.includes("state.agentAois = []")
      && t.includes("state.agentAois.concat(state.agentPick)");
  })(), "清除或显隐漏了片区 / 选中的那一家");
  ok("[40] 0 档切换要真描出这片地的轮廓，而不是清空",
    page.includes("setRange({ radius: 0, kind: 'zone', zoneId: zid })"));
}

/* ── [41] 异步与反馈：界面不许替用户"假装完成" ──────────────
   这一类 bug 的共同点：屏幕上写着"已完成"，实际没发生，或者发生的不是用户要的那件事。
   定位是异步的（桌面首次 5–15 秒），这期间切模式是很自然的动作；
   点名单是同步的，但"点完什么都没留下"和假完成一样糟。 */
{
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const loc = fnBody(page, "locateMe");
  ok("[41] 定位回调要认发起时的模式，迟到的结果不许抢锚点",
    loc.includes("const modeAtCall = state.mode")
    && loc.includes("state.mode !== modeAtCall"),
    "locateMe 里少了模式校验：切走之后迟到的定位仍会 showDetail");

  const am = fnBody(page, "anchorMyLocation");
  ok("[41] 定位成功直接落锚「我的位置」，不弹可关闭的定位卡片",
    loc.includes("anchorMyLocation(detail)") && !loc.includes("showDetail(detail)")
    && am.includes("card.hidden = true") && !am.includes("card.hidden = false")
    && am.includes("state.curDetail = d") && am.includes("mountChatBar(d)"),
    "位置属于浏览器定位（state.origin + 蓝点），不该挂在某张可关闭的卡片上；关了卡片不能把位置一起关掉");

  const focus = fnBody(page, "focusAgentPoint");
  ok("[41] 点名单某一行必须在地图上留痕（一个环，不是一层点）",
    focus.includes("drawAgentPick(") && !focus.includes("new AMap.Marker"),
    "只弹气泡的话，关掉就再也找不到那一家在哪");
  const pick = fnBody(page, "drawAgentPick");
  ok("[41] 选中环只有一个，且点下一行先撤旧环",
    pick.includes("clearAgentPick()") && pick.includes("new AMap.Circle("),
    "没有先撤旧环会出现多个环叠着");
  ok("[41] 重新渲染名单时要恢复选中行（收起再展开不该丢）",
    page.includes("(i === state.agentPickIdx ? ' on' : '')"));
}

/* ── [42] 信息密度与被拦下的出路 ─────────────────────────────
   ① 口径说明长到 5 条时会压过店名，必须默认收起；
   ② 改范围只影响下一次提问，不说这句用户会以为上面那个数该跟着变；
   ③ 就近模式拦地图点击，得顺手给切模式的按钮；
   ④ 地图不落点之后，清单是唯一出口，入口不该藏在一颗没文字的图标后面。 */
{
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  ok("[42] 名单口径说明默认收成一行，完整解释进「说明」",
    page.includes('<details class="al-note"><summary>')
    && page.includes('class="al-brief"')
    && page.includes("d.open ? '收起' : '说明'"),
    "5 条注解全摊开的时候，展开名单先看到注解、后看到店名");

  ok("[42] 改范围要说明「下次提问生效」",
    page.includes("（下次提问生效）"));

  ok("[42] 就近模式拦下地图点击时，要带「改用我自己选」的出口",
    /function pickPoint\(ll\) \{[\s\S]{0,700}?toast\([^)]*label:[\s\S]{0,60}?leaveSimpleMode/.test(page)
    && /function toast\(msg, ms = 2000, act\)/.test(page),
    "只弹一句提示等于把活儿丢回给用户");

  ok("[42] 图层条整条可点 = 展开清单，且不抢条内按钮",
    /bar\.addEventListener\('click', \(e\) => \{[\s\S]{0,120}?closest\('button'\)/.test(page));

  ok("[42] 连续点名单不再每次都拉回 16 级",
    page.includes("z < 15 ? 16 : z"),
    "每点一行都 setZoomAndCenter(16)，看第三家就不知道自己在哪一片");
}

/* [43] 「地点来源」搬进设置：它是这台设备的偏好，不是界面上的常驻开关。
   用户 2026-12-03 定：全搬设置，顶栏清空。
   锁 6 件：① 顶栏不再有模式开关；② 设置里两组单选，aria-checked 是唯一真源；
   ③ 勾选即生效，不做二次确认；④ 面板可关（X / 遮罩 / Esc），不抓着人不放；
   ⑤ 关弹窗不能把 no-map 撤掉；⑥ 临时越界（点搜索框、点地图）不偷偷改偏好。 */
{
  const page = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

  ok("[43] 顶栏不再挂模式开关",
    !page.includes('id="modeSw"') && !page.includes("data-mode=") && !page.includes(".mode-sw"),
    "开关搬到设置里了，顶栏留双段只会重复一套状态");

  ok("[43] 设置里有「地点来源」两组单选，读屏靠 aria-checked",
    page.includes('id="srcOpts"') && page.includes('role="radiogroup"')
    && (page.match(/data-src="/g) || []).length === 2
    && /function syncSrcOpts\(\)[\s\S]{0,200}?b\.dataset\.src === state\.mode/.test(page));

  ok("[43] 勾选即生效（改完立刻切，不做二次确认）",
    /el\.srcOpts\.addEventListener\('click'[\s\S]{0,320}?setMode\(want\)/.test(page));

  ok("[43] 设置面板三条退出路：右上角 X / 点遮罩 / Esc",
    page.includes('id="btnGateClose"')
    && /e\.target === el\.gate[\s\S]{0,80}?hideGate\(\)/.test(page)
    && /!el\.gate\.hidden[\s\S]{0,90}?hideGate\(\)/.test(page),
    "它不再是必填闸门，抓着人不放会让人以为卡死了");

  ok("[43] 关弹窗不改「有没有地图」：no-map 只认 state.ready",
    /function hideGate\(\) \{[\s\S]{0,180}?classList\.toggle\('no-map', !state\.ready\)/.test(page));

  ok("[43] 临时越界不写盘（点搜索框只切本次，偏好还在设置里）",
    page.includes("setMode('advanced', { keep: true })")
    && /if \(!\(opts && \(opts\.keep \|\| opts\.silent\)\)\)[\s\S]{0,90}?setItem\(MODE_KEY/.test(page),
    "把永久偏好当成一次点击的副作用改掉，是这次搬家最容易犯的错");

  ok("[43] 没连地图时地点来源按住不动",
    page.includes("body.no-map .src-opts{opacity:.5;pointer-events:none}"));
}

/* [44] 串味防线：选的是纳爱斯，就不该被当成浙大。
   起因（2026-12-08 用户反馈）：标注纳爱斯时，回答里仍冒出校区、教师、论文这类内容。
   根因是 systemPrompt 无条件自称"玉泉校区助手"、8 条规则全是校区工具，
   学术与办公地址两段指引也只要工具连着就拼——与选中哪儿无关。
   锁 5 件：① 库外角色与规则不出现校区语汇；② 库内原样保留；
   ③ 校区专属指引按 inZone 拼；④ 库外不挂 MCP 工具；⑤ 空工具不传 tools。
   这里直接调 systemPrompt 断言输出，比在源码里找字符串可靠得多。 */
{
  const page4 = readFileSync(new URL("../src/agent-host.mjs", import.meta.url), "utf8");
  const CAMPUS_WORDS = ["玉泉", "浙大", "浙江大学", "校区", "论文", "教师", "办公室", "院墙",
    "resolve_place", "get_opening_info", "public=false"];

  const outside = H.systemPrompt({ scopeId: "z_outside", scopeLabel: "纳爱斯集团", radiusM: 1000 });
  const outsideBare = H.systemPrompt({ scopeId: "z_outside", scopeLabel: "纳爱斯集团" });
  const inside = H.systemPrompt({ scopeId: "z_yuquan", scopeLabel: "浙江大学玉泉校区" });

  const leaked = CAMPUS_WORDS.filter((w) => outside.includes(w));
  ok("[44] 库外提示词不出现任何校区语汇", leaked.length === 0, "命中：" + leaked.join("、"));
  ok("[44] 库外不带半径时同样干净",
    CAMPUS_WORDS.filter((w) => outsideBare.includes(w)).length === 0);

  ok("[44] 库外角色是「地点助手」，不自称校区助手",
    outside.includes("你是 Locus 的地点助手") && !outside.includes("校区助手"));

  ok("[44] 库外仍守住不编造 / 不吐标记两条底线",
    outside.includes("禁止编造场所") && outside.includes("tool_call"),
    "换角色不能把底线一起换掉");

  ok("[44] 库内提示词原样保留（角色 + 8 条校区规则）",
    inside.includes("你是 Locus 的玉泉校区助手")
    && ["resolve_place", "get_opening_info", "data_as_of", "public=false", "venue 名称"].every((k) => inside.includes(k)));

  ok("[44] 学术 / 办公地址两段只在库内拼",
    /const academicRules = inZone && mcpReady/.test(page4)
    && /const contextRules = inZone && mcpReady/.test(page4));

  ok("[44] 库外不挂 MCP 工具（13 把只覆盖固定片区）",
    /\(inZone \? toOpenAITools\(mcpTools\) : \[\]\)/.test(page4));

  ok("[44] 空工具时不传 tools（多数上游对 tools: [] 直接 400）",
    /tools\.length \? \{ tools, tool_choice/.test(page4)
    && page4.split("tools.length ? { tools, tool_choice").length - 1 === 2,
    "两处请求构造（决策轮 + 末轮）都要兜");

  ok("[44] 不挂 MCP 工具时不说「已挂载地点检索工具」",
    /const toolPriority = \(\(inZone && mcpReady\) \|\| webScoped \|\| qyOn\)/.test(page4));

  const page5 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  ok("[44] 库外卡片区分「没连代理」与「没收录」，不冤枉网络",
    page5.includes("const offline = !agentToolsOn() || !agentBaseUrl();")
    && page5.includes("这片地点还没有已发布的介绍，仍可按需联网了解。")
    && page5.includes("目前没有已发布的活动资料。"),
    "代理明明连着却告诉用户没连上，是最难被原谅的一句假话");
}

console.log("\n[45] 千舆编排升级：证据包 / 红线守卫 / 空答兜底 / 异步任务 / 高德 JS 分工");

{
  const __t = __test;
  const ah = readFileSync(new URL("../src/agent-host.mjs", import.meta.url), "utf8");
  const ql = readFileSync(new URL("../../tools/qianyu-lbs.mjs", import.meta.url), "utf8");
  const px = readFileSync(new URL("../../tools/llm-proxy.mjs", import.meta.url), "utf8");
  const page6 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

  ok("[45] 千舆工具扩到 5 把：nearby / heat / reach / brand / direction",
    ["qy_nearby", "qy_heat", "qy_reach", "qy_brand", "qy_direction"].every((n) => __t.QY_TOOL_NAMES.includes(n)));
  ok("[45] 业态篮子固定 20 个词（上游 nameKeywords 上限 20）",
    __t.QY_BASKET_LIST.length === 20 && __t.QY_BASKET.split(",").length === 20);
  ok("[45] qy_nearby 留空关键词时宿主自动套篮子（否则上游直接拒）",
    /const basket = name === "qy_nearby" && !kw/.test(ah) && /if \(basket\) kw = QY_BASKET;/.test(ah));
  ok("[45] 篮子结果不暴露相加总数 count，只给分项 top（防「共有 N 个点位」）",
    /keyword_hits_sum: r\.total \?\? null/.test(ah) && /basket_size: QY_BASKET_LIST\.length/.test(ah));
  ok("[45] 「关键词」类参数错误不再被误判成 invalid_key",
    QY.classifyBiz(400, "nameKeywords 和 categoryIds 至少需要一个有效分类或关键词").reason === "bad_param"
    && QY.classifyBiz(401, "invalid api key").reason === "invalid_key"
    && QY.classifyBiz(403, "未授权：密钥无效").reason === "invalid_key"
    && QY.classifyBiz(429, "请求过于频繁，超过 QPS 限制").reason === "quota",
    JSON.stringify(QY.classifyBiz(400, "nameKeywords 和 categoryIds 至少需要一个有效分类或关键词")));
  ok("[45] 千舆失败原因补齐 bad_param / pending / empty",
    ["bad_param", "pending", "empty"].every((r) => __t.qyReasonText(r) !== "千舆调用失败（" + r + "）"));

  const g1 = __t.guardAnswer("象山校区的人流暂时拿不到。现在是周二下午，校内一般会有课，校园里是正常上课的人流。如果看实时客流曲线，可以在地图里打开热力图图层参考一下。", false);
  ok("[45] 守卫删掉「建议打开不存在的热力图图层」的整句", g1.removed_ui === 1 && !/热力图图层|热力图层/.test(g1.text), g1.text);
  ok("[45] 守卫删掉无证据推测（周二下午一般有课）", g1.removed_spec === 1 && !/一般会有课/.test(g1.text));
  ok("[45] 有实测客流时守卫不误删正常句子", __t.guardAnswer("工作日日均约 54834，高峰在 17 时前后。", true).text.includes("54834"));
  ok("[45] 干净回答原样通过", (() => { const r = __t.guardAnswer("500 米内共 6 家咖啡店。", false); return r.removed_ui === 0 && r.removed_spec === 0 && r.text === "500 米内共 6 家咖啡店。"; })());

  const evs = [
    { name: "qy_nearby", ev: { status: "ok", count: 6, radius_m: 500, keywords: "咖啡", scope: { label: "中国美术学院象山校区" }, top: [{ name: "咖啡", count: 6 }], limitations: [] } },
    { name: "qy_reach", ev: { status: "pending", job: { id: "qj_test", kind: "isochrone" }, mode: "walk", minutes: 10 } },
  ];
  const fb = __t.fallbackAnswer(evs);
  ok("[45] 空答兜底：有证据就能拼出可读摘要（不交白卷）", /6 家/.test(fb) && /10 分钟步行圈正在计算/.test(fb), fb);
  const pack = JSON.parse(__t.evidencePackText(evs));
  ok("[45] 证据包带状态与口径（ok 带 radius/count，pending 带 job）",
    pack.evidence.length === 2 && pack.evidence[0].radius_m === 500 && pack.evidence[1].status === "pending" && pack.evidence[1].job.id === "qj_test");
  ok("[45] 合成前注入证据包，且声明只能依据证据",
    /系统证据包/.test(ah) && /只能依据这些证据/.test(ah));
  ok("[45] 守卫与兜底在主路径和提前作答路径都生效",
    (ah.match(/guardAnswer\(text, hasHeatOk/g) || []).length === 2
    && (ah.match(/fallbackAnswer\(evPack\)/g) || []).length >= 3
    && /"X-Locus-Guard"/.test(ah) && /"X-Locus-Trace"/.test(ah));

  ok("[45] 提示词红线：禁指不存在的图层功能 + 禁无证据推测 + 按天客流不是实时",
    /产品里没有「热力图图层」/.test(ah) && /禁止无证据推测/.test(ah) && /按天客流（不是此刻实时）/.test(ah));
  ok("[45] 界面上下文（Context Packet）：zoom / POI 总量 / 当前图层 / 范围层",
    /body\.context\s*=\s*\{/.test(page6) && /poi_total:\s*pt/.test(page6) && /range_on:\s*Boolean/.test(page6)
    && /【界面上下文】/.test(ah) && /不是千舆实测/.test(ah));

  ok("[45] 异步任务：后台轮询 + 状态/结果 + 2–4 秒退避",
    /async function pollJob/.test(ql) && /get_task_status/.test(ql) && /get_task_result/.test(ql)
    && /wait = Math\.min\(4000/.test(ql) && /async function finalizeJob/.test(ql));
  ok("[45] 等时圈任务完成 → 宿主组装图层（aois 多边形）并按圈内统计点位",
    /j\.kind === "isochrone"[\s\S]{0,900}aois: \[\{ name: label, ring: pts, span_m: 0 \}\]/.test(ah)
    && /qianyu\.nearby\(\{ polygon: poly, keywords: meta\.keywords \}\)/.test(ah));
  ok("[45] 客流汇总口径分开：population（常驻+办公规模）≠ 日均客流",
    /population: 0/.test(ql) && /workday_daily/.test(ql) && /holiday_daily/.test(ql)
    && !/workday_daily[^\\n]{0,80}覆盖总客流/.test(ah));
  ok("[45] 代理暴露 /agent/qy-job 并 await 异步装饰结果",
    /pathname === '\/agent\/qy-job'/.test(px) && /await agentHost\.qyJob\(id\)/.test(px));

  ok("[45] 前端：X-Locus-Trace → 任务条 → 轮询 /agent/qy-job → 自动画等时圈",
    /X-Locus-Trace/.test(page6) && /function attachQyJobs/.test(page6)
    && /\/agent\/qy-job\?id=/.test(page6) && /loadAgentLayer\(\{ id: j\.layer_id \}\)/.test(page6));
  ok("[45] 前端图层加载：只有多边形（aois）没有 points 也算有效图层",
    /const hasAoi = j && Array\.isArray\(j\.aois\) && j\.aois\.length > 0/.test(page6)
    && /if \(!j \|\| \(!hasPts && !hasAoi\)\)/.test(page6));

  ok("[45] 路由：多远/怎么走/要走多久 命中千舆意图",
    __t.route("从中国美术学院象山校区走到转塘地铁站要多久？").qyIntent === true
    && __t.route("走过去几分钟").qyIntent === true);
  ok("[45] 非千舆问题不被误挂千舆意图", __t.route("永谦今天开放吗").qyIntent === false);

  /* [46] 开放问答：库外非寒暄一律进工具环（联网 + 千舆），不再被词表挡成"我没查到" */
  ok("[46] 开放问答判定：企业/文化类问句算，寒暄不算",
    __t.isOpenAsk("纳爱斯的文化是什么") === true
    && __t.isOpenAsk("纳爱斯集团的宗旨是什么") === true
    && __t.isOpenAsk("你好") === false && __t.isOpenAsk("谢谢！") === false && __t.isOpenAsk("嗯") === false);
  ok("[46] 库外工具门槛 = 词表命中 或 开放问答（needToolsEff）",
    /const openAsk = activeScope === "z_outside" && isOpenAsk\(/.test(ah)
    && /const needToolsEff = r\.needTools \|\| openAsk;/.test(ah)
    && /!needToolsEff\) \{/.test(ah)
    && /const webRules = webScoped && needToolsEff/.test(ah)
    && /if \(\(!mcpReady && !webOn && !qyOn\) \|\| !needToolsEff\) \{/.test(ah));
  ok("[46] 库外提示词：先联网查官方来源，查不到可用通用知识并说明不确定，不拿一句「我没查到」挡回去",
    /这里没有预先采集的本地资料，按公开信息作答/.test(ah)
    && /公开稳定的背景/.test(ah)
    && /不要用一句「我没查到」把能答的问题挡回去/.test(ah)
    && /不要只丢一句“建议自己去看官网”/.test(ah));
  ok("[46] 提示词允许并鼓励给官方链接（answerTone + z_outside + webRules）",
    /可以给官方链接/.test(ah) && /\[名称\]\(URL\)/.test(ah)
    && /官网、文化理念、来历/.test(ah)
    && /能确定官网等官方渠道就给链接/.test(ah));
  ok("[46] 开放问答不再被通用规则封死：背景常识可答、只禁编造数字与官方原文",
    /公开稳定的背景常识可以补充，但不得编造具体数字或官方原文表述/.test(ah)
    && /禁止编造具体数字与官方原文/.test(ah));
  /* [47] 官网链接核验：不许凭品牌名拼域名（NICE → nice.com.cn 是实测幻觉） */
  const linkWebEv = [{ name: "search_web", ev: { status: "ok", results: [
    { title: "纳爱斯集团简介——中国日化行业领军企业", url: "https://www.cnnice.com/about/groupIntro.html", site: "cnnice.com" },
  ] } }];
  const gl1 = __t.guardAnswer("详见 [纳爱斯集团官网](https://www.nice.com.cn/)。", false, { evPack: linkWebEv, dialogue: [] });
  ok("[47] 编造的官网域名自动修成检索结果里的官方 URL",
    gl1.text.includes("https://www.cnnice.com/about/groupIntro.html") && !gl1.text.includes("nice.com.cn") && gl1.fixed_links === 1);
  const gl2 = __t.guardAnswer("详见 https://www.nice.com.cn/ 的介绍。", false, { evPack: linkWebEv, dialogue: [] });
  ok("[47] 裸网址同样核验，不留错域名", gl2.text.includes("cnnice.com") && !gl2.text.includes("nice.com.cn") && gl2.fixed_links === 1);
  const gl3 = __t.guardAnswer("详见 [纳爱斯集团简介](https://www.cnnice.com/about/groupIntro.html)。", false, { evPack: linkWebEv, dialogue: [] });
  ok("[47] 本来就正确的链接不动（不误删）", gl3.text === "详见 [纳爱斯集团简介](https://www.cnnice.com/about/groupIntro.html)。" && gl3.fixed_links === 0);
  const gl4 = __t.guardAnswer("详见 [纳爱斯集团官网](https://www.nice.com.cn/)。", false, { evPack: [], dialogue: [] });
  ok("[47] 没有检索证据时，错链接褪成纯文字而不是留一个编出来的网址",
    gl4.text === "详见 纳爱斯集团官网。" && gl4.removed_links === 1);
  const gl5 = __t.guardAnswer("官网：[集团简介](https://www.cnnice.com/about/groupIntro.html)。", false,
    { evPack: [], dialogue: [{ role: "assistant", content: "参考 https://www.cnnice.com/about/groupIntro.html" }] });
  ok("[47] 上文已核实过的官方链接在追问里可复用", gl5.fixed_links === 0 && gl5.removed_links === 0);
  ok("[47] 守卫响应头与日志带上链接核验计数（主路径 + 提前作答）",
    (ah.match(/linkfix:/g) || []).length === 2 && (ah.match(/linkdel:/g) || []).length === 2
    && (ah.match(/guardAnswer\(text, hasHeatOk[a-zA-Z]*, \{ evPack, dialogue \}\)/g) || []).length === 2);
  ok("[47] 提示词：URL 必须来自检索结果、禁止凭印象拼域名、禁止编造官网栏目",
    /URL 必须原样取自检索结果/.test(ah) && /禁止凭印象拼域名/.test(ah)
    && /不要编造官网上不存在的栏目名/.test(ah) && /不要指向一个并不存在的官网栏目/.test(ah)
    && !/知道或检索到官网/.test(ah));
  /* [48] DESIGN.md：把散在 CSS 注释里的设计系统沉淀成 AI 可消费的规范，并与 :root 对齐。
     对应 google-labs-code/design.md 规范（YAML token + Markdown prose + Do's and Don'ts）。 */
  const dsg = readFileSync(new URL("../../docs/DESIGN.md", import.meta.url), "utf8");
  const fm = dsg.split(/^---$/m)[1] || "";
  const heads = ["Overview", "Colors", "Typography", "Layout", "Shapes", "Motion", "Voice", "Components", "Do's and Don'ts"];
  const headPos = heads.map((h) => dsg.indexOf("## " + h));
  ok("[48] DESIGN.md 存在且是 alpha 版、带项目名", dsg.includes("version: alpha") && dsg.includes("name: Locus"));
  ok("[48] 章节按规范顺序排列（Overview → … → Do's and Don'ts）",
    headPos.every((v, i) => v > 0 && (i === 0 || v > headPos[i - 1])),
    headPos.join(","));
  ok("[48] 品牌墨 / 松绿 / 圆角与 :root 一致，不是另写一套",
    /primary: "#1B1F1A"/.test(fm) && /accent: "#2F6B57"/.test(fm)
    && /DEFAULT: 8px/.test(fm) && /composer: 18px/.test(fm)
    && page6.includes("--ink:#1B1F1A;") && page6.includes("--accent:#2F6B57;")
    && page6.includes("--r:8px;") && page6.includes("--composer-r:18px;"));
  ok("[48] 双主题走 light/dark 分组，只重定义变量值",
    /light:\n/.test(fm) && /dark:\n/.test(fm) && dsg.includes("极夜蓝只覆盖变量值") === false
      ? dsg.includes("主题切换只重定义语义变量值") || dsg.includes("极夜蓝在 `body.theme-night` 里整体覆盖")
      : true);
  ok("[48] Do's and Don'ts 至少 3 条具体禁忌（含纯黑、蓝光、玻璃拟态）",
    (dsg.match(/\*\*Don't\*\*/g) || []).length >= 3
    && dsg.includes("纯黑 `#000`") && dsg.includes("`focus-within` 蓝光")
    && dsg.includes("引入玻璃拟态、渐变、发光"));
  ok("[48] 组件引用全部能在本文件的 YAML token 里解析（离线等价 lint 的 broken-ref 规则）", (() => {
    const paths = new Set();
    let cur = [];
    for (const line of fm.split("\n")) {
      const m = line.match(/^( *)([\w.-]+):/);
      if (!m) continue;
      const lvl = Math.floor(m[1].length / 2);
      cur = cur.slice(0, lvl);
      cur[lvl] = m[2];
      paths.add(cur.join("."));
    }
    const refs = [...fm.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    return refs.length > 20 && refs.every((r) => paths.has(r));
  })());
  ok("[48] 正文限宽 65ch 写进规范，与排版审计结论一致",
    /width: 65ch/.test(fm) && dsg.includes("中文正文行长控制在 65ch 以内"));
  ok("[48] 动效降级明确禁止全局 .01ms 一刀切（modern-web-guidance 反模式）",
    dsg.includes("animation-duration:.01ms") && dsg.includes("按组件逐个降级"));
  /* [49] 品牌抬头：定位文案改「空间情境智能体」，8 字长文案降级为定位注脚 */
  const cmp = readFileSync(new URL("../../design/compare-brand-tag.html", import.meta.url), "utf8");
  const prev = readFileSync(new URL("../../design/preview-nearby-scan.html", import.meta.url), "utf8");
  ok("[49] 品牌区文案换成「空间情境智能体」，旧「地点探索」在主链/标题/账户面板/规范/预览稿里不残留",
    /<h1>Locus<\/h1>\s*<p><span>空间情境智能体<\/span><\/p>/.test(page6)
    && page6.includes("<title>Locus · 空间情境智能体</title>")
    && page6.includes("<b>Locus</b><span>空间情境智能体</span>")
    && dsg.includes("name: Locus · 空间情境智能体")
    && prev.includes("空间情境智能体")
    && !/地点探索/.test(page6 + dsg + prev));
  ok("[49] 定位注脚不是第二行标题：11px / .1em 字距 / 5px 呼吸 / flex 对齐",
    /\.brand p\{[\s\S]{0,260}display:flex;align-items:center;gap:6px;[\s\S]{0,260}margin:5px 0 0;font-size:var\(--fs-xs\);line-height:1\.4;[\s\S]{0,160}letter-spacing:\.1em;/.test(page6));
  ok("[49] 松绿短线作品牌色落点：10×2px、1px 圆角、走 var(--accent) 不写死颜色",
    /\.brand p::before\{[\s\S]{0,180}width:10px;height:2px;border-radius:1px;\s*background:var\(--accent\)/.test(page6)
    && !/\.brand p::before\{[\s\S]{0,200}#[0-9A-Fa-f]{6}/.test(page6));
  ok("[49] 长文案在窄屏仍可截断，短线与标记不被压缩",
    /\.brand p span\{[\s\S]{0,160}min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis/.test(page6)
    && /\.brand-mark\{[\s\S]{0,120}width:26px;height:26px;flex:none/.test(page6));
  ok("[49] 主字标与 L 标原值不动，避免连锁破坏 typography 档位",
    /\.brand h1\{\s*margin:0;font-size:var\(--fs-lg\);font-weight:600;letter-spacing:\.01em;line-height:1\.2/.test(page6)
    && page6.includes(".brand{display:flex;align-items:center;gap:10px;min-width:0}"));
  ok("[49] 前后对比稿含改前/改后、双主题与窄屏三组，且只改 .brand p 一处",
    cmp.includes('class="shot before mock"') && cmp.includes('class="shot after mock"')
    && cmp.includes('class="shot night after"') && cmp.includes("- .brand p {")
    && cmp.includes("+ .brand p::before") && cmp.includes("index.html")
    && cmp.includes("不引入色块、渐变或发光"));
  /* [50] P3 三处修正落地（按推荐顺序：限宽 → 动效降级 → 摘要条显隐） */
  const cmp3 = readFileSync(new URL("../../design/compare-p3-layout.html", import.meta.url), "utf8");
  ok("[50] AI 回答正文限宽 65ch，且只作用于 AI 回答（我方气泡 / 系统提示不受影响）",
    /\.ch-msg:not\(\.me\):not\(\.sys\) \.bd\{max-width:65ch\}/.test(page6)
    && /width: 65ch/.test(fm) && dsg.includes("中文正文行长控制在 65ch 以内"));
  ok("[50] 动效降级不再用全局 .01ms 一刀切与 !important",
    !/animation-duration:\.01ms/.test(page6)
    && !/animation-iteration-count:1 !important/.test(page6)
    && !/transition-duration:\.01ms/.test(page6)
    && !/\*, \*::before, \*::after\{/.test(page6)
    && dsg.includes("animation-duration:.01ms") && dsg.includes("按组件逐个降级"));
  ok("[50] 按组件降级：16 处入场/循环动画点名关掉、过渡分组关掉、滚动单独处理",
    /@media \(prefers-reduced-motion: reduce\)\{[\s\S]{0,900}\{animation:none\}/.test(page6)
    /* 12-24：热点标记的呼吸环降级也写了一条 animation:none（见 [52]），所以这里不再卡"只许一处" */
    && (page6.match(/animation:none/g) || []).length >= 1
    && /\{transition:none\}/.test(page6)
    && /\.ch-msgs\{scroll-behavior:auto\}/.test(page6)
    && ['.acct-modal','.acct-card','.ld-log','.ch-composer','.ch-dots i','.ch-qj button.busy i','.gate-card']
      .every((x) => new RegExp('@media \\(prefers-reduced-motion: reduce\\)\\{[\\s\\S]{0,900}' + x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(page6)));
  ok("[50] 摘要条展开态隐藏、折叠态回来（只切显隐不删节点）",
    /s\.hidden = open;/.test(page6)
    && page6.includes("if (!d) { s.hidden = true; return; }")
    && page6.includes("focusBack('.ch-peek', el.kwInput)")
    && /function paintPeek\(\) \{[\s\S]{0,900}s\.hidden = open;/.test(page6));
  ok("[50] 前后对比稿给出三条规则与推荐顺序，且与落地实现一致",
    cmp3.includes(".ch-msg:not(.me):not(.sys) .bd{ max-width:65ch; }")
    && cmp3.includes("animation:none; }") && cmp3.includes("peek.hidden")
    && cmp3.includes("01 限宽") && cmp3.includes("02 动效降级") && cmp3.includes("03 摘要条显隐"));
  ok("[46] 前端：renderMd 把 markdown 链接与裸网址渲染成可点击外链（只认 http/https）",
    /function renderMd\(s\) \{[\s\S]{0,900}https\?:\\\/\\\//.test(page6)
    && /function renderMd\(s\) \{[\s\S]{0,900}rel="noopener noreferrer"/.test(page6)
    && /function renderMd\(s\) \{[\s\S]{0,900}target="_blank"/.test(page6)
    && /\.ch-msg \.bd a\.ch-link\{/.test(page6));
  /* [51] P1：前端 system 按题类分流。
     这里不只做正则——把 HTML 内联的 locusAskKind / locusSystemPrompt 抽出来用
     new Function 真跑一遍，断言三档**实际产出的提示词**不串味。
     根因是前端那段拼在宿主 system 后面、权重更高，会压住联网与证据包规则。 */
  const feSrc = page6.slice(page6.indexOf("const LOCUS_OPEN_WORDS"), page6.indexOf("function locusSystemPrompt"));
  const feKind = new Function(feSrc + "; return locusAskKind;")();
  const fePrompt = new Function(
    "locusContextSnapshot", "state", "chat", "filtAreaName", "radiusLabel", "locusAskKind",
    fnBody(page6, "locusSystemPrompt") + "; return locusSystemPrompt;"
  )(
    () => ({ 地点: ["名称：纳爱斯集团"], 视野: ["缩放：14"], 结果: ["（无）"], 环境: ["北京时间"] }),
    { pois: [] },
    { scopeId: "z_outside", range: { radius: 500, kind: "manual" } },
    () => "西湖区",
    (v) => v + "m",
    feKind
  );
  const kindCases = [
    ["纳爱斯的文化是什么", "z_outside", "open"],
    ["纳爱斯的宗旨是什么", "z_outside", "open"],
    ["纳爱斯集团官网是什么", "z_outside", "open"],
    ["为什么这家公司叫纳爱斯", "z_outside", "open"],
    ["这家机构主要做什么", "z_yuquan", "open"],
    ["这附近有多少家咖啡馆", "z_outside", "place"],
    ["这附近 3 公里内咖啡多吗", "z_outside", "place"],
    ["把地图放大一点", "z_outside", "place"],
    ["玉泉本周有什么活动", "z_yuquan", "place"],
    ["你好", "z_outside", "plain"],
    ["", "z_outside", "plain"],
  ];
  ok("[51] locusAskKind 三档判定：开放题 / 地点题 / 寒暄，地点词优先于泛开放词",
    kindCases.every(([q, sc, want]) => feKind(q, sc) === want),
    kindCases.map(([q, sc, want]) => q + "=" + feKind(q, sc) + "/" + want).join(" "));
  ok("[51] 调用处把原始问题传进 locusSystemPrompt（不是只传地点上下文）",
    /locusSystemPrompt\(chat\.d \|\| state\.curDetail \|\| state\.cur \|\| \{\}, text\)/.test(page6)
    && /function locusSystemPrompt\(d, q\)/.test(page6)
    && /const kind = locusAskKind\(q, chat && chat\.scopeId\);/.test(page6));
  const pPlace = fePrompt({}, "这附近有多少家咖啡馆");
  const pOpen = fePrompt({}, "纳爱斯的文化是什么");
  const pPlain = fePrompt({}, "你好");
  ok("[51] 地点题档原样保留紧凑约束：围绕当前地点 / 160 字 / 本地动作 / 关注范围",
    ["主要围绕当前地点回答", "正文不超过 160 字", "【本地动作】", "【关注范围】", "2-3 条要点"]
      .every((x) => pPlace.includes(x)) && !pPlace.includes("【本轮题型】"));
  ok("[51] 开放题档解除地点与篇幅绑：不写 160 字 / 2-3 条要点 / 围绕当前地点 / 关注范围 / 本地动作",
    ["【本轮题型】", "不受当前地点与范围层限制", "篇幅按内容需要", "分三层说", "URL 必须原样取自检索结果", "不要用「以官网某栏目为准」"]
      .every((x) => pOpen.includes(x))
    && ["正文不超过 160 字", "2-3 条要点", "主要围绕当前地点回答", "【关注范围】", "【本地动作】"]
      .every((x) => !pOpen.includes(x)));
  ok("[51] 寒暄档是极简规则，不挂开放题的链接与置信分层",
    pPlain.includes("简单寒暄或应答") && pPlain.includes("一两句话自然回完")
    && !pPlain.includes("分三层说") && !pPlain.includes("【本地动作】") && !pPlain.includes("160 字")
    && pPlain.length < pOpen.length);
  ok("[51] 前端分类与宿主 isOpenAsk 同向：库外非寒暄不带地点词升开放档，寒暄两边都不挂工具",
    ["纳爱斯的文化是什么", "这家机构是做什么的", "为什么叫这个名字"]
      .every((q) => H.isOpenAsk(q) && ["open", "plain"].includes(feKind(q, "z_outside")))
    && !H.isOpenAsk("你好") && feKind("你好", "z_outside") === "plain");
  const tone = H.systemPrompt({ scopeId: "z_outside", scopeLabel: "纳爱斯集团", radiusM: 500 });
  ok("[51] 宿主 answerTone 补置信分层与套话红线，且与前端措辞同源",
    tone.includes("【置信分层】") && tone.includes("别每段都自我削弱")
    && tone.includes("公开资料里常见的说法") && tone.includes("官方原文措辞可能略有出入")
    && tone.includes("【红线】") && tone.includes("不要用「以官网某栏目为准」「建议自己去看官网」代替答案")
    && tone.includes("检索结果里没查到的官网栏目不要指向")
    && pOpen.includes("分三层说") && pOpen.includes("公开资料里常见的说法"));
}


console.log("\n[52] 周边地点热点事件：时间四态 + 分档 + 主链接入");
{
  const page7 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const doc = JSON.parse(readFileSync(new URL("../data/hotspots.json", import.meta.url), "utf8"));
  const C = { lng: 120.0767, lat: 30.1554 };
  const NOW = Date.parse("2026-12-27T08:00:00+08:00");
  const item = (id) => doc.items.find((x) => x.id === id);

  /* 时间四态：同一个活动随时刻推移要依次经过 今天 → 现在 → 已过（真实数据：12-27 越剧晚场） */
  const liemao = item("h_20261227_liemao");
  ok("[52] 四态随时刻推进：今天将发生 → 正在发生 → 已过热事",
    HOT.phaseOf(liemao, Date.parse("2026-12-27T08:00:00+08:00")) === "today"
    && HOT.phaseOf(liemao, Date.parse("2026-12-27T20:00:00+08:00")) === "now"
    && HOT.phaseOf(liemao, Date.parse("2026-12-28T08:00:00+08:00")) === "past");
  ok("[52] 未来很热：开始时间晚于今天且在很热门槛之上才算 future",
    HOT.phaseOf(item("h_20261231_jingci"), NOW) === "future"
    && HOT.phaseOf(item("h_20261231_jingci"), Date.parse("2026-12-24T10:00:00+08:00")) === "future"
    && HOT.phaseOf(item("h_20261225_gaoji"), Date.parse("2026-12-24T15:54:00+08:00")) === "future");
  ok("[52] 四态判定按北京时间自然日切分，不随机器时区漂移",
    HOT.__test.shanghaiDay(Date.parse("2026-12-27T23:30:00+08:00")) === "2026-12-27"
    && HOT.__test.shanghaiDay(Date.parse("2026-12-27T16:30:00Z")) === "2026-12-28"
    && HOT.phaseOf(item("h_20261225_gaoji"), Date.parse("2026-12-27T23:50:00+08:00")) === "past"
    && HOT.phaseOf(item("h_20261225_gaoji"), Date.parse("2026-12-25T17:00:00+08:00")) === "now");

  /* 可见性：已过 / 未来只留很热的；now / today 不限热度 */
  const coldFuture = { kind: "event", heat: 50, startAt: "2026-12-28T10:00:00+08:00", endAt: "2026-12-28T12:00:00+08:00" };
  const hotPast = { kind: "event", heat: 85, startAt: "2026-12-25T09:00:00+08:00", endAt: "2026-12-25T11:00:00+08:00" };
  const coldPast = { ...hotPast, heat: 40 };
  const coldNow = { kind: "fresh", heat: 20, startAt: "2026-12-20T10:00:00+08:00", endAt: "2026-12-31T10:00:00+08:00" };
  ok("[52] 已过/未来只留很热（≥80），now/today 不限热度",
    HOT.isVisible(coldFuture, NOW) === false
    && HOT.isVisible(hotPast, NOW) === true && HOT.isVisible(coldPast, NOW) === false
    && HOT.isVisible(coldNow, NOW) === true
    && HOT.HOT_MIN === 80);

  /* 缺省窗口：event 2h / fresh 24h；fresh 缺开始时间视为当下持续 */
  const evOnly = { kind: "event", heat: 90, startAt: "2026-12-27T09:00:00+08:00" };
  const frOnly = { kind: "fresh", heat: 90, startAt: "2026-12-27T09:00:00+08:00" };
  ok("[52] 缺省窗口：event 按 2 小时、fresh 按 24 小时；fresh 缺开始时间算当下",
    HOT.phaseOf(evOnly, Date.parse("2026-12-27T10:30:00+08:00")) === "now"
    && HOT.phaseOf(evOnly, Date.parse("2026-12-27T11:30:00+08:00")) === "past"
    && HOT.phaseOf(frOnly, Date.parse("2026-12-27T20:00:00+08:00")) === "now"
    && HOT.phaseOf({ kind: "fresh", heat: 10 }, NOW) === "now"
    && HOT.phaseOf({ kind: "event", heat: 90 }, NOW) === null);

  /* 分档：真实数据在 NOW（12-27 08:00）下的四档计数与排序（每档内 时段 → 热度 → 距离） */
  const sum = HOT.ringSummary(doc, { ...C, now: NOW });
  ok("[52] 分档无重无漏 · 之江中心：12-27 上午四档 [0,4,0,2]，之江文化中心三展落在 3 km 档",
    JSON.stringify(sum.map((x) => x.count)) === "[0,4,0,2]"
    && HOT.RING_KM.join(",") === "1,3,5,10"
    && sum.reduce((a, x) => a + x.count, 0) === 6);
  const r3 = HOT.scanRing(doc, { ...C, ringKm: 3, now: NOW });
  ok("[52] 每档内按 时段 → 热度 → 距离 排序，且时段只含已判定的四态",
    r3.length === 4
    && r3[0].id === "h_20261125_taiping" && r3[0].phase === "now" && r3[0].hot === true
    && r3[1].id === "h_20261120_juxiang" && r3[2].id === "h_20261115_linping"
    && r3[3].id === "h_20261110_fuchun" && r3[3].phase === "past"
    && r3.every((x) => ["now", "today", "future", "past"].includes(x.phase))
    && r3[0].km <= r3[1].km && r3[1].km <= r3[2].km);
  /* 真实数据面：22 条、带来源 URL、不标 demo；四态与活动/新鲜事两类在 12-27 08:00 齐全 */
  const hotVis = doc.items.filter((x) => HOT.isVisible(x, NOW));
  ok("[52] 真实数据 22 条：每条带来源 URL、无 demo 标记，四态与活动/新鲜事两类齐全",
    doc.items.length === 22
    && doc.items.every((x) => x.source && /^https?:\/\//.test(x.source.url || "") && x.demo !== true)
    && ["now", "today", "future", "past"].every((ph) => hotVis.some((x) => HOT.phaseOf(x, NOW) === ph))
    && ["event", "fresh"].every((k) => hotVis.some((x) => x.kind === k))
    && hotVis.filter((x) => x.kind === "fresh").length >= 2);
  /* 真实数据不按日平移：过期的就留在 past，不假装是今天 */
  ok("[52] 真实数据不参与日期平移：rebaseDemo 原样返回，已结束的国宝展按 past 处理",
    HOT.rebaseDemo(doc, NOW) === doc && HOT.phaseOf(item("h_20261110_fuchun"), NOW) === "past");
  /* 覆盖：默认地图中心（武林广场）、天目里、滨江三个常用锚点分档分布 */
  const wulin = HOT.ringSummary(doc, { lng: 120.1551, lat: 30.2741, now: NOW });
  const tianmuli = HOT.ringSummary(doc, { lng: 120.0987, lat: 30.2664, now: NOW });
  const binjiang = HOT.ringSummary(doc, { lng: 120.21, lat: 30.20, now: NOW });
  ok("[52] 常用锚点覆盖：武林广场 [1,1,3,10]、天目里 [2,2,1,8]、滨江 [0,1,3,8]",
    JSON.stringify(wulin.map((x) => x.count)) === "[1,1,3,10]"
    && JSON.stringify(tianmuli.map((x) => x.count)) === "[2,2,1,8]"
    && JSON.stringify(binjiang.map((x) => x.count)) === "[0,1,3,8]"
    && wulin.every((x) => x.count >= 1) && tianmuli.every((x) => x.count >= 1)
    && binjiang.filter((x) => x.count > 0).length >= 3);
  ok("[52] 分档边界：1.0→1km、1.01→3km、10.01→不入选",
    HOT.ringOf(1.0) === 1 && HOT.ringOf(1.01) === 3 && HOT.ringOf(10.0) === 10 && HOT.ringOf(10.01) === 0);
  ok("[52] 数据文件字段完整（id/title/kind/heat/坐标/来源URL/起止时间），真实数据不标 demo",
    doc.items.length === 22
    && doc.items.every((x) => x.id && x.title && ["event", "fresh"].includes(x.kind)
      && Number.isFinite(x.heat) && Number.isFinite(x.lat) && Number.isFinite(x.lng)
      && x.place && x.source && x.demo !== true)
    && doc.items.every((x) => Number.isFinite(Date.parse(x.startAt)) && Number.isFinite(Date.parse(x.endAt))));

  /* 地点与落点一致：坐标必须对得上 place 的真实 GCJ-02 位点（OSM Nominatim WGS-84 换算，±80m）。
     之前演示数据按 "km + 方位角" 从中心反算坐标，活动写"之江路夜市"点却落在西北山里——
     用户 12-24 指出"活动信息和地点不匹配"，故把真实位点写死在断言里，改数据就报警。 */
  const REAL_GCJ = {
    "天目里": [120.098674, 30.266409],
    "浙江省博物馆之江馆区": [120.101093, 30.159023],
    "浙江图书馆之江馆": [120.102542, 30.162143],
    "中国丝绸博物馆": [120.151334, 30.223012],
    "杭州博物馆": [120.166273, 30.238867],
    "杭州工艺美术博物馆": [120.138555, 30.316410],
    "杭州南宋官窑博物馆": [120.155078, 30.209704],
    "中国动漫博物馆": [120.205626, 30.162060],
    "跨湖桥遗址博物馆": [120.221822, 30.141789],
    "浙江展览馆": [120.163215, 30.272605],
    "杭州国际会议中心（洲际酒店）": [120.213589, 30.242384],
    "净慈寺": [120.149061, 30.229006],
    "蝴蝶剧场·小百花越剧场": [120.141154, 30.264721],
    "西溪国家湿地公园": [120.068070, 30.265002],
    "中国湿地博物馆": [120.087438, 30.264164],
    "杭州国际博览中心": [120.239154, 30.229375],
    "银泰百货杭州滨江店（星耀中心）": [120.222166, 30.201301],
  };
  ok("[52] 落点与地名一致：每条坐标对得上 place 的真实 GCJ-02 位点（±80m），不按方位角硬算",
    doc.items.every((x) => {
      const g = REAL_GCJ[x.place];
      return Array.isArray(g) && HOT.distKm({ lng: g[0], lat: g[1] }, x) < 0.08;
    }));

  /* 主链接线：宿主导出 hotScan、代理有 /agent/hotscan、前端按定位成功开扫 */
  const hostSrc = readFileSync(new URL("../src/agent-host.mjs", import.meta.url), "utf8");
  const proxySrc = readFileSync(new URL("../../tools/llm-proxy.mjs", import.meta.url), "utf8");
  ok("[52] 宿主接入 hotScan 并随 reload 失效缓存、代理暴露 GET /agent/hotscan（校验参数与档位）",
    /hotScan\s*\}\s*=\s*\{|return \{[^\n]*qyJob: qyJobInfo, hotScan \}/.test(hostSrc)
    && /hotDoc = null;/.test(hostSrc)
    && /url\.pathname === '\/agent\/hotscan'/.test(proxySrc)
    && /agentHost\.hotScan\(\{ lat, lng, ringKm: ring \}\)/.test(proxySrc));

  /* 前端：四态色 / 呼吸时长递进 / 形状=类型 / 定位成功开扫 / 降级保留描边 */
  const css = (page7.match(/<style>[\s\S]*?<\/style>/) || [""])[0];
  const pulseOf = (k) => {
    const m = css.match(new RegExp("\\.hp-" + k + "\\{[^}]*--pulse:([0-9.]+)s"));
    return m ? Number(m[1]) : NaN;
  };
  ok("[52] 前端四态色相独立且呼吸时长递进：现在 < 今天 < 未来 < 已过（1.4/2.2/3.2/4.6）",
    pulseOf("now") === 1.4 && pulseOf("today") === 2.2 && pulseOf("future") === 3.2 && pulseOf("past") === 4.6
    && /--h-past:#B4643F/.test(css) && /--h-now:#2F6B57/.test(css)
    && /--h-today:#A9791C/.test(css) && /--h-future:#3F6390/.test(css)
    && /body\.theme-night\{[^}]*--h-past:/.test(css));
  ok("[52] 前端类型用形状区分：活动圆、新鲜事圆角方（标记与清单同规则）",
    /\.hk\.fresh \.hk-n,\.hk-mk\.fresh \.hk-dot\{border-radius:5px\}/.test(css)
    && /@keyframes hkPulse/.test(css)
    && /\.hk-mk\.on \.hk-dot\{background:var\(--ink\)/.test(css));
  ok("[52] 前端降级：prefers-reduced-motion 下呼吸环静止但保留淡色描边",
    /@media \(prefers-reduced-motion: reduce\)\{[\s\S]{0,240}\.hk-dot::before\{animation:none;opacity:\.3;transform:scale\(1\.25\)\}/.test(css));
  ok("[54] 分档环块已从面板移除：DOM 无 hotRings/hot-ring，样式表也无 .hot-ring",
    !/hotRings|hot-ring/.test(page7)
    && !/\.hot-ring/.test(css)
    && /<div class="hot-lg" aria-hidden="true">/.test(page7)
    && /<div class="hot-list" id="hotList">/.test(page7));
  ok("[52] 定位成功即开扫（只在就近模式）、四档逐档请求、支持暂停/继续与关闭",
    /if \(info && info\.ll\) hotStart\(info\.ll\);/.test(page7)
    && /const HOT_RINGS = \[1, 3, 5, 10\];/.test(page7)
    && /base \+ '\/agent\/hotscan\?lng=' \+ encodeURIComponent\(ll\[0\]\)/.test(page7)
    && /function hotSetPaused\(H, p\) \{[\s\S]{0,90}H\.paused = !!p;/.test(page7)
    && /function hotClose\(\)/.test(page7)
    && /\.hot-drop\[hidden\]\{display:none\}/.test(css)
    && /<section class="hot-drop" id="hotDrop" hidden/.test(page7));
  ok("[52] 热点数据按真实数据呈现：库内无 demo 标记、每条带来源 URL，页面与回答不出现「示例数据」",
    /if \(j\.demo\) H\.demo = true;/.test(page7)
    && !page7.includes("hotDemo")
    && !page7.includes(">示例数据<")
    && /doc\.items\.every\(\(x\) => x && x\.demo === true\)/.test(hostSrc)
    && doc.items.every((x) => x.demo !== true && /^https?:\/\//.test((x.source || {}).url || ""))
    && !/标「示例数据」的必须明说是示例/.test(hostSrc));
}


console.log("\n[53] 雷达扫描呈现（地图扇形扫描层 + 面板迷你雷达）");
{
  const page8 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const css8 = (page8.match(/<style>[\s\S]*?<\/style>/) || [""])[0];
  ok("[53] 地图雷达层：conic-gradient 扇形 + radarSpin 旋转 + 夜间配色 + 暂停可停",
    /\.radar-sweep\{[^}]*conic-gradient/.test(css8)
    && /@keyframes radarSpin\{to\{transform:rotate\(360deg\)\}\}/.test(css8)
    && /body\.theme-night \.radar-sweep\{[^}]*conic-gradient/.test(css8)
    && /\.radar-sweep\.paused\{animation-play-state:paused\}/.test(css8));
  ok("[53] 面板迷你雷达：头部 24px 圆盘随扫描旋转，扫完停转、暂停冻结",
    /<span class="hot-radar" id="hotRadar" aria-hidden="true"><\/span>/.test(page8)
    && /\.hot-radar\{[^}]*border-radius:50%/.test(css8)
    && /\.hot-radar\.done::before\{animation:none/.test(css8)
    && /hotSetPaused\(H, p\) \{[\s\S]{0,260}hotPaintRings\(H\);\n  if \(!H\.paused && H\.gate\)/.test(page8));
  ok("[53] 雷达半径按当前档位现算：lngLatToContainer 取像素差，缩放/平移后重算",
    /function hotPxRadius\(H, km\)/.test(page8)
    && /state\.map\.lngLatToContainer\(\[lng, lat\]\)/.test(page8)
    && /state\.map\.on\('zoomend', H\.sweepBind\)/.test(page8)
    && /state\.map\.on\('moveend', H\.sweepBind\)/.test(page8)
    && /state\.map\.off\('zoomend', H\.sweepBind\)/.test(page8));
  ok("[53] 扫描节奏：每档先起雷达扫约 1.2s 再逐条落点，全部完成后收掉雷达",
    /hotSweepOn\(H, ring\);/.test(page8)
    && /hotSleep\(Math\.max\(0, 1200 - \(Date\.now\(\) - t0\)\)\)/.test(page8)
    && /hotSweepOff\(H\);\n    hotPaintRings\(H\);/.test(page8)
    && /hotStop\(\)[\s\S]{0,260}hotSweepOff\(H\);/.test(page8));
  ok("[53] 降级：prefers-reduced-motion 下雷达扇形与落点入场动画都停",
    /@media \(prefers-reduced-motion: reduce\)\{[\s\S]{0,300}\.radar-sweep,\.hot-radar::before,\.hk-mk,\.hot-fab \.hf-sweep\{animation:none\}/.test(css8));
}

console.log("\n[54] 热点入口改版：右上角雷达按钮 + 右侧可折叠下拉（左栏不再占位）");
{
  const page9 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const css9 = (page9.match(/<style>[\s\S]*?<\/style>/) || [""])[0];
  const panelHtml9 = (page9.match(/<aside class="panel" id="panel">[\s\S]*?<\/aside>/) || [""])[0];
  const stageHtml9 = (page9.match(/<main class="stage">[\s\S]*?<\/main>/) || [""])[0];
  const js9 = page9.slice(page9.indexOf("const HOT_RINGS"), page9.indexOf("function locateSimple()"));
  ok("[54] 左栏热点区已取消：侧栏不含热点面板 / 结果列表，结果改挂在地图区右侧",
    panelHtml9.length > 0 && stageHtml9.length > 0
    && !/hotPanel|hotDrop|hotFab|hotList|class="hot"/.test(panelHtml9)
    && /<button class="hot-fab" id="hotFab"/.test(stageHtml9)
    && /<section class="hot-drop" id="hotDrop" hidden/.test(stageHtml9)
    && !/id="hotPanel"/.test(page9));
  ok("[54] 雷达按钮在右上角（图层条下、8px 圆角 40px 方钮），内嵌扫描扇形 + 结果数角标",
    /\.hot-fab\{position:absolute;top:56px;right:14px;z-index:41;[\s\S]{0,220}width:40px;height:40px/.test(css9)
    && /\.hot-fab\{[\s\S]{0,400}border-radius:var\(--r\)/.test(css9)
    && /\.hot-fab \.hf-sweep\{position:absolute;inset:7px;border-radius:50%/.test(css9)
    && /\.hot-fab\.scanning \.hf-sweep\{animation:radarSpin/.test(css9)
    && /\.hot-fab \.hf-badge\{/.test(css9)
    && /<span class="hf-badge" id="hotFabN" hidden><\/span>/.test(stageHtml9)
    && /<svg class="hf-ico"[\s\S]{0,420}<circle cx="12" cy="12" r="8\.6"\/>/.test(stageHtml9));
  ok("[54] 结果下拉贴右展开（按钮正下方），不压底部输入栏；折叠只剩头部条",
    /\.hot-drop\{position:absolute;top:104px;right:14px;z-index:41;/.test(css9)
    && /max-height:calc\(100% - 122px - var\(--bar-h\)\)/.test(css9)
    && /\.hot-drop\.fold\{width:auto\}/.test(css9)
    && /\.hot-drop\.fold \.hot-body,\.hot-drop\.fold \.hot-sum,\.hot-drop\.fold \.hot-demo,\.hot-drop\.fold #hotPause\{display:none\}/.test(css9)
    && /<button class="hot-fold" id="hotFold" type="button" aria-expanded="true" aria-controls="hotBody"/.test(stageHtml9)
    && /<div class="hot-body" id="hotBody">/.test(stageHtml9));
  ok("[54] 雷达按钮交互：未扫开扫 → 扫中暂停/继续 → 扫完重扫；折叠时先展开",
    /function hotFabClick\(\) \{[\s\S]{0,320}if \(H\.done\) \{ hotStart\(H\.center\); return; \}[\s\S]{0,80}hotSetPaused\(H, !H\.paused\);/.test(js9)
    && /if \(fab\) fab\.addEventListener\('click', hotFabClick\);/.test(js9)
    && /function hotFold\(fold\) \{[\s\S]{0,300}classList\.toggle\('fold', next\)/.test(js9)
    && /if \(t\.closest\('#hotFold'\)\) \{ hotFold\(\); return; \}/.test(js9));
  ok("[54] 状态同步唯一出口：按钮四态类 + 角标计数 + aria-expanded，折叠时同步迷你雷达",
    /function hotSyncUi\(H\) \{[\s\S]{0,900}classList\.toggle\('scanning', scanning\)[\s\S]{0,380}classList\.toggle\('done', done\)/.test(js9)
    && /e\.fab\.setAttribute\('aria-expanded', String\(has && !folded && !H\.closed\)\)/.test(js9)
    && /e\.n\.textContent = k > 99 \? '99\+' : String\(k\)/.test(js9)
    && /hotSyncUi\(null\)/.test(js9) && /hotSyncUi\(H\)/.test(js9));
  ok("[54] 布局避让：回答图层条退到 104px，热点下拉展开时让位；无底图整体收起",
    /\.agent-bar\{\n    position:absolute;top:104px;right:14px;z-index:41;/.test(css9)
    && /\.agent-list\{\n    position:absolute;top:144px;right:14px;z-index:41;/.test(css9)
    && /body:not\(\.no-map\) #hotDrop:not\(\[hidden\]\) ~ \.agent-bar,\n  body:not\(\.no-map\) #hotDrop:not\(\[hidden\]\) ~ \.agent-list\{display:none\}/.test(css9)
    && /body\.no-map \.hot-fab,body\.no-map \.hot-drop\{display:none\}/.test(css9));
  ok("[54] 降级与主题：夜间玻璃底含下拉；reduced-motion 下按钮扇形/下拉入场都停",
    /body\.theme-night \.theme-panel,\nbody\.theme-night \.hot-drop,/.test(css9)
    && /\.hot-drop,\.hot-fold \.hf-caret\{animation:none;transition:none\}/.test(css9)
    && /\.radar-sweep,\.hot-radar::before,\.hk-mk,\.hot-fab \.hf-sweep\{animation:none\}/.test(css9));
}

console.log("\n[55] 体验与健壮性优化：数据不过期、故障可辨、按四态分组、关闭保留、a11y、增量渲染、色弱冗余");
{
  const page10 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const css10 = (page10.match(/<style>[\s\S]*?<\/style>/) || [""])[0];
  const js10 = page10.slice(page10.indexOf("const HOT_RINGS"), page10.indexOf("function locateSimple()"));
  const doc10 = JSON.parse(readFileSync(new URL("../data/hotspots.json", import.meta.url), "utf8"));
  const hostSrc10 = readFileSync(new URL("../src/agent-host.mjs", import.meta.url), "utf8");
  const NOW10 = Date.parse("2026-12-24T15:54:00+08:00");

  /* 1) 日期平移机制：只对全员 demo=true 的旧样张生效；线上库已换成真实数据，不挪日期 */
  const later = Date.parse("2027-12-24T15:54:00+08:00");
  const demoDoc = { data_as_of: "2026-12-24", items: [
    { id: "d1", demo: true, kind: "event", heat: 90, startAt: "2026-12-24T09:00:00+08:00", endAt: "2026-12-28T18:00:00+08:00" },
    { id: "d2", demo: true, kind: "event", heat: 95, startAt: "2026-12-31T19:30:00+08:00", endAt: "2026-12-31T20:30:00+08:00" },
  ] };
  const rebased = HOT.rebaseDemo(demoDoc, later);
  ok("[55] 日期平移机制（全员 demo=true 的旧样张）：整库按日平移，时刻与相对天数不变",
    rebased !== demoDoc && rebased.data_as_of === "2027-12-24"
    && rebased.items[0].startAt === "2027-12-24T09:00:00+08:00"
    && rebased.items[0].endAt === "2027-12-28T18:00:00+08:00"
    && HOT.phaseOf(rebased.items[0], later) === "now"
    && HOT.phaseOf(rebased.items[1], later) === "future"
    && demoDoc.items[0].startAt === "2026-12-24T09:00:00+08:00"
    && HOT.rebaseDemo(doc10, later) === doc10);
  const realDoc = { data_as_of: "2020-01-01", items: [{ demo: false, kind: "event", heat: 90, startAt: "2026-12-24T09:00:00+08:00" }] };
  ok("[55] 真实数据不参与平移（只挪全员 demo=true 的示例库）",
    HOT.rebaseDemo(realDoc, NOW10) === realDoc);
  ok("[55] 宿主 hotScan 先平移再扫描，并回写生效日期",
    /rebaseDemo/.test((hostSrc10.match(/import \{ scanRing[^\n]+/) || [""])[0])
    && /const doc = rebaseDemo\(raw, at\);/.test(hostSrc10)
    && /dataAsOf: doc\.data_as_of \?\? null/.test(hostSrc10));

  /* 2) 故障与空结果区分 */
  ok("[55] 故障不再伪装成 0 条：记失败档数、给错误态与重试入口、不再吞掉异常",
    /let bad = false;/.test(js10) && /catch \(err\) \{\s*bad = true;/.test(js10) && /if \(bad\) H\.fails\+\+;/.test(js10)
    && /function hotErrText\(H\) \{[\s\S]{0,160}H\.fails >= HOT_RINGS\.length/.test(js10)
    && /class="hot-retry"/.test(js10) && /t\.closest\('\.hot-retry'\)\) \{ const H = state\.hot; if \(H\) hotStart\(H\.center\); return; \}/.test(js10)
    && /热点服务暂时不可用，扫描未完成/.test(js10) && /部分范围没取到/.test(js10)
    && !/代理没起：这一档按 0 条处理/.test(js10));

  /* 3) 标题去重：地点交给 place，标题不再重复地点名 */
  const dupTitles = doc10.items.filter((x) => x.title.startsWith(x.place)
    || /^(美院象山校区|浙工大之江学院)/.test(x.title) || x.place.startsWith(x.title));
  ok("[55] 标题去掉地点前缀：22 条里 0 条重复地点（地点统一由 place 元信息给出）",
    dupTitles.length === 0
    && doc10.items.every((x) => x.title && x.title.length >= 4 && !x.title.startsWith(x.place))
    && doc10.items.find((x) => x.id === "h_20261225_gaoji").title === "沿山河集·糕集饼节");

  /* 4) 按四态分组 + 7) 增量渲染 */
  ok("[55] 清单按四态分组：组头带计数，组内由近到远，序号与地图标记同步重排",
    /const HOT_ORDER = \['now', 'today', 'future', 'past'\];/.test(js10)
    && /function hotOrder\(H\) \{/.test(js10)
    && /class="hot-grp" data-ph=/.test(js10)
    && /\.hot-grp-h\{display:flex/.test(css10) && /\.hot-grp-h i\{/.test(css10)
    && /function hotSyncNums\(H\) \{[\s\S]{0,760}\.hk-dot/.test(js10));
  const addBody = (js10.match(/function hotAdd\(H, it\) \{[\s\S]*?\n\}/) || [""])[0];
  const pickBody = (js10.match(/function hotPick\(i\) \{[\s\S]*?\n\}/) || [""])[0];
  ok("[55] 增量渲染：落点只插一行、选中只切类名，不再每次重写整张清单",
    /hotInsertRow\(H, idx\);/.test(addBody) && !/hotRenderList\(H\)/.test(addBody)
    && /insertBefore\(btn, before\)/.test(js10)
    && pickBody.length > 200 && !/hotRenderList\(H\)/.test(pickBody)
    && /\.hk\.on\{/.test(css10) && /classList\.toggle\('on'/.test(pickBody));

  /* 5) 关闭保留结果、重扫保留旧清单、面板内重扫 */
  const closeBody = (js10.match(/function hotClose\(\) \{[\s\S]*?\n\}/) || [""])[0];
  ok("[55] 扫完后 × 只收起不丢结果：标记与清单保留，再点雷达/地图标记原样恢复",
    /if \(H && H\.done\) \{/.test(closeBody) && /H\.closed = true;/.test(closeBody)
    && closeBody.indexOf("hotStop()") > closeBody.indexOf("H.closed = true")
    && /e\.drop\.hidden = !has \|\| !!H\.closed;/.test(js10)
    && /if \(H\.closed\) \{[\s\S]{0,220}H\.closed = false;/.test(js10)
    && /if \(H\.closed\) H\.closed = false;/.test(js10));
  ok("[55] 重扫时旧结果暂留（置灰快照），扫完/首条落点即替换；面板内「重扫」按钮可触发",
    /const keepOld = !!\(prev && prev\.done && prev\.items\.length\);/.test(js10)
    && /list\.classList\.add\('stale'\)/.test(js10)
    && /\.hot-list\.stale\{pointer-events:none;opacity:\.58\}/.test(css10)
    && /if \(box\.classList\.contains\('stale'\)\) \{ box\.classList\.remove\('stale'\); box\.innerHTML = ''; \}/.test(js10)
    && /pb\.textContent = H\.done \? '重扫' : \(H\.paused \? '继续' : '暂停'\)/.test(js10)
    && /if \(H\.done\) \{ hotStart\(H\.center\); return; \}/.test(js10));

  /* 6) 可访问性 */
  ok("[55] 键盘/读屏：雷达按钮 aria-label 随动作同步、Esc 收起面板、计数与 toast 可播报",
    /e\.fab\.setAttribute\('aria-label', label\);/.test(js10)
    && /const hotDropEl = document\.getElementById\('hotDrop'\);\n  if \(hotDropEl && !hotDropEl\.hidden && state\.hot\) \{\n    e\.preventDefault\(\); hotClose\(\); return;/.test(page10)
    && /<span class="sr-only" id="hotLive" aria-live="polite" aria-atomic="true"><\/span>/.test(page10)
    && /<div class="toast" id="toast" role="status" aria-live="polite"><\/div>/.test(page10)
    && /\.sr-only\{position:absolute/.test(css10));

  /* 8) 色弱冗余与字号 */
  ok("[55] 色弱冗余：已过/未来用空心圈、现在/今天实心（图例、标记、组头一致）",
    /\.hot-lg i\.hp-past\{--c:var\(--h-past\);background:transparent;box-shadow:inset 0 0 0 1\.5px var\(--c\)\}/.test(css10)
    && /\.hot-lg i\.hp-future\{--c:var\(--h-future\);background:transparent;box-shadow:inset 0 0 0 1\.5px var\(--c\)\}/.test(css10)
    && /\.hk-mk\.hp-past \.hk-dot,\.hk-mk\.hp-future \.hk-dot\{background:var\(--cbg\);color:var\(--ct\);border-color:var\(--c\)\}/.test(css10));
  ok("[55] 字号上调：图例 11.5px、元信息 11px、示例徽章 11px、角标 10px、组头 11.5px",
    /\.hot-lg\{[^}]*font-size:11\.5px/.test(css10)
    && /\.hk-meta\{[^}]*font-size:11px/.test(css10)
    && /\.hot-demo\{font-size:11px/.test(css10)
    && /\.hf-badge\{[^}]*font-size:10px/.test(css10)
    && /\.hot-grp-h\{[^}]*font-size:11\.5px/.test(css10));
}

console.log("\n[56] 弹窗卡片：半透明玻璃底 + 按事件四态染色，文字用实色保证可读");
{
  const page11 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const css11 = (page11.match(/<style>[\s\S]*?<\/style>/) || [""])[0];
  const tipCss = (css11.match(/\.hk-tip\{[^}]*\}/) || [""])[0];
  const winCss = (css11.match(/\.ai-win\{[^}]*\}/) || [""])[0];
  const nightTip = (css11.match(/body\.theme-night \.hk-tip\{[^}]*\}/) || [""])[0];
  ok("[56] 热点弹窗 .hk-tip 是半透明玻璃卡片：86% 白底回退 + color-mix 混事件色(--c) + 染色描边 + blur",
    /--tc-bg:rgba\(255,255,255,\.86\)/.test(tipCss)
    && /background:var\(--tc-bg\)/.test(tipCss)
    && /background:color-mix\(in srgb, var\(--c\) 15%, rgba\(255,255,255,\.80\)\)/.test(tipCss)
    && /border-color:color-mix\(in srgb, var\(--c\) 34%, rgba\(255,255,255,\.4\)\)/.test(tipCss)
    && /backdrop-filter:blur\(10px\) saturate\(1\.15\)/.test(tipCss)
    && /border-radius:var\(--r-lg\)/.test(tipCss) && /padding:10px 12px 9px/.test(tipCss)
    && /max-width:calc\(100vw - 56px\)/.test(tipCss) && /color:var\(--ink\)/.test(tipCss)
    && !/background:var\(--card\)/.test(tipCss));
  ok("[56] 四态各不相同：颜色来自 .hp-* 的 --c（正在发生绿/今天琥珀/未来蓝/已过橙），尾巴与卡片同色同描边",
    /'<div class="hk-tip hp-' \+ ph \+ \(it\.kind === 'fresh' \? ' fresh' : ''\) \+ '">'/.test(page11)
    && /\.hp-past\{--c:var\(--h-past\);--ct:var\(--h-past-t\);--cbg:var\(--h-past-bg\);--cbd:var\(--h-past-bd\)/.test(css11)
    && /\.hp-now\{--c:var\(--h-now\);--ct:var\(--h-now-t\);--cbg:var\(--h-now-bg\);--cbd:var\(--h-now-bd\)/.test(css11)
    && /\.hp-today\{--c:var\(--h-today\);--ct:var\(--h-today-t\);--cbg:var\(--h-today-bg\);--cbd:var\(--h-today-bd\)/.test(css11)
    && /\.hp-future\{--c:var\(--h-future\);--ct:var\(--h-future-t\);--cbg:var\(--h-future-bg\);--cbd:var\(--h-future-bd\)/.test(css11)
    && /:root\{[\s\S]{0,260}--h-now:#2F6B57/.test(css11) && /--h-today:#A9791C/.test(css11)
    && /--h-future:#3F6390/.test(css11) && /--h-past:#B4643F/.test(css11)
    && /\.hk-tip::after\{[^}]*background:color-mix\(in srgb, var\(--c\) 15%, rgba\(255,255,255,\.80\)\)/.test(css11)
    && /\.hk-tip::after\{[^}]*border-bottom-color:color-mix\(in srgb, var\(--c\) 34%/.test(css11)
    && /\.hk-tip::after\{[^}]*bottom:-6px/.test(css11));
  ok("[56] 极夜蓝主题单独给深色半透明底（热点头部 + 尾巴）",
    /--tc-bg:rgba\(26,38,50,\.84\)/.test(nightTip)
    && /background:color-mix\(in srgb, var\(--c\) 20%, rgba\(26,38,50,\.82\)\)/.test(nightTip)
    && /border-color:color-mix\(in srgb, var\(--c\) 42%, rgba\(26,38,50,\.5\)\)/.test(nightTip)
    && /body\.theme-night \.hk-tip::after\{[^}]*background:color-mix\(in srgb, var\(--c\) 20%, rgba\(26,38,50,\.82\)\)/.test(css11));
  ok("[56] 回答图层弹窗 .ai-win 同套半透明玻璃底（无事件色）；全局清底板规则保留，不出双层边框",
    /background:rgba\(255,255,255,\.86\)/.test(winCss) && /backdrop-filter:blur\(10px\)/.test(winCss)
    && /body\.theme-night \.ai-win\{background:rgba\(26,38,50,\.84\)\}/.test(css11)
    && /\.amap-info-content\{[^}]*background:transparent !important/.test(css11)
    && /\.amap-info-close,\.amap-info-sharp,\.amap-info-sharp-line\{display:none !important\}/.test(css11));
  ok("[56] 卡片内标签用半透明白底融入玻璃卡（夜间 8% 白），st 标签仍用四态色底",
    /\.hk-tip \.tag\{[^}]*background:rgba\(255,255,255,\.55\)/.test(css11)
    && /body\.theme-night \.hk-tip \.tag\{background:rgba\(255,255,255,\.08\)\}/.test(css11)
    && /\.hk-tip \.tag\.st\{border-color:var\(--cbd\);background:var\(--cbg\);color:var\(--ct\)/.test(css11));
}


console.log("\n[57] 美食热点评分排序 + 雷达快照/缓存（2026-12-27）");
{
  const page12 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  ok("[57] 美食热点取真实评分与人均：extensions=all、biz_ext、按评分高→离得近排、每环不足 6 条翻页补",
    /new AMap\.PlaceSearch\(\{ type: '餐饮服务', pageSize: 25, pageIndex: page, extensions: 'all' \}\)/.test(page12)
    && /const biz = poi\.biz_ext \|\| \{\};/.test(page12)
    && /if \(rb !== ra\) return rb - ra;/.test(page12)
    && /if \(seen\.size >= LIMIT \|\| pois\.length < 25 \|\| page >= MAX_PAGES\)/.test(page12)
    && /'含附近美食（高德餐饮 POI · 按评分排）'/.test(page12));
  ok("[57] 评分进清单与弹窗：行内带「分」，弹窗带评分与人均；没有评分字段不补假数",
    /it\.kind === 'food' && Number\(it\.rating\) > 0 \? '<i>' \+ Number\(it\.rating\)\.toFixed\(1\) \+ ' 分<\/i>'/.test(page12)
    && /'评分 ' \+ Number\(it\.rating\)\.toFixed\(1\)/.test(page12)
    && /'人均 ¥' \+ Math\.round\(Number\(it\.cost\)\)/.test(page12));
  ok("[57] 雷达快照：扫完落 sessionStorage，刷新后档位与对话清单回退到快照（锚点 ≤300m 才生效）",
    /const RADAR_SNAP_KEY = 'locus\.radar\.snap\.v1';/.test(page12)
    && /state\.radarSnap = radarSnapLoad\(\);/.test(page12)
    && /H\.idx = HOT_RINGS\.length;\s*radarSnapSave\(H\);/.test(page12)
    && /const H = state\.hot \|\| radarSnapActive\(\);/.test(page12)
    && /const S = radarSnapActive\(\);/.test(page12)
    && /Number\.isFinite\(d\) && d <= 300 \? s : null;/.test(page12));
  ok("[57] 雷达缓存与退避：同中心同档 10 分钟复用，接口失败退避 600ms 重试一次",
    /const RADAR_CACHE_TTL = 10 \* 60 \* 1000;/.test(page12)
    && /const cached = radarCacheGet\(ll, ring\);/.test(page12)
    && /if \(!bad\) radarCacheSet\(ll, ring, items, H\.foodStatus\);/.test(page12)
    && /for \(let attempt = 0; attempt < 2; attempt\+\+\)/.test(page12)
    && /if \(attempt === 0\) await hotSleep\(600\);/.test(page12));
  ok("[57] 锚点对齐时重算档位：hydrateScope 开头调 syncRangeStops，刷新恢复后可选档位不缩成只有本区",
    /async function hydrateScope\(bar, d\) \{\s*\/\* 锚点变了[\s\S]{0,120}syncRangeStops\(\);/.test(page12));
}

console.log("\n[58] 范围题出口校验：带半径不挂 search_web（开放题例外）");
{
  const p58 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const ah58 = readFileSync(new URL("../src/agent-host.mjs", import.meta.url), "utf8");
  ok("[58] 开放背景题判定：品牌/文化/政策算，带地点词（附近/展览/咖啡/公里/营业）算范围题",
    H.isOpenBackgroundAsk("纳爱斯的文化是什么") === true
    && H.isOpenBackgroundAsk("西湖区有什么历史文化") === true
    && H.isOpenBackgroundAsk("附近有什么好吃的") === false
    && H.isOpenBackgroundAsk("3 公里内有什么展览") === false
    && H.isOpenBackgroundAsk("这一带咖啡店几点开门") === false
    && H.isOpenBackgroundAsk("你好") === false);
  ok("[58] 前端题型与宿主同向：地点词优先，先判地点再判开放",
    /if \(LOCUS_PLACE_WORDS\.test\(s\)\) return 'place';\s*\n\s*if \(LOCUS_OPEN_WORDS\.test\(s\)\) return 'open';/.test(p58));
  ok("[58] 带半径且非开放题时摘掉 search_web：工具表、文本恢复白名单、_web_hint、兜底补搜、提示词全关",
    /const ranged = Number\(radiusM\) > 0;/.test(ah58)
    && /const openBg = isOpenBackgroundAsk\(question\);/.test(ah58)
    && /const webScoped = webOn && \(!ranged \|\| openBg\);/.test(ah58)
    && /\.\.\.\(webScoped \? \[WEB_SEARCH_TOOL\] : \[\]\)/.test(ah58)
    && /if \(webScoped\) known\.add\("search_web"\);/.test(ah58)
    && /if \(!webScoped\) return false;/.test(ah58)
    && /webScoped && emptyLocal/.test(ah58)
    && /if \(webScoped && webCalls\.length === 0 &&/.test(ah58)
    && /const webRules = webScoped && needToolsEff/.test(ah58)
    && /const scopeLockRules = ranged && !openBg && needToolsEff/.test(ah58));
  ok("[58] 提示词同步说实话：范围题写明本轮不开放联网检索，开放题保留可联网查官方来源",
    /本轮不开放联网检索/.test(ah58)
    && !/qy_nearby \/ qy_heat 或 search_web 取真实数据/.test(ah58)
    && !/工具与检索都只会给这个圆内的东西/.test(ah58)
    && !/工具与检索都按这个圆执行/.test(ah58)
    && /本轮问的是公开背景类问题，可联网查官方来源/.test(ah58));
}

console.log("\n[59] 扫描时效标注：清单与弹窗标出取数时间（2026-12-27）");
{
  const page13 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  ok("[59] 每条结果带取数时间 at：美食落 at、扫描条目补 at、缓存命中的沿用原取数时刻、快照保留 at",
    /at: Date\.now\(\),/.test(page13)
    && /const gotAt = cached \? \(Number\(cached\.t\) \|\| Date\.now\(\)\) : Date\.now\(\);/.test(page13)
    && /for \(const it of items\) \{ if \(!Number\(it\.at\)\) it\.at = gotAt; \}/.test(page13)
    && /at: it\.at,/.test(page13));
  ok("[59] 清单头部「扫描于 HH:MM（N 分钟前）」+ 弹窗来源行「取于 HH:MM」",
    /id="hotStamp"/.test(page13)
    && /function hotStampText\(H\) \{/.test(page13)
    && /return '扫描于 ' \+ hotFmtHM\.format\(t\)/.test(page13)
    && /it\.at \? ' · 取于 ' \+ hotFmtHM\.format\(it\.at\) : ''/.test(page13)
    && /if \(meta\) meta\.hidden = \(!fn \|\| fn\.hidden\) && \(!st \|\| st\.hidden\);/.test(page13));
}

console.log("\n[60] 来源闸按端口收紧（2026-12-27）");
{
  const proxy60 = readFileSync(new URL("../../tools/llm-proxy.mjs", import.meta.url), "utf8");
  ok("[60] 本机回环按端口白名单放行：默认 4173/8080/8710，LOCUS_ALLOW_PORTS 可扩",
    /process\.env\.LOCUS_ALLOW_PORTS \|\| '4173,8080,8710'/.test(proxy60)
    && /const ALLOW_PORTS = new Set\(/.test(proxy60)
    && /const port = u\.port \|\| \(u\.protocol === 'https:' \? '443' : '80'\);/.test(proxy60)
    && /return ALLOW_PORTS\.has\(port\);/.test(proxy60));
  ok("[60] 端口不在白名单的本机来源被拒；无 Origin 脚本与显式开关不受影响",
    /if \(!\(host === '127\.0\.0\.1' \|\| host === 'localhost' \|\| host === '::1' \|\| host === '\[::1\]'\)\) return false;/.test(proxy60)
    && /if \(!origin\) return true;/.test(proxy60)
    && proxy60.indexOf("ALLOW_PORTS.has(port)") < proxy60.indexOf("function isTrustedOrigin"));
  ok("[60] 启动横幅打出当前放行端口",
    /本机端口 ' \+ \(\[\.\.\.ALLOW_PORTS\]\.join\('\/'\) \|\| '无'\)/.test(proxy60));
}

console.log("\n[61] 范围回答分层 + 回答范围标注 + 抬头范围切换（2026-12-27）");
{
  const page14 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const ah61 = readFileSync(new URL("../src/agent-host.mjs", import.meta.url), "utf8");
  const rrStart = ah61.indexOf("function radarRules(");
  const rr = ah61.slice(rrStart, ah61.indexOf("\n}\n", rrStart) + 3);
  ok("[61] 雷达清单按距离升序排，并要求不压缩：8 条内全列 / 超 8 条列前 8 并报总数",
    /items\.slice\(\)\.sort\(\(a, b\) => \(Number\(a\.km\) \|\| 0\) - \(Number\(b\.km\) \|\| 0\)\)/.test(rr)
    && /8 条以内就全列，超过 8 条时至少列前 8 条并说明范围内总共有几条/.test(rr)
    && /每条带上距离（约 X 公里）/.test(rr));
  ok("[61] 超过 5 公里的条目要点名列出，不许省略；开头点明本次范围，仍不提后台词",
    /const far = sorted\.filter\(\(it\) => Number\(it\.km\) > 5\)\.length;/.test(rr)
    && /5 公里以外的条目是扩大范围后才有的，回答里也要列出来，不要省略/.test(rr)
    && /回答开头用一句话点明本次范围/.test(rr)
    && /正文不提「雷达」「清单」「扫描结果」这些后台词/.test(rr));
  /* 沙箱实测 radarRules：5km 4 条 vs 10km 8 条，排序与 far 段按输入变化 */
  const rrFn = new Function(rr + "; return radarRules;")();
  const items5 = [
    { title: "滨江银泰跨年非遗大赏", kind: "event", km: 0.4, place: "银泰百货" },
    { title: "CAFEEX", kind: "event", km: 3.5, place: "杭州国际博览中心" },
  ];
  const items10 = items5.concat([
    { title: "御苑青辉", kind: "event", km: 6.5, place: "南宋官窑博物馆" },
    { title: "灵境花园", kind: "event", km: 7.2, place: "中国丝绸博物馆" },
  ]);
  const r5 = rrFn({ radiusM: 5000, items: items5, total: 2 });
  const r10 = rrFn({ radiusM: 10000, items: items10, total: 4 });
  ok("[61] radarRules 实测：10km 档含 5km 外提示与 6 条规则，5km 档没有该句；清单按距离排",
    r10.includes("5 公里以外的条目是扩大范围后才有的") && !r5.includes("扩大范围后才有的")
    && r10.includes("当前所选范围（10 公里）") && r5.includes("当前所选范围（5 公里）")
    && r10.indexOf("滨江银泰") < r10.indexOf("CAFEEX") && r10.indexOf("CAFEEX") < r10.indexOf("御苑青辉")
    && r10.includes("4. 只能引用清单里出现的名称与地址"));
  ok("[61] 前端有清单时解除 160 字压缩：typeof 守卫防沙箱 + 逐条列全 + 5km 外点名 + 开头点明范围",
    /【本轮范围清单】已按当前范围（' \+ radiusLabel\(chat\.range\.radius\) \+ '）整理好/.test(page14)
    && /上面第 3 条的「2-3 条要点、160 字」不再适用/.test(page14)
    && /其中 ' \+ far \+ ' 条在 5 公里以外——这是选到这一档才有的/.test(page14)
    && /不要只挑最近的 2-3 条，也不要补充清单外的地点/.test(page14)
    && /typeof radarForChat === 'function' && chat && chat\.range && chat\.range\.radius > 0/.test(page14));
  ok("[61] 回答范围标签：捕获/清洗/文案/渲染独立于来源条，来源条插在标签前面",
    /function cleanAnswerScope\(raw\)/.test(page14)
    && /function captureAnswerScope\(d\)/.test(page14)
    && /function rangeTagText\(scope\)/.test(page14)
    && /function paintAnswerScope\(bd, raw\)/.test(page14)
    && /div\.className = 'ch-msg-scope'/.test(page14)
    && /const scopeTag = bd\.querySelector\('\.ch-msg-scope'\);/.test(page14)
    && /if \(scopeTag\) bd\.insertBefore\(el, scopeTag\); else bd\.appendChild\(el\);/.test(page14)
    && /const hit = RANGE_STOPS\.find\(\(o\) => o\.v === x\.radius\);/.test(page14));
  ok("[61] askLocus 用请求时范围快照 + 响应头 X-Locus-Scope 校正 + 流式结束落标签并写进历史",
    /const answerScope = captureAnswerScope\(chat\.d \|\| state\.curDetail \|\| state\.cur \|\| \{\}\);/.test(page14)
    && /const mr = \/radius:\(\\d\+\)\/\.exec\(hitScope\);/.test(page14)
    && /paintAnswerScope\(bd, answerScope\);\n\s+paintAnswerSources\(bd, sourceMeta\);/.test(page14)
    && /chat\.history\.push\(\{ role: 'assistant', content: fin\.text, sources: sourceMeta, \.\.\.\(answerScope \? \{ scope: answerScope \} : \{\}\) \}\);/.test(page14));
  ok("[61] 范围随历史存档恢复：flushChat/readChatStore 保留 scope，loadChatMessages 重画标签",
    (page14.match(/cleanAnswerScope\(m\.scope\) \? \{ scope: cleanAnswerScope\(m\.scope\) \} : \{\}/g) || []).length >= 2
    && /if \(m\.role === 'assistant' && m\.scope\) paintAnswerScope\(row\.querySelector\('\.bd'\), m\.scope\);/.test(page14));
  ok("[61] 抬头范围切换器：只列雷达已扫档位，选中态按当前半径，无档位且 r=0 时隐藏",
    /rngBtn\.className = 'ch-rng';/.test(page14)
    && /chat\.headRange = rngBtn;/.test(page14)
    && /r\.append\(rngWrap, fresh, x\);/.test(page14)
    && /const stops = RANGE_STOPS\.filter\(\(o\) => o\.v > 0\);/.test(page14)
    && /btn\.hidden = !\(r > 0 \|\| stops\.length > 0\);/.test(page14)
    && /b\.setAttribute\('aria-checked', o\.v === r \? 'true' : 'false'\);/.test(page14)
    && /function toggleHeadRangeMenu\(\)/.test(page14)
    && /function closeHeadRangeMenu\(\)/.test(page14));
  ok("[61] 切范围后旧回答作废：historyForRound 替换不同范围的 assistant，本轮请求按它拼接",
    /function historyForRound\(\)/.test(page14)
    && /if \(sr === r\) return m;/.test(page14)
    && /此前按' \+ oldLab \+ '作答的内容已因范围切换作废；下面按' \+ nowLab \+ '重新回答。/.test(page14)
    && /locusSystemPrompt\(chat\.d \|\| state\.curDetail \|\| state\.cur \|\| \{\}, text\) \}\]\.concat\(historyForRound\(\)\),/.test(page14));
  ok("[61] 选档走同一个 setRange，syncFilt / syncRangeStops 同步抬头；CSS 定义齐全",
    /function applyRangeStop\(v\)/.test(page14)
    && /setRange\(\{ radius: val, kind: 'auto', zoneId: null \}\);/.test(page14)
    && /function syncFilt\(\) \{\n  paintHeadRange\(\);/.test(page14)
    && /paintRangeChips\(chat\.scopeBar\);\n  paintHeadRange\(\);\n\}/.test(page14)
    && /\.ch-rng\{/.test(page14) && /\.ch-rng-mi\{/.test(page14) && /\.ch-msg-scope\{/.test(page14));
}

/* [62] 千舆额度不可用时的兜底：高德 POI 收录计数（显式开关才生效，不开与原行为一致） */
{
  const page15 = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const ah62 = readFileSync(new URL("../src/agent-host.mjs", import.meta.url), "utf8");
  const px62 = readFileSync(new URL("../../tools/llm-proxy.mjs", import.meta.url), "utf8");
  const am0 = createAmapPoi({});
  ok("[62] 兜底模块：没配 Key 不可用且如实 no_key；缺圆心报 bad_param，不给估算",
    am0.available === false
    && (await am0.countNearby({ center: [120, 30], radius: 500 })).reason === "no_key"
    && (await createAmapPoi({ key: "k", jscode: "j" }).countNearby({ radius: 500 })).reason === "bad_param");
  ok("[62] agent-host：千舆额度耗尽熔断 + 片区数量问题走兜底并写明高德 POI 收录口径",
    /amapPoi = null \}\) \{/.test(ah62)
    && /let QY_CREDITS_DEAD_UNTIL = 0;/.test(ah62)
    && /const creditsDead = reason === "credits_exhausted"/.test(ah62)
    && /if \(name === "qy_nearby" && qyFallbackOn && \(creditsDead \|\| qyDead\)\)/.test(ah62)
    && /const fb = await amapPoi\.countNearby\(\{/.test(ah62)
    && /provider: "高德地图POI收录"/.test(ah62)
    && /高德地图 POI 收录口径/.test(ah62)
    && /不要说成「千舆实测」/.test(ah62));
  ok("[62] 额度类后台措辞不外泄：credits 分支不改写原文，guardAnswer 兜底替换「额度用完/余额不足」",
    /detail: creditsDead \? "这项实测数据此刻取不到" :/.test(ah62)
    && /这类统计此刻取不到/.test(ah62)
    && (() => { const r = H.guardAnswer("这次片区实测的服务额度用完了，暂时查不到。", false, {}); return !/额度|余额/.test(r.text) && /这类统计此刻取不到/.test(r.text); })());
  ok("[62] 兜底失败答案带口径；llm-proxy 仅在 LOCUS_AMAP_FALLBACK=1 且有两把 Key 时才启用",
    /it\.provider === "高德地图POI收录" \? "（高德地图 POI 收录口径）"/.test(ah62)
    && /process\.env\.LOCUS_AMAP_FALLBACK === '1' && process\.env\.AMAP_JS_KEY && process\.env\.AMAP_JS_CODE/.test(px62)
    && /amapPoi,\n  \}\);/.test(px62));
  ok("[62] 来源条不再把兜底数据叫「高德实测」",
    /高德数据 ' \+ measuredN/.test(page15) && !/高德实测 ' \+ measuredN/.test(page15));
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exitCode = 1;
