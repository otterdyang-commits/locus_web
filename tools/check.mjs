#!/usr/bin/env node
/* 一把过检查（2026-12-27）：改完前端/宿主以后只跑这一条。
   ① index.html 内联脚本语法（vm.Script 编译，不执行）
   ② index.html <style> 括号平衡与规则块计数（前端没有构建步骤，CSS 坏了 JS 检查看不出来）
   ③ mcp/src 与 tools 下 .mjs 语法
   ④ 契约守卫（mcp/scripts/guards.mjs）
   用法：node tools/check.mjs（或 cd mcp && npm run check） */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rel = (p) => path.relative(ROOT, p) || p;

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) pass++; else fail++;
  console.log((cond ? "  ✓ " : "  ✗ ") + name + (detail ? " — " + detail : ""));
};

/* ① 内联脚本语法 */
{
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  let bad = "";
  let chars = 0;
  for (const code of blocks) {
    chars += code.length;
    try {
      new vm.Script(code, { filename: "index.html#script" });
    } catch (e) {
      bad = String(e && e.message ? e.message : e);
      break;
    }
  }
  ok("index.html 内联脚本语法（" + blocks.length + " 块 / " + chars + " 字符）", !bad, bad);
}

/* ② CSS 括号平衡 */
{
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const styles = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
  let bad = "";
  let blocks = 0;
  for (const css of styles) {
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
    let depth = 0;
    for (const ch of clean) {
      if (ch === "{") { depth++; blocks++; }
      else if (ch === "}") { depth--; }
      if (depth < 0) { bad = "出现多余的 }"; break; }
    }
    if (bad) break;
    if (depth !== 0) { bad = "缺少 " + depth + " 个 }"; break; }
  }
  ok("index.html CSS 括号平衡（" + styles.length + " 个 <style>，约 " + blocks + " 个规则块）", !bad, bad);
}

/* ③ .mjs 语法（node --check，不执行模块） */
{
  const dirs = ["mcp/src", "tools"];
  const files = [];
  for (const d of dirs) {
    const abs = path.join(ROOT, d);
    if (!fs.existsSync(abs)) continue;
    for (const f of fs.readdirSync(abs)) if (f.endsWith(".mjs")) files.push(path.join(abs, f));
  }
  const bad = [];
  for (const f of files) {
    const r = spawnSync(process.execPath, ["--check", f], { encoding: "utf8" });
    if (r.status !== 0) bad.push(rel(f) + ": " + String(r.stderr || "").split("\n").slice(0, 3).join(" "));
  }
  ok("mcp/src + tools 下 " + files.length + " 个 .mjs 语法", bad.length === 0, bad.join(" | "));
}

/* ④ 契约守卫 */
{
  const r = spawnSync(process.execPath, [path.join(ROOT, "mcp", "scripts", "guards.mjs")], {
    cwd: path.join(ROOT, "mcp"),
    encoding: "utf8",
  });
  const lines = String(r.stdout || "").trim().split("\n");
  const tail = lines[lines.length - 1] || "";
  if (r.status !== 0) {
    const bad = lines.filter((l) => /^\s*✗/.test(l)).slice(0, 20).join("\n");
    console.log(bad);
  }
  ok("契约守卫 guards.mjs（" + tail + "）", r.status === 0);
}

console.log("\n检查结果：" + pass + " 通过 / " + fail + " 失败");
process.exit(fail ? 1 : 0);
