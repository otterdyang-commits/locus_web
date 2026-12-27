#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { load } from "./store.mjs";
import {
  resolvePlace,
  searchVenues,
  getVenueDetail,
  getOpeningInfo,
  searchEvents,
  getScopeSummary,
  CATEGORY_LABEL,
} from "./tools.mjs";
import { searchAcademics, getAcademicDetail, loadAcademic, ACADEMIC_KIND_LABEL } from "./academic.mjs";
import {
  searchContext,
  getContextEntity,
  getContextRelations,
  getOfficePath,
  getContextCoverage,
  contextAvailable,
  loadContext,
  STATUS as CONTEXT_STATUS,
  CONTRACT as CONTEXT_CONTRACT,
  PROVIDER_ID as CONTEXT_PROVIDER,
  MAX_HOPS as CONTEXT_MAX_HOPS,
} from "./context.mjs";

/* 作用域参数：由宿主按"用户在地图上选中的区域"注入，模型不参与决定。
   留空 = 不限范围（全库模式），保持直连调试与未选区域时的旧行为。 */
const SCOPE_ARG = z
  .string()
  .optional()
  .describe(
    "作用域 id（如 z_yuquan / 浙江大学玉泉校区）。由系统按用户选中的区域自动注入，模型不要自行填写或猜测。留空表示不限范围。",
  );

const CAMPUS_ENUM = z.enum([
  "yuquan",
  "zijingang",
  "xixi",
  "huajiachi",
  "zhijiang",
  "haining",
  "zhoushan",
  "off_campus",
]);

/* 类别枚举从 tools.mjs 派生，不在这里再抄一份 ——
   抄一份的后果是加了新类型忘了改这里，工具会把合法值拒掉。 */
const CATEGORY_ENUM = z.enum(Object.keys(CATEGORY_LABEL));

/* ── 输出契约 ──────────────────────────────────────────────
   两套输出形状，都声明 outputSchema 并返回 structuredContent：
     legacy-0.1   既有四表/学术工具（给人读的业务载荷）
     context-0.1  place-context（状态 + 主张 + 证据 + 来源 + 分页）
   声明 schema 不是为了好看：MCP 客户端会据此拒绝不合规结果，
   比"字段悄悄消失、模型照着空对象编"要安全得多。 */
const LEGACY_OUT = z
  .object({
    contract_version: z.literal("legacy-0.1"),
    data_as_of: z.string(),
  })
  .passthrough();

const ACADEMIC_OUT = z
  .object({
    available: z.boolean(),
    data_as_of: z.string().nullable(),
  })
  .passthrough();

const CONTEXT_OUT = z
  .object({
    contract_version: z.literal(CONTEXT_CONTRACT),
    provider_id: z.literal(CONTEXT_PROVIDER),
    resource_id: z.string(),
    scope_id: z.string(),
    revision: z.string(),
    knowledge_revision: z.string(),
    data_as_of: z.string().nullable(),
    status: z.enum(CONTEXT_STATUS),
    query: z.record(z.any()),
    payload: z.any().nullable(),
    claims: z.array(z.any()),
    evidence: z.array(z.any()),
    sources: z.array(z.any()),
    limitations: z.array(z.string()),
    coverage: z.object({
      whole_campus_completeness: z.number().nullable(),
      open_gap_ids: z.array(z.string()),
    }),
    pagination: z.any().nullable(),
    provenance: z.any().nullable(),
  })
  .passthrough();

const server = new McpServer({
  name: "zju-yuquan",
  version: "0.2.0",
});

/* text 保留 JSON，是为了兼容现有宿主（agent-host 解析 text）与直连调试；
   structuredContent 给按 schema 校验的客户端（Locus 连接器要求）。 */
const toResult = (payload) => ({
  content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  structuredContent: payload,
});

const register = (name, meta, handler) => {
  const withOut = { ...meta, outputSchema: meta.outputSchema ?? LEGACY_OUT };
  const wrapped = async (args) => toResult(await handler(args ?? {}));
  if (typeof server.registerTool === "function") {
    server.registerTool(name, withOut, wrapped);
  } else {
    server.tool(name, withOut.description, withOut.inputSchema, wrapped);
  }
};

register(
  "resolve_place",
  {
    title: "地点名解析（对齐入口）",
    description:
      "把用户口语化的地点名（如「永谦」「教三」「曹光彪楼」）解析为场地库中的实体 id。凡是要在回答里指定某个楼/场馆，先调它拿 id，再用 id 查详情或开放信息。找不到时必须如实说没收录，不要猜。",
    inputSchema: {
      name: z.string().min(1).describe("地点名，可为简称或全称"),
      scope: SCOPE_ARG,
    },
    annotations: { readOnlyHint: true },
  },
  resolvePlace,
);

register(
  "search_venues",
  {
    title: "检索场地",
    description:
      "按关键字、校区、类型检索场馆/教学楼/体育设施。用户问「玉泉有哪些能办活动的场地」「哪里能自习/练琴/开会」时用。返回的 matched_on 说明关键词命中的是哪个字段。",
    inputSchema: {
      query: z
        .string()
        .optional()
        .describe("关键字，可匹配名称、别名、标签、类型、房间名、楼层功能、设施、简介与地址"),
      campus: CAMPUS_ENUM.optional().describe("校区代码，玉泉为 yuquan"),
      category: CATEGORY_ENUM.optional(),
      limit: z.number().int().min(1).max(50).optional(),
      scope: SCOPE_ARG,
    },
    annotations: { readOnlyHint: true },
  },
  searchVenues,
);

register(
  "get_venue_detail",
  {
    title: "场地详情",
    description:
      "按 id 取场地完整档案：地址、楼层功能、容量、坐标状态、所属单位、来源链接。若条目带 knowledge 层，还会返回 narrative（这是什么）、practical（费用/设施/规矩/避坑）、history（沿革）、lore（轶事）、user_priorities（大家最关心什么）、open_questions（未核实项）。用户问「这楼什么来头」「有什么规矩」时据此回答；history 里标 inferred 的内容要说明是推测。坐标未落库时 coord_status 为 pending，不得据此给导航。",
    inputSchema: {
      id: z.string().min(1).describe("场地 id，如 v_yq_yongqian"),
      scope: SCOPE_ARG,
    },
    annotations: { readOnlyHint: true },
  },
  getVenueDetail,
);

register(
  "get_opening_info",
  {
    title: "开放情况与当日活动",
    description:
      "回答「现在能不能进」「今天开不开」「几点到几点」。注意四种 mode：always_open 有固定时段、reservation 需预约、seasonal 分季节、scheduled 无固定时段只在有活动时开。返回里 is_today/status/hours_detail 直接用，不要自行改写时段。",
    inputSchema: {
      id: z.string().min(1),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("目标日期 YYYY-MM-DD，默认今天"),
      scope: SCOPE_ARG,
    },
    annotations: { readOnlyHint: true },
  },
  getOpeningInfo,
);

register(
  "search_events",
  {
    title: "检索活动",
    description:
      "按时间窗/校区/关键词/主办方检索活动。不传日期时默认「今天起 7 天」。返回含 data_as_of（数据覆盖截止日，用于说明覆盖区间，不需要每条回答都复述）；count 为 0 时说明未收录，不要编造活动。",
    inputSchema: {
      campus: CAMPUS_ENUM.optional(),
      date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      date_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      keyword: z
        .string()
        .optional()
        .describe("关键字，匹配标题、标签、地点原文与主办单位名（可直接传「数学学院」）"),
      org: z.string().optional().describe("主办方 id 或简称，如 o_opt / 光电学院"),
      only_public: z.boolean().optional().describe("默认 true，只返回可公开参与的活动"),
      include_past: z.boolean().optional().describe("默认 false，不返回已结束的"),
      limit: z.number().int().min(1).max(50).optional(),
      scope: SCOPE_ARG,
    },
    annotations: { readOnlyHint: true },
  },
  searchEvents,
);

register(
  "get_scope_summary",
  {
    title: "作用域能力清单",
    description:
      "返回当前作用域内**已收录的全部点位**（场地/教学楼/体育设施）、活动覆盖区间与相关单位。用途有两个：① 回答「你能查什么」「这里有哪些点位」；② 用户问到范围外的东西时，先用它说明边界，而不是猜。",
    inputSchema: {
      scope: SCOPE_ARG,
      include_events: z.boolean().optional().describe("是否返回活动明细，默认 false 只给统计"),
      include_orgs: z.boolean().optional().describe("是否返回单位清单，默认 true"),
    },
    annotations: { readOnlyHint: true },
  },
  getScopeSummary,
);

const ACADEMIC_KIND_ENUM = z.enum(["all", "person", "organization", "paper", "achievement", "qa_cards"]);

register(
  "search_academics",
  {
    title: "检索学者与学术成果",
    description:
      `检索玉泉校区已收录的教师、学院/研究组、论文、奖项与现成问答卡（类别：${Object.values(ACADEMIC_KIND_LABEL).join("/")}）。` +
      "用户问「有哪些做 X 的老师」「某人研究什么」「某人拿了什么奖」「这篇论文他是第几作者」时用。" +
      "**这是首批精选样本（10 教师 / 8 论文），不是全量**：查某个人的论文、奖项归属时优先用 get_context_relations（谓词 author_of，" +
      "place-context 覆盖 900+ 人），本工具适合查核实状态、问答卡与研究方向概括。" +
      "返回带 matched_on（命中的字段）与 data_as_of。本批为公开来源首批样本，不是全量普查——" +
      "匹配数为 0 只说“没查到”，**不得据此说该校没有此人或此方向**；正文不要提“本批/样本/收录”。" +
      "涉及奖项、作者角色、在岗情况时，先检索拿到 id，再用 get_academic_detail 看核实状态与来源。",
    inputSchema: {
      query: z.string().min(1).describe("关键词：姓名、英文名、研究方向、学院名、论文标题、DOI、奖项名或自然语言问题"),
      kind: ACADEMIC_KIND_ENUM.optional().describe("限定类别，默认 all"),
      limit: z.number().int().min(1).max(20).optional(),
    },
    outputSchema: ACADEMIC_OUT,
    annotations: { readOnlyHint: true },
  },
  searchAcademics,
);

register(
  "get_academic_detail",
  {
    title: "学术记录详情与证据链",
    description:
      "按 id 取教师/论文/奖项/学院/问答卡的完整记录，并给出 provenance：每个字段 → 证据(claim_type) → 来源(URL、抓取日期、发布日、访问状态、来源自身限制)。" +
      "硬规则：① claim_type=source_fact 是来源直述，editorial_summary 是本批整理者的概括，引用时须区分；" +
      "② 教师工作地址不等于实时在场、有接待权限或可预约；③ 论文作者角色不等于全部作者或实验地点；" +
      "④ 奖项分 government_register_verified（政府目录核实）与 author_homepage_reported_pending_organizer_confirmation（仅作者主页自报，不得称已核验，荣誉提名不得写成最佳论文主奖）；" +
      "⑤ 来源与核实状态字段只供你判断可信度与措辞轻重，正文不要写来源、日期、抓取日或是否核验。",
    inputSchema: {
      id: z.string().min(1).describe("记录 id，如 ap_zhao / pub_robot2021 / aa_zhao_nat / aq_11"),
    },
    outputSchema: ACADEMIC_OUT,
    annotations: { readOnlyHint: true },
  },
  getAcademicDetail,
);

/* ── place-context 工具 ────────────────────────────────────
   与上面 8 个工具的差别不是"更新的版本"，而是**语义更细**：
   返回 status（partial/empty/unknown/conflict/blocked/failed 等）、
   每条主张的时间语义、以及 claim→evidence→source 的可回溯链。
   接口只读；缺什么就说什么，不补。 */
const CTX_KIND_ENUM = z.enum([
  "person",
  "place",
  "organization",
  "work",
  "event",
  "recognition",
  "rule",
  "service",
  "scope",
]);

const BYTES_ARG = z
  .number()
  .int()
  .min(1024)
  .max(64000)
  .optional()
  .describe("单次返回的字节预算，默认 24000（连接器默认上限 32768）。超出时按条目边界分页，不截断 JSON。");

const CURSOR_ARG = z
  .string()
  .optional()
  .describe("上一页返回的 pagination.cursor。必须沿用同一查询参数；换了查询/scope/修订会返回 status=conflict。");

register(
  "search_context",
  {
    title: "检索地方情境对象（带状态）",
    description:
      "在 place-context 快照里检索实体：人物、场所/房间、机构、成果、活动、荣誉、规则、服务。" +
      "用户问到「这里有谁/这楼是什么/有哪些老树/访客网络怎么用」这类问题，先用它定位 id，再用 get_context_entity 取证据。" +
      "返回 status：partial=有命中但覆盖不完整、empty=本批未收录（**不等于现实中不存在**）。" +
      "长问句请传关键词（如「磁定位」而不是整句），工具会做模糊与短语兜底。",
    inputSchema: {
      query: z.string().min(2).describe("关键词：名称、别名、地址片段、研究主题、设施名"),
      kinds: z.array(CTX_KIND_ENUM).optional().describe("限定实体类型，默认不限"),
      limit: z.number().int().min(1).max(50).optional(),
      cursor: CURSOR_ARG,
      max_bytes: BYTES_ARG,
      scope: SCOPE_ARG,
    },
    outputSchema: CONTEXT_OUT,
    annotations: { readOnlyHint: true },
  },
  searchContext,
);

register(
  "get_context_entity",
  {
    title: "实体详情 + 主张 + 证据链",
    description:
      "按 id 取实体的全部主张（attributes 属性 / relations 关系），每条带 temporal（current_window / historical / undated_source_statement 等）与 evidence_ids；" +
      "顶层同时返回 evidence 与 sources，用于回答「这句话凭什么这么说、什么时候、有没有限制」。" +
      "硬规则：historical 只能当历史引用；undated 不能推定今天仍成立；legacy.* 是继承旧资料、未重新核实。" +
      "返回可能分页（pagination.has_more），续页用 pagination.cursor，不要因为一页没看完就说没有。",
    inputSchema: {
      id: z.string().min(1).describe("实体 id，如 p_643f6e59b090ee312516 / v_yq_library / room_744b006eefccc3a26df3"),
      cursor: CURSOR_ARG,
      max_bytes: BYTES_ARG,
      scope: SCOPE_ARG,
    },
    outputSchema: CONTEXT_OUT,
    annotations: { readOnlyHint: true },
  },
  getContextEntity,
);

register(
  "get_context_relations",
  {
    title: "关系路径（≤2 跳，逐边证据）",
    description:
      `按对象 id 查关系路径，支持 1~${CONTEXT_MAX_HOPS} 跳，方向 out/in/both，可按 predicate 过滤（如 published_office_at / part_of / author_of / concerns_place / subject_to_rule）。` +
      "每条边带 claim_id、qualifiers、temporal 与 evidence_ids。" +
      "注意：超过 2 跳会返回 failed 并说明要拆分查询，不做无限遍历；结果按字节预算分页。" +
      "没有任何路径时返回 unknown——是本批未收录，不能说成现实中无关。",
    inputSchema: {
      id: z.string().min(1),
      predicate: z.string().optional().describe("关系类型，如 part_of"),
      direction: z.enum(["out", "in", "both"]).optional().describe("默认 both"),
      hops: z.number().int().min(1).max(CONTEXT_MAX_HOPS).optional().describe(`默认 1，最大 ${CONTEXT_MAX_HOPS}`),
      max_nodes: z.number().int().min(1).max(60).optional(),
      cursor: CURSOR_ARG,
      max_bytes: BYTES_ARG,
      scope: SCOPE_ARG,
    },
    outputSchema: CONTEXT_OUT,
    annotations: { readOnlyHint: true },
  },
  getContextRelations,
);

register(
  "get_office_path",
  {
    title: "公开办公室路径（人物→房间→楼宇→校区）",
    description:
      "回答「某位老师的办公室在哪里」，返回固定三段路径：published_office_at（人物→房间）→ part_of（房间→楼宇）→ mapped_in_scope（楼宇→玉泉），" +
      "每段带证据与 temporal，并给出 path_complete / break_reason / unresolved_reason。" +
      "硬规则：① 同名不自动合并，出现 disambiguation.needed 时必须分别列出或带 organization_id 再查；" +
      "② 公开工作地址 ≠ 此刻在场 ≠ 可接待 ≠ 可进楼，后三项在返回里恒为 null，不得自行补；" +
      "③ 地址在别的校区（如西溪）要原样保留，不能改写成玉泉；" +
      "④ path_complete=false 时只能给地址原文，不能编门牌到校区的链路。",
    inputSchema: {
      name: z.string().optional().describe("姓名，如 王平"),
      id: z.string().optional().describe("已知人物实体 id 时优先用它"),
      organization_id: z
        .string()
        .optional()
        .describe("单位 id（如 o_cse），用于同名消歧；不要用单位地址代替个人办公室"),
      scope: SCOPE_ARG,
    },
    outputSchema: CONTEXT_OUT,
    annotations: { readOnlyHint: true },
  },
  getOfficePath,
);

register(
  "get_context_coverage",
  {
    title: "本批覆盖范围与已知缺口",
    description:
      "返回八领域覆盖矩阵、open_gaps（明确不知道的部分）、conflicts（冲突保留记录）与 not_claimed。" +
      "用途：回答「你能查到什么程度」「这个数据全不全」，或在给不出答案时准确说明缺什么。" +
      "whole_campus_completeness 恒为 null——没有全校完整度百分比，不要编一个。",
    inputSchema: {},
    outputSchema: CONTEXT_OUT,
    annotations: { readOnlyHint: true },
  },
  getContextCoverage,
);

const data = load();process.stderr.write(
  `[locus-mcp] 已加载 zone ${data.zones.length} / venue ${data.venues.length} / event ${data.events.length} / org ${data.orgs.length}，data_as_of=${data.dataAsOf}\n`,
);
const acad = loadAcademic();
process.stderr.write(
  acad
    ? `[locus-mcp] 学术扩展 ${acad.extension_id}：教师 ${acad.counts.people} / 单位 ${acad.counts.organizations} / 论文 ${acad.counts.papers} / 奖项 ${acad.counts.achievements} / 问答卡 ${acad.counts.qa_cards}，data_as_of=${acad.data_as_of}\n`
    : "[locus-mcp] 学术扩展未导入（data/academic.json 不存在），学术类问题将查不到\n",
);
if (contextAvailable()) {
  const c = loadContext();
  process.stderr.write(
    `[locus-mcp] place-context ${c.meta.knowledge_revision}：实体 ${c.meta.counts.entities} / 主张 ${c.meta.counts.claims} / 证据 ${c.meta.counts.evidence} / 来源 ${c.meta.counts.sources}，as_of=${c.meta.data_as_of}\n`,
  );
} else {
  process.stderr.write(
    "[locus-mcp] place-context 未导入（data/place-context/meta.json 不存在），5 个 context 工具将返回 failed\n",
  );
}

await server.connect(new StdioServerTransport());
process.stderr.write("[locus-mcp] stdio 已就绪\n");
