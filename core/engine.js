// core/engine.js — DAG 解释器：把「模板 + 参与者 + Context Pack」编译成可执行图
// 解决缺陷 1、2、4：编排不再写在 if/else 里，角色不再靠数组下标，步骤全部落盘且可取消/重试。
const fs = require("fs");
const path = require("path");
const model = require("./model");
const ctxlib = require("./context");
const store2 = require("./store2");

const TPL_DIR = path.resolve(__dirname, "..", "templates");
const VERDICT_RE = /<<<VERDICT>>>\s*(PASS|FAIL)\s*<<<END>>>/g;
const EXEC_RE = /<<<EXEC>{1,3}\s*([\s\S]*?)\s*(?:<<<END>>>|<\/EXEC>>>)/g;

function listTemplates() {
  try {
    return fs.readdirSync(TPL_DIR).filter((f) => f.endsWith(".json")).map((f) => {
      const t = JSON.parse(fs.readFileSync(path.join(TPL_DIR, f), "utf8"));
      return { id: t.id || f.replace(/\.json$/, ""), name: t.name, desc: t.desc, nodes: (t.nodes || []).length, version: t.version || 1 };
    });
  } catch (e) { return []; }
}

function loadTemplate(id) {
  const safe = String(id || "dispatch").replace(/[^A-Za-z0-9_-]/g, "");
  const p = path.join(TPL_DIR, safe + ".json");
  if (!fs.existsSync(p)) throw new Error("模板不存在: " + safe);
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function lastVerdict(text) {
  const ms = [...String(text || "").matchAll(VERDICT_RE)];
  return ms.length ? ms[ms.length - 1][1] : null;
}

function extractOps(text) {
  const ops = [];
  let m;
  EXEC_RE.lastIndex = 0;
  while ((m = EXEC_RE.exec(String(text || "")))) {
    const bodyText = m[1].replace(/^[ \t]*```[a-zA-Z]*\s*\n/, "").replace(/\n[ \t]*```\s*$/, "").trim();
    try {
      const parsed = JSON.parse(bodyText);
      if (Array.isArray(parsed)) ops.push.apply(ops, parsed); else ops.push(parsed);
    } catch (e) { ops.push({ __invalid: true, error: "落地指令 JSON 解析失败: " + e.message }); }
  }
  return ops;
}

// 角色绑定：first / rest / second-or-first / all，替代 agents[i] 隐式约定
function bind(tpl, agents) {
  const b = tpl.bind || {};
  const pick = (rule) => {
    const r = String(rule || "").toLowerCase();
    if (r === "first") return agents[0] ? [agents[0]] : [];
    if (r === "rest") return agents.length > 1 ? agents.slice(1) : agents.slice(0, 1);
    if (r === "second-or-first") return agents.length > 1 ? [agents[1]] : agents.slice(0, 1);
    if (r === "all") return agents;
    return agents;
  };
  const roles = {};
  roles.chief = pick((b.chief && b.chief.pick) || "first");
  roles.workers = pick((b.workers && b.workers.pick) || "rest");
  roles.reviewer = pick((b.reviewer && b.reviewer.pick) || "second-or-first");
  roles.router = pick((b.router && b.router.pick) || "first");
  roles.synthesizer = pick((b.synthesizer && b.synthesizer.pick) || "first");
  return roles;
}

function sysFor(role, agent) {
  const base = "你是协同工作流中的 AI 成员「" + (agent && agent.name || "AI") + "」，当前角色为「" + role + "」。用中文输出，务实、结构化、可被下一位成员直接使用。";
  const map = {
    dispatcher: "你的任务是把任务拆解为给执行节点的明确工作指令：要改什么、达成什么标准、验收要点。只输出工作指令本身。",
    worker: "你的任务是独立完成分配到的任务，输出结论、依据与可执行步骤。",
    reviewer: "你的任务是逐条核对产出是否满足原始任务与派发指令，指出不达标项。最后一行必须且只能输出 <<<VERDICT>>>PASS<<<END>>> 或 <<<VERDICT>>>FAIL<<<END>>>。",
    synthesizer: "你的任务是综合多份答案，去重、取长补短，并明确标注共识与分歧。",
    critic: "你的任务是严格评审，给出可定位到段落的具体问题与修改建议，不要重写全文。",
    revisor: "你的任务是依据评审意见修订，输出完整终稿。",
    router: "你的任务是分析任务并决定由哪些候选执行者参与，只输出要选用的序号（逗号分隔）与一句理由。",
    planner: "你的任务是产出可评审的方案稿（目标、范围、步骤、验收标准、风险），不执行、不改文件。"
  };
  return base + "\n" + (map[role] || map.worker);
}

async function run(opts) {
  const run = opts.run;
  const tpl = loadTemplate(run.templateId);
  const agents = opts.agents || [];
  if (!agents.length) throw new Error("未选择任何 AI");
  const roles = bind(tpl, agents);
  const emit = opts.emit || function () {};
  const invoke = opts.invoke;
  const fallbacksFor = opts.fallbacksFor || function () { return []; };
  const isCancelled = opts.isCancelled || function () { return false; };
  const ctxPack = opts.ctxPack;

  const steps = [];
  const board = { ctx: ctxlib.serialize(ctxPack) };
  if (opts.memoryBlock) board.ctx = opts.memoryBlock + "\n\n" + board.ctx;
  if (opts.skillBlock) board.ctx = board.ctx + "\n\n" + opts.skillBlock;
  let budgetUsed = 0;
  const maxTokens = (run.budget && run.budget.maxTokens) || 200000;

  const usedSkills = (opts.skillHits || []).map((s) => s.id);

  async function execNode(node, agent, inputText, extra) {
    const st = model.makeStep({ runId: run.id, nodeId: node.id + (extra && extra.suffix ? extra.suffix : ""), role: node.role, agentId: agent.id, agentName: agent.name, inputRef: (node.input || []).join("+") });
    st.inputChars = inputText.length;
    st.skillIds = usedSkills;
    model.transition(st, "step", "ready");
    store2.addStep(st);
    model.transition(st, "step", "running");
    store2.saveStep(st);
    emit("node_start", { stepId: st.id, nodeId: st.nodeId, role: node.role, agent: agent.name, agentId: agent.id, inputChars: st.inputChars });
    const t0 = Date.now();
    let out = { output: "", tokens: 0, error: "" };
    const attempts = [];
    const chain = [agent].concat(fallbacksFor(agent));
    for (let i = 0; i < chain.length && i < 3; i++) {
      const a = chain[i];
      try {
        out = await invoke(a, { system: sysFor(node.role, a), user: inputText, temperature: node.temperature == null ? 0.4 : node.temperature, maxTokens: node.maxTokens || 4000 }, { runId: run.id, nodeId: node.id });
        attempts.push({ agent: a.name || a.id, ok: !out.error, error: out.error || "" });
        if (!out.error) break;
      } catch (e) {
        attempts.push({ agent: a.name || a.id, ok: false, error: e.message });
        out = { output: "", tokens: 0, error: e.message };
      }
      if (isCancelled()) break;
    }
    const ms = Date.now() - t0;
    const tokens = out.tokens || ctxlib.approxTokens(out.output);
    budgetUsed += tokens;
    st.output = String(out.output || "").slice(0, 60000);
    st.tokens = tokens;
    st.ms = ms;
    st.attempts = attempts;
    st.verdict = node.require === "VERDICT" ? lastVerdict(st.output) : null;
    if (out.error) { st.error = String(out.error).slice(0, 500); model.transition(st, "step", "failed"); }
    else if (node.require === "VERDICT" && !st.verdict) { st.error = "未给出 <<<VERDICT>>> 结论，按 FAIL 处理"; st.verdict = "FAIL"; model.transition(st, "step", "failed"); }
    else { model.transition(st, "step", "done"); }
    store2.saveStep(st);
    steps.push(st);
    emit("node_done", { stepId: st.id, nodeId: st.nodeId, role: node.role, agent: agent.name, status: st.status, verdict: st.verdict, tokens: tokens, ms: ms, output: st.output.slice(0, 1200), error: st.error });
    store2.trace(run.id, { kind: "node", nodeId: st.nodeId, agent: agent.name, status: st.status, tokens: tokens, ms: ms, error: st.error });
    if (st.status === "done") board[st.nodeId] = st.output;
    if (budgetUsed > maxTokens) throw new Error("运行预算超限（已用 " + budgetUsed + " token > 上限 " + maxTokens + "），已中止");
    return st;
  }

  emit("run_status", { runId: run.id, status: "running", templateId: tpl.id, nodes: (tpl.nodes || []).length });

  for (const node of tpl.nodes || []) {
    if (isCancelled()) { emit("run_status", { runId: run.id, status: "cancelled" }); break; }
    const inputText = ctxlib.render(ctxPack, node.input || ["ctx"], board);
    const pool = roles[node.role === "worker" ? "workers" : (node.role === "dispatcher" || node.role === "planner" ? "chief" : node.role === "reviewer" ? "reviewer" : node.role === "router" ? "router" : node.role === "critic" ? "reviewer" : node.role === "revisor" || node.role === "synthesizer" ? "chief" : "chief")] || [];
    if (!pool.length) throw new Error("节点 " + node.id + " 无可用 AI（角色 " + node.role + "）");

    if (node.mode === "fanout") {
      const recs = [];
      for (const ag of pool) {
        if (isCancelled()) break;
        recs.push(await execNode(node, ag, inputText, { suffix: "_" + (ag.id || recs.length) }));
      }
      board[node.id] = recs.filter((r) => r.status === "done").map((r) => "[" + r.agentName + "]\n" + r.output).join("\n\n---\n\n");
    } else if (node.mode === "chain") {
      let carry = inputText;
      for (const ag of pool) {
        if (isCancelled()) break;
        const r = await execNode(node, ag, carry, { suffix: "_" + (ag.id || "") });
        if (r.status === "done") carry = "原始任务：\n" + ctxlib.serialize(ctxPack) + "\n\n上一位 AI 的产出：\n" + r.output + "\n\n请在此基础上继续完善，给出你的最终产出。";
      }
      board[node.id] = carry;
    } else if (node.mode === "route") {
      const router = pool[0];
      const candidates = roles.workers.filter((a) => a.id !== router.id);
      const names = candidates.map((a, i) => i + ":" + a.name).join(", ");
      const r = await execNode(node, router, inputText + "\n\n候选执行者：" + (names || "（无）") + "\n只输出要选用的序号（逗号分隔）与一句理由。");
      const nums = (String(r.output).match(/\d+/g) || []).map(Number).filter((n) => n >= 0 && n < candidates.length);
      const chosen = nums.length ? nums.map((n) => candidates[n]) : candidates;
      board[node.id] = r.output;
      const recs = [];
      for (const ag of chosen) recs.push(await execNode({ id: node.id + "_do", role: "worker", input: ["ctx"] }, ag, inputText + "\n\n调度说明：\n" + r.output, { suffix: "_" + (ag.id || "") }));
      board[node.id + "_out"] = recs.filter((x) => x.status === "done").map((x) => "[" + x.agentName + "]\n" + x.output).join("\n\n---\n\n");
    } else if (node.mode === "loop") {
      // 主笔 ↔ 评审 N 轮：draft 在 board[node.source]，评审提意见，主笔修订
      let draft = board[node.source] || "";
      const rounds = Math.max(1, Math.min(3, (node.loop && node.loop.max) || 2));
      for (let i = 0; i < rounds; i++) {
        if (isCancelled()) break;
        const critic = pool[0];
        const c = await execNode({ id: node.id + "_critic", role: "critic", input: ["ctx"] }, critic, "请评审以下初稿并给出具体改进建议：\n\n" + draft, { suffix: "_r" + i });
        const chief = roles.chief[0] || pool[0];
        const rv = await execNode({ id: node.id + "_revise", role: "revisor", input: ["ctx"] }, chief, "任务：\n" + ctxlib.serialize(ctxPack) + "\n\n初稿：\n" + draft + "\n\n评审意见：\n" + c.output + "\n请据此修订，输出完整终稿。", { suffix: "_r" + i });
        if (rv.status === "done") draft = rv.output;
      }
      board[node.id] = draft;
    } else {
      const r = await execNode(node, pool[0], inputText, { suffix: "" });
      board[node.id] = r.output;
    }

    if (node.onFail === "abort" && steps.some((s) => s.nodeId.indexOf(node.id) === 0 && s.status === "failed")) {
      throw new Error("节点 " + node.id + " 失败，按模板中止");
    }
  }

  // 终稿：优先 finalFrom，其次最后一个成功节点
  const finalKey = tpl.finalFrom || (steps.length ? steps[steps.length - 1].nodeId : "");
  let final = board[finalKey] || "";
  if (!final && steps.length) final = steps[steps.length - 1].output;
  const verdict = tpl.verdictNode ? lastVerdict(board[tpl.verdictNode] || "") : null;
  const ops = extractOps(steps.filter((s) => ["worker", "revisor"].indexOf(s.role) >= 0).map((s) => s.output).join("\n"));

  return { final: final, verdict: verdict, steps: steps, tokens: budgetUsed, ops: ops, template: tpl };
}

module.exports = { run, listTemplates, loadTemplate, lastVerdict, extractOps, bind, sysFor };