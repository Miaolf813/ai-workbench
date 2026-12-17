/* AI 协同工作台 —— 本地网关 + 多模型协同编排 + 账号认证（零依赖，Node 18+） */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const auth = require("./auth");

const ROOT = __dirname;
const PORT = process.env.PORT || 5173;
const HOST = "0.0.0.0"; // 绑定所有网卡，支持局域网/公网远程访问

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/* 供应商预设 */
const PROVIDERS = {
  volcengine: { label: "豆包 · 火山方舟", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-seed-1-6-250615", keyHint: "ARK_API_KEY", doc: "https://console.volcengine.com/ark" },
  deepseek:   { label: "DeepSeek",        baseUrl: "https://api.deepseek.com/v1",             model: "deepseek-chat",         keyHint: "sk-...",          doc: "https://platform.deepseek.com" },
  moonshot:   { label: "Kimi · Moonshot", baseUrl: "https://api.moonshot.cn/v1",              model: "moonshot-v1-8k",        keyHint: "sk-...",          doc: "https://platform.moonshot.cn" },
  qwen:       { label: "通义千问 · 百炼", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus",   keyHint: "sk-...",          doc: "https://bailian.console.aliyun.com" },
  zhipu:      { label: "智谱 GLM",        baseUrl: "https://open.bigmodel.cn/api/paas/v4",     model: "glm-4-flash",           keyHint: "xxx.xxx",         doc: "https://open.bigmodel.cn" },
  openai:     { label: "OpenAI",          baseUrl: "https://api.openai.com/v1",               model: "gpt-4o-mini",           keyHint: "sk-...",          doc: "https://platform.openai.com" },
  openrouter: { label: "OpenRouter",      baseUrl: "https://openrouter.ai/api/v1",            model: "openai/gpt-4o-mini",    keyHint: "sk-or-...",       doc: "https://openrouter.ai" },
  ollama:     { label: "Ollama 本地",     baseUrl: "http://localhost:11434/v1",                model: "qwen2.5",               keyHint: "无需 Key",        doc: "https://ollama.com", noKey: true },
  custom:     { label: "自定义 (OpenAI 兼容)", baseUrl: "",                                   model: "",                      keyHint: "自定义",          doc: "" },
};

function sendJson(res, code, obj, extraHeaders = {}) {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 5e6) { reject(new Error("请求体过大")); req.destroy(); } });
    req.on("end", () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(new Error("JSON 解析失败")); } });
    req.on("error", reject);
  });
}
function clientIp(req) {
  return (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "unknown";
}
function tokenFrom(req) { return auth.parseCookies(req.headers.cookie)[auth.COOKIE_NAME] || ""; }

/* ---------- 模型调用 ---------- */
async function callModel(agent, messages, opts = {}) {
  const base = (agent.baseUrl || "").replace(/\/+$/, "");
  if (!base) throw new Error("未配置接口地址 (baseUrl)");
  const headers = { "Content-Type": "application/json" };
  if (agent.apiKey) headers["Authorization"] = "Bearer " + agent.apiKey;
  const payload = {
    model: agent.model, messages,
    temperature: opts.temperature ?? 0.7,
    max_tokens: opts.maxTokens ?? 1600, stream: false,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  try {
    const resp = await fetch(base + "/chat/completions", { method: "POST", headers, body: JSON.stringify(payload), signal: controller.signal });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${text.slice(0, 300)}`);
    let data; try { data = JSON.parse(text); } catch (e) { throw new Error("响应不是合法 JSON"); }
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error("响应无内容");
    return String(content);
  } finally { clearTimeout(timer); }
}

function mockOutput(agent, phase, task, extra = "") {
  const name = agent?.name || "AI";
  const t = String(task || "").replace(/\s+/g, " ").slice(0, 46);
  const tail = extra ? `\n补充上下文：${String(extra).replace(/\s+/g, " ").slice(0, 90)}…` : "";
  const lib = {
    "主笔": `【${name} · 初稿】围绕「${t}」，我给出结构化初稿：\n1. 明确目标与边界，先界定问题范围；\n2. 拆解为可执行的关键步骤；\n3. 给出可验证的交付物与验收标准。${tail}`,
    "评审": `【${name} · 评审】已审阅初稿。优点：层次清晰、可执行。改进建议：\n- 补充数据/事实支撑；\n- 明确步骤优先级与依赖；\n- 增加一条风险与应对。${tail}`,
    "修订": `【${name} · 修订】采纳评审意见，在初稿基础上补充了数据支撑、优先级排序与风险应对，形成修订稿。${tail}`,
    "综合": `【${name} · 综合】汇总各 AI 的独立答案：共识部分予以保留，分歧部分取长补短，最终方案兼顾完整性与可执行性。${tail}`,
    "调度": `【${name} · 调度】分析任务「${t}」后判定：需要多角度创意与严谨校验并行，因此指派「创意型」与「分析型」AI 协同执行。${tail}`,
    "执行": `【${name} · 执行】针对「${t}」，我从自身专长出发：先定义问题，再给出方案，最后验证可行性。${tail}`,
  };
  return lib[phase] || lib["执行"];
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function systemPromptFor(phase, agent) {
  const base = `你是协同工作流中的一名 AI 成员，代号「${agent?.name || "AI"}」，当前角色为「${phase}」。请用中文输出，内容务实、结构化、可直接被下一位成员使用。`;
  const map = {
    "主笔": "你的任务是产出高质量初稿，覆盖目标、步骤与交付物。",
    "评审": "你的任务是严格评审，指出具体优点与可操作的改进建议，不要重写全文。",
    "修订": "你的任务是依据评审意见修订并输出完整终稿。",
    "综合": "你的任务是综合多份答案，去重、取长补短，输出一份更优的最终答案。",
    "调度": "你的任务是分析任务并决定由哪类 AI 执行，简要说明理由。",
    "执行": "你的任务是独立完成分配到的任务，输出结论与依据。",
  };
  return base + "\n" + (map[phase] || map["执行"]);
}

/* ---------- 协同编排 ---------- */
async function runCollab(payload, emit) {
  const { mode = "parallel", task = "", agents = [], options = {} } = payload || {};
  const useMock = !!payload.mock || agents.length === 0 || agents.every((a) => !a.apiKey && !a.noKey);
  const temperature = options.temperature ?? 0.7;
  const rounds = Math.max(1, Math.min(3, options.rounds || 1));
  const steps = [];
  let seq = 0;

  async function step(agent, phase, inputText) {
    const idx = seq++;
    const started = Date.now();
    emit("step_start", { i: idx, agentId: agent?.id, agentName: agent?.name || "AI", phase, input: String(inputText).slice(0, 600), mock: useMock });
    let output = "", status = "done", error = null;
    try {
      if (useMock) {
        await sleep(320 + Math.floor(Math.random() * 380));
        output = mockOutput(agent, phase, task, inputText && inputText !== task ? inputText : "");
      } else {
        output = await callModel(agent, [
          { role: "system", content: systemPromptFor(phase, agent) },
          { role: "user", content: String(inputText) },
        ], { temperature });
      }
    } catch (e) { status = "error"; error = e.message || String(e); }
    const rec = { i: idx, agentId: agent?.id, agentName: agent?.name || "AI", phase, status, input: String(inputText).slice(0, 600), output, error, ms: Date.now() - started, mock: useMock };
    steps.push(rec);
    emit("step_done", rec);
    return rec;
  }

  let final = "";
  const a = (i) => agents[i % Math.max(1, agents.length)];

  if (mode === "parallel") {
    const recs = await Promise.all(agents.map((ag) => step(ag, "执行", task)));
    final = recs.filter((r) => r.status === "done").map((r) => `### ${r.agentName}\n\n${r.output}`).join("\n\n---\n\n");
  } else if (mode === "ensemble") {
    const recs = await Promise.all(agents.map((ag) => step(ag, "执行", task)));
    const digest = recs.filter((r) => r.status === "done").map((r) => `[${r.agentName}]: ${r.output}`).join("\n\n");
    const judge = agents[agents.length - 1] || a(0);
    const syn = await step(judge, "综合", `原始任务：${task}\n\n以下是各 AI 的独立答案，请综合成一份最优答案：\n\n${digest}`);
    final = syn.output || digest;
  } else if (mode === "pipeline") {
    let carry = task;
    for (let i = 0; i < agents.length; i++) {
      const input = i === 0 ? task : `原始任务：${task}\n\n上一位 AI 的产出：\n${carry}\n\n请在上方基础上继续完善，给出你的最终产出。`;
      const rec = await step(agents[i], i === 0 ? "主笔" : "执行", input);
      carry = rec.output || carry;
    }
    final = carry;
  } else if (mode === "review") {
    const writer = a(0), reviewer = agents.length > 1 ? a(1) : a(0);
    let draft = (await step(writer, "主笔", task)).output;
    for (let r = 0; r < rounds; r++) {
      const crit = (await step(reviewer, "评审", `请评审以下初稿并给出具体改进建议：\n\n${draft}`)).output;
      draft = (await step(writer, "修订", `任务：${task}\n\n初稿：\n${draft}\n\n评审意见：\n${crit}\n请据此修订，输出完整终稿。`)).output;
    }
    final = draft;
  } else if (mode === "router") {
    const router = a(0), pool = agents.slice(1).length ? agents.slice(1) : agents;
    let chosen = pool, decision = "";
    if (useMock) {
      const rec = await step(router, "调度", `请分析任务并选择最合适的 AI 执行：\n\n${task}`);
      decision = rec.output;
      chosen = pool.length > 1 ? pool.slice(0, Math.max(1, Math.ceil(pool.length / 2))) : pool;
    } else {
      const names = pool.map((x, i) => `${i}:${x.name}`).join(", ");
      const rec = await step(router, "调度", `任务：${task}\n候选 AI：${names}\n只输出要选用的序号（逗号分隔），并简述理由。`);
      decision = rec.output;
      const nums = (String(rec.output).match(/\d+/g) || []).map(Number).filter((n) => n >= 0 && n < pool.length);
      if (nums.length) chosen = nums.map((n) => pool[n]);
    }
    const recs = await Promise.all(chosen.map((ag) => step(ag, "执行", `依据调度决策执行任务：\n${task}\n\n调度说明：${decision}`)));
    final = `**调度决策**：${decision}\n\n` + recs.map((r) => `### ${r.agentName}\n${r.output}`).join("\n\n---\n\n");
  } else {
    throw new Error("未知协同模式: " + mode);
  }
  emit("done", { mode, task, mock: useMock, steps, final, stepCount: steps.length });
}

/* ---------- 静态文件（含鉴权） ---------- */
function serveStatic(req, res, urlPath) {
  let filePath = urlPath === "/" ? "/index.html" : urlPath;
  filePath = path.join(ROOT, path.normalize(filePath).replace(/^(\.\.[/\\])+/, ""));
  if (!filePath.startsWith(ROOT)) { res.writeHead(403).end("Forbidden"); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("404 Not Found"); return; }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
    res.end(data);
  });
}
function redirectLogin(res) {
  res.writeHead(302, { "Location": "/login.html", "Cache-Control": "no-store" });
  res.end();
}

/* ---------- HTTP 主入口 ---------- */
const server = http.createServer(async (req, res) => {
  const urlPath = decodeURIComponent(req.url.split("?")[0]);
  const method = req.method;

  if (method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" });
    return res.end();
  }

  /* ===== 认证端点（公开） ===== */
  if (urlPath === "/api/auth/login" && method === "POST") {
    const ip = clientIp(req);
    if (auth.rateLimited(ip)) return sendJson(res, 429, { ok: false, error: "尝试次数过多，请 15 分钟后重试" });
    let body; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    const result = auth.login(body.username, body.password);
    if (!result.ok) { auth.recordFail(ip); return sendJson(res, 200, result); }
    auth.clearFails(ip);
    return sendJson(res, 200, { ok: true, user: result.user }, { "Set-Cookie": auth.sessionCookie(result.token) });
  }
  if (urlPath === "/api/auth/register" && method === "POST") {
    let body; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    const result = auth.register(body.username, body.password, body.displayName);
    return sendJson(res, 200, result);
  }
  if (urlPath === "/api/auth/logout" && method === "POST") {
    auth.destroySession(tokenFrom(req));
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": auth.clearCookie() });
  }
  if (urlPath === "/api/auth/me" && method === "GET") {
    const user = auth.currentUser(tokenFrom(req));
    return sendJson(res, 200, user ? { authenticated: true, user } : { authenticated: false });
  }
  if (urlPath === "/api/auth/password" && method === "POST") {
    const user = auth.currentUser(tokenFrom(req));
    if (!user) return sendJson(res, 401, { ok: false, error: "未登录" });
    let body; try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    return sendJson(res, 200, auth.changePassword(user.id, body.oldPassword, body.newPassword));
  }

  /* ===== 登录页公开 ===== */
  if (urlPath === "/login.html" || urlPath === "/login") return serveStatic(req, res, "/login.html");

  /* ===== 以下全部需要登录 ===== */
  const currentUser = auth.currentUser(tokenFrom(req));
  if (!currentUser) {
    if (urlPath.startsWith("/api/")) return sendJson(res, 401, { error: "未登录或会话已过期" });
    return redirectLogin(res);
  }

  if (urlPath === "/api/providers" && method === "GET") return sendJson(res, 200, { providers: PROVIDERS });
  if (urlPath === "/api/chat" && method === "POST") {
    try {
      const body = await readBody(req);
      const out = await callModel(body.agent || body, body.messages || [{ role: "user", content: body.task || "" }], body.options || {});
      return sendJson(res, 200, { ok: true, output: out });
    } catch (e) { return sendJson(res, 200, { ok: false, error: e.message || String(e) }); }
  }
  if (urlPath === "/api/collab" && method === "POST") {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: e.message }); }
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no" });
    const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    emit("start", { mode: body.mode, agents: (body.agents || []).map((x) => x.name), mock: !!body.mock });
    try { await runCollab(body, emit); emit("finished", { ok: true }); }
    catch (e) { emit("error", { message: e.message || String(e) }); }
    return res.end();
  }

  // 静态资源（登录后）
  serveStatic(req, res, urlPath);
});

server.listen(PORT, HOST, () => {
  console.log(`AI 协同工作台已启动: http://localhost:${PORT}`);
  console.log(`远程访问: http://<本机IP>:${PORT}  （本机内网: 192.168.123.200 / 公网出口: 223.99.19.23）`);
});
