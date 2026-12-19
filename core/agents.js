// core/agents.js — Agent 注册表（L1 接入层）：谁可被调用、能力标签、健康、成本、配额、降级链
// 解决缺陷：原先 AI 只能靠页面卡片临时定义，没有身份、没有健康、没有成本。
const fs = require("fs");
const path = require("path");
const model = require("./model");

const ROOT = path.resolve(__dirname, "..");
const FILE = path.join(ROOT, "data", "agents.json");

let reg = { agents: [], updatedAt: "" };

function ensure(providers) {
  try {
    if (fs.existsSync(FILE)) {
      reg = JSON.parse(fs.readFileSync(FILE, "utf8") || '{"agents":[]}');
    }
  } catch (e) { reg = { agents: [] }; }
  if (!reg.agents || !reg.agents.length) {
    reg.agents = Object.keys(providers || {}).map((k) => ({
      id: k,
      name: (providers[k].label || k),
      provider: k,
      model: providers[k].model || "",
      kind: providers[k].queue ? "queue-node" : (providers[k].noKey ? "local" : "model"),
      caps: guessCaps(k),
      costPer1k: providers[k].costPer1k || 0,
      quota: { concurrency: 2, dayTokens: 2000000 },
      fallback: [],
      enabled: true,
      health: { status: "unknown", ok: 0, fail: 0, lastAt: "", lastMs: 0 }
    }));
    save();
  }
  // 自动接入执行节点：注册表缺队列型执行节点（如 WorkBuddy）时自动补入；已有条目的 kind 统一为 queue-node
  let dirty = false;
  for (const k of Object.keys(providers || {})) {
    const p = providers[k];
    if (!p || !p.queue) continue;
    if (!reg.agents.some((a) => a.id === k || a.provider === k)) {
      reg.agents.unshift({ id: k, name: p.label || k, provider: k, model: p.model || "", kind: "queue-node", caps: guessCaps(k), costPer1k: 0, quota: { concurrency: 1, dayTokens: 2000000 }, fallback: [], enabled: true, health: { status: "unknown", ok: 0, fail: 0, lastAt: "", lastMs: 0 } });
      dirty = true;
    }
  }
  for (const a of reg.agents) {
    const p = (providers || {})[a.provider] || {};
    if (p.queue && a.kind !== "queue-node") { a.kind = "queue-node"; dirty = true; }
  }
  if (dirty) save();
  return reg;
}

function guessCaps(k) {
  const p = String(k).toLowerCase();
  const caps = ["text"];
  if (["deepseek", "doubao", "kimi", "qwen", "openai", "openrouter", "glm"].some((x) => p.indexOf(x) >= 0)) caps.push("reasoning", "code");
  if (["doubao", "qwen", "glm", "openai"].some((x) => p.indexOf(x) >= 0)) caps.push("vision");
  if (p.indexOf("ollama") >= 0) caps.push("local");
  if (p.indexOf("workbuddy") >= 0) caps.push("tool", "code", "reasoning");
  return caps;
}

function save() {
  reg.updatedAt = model.now();
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(reg, null, 2), "utf8"); } catch (e) {}
}

function list() { return reg.agents; }
function get(id) { return reg.agents.find((a) => a.id === id) || null; }

function upsert(input) {
  const cur = get(input.id);
  if (cur) { Object.assign(cur, input, { id: cur.id }); save(); return cur; }
  const rec = Object.assign({ id: input.id || model.id("ag"), health: { status: "unknown", ok: 0, fail: 0, lastAt: "", lastMs: 0 }, enabled: true }, input);
  reg.agents.push(rec); save(); return rec;
}

function record(id, ok, ms) {
  const a = get(id);
  if (!a) return;
  a.health.ok = (a.health.ok || 0) + (ok ? 1 : 0);
  a.health.fail = (a.health.fail || 0) + (ok ? 0 : 1);
  a.health.lastAt = model.now();
  a.health.lastMs = ms || 0;
  const total = a.health.ok + a.health.fail;
  const rate = total ? a.health.ok / total : 0;
  a.health.status = total < 2 ? "unknown" : (rate >= 0.8 ? "ok" : rate >= 0.5 ? "degraded" : "down");
  save();
}

// 解析参与 AI：按 id 取注册项，附加运行时所需字段
function resolve(ids, providers) {
  return (ids || []).map((x) => {
    const a = get(x);
    if (a) {
      if (a.enabled === false) return null;     // 已停用的 Agent 不允许被调用
      return Object.assign({}, a, { baseUrl: a.baseUrl || (providers[a.provider] || {}).baseUrl || "", queue: !!(providers[a.provider] || {}).queue, noKey: !!(providers[a.provider] || {}).noKey });
    }
    const p = (providers || {})[x];
    if (!p) return null;
    return { id: x, name: p.label || x, provider: x, model: p.model || "", baseUrl: p.baseUrl || "", queue: !!p.queue, noKey: !!p.noKey, caps: guessCaps(x), health: { status: "unknown" } };
  }).filter(Boolean);
}

// 降级链：主 Agent 失败时按 fallback 顺序换人（未配置则用同 caps 且健康的模型）
function fallbacks(agent, providers) {
  const chain = (agent.fallback || []).map((id) => get(id)).filter((a) => a && a.enabled !== false);
  if (chain.length) return chain.map((a) => Object.assign({}, a, { baseUrl: a.baseUrl || (providers[a.provider] || {}).baseUrl || "", queue: !!(providers[a.provider] || {}).queue, noKey: !!(providers[a.provider] || {}).noKey }));
  const caps = agent.caps || ["text"];
  return reg.agents.filter((a) => a.id !== agent.id && a.enabled !== false && a.kind !== "queue-node" &&
    (a.health.status === "ok" || a.health.status === "unknown") &&
    (a.caps || []).some((c) => caps.indexOf(c) >= 0))       // 兜底必须能力交集，避免把视觉/本地模型顶到文本推理位
    .slice(0, 2)
    .map((a) => Object.assign({}, a, { baseUrl: a.baseUrl || (providers[a.provider] || {}).baseUrl || "", queue: !!(providers[a.provider] || {}).queue, noKey: !!(providers[a.provider] || {}).noKey }));
}

module.exports = { ensure, list, get, upsert, record, resolve, fallbacks, save };