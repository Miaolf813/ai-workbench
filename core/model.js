// core/model.js — 领域模型与状态机（NEOPS AI 工作台 v2）
// 唯一职责：定义实体、ID、合法状态迁移。非法迁移一律抛错，不散落 if 判断。
const crypto = require("crypto");

const STATES = {
  run: {
    queued: ["preparing", "cancelled", "failed"],
    preparing: ["running", "failed", "cancelled"],
    running: ["reviewing", "landing", "done", "failed", "cancelled"],
    reviewing: ["landing", "done", "failed", "cancelled"],
    landing: ["done", "failed", "cancelled"],
    done: [], failed: [], cancelled: []
  },
  step: {
    pending: ["ready", "skipped", "cancelled"],
    ready: ["running", "skipped", "cancelled"],
    running: ["done", "failed", "cancelled"],
    done: [], failed: [], skipped: [], cancelled: []
  }
};

const TERMINAL = {
  run: new Set(["done", "failed", "cancelled"]),
  step: new Set(["done", "failed", "skipped", "cancelled"])
};

function can(kind, from, to) {
  const table = STATES[kind];
  if (!table) throw new Error("未知状态机: " + kind);
  if (!(from in table)) throw new Error("未知源状态: " + kind + "." + from);
  return table[from].indexOf(to) >= 0;
}

function transition(obj, kind, to) {
  if (!obj) throw new Error("状态迁移对象为空");
  const from = obj.status || "pending";
  if (!can(kind, from, to)) {
    throw new Error("非法状态迁移 " + kind + ": " + from + " -> " + to);
  }
  obj.status = to;
  obj.updatedAt = new Date().toISOString();
  return obj;
}

function isTerminal(kind, status) {
  return TERMINAL[kind] ? TERMINAL[kind].has(status) : false;
}

function id(prefix) {
  const t = Date.now().toString(36);
  const r = crypto.randomBytes(4).toString("hex");
  return (prefix || "id") + "_" + t + r;
}

function now() { return new Date().toISOString(); }

function makeRun(input) {
  return {
    id: id("run"),
    taskId: input.taskId || id("task"),
    sessionId: input.sessionId || "",
    workspaceId: input.workspaceId || "default",
    templateId: input.templateId || "dispatch",
    title: String(input.title || input.task || "").slice(0, 120),
    task: String(input.task || ""),
    agentIds: input.agentIds || [],
    ctxId: input.ctxId || "",
    status: "queued",
    budget: input.budget || { maxTokens: 200000 },
    usage: { tokens: 0, ms: 0 },
    verdict: null,
    final: "",
    error: "",
    userId: input.userId || "",
    createdAt: now(),
    updatedAt: now()
  };
}

function makeStep(input) {
  return {
    id: id("step"),
    runId: input.runId,
    nodeId: input.nodeId,
    role: input.role || "worker",
    agentId: input.agentId || "",
    agentName: input.agentName || "",
    status: "pending",
    attempt: 1,
    inputRef: input.inputRef || "",
    inputChars: 0,
    output: "",
    error: "",
    tokens: 0,
    ms: 0,
    verdict: null,
    skillIds: [],
    createdAt: now(),
    updatedAt: now()
  };
}

module.exports = { STATES, can, transition, isTerminal, id, now, makeRun, makeStep };