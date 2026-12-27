import {
  load,
  resolveVenue,
  findVenue,
  findOrg,
  campusLabel,
  resolveZone,
  zoneScopeOf,
} from "./store.mjs";

const TZ = "Asia/Shanghai";

function nowParts() {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date()).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00+08:00`);
  d.setUTCDate(d.getUTCDate() + days);
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
}

function toDay(iso) {
  return String(iso ?? "").slice(0, 10);
}

function envelope(extra) {
  /* contract_version 是给客户端做契约分派的：legacy 载荷没有逐条证据，
     不能按 place-context 的信封去校验，否则会被当成"结果不合法"。 */
  return { contract_version: "legacy-0.1", data_as_of: load().dataAsOf, ...extra };
}

/* ---------- 作用域（scope） ----------
   scope 由宿主机按"用户选中的区域"注入，**不由模型决定**。
   传 null / "all" 视为不限范围，保持直连调试与"未选区域"时的既有行为。 */

function scopeContext(scope) {
  const raw =
    typeof scope === "string"
      ? scope.trim()
      : scope && typeof scope === "object"
        ? String(scope.zone_id ?? scope.id ?? scope.name ?? "").trim()
        : "";

  if (!raw || raw === "all" || raw === "none") return { active: false };

  const r = resolveZone(raw);
  if (!r.matched) {
    return {
      active: true,
      error: "unknown_scope",
      raw,
      candidates: r.candidates.map((z) => ({ id: z.id, name: z.name })),
    };
  }
  const sc = zoneScopeOf(r.zone.id);
  return {
    active: true,
    zone: r.zone,
    venueIds: sc?.venueIds ?? new Set(),
    campuses: sc?.campuses ?? new Set(),
  };
}

function scopeBrief(zone) {
  if (!zone) return null;
  const sc = zoneScopeOf(zone.id);
  return {
    id: zone.id,
    name: zone.name,
    campus: zone.campus,
    parent_id: zone.parent_id,
    in_scope_venues: sc?.venueIds.size ?? 0,
  };
}

/* 越界统一出口：给模型一句能照着说的实话，而不是让它自己猜边界在哪。
   注意这里不带"附近还有别的"这类诱导，避免它把范围外的地点拿来凑答案。 */
function outOfScope(ctx, extra = {}) {
  if (ctx.error === "unknown_scope") {
    return envelope({
      out_of_scope: true,
      error: "unknown_scope",
      scope_raw: ctx.raw,
      known_scopes: ctx.candidates?.length
        ? ctx.candidates
        : load().zones.map((z) => ({ id: z.id, name: z.name })),
      hint: `作用域「${ctx.raw}」不在已知区域列表里，无法确定可回答范围。请向用户确认他选中的是哪片区域，可选值见 known_scopes。`,
      ...extra,
    });
  }
  const brief = scopeBrief(ctx.zone);
  const names = load()
    .venues.filter((v) => ctx.venueIds.has(v.id))
    .map((v) => v.name);
  return envelope({
    out_of_scope: true,
    scope: brief,
    in_scope_venues: names,
    hint:
      `该请求不在当前作用域「${brief?.name ?? "未知"}」内。` +
      `本作用域只收录 ${names.length} 个点位（见 in_scope_venues）。` +
      `要明确告诉用户「这不在我现在的范围内」，不要猜测，也不要用作用域外的地点凑答案。`,
    ...extra,
  });
}

function venueInScope(ctx, id) {
  if (!ctx.active) return true;
  return ctx.venueIds.has(id);
}

function eventInScope(ctx, e) {
  if (!ctx.active) return true;
  if (ctx.campuses.has(e.campus)) return true;
  return Boolean(e.venue_id && ctx.venueIds.has(e.venue_id));
}

/* 类别枚举。分六组对应《采集标准》§5 的六张类型卡：
   校园 / 商业综合体 / 交通枢纽 / 景区 / 文化场馆 / 街区。
   新增类型要同时改这里和 docs/PLACE-KNOWLEDGE-SPEC.md §4.1——
   采集方按文档产出，代码按枚举收货，两边不一致就会被入库校验拦住。 */
export const CATEGORY_LABEL = {
  // 校园
  activity_center: "活动中心",
  library: "图书馆",
  gym: "体育馆",
  sports_field: "体育场",
  pool: "游泳池",
  teaching_building: "教学楼",
  college_building: "学院楼",
  science_hall: "科学馆",
  canteen: "食堂",
  gate: "校门",
  /* 玉泉补充批次（2026-12-01）新增 4 类。
     起因：31 个补充场所里有一半是"实验楼 / 办公楼 / 服务窗口 / 医疗点"，
     硬塞进 college_building 或 retail 会让「有哪些实验楼」这类提问答偏——
     类别不只是标签，它同时是检索维度。 */
  research_building: "科研楼",
  office_building: "办公楼",
  service_point: "服务点",
  medical: "医疗点",
  // 商业综合体
  mall: "购物中心",
  retail: "商铺",
  market: "市场",
  food_court: "美食广场",
  // 交通枢纽
  station: "车站",
  metro_station: "地铁站",
  airport: "机场",
  // 景区 / 公园
  scenic: "景区",
  park: "公园",
  // 文化场馆
  museum: "博物馆",
  gallery: "美术馆",
  theater: "剧院",
  exhibition: "展览空间",
  // 街区 / 公共空间
  street: "街区",
  plaza: "广场",
  community: "社区",
};

export const ACCESS_MODE_LABEL = {
  always_open: "固定时段",
  reservation: "需预约",
  seasonal: "分季节",
  scheduled: "按活动排期",
  unknown: "未知",
};

function briefVenue(v) {
  if (!v) return null;
  return {
    id: v.id,
    name: v.name,
    campus: v.campus,
    campus_label: campusLabel(v.campus),
    category: v.category,
    category_label: CATEGORY_LABEL[v.category] ?? v.category,
    access_mode: v.access?.mode ?? null,
    access_mode_label: ACCESS_MODE_LABEL[v.access?.mode] ?? null,
    amap_search_hint: v.amap_search_hint,
    coord_status: v.coord_status,
  };
}

function briefEvent(e, { past = false } = {}) {
  const org = findOrg(e.organizer_org_id);
  const venue = e.venue_id ? findVenue(e.venue_id) : null;
  return {
    id: e.id,
    title: e.title,
    start_at: e.start_at,
    end_at: e.end_at,
    time_precision: e.time_precision,
    campus: e.campus,
    campus_label: campusLabel(e.campus),
    organizer: org?.short_name ?? null,
    venue: venue?.name ?? null,
    venue_id: e.venue_id,
    venue_name_raw: e.venue_name_raw,
    public: e.public,
    tags: e.tags,
    source: e.source,
    note: e.note,
    past,
  };
}

/* ---------- 1. resolve_place ---------- */
export function resolvePlace({ name, scope = null } = {}) {
  const ctx = scopeContext(scope);
  if (ctx.error) return outOfScope(ctx, { query: { name } });

  const r = resolveVenue(name);
  const keepInScope = (v) => v && venueInScope(ctx, v.id);

  if (!r.matched) {
    const cands = r.candidates.map(briefVenue).filter((v) => v && keepInScope(v));
    return envelope({
      query: { name, scope: scopeBrief(ctx.zone) },
      matched: false,
      confidence: r.confidence,
      venue: null,
      candidates: cands,
      note:
        r.confidence === "none"
          ? ctx.active
            ? `当前作用域「${ctx.zone.name}」内未收录该地点。这不代表它不存在，也不代表它在别处；不要猜它在哪，直接告诉用户范围内没有。`
            : "地名库未收录该地点，不代表该地点不存在；不要臆断它属于哪个校区。"
          : "仅找到近似候选，置信度不足，请向用户确认后再使用。",
    });
  }

  /* 命中了，但在范围外——这是本功能的核心拒绝路径，必须明确说"不在范围内"，
     而不是含糊地当成"未收录"，否则模型会继续拿别处的信息凑。 */
  if (!keepInScope(r.venue)) {
    return outOfScope(ctx, {
      query: { name },
      matched: false,
      resolved_but_out_of_scope: briefVenue(r.venue),
    });
  }

  return envelope({
    query: { name, scope: scopeBrief(ctx.zone) },
    matched: true,
    confidence: r.confidence,
    venue: briefVenue(r.venue),
    candidates: r.candidates.filter(Boolean).map(briefVenue).filter(keepInScope),
  });
}

/* ---------- 2. search_venues ---------- */

/* 关键词能命中哪些字段。
   这份清单是《采集标准》§1 铁律 5「检索可达」的落地版本：文档里写什么能被搜到，
   就是这里列出来的东西，两边必须一致，否则采集方会交出"看起来完整、实际搜不到"的数据。
   刻意排除 rules / pitfalls：它们是否定式表述（"禁止饮食"），把"饮食"搜成图书馆是噪音。 */
const VENUE_SEARCH_FIELDS = [
  ["name", (v) => v.name],
  ["aliases", (v) => (v.aliases ?? []).join(" ")],
  ["category", (v) => `${v.category ?? ""} ${CATEGORY_LABEL[v.category] ?? ""}`],
  ["tags", (v) => (v.tags ?? []).join(" ")],
  ["rooms", (v) => (v.rooms ?? []).map((r) => (typeof r === "string" ? r : r?.name)).filter(Boolean).join(" ")],
  ["floors", (v) => (v.floors ?? []).flatMap((f) => f?.functions ?? []).join(" ")],
  ["practical", (v) => {
    const p = v.practical;
    if (!p) return "";
    return [p.cost, p.parking, ...(p.facilities ?? []), ...(p.good_for ?? [])].filter(Boolean).join(" ");
  }],
  ["narrative", (v) => [v.narrative, v.significance].filter(Boolean).join(" ")],
  ["history", (v) => (v.history ?? []).map((h) => h?.event).filter(Boolean).join(" ")],
  ["address", (v) => v.address],
];

/** 逐字段匹配，返回第一个命中的字段名（用于告诉模型"为什么搜到它"） */
function matchVenueField(v, q) {
  for (const [field, read] of VENUE_SEARCH_FIELDS) {
    const text = String(read(v) ?? "").toLowerCase();
    if (text && text.includes(q)) return field;
  }
  return null;
}

/* 查询分词：模型经常把一个概念写成多个词（"琴房 钢琴"、"自习 插座"），
   整串去 match 一定落空——实测就出现过「哪里能练琴」被拼成"琴房 钢琴"后返回 0 条。
   策略是"先整串、再分词"，分词命中即算：宁可召回多一点，也不要让用户以为这里没有。 */
function queryTokens(q) {
  return q
    .split(/[\s,，、;；/|+]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

function matchVenueAny(v, q, tokens) {
  const direct = matchVenueField(v, q);
  if (direct) return direct;
  for (const t of tokens) {
    const f = matchVenueField(v, t);
    if (f) return f;
  }
  return null;
}

export function searchVenues({ query = "", campus = null, category = null, limit = 10, scope = null } = {}) {
  const ctx = scopeContext(scope);
  if (ctx.error) return outOfScope(ctx, { query: { query } });

  const { venues } = load();
  const q = String(query ?? "").trim().toLowerCase();
  const tokens = queryTokens(q);
  const campusConflict = Boolean(ctx.active && campus && !ctx.campuses.has(campus));
  const matchedOn = new Map();

  let hits = venues.filter((v) => {
    if (!venueInScope(ctx, v.id)) return false;
    if (campus && v.campus !== campus) return false;
    if (category && v.category !== category) return false;
    if (!q) return true;
    const field = matchVenueAny(v, q, tokens);
    if (!field) return false;
    matchedOn.set(v.id, field);
    return true;
  });

  hits = hits.slice(0, Math.max(1, Math.min(50, limit)));

  const inScopeTotal = ctx.active
    ? venues.filter((v) => ctx.venueIds.has(v.id)).length
    : venues.length;

  return envelope({
    query: { query, campus, category, limit, scope: scopeBrief(ctx.zone) },
    count: hits.length,
    in_scope_total: inScopeTotal,
    items: hits.map((v) => ({
      ...briefVenue(v),
      access_mode: v.access?.mode ?? null,
      tags: v.tags ?? [],
      /* 只有走关键词检索时才有值：告诉模型这个词命中的是名字、标签还是楼层功能，
         它才能答"琴房在三楼"而不是含糊地说"应该在这"。 */
      matched_on: q ? matchedOn.get(v.id) ?? null : null,
    })),
    note:
      campusConflict
        ? `指定的校区「${campusLabel(campus)}」不在当前作用域「${ctx.zone.name}」内，两者冲突，因此结果为空。应使用作用域内的 campus，或先切到对应区域。`
        : hits.length === 0
          ? ctx.active
            ? `当前作用域「${ctx.zone.name}」内未检索到符合条件的场地（范围内共 ${inScopeTotal} 个点位）。不要把作用域外的场地说成范围内的。`
            : "未检索到符合条件的场地；本库只覆盖玉泉校区部分场地，不代表不存在。"
          : undefined,
  });
}

/* ---------- 3. get_venue_detail ---------- */
export function getVenueDetail({ id, scope = null } = {}) {
  const ctx = scopeContext(scope);
  if (ctx.error) return outOfScope(ctx, { query: { id } });

  const v = findVenue(id);
  if (!v) {
    return envelope({
      query: { id, scope: scopeBrief(ctx.zone) },
      found: false,
      note: "该 id 不在场地库中。请先用 resolve_place 或 search_venues 取得合法 id。",
    });
  }
  if (!venueInScope(ctx, v.id)) {
    return outOfScope(ctx, { query: { id }, found: false, venue_name: v.name });
  }
  const orgs = load().orgs.filter((o) => o.building_venue_id === v.id);
  return envelope({
    query: { id, scope: scopeBrief(ctx.zone) },
    found: true,
    venue: {
      ...v,
      /* coord_status=pending 的定义就是"还没有可信坐标"。但库里可能残留上一次
         近似坐标（研究快照批量补 pending 时尤其常见），模型看到 lng/lat 就会拿来
         算距离、给导航——那正是标准 §4 要求"未核实的坐标不用于计算距离"要防的事。
         所以在输出层直接置空，让"没有"这件事在数据上成立，而不是靠提示词自觉。 */
      coord: v.coord_status === "pending" ? null : v.coord,
      campus_label: campusLabel(v.campus),
      coords_ready: v.coord_status === "verified" || v.coord_status === "approx",
    },
    host_orgs: orgs.map((o) => ({ id: o.id, name: o.short_name })),
  });
}

/* ---------- 4. get_opening_info ---------- */
export function getOpeningInfo({ id, date = null, scope = null } = {}) {
  const ctx = scopeContext(scope);
  if (ctx.error) return outOfScope(ctx, { query: { id, date } });

  const v = findVenue(id);
  if (!v) {
    return envelope({
      query: { id, date, scope: scopeBrief(ctx.zone) },
      found: false,
      note: "该 id 不在场地库中。",
    });
  }
  if (!venueInScope(ctx, v.id)) {
    return outOfScope(ctx, { query: { id, date }, found: false, venue_name: v.name });
  }

  const { date: today, minutes } = nowParts();
  const targetDate = date ?? today;
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short" })
    .format(new Date(`${targetDate}T12:00:00+08:00`))
    .toLowerCase();
  const dayKey = { mon: "mon", tue: "tue", wed: "wed", thu: "thu", fri: "fri", sat: "sat", sun: "sun" }[weekday];

  const a = v.access ?? { mode: "unknown", hours: [] };
  const todaysHours = (a.hours ?? []).filter((h) => (h.days ?? []).includes(dayKey));

  let status = "unknown";
  let detail = "";

  if (a.mode === "always_open") {
    status = todaysHours.length ? "open_by_schedule" : "closed";
    detail = todaysHours.map((h) => `${h.label} ${h.open}–${h.close}`).join("；");
  } else if (a.mode === "reservation") {
    status = "reservation_required";
    detail = todaysHours.map((h) => `${h.label} ${h.open ?? "日常开放"}${h.close ? "–" + h.close : ""}`).join("；");
  } else if (a.mode === "scheduled") {
    status = "event_driven";
    detail = "无固定开放时段，仅在有活动/会议排期时开放";
  } else if (a.mode === "seasonal") {
    const month = Number(targetDate.slice(5, 7));
    const inSeason = (a.season?.months ?? []).includes(month);
    status = inSeason ? "in_season" : "out_of_season";
    detail = a.season?.example ?? "";
  }

  const sameDayEvents = load()
    .events.filter((e) => e.venue_id === v.id && eventInScope(ctx, e) && toDay(e.start_at) <= targetDate && toDay(e.end_at ?? e.start_at) >= targetDate)
    .map((e) => briefEvent(e));

  const upcoming = load()
    .events.filter((e) => e.venue_id === v.id && eventInScope(ctx, e) && toDay(e.start_at) >= today)
    .sort((x, y) => String(x.start_at).localeCompare(String(y.start_at)))
    .slice(0, 5)
    .map((e) => briefEvent(e));

  return envelope({
    query: { id, date: targetDate, scope: scopeBrief(ctx.zone) },
    found: true,
    venue: { id: v.id, name: v.name, campus_label: campusLabel(v.campus) },
    mode: a.mode,
    is_today: targetDate === today,
    now_local: `${today} ${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`,
    status,
    hours_detail: detail || null,
    reservation: a.reservation ?? null,
    season: a.season ?? null,
    events_on_date: sameDayEvents,
    upcoming_events: upcoming,
    note: a.note ?? null,
  });
}

/* ---------- 5. search_events ---------- */
export function searchEvents({
  campus = null,
  date_from = null,
  date_to = null,
  keyword = "",
  org = null,
  only_public = true,
  include_past = false,
  limit = 20,
  scope = null,
} = {}) {
  const ctx = scopeContext(scope);
  if (ctx.error) return outOfScope(ctx, { query: { keyword, date_from, date_to } });

  const { date: today, minutes } = nowParts();
  const from = date_from ?? (include_past ? "1970-01-01" : today);
  const to = date_to ?? (include_past && !date_from ? addDays(today, 30) : addDays(from, 7));
  const nowTs = Date.now();
  const kw = String(keyword ?? "").trim().toLowerCase();
  const kwTokens = queryTokens(kw);
  const { events } = load();
  const orgEntity = org ? resolveOrg(org) : null;

  /* 先按作用域裁一次全集：coverage 必须描述"这个作用域里有多少"，而不是全库。
     否则在玉泉作用域下说"共 8 条活动"，用户会以为紫金港和校外的也算在内。 */
  const scopedEvents = events.filter((e) => eventInScope(ctx, e));

  /* 判定拆两层：base 只管"公开/时间窗/关键词/单位"，
   campus 过滤单独一层。范围外补充必须用 base——否则传了 campus='yuquan'
   时，那条 off_campus 的活动会被自己的 campus 条件筛掉，
   related_elsewhere 永远是空的（实测就是这么被吃掉的）。 */
  const matchesBase = (e) => {
    if (only_public && e.public === false) return false;
    if (orgEntity && e.organizer_org_id !== orgEntity.id) return false;

    const s = toDay(e.start_at);
    const t = toDay(e.end_at ?? e.start_at);
    const overlaps = s <= to && t >= from;
    if (!overlaps) return false;

    if (kw) {
      /* 主办方名字是结构化字段，直接参与匹配，不依赖采集方把它抄进 tags。
         （旧数据 tags 里没有"数学学院"，靠这条才能按单位搜到活动。） */
      const o = e.organizer_org_id ? findOrg(e.organizer_org_id) : null;
      const blob = [e.title, ...(e.tags ?? []), e.venue_name_raw ?? "", o?.name, o?.short_name]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      /* 整串不中再按分词试一次，和 searchVenues 保持同一套宽松策略 */
      if (!blob.includes(kw) && !kwTokens.some((t) => blob.includes(t))) return false;
    }
    return true;
  };

  const matches = (e) => (!campus || e.campus === campus) && matchesBase(e);

  const hits = scopedEvents.filter(matches);

  const mapped = hits
    .map((e) => {
      const endIso = e.end_at ?? e.start_at;
      const started = e.time_precision === "minute" ? new Date(e.start_at).getTime() <= nowTs : true;
      return { ...briefEvent(e, { past: toDay(endIso) < today }), started };
    })
    .filter((e) => include_past || !e.past)
    .sort((a, b) => String(a.start_at).localeCompare(String(b.start_at)))
    .slice(0, Math.max(1, Math.min(50, limit)));

  const excludedPast = hits.length - mapped.length;

  /* 覆盖范围必须按作用域统计：在玉泉作用域下说"共 8 条"会把紫金港和校外的
     也算进来，用户会以为范围内真有那么多。没有这个字段，模型在 count=0 时
     只能用通用建议填补，实测会编出"到永谦广场看海报"、或承诺"给我日期再查"。 */
  const allDays = scopedEvents.map((e) => toDay(e.start_at)).filter(Boolean).sort();
  /* 活动表自己的截止日与"库截止日"不是一回事：后者是四张表取最大，
     venue 一动就会把活动也说得更新。活动回答只能用 eventsAsOf 自证。 */
  const eventsAsOf = load().byTableAsOf?.event ?? null;
  const staleDays = eventsAsOf
    ? Math.max(0, Math.round((Date.parse(today) - Date.parse(eventsAsOf)) / 86400000))
    : null;
  const coverage = {
    total_in_scope: scopedEvents.length,
    total_in_library: events.length,
    earliest: allDays[0] ?? null,
    latest: allDays[allDays.length - 1] ?? null,
    latest_is_before_query: allDays.length > 0 && allDays[allDays.length - 1] < to,
    events_as_of: eventsAsOf,
    events_stale_days: staleDays,
    scope: scopeBrief(ctx.zone),
    note:
      "作用域内的活动总数与覆盖区间。count=0 时优先说明本区间只收录到 latest 这一天，" +
      "不要把'没收录'说成'没有活动'，也不要承诺查询 latest 之后的日期。" +
      (staleDays !== null && staleDays > 0
        ? `events_as_of=${eventsAsOf}，活动数据已 ${staleDays} 天未更新，回答时必须说明这一点。`
        : ""),
  };

  /* 方案 B（P3.4）：作用域内查空了，但同时间窗内在其它校区/校外真有活动时，
     不能因为"范围外"把用户本来能用的信息一起吞掉——代价是他以为那天什么都没有。
     处理方式：单独放在 related_elsewhere 里，每条都带"范围外"标记，
     数量封顶，且 note 里明确说这些不在回答范围内。绝不混进 items。 */
  let relatedElsewhere = [];
  if (ctx.active && mapped.length === 0) {
    relatedElsewhere = events
      .filter((e) => !eventInScope(ctx, e))
      .filter(matchesBase)
      .sort((a, b) => String(a.start_at).localeCompare(String(b.start_at)))
      .slice(0, 5)
      .map((e) => ({
        ...briefEvent(e, { past: toDay(e.end_at ?? e.start_at) < today }),
        campus_label: campusLabel(e.campus),
        out_of_scope: true,
      }));
  }

  const where = ctx.active ? `当前作用域「${ctx.zone.name}」内` : "本库";

  return envelope({
    /* 活动回答的 data_as_of 必须用活动表自己的截止日，不能沿用全库最大值 */
    data_as_of: eventsAsOf ?? load().dataAsOf,
    query: {
      campus,
      date_from: from,
      date_to: to,
      keyword,
      org: orgEntity?.short_name ?? org,
      only_public,
      include_past,
      scope: scopeBrief(ctx.zone),
    },
    count: mapped.length,
    past_excluded: include_past ? 0 : excludedPast,
    now_local: `${today} ${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`,
    coverage,
    items: mapped,
    ...(relatedElsewhere.length
      ? {
          related_elsewhere: relatedElsewhere,
          related_note:
            `不在「${ctx.zone.name}」范围内，但同一时间窗内在其它校区/校外有 ${relatedElsewhere.length} 条活动。` +
            "可以告知用户「这条不在当前范围，属于 X 校区/校外」，让他在范围与信息之间自己选，" +
            "但不要把它当成范围内活动来推荐。",
        }
      : {}),
    note:
      mapped.length === 0
        ? `${where}该时间窗内未检索到符合条件且公开的活动。这不等于没有活动——校内不少活动只在公众号、班级群发布，本库未收录。` +
          `${where}共 ${coverage.total_in_scope} 条，覆盖 ${coverage.earliest ?? "—"} 至 ${coverage.latest ?? "—"}` +
          (coverage.latest_is_before_query ? `，早于本次查询结束日 ${to}，更晚的活动尚未收录。` : `。`) +
          (ctx.active ? `作用域外的活动不在本智能体回答范围内。` : "")
        : undefined,
  });
}

/* ---------- 6. get_scope_summary（能力清单） ----------
   回答两件事：这个智能体覆盖哪片地、里面到底收录了什么。
   既是给模型看的边界说明，也是给前端渲染"已收录点位"清单的数据源
   ——用户看到清单才知道该问什么，也才知道问了不该问的为什么被拒。 */
export function getScopeSummary({ scope = null, include_events = false, include_orgs = true } = {}) {
  const ctx = scopeContext(scope);
  if (ctx.error) return outOfScope(ctx, { query: { scope } });

  const { venues, events, orgs, zones } = load();

  if (!ctx.active) {
    return envelope({
      scoped: false,
      scope: null,
      // type=negative 的作用域是"范围外"的落点，不是可选范围，别混进清单里误导调用方
      known_scopes: zones.filter((z) => z.type !== "negative").map(scopeBrief),
      totals: { venues: venues.length, events: events.length, orgs: orgs.length },
      hint:
        "当前未指定作用域，为全库模式（可回答所有已收录数据）。" +
        "用户在地图上选中某片区域后，应把该区域作为 scope 传入，回答范围随之收敛。",
    });
  }

  const zone = ctx.zone;
  const list = venues
    .filter((v) => ctx.venueIds.has(v.id))
    .sort((a, b) => String(a.category).localeCompare(String(b.category)) || String(a.name).localeCompare(String(b.name)));

  const scopedEvents = events.filter((e) => eventInScope(ctx, e));
  const days = scopedEvents.map((e) => toDay(e.start_at)).filter(Boolean).sort();
  const scopedOrgs = include_orgs
    ? orgs.filter((o) => (o.campus ? ctx.campuses.has(o.campus) : false) || (o.building_venue_id && ctx.venueIds.has(o.building_venue_id)))
    : [];

  const payload = {
    scoped: true,
    scope: {
      id: zone.id,
      name: zone.name,
      description: zone.description ?? null,
      campus: zone.campus,
      parent_id: zone.parent_id,
      boundary: zone.boundary ?? null,
    },
    /* 校区级知识（L1 的区域层）。以前 zone 只承载"范围"这一个语义，
       校区知识（校史、地址、总机、办学格局）无处可放——采集方交了也要丢。
       放在这里是因为 ask「这校区什么来头」「总机多少」时路由会挂 get_scope_summary，
       知识必须落在被调用的那个工具里，否则就是死数据。 */
    zone_knowledge: {
      identity: zone.identity ?? null,
      narrative: zone.narrative ?? null,
      significance: zone.significance ?? null,
      history: zone.history ?? [],
      practical: zone.practical ?? null,
      user_priorities: zone.user_priorities ?? [],
      lore: zone.lore ?? [],
      open_questions: zone.open_questions ?? [],
      source: zone.source ?? null,
      note:
        "校区整体知识，不是某个场所的。回答「这校区什么来头 / 学校地址 / 总机」时用它；" +
        "问到具体楼栋要转 get_venue_detail，不要把校区的叙述当楼栋的信息。",
    },
    counts: {
      venues: list.length,
      events: scopedEvents.length,
      orgs: scopedOrgs.length,
    },
    venues: list.map((v) => ({
      ...briefVenue(v),
      tags: v.tags ?? [],
      floors_count: (v.floors ?? []).length,
    })),
    events_coverage: {
      total: scopedEvents.length,
      earliest: days[0] ?? null,
      latest: days[days.length - 1] ?? null,
    },
    orgs: scopedOrgs.map((o) => ({
      id: o.id,
      name: o.name,
      short_name: o.short_name,
      building_venue_id: o.building_venue_id,
    })),
    coverage_note:
      `本作用域「${zone.name}」已收录 ${list.length} 个场地、${scopedEvents.length} 条活动` +
      (days.length ? `（活动覆盖 ${days[0]} 至 ${days[days.length - 1]}）` : "") +
      `。之外的地点与活动不在回答范围内——不是不存在，而是本智能体未收录。`,
    hint:
      "这是本智能体当前能回答的全部范围，可据此向用户展示「已知点位」清单。" +
      "用户问到范围内的点位或活动要正常回答；问到范围外的，明确说不在范围内，不要猜。",
  };

  if (include_events) {
    payload.events = scopedEvents
      .slice()
      .sort((a, b) => String(a.start_at).localeCompare(String(b.start_at)))
      .map((e) => briefEvent(e, { past: toDay(e.end_at ?? e.start_at) < nowParts().date }));
    payload.public_events = payload.events.filter((e) => e.public !== false).length;
  }

  return envelope(payload);
}

function resolveOrg(input) {
  const s = String(input ?? "").trim();
  if (!s) return null;
  const { orgs } = load();
  const byId = orgs.find((o) => o.id === s);
  if (byId) return byId;
  return (
    orgs.find((o) => o.name === s || o.short_name === s) ??
    orgs.find((o) => o.name.includes(s) || s.includes(o.short_name)) ??
    null
  );
}

export const TOOL_IMPLS = {
  resolve_place: resolvePlace,
  search_venues: searchVenues,
  get_venue_detail: getVenueDetail,
  get_opening_info: getOpeningInfo,
  search_events: searchEvents,
  get_scope_summary: getScopeSummary,
};
