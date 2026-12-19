// core/api.js — v2 路由（由 server.js 一行挂载）+ 运行生命周期 + 模型/队列调用适配 + 落地闸门
// 设计：server.js 只保留鉴权与静态资源；所有新能力集中在 v2 命名空间，旧 /api/collab 不动（可回滚）。
const path = require("path");
const model = require("./model");
const store2 = require("./store2");
const ctxlib = require("./context");
const memory = require("./memory");
const skills = require("./skills");
const agents = require("./agents");
const engine = require("./engine");

let D = null;           // 注入依赖
let inited = false;
const active = new Map(); // runId -> { cancelled, subs:Set }
const healthAt = new Map(); // agentId -> 上次探活时间戳（防刷）

function init(deps) {
  if (inited) return;
  D = deps;
  store2.ensure();
  memory.ensure();
  skills.ensure();
  agents.ensure(D.PROVIDERS);
  inited = true;
}

function mockOut(role, agent, input) {
  const t = String(input || "").replace(/\s+/g, " ").slice(0, 60);
  const map = {
    dispatcher: "【工作指令】目标：" + t + "\n① 明确要改的对象与范围；② 达成标准；③ 验收要点三条。",
    worker: "【执行产出】针对「" + t + "」给出结论、依据与可执行步骤（模拟输出，用于流程验证）。\n事实：模拟运行用于验证编排链路与记忆回写通路（批次 " + new Date().toISOString().slice(11, 19) + "）。",
    reviewer: "逐条核对：范围一致、标准达标、要点覆盖。\n<<<VERDICT>>>PASS<<<END>>>",
    planner: "【方案稿】目标与范围 / 实施步骤 / 验收标准 / 风险与回滚（模拟输出）。",
    critic: "问题清单：① 第 2 段缺数据支撑；② 步骤优先级不清；③ 缺风险应对。",
    revisor: "【终稿】已按评审意见补充数据、排序与风险应对（模拟）。",
    synthesizer: "【综合】共识：方向一致；分歧：优先级不同，取折中（模拟）。",
    router: "选用 0,1，理由：需要分析+创作并行（模拟）。"
  };
  return (map[role] || map.worker) + "\n（" + (agent && agent.name || "AI") + "）";
}

/* ---------- 模型/队列调用 ---------- */
function makeInvoke(user, opts) {
  const useMock = !!(opts && opts.mock);
  return async function invoke(agent, req, meta) {
    const t0 = Date.now();
    try {
      if (useMock) {
        await new Promise((r) => setTimeout(r, (opts && opts.mockDelay) || 120));
        const out = mockOut(detectRole(req.system), agent, req.user);
        return { output: out, tokens: ctxlib.approxTokens(out), ms: Date.now() - t0, error: "" };
      }
      const provider = agent.provider || agent.id;
      const p = (D.PROVIDERS || {})[provider] || {};
      const isQueue = !!(agent.queue || p.queue);
      if (isQueue) {
        const created = D.store.createTask(user.id, {
          title: "[协同v2·" + (agent.name || provider) + "] " + (meta.nodeId || ""),
          task: req.system + "\n\n---\n\n" + String(req.user).slice(0, 12000),
          attachments: [],
          model: agent.model || "Hy4 flash",
          tier: "均衡"
        });
        D.agentBroadcast(user.id, D.store.getTask(user.id, created.id));
        const deadline = Date.now() + 180000;
        let task = null;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1200));
          task = D.store.getTask(user.id, created.id);
          if (!task) break;
          if (task.status === "done" || task.status === "failed") break;
        }
        if (!task || task.status === "failed") return { output: "", tokens: 0, ms: Date.now() - t0, error: (task && task.error) || "执行节点未在 180 秒内回写结果" };
        if (task.status !== "done") return { output: "", tokens: 0, ms: Date.now() - t0, error: "执行节点超时（任务 " + created.id + " 已保留在队列）" };
        const out = String(task.result || "");
        agents.record(agent.id, true, Date.now() - t0);
        return { output: out, tokens: ctxlib.approxTokens(out), ms: Date.now() - t0, error: "" };
      }
      // keyProvider：平台内置 Agent 可借用平台已托管的其他供应商密钥（如内置模型用 deepseek 通道），
      // 使平台内部始终有一个可直接调用的真实模型，不依赖外部账号扫码登录。
      const keyProvider = String(agent.keyProvider || provider);
      const apiKey = p.noKey ? "" : D.store.getSecret(user.id, keyProvider);
      if (!apiKey && !p.noKey) return { output: "", tokens: 0, ms: 0, error: "未配置密钥：" + (p.label || keyProvider) + "（到集成中心保存 API Key，或改用平台内置模型）" };
      const out = await D.callModel({ provider: provider, baseUrl: agent.baseUrl || p.baseUrl || "", model: agent.model || p.model || "", apiKey: apiKey, customModel: agent.customModel }, [
        { role: "system", content: req.system },
        { role: "user", content: String(req.user).slice(0, 60000) }
      ], { temperature: req.temperature, maxTokens: req.maxTokens || 4000, timeoutMs: 240000 });
      agents.record(agent.id, true, Date.now() - t0);
      return { output: String(out || ""), tokens: ctxlib.approxTokens(out), ms: Date.now() - t0, error: "" };
    } catch (e) {
      agents.record(agent.id, false, Date.now() - t0);
      return { output: "", tokens: 0, ms: Date.now() - t0, error: e.message || String(e) };
    }
  };
}

function detectRole(system) {
  const s = String(system || "");
  const m = /当前角色为「([a-z]+)」/.exec(s);
  if (m) return m[1];
  if (s.indexOf("派发") >= 0 || s.indexOf("dispatcher") >= 0) return "dispatcher";
  if (s.indexOf("验收") >= 0 || s.indexOf("reviewer") >= 0) return "reviewer";
  if (s.indexOf("评审") >= 0 || s.indexOf("critic") >= 0) return "critic";
  if (s.indexOf("修订") >= 0 || s.indexOf("revisor") >= 0) return "revisor";
  if (s.indexOf("综合") >= 0 || s.indexOf("synthesizer") >= 0) return "synthesizer";
  if (s.indexOf("调度") >= 0 || s.indexOf("router") >= 0) return "router";
  if (s.indexOf("方案") >= 0 || s.indexOf("planner") >= 0) return "planner";
  return "worker";
}

/* ---------- 运行生命周期 ---------- */
const MAX_ACTIVE_PER_USER = 3;

function clampBudget(b) {
  const n = Number((b && b.maxTokens) || 200000);
  return { maxTokens: Math.max(1000, Math.min(2000000, isNaN(n) ? 200000 : Math.round(n))) };
}
function clampDelay(v) {
  const n = Number(v || 0);
  if (!n || isNaN(n)) return 0;
  return Math.max(0, Math.min(5000, Math.round(n)));
}

async function startRun(user, body) {
  const templateId = String(body.templateId || "dispatch").replace(/[^A-Za-z0-9_-]/g, "");
  const task = String(body.task || "").slice(0, 8000);
  if (!task) throw new Error("任务描述不能为空");
  const agentIds = (body.agentIds || []).slice(0, 8);
  const resolved = agents.resolve(agentIds, D.PROVIDERS);
  if (!resolved.length) throw new Error("未选择可用的 AI（请先在 Agent 注册表启用）");
  const live = Array.from(active.keys()).filter((rid) => { const r = store2.getRun(rid); return r && r.userId === user.id && !model.isTerminal("run", r.status); }).length;
  if (live >= MAX_ACTIVE_PER_USER) throw new Error("并发运行已达上限 " + MAX_ACTIVE_PER_USER + " 个，请等待当前运行结束或取消后再发起");
  const budget = clampBudget(body.budget);

  const run = model.makeRun({ title: body.title || task.slice(0, 40), task: task, templateId: templateId, agentIds: agentIds, userId: user.id, workspaceId: body.workspaceId || "default", sessionId: body.sessionId || "", budget: budget });
  const inj = memory.buildInjection(user.id, task, body.workspaceId || "default", { limit: 8 });
  const skillInj = skills.buildInjection(task, 3);
  const pack = ctxlib.create({ runId: run.id, userId: user.id, workspaceId: body.workspaceId || "default", task: task, taskId: run.taskId, facts: inj.items.map((f) => ({ text: f.text, ref: "memory:" + f.id, from: "M4", confidence: f.confidence })), constraints: body.constraints || [] });
  const comp = ctxlib.compress(pack);
  store2.saveCtx(pack);
  run.ctxId = pack.id;
  store2.saveRun(run);

  const st = { cancelled: false, subs: new Set() };
  active.set(run.id, st);
  const emit = (evt, data) => {
    store2.trace(run.id, { kind: "event", evt: evt, data: { status: data && data.status, nodeId: data && data.nodeId } });
    st.subs.forEach((res) => { try { res.write("event: " + evt + "\ndata: " + JSON.stringify(data) + "\n\n"); } catch (e) {} });
  };

  (async () => {
    try {
      model.transition(run, "run", "preparing");
      run.memoryHit = inj.items.length;
      run.skillHit = skillInj.hits.map((h) => h.name);
      run.ctxBudget = pack.budget;
      store2.saveRun(run);
      emit("run_status", { runId: run.id, status: "preparing", memory: inj.count, skills: run.skillHit, budget: pack.budget });
      if (comp.overflow) throw new Error(comp.error);
      model.transition(run, "run", "running");
      run.usage.tokens = 0;
      store2.saveRun(run);
      const out = await engine.run({
        run: run, agents: resolved, ctxPack: pack,
        memoryBlock: inj.text, skillBlock: skillInj.text, skillHits: skillInj.hits,
        emit: emit,
        invoke: makeInvoke(user, { mock: body.mock, mockDelay: clampDelay(body.mockDelay) }),
        fallbacksFor: (a) => agents.fallbacks(a, D.PROVIDERS),
        isCancelled: () => st.cancelled
      });
      run.final = String(out.final || "").slice(0, 40000);
      run.verdict = out.verdict;
      run.usage.tokens = out.tokens;
      run.usage.ms = out.steps.reduce((n, s) => n + (s.ms || 0), 0);
      run.ops = (out.ops || []).slice(0, 20);
      run.templateVersion = (out.template && out.template.version) || 1;
      const failedSteps = out.steps.filter((s) => s.status === "failed");
      run.degraded = failedSteps.length > 0;
      run.degradedNodes = failedSteps.map((s) => s.nodeId);
      if (run.degraded && !run.final) run.final = "[部分节点失败] " + failedSteps.map((s) => s.nodeId + "：" + (s.error || "无产出")).join("；");

      // 记忆回写候选（不自动入长期库，等确认）
      const cand = memory.propose(user.id, run, run.final, out.steps);
      run.memoryCandidates = cand.map((c) => c.id);
      skills.recordUse(skillInj.hits.map((h) => h.id), out.verdict !== "FAIL");
      memory.appendSession({ id: model.id("sess"), userId: user.id, runId: run.id, title: run.title, status: run.status, summary: (run.final || "").slice(0, 300), at: model.now() });

      // 落地闸门：需 PASS + 管理员 + 显式开启
      if (body.landing && (out.ops || []).length) {
        if (user.role !== "admin") { run.landing = { applied: false, reason: "仅管理员可落地" }; }
        else if (out.verdict !== "PASS") { run.landing = { applied: false, reason: "验收未 PASS，已拦截落地（verdict=" + (out.verdict || "无") + "）" }; }
        else {
          try {
            const job = D.executor.apply(null, out.ops, { by: "collab-v2", userId: user.id, note: String(task).slice(0, 200) });
            run.landing = { applied: job.status === "applied", jobId: job.id, changes: (job.changes || []).map((c) => ({ path: c.path, op: c.op })), reason: job.status === "applied" ? "" : job.error };
          } catch (e) { run.landing = { applied: false, reason: e.message }; }
        }
      } else if (body.landing) {
        run.landing = { applied: false, reason: "产出中未包含落地指令块（<<<EXEC>>>…<<<END>>>），无文件变更" };
      }

      model.transition(run, "run", st.cancelled ? "cancelled" : "done");
      store2.saveRun(run);
      emit("done", { runId: run.id, status: run.status, verdict: run.verdict, degraded: !!run.degraded, degradedNodes: run.degradedNodes || [], tokens: run.usage.tokens, steps: out.steps.length, landing: run.landing || null, final: run.final.slice(0, 4000), memoryCandidates: run.memoryCandidates });
    } catch (e) {
      run.error = String(e.message || e).slice(0, 800);
      try { if (!model.isTerminal("run", run.status)) model.transition(run, "run", st.cancelled ? "cancelled" : "failed"); } catch (e2) { run.status = "failed"; }
      store2.saveRun(run);
      emit("error", { runId: run.id, status: run.status, message: run.error });
    } finally {
      setTimeout(() => active.delete(run.id), 30000);
    }
  })();

  return { run: run, memory: inj.count, skills: run.skillHit, budget: pack.budget };
}

/* ---------- 路由 ---------- */
async function handle(c) {
  const { urlPath, method, req, res, sendJson, readBody, user } = c;
  if (!urlPath.startsWith("/api/v2/")) return false;
  init({ callModel: c.callModel, store: c.store, PROVIDERS: c.PROVIDERS, agentBroadcast: c.agentBroadcast, agentOnlineCount: c.agentOnlineCount, executor: c.executor });

  const p = urlPath.slice("/api/v2".length);
  const q = new URLSearchParams(c.qs || "");

  /* 模板 */
  if (p === "/templates" && method === "GET") return sendJson(res, 200, { ok: true, templates: engine.listTemplates() }), true;

  /* 运行 */
  if (p === "/runs" && method === "POST") {
    try { const r = await startRun(user, await readBody(req)); return sendJson(res, 200, { ok: true, runId: r.run.id, status: r.run.status, memory: r.memory, skills: r.skills, budget: r.budget }), true; }
    catch (e) { return sendJson(res, 400, { ok: false, error: e.message }), true; }
  }
  if (p === "/runs" && method === "GET") {
    const list = store2.listRuns(user.id, 50).map((r) => ({ id: r.id, title: r.title, templateId: r.templateId, status: r.status, verdict: r.verdict, tokens: (r.usage || {}).tokens, createdAt: r.createdAt, error: r.error }));
    return sendJson(res, 200, { ok: true, runs: list, stats: store2.stats() }), true;
  }
  let m = /^\/runs\/([A-Za-z0-9_]+)$/.exec(p);
  if (m && method === "GET") {
    const run = store2.getRun(m[1]);
    if (!run || run.userId !== user.id) return sendJson(res, 404, { ok: false, error: "运行不存在" }), true;
    return sendJson(res, 200, {
      ok: true, run: run, steps: store2.stepsOf(run.id), artifacts: store2.artifactsOf(run.id),
      ctx: run.ctxId ? store2.getCtx(run.ctxId) : null, trace: store2.readTrace(run.id),
      pending: memory.listPending(user.id)
    }), true;
  }
  m = /^\/runs\/([A-Za-z0-9_]+)\/stream$/.exec(p);
  if (m && method === "GET") {
    const run = store2.getRun(m[1]);
    if (!run || run.userId !== user.id) return sendJson(res, 404, { ok: false, error: "运行不存在" }), true;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no" });
    res.write("event: ready\ndata: " + JSON.stringify({ runId: run.id, status: run.status }) + "\n\n");
    res.write("event: snapshot\ndata: " + JSON.stringify({ run: run, steps: store2.stepsOf(run.id) }) + "\n\n");
    const st = active.get(run.id);
    if (st) {
      if (st.subs.size >= 20) { res.end(); return true; }
      st.subs.add(res);
      const hb = setInterval(() => { try { res.write(": ping\n\n"); } catch (e) {} }, 20000);
      req.on("close", () => { clearInterval(hb); st.subs.delete(res); });
    } else { res.end(); }
    return true;
  }
  m = /^\/runs\/([A-Za-z0-9_]+)\/cancel$/.exec(p);
  if (m && method === "POST") {
    const run = store2.getRun(m[1]);
    if (!run || run.userId !== user.id) return sendJson(res, 404, { ok: false, error: "运行不存在" }), true;
    const st = active.get(run.id);
    if (st) st.cancelled = true;
    if (!model.isTerminal("run", run.status)) { try { model.transition(run, "run", "cancelled"); } catch (e) { run.status = "cancelled"; } store2.saveRun(run); }
    return sendJson(res, 200, { ok: true, status: run.status }), true;
  }
  m = /^\/runs\/([A-Za-z0-9_]+)\/retry$/.exec(p);
  if (m && method === "POST") {
    const old = store2.getRun(m[1]);
    if (!old || old.userId !== user.id) return sendJson(res, 404, { ok: false, error: "运行不存在" }), true;
    if (!model.isTerminal("run", old.status)) return sendJson(res, 409, { ok: false, error: "运行尚未结束（" + old.status + "），不能重跑；请先取消" }), true;
    const body = await readBody(req);
    try {
      const r = await startRun(user, { templateId: old.templateId, task: old.task, agentIds: old.agentIds, workspaceId: old.workspaceId, budget: old.budget, mock: !!body.mock, mockDelay: body.mockDelay, landing: !!body.landing });
      return sendJson(res, 200, { ok: true, runId: r.run.id, retriedFrom: old.id }), true;
    } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }), true; }
  }

  /* 记忆 */
  if (p === "/memory" && method === "GET") {
    const qq = q.get("q") || "";
    const items = qq ? memory.search(qq, user.id) : memory.listPending(user.id);
    return sendJson(res, 200, { ok: true, q: qq, items: items, pending: memory.listPending(user.id), total: memory.factsCount(), sessions: memory.listSessions(user.id, 10) }), true;
  }
  if (p === "/memory" && method === "POST") {
    const body = await readBody(req);
    try {
      const act = body.action || "add";
      if (act === "add") return sendJson(res, 200, { ok: true, item: memory.add({ scope: body.scope || "project", ownerId: body.scope === "user" ? user.id : "", kind: body.kind || "fact", text: body.text, source: "manual:" + user.username, projectId: body.projectId }) }), true;
      if (act === "confirm") {
        const p0 = memory.listPending(user.id).find((x) => x.id === body.id);
        if (!p0) return sendJson(res, 404, { ok: false, error: "待确认记忆不存在或不属于当前用户" }), true;
        return sendJson(res, 200, { ok: true, item: memory.confirmPending(body.id, body.scope, user.id, body.projectId) }), true;
      }
      if (act === "reject") {
        const p0 = memory.listPending(user.id).find((x) => x.id === body.id);
        if (!p0) return sendJson(res, 404, { ok: false, error: "待确认记忆不存在或不属于当前用户" }), true;
        return sendJson(res, 200, { ok: memory.rejectPending(body.id) }), true;
      }
      if (act === "delete") {
        const f = memory.getFact(body.id);
        if (!f) return sendJson(res, 404, { ok: false, error: "记忆不存在" }), true;
        if (f.scope === "user" && f.ownerId && f.ownerId !== user.id) return sendJson(res, 403, { ok: false, error: "不能删除他人的个人记忆" }), true;
        if (f.scope !== "user" && user.role !== "admin") return sendJson(res, 403, { ok: false, error: "共享/项目记忆仅管理员可删除" }), true;
        return sendJson(res, 200, { ok: memory.remove(body.id) }), true;
      }
      return sendJson(res, 400, { ok: false, error: "未知 action" }), true;
    } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }), true; }
  }

  /* 技能 */
  if (p === "/skills" && method === "GET") return sendJson(res, 200, { ok: true, skills: skills.list() }), true;
  m = /^\/skills\/from-run\/([A-Za-z0-9_]+)$/.exec(p);
  if (m && method === "POST") {
    const run = store2.getRun(m[1]);
    if (!run || run.userId !== user.id) return sendJson(res, 404, { ok: false, error: "运行不存在" }), true;
    try { return sendJson(res, 200, { ok: true, skill: skills.solidifyFromRun(run, store2.stepsOf(run.id), await readBody(req)) }), true; }
    catch (e) { return sendJson(res, 400, { ok: false, error: e.message }), true; }
  }
  m = /^\/skills\/([^\/]{1,64})$/.exec(p);
  if (m && method === "GET") {
    const b = skills.body(m[1]);
    if (!b) return sendJson(res, 404, { ok: false, error: "技能不存在" }), true;
    return sendJson(res, 200, { ok: true, id: m[1], body: b }), true;
  }

  /* Agent */
  if (p === "/agents" && method === "GET") return sendJson(res, 200, { ok: true, agents: agents.list(), nodeOnline: D.agentOnlineCount ? D.agentOnlineCount(user.id) : 0 }), true;
  m = /^\/agents\/([A-Za-z0-9_-]+)\/health$/.exec(p);
  if (m && method === "POST") {
    const a = agents.get(m[1]);
    if (!a) return sendJson(res, 404, { ok: false, error: "未注册" }), true;
    const last = healthAt.get(a.id) || 0;
    if (Date.now() - last < 30000) return sendJson(res, 429, { ok: false, error: "探活过于频繁（同一 Agent 30 秒内只允许一次）", nextInMs: 30000 - (Date.now() - last) }), true;
    healthAt.set(a.id, Date.now());
    const pr = (D.PROVIDERS || {})[a.provider] || {};
    const key = pr.noKey ? "" : D.store.getSecret(user.id, a.provider);
    let ok = false, msg = "";
    if (pr.queue) { ok = D.agentOnlineCount ? D.agentOnlineCount(user.id) > 0 : false; msg = ok ? "执行节点在线" : "执行节点离线"; }
    else if (!key && !pr.noKey) { msg = "未配置密钥"; }
    else {
      try { const o = await D.callModel({ provider: a.provider, baseUrl: pr.baseUrl, model: a.model || pr.model, apiKey: key }, [{ role: "user", content: "ping" }], { maxTokens: 8, timeoutMs: 20000 }); ok = true; msg = "返回 " + String(o).length + " 字符"; }
      catch (e) { msg = e.message; }
    }
    agents.record(a.id, ok, 0);
    return sendJson(res, 200, { ok: ok, message: msg, agent: agents.get(a.id) }), true;
  }

  /* 追踪 / 审计 / 成本 */
  m = /^\/trace\/([A-Za-z0-9_]+)$/.exec(p);
  if (m && method === "GET") {
    const run = store2.getRun(m[1]);
    if (!run || (run.userId !== user.id && user.role !== "admin")) return sendJson(res, 404, { ok: false, error: "运行不存在" }), true;
    return sendJson(res, 200, { ok: true, events: store2.readTrace(m[1]) }), true;
  }
  if (p === "/audit" && method === "GET") {
    if (user.role !== "admin") return sendJson(res, 403, { ok: false, error: "仅管理员" }), true;
    let jobs = [];
    try { jobs = (D.executor.listJobs() || []).slice(-20).reverse(); } catch (e) {}
    return sendJson(res, 200, { ok: true, jobs: jobs }), true;
  }
  if (p === "/dashboard" && method === "GET") {
    const runs = store2.listRuns(user.id, 200);
    const byTpl = {};
    runs.forEach((r) => {
      const k = r.templateId || "unknown";
      byTpl[k] = byTpl[k] || { runs: 0, tokens: 0, fail: 0 };
      byTpl[k].runs++; byTpl[k].tokens += (r.usage || {}).tokens || 0;
      if (r.status === "failed") byTpl[k].fail++;
    });
    return sendJson(res, 200, { ok: true, total: runs.length, tokens: runs.reduce((n, r) => n + ((r.usage || {}).tokens || 0), 0), byTemplate: byTpl, agentHealth: agents.list().map((a) => ({ id: a.id, name: a.name, status: a.health.status, ok: a.health.ok, fail: a.health.fail })) }), true;
  }

  return sendJson(res, 404, { ok: false, error: "未知 v2 端点: " + p }), true;
}

module.exports = { handle, init, startRun };