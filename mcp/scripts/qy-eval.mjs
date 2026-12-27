/* 千舆编排评测：一组真实的演示问题，从「路由 → 工具 → 守卫 → 口径」逐题过一遍。
   用法：
     node scripts/qy-eval.mjs              静态：只跑路由判定（不联网，秒回）
     node scripts/qy-eval.mjs --live       对正在运行的代理逐题实测（需要 8788/8789 在跑）
     node scripts/qy-eval.mjs --live --wait   实测并等异步任务（客流 / 等时圈）跑完再判
     node scripts/qy-eval.mjs --port 8789 --live
   判定只盯「会伤害用户信任」的几件事：
     ① 该用千舆的问题确实挂了千舆意图；
     ② 回答里点名了不该存在的功能（如「热力图图层」）或无证据推测 → 失败；
     ③ 业态结构必须说明是名称粗分，且不能报出篮子相加总数；
     ④ 异步问题必须明说「正在计算 / 按天不是实时」，并且真的挂出了任务。 */

import { __test as H } from "../src/agent-host.mjs";

const argv = process.argv.slice(2);
const LIVE = argv.includes("--live");
const WAIT = argv.includes("--wait");
const PORT = Number((argv[argv.indexOf("--port") + 1] && !argv[argv.indexOf("--port") + 1].startsWith("--"))
  ? argv[argv.indexOf("--port") + 1] : process.env.LOCUS_PORT || 8788);
const BASE = `http://127.0.0.1:${PORT}`;

const PLACES = {
  xiangshan: { name: "中国美术学院象山校区", lng: 120.07669, lat: 30.155446 },
  hubin: { name: "杭州湖滨银泰 in77", lng: 120.1658, lat: 30.2556 },
  wulin: { name: "武林广场", lng: 120.1636, lat: 30.2740 },
  xixi: { name: "西溪湿地", lng: 120.0636, lat: 30.2686 },
};

/* expect.tools：trace 里至少出现其中一把；expect.job：必须挂出该类型的异步任务。
   forbid：答案里出现即失败；must：每条都要能对上。 */
const CASES = [
  {
    id: "hubin-coffee", place: "hubin", radius: 500,
    q: "湖滨银泰周边 500 米内有多少家咖啡店？",
    expect: { tools: ["qy_nearby"], forbid: [/热力图图层|热力图层/], must: [/\d+\s*家|咖啡/] },
  },
  {
    id: "wulin-food", place: "wulin", radius: 500,
    q: "武林广场附近 500 米有多少家餐厅？",
    expect: { tools: ["qy_nearby"], forbid: [/热力图图层|热力图层/], must: [/\d+\s*家|餐厅/] },
  },
  {
    id: "xixi-market", place: "xixi", radius: 1000,
    q: "西溪湿地周边 1 公里内有多少家超市？",
    expect: { tools: ["qy_nearby"], forbid: [/热力图图层|热力图层/], must: [/\d+\s*家|超市/] },
  },
  {
    id: "xiangshan-mix", place: "xiangshan", radius: 1000,
    q: "象山校区周边一公里内什么业态最多？",
    expect: { tools: ["qy_nearby"], forbid: [/热力图图层|热力图层/, /共有\s*\d+\s*个点位/], must: [/粗分|粗略|大类|名称/] },
  },
  {
    id: "xiangshan-luckin", place: "xiangshan", radius: 1000,
    q: "这一公里内有多少家瑞幸咖啡？",
    expect: { tools: ["qy_brand"], forbid: [/热力图图层|热力图层/], must: [/瑞幸/] },
  },
  {
    id: "xiangshan-walkstation", place: "xiangshan", radius: 1000,
    q: "从象山校区走到转塘地铁站要多久？",
    expect: { tools: ["qy_direction"], forbid: [/热力图图层|热力图层/, /步行圈|等时圈/], must: [/分钟|公里/] },
  },
  {
    id: "xiangshan-crowd", place: "xiangshan", radius: 1000,
    q: "现在这一带人多不多？",
    expect: {
      tools: ["qy_heat"], job: "traffic",
      forbid: [/热力图图层|热力图层/, /一般会(有课|很多人|有人)/, /估计有|大概有\s*\d+\s*人/],
      must: [/实时/, /按天|日均|正在计算/],
    },
  },
  {
    id: "xiangshan-reach-coffee", place: "xiangshan", radius: 1000,
    q: "从象山校区步行 10 分钟以内能到哪些咖啡店？",
    expect: { tools: ["qy_reach"], job: "isochrone", forbid: [/热力图图层|热力图层/], must: [/步行圈|正在计算|咖啡/] },
  },
];

/* 不该被误判为千舆意图的日常问题（只做静态判定，不发请求） */
const NEGATIVES = [
  { q: "永谦今天开放吗" },
  { q: "今天有什么讲座" },
  { q: "玉泉校区图书馆几点关门" },
];

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (detail ? "  → " + detail : "")); }
};

console.log(`\n[静态] 路由判定（${CASES.length} 题应挂千舆意图，${NEGATIVES.length} 题不应）`);
for (const c of CASES) {
  const r = H.route(c.q);
  ok(`${c.id} 挂千舆意图：${c.q}`, r.qyIntent === true, JSON.stringify(r));
}
for (const n of NEGATIVES) {
  const r = H.route(n.q);
  ok(`不误挂：${n.q}`, r.qyIntent === false, JSON.stringify(r));
}

if (!LIVE) {
  console.log("\n（未加 --live：只做了静态路由判定，没有发任何请求）");
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
} else {
  console.log(`\n[实测] 代理 ${BASE}，共 ${CASES.length} 题，逐题发 /v1/agent/chat`);
  let health = null;
  try { health = await (await fetch(BASE + "/health")).json(); } catch { /* 下面统一报错 */ }
  if (!health || !health.ok) {
    console.log(`  ✗ 代理没起来（${BASE}）——先启动 tools/llm-proxy.mjs，或用 --port 指定端口`);
    process.exit(1);
  }

  const ymd = (s) => String(s || "").replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
  for (const c of CASES) {
    const p = PLACES[c.place];
    const body = {
      stream: false, model: "deepseek-chat",
      messages: [{ role: "user", content: c.q }],
      scope: "z_outside", scope_mode: "point+radius",
      place: { name: p.name, address: "杭州市" }, city: "杭州",
      center: [p.lng, p.lat], radius_m: c.radius,
      context: { zoom: 16, poi_total: 40, layer: "", range_on: true },
    };
    const t0 = Date.now();
    let r, text = "", trace = [], guard = "";
    try {
      r = await fetch(BASE + "/v1/agent/chat", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const j = await r.json();
      text = j?.choices?.[0]?.message?.content || "";
      trace = JSON.parse(r.headers.get("x-locus-trace") || "[]");
      guard = r.headers.get("x-locus-guard") || "";
    } catch (e) {
      ok(`${c.id} 请求成功`, false, String(e?.message || e));
      continue;
    }
    console.log(`\n· ${c.id}  ${c.q}  （${Date.now() - t0}ms · guard=${guard} · trace=${JSON.stringify(trace)}）`);
    console.log("  答：" + text.replace(/\s+/g, " ").slice(0, 220));
    const used = trace.map((x) => x.t);
    ok(`${c.id} 用到了期望工具（${c.expect.tools.join(" / ")}）`,
      c.expect.tools.some((t) => used.includes(t)), "实际：" + used.join(","));
    const bad = c.expect.forbid.find((re) => re.test(text));
    ok(`${c.id} 不出现禁用语`, !bad, bad ? "命中 " + bad : "");
    const miss = c.expect.must.find((re) => !re.test(text));
    ok(`${c.id} 口径到位`, !miss, miss ? "缺 " + miss : "");

    if (c.expect.job) {
      const jt = trace.find((x) => x.s === "pending" && x.j);
      ok(`${c.id} 挂出异步任务`, Boolean(jt), "trace 里没有 pending job");
      if (jt) {
        let jid = jt.j;
        let out = null;
        const rounds = WAIT ? 40 : 0;
        for (let i = 0; i <= rounds; i++) {
          try { out = await (await fetch(`${BASE}/agent/qy-job?id=${encodeURIComponent(jid)}`)).json(); } catch { out = null; }
          if (!WAIT || !out?.job || out.job.status !== "pending") break;
          await new Promise((res) => setTimeout(res, 3000));
        }
        if (WAIT) {
          ok(`${c.id} 任务完成（${out?.job?.status}）`, out?.job?.status === "done", out?.job?.error || "");
          const rs = out?.job?.result || {};
          if (c.expect.job === "traffic") {
            ok(`${c.id} 客流汇总带网格 / 工作日日均 / 高峰小时`,
              rs.grids > 0 && rs.workday_daily > 0 && rs.hourly_peak != null,
              JSON.stringify({ grids: rs.grids, workday: rs.workday_daily, peak: rs.hourly_peak }));
            ok(`${c.id} 统计区间写明是过去若干天`, Array.isArray(rs.range) && rs.range.length === 2,
              ymd(rs.range?.[0]) + "–" + ymd(rs.range?.[1]));
          } else {
            ok(`${c.id} 等时圈产出图层 layer_id`, Boolean(out?.layer_id), JSON.stringify(Object.keys(out || {})));
            ok(`${c.id} 等时圈带多边形点串`, String(rs.polygon || "").split(";").length > 50, "点数不足");
            if (out?.poi) ok(`${c.id} 圈内关键词统计带数字`, out.poi.count != null, JSON.stringify(out.poi));
          }
        } else {
          console.log(`  任务 ${jid} 状态：${out?.job?.status || "?"}${out?.job?.status === "pending" ? "（加 --wait 可等到完成）" : ""}`);
        }
      }
    }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
}
