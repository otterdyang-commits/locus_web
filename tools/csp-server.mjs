/* 复刻 WorkBuddy 内嵌预览面板的 CSP，用来复现「标准底图白屏」。
   只用于本地调试，端口 8081，监听 127.0.0.1。
   用法：node tools/csp-server.mjs  →  http://127.0.0.1:8081/index.html */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const PORT = Number(process.env.PORT || 8081);

// 与预览面板响应头逐字一致（connect-src 不含 amap.com，img-src 放行 https:）
const CSP = [
  "default-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: https: https://map.qq.com https://*.map.qq.com",
  "connect-src 'self' http://127.0.0.1:* https://*.map.qq.com https://mapapi.qq.com https://*.gtimg.com https://*.qpic.cn https://*.myapp.com https://*.app.workbuddy.link https://*.app-tencent.workbuddy.link https://*.app.workbuddy.host https://*.app-tencent.workbuddy.host https://*.beacon.qq.com https://svibeacon.onezapp.com",
  "img-src 'self' data: blob: https: https://*.map.qq.com https://mapapi.qq.com https://*.gtimg.com https://*.qpic.cn https://*.myapp.com",
  "font-src 'self' data: blob: https: https://*.map.qq.com https://*.gtimg.com https://*.qpic.cn",
  "media-src 'self' data: blob: https: http://127.0.0.1:*",
  "worker-src 'self' blob: https: https://*.map.qq.com https://*.gtimg.com",
].join('; ');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json',
};

http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  if (p === '/') p = '/index.html';
  const file = path.resolve(ROOT, '.' + p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
    'Content-Security-Policy': CSP,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => {
  console.log('CSP 复现服务 http://127.0.0.1:' + PORT + '/index.html');
});
