// tests/v2_smoke.js — 内核冒烟测试（不联网、不写业务数据；用 mock invoke 跑通编排链路）
// 运行：runtime\node.exe tests\v2_smoke.js
const fs = require("fs");
const path = require("path");
const ROOT = path.resolve(__dirname, "..");
const model = require(path.join(ROOT, "core", "model"));
const store2 = require(path.join(ROOT, "core", "store2"));
const ctxlib = require(path.join(ROOT, "core", "context"));
const memory = require(path.join(ROOT, "core", "memory"));
const skills = require(path.join(ROOT, "core", "skills"));
const agents = require(path.join(ROOT, "core", "agents"));
const engine = require(path.join(ROOT, "core", "engine"));

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond, extra: extra || "" });
  console.log("[SMOKE] " + (cond ? "PASS" : "FAIL") + "  " + name + (extra ? "  :: " + extra : ""));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mockInvoke(agent, req) {
  const role = engine.sysFor ? (/角色为「(\w+)」/.exec(req.system) || [])[1] : "";
  const map = {
    dispatcher: "【工作指令】目标 / 标准 / 验收要点三条",
    worker: "【产出】" + String(req.user).slice(0, 30) + " 的结论与步骤",
    reviewer: "核对完毕。\n<<<VERDICT>>>PASS<<<END>>>",
    planner: "【方案稿】目标/步骤/验收/风险",
    critic: "问题：第2段缺数据；步骤优先级不清",
    revisor: "【终稿】已修订",
    synthesizer: "【综合】共识与分歧",
    router: "选用 0，理由：分析型"
  };
  return Promise.resolve({ output: map[role] || map.worker, tokens: 120, ms: 40, error: "" });
}

(async function main() {
  const PROVIDERS = { deepseek: { label: "DeepSeek", baseUrl: "http://x", model: "m" }, doubao: { label: "豆包", baseUrl: "http://y", model: "v" }, ollama: { label: "Ollama", noKey: true } };
  store2.ensure(); memory.ensure(); skills.ensure(); agents.ensure(PROVIDERS);
  const list = agents.list();
  check("Agent 注册表从 PROVIDERS 生成", list.length >= 2, "count=" + list.length);
  check("Agent 能力标签存在", (list[0].caps || []).length > 0, (list[0].caps || []).join(","));

  const resolved = agents.resolve(["deepseek", "doubao", "ollama"], PROVIDERS);
  check("resolve 参与者", resolved.length === 3, "n=" + resolved.length);

  const pack = ctxlib.create({ runId: "run_smoke_ctx", userId: "u_smoke", task: "为新能源公司写 AI 运维方案", facts: [{ text: "财务链路须含软删站", ref: "memory:f1", confidence: 0.95 }], constraints: [{ text: "面向客户、可落地" }] });
  const comp = ctxlib.compress(pack);
  check("Context Pack 装配与预算", comp.text.indexOf("【目标】") >= 0 && comp.overflow === false, "used=" + pack.budget.used + "tok");

  // 超额场景：必须报 overflow 而不是静默截断
  const big = ctxlib.create({ runId: "run_smoke_big", task: "长任务", window: 100 });
  big.summary = "x".repeat(3000);
  const bigc = ctxlib.compress(big);
  check("超预算不静默截断（明确报错）", bigc.overflow === true && !!bigc.error, bigc.error || "");

  const tpls = ["dispatch", "parallel", "review", "pipeline"];
  for (const tid of tpls) {
    const run = model.makeRun({ title: "冒烟 " + tid, task: "写一份运维方案", templateId: tid, agentIds: ["deepseek", "doubao", "ollama"], userId: "u_smoke" });
    run.id = "run_smoke_" + tid;
    model.transition(run, "run", "preparing");
    model.transition(run, "run", "running");
    store2.saveRun(run);
    const out = await engine.run({
      run, agents: resolved, ctxPack: pack,
      emit: function () {}, invoke: mockInvoke,
      fallbacksFor: function () { return []; }, isCancelled: function () { return false; }
    });
    run.final = out.final; run.verdict = out.verdict;
    model.transition(run, "run", "done");
    store2.saveRun(run);
    const steps = store2.stepsOf(run.id);
    check("模板 " + tid + " 跑通", out.final.length > 0 && steps.length > 0, "steps=" + steps.length + " verdict=" + (out.verdict || "-"));
    if (tid === "dispatch") {
      check("dispatch 验收节点产出 VERDICT", out.verdict === "PASS", "verdict=" + out.verdict);
      check("步骤全部落盘可复盘", steps.length === store2.stepsOf(run.id).length && steps.every((s) => !!s.status), "steps=" + steps.length);
    }
    if (tid === "review") check("review 循环产生评审+修订", steps.filter((s) => s.role === "critic").length >= 1 && steps.filter((s) => s.role === "revisor").length >= 1, "critic=" + steps.filter((s) => s.role === "critic").length);
  }

  // 取消语义
  const run2 = model.makeRun({ title: "取消测试", task: "x", templateId: "parallel", agentIds: ["deepseek"], userId: "u_smoke" });
  run2.id = "run_smoke_cancel";
  model.transition(run2, "run", "preparing");
  model.transition(run2, "run", "running");
  try { model.transition(run2, "run", "queued"); check("非法状态迁移被拒绝", false); }
  catch (e) { check("非法状态迁移被拒绝", /非法状态迁移/.test(e.message), e.message); }

  // 记忆
  const f = memory.add({ scope: "project", ownerId: "", kind: "rule", text: "财务链路必须包含软删站（振达永久保留）", source: "smoke" });
  const got = memory.retrieve("u_smoke", "财务 报表 软删站", 5);
  check("长期记忆写入与检索", got.length >= 1 && got.some((x) => x.id === f.id), "hits=" + got.length);
  const inj = memory.buildInjection("u_smoke", "财务 报表 软删站", "default");
  check("记忆注入块生成", inj.text.indexOf("【记忆注入】") >= 0, "items=" + inj.count);
  check("记忆可删除", memory.remove(f.id) === true);

  // 技能固化
  const srcRun = store2.getRun("run_smoke_dispatch");
  const sk = skills.solidifyFromRun(srcRun, store2.stepsOf(srcRun.id), { id: "smoke-skill", name: "冒烟技能" });
  check("从运行固化技能", fs.existsSync(sk.path), sk.id);
  const idx = skills.list();
  check("技能索引可扫到", idx.some((s) => s.id === "smoke-skill"), "n=" + idx.length);
  const hit = skills.buildInjection("写一份运维方案", 3);
  check("技能命中注入", hit.text.indexOf("【技能注入】") >= 0, "hits=" + hit.hits.length);
  try { fs.rmSync(path.join(ROOT, "skills", "smoke-skill"), { recursive: true, force: true }); skills.scan(); } catch (e) {}

  // 追踪
  store2.trace("run_smoke_dispatch", { kind: "smoke" });
  check("追踪可写可读", store2.readTrace("run_smoke_dispatch").length >= 1);

  // 清理：删掉冒烟产生的运行/步骤/记忆，避免污染业务数据
  ["runs", "steps", "artifacts", "ctxpacks", "memory"].forEach((kind) => {
    const p = path.join(store2.DB, kind + ".jsonl");
    let text = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
    const kept = text.split("\n").filter(Boolean).filter((l) => l.indexOf("smoke") < 0);
    fs.writeFileSync(p, kept.join("\n") + (kept.length ? "\n" : ""), "utf8");
  });
  try { fs.rmSync(path.join(store2.TRACE, "run_smoke_dispatch.jsonl"), { force: true }); } catch (e) {}

  const fail = results.filter((r) => !r.ok).length;
  console.log("\n[SMOKE] 合计 " + results.length + " 项，通过 " + (results.length - fail) + "，失败 " + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("[SMOKE] 异常:", e && e.stack || e); process.exit(2); });