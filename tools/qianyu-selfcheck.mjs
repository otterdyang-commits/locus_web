#!/usr/bin/env node
/* 千舆通路自检（命令行）
 *
 * 回答一个问题：现在这套「千舆 → 代理 → 对话工具」到底通到哪一跳？
 *   node tools/qianyu-selfcheck.mjs
 *   node tools/qianyu-selfcheck.mjs --address "杭州市西湖区天目山路398号 天目里"
 *   node tools/qianyu-selfcheck.mjs --nearby --radius 3000 --keywords 咖啡
 *   node tools/qianyu-selfcheck.mjs --probe=0     # 只验鉴权，不探能力路径
 *   LOCUS_QIANYU_MOCK=1 node tools/qianyu-selfcheck.mjs   # 看示例数据长什么样
 *
 * 退出码：0 = 鉴权通（后面能不能查业务看能力清单）；1 = 连鉴权都没通。
 * 不做任何写操作，只读与查询；每项能力最多 1 次请求。
 */
import { createQianyuClient } from './qianyu-lbs.mjs';

const argv = process.argv.slice(2);
function arg(name, def = null) {
  const hit = argv.find((a) => a === '--' + name || a.startsWith('--' + name + '='));
  if (!hit) return def;
  if (hit.includes('=')) return hit.split('=').slice(1).join('=');
  const i = argv.indexOf(hit);
  const next = argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const address = arg('address', '杭州市西湖区天目山路398号 天目里');
const probe = String(arg('probe', '1')) !== '0';
const wantNearby = Boolean(arg('nearby', false));
const radius = Number(arg('radius', 3000));
const keywords = String(arg('keywords', '咖啡') || '');

const qy = createQianyuClient();
const line = (s = '') => process.stdout.write(s + '\n');

line('千舆通路自检  ' + new Date().toLocaleString('zh-CN'));
line('客户端：' + (qy.mock ? '示例数据模式（LOCUS_QIANYU_MOCK=1）' : (qy.available ? '已读到 Key（' + qy.from + '，尾号 ' + qy.keyTail + '）' : '未配置 Key')));
line('探测地址：' + address);
line('');

const caps = (qy.caps().items || []);
line('能力注册表：' + caps.length + ' 项，全部来自 MCP tools/list');
caps.forEach((c) => {
  line('  ' + (c.verified ? '✔' : '·') + ' ' + String(c.id).padEnd(14) + String(c.tool || '').padEnd(26) + (c.sync ? '同步' : '异步') + '  ' + (c.purpose || ''));
});
line('');

const res = await qy.selfcheck({ probe, address });

line('── 自检结果 ─────────────────────────────');
for (const s of res.steps) {
  line('  ' + (s.ok ? '✔' : '✘') + ' ' + s.name + '：' + s.detail);
}
line('');

if (wantNearby) {
  line('── 实查一次：' + radius + ' 米内「' + (keywords || '全部业态') + '」──');
  const g = await qy.geo(address);
  if (!g.ok) {
    line('  ✘ 先解析坐标就失败了：' + g.reason + (g.detail ? '（' + g.detail + '）' : ''));
  } else {
    line('  坐标：' + g.location.join(', '));
    const n = await qy.nearby({ center: g.location, radius, keywords });
    if (n.ok) {
      line('  ✔ 围栏内 ' + n.total + ' 家（' + (n.basis || 'circle') + '，半径 ' + n.radius_m + 'm，实测 ' + (n.as_of || '-') + '）');
      for (const rec of n.records || []) {
        line('   · ' + rec.category + '：' + rec.count + ' 家');
        for (const p of (rec.items || []).slice(0, 5)) line('       - ' + p.name + (p.addr ? '（' + String(p.addr).split(';')[0] + '）' : ''));
      }
      if (n.mock) line('   注意：这是示例数据（LOCUS_QIANYU_MOCK=1）');
    } else {
      line('  ✘ 失败：' + n.reason + (n.detail ? '（' + n.detail + '）' : ''));
      line('  工具：' + (n.tool || '-') + '  HTTP：' + (n.http ?? '-') + '  code：' + (n.code ?? '-'));
      if (n.reason === 'too_broad') {
        line('  → 千舆的真实上限：围栏内候选超 10000 拒绝。缩小半径再问（比如 1000）。');
      }
      if (n.reason === 'invalid_key') line('  → Key 被拒：确认是千舆（aicloud）的 Key，不是地图 JS API Key。');
    }
  }
  line('');
}

line('── 下一步 ───────────────────────────────');
const stepOk = (n) => res.steps.find((s) => s.name === n)?.ok;
const broad = res.steps.find((s) => s.name.startsWith('范围上限'));
if (!stepOk('凭证')) {
  line('  1) 把千舆 Key 写进本机：');
  line('     curl -s -X POST http://127.0.0.1:8788/qianyu/key \\');
  line('       -H \'Content-Type: application/json\' -d \'{"key":"你的Key"}\'');
} else if (!stepOk('鉴权 + 工具清单')) {
  line('  1) MCP 握手失败：确认这是千舆（aicloud）的 Key，不是地图 JS API Key，且控制台已开通权限。');
} else {
  line('  1) 通路正常：MCP 握手 + geo + 围栏统计都通，可以直接在对话里问片区问题。');
  line('     建议半径：密集城区用 1000m；3km 会触发千舆「候选超 10000」的上限（too_broad）。');
  if (broad && !broad.ok) line('     本轮 3km 实测：' + broad.detail);
  line('  2) 异步能力（等时圈 / 网格客流 / 人群画像）需要 taskId 轮询，本机还没接；');
  line('     在此之前模型会如实说「还没接上」，不会用直线半径或商圈经验顶替。');
}
line('');

process.exit(stepOk('鉴权 + 工具清单') ? 0 : 1);
