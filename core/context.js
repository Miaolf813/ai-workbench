// core/context.js — 工作记忆（M1）：Context Pack 装配、预算压缩、按节点渲染
// 解决缺陷 5：禁止再用字符串拼 carry；跨节点只传结构化包 + 引用。
const model = require("./model");

const DEFAULT_WINDOW = 128000; // token
const CAP_RATIO = 0.6;         // 工作记忆最多占上下文 60%
const CHARS_PER_TOKEN = 2.5;   // 中文场景保守估算

function approxTokens(text) {
  return Math.ceil(String(text || "").length / CHARS_PER_TOKEN);
}

function create(input) {
  const window = input.window || DEFAULT_WINDOW;
  return {
    id: model.id("ctx"),
    runId: input.runId || "",
    userId: input.userId || "",
    workspaceId: input.workspaceId || "default",
    goal: { text: String(input.task || ""), ref: "task:" + (input.taskId || "") },
    constraints: (input.constraints || []).map((c) => ({ text: String(c.text || c), ref: c.ref || "user" })),
    facts: (input.facts || []).map((f) => ({ text: f.text, ref: f.ref || "", from: f.from || "M4", confidence: f.confidence == null ? 0.9 : f.confidence })),
    decisions: [],
    openItems: (input.openItems || []).map((o) => ({ text: String(o.text || o), owner: o.owner || "user" })),
    artifacts: [],
    summary: "",
    budget: { window: window, cap: input.cap || CAP_RATIO, used: 0, chars: 0 },
    createdAt: model.now()
  };
}

function addDecision(pack, text, stepId) {
  pack.decisions.push({ text: String(text).slice(0, 400), step: stepId || "", at: model.now() });
  return pack;
}

function addArtifact(pack, art) {
  pack.artifacts.push({ id: art.id, kind: art.kind || "text", bytes: art.bytes || 0, ref: "artifact:" + art.id });
  return pack;
}

function setSummary(pack, text) {
  pack.summary = String(text || "").slice(0, 1200);
  return pack;
}

function serialize(pack) {
  const parts = [];
  parts.push("【目标】" + pack.goal.text);
  if (pack.constraints.length) parts.push("【约束】" + pack.constraints.map((c) => c.text).join("；"));
  if (pack.facts.length) parts.push("【已确认事实】\n" + pack.facts.map((f) => "- " + f.text + "（来源 " + f.ref + "）").join("\n"));
  if (pack.decisions.length) parts.push("【已定决策】\n" + pack.decisions.map((d) => "- " + d.text).join("\n"));
  if (pack.openItems.length) parts.push("【未决事项】\n" + pack.openItems.map((o) => "- " + o.text + "（待 " + o.owner + "）").join("\n"));
  if (pack.artifacts.length) parts.push("【产出引用】" + pack.artifacts.map((a) => a.kind + ":" + a.id).join(", "));
  if (pack.summary) parts.push("【过程摘要】" + pack.summary);
  return parts.join("\n\n");
}

// 预算压缩：超 cap 时按序降级，绝不静默截断（缺陷 5 的教训）
function compress(pack) {
  const capChars = Math.floor(pack.budget.window * pack.budget.cap * CHARS_PER_TOKEN);
  let text = serialize(pack);
  const actions = [];
  if (text.length <= capChars) {
    pack.budget.used = approxTokens(text);
    pack.budget.chars = text.length;
    return { pack: pack, text: text, actions: actions, overflow: false };
  }
  // ① 摘要压到 300 字
  if (pack.summary.length > 300) { pack.summary = pack.summary.slice(0, 300) + "…"; actions.push("摘要压至300字"); }
  // ② 决策只留最近 5 条
  if (pack.decisions.length > 5) { pack.decisions = pack.decisions.slice(-5); actions.push("决策仅留最近5条"); }
  // ③ 事实按置信度×保留前 20
  if (pack.facts.length > 20) {
    pack.facts = pack.facts.slice().sort((a, b) => (b.confidence || 0) - (a.confidence || 0)).slice(0, 20);
    actions.push("事实仅留置信度前20");
  }
  // ④ 产出只留引用（去掉任何内联正文）
  pack.artifacts = pack.artifacts.map((a) => ({ id: a.id, kind: a.kind, bytes: a.bytes, ref: a.ref }));
  actions.push("产出仅留引用");
  text = serialize(pack);
  if (text.length > capChars) {
    // ⑤ 仍超：明确报错，要求拆任务（不截断）
    pack.budget.used = approxTokens(text);
    pack.budget.chars = text.length;
    return { pack: pack, text: text, actions: actions, overflow: true, error: "工作记忆超出预算 " + Math.round(capChars / CHARS_PER_TOKEN) + " token，请拆分任务" };
  }
  pack.budget.used = approxTokens(text);
  pack.budget.chars = text.length;
  return { pack: pack, text: text, actions: actions, overflow: false };
}

// 按节点渲染输入：ctx 必带，其余键取 board 里的对应文本
function render(pack, keys, board) {
  const list = keys && keys.length ? keys : ["ctx"];
  const out = [];
  list.forEach((k) => {
    if (k === "ctx") out.push(serialize(pack));
    else if (board && board[k] != null && board[k] !== "") out.push("【" + k + "】\n" + board[k]);
  });
  return out.join("\n\n---\n\n");
}

module.exports = { create, addDecision, addArtifact, setSummary, serialize, compress, render, approxTokens, DEFAULT_WINDOW, CAP_RATIO };