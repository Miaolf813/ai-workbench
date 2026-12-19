// core/memory.js — 记忆层：M2 会话 / M4 长期（facts + MEMORY.md），M1 由 context.js 负责，M3 由 skills.js 负责
// 设计要点：文件即真源（可读、可 git、可删）；写入分「自动低风险」与「必须确认」两档，防止 AI 把猜测写成事实。
const fs = require("fs");
const path = require("path");
const model = require("./model");

const ROOT = path.resolve(__dirname, "..");
const MEM = path.join(ROOT, "memory");
const FACTS = path.join(MEM, "facts.jsonl");
const PENDING = path.join(MEM, "pending.json");
const SESS = path.join(MEM, "sessions.jsonl");

let facts = new Map();
let pending = [];

function ensure() {
  try { fs.mkdirSync(MEM, { recursive: true }); } catch (e) {}
  if (!fs.existsSync(FACTS)) fs.writeFileSync(FACTS, "", "utf8");
  if (!fs.existsSync(SESS)) fs.writeFileSync(SESS, "", "utf8");
  try { fs.readFileSync(FACTS, "utf8").split("\n").forEach((l) => { if (!l.trim()) return; let o; try { o = JSON.parse(l); } catch (e) { return; } if (o && o.id) facts.set(o.id, o); }); } catch (e) {}
  try { pending = JSON.parse(fs.readFileSync(PENDING, "utf8") || "[]"); } catch (e) { pending = []; }
}

function persist() {
  try {
    fs.writeFileSync(FACTS, Array.from(facts.values()).map((f) => JSON.stringify(f)).join("\n") + "\n", "utf8");
    fs.writeFileSync(PENDING, JSON.stringify(pending.slice(-200), null, 2), "utf8");
  } catch (e) {}
}

function memFile(scope, key) {
  const safe = String(key || "default").replace(/[^A-Za-z0-9_-]/g, "_");
  const dir = path.join(MEM, scope, safe);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  return path.join(dir, "MEMORY.md");
}

function tokenize(text) {
  return String(text || "").toLowerCase().split(/[^0-9a-zA-Z\u4e00-\u9fa5]+/).filter((w) => w.length >= 2).slice(0, 60);
}

function score(fact, words, task) {
  let s = (fact.confidence || 0.7) * 2;
  const t = String(fact.text || "").toLowerCase();
  words.forEach((w) => { if (t.indexOf(w) >= 0) s += 2; });
  if (fact.kind === "rule") s += 1.5;         // 口径/禁忌类天然优先
  if (fact.hits) s += Math.min(2, fact.hits * 0.2);
  if (fact.lastHit) {
    const days = (Date.now() - new Date(fact.lastHit).getTime()) / 86400000;
    if (days < 30) s += 1;
    if (days > 90 && (fact.confidence || 0) < 0.6) s -= 2;
  }
  if (task && t && String(task).indexOf(t) >= 0) s += 5;
  return s;
}

function retrieve(userId, task, limit) {
  const words = tokenize(task);
  const list = Array.from(facts.values()).filter((f) => {
    if (f.status === "deleted") return false;
    if (f.scope === "user") return !!(userId && f.ownerId === userId);   // 个人记忆只对本人可见
    return true;
  });
  list.forEach((f) => { f._s = score(f, words, task); });
  const top = list.filter((f) => f._s > 1.2).sort((a, b) => b._s - a._s).slice(0, limit || 8);
  return top.map((f) => { f._s = undefined; return f; });
}

function markHit(list) {
  (list || []).forEach((f) => {
    const cur = facts.get(f.id);
    if (!cur) return;
    cur.hits = (cur.hits || 0) + 1;
    cur.lastHit = model.now();
  });
  if ((list || []).length) persist();
}

function readMemFile(scope, key) {
  const p = memFile(scope, key);
  try { return fs.readFileSync(p, "utf8"); } catch (e) { return ""; }
}

function appendMemFile(scope, key, line) {
  const p = memFile(scope, key);
  try { fs.appendFileSync(p, (fs.existsSync(p) ? "" : "# 长期记忆 · " + scope + "/" + key + "\n\n") + line + "\n", "utf8"); return true; } catch (e) { return false; }
}

function add(input) {
  const rec = {
    id: model.id("f"),
    scope: input.scope || "project",
    ownerId: input.ownerId || "",
    kind: input.kind || "fact",           // fact / pref / rule
    text: String(input.text || "").slice(0, 800),
    source: input.source || "manual",
    confidence: input.confidence == null ? 0.9 : input.confidence,
    status: input.status || "active",
    hits: 0,
    lastHit: "",
    createdAt: model.now()
  };
  if (!rec.text) throw new Error("记忆内容为空");
  // 去重：同 scope 内字符相似度 > 0.85 视为重复
  const dup = Array.from(facts.values()).find((f) => f.scope === rec.scope && f.ownerId === rec.ownerId && f.status !== "deleted" && similar(f.text, rec.text) > 0.85);
  if (dup) { dup.hits = (dup.hits || 0) + 1; persist(); return Object.assign({ duplicated: true }, dup); }
  // 冲突：同主题（前 12 字相同）旧条目置 superseded，不删除
  Array.from(facts.values()).forEach((f) => {
    if (f.scope === rec.scope && f.ownerId === rec.ownerId && f.status === "active" && f.id !== rec.id && f.text.slice(0, 12) === rec.text.slice(0, 12) && similar(f.text, rec.text) < 0.6) {
      f.status = "superseded"; f.supersededAt = model.now();
    }
  });
  facts.set(rec.id, rec);
  persist();
  if (rec.scope === "user") appendMemFile("user", rec.ownerId || "default", "- [" + rec.kind + "] " + rec.text);
  if (rec.scope === "project") appendMemFile("project", input.projectId || "default", "- [" + rec.kind + "] " + rec.text);
  return rec;
}

function similar(a, b) {
  const A = String(a), B = String(b);
  if (!A || !B) return 0;
  const setB = new Set(B.split(""));
  let hit = 0;
  new Set(A.split("")).forEach((c) => { if (setB.has(c)) hit++; });
  return hit / Math.max(1, new Set(A.split("")).size);
}

function propose(userId, run, finalText, steps) {
  // 从产出中抽取「事实：」「记住：」「口径：」三类的显式声明，其余不臆测
  const texts = [finalText].concat((steps || []).map((s) => s.output || ""));
  const out = [];
  texts.forEach((t) => {
    String(t || "").split(/\r?\n/).forEach((line) => {
      const m = /^[\s\-*•·\d.、)）>]*(?:[【\[]?\s*)?(事实|记住|口径|禁忌|规则)\s*[:：]\s*(.{6,200}?)[\s*）)]*$/.exec(line);
      if (!m) return;
      const val = m[2].trim().replace(/^[*_`\s【\[]+/, "").replace(/[*_`\s】\]]+$/, "");
      if (val.length < 6) return;
      if (out.some((o) => o.text === val)) return;
      out.push({
        id: model.id("p"),
        runId: run.id, userId: userId,
        kind: m[1] === "事实" ? "fact" : (m[1] === "禁忌" || m[1] === "规则" ? "rule" : "pref"),
        text: val,
        scopeHint: "project",
        source: "run:" + run.id,
        createdAt: model.now()
      });
    });
  });
  const fresh = out.filter((o) => !Array.from(facts.values()).some((f) => f.status !== "deleted" && similar(f.text, o.text) > 0.85));
  pending = pending.concat(fresh).slice(-200);
  persist();
  return fresh;
}

function listPending(userId) {
  return pending.filter((p) => !userId || p.userId === userId);
}

function confirmPending(id, scope, ownerId, projectId) {
  const i = pending.findIndex((p) => p.id === id);
  if (i < 0) throw new Error("待确认记忆不存在");
  const p = pending[i];
  const sc = scope || p.scopeHint || "project";
  const rec = add({ scope: sc, ownerId: sc === "user" ? (ownerId || p.userId || "") : "", kind: p.kind, text: p.text, source: p.source, confidence: 0.95, projectId: projectId });
  pending.splice(i, 1);
  persist();
  return rec;
}

function getFact(id) { return facts.get(id) || null; }

function rejectPending(id) {
  pending = pending.filter((p) => p.id !== id);
  persist();
  return true;
}

function remove(id) {
  const f = facts.get(id);
  if (!f) return false;
  f.status = "deleted";
  f.deletedAt = model.now();
  persist();
  return true;
}

function search(q, userId) {
  const words = tokenize(q);
  if (!words.length) return [];
  return Array.from(facts.values()).filter((f) => {
    if (f.status !== "active") return false;
    if (f.scope === "user") return !!(userId && f.ownerId === userId);
    return true;
  })
    .map((f) => { f._s = score(f, words, q); return f; })
    .filter((f) => f._s > 2).sort((a, b) => b._s - a._s).slice(0, 30)
    .map((f) => { f._s = undefined; return f; });
}

// 注入块：每次 Run 开场，用户可见可关（对应「记忆不能是黑箱」）
function buildInjection(userId, task, projectKey, opts) {
  const items = retrieve(userId, task, (opts && opts.limit) || 8);
  markHit(items);
  const memMd = readMemFile("project", projectKey || "default");
  const bullets = memMd.split(/\r?\n/).filter((l) => /^\s*-\s+\[/.test(l)).slice(-12);
  const lines = [];
  items.forEach((f) => {
    lines.push("· [" + (f.scope === "user" ? "用户" : f.scope === "org" ? "组织" : "项目") + "·" + f.kind + "] " + f.text + "（来源 " + (f.source || f.id) + "，置信度 " + (f.confidence || 0.9) + "）");
  });
  bullets.forEach((b) => { if (lines.length < 16) lines.push("· [项目记忆] " + b.replace(/^\s*-\s+\[[^\]]*\]\s*/, "")); });
  return {
    text: lines.length ? "【记忆注入】\n" + lines.join("\n") : "",
    items: items.map((f) => ({ id: f.id, text: f.text, scope: f.scope, kind: f.kind, source: f.source, confidence: f.confidence })),
    count: items.length
  };
}

/* ---------- 会话记忆（M2） ---------- */
function appendSession(sess) {
  try { fs.appendFileSync(SESS, JSON.stringify(sess) + "\n", "utf8"); } catch (e) {}
}
function listSessions(userId, limit) {
  try {
    return fs.readFileSync(SESS, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter((x) => x && (!userId || x.userId === userId)).slice(-(limit || 20)).reverse();
  } catch (e) { return []; }
}

module.exports = { ensure, retrieve, markHit, add, search, propose, listPending, confirmPending, rejectPending, remove, getFact, buildInjection, readMemFile, appendMemFile, appendSession, listSessions, factsCount: () => Array.from(facts.values()).filter((f) => f.status === "active").length };