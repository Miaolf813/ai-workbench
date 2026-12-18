/* AI 协同工作台 —— 网关：认证 + 协同编排 + 附件 + 密钥托管 + 外部 Agent 任务队列（零依赖，Node 18+） */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const auth = require("./auth");
const store = require("./store");
const executor = require("./executor");

const ROOT = __dirname;
const PORT = process.env.PORT || 8003;
const HOST = "0.0.0.0"; // 绑定所有网卡，支持局域网/公网远程访问
const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/* ===== 实时任务推送总线（派单即推，执行节点秒级收到，无轮询） ===== */
const agentStreams = new Map(); // userId -> Set<res>
function agentSubscribe(userId, res) {
  if (!agentStreams.has(userId)) agentStreams.set(userId, new Set());
  agentStreams.get(userId).add(res);
  return () => { const s = agentStreams.get(userId); if (s) { s.delete(res); if (!s.size) agentStreams.delete(userId); } };
}
function agentBroadcast(userId, task) {
  const set = agentStreams.get(userId);
  if (!set || !set.size) return 0;
  const payload = `event: task\ndata: ${JSON.stringify({ task })}\n\n`;
  let n = 0;
  for (const res of set) { try { res.write(payload); n++; } catch (e) {} }
  return n;
}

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
  workbuddy:  { label: "WorkBuddy（本机账号）", baseUrl: "",                                  model: "WorkBuddy 内置模型",     keyHint: "无需 Key · 用已登录账号", doc: "https://www.workbuddy.cn", noKey: true, queue: true },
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
function readRawBody(req, limit = 5e6) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(new Error("请求体过大")); req.destroy(); return; } chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readBody(req) {
  const raw = await readRawBody(req);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString("utf8")); } catch (e) { throw new Error("JSON 解析失败"); }
}
function clientIp(req) {
  return (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "unknown";
}
function tokenFrom(req) { return auth.parseCookies(req.headers.cookie)[auth.COOKIE_NAME] || ""; }
function bearerFrom(req) { const h = req.headers.authorization || ""; return h.startsWith("Bearer ") ? h.slice(7).trim() : ""; }
function wrap(handler) {
  return (req, res) => Promise.resolve().then(() => handler(req, res)).catch((e) => sendJson(res, 500, { ok: false, error: e.message || String(e) }));
}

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

/* ---------- 附件 -> 任务文本 ---------- */
function enrichTask(task, files) {
  if (!files.length) return task;
  const lines = files.map((f) => {
    if (f.dataUrl) return `【附件·图片】${f.name}（${Math.round(f.size / 1024)} KB，已随消息发送给支持视觉的模型）`;
    if (f.text) return `【附件】${f.name}\n"""\n${f.text}\n"""`;
    return `【附件】${f.name}（${Math.round(f.size / 1024)} KB，二进制内容无法解析为文本，请依据文件名与任务描述处理）`;
  });
  return `${task}\n\n--- 用户提供的附件（${files.length} 个）---\n${lines.join("\n\n")}`;
}

/* ---------- 协同编排 ---------- */
async function runCollab(payload, emit, userId) {
  const { mode = "parallel", task = "", agents = [], options = {} } = payload || {};
  const useMock = !!payload.mock;
  const temperature = options.temperature ?? 0.7;
  const rounds = Math.max(1, Math.min(3, options.rounds || 1));
  const vision = !!options.vision;
  const steps = [];
  let seq = 0;

  // 密钥只在服务端解析：浏览器不持有、不回传
  for (const ag of agents) {
    ag.baseUrl = ag.baseUrl || PROVIDERS[ag.provider]?.baseUrl || "";
    ag.model = ag.model || PROVIDERS[ag.provider]?.model || "";
    ag.noKey = !!ag.noKey || !!PROVIDERS[ag.provider]?.noKey;
    ag.queue = !!PROVIDERS[ag.provider]?.queue; // 队列型执行节点（如 WorkBuddy）
    ag.apiKey = ag.noKey ? "" : store.getSecret(userId, ag.provider);
  }
  const files = store.filesForPrompt(userId, payload.attachmentIds || []);
  const fullTask = enrichTask(task, files);
  emit("attachments", { files: files.map((f) => ({ id: f.id, name: f.name, size: f.size, mime: f.mime, textChars: f.text.length, sentAsImage: !!(f.dataUrl && vision) })) });

  const images = vision ? files.filter((f) => f.dataUrl) : [];
  function userContent(text, withImages) {
    if (!withImages || !images.length) return text;
    return [{ type: "text", text }, ...images.map((f) => ({ type: "image_url", image_url: { url: f.dataUrl } }))];
  }

  async function step(agent, phase, inputText, withImages = false) {
    const idx = seq++;
    const started = Date.now();
    emit("step_start", { i: idx, agentId: agent?.id, agentName: agent?.name || "AI", phase, input: String(inputText).slice(0, 600), mock: useMock });
    let output = "", status = "done", error = null;
    try {
      if (useMock) {
        await sleep(320 + Math.floor(Math.random() * 380));
        output = mockOutput(agent, phase, task, inputText && inputText !== fullTask ? inputText : files.map((f) => f.name).join("、"));
      } else if (agent.queue) {
        // WorkBuddy 执行节点：发布任务到队列，等待已登录的 WorkBuddy 领取并回写结果
        const modelCfg = [
          `【执行节点】WorkBuddy（本机账号）`,
          `【指定模型】${agent.customModel || agent.model || "Hy4 flash"}`,
          `【推理档位】${agent.tier || "均衡"}`,
        ].join("\n");
        const created = store.createTask(userId, {
          title: `[协同·${agent.name}] ${phase}`,
          task: `${modelCfg}\n\n${systemPromptFor(phase, agent)}\n\n---\n\n${String(inputText)}`,
          attachments: (payload.attachmentIds || []).slice(0, 8),
        });
        const pushed = agentBroadcast(userId, store.getTask(userId, created.id));
        emit("queue_wait", { i: idx, agentId: agent.id, agentName: agent.name, taskId: created.id, phase, pushed });
        const timeoutMs = Math.max(30000, Math.min(300000, Number(options.queueTimeout) || 120000));
        const deadline = Date.now() + timeoutMs;
        let task = null;
        while (Date.now() < deadline) {
          await sleep(1500);
          task = store.getTask(userId, created.id);
          if (task && (task.status === "done" || task.status === "failed")) break;
        }
        if (!task || task.status === "pending" || task.status === "running") {
          status = "error";
          error = `已发布任务给 WorkBuddy（任务号 ${created.id}），但 ${Math.round(timeoutMs / 1000)} 秒内未收到回写。请在「集成中心」用你已登录的 WorkBuddy 领取并执行该任务。`;
          output = "";
        } else if (task.status === "failed") {
          status = "error"; error = task.error || "WorkBuddy 执行失败"; output = task.result || "";
        } else {
          output = task.result || "";
        }
      } else {
        if (!agent.apiKey && !agent.noKey) throw new Error("未配置密钥：请在该 AI 卡片中把 API Key 保存到服务器，或改用 Ollama 本地模型（无需密钥）");
        output = await callModel(agent, [
          { role: "system", content: systemPromptFor(phase, agent) },
          { role: "user", content: userContent(String(inputText), withImages) },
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
    const recs = await Promise.all(agents.map((ag) => step(ag, "执行", fullTask, true)));
    final = recs.filter((r) => r.status === "done").map((r) => `### ${r.agentName}\n\n${r.output}`).join("\n\n---\n\n");
  } else if (mode === "ensemble") {
    const recs = await Promise.all(agents.map((ag) => step(ag, "执行", fullTask, true)));
    const digest = recs.filter((r) => r.status === "done").map((r) => `[${r.agentName}]: ${r.output}`).join("\n\n");
    const judge = agents[agents.length - 1] || a(0);
    const syn = await step(judge, "综合", `原始任务：${fullTask}\n\n以下是各 AI 的独立答案，请综合成一份最优答案：\n\n${digest}`);
    final = syn.output || digest;
  } else if (mode === "pipeline") {
    let carry = fullTask;
    for (let i = 0; i < agents.length; i++) {
      const input = i === 0 ? fullTask : `原始任务：${fullTask}\n\n上一位 AI 的产出：\n${carry}\n\n请在上方基础上继续完善，给出你的最终产出。`;
      const rec = await step(agents[i], i === 0 ? "主笔" : "执行", input, i === 0);
      carry = rec.output || carry;
    }
    final = carry;
  } else if (mode === "review") {
    const writer = a(0), reviewer = agents.length > 1 ? a(1) : a(0);
    let draft = (await step(writer, "主笔", fullTask, true)).output;
    for (let r = 0; r < rounds; r++) {
      const crit = (await step(reviewer, "评审", `请评审以下初稿并给出具体改进建议：\n\n${draft}`)).output;
      draft = (await step(writer, "修订", `任务：${fullTask}\n\n初稿：\n${draft}\n\n评审意见：\n${crit}\n请据此修订，输出完整终稿。`)).output;
    }
    final = draft;
  } else if (mode === "router") {
    const router = a(0), pool = agents.slice(1).length ? agents.slice(1) : agents;
    let chosen = pool, decision = "";
    if (useMock) {
      const rec = await step(router, "调度", `请分析任务并选择最合适的 AI 执行：\n\n${fullTask}`);
      decision = rec.output;
      chosen = pool.length > 1 ? pool.slice(0, Math.max(1, Math.ceil(pool.length / 2))) : pool;
    } else {
      const names = pool.map((x, i) => `${i}:${x.name}`).join(", ");
      const rec = await step(router, "调度", `任务：${fullTask}\n候选 AI：${names}\n只输出要选用的序号（逗号分隔），并简述理由。`);
      decision = rec.output;
      const nums = (String(rec.output).match(/\d+/g) || []).map(Number).filter((n) => n >= 0 && n < pool.length);
      if (nums.length) chosen = nums.map((n) => pool[n]);
    }
    const recs = await Promise.all(chosen.map((ag) => step(ag, "执行", `依据调度决策执行任务：\n${fullTask}\n\n调度说明：${decision}`, true)));
    final = `**调度决策**：${decision}\n\n` + recs.map((r) => `### ${r.agentName}\n${r.output}`).join("\n\n---\n\n");
  } else {
    throw new Error("未知协同模式: " + mode);
  }
  // 落地执行：从协同产出中提取结构化变更指令并应用到 NEOPS 平台真实文件
  let landing = null;
  if (!useMock && payload.landing) {
    landing = applyLanding(final, userId, task);
    if (landing) emit("landing", landing);
  }
  emit("done", { mode, task, mock: useMock, steps, final, stepCount: steps.length, attachments: files.map((f) => f.name), landing });
}

/* 从协同产出中提取 <<<EXEC>...</EXEC> 的 JSON 指令块并落地 */
function applyLanding(finalText, userId, taskDesc) {
  const m = /<<<EXEC>\s*([\s\S]*?)\s*<\/EXEC>>>/.exec(String(finalText || ""));
  if (!m) return { applied: false, reason: "协同产出中未找到落地指令块" };
  let ops;
  try { ops = JSON.parse(m[1]); } catch (e) { return { applied: false, reason: "落地指令 JSON 解析失败：" + e.message }; }
  if (!Array.isArray(ops) || !ops.length) return { applied: false, reason: "落地指令为空" };
  try {
    const job = executor.apply(null, ops, { by: "collab", userId, note: String(taskDesc).slice(0, 200) });
    return { applied: job.status === "applied", job, changes: job.changes.map((c) => ({ path: c.path, op: c.op })) };
  } catch (e) {
    return { applied: false, reason: e.message };
  }
}

/* ---------- 静态文件 ---------- */
function serveStatic(req, res, urlPath) {
  // 禁止访问运行数据与隐藏文件（密钥、用户库、上传件一律经鉴权 API 读取）
  if (/^\/data(\/|$)/i.test(urlPath) || /(^|\/)\.[^/]+/.test(urlPath)) { res.writeHead(403).end("Forbidden"); return; }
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
function serveAttachment(res, rec, download) {
  const inline = rec.mime.startsWith("image/") && !download;
  const name = encodeURIComponent(rec.name).replace(/['()*]/g, "");
  res.writeHead(200, {
    "Content-Type": rec.mime, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=300",
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
  });
  res.end(store.readFileBuffer(rec));
}

/* ---------- HTTP 主入口 ---------- */
const server = http.createServer(wrap(async (req, res) => {
  const urlPath = decodeURIComponent(req.url.split("?")[0]);
  const qs = req.url.split("?")[1] || "";
  const method = req.method;

  if (method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization" });
    return res.end();
  }

  /* ===== 认证端点（公开） ===== */
  if (urlPath === "/api/auth/login" && method === "POST") {
    const ip = clientIp(req);
    if (auth.rateLimited(ip)) return sendJson(res, 429, { ok: false, error: "尝试次数过多，请 15 分钟后重试" });
    const body = await readBody(req);
    const result = auth.login(body.username, body.password);
    if (!result.ok) { auth.recordFail(ip); return sendJson(res, 200, result); }
    auth.clearFails(ip);
    return sendJson(res, 200, { ok: true, user: result.user }, { "Set-Cookie": auth.sessionCookie(result.token) });
  }
  if (urlPath === "/api/auth/register" && method === "POST") {
    const body = await readBody(req);
    return sendJson(res, 200, auth.register(body.username, body.password, body.displayName));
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
    const body = await readBody(req);
    return sendJson(res, 200, auth.changePassword(user.id, body.oldPassword, body.newPassword));
  }

  if (urlPath === "/login.html" || urlPath === "/login") return serveStatic(req, res, "/login.html");

  /* ===== 身份解析：网页会话 或 外部 Agent 服务令牌 ===== */
  let user = auth.currentUser(tokenFrom(req));
  let viaToken = false;
  if (!user && urlPath.startsWith("/api/agent/")) {
    const uid = store.userByToken(bearerFrom(req));
    if (uid) { user = auth.publicUserById(uid); viaToken = true; }
  }
  if (!user) {
    if (urlPath.startsWith("/api/")) return sendJson(res, 401, { error: "未登录或会话已过期" });
    return redirectLogin(res);
  }
  const uid = user.id;

  /* ===== 外部 Agent（如 WorkBuddy）任务队列 ===== */
  // 实时任务流：执行节点保持长连接，派单瞬间推送（无需轮询）
  if (urlPath === "/api/agent/stream" && method === "GET") {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no" });
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, user: uid })}\n\n`);
    const unsub = agentSubscribe(uid, res);
    const hb = setInterval(() => { try { res.write(": ping\n\n"); } catch (e) {} }, 20000);
    // 连接建立后，若有遗留 pending 任务也立即推送
    const pending = store.listTasks(uid).find((t) => t.status === "pending");
    if (pending) { const full = store.getTask(uid, pending.id); if (full) res.write(`event: task\ndata: ${JSON.stringify({ task: full })}\n\n`); }
    req.on("close", () => { clearInterval(hb); unsub(); });
    return;
  }
  if (urlPath === "/api/agent/pull" && method === "GET") {
    const task = store.pullTask(uid, viaToken ? "bearer-agent" : "web");
    return sendJson(res, 200, { ok: true, task });
  }
  const mResult = /^\/api\/agent\/tasks\/([A-Za-z0-9_]+)\/result$/.exec(urlPath);
  if (mResult && method === "POST") {
    const body = await readBody(req);
    return sendJson(res, 200, store.finishTask(uid, mResult[1], { ok: body.ok !== false, result: body.result, error: body.error }));
  }

  /* ===== 供应商 / 密钥托管 ===== */
  if (urlPath === "/api/providers" && method === "GET") return sendJson(res, 200, { providers: PROVIDERS });
  if (urlPath === "/api/secrets" && method === "GET") return sendJson(res, 200, { status: store.secretStatus(uid, Object.keys(PROVIDERS)) });
  if (urlPath === "/api/secrets" && method === "PUT") {
    const body = await readBody(req);
    return sendJson(res, 200, store.setSecret(uid, body.provider, body.apiKey));
  }
  const mSecret = /^\/api\/secrets\/([A-Za-z0-9_-]{1,32})$/.exec(urlPath);
  if (mSecret && method === "DELETE") return sendJson(res, 200, store.deleteSecret(uid, mSecret[1]));
  if (urlPath === "/api/ollama" && method === "GET") {
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 2500);
      const r = await fetch("http://localhost:11434/api/tags", { signal: ctl.signal }); clearTimeout(t);
      const d = await r.json();
      return sendJson(res, 200, { ok: true, available: true, models: (d.models || []).map((m) => m.name) });
    } catch (e) { return sendJson(res, 200, { ok: true, available: false, models: [] }); }
  }

  /* ===== 附件 ===== */
  if (urlPath === "/api/upload" && method === "POST") {
    const raw = await readRawBody(req, MAX_UPLOAD_BYTES);
    const parts = store.parseMultipart(raw, req.headers["content-type"]).filter((p) => p.name === "files");
    const files = [], errors = [];
    for (const p of parts.slice(0, 16)) {
      try { files.push(store.saveUpload(uid, p)); } catch (e) { errors.push(`${p.filename || "文件"}：${e.message}`); }
    }
    return sendJson(res, 200, { ok: files.length > 0, files, errors });
  }
  if (urlPath === "/api/files" && method === "GET") return sendJson(res, 200, { files: store.listFiles(uid) });
  const mFile = /^\/api\/files\/([A-Za-z0-9_]+)$/.exec(urlPath);
  if (mFile) {
    const rec = store.findFile(uid, mFile[1]);
    if (!rec) return sendJson(res, 404, { ok: false, error: "文件不存在" });
    if (method === "GET") return serveAttachment(res, rec, /[?&]download=1/.test(qs));
    if (method === "DELETE") return sendJson(res, 200, { ok: store.deleteFile(uid, mFile[1]) });
  }

  /* ===== 任务队列（网页侧） ===== */
  if (urlPath === "/api/tasks" && method === "POST") {
    const body = await readBody(req);
    const task = store.createTask(uid, { title: body.title, task: body.task, attachments: body.attachments || [] });
    const pushed = agentBroadcast(uid, store.getTask(uid, task.id));
    return sendJson(res, 200, { ok: true, task, pushed });
  }
  if (urlPath === "/api/tasks" && method === "GET") return sendJson(res, 200, { tasks: store.listTasks(uid) });

  /* ===== 落地执行（改 NEOPS 平台真实文件，仅管理员） ===== */
  const isAdmin = () => user.role === "admin";
  if (urlPath === "/api/exec/meta" && method === "GET") {
    return sendJson(res, 200, { ok: true, admin: isAdmin(), root: executor.PLATFORM_ROOT, allowDirs: executor.ALLOW_DIRS, denyDirs: executor.DENY_SEGMENTS });
  }
  if (urlPath === "/api/exec/read" && method === "POST") {
    if (!isAdmin()) return sendJson(res, 403, { ok: false, error: "仅管理员可读取平台文件" });
    const body = await readBody(req);
    try { return sendJson(res, 200, executor.readFile(body.path)); }
    catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  }
  if (urlPath === "/api/exec/preview" && method === "POST") {
    if (!isAdmin()) return sendJson(res, 403, { ok: false, error: "仅管理员可预览平台变更" });
    const body = await readBody(req);
    try {
      const changes = executor.preview(body.ops || []).map(({ _after, _before, ...pub }) => pub);
      return sendJson(res, 200, { ok: true, changes });
    } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  }
  if (urlPath === "/api/exec/apply" && method === "POST") {
    if (!isAdmin()) return sendJson(res, 403, { ok: false, error: "仅管理员可执行落地变更" });
    const body = await readBody(req);
    if (!body.confirm) return sendJson(res, 400, { ok: false, error: "必须确认 confirm=true 才执行" });
    try {
      const job = executor.apply(body.jobId, body.ops || [], { by: user.username, note: body.note || "", taskId: body.taskId || "" });
      return sendJson(res, 200, { ok: job.status === "applied", job });
    } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
  }
  if (urlPath === "/api/exec/jobs" && method === "GET") {
    if (!isAdmin()) return sendJson(res, 403, { ok: false, error: "仅管理员可查看" });
    return sendJson(res, 200, { ok: true, jobs: executor.listJobs() });
  }
  const mRollback = /^\/api\/exec\/rollback\/([A-Za-z0-9_]+)$/.exec(urlPath);
  if (mRollback && method === "POST") {
    if (!isAdmin()) return sendJson(res, 403, { ok: false, error: "仅管理员可回滚" });
    return sendJson(res, 200, executor.rollback(mRollback[1]));
  }

  /* ===== 服务令牌 ===== */
  if (urlPath === "/api/tokens" && method === "POST") { const body = await readBody(req); return sendJson(res, 200, { ok: true, token: store.createToken(uid, body.name) }); }
  if (urlPath === "/api/tokens" && method === "GET") return sendJson(res, 200, { tokens: store.listTokens(uid) });
  const mTok = /^\/api\/tokens\/([a-f0-9]{12})$/.exec(urlPath);
  if (mTok && method === "DELETE") return sendJson(res, 200, store.revokeToken(uid, mTok[1]));

  /* ===== 单模型直调 ===== */
  if (urlPath === "/api/chat" && method === "POST") {
    const body = await readBody(req);
    const ag = body.agent || body;
    ag.apiKey = store.getSecret(uid, ag.provider);
    return sendJson(res, 200, { ok: true, output: await callModel(ag, body.messages || [{ role: "user", content: body.task || "" }], body.options || {}) });
  }

  /* ===== 协同 ===== */
  if (urlPath === "/api/collab" && method === "POST") {
    const body = await readBody(req);
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no" });
    const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    emit("start", { mode: body.mode, agents: (body.agents || []).map((x) => x.name), mock: !!body.mock });
    try { await runCollab(body, emit, uid); emit("finished", { ok: true }); }
    catch (e) { emit("error", { message: e.message || String(e) }); }
    return res.end();
  }

  serveStatic(req, res, urlPath);
}));

server.listen(PORT, HOST, () => {
  console.log(`AI 协同工作台已启动: http://localhost:${PORT}`);
  console.log(`远程访问: http://<本机IP>:${PORT}`);
});
