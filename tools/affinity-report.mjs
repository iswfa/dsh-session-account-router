#!/usr/bin/env node
/**
 * affinity-report — 把插件写的 `affinity` 诊断行与会话的 cache 命中率对齐。
 *
 * 为什么需要它：我们追的那个问题（长会话里突然几十万 token 未命中，且没有
 * offload / 冷启动）可能是 `X-Conversation-ID` 翻转造成的——上游把它当成新
 * 对话，整段历史按原价重算。插件现在每个请求都记一行 affinity（只有它知道
 * prepareChatBody 之后的真实 body），这个脚本负责把那一行和 usage 对上。
 *
 * 用法：
 *   node tools/affinity-report.mjs               # 最近 3 小时
 *   node tools/affinity-report.mjs --hours 12    # 最近 12 小时
 *   node tools/affinity-report.mjs --all         # 日志里所有 affinity
 *
 * 只读，不发请求，不写任何东西。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const args = process.argv.slice(2);
const hoursArg = args.indexOf("--hours");
const HOURS = hoursArg >= 0 ? Number(args[hoursArg + 1]) || 3 : 3;
const ALL = args.includes("--all");

const DSH = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ""
  ? process.env.DSH_HOME.trim()
  : path.join(os.homedir(), ".dsh");
const LOG = path.join(DSH, "router-listener.log");
const SESSIONS = path.join(DSH, "sessions");

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function decompress(file) {
  const buf = fs.readFileSync(file);
  let pos = 0;
  const parts = [];
  while (true) {
    const idx = buf.indexOf(MAGIC, pos + 1);
    const end = idx === -1 ? buf.length : idx;
    try { parts.push(zlib.zstdDecompressSync(buf.subarray(pos, end))); } catch { break; }
    pos = end;
  }
  return Buffer.concat(parts).toString("utf8");
}

const fmt = (ms) => new Date(ms + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);

// ---------- 1. 日志：provider 行 + affinity 行 ----------
if (!fs.existsSync(LOG)) {
  console.error("找不到日志:", LOG);
  process.exit(1);
}

const providers = [];
const affinities = [];
for (const line of fs.readFileSync(LOG, "utf8").split("\n")) {
  const t = line.trim();
  let m = /^(\d{13}) provider=(\S+) model=(\S+) sessionId=(\S+)$/.exec(t);
  if (m) {
    providers.push({ ms: Number(m[1]), provider: m[2], model: m[3], sessionId: m[4] });
    continue;
  }
  m = /^(\d{13}) affinity account=(\w+) key=(\w+) bodyBytes=(\d+)$/.exec(t);
  if (m) {
    affinities.push({ ms: Number(m[1]), account: m[2], key: m[3], bytes: Number(m[4]) });
  }
}

if (affinities.length === 0) {
  console.log("日志里还没有 affinity 行。先在插件里重启，跑一轮任务再来看。");
  process.exit(0);
}

const newest = affinities[affinities.length - 1].ms;
const from0 = ALL ? 0 : newest - HOURS * 3600 * 1000;
const affWindow = affinities.filter((a) => a.ms >= from0);
// 只在 affinity 日志真正开始之后取 usage：日志开启前的请求没有 key，
// 混进来会让表格里一半是 "-"，也会把「无 key」误算成低命中样本。
const from = affWindow.length > 0 ? affWindow[0].ms : from0;
const provWindow = providers.filter((p) => p.ms >= from);

console.log(`日志: ${LOG}`);
console.log(`affinity 行: ${affWindow.length}（全部 ${affinities.length}）`);
if (affWindow.length === 0) {
  console.log("时间窗口内没有 affinity 行，加 --all 或 --hours N。");
  process.exit(0);
}
console.log(`时间范围: ${fmt(affWindow[0].ms)} ~ ${fmt(affWindow[affWindow.length - 1].ms)}`);

const keyCount = new Map();
for (const a of affWindow) keyCount.set(a.key, (keyCount.get(a.key) ?? 0) + 1);
console.log(`key 分布: ${[...keyCount.entries()].map(([k, n]) => `${k}×${n}`).join(", ")}`);

// ---------- 2. 用 provider 行给 affinity 补上 sessionId ----------
// onRequestBody 在转发前触发，所以同一次请求的 provider 行紧随其前。
// 取「该 affinity 之前 10 秒内最近的一条 provider 行」。
let provIdx = 0;
const provSorted = provWindow.slice().sort((a, b) => a.ms - b.ms);
for (const a of affWindow) {
  while (provIdx < provSorted.length && provSorted[provIdx].ms <= a.ms) provIdx++;
  let best = null;
  for (let i = provIdx - 1; i >= 0 && provIdx - i <= 20; i--) {
    const p = provSorted[i];
    if (a.ms - p.ms > 10_000) break;
    best = p;
    break;
  }
  a.sessionId = best?.sessionId ?? "";
  a.provider = best?.provider ?? "";
  a.model = best?.model ?? "";
}

// ---------- 3. 会话文件：时间窗口内改过的，解压取 usage ----------
const cutoffMtime = (from - 3600 * 1000) / 1000;
const files = [];
(function walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (e.name !== "session.v4.jsonl.zstd") continue;
    try {
      if (fs.statSync(p).mtimeMs / 1000 < cutoffMtime) continue;
    } catch { continue; }
    files.push(p);
  }
})(SESSIONS);

// usage 点：{ ms, sessionId, in, cache, step }
const usages = [];
for (const file of files) {
  const sid = (path.basename(path.dirname(file)) || "").replace(/^session-/, "session-");
  let txt;
  try { txt = decompress(file); } catch { continue; }
  for (const line of txt.split("\n")) {
    if (!line.includes('"assistant/message"')) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    const ms = d.time;
    if (typeof ms !== "number" || ms < from) continue;
    const data = d.data || {};
    const u = data.usage || {};
    const i = u.inputTokens || 0;
    const c = u.cacheReadTokens || 0;
    if (i + c === 0) continue;
    const src = (data.message || {}).source || {};
    usages.push({ ms, sessionId: sid, step: data.step, in: i, cache: c, tot: i + c, provider: src.provider || "" });
  }
}
usages.sort((a, b) => a.ms - b.ms);

// ---------- 4. 对齐：每个 usage 找它之前 60 秒内最近的一条 affinity ----------
// 只有走 workbuddy 的请求才有 X-Conversation-ID，也只有它们会在 shim 里触发
// onRequestBody。trae / deepseek-account 两条通道既没有 affinity 行，也不存在
// 「亲和键翻转」这回事——把它们算进来只会把别人的 key 错配上去。
const rows = [];
let ai = 0;
const affSorted = affWindow.slice().sort((a, b) => a.ms - b.ms);
for (const u of usages) {
  while (ai < affSorted.length && affSorted[ai].ms <= u.ms) ai++;
  let near = null;
  for (let i = ai - 1; i >= 0 && ai - i <= 10; i--) {
    const a = affSorted[i];
    if (u.ms - a.ms > 60_000) break;
    near = a;
    break;
  }
  const isWorkbuddy = u.provider === "workbuddy";
  rows.push({
    ...u,
    rate: (u.cache / u.tot) * 100,
    // 非 workbuddy 通道不给 key：它们的 cache 报告与亲和键无关。
    key: isWorkbuddy ? (near?.key ?? "-") : "n/a",
    bytes: isWorkbuddy ? (near?.bytes ?? null) : null,
  });
}

// ---------- 5. 输出 ----------
console.log(`\n对齐到 ${rows.length} 次请求\n`);
console.log("时间                 session        step      in       cache    命中   key        Δbody");
console.log("-".repeat(100));

let prevBytes = null;
let prevKey = null;
const lowHits = [];
let keyFlipsAtLow = 0;
for (const r of rows) {
  // 只把「走 workbuddy 且有 affinity 记录」的请求算进结论：trae / deepseek-account
  // 两条通道没有 X-Conversation-ID，它们的 0% 命中是通道本身不缓存，不是我们的问题。
  const hasKey = r.key !== "-" && r.key !== "n/a";
  const low = r.rate < 50;
  const keyChanged = prevKey !== null && hasKey && r.key !== prevKey;
  if (hasKey && low) {
    lowHits.push(r);
    if (keyChanged) keyFlipsAtLow++;
  }
  const delta = r.bytes !== null && prevBytes !== null ? (r.bytes - prevBytes) : null;
  const marks = [];
  if (hasKey && low) marks.push("低命中");
  if (keyChanged) marks.push("key翻转");
  console.log(
    `${fmt(r.ms)}  ${r.sessionId.slice(0, 12)}  ${(r.provider || "").slice(0, 8).padEnd(8)}  ${String(r.step).padStart(4)}  ` +
    `${String(r.in).padStart(9)}  ${String(r.cache).padStart(10)}  ` +
    `${r.rate.toFixed(1).padStart(5)}%  ${(r.key).padEnd(9)}  ` +
    `${delta === null ? "" : (delta > 0 ? "+" : "") + delta}` +
    (marks.length ? "   <<< " + marks.join(" + ") : ""),
  );
  if (r.bytes !== null) prevBytes = r.bytes;
  if (hasKey) prevKey = r.key;
}

const withKey = rows.filter((r) => r.key !== "-" && r.key !== "n/a");
const tin = withKey.reduce((s, r) => s + r.in, 0);
const tc = withKey.reduce((s, r) => s + r.cache, 0);
const skipped = rows.length - withKey.length;

console.log("\n" + "=".repeat(100));
console.log(`走 workbuddy 的请求 ${withKey.length} 次（另有 ${skipped} 次走 trae / deepseek-account，不带亲和键，跳过）`);
console.log(`未缓存 ${tin.toLocaleString()}，缓存 ${tc.toLocaleString()}，命中 ${tin + tc > 0 ? (tc / (tin + tc) * 100).toFixed(1) : "0"}%`);
console.log(`低命中 ${lowHits.length} 次`);

if (lowHits.length === 0) {
  console.log("\n结论：本轮没有低命中，也就没有可归因的样本。");
  console.log("      保持 affinity 日志开启，等下一次出现低命中再跑这个脚本。");
} else if (keyFlipsAtLow > 0) {
  console.log(`\n结论：${keyFlipsAtLow} 次低命中伴随 key 翻转 —— 亲和键是成因。`);
} else {
  console.log("\n结论：低命中发生时 key 并未翻转 —— 亲和键不是成因，");
  console.log("      低命中另有原因（看 Δbody 列有没有突变，或那几次的请求间隔）。");
}
