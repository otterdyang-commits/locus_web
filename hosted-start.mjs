// 公网托管启动入口：读同目录 hosted.env（不进仓库），再交给 tools/hosted.mjs。
// hosted.env 需写全 LOCUS_ORIGIN（公网源地址，末尾不加斜杠）等变量；平台注入 PORT。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

try {
  const envFile = fileURLToPath(new URL('./hosted.env', import.meta.url));
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m && m[2].trim() && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
} catch { /* 没有 hosted.env 时直接用进程环境变量 */ }

if (!process.env.LOCUS_BIND) process.env.LOCUS_BIND = '0.0.0.0';

await import('./tools/hosted.mjs');
