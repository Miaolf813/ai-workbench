// core/skills.js — 技能记忆（M3）：技能包索引、命中排序、按需加载、调用留痕、效果统计、从成功运行固化
// 渐进披露：常驻只读 index.json；命中后才读 SKILL.md 正文；references/ 更深材料由步骤按需取。
const fs = require("fs");
const path = require("path");
const model = require("./model");

const ROOT = path.resolve(__dirname, "..");
const DIR = path.join(ROOT, "skills");
const INDEX = path.join(DIR, "index.json");
const STATS = path.join(DIR, "_stats.json");

let index = [];
let stats = {};

function parseFront(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const fm = {};
  if (m) {
    m[1].split(/\r?\n/).forEach((line) => {
      const mm = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
      if (!mm) return;
      let v = mm[2].trim();
      if (/^\[.*\]$/.test(v)) {
        try { v = JSON.parse(v.replace(/'/g, '"')); } catch (e) { v = v.slice(1, -1).split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")); }
      }
      fm[mm[1]] = v;
    });
  }
  return fm;
}

function scan() {
  try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) {}
  let dirs = [];
  try { dirs = fs.readdirSync(DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (e) {}
  index = dirs.map((name) => {
    const file = path.join(DIR, name, "SKILL.md");
    if (!fs.existsSync(file)) return null;
    let text = "";
    try { text = fs.readFileSync(file, "utf8"); } catch (e) { return null; }
    const fm = parseFront(text);
    const st = stats[name] || { uses: 0, pass: 0, fail: 0, lastUsed: "" };
    const total = st.pass + st.fail;
    return {
      id: name,
      name: fm.name || name,
      version: fm.version || "1.0.0",
      triggers: toArr(fm.triggers),
      tags: toArr(fm.tags),
      inputs: toArr(fm.inputs),
      outputs: toArr(fm.outputs),
      checks: toArr(fm.checks),
      path: path.join(DIR, name, "SKILL.md"),
      bytes: Buffer.byteLength(text, "utf8"),
      uses: st.uses || 0,
      successRate: total ? Math.round((st.pass / total) * 100) : null,
      lastUsed: st.lastUsed || ""
    };
  }).filter(Boolean);
  try { fs.writeFileSync(INDEX, JSON.stringify(index, null, 2), "utf8"); } catch (e) {}
  return index;
}

function toArr(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v;
  return String(v).split(/[,，;；]/).map((x) => x.trim()).filter(Boolean);
}

function loadStats() {
  try { stats = JSON.parse(fs.readFileSync(STATS, "utf8") || "{}"); } catch (e) { stats = {}; }
}

function saveStats() {
  try { fs.writeFileSync(STATS, JSON.stringify(stats, null, 2), "utf8"); } catch (e) {}
}

function ensure() { loadStats(); scan(); return index; }

// 命中排序：触发词精确命中权重最高，其次标签，再乘成功率与新鲜度
function match(task, limit) {
  const t = String(task || "").toLowerCase();
  const scored = index.map((s) => {
    let score = 0, why = [];
    s.triggers.forEach((k) => { if (k && t.indexOf(String(k).toLowerCase()) >= 0) { score += 6; why.push("触发词:" + k); } });
    s.tags.forEach((k) => { if (k && t.indexOf(String(k).toLowerCase()) >= 0) { score += 2; why.push("标签:" + k); } });
    if (s.successRate != null) score += (s.successRate - 50) / 25;
    if (s.lastUsed) {
      const days = (Date.now() - new Date(s.lastUsed).getTime()) / 86400000;
      if (days < 14) score += 1;
    }
    return { skill: s, score: score, why: why };
  }).filter((x) => x.score > 2).sort((a, b) => b.score - a.score).slice(0, limit || 3);
  return scored;
}

function safeId(id) {
  const s = String(id || "");
  if (!s || s.length > 64 || /[\/\\:\0*?"<>|]/.test(s) || s === "." || s === "..") return "";
  return s;   // 兼容中文 id：只挡路径分隔符与穿越，不再用 ASCII 白名单（旧实现会把中文 id 清成空串）
}

function body(id) {
  const sid = safeId(id);
  if (!sid) return "";
  const p = path.join(DIR, sid, "SKILL.md");
  try { return fs.readFileSync(p, "utf8"); } catch (e) { return ""; }
}

// 命中后读取正文，生成注入块（只对 Top N 生效）
function buildInjection(task, limit) {
  const hits = match(task, limit || 3);
  if (!hits.length) return { text: "", hits: [] };
  const parts = ["【技能注入】本次命中以下技能，按其中步骤执行；与技能冲突时以技能为准："];
  const used = [];
  hits.forEach((h) => {
    const b = body(h.skill.id);
    const core = b.replace(/^---[\s\S]*?---/, "").trim().slice(0, 1800);
    parts.push("\n### 技能：" + h.skill.name + " v" + h.skill.version + "（" + h.why.join("，") + "）\n" + core);
    used.push({ id: h.skill.id, name: h.skill.name, why: h.why.join("，"), version: h.skill.version });
  });
  return { text: parts.join("\n"), hits: used };
}

function recordUse(ids, ok) {
  (ids || []).forEach((id) => {
    const s = stats[id] || { uses: 0, pass: 0, fail: 0, lastUsed: "" };
    s.uses = (s.uses || 0) + 1;
    if (ok) s.pass = (s.pass || 0) + 1; else s.fail = (s.fail || 0) + 1;
    s.lastUsed = model.now();
    stats[id] = s;
  });
  saveStats();
  scan();
}

// 从成功运行固化技能草案（对应「同类任务连续两次成功」的沉淀动作，由人工确认后入库）
function solidifyFromRun(run, steps, opts) {
  const ok = steps.filter((s) => s.status === "done" && s.output);
  if (!ok.length) throw new Error("本次运行没有可固化的成功步骤");
  const idBase = String((opts && opts.id) || run.title || "skill").replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "skill";
  // 同一任务的重复固化 → 升版本覆盖，不再生成 -2/-3/-4 的碎片技能
  const norm = (x) => String(x || "").replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, "").slice(0, 12);
  const taskKey = norm(run.task);
  const dup = index.find((s) => s.id === idBase || (s.triggers || []).some((t) => norm(t) === taskKey));
  const sameTask = !!dup && (dup.triggers || []).some((t) => norm(t) === taskKey);
  let id = idBase, n = 1;
  if (sameTask) {
    id = dup.id;
  } else {
    while (fs.existsSync(path.join(DIR, id))) { id = idBase + "-" + (++n); }
  }
  const prevVer = sameTask ? (parseFloat(String(dup.version).replace(/[^0-9.]/g, "")) || 1) : 0;
  const nextVer = (prevVer ? prevVer + 0.1 : 1).toFixed(1);
  const dir = path.join(DIR, id);
  fs.mkdirSync(path.join(dir, "references"), { recursive: true });
  const taskWords = String(run.task || "").slice(0, 30);
  const bodyText = [
    "---",
    "name: " + (opts && opts.name ? opts.name : run.title || id),
    "version: " + nextVer,
    "triggers: [" + JSON.stringify(taskWords) + "]",
    "tags: [自动生成]",
    "inputs: [任务描述]",
    "outputs: [文本产出]",
    "checks: [" + JSON.stringify("产出覆盖任务全部要求") + "]",
    "source_run: " + run.id,
    "created: " + model.now(),
    "---",
    "",
    "## 适用场景",
    taskWords || "（未填写）",
    "",
    "## 步骤（由成功运行固化）",
    ok.map((s, i) => (i + 1) + ". [" + s.role + ":" + s.agentName + "] " + String(s.output).replace(/\s+/g, " ").slice(0, 300)).join("\n"),
    "",
    "## 检查项",
    "- 产出覆盖任务全部要求",
    "- 结论可验证、无未标注的推断",
    "",
    "## 失败教训",
    "（待补充）"
  ].join("\n");
  fs.writeFileSync(path.join(dir, "SKILL.md"), bodyText, "utf8");
  fs.writeFileSync(path.join(dir, "references", "run-" + run.id + ".md"), "# 来源运行\n\n任务：" + run.task + "\n\n终稿：\n" + (run.final || ""), "utf8");
  scan();
  return { id: id, path: path.join(dir, "SKILL.md") };
}

module.exports = { ensure, scan, match, body, buildInjection, recordUse, solidifyFromRun, list: () => index };