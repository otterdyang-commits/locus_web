#!/usr/bin/env node
/**
 * 走真实 MCP 协议的端到端冒烟：启动 server 子进程 → 握手 → listTools → callTool。
 * 用来确认「协议层没问题」，与 try-tools.mjs（纯逻辑层）互补。
 *
 *   npm run smoke
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(ROOT, "src/server.mjs")],
  stderr: "inherit",
});

const client = new Client({ name: "smoke-client", version: "0.0.1" }, { capabilities: {} });

await client.connect(transport);
console.log("✓ 握手成功\n");

const { tools } = await client.listTools();
const withOut = tools.filter((t) => t.outputSchema);
console.log(`✓ 工具清单（${tools.length} 个，其中 ${withOut.length} 个声明了 outputSchema）`);
for (const t of tools) {
  console.log(`  · ${t.name.padEnd(24)} ${t.outputSchema ? "schema✓" : "schema✗"} ${t.title ?? ""}`);
}
if (withOut.length !== tools.length) {
  console.error("\n✗ 有工具没声明 outputSchema：客户端无法校验结果，视为不合格");
  process.exit(1);
}

const calls = [
  ["resolve_place", { name: "永谦" }],
  ["get_opening_info", { id: "v_yq_yongqian" }],
  ["search_events", { campus: "yuquan", include_past: true, only_public: false }],
  ["search_context", { query: "磁定位", limit: 3 }],
  ["get_office_path", { name: "王平" }],
];

console.log("");
let missingStructured = 0;
for (const [name, args] of calls) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text ?? "";
  const payload = JSON.parse(text);
  const structured = res.structuredContent;
  if (!structured) {
    missingStructured++;
    console.log(`✗ ${name.padEnd(24)} 缺 structuredContent`);
    continue;
  }
  const same = JSON.stringify(structured) === JSON.stringify(payload);
  const brief = payload.contract_version?.startsWith("context")
    ? `${payload.status} claims=${payload.claims.length} ev=${payload.evidence.length}`
    : payload.count !== undefined
      ? `count=${payload.count}`
      : payload.matched !== undefined
        ? `matched=${payload.matched} → ${payload.venue?.name ?? "-"}`
        : "ok";
  console.log(`✓ ${name.padEnd(24)} ${same ? "text==structured" : "text≠structured"} ${brief}`);
  if (!same) missingStructured++;
}

await client.close();
if (missingStructured) {
  console.error(`\n✗ ${missingStructured} 处 structuredContent 不合格`);
  process.exit(1);
}
console.log("\n全部通过，协议层可用。");
