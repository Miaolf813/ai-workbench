// core/store2.js — 存储 v2：JSONL 追加 + 内存索引 + 定时快照
// 解决缺陷 8（单文件全量读写）与缺陷 3（步骤不落盘）。零依赖，全部同步写，量级在万级记录以内。
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const DB = path.join(ROOT, "data", "db");
const TRACE = path.join(ROOT, "data", "trace");

let idx = { runs: new Map(), steps: new Map(), artifacts: new Map(), ctxpacks: new Map(), memory: new Map() };
let seq = { run: 0, step: 0 };

function ensure() {
  [DB, TRACE].forEach((d) => { try { fs.mkdirSync(d, { recursive: true }); } catch (e) {} });
  ["runs", "steps", "artifacts", "ctxpacks", "memory"].forEach((f) => {
    const p = path.join(DB, f + ".jsonl");
    if (!fs.existsSync(p)) fs.writeFileSync(p, "", "utf8");
  });
  ["runs", "steps", "artifacts", "ctxpacks", "memory"].forEach(load);
  ["runs", "steps", "artifacts", "ctxpacks", "memory"].forEach(compact);
  recoverOrphans();
}

// JSONL 是追加日志：同一 id 会写多版。超过阈值时按「每 id 最后一条」重写，避免文件无界膨胀。
function compact(kind) {
  const p = path.join(DB, kind + ".jsonl");
  let size = 0;
  try { size = fs.statSync(p).size; } catch (e) { return; }
  if (size < 512 * 1024) return;
  const uniq = Array.from(idx[kind].values());
  try {
    fs.writeFileSync(p, uniq.map((o) => JSON.stringify(o)).join("\n") + "\n", "utf8");
    compactLog.push({ kind, beforeBytes: size, afterItems: uniq.length, at: new Date().toISOString() });
  } catch (e) {}
}
const compactLog = [];

// 服务重启后，内存里的 active 表为空：残留的「进行中」运行永远卡住，开机时统一判失败并可重跑。
function recoverOrphans() {
  let n = 0;
  idx.runs.forEach((r) => {
    if (r.status === "queued" || r.status === "preparing" || r.status === "running" || r.status === "reviewing" || r.status === "landing") {
      r.status = "failed";
      r.error = "服务重启，运行已中断（可用同一任务重跑）";
      r.recoveredAt = new Date().toISOString();
      r.updatedAt = r.recoveredAt;
      n++;
      try { fs.appendFileSync(path.join(DB, "runs.jsonl"), JSON.stringify(r) + "\n", "utf8"); } catch (e) {}
    }
  });
  if (n) console.log("[store2] 已回收重启前的未完成运行 " + n + " 个");
  return n;
}

function load(kind) {
  const p = path.join(DB, kind + ".jsonl");
  let text = "";
  try { text = fs.readFileSync(p, "utf8"); } catch (e) { return; }
  text.split("\n").forEach((line) => {
    if (!line.trim()) return;
    let o;
    try { o = JSON.parse(line); } catch (e) { return; }
    if (!o || !o.id) return;
    idx[kind].set(o.id, o);
    if (kind === "runs") seq.run++;
    if (kind === "steps") seq.step++;
  });
}

function append(kind, obj) {
  const p = path.join(DB, kind + ".jsonl");
  fs.appendFileSync(p, JSON.stringify(obj) + "\n", "utf8");
  idx[kind].set(obj.id, obj);
  return obj;
}

function update(kind, obj) {
  // JSONL 只追加：更新即追加一条同 id 的新版本，读取时后者覆盖前者
  const p = path.join(DB, kind + ".jsonl");
  fs.appendFileSync(p, JSON.stringify(obj) + "\n", "utf8");
  idx[kind].set(obj.id, obj);
  return obj;
}

/* ---------- runs ---------- */
function saveRun(run) { return update("runs", run); }
function getRun(runId) { return idx.runs.get(runId) || null; }
function listRuns(userId, limit) {
  const all = Array.from(idx.runs.values())
    .filter((r) => !userId || r.userId === userId)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return all.slice(0, limit || 50);
}

/* ---------- steps ---------- */
function addStep(step) { seq.step++; return append("steps", step); }
function saveStep(step) { return update("steps", step); }
function stepsOf(runId) {
  return Array.from(idx.steps.values())
    .filter((s) => s.runId === runId)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.nodeId.localeCompare(b.nodeId));
}

/* ---------- artifacts ---------- */
function addArtifact(a) { return append("artifacts", a); }
function artifactsOf(runId) {
  return Array.from(idx.artifacts.values()).filter((a) => a.runId === runId);
}

/* ---------- context packs ---------- */
function saveCtx(pack) { return update("ctxpacks", pack); }
function getCtx(id) { return idx.ctxpacks.get(id) || null; }

/* ---------- memory facts（文件真源另有 memory/facts.jsonl，这里存状态变更） ---------- */
function saveMemory(rec) { return update("memory", rec); }
function getMemory(id) { return idx.memory.get(id) || null; }
function listMemory(filter) {
  const f = filter || {};
  return Array.from(idx.memory.values()).filter((m) => {
    if (f.userId && m.userId && m.userId !== f.userId) return false;
    if (f.scope && m.scope !== f.scope) return false;
    if (f.status && m.status !== f.status) return false;
    return true;
  });
}

/* ---------- trace ---------- */
function trace(runId, evt) {
  try {
    const p = path.join(TRACE, String(runId).replace(/[^A-Za-z0-9_]/g, "") + ".jsonl");
    fs.appendFileSync(p, JSON.stringify(Object.assign({ ts: Date.now() }, evt)) + "\n", "utf8");
  } catch (e) {}
}
function readTrace(runId) {
  const p = path.join(TRACE, String(runId).replace(/[^A-Za-z0-9_]/g, "") + ".jsonl");
  try {
    return fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}

/* ---------- 快照（供全量备份/迁移核对） ---------- */
function snapshot() {
  const out = {};
  Object.keys(idx).forEach((k) => { out[k] = Array.from(idx[k].values()); });
  const p = path.join(DB, "snapshot.json");
  fs.writeFileSync(p, JSON.stringify({ at: new Date().toISOString(), counts: { runs: out.runs.length, steps: out.steps.length, artifacts: out.artifacts.length, ctxpacks: out.ctxpacks.length, memory: out.memory.length } }), "utf8");
  return out;
}

function stats() {
  return {
    runs: idx.runs.size, steps: idx.steps.size,
    artifacts: idx.artifacts.size, ctxpacks: idx.ctxpacks.size, memory: idx.memory.size
  };
}

module.exports = {
  ROOT, DB, TRACE, ensure, append, update,
  saveRun, getRun, listRuns,
  addStep, saveStep, stepsOf,
  addArtifact, artifactsOf,
  saveCtx, getCtx,
  saveMemory, getMemory, listMemory,
  trace, readTrace, snapshot, stats, compact, recoverOrphans, compactLog,
};