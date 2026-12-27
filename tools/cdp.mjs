#!/usr/bin/env node
/* 轻量 CDP 工具：直接接管你正在用的 Chrome（需要先在 chrome://inspect/#remote-debugging 打开开关）
 * 用法：
 *   node tools/cdp.mjs tabs
 *   node tools/cdp.mjs text  console.amap.com
 *   node tools/cdp.mjs eval  console.amap.com "document.title"
 *   node tools/cdp.mjs shot  console.amap.com /tmp/amap.png [--full]
 * 端口默认 9222，可用 PORT=xxxx 覆盖。
 */
const PORT = process.env.PORT || '9222';
const BASE = `http://127.0.0.1:${PORT}`;

async function listTabs() {
  let r;
  try {
    r = await fetch(BASE + '/json/list');
  } catch (e) {
    console.error(`连不上 ${BASE} —— Chrome 没开远程调试（chrome://inspect/#remote-debugging 里的开关）`);
    process.exit(2);
  }
  if (!r.ok) {
    console.error(`${BASE}/json/list 返回 ${r.status}`);
    process.exit(2);
  }
  return (await r.json()).filter((t) => t.type === 'page');
}

function pick(tabs, needle) {
  const t = needle
    ? tabs.find((x) => (x.url || '').includes(needle)) ||
      tabs.find((x) => (x.title || '').includes(needle))
    : tabs[0];
  if (!t) {
    console.error(`没找到标题/URL 含 “${needle}” 的标签页。现有：`);
    tabs.forEach((x) => console.error(`  - ${x.title}  |  ${x.url}`));
    process.exit(3);
  }
  return t;
}

function session(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const waiters = new Map();
  let seq = 0;
  const ready = new Promise((res, rej) => {
    ws.addEventListener('open', () => res());
    ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败')));
  });
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.id && waiters.has(msg.id)) {
      const { res, rej } = waiters.get(msg.id);
      waiters.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
    }
  });
  return {
    ready,
    send(method, params = {}) {
      const id = ++seq;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((res, rej) => {
        waiters.set(id, { res, rej });
        setTimeout(() => {
          if (waiters.has(id)) { waiters.delete(id); rej(new Error(method + ' 超时')); }
        }, 20000);
      });
    },
    close() { try { ws.close(); } catch (e) {} },
  };
}

const [cmd, needle, ...rest] = process.argv.slice(2);
const tabs = await listTabs();

if (cmd === 'tabs' || !cmd) {
  tabs.forEach((t, i) => console.log(`${i}  ${t.title}\n   ${t.url}`));
  process.exit(0);
}

const tab = pick(tabs, needle);
const s = session(tab.webSocketDebuggerUrl);
await s.ready;

try {
  if (cmd === 'text') {
    const r = await s.send('Runtime.evaluate', {
      expression: 'document.body.innerText',
      returnByValue: true,
    });
    console.log(r.result.value);
  } else if (cmd === 'eval') {
    const code = rest.join(' ');
    const r = await s.send('Runtime.evaluate', {
      expression: code,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    const v = r.result.value;
    console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
    if (r.exceptionDetails) console.error('页面异常：', r.exceptionDetails.text);
  } else if (cmd === 'shot') {
    const out = rest[0] || '/tmp/cdp.png';
    const full = rest.includes('--full');
    let clip;
    if (full) {
      const m = await s.send('Page.getLayoutMetrics');
      const cs = m.cssContentSize || m.contentSize;
      clip = { x: 0, y: 0, width: cs.width, height: cs.height, scale: 1 };
    }
    const r = await s.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: !!full,
      ...(clip ? { clip } : {}),
    });
    const fs = await import('node:fs');
    fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
    console.log('已保存 ' + out);
  } else {
    console.error('未知命令：' + cmd);
    process.exitCode = 1;
  }
} finally {
  s.close();
}
