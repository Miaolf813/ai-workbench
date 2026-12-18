/* AI 协同工作台 —— 网关：认证 + 协同编排 + 附件 + 密钥托管 + 外部 Agent 任务队列（零依赖，Node 18+） */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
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
/* 某用户当前在线的执行节点数（长连接数），用于派单时判断执行节点是否在线 */
function agentOnlineCount(userId) { return agentStreams.get(userId)?.size || 0; }

/* 供应商预设 */
const AGENT_FALLBACK_PROVIDER = "deepseek"; // 执行节点兜底执行使用的模型供应商（与 wb-worker.js 保持一致）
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
  doubao:     { label: "豆包（本机豆包账号）", baseUrl: "",                                   model: "豆包默认模型",           keyHint: "无需 Key · 用已登录的豆包账号", doc: "https://www.npmjs.com/package/@bytedance/doubao-cli", noKey: true, cli: true },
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
  if (agent.provider === "doubao" || agent.cli) return callDoubao(agent, messages, opts); // 豆包：经官方豆包命令行工具，用本机已登录的豆包账号
  const base = (agent.baseUrl || "").replace(/\/+$/, "");
  if (!base) throw new Error("未配置接口地址 (baseUrl)");
  const headers = { "Content-Type": "application/json" };
  if (agent.apiKey) headers["Authorization"] = "Bearer " + agent.apiKey;
  const payload = {
    model: agent.model, messages,
    temperature: opts.temperature ?? 0.7,
    max_tokens: opts.maxTokens ?? 8000, stream: false, // 1600 会把派发指令/验收结论截断在句中，统一放宽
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

/* ---------- 豆包：官方豆包命令行工具（@bytedance/doubao-cli，装在 data/doubao-cli），用本机已登录的豆包账号 ---------- */
const DOUBAO_DIR = path.join(ROOT, "data", "doubao-cli");
const DOUBAO_RUN = path.join(DOUBAO_DIR, "node_modules", "@bytedance", "doubao-cli", "scripts", "run.cjs");
const DOUBAO_CWD = path.join(ROOT, "data", "doubao_cwd"); // 隔离工作区：豆包只在这个空目录内工作，不直接读写运维平台目录
const DOUBAO_QR = path.join(ROOT, "data", "doubao-login-qr.png");
let doubaoLoginProc = null, doubaoQrAt = 0, doubaoLoginLast = ""; // doubaoLoginLast：最近一次登录流程结束时的结果文案（供页面显示原因）
function doubaoInstalled() { try { return fs.existsSync(DOUBAO_RUN); } catch (e) { return false; } }
/* 豆包桥（doubao-bridge.js）：以登录用户身份常驻的小进程。豆包的设备身份与登录态按 Windows 账户加密保存，SYSTEM 账户下
 * 既读不到也不稳定（实测共享服务超时），所以网关优先把豆包调用交给桥；桥不在线时才回退为本地直接调用。 */
const DOUBAO_BRIDGE_PORT = 8004;
const DOUBAO_BRIDGE_TOKEN = path.join(ROOT, "data", "doubao_bridge_token");
async function doubaoBridge(cmd, body, timeoutMs) {
  let token = "";
  try { token = fs.readFileSync(DOUBAO_BRIDGE_TOKEN, "utf8").trim(); } catch (e) { return null; }
  if (!token) return null;
  try {
    const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const resp = await fetch(`http://127.0.0.1:${DOUBAO_BRIDGE_PORT}/${cmd}`, { method: "POST", headers: { "content-type": "application/json", "x-bridge-token": token }, body: JSON.stringify(body || {}), signal: ctrl.signal });
    clearTimeout(timer);
    if (!resp.ok) return null;
    return await resp.json();
  } catch (e) { return null; }
}
/* 网关由开机计划任务以 SYSTEM 账户运行，其用户目录是 systemprofile，找不到按用户安装的豆包命令行运行时与登录态；
 * 这里把子进程的用户目录显式指向工作台所属用户的目录（工作台位于 C:\Users\<用户>\ 之下时自动识别，亦可用 WB_PROFILE_DIR 指定）。 */
function doubaoEnv() {
  const m = /^(C:\\Users\\[^\\]+)(?:\\|$)/i.exec(ROOT);
  const profile = process.env.WB_PROFILE_DIR || (m ? m[1] : "");
  if (!profile) return { ...process.env };
  return { ...process.env, USERPROFILE: profile, HOME: profile, LOCALAPPDATA: path.join(profile, "AppData", "Local"), APPDATA: path.join(profile, "AppData", "Roaming") };
}
function doubaoSpawn(args, input, timeoutMs) {
  return new Promise((resolve) => {
    if (!doubaoInstalled()) return resolve({ ok: false, error: "未安装豆包命令行工具（ai-workbench/data/doubao-cli）" });
    let out = "", err = "", done = false, child;
    try {
      fs.mkdirSync(DOUBAO_CWD, { recursive: true });
      child = spawn(process.execPath, [DOUBAO_RUN, ...args], { cwd: DOUBAO_DIR, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: doubaoEnv() });
    } catch (e) { return resolve({ ok: false, error: "豆包命令行启动失败：" + e.message }); }
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); try { child.kill(); } catch (e) {} resolve(r); };
    const timer = setTimeout(() => finish({ ok: false, error: "豆包响应超时（" + Math.round(timeoutMs / 1000) + " 秒）" }), timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => finish({ ok: false, error: "豆包命令行进程错误：" + e.message }));
    child.on("close", (code) => finish({ ok: true, code, out, err }));
    child.stdin.on("error", () => {});
    child.stdin.end(input || "");
  });
}
/* --output-format json 的结果字段以实际版本为准：按优先级取首个非空字符串字段，取不到则回退原文 */
function doubaoText(out) {
  const s = String(out || "").trim();
  if (!s) return "";
  const candidates = [s, ...s.split(/\r?\n/).reverse().filter((l) => l.trim().startsWith("{"))];
  for (const t of candidates) {
    try {
      const seen = new Set();
      const pick = (x, depth) => {
        if (!x || typeof x !== "object" || depth > 5 || seen.has(x)) return null;
        seen.add(x);
        for (const k of ["result", "response", "text", "output", "content", "answer", "final_output", "finalOutput", "last_message"]) if (typeof x[k] === "string" && x[k].trim()) return x[k];
        for (const v of Object.values(x)) { const hit = pick(v, depth + 1); if (hit) return hit; }
        return null;
      };
      const hit = pick(JSON.parse(t), 0);
      if (hit) return hit;
    } catch (e) {}
  }
  return s;
}
async function callDoubao(agent, messages, opts = {}) {
  const text = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.filter((p) => p && p.type === "text").map((p) => p.text).join("\n") : "";
  const body = (messages || []).map((m) => m.role === "system" ? "【系统要求】\n" + text(m.content) : m.role === "assistant" ? "【此前的答复】\n" + text(m.content) : "【输入】\n" + text(m.content)).join("\n\n");
  const prompt = (body + "\n\n【要求】以上是本次调用的完整上下文，请直接给出对最后一条【输入】的答复，不要复述上下文。").slice(0, 250000);
  const model = String(agent.model || "").trim();
  // 隔离工作区 + 风险操作需确认：无人值守下无法确认，豆包只能读题作答，不能改文件或执行命令
  const args = ["-p", "-", "--output-format", "json", "--permission-mode", "ask_risky", "-C", DOUBAO_CWD, ...(model && !/默认|内置/.test(model) ? ["--model", model] : [])];
  const r = (await doubaoBridge("ask", { prompt, model: args.includes("--model") ? args[args.indexOf("--model") + 1] : "" }, (opts.timeoutMs || 240000) + 15000)) || (await doubaoSpawn(args, prompt, opts.timeoutMs || 240000));
  if (!r.ok) throw new Error(r.error);
  const all = r.out + "\n" + r.err;
  if (/login_required/i.test(all)) throw new Error("豆包未登录：请到「集成中心 → 豆包接入」生成登录二维码，用手机豆包扫码");
  const result = doubaoText(r.out);
  const fail = all.match(/^\s*([a-z_]+): (.+)$/m);
  if (fail && !result) throw new Error("豆包返回错误 " + fail[1] + "：" + fail[2].slice(0, 200));
  if (!result) throw new Error("豆包无输出：" + String(r.err || "").slice(0, 200));
  return result;
}

function mockOutput(agent, phase, task, extra = "") {
  const name = agent?.name || "AI";
  const t = String(task || "").replace(/\s+/g, " ").slice(0, 46);
  const tail = extra ? `\n补充上下文：${String(extra).replace(/\s+/g, " ").slice(0, 90)}…` : "";
  const lib = {
    "派发": `【${name} · 派发】已拆解任务「${t}」：① 明确要改的对象与范围；② 给出达标标准；③ 列出验收要点。执行节点请按以上指令执行并回传产出。${tail}`,
    "验收": `【${name} · 验收】逐条核对执行产出：范围一致、标准达标、验收要点全部覆盖。\n<<<VERDICT>>>PASS<<<END>>>`,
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
    "派发": "你的任务是分析任务并拆解成给执行节点的明确工作指令：要改什么、达成什么标准、验收要点。直接输出工作指令本身。",
    "验收": "你的任务是逐条核对执行产出是否满足原始任务与派发指令，指出不达标项。最后一行必须且只能输出 <<<VERDICT>>>PASS<<<END>>> 或 <<<VERDICT>>>FAIL<<<END>>>。",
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

/* ---------- 落地指令约定（执行节点在产出中按下述格式给出结构化变更，平台提取后经执行器安全落盘） ---------- */
const EXEC_BLOCK_RE = /<<<EXEC>{1,3}\s*([\s\S]*?)\s*(?:<<<END>>>|<\/EXEC>>>)/g;
const VERDICT_RE = /<<<VERDICT>>>\s*(PASS|FAIL)\s*<<<END>>>/;
function landingGuide() {
  return [
    "【落地指令约定】若本次任务需要改动运维平台（D:\\NEOPS_v11.5_Pro）的文件，除了文字说明，还必须在产出末尾给出结构化变更指令块，平台会自动备份后落盘：",
    "<<<EXEC>>>",
    "[{\"path\":\"docs/相对平台根的路径.md\",\"op\":\"write|append|replace\",\"content\":\"全文或追加内容\",\"find\":\"replace 时要被替换的原文\",\"replacement\":\"replace 时的替换内容\"}]",
    "<<<END>>>",
    "要求：path 相对平台根目录，只能落在 center/docs/dashboard/finance/guardian/deploy/mobile/assets/scripts/tools 目录；一个指令块内可放多条操作；指令块外不要出现 <<<END>>> 字样；不需要改文件则不要输出该指令块。",
  ].join("\n");
}
/* 从协同各步产出与终稿中提取全部落地指令块（兼容代码围栏），合并为操作数组 */
function collectExecOps(texts) {
  const ops = [], blocks = [];
  for (const text of texts) {
    EXEC_BLOCK_RE.lastIndex = 0;
    let m;
    while ((m = EXEC_BLOCK_RE.exec(String(text || "")))) {
      const body = m[1].replace(/^[ \t]*```[a-zA-Z]*\s*\n/, "").replace(/\n[ \t]*```\s*$/, "").trim();
      if (blocks.includes(body)) continue;
      blocks.push(body);
      try {
        const parsed = JSON.parse(body);
        if (Array.isArray(parsed)) ops.push(...parsed); else ops.push(parsed);
      } catch (e) { ops.push({ __invalid: true, error: "落地指令 JSON 解析失败：" + e.message, snippet: body.slice(0, 200) }); }
    }
  }
  return ops;
}

/* ---------- 协同编排 ---------- */
async function runCollab(payload, emit, user) {
  const userId = user.id;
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
          task: `${modelCfg}\n\n${systemPromptFor(phase, agent)}\n\n---\n\n${String(inputText)}${payload.landing ? "\n\n" + landingGuide() : ""}`,
          attachments: (payload.attachmentIds || []).slice(0, 8),
          model: agent.customModel || agent.model || "Hy4 flash",
          tier: agent.tier || "均衡",
        });
        const pushed = agentBroadcast(userId, store.getTask(userId, created.id));
        const online = agentOnlineCount(userId);
        emit("queue_wait", { i: idx, agentId: agent.id, agentName: agent.name, taskId: created.id, phase, pushed, online });
        const timeoutMs = Math.max(30000, Math.min(1800000, Number(options.queueTimeout) || 1560000)); // 默认 26 分钟，覆盖执行节点最长 25 分钟
        const deadline = Date.now() + timeoutMs;
        let task = null;
        while (Date.now() < deadline) {
          await sleep(1000);
          if (Date.now() % 20000 < 1000) emit("keepalive", { t: Date.now() }); // 长等待期间保活
          task = store.getTask(userId, created.id);
          if (task && (task.status === "done" || task.status === "failed")) break;
        }
        if (!task || task.status === "pending" || task.status === "running") {
          status = "error";
          error = (online || task && task.status === "running")
            ? `已派单给执行节点 ${agent.name}（任务号 ${created.id}），但 ${Math.round(timeoutMs / 1000)} 秒内未回写结果。可到「集成中心」查看任务状态。`
            : `执行节点离线：任务 ${created.id} 已入队，但当前没有属于本账号的 WorkBuddy 执行节点在线领取（内置执行节点绑定管理员账号）。任务会保留 30 分钟，节点上线后自动执行；长期离线请到「集成中心」查看节点状态。`;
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
  let dispatchExecSteps = null; // dispatch 闭环：仅保留最后一轮执行步骤供落地取值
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
      // 执行节点（如 WorkBuddy，队列型）固定参与执行，不由调度 AI 取舍；调度 AI 只在其余 AI 中挑选补充
      const fixed = pool.filter((x) => x.queue), pickable = pool.filter((x) => !x.queue);
      const names = pickable.map((x, i) => `${i}:${x.name}`).join(", ");
      const rec = await step(router, "调度", `任务：${fullTask}\n候选 AI：${names || "（无）"}\n只输出要选用的序号（逗号分隔），并简述理由。`);
      decision = rec.output;
      const nums = (String(rec.output).match(/\d+/g) || []).map(Number).filter((n) => n >= 0 && n < pickable.length);
      chosen = [...fixed, ...(nums.length ? nums.map((n) => pickable[n]) : pickable)];
    }
    const recs = await Promise.all(chosen.map((ag) => step(ag, "执行", `依据调度决策执行任务：\n${fullTask}\n\n调度说明：${decision}`, true)));
    final = `**调度决策**：${decision}\n\n` + recs.map((r) => `### ${r.agentName}\n${r.output}`).join("\n\n---\n\n");
  } else if (mode === "dispatch") {
    // 派发·执行·验收（闭环）：验收未通过时把验收意见回传给执行节点重做，直到通过或达到轮次上限
    const chief = a(0), workers = agents.slice(1).length ? agents.slice(1) : agents;
    const maxTries = Math.max(1, Math.min(4, Number(process.env.COLLAB_MAX_TRIES) || 3));
    const plan = await step(chief, "派发", `原始任务：${fullTask}\n\n请把该任务拆解成给执行节点的明确工作指令：要改什么、达成什么标准、验收要点。直接输出工作指令本身。`);
    const planText = plan.status === "done" ? plan.output : "";
    let lastRecs = [], lastVerdict = null, verdictText = "", tries = 0, passed = false, roundStart = 0;
    for (let attempt = 1; attempt <= maxTries; attempt++) {
      tries = attempt;
      roundStart = steps.length;
      const retryNote = attempt > 1
        ? `\n\n（第 ${attempt}/${maxTries} 轮重做：上一轮验收未通过，必须逐条按以下验收意见修订后重新交付，不得省略未完成项：\n${String(verdictText).slice(0, 3000)}\n）`
        : "";
      const recs = await Promise.all(workers.map((w) => step(w, "执行", `原始任务：${fullTask}\n\n调度派发的工作指令：\n${planText}${retryNote}\n\n（调度环节提示：${plan.error || "无"}）`, true)));
      const doneOut = recs.filter((r) => r.status === "done").map((r) => `[${r.agentName} 的执行产出]\n${r.output}`).join("\n\n");
      const failedOut = recs.filter((r) => r.status === "error").map((r) => `[${r.agentName}] 执行失败：${r.error}`).join("\n");
      // 落地预检（不写盘）：把本轮执行节点给出的变更指令交给执行器校验，结果作为事实材料供验收核对
      let preNote = "（本次未开启落地，或执行产出未包含落地指令）";
      if (!useMock && payload.landing && user.role === "admin") {
        const ops = collectExecOps(recs.filter((r) => r.status === "done").map((r) => r.output));
        const bad = ops.find((o) => !o || typeof o !== "object" || o.__invalid || !o.path);
        if (bad) preNote = "落地预检未通过：" + (bad.error || "落地指令缺少 path") + "（必须判 FAIL）";
        else if (ops.length) {
          try {
            const list = executor.preview(ops).map((p) => ({ path: p.path, op: p.op, existed: p.existed, beforeBytes: p.beforeBytes, afterBytes: p.afterBytes, changed: p.changed, afterText: Buffer.from(p._after, "base64").toString("utf8").slice(0, 6000) }));
            preNote = `平台执行器预检通过，验收 PASS 后将自动落盘（改前自动备份、可回滚），将产生以下 ${list.length} 项文件变更：\n${JSON.stringify(list, null, 2)}`;
          } catch (e) { preNote = "落地预检未通过：" + e.message + "（必须判 FAIL）"; }
        } else preNote = "执行产出未包含落地指令块（<<<EXEC>>>…<<<END>>>），不会有任何文件变更。";
      }
      emit("landing_precheck", { note: String(preNote).slice(0, 300) });
      const verdict = await step(chief, "验收", `原始任务：${fullTask}\n\n派发指令：\n${planText}\n\n执行产出：\n${doneOut || "（执行节点无产出）"}\n${failedOut}\n\n${preNote}\n\n请逐条核对执行产出与上述预检结果是否满足原始任务与派发指令。执行失败、无产出或预检未通过必须判 FAIL。文件变更以预检给出的变更后内容为准（无需执行节点另行写盘回执）。最后一行必须且只能输出 <<<VERDICT>>>PASS<<<END>>> 或 <<<VERDICT>>>FAIL<<<END>>>。`);
      verdictText = verdict.output || "";
      const vm = lastVerdict(verdictText);
      lastRecs = recs; lastVerdict = verdict;
      if (vm && vm[1] === "PASS") { passed = true; break; }
    }
    dispatchExecSteps = steps.slice(roundStart); // 落地只认最后一轮执行产出，避免多轮指令叠加
    const roundLabel = tries > 1 ? `（共 ${tries} 轮：初做 + ${tries - 1} 轮按验收意见重做）` : "";
    final = `**派发指令（${chief.name}）**\n${planText}\n\n` + lastRecs.map((r) => `### ${r.agentName} 执行\n${r.output || "（失败：" + r.error + "）"}`).join("\n\n") + `\n\n**验收结论（${chief.name}）**${roundLabel}\n${lastVerdict.output || "（验收失败：" + lastVerdict.error + "）"}`;
    if (!passed) emit("verdict_unclosed", { tries, maxTries });
  } else {
    throw new Error("未知协同模式: " + mode);
  }
  // 落地执行：从协同产出中提取结构化变更指令并应用到 NEOPS 平台真实文件
  let landing = null;
  if (!useMock && payload.landing) {
    landing = applyLanding({ steps, final, mode, userId, taskDesc: task, role: user.role, execSteps: dispatchExecSteps });
    if (landing) emit("landing", landing);
  }
  emit("done", { mode, task, mock: useMock, steps, final, stepCount: steps.length, attachments: files.map((f) => f.name), landing });
}

/* 落地：只认「执行类」步骤产出中的指令块（与预检范围一致）；派发模式下验收结论必须为 PASS，结论取最后一个匹配 */
const VERDICT_ALL_RE = /<<<VERDICT>>>\s*(PASS|FAIL)\s*<<<END>>>/g;
function lastVerdict(text) {
  const ms = [...String(text || "").matchAll(VERDICT_ALL_RE)];
  return ms.length ? ms[ms.length - 1] : null;
}
function applyLanding({ steps, final, mode, userId, taskDesc, role, execSteps }) {
  if (role !== "admin") return { applied: false, reason: "仅管理员账号可把协同结果落地到运维平台" };
  if (mode === "dispatch") {
    const v = steps.filter((s) => s.phase === "验收").pop();
    const m = v ? lastVerdict(v.output) : null;
    if (!m) return { applied: false, reason: "验收环节未给出明确结论（需 <<<VERDICT>>>PASS/FAIL<<<END>>>），未落地" };
    if (m[1] !== "PASS") return { applied: false, reason: "验收未通过，已拦截落地（详见验收结论）" };
  }
  // 派发/调度/评审/验收类步骤的产出不得携带落地指令，防止指令被复述后未经预检落盘
  // execSteps：dispatch 多轮重做时只认最后一轮执行产出，与预检范围保持一致
  const base = Array.isArray(execSteps) && execSteps.length ? execSteps : steps;
  const execOutputs = base.filter((s) => s.status === "done" && !["派发", "调度", "评审", "验收"].includes(s.phase)).map((s) => s.output);
  const ops = collectExecOps(mode === "dispatch" ? execOutputs : [...execOutputs, final]);
  if (!ops.length) return { applied: false, reason: "协同产出中未找到落地指令块（<<<EXEC>>>…<<<END>>>）" };
  const bad = ops.find((o) => !o || typeof o !== "object" || o.__invalid || !o.path);
  if (bad) return { applied: false, reason: bad.error || "落地指令缺少 path" };
  try {
    const job = executor.apply(null, ops, { by: "collab", userId, note: String(taskDesc).slice(0, 200) });
    return { applied: job.status === "applied", job, changes: job.changes.map((c) => ({ path: c.path, op: c.op })), reason: job.status === "applied" ? "" : job.error };
  } catch (e) {
    return { applied: false, reason: e.message };
  }
}

/* ---------- v2 内核（编排/记忆/技能/Agent 注册表） ---------- */
const v2api = require("./core/api");

/* ---------- 静态文件 ---------- */
function serveStatic(req, res, urlPath) {
  // 禁止访问运行数据与隐藏文件（密钥、用户库、上传件一律经鉴权 API 读取）
  // 先规范化：反斜杠统一为斜杠、压缩重复斜杠，防止 /data%5cx、//data/x 之类绕过
  const norm = "/" + String(urlPath).replace(/\\/g, "/").split("/").filter(Boolean).join("/");
  if (/^\/data(\/|$)/i.test(norm) || /(^|\/)\.[^/]+/.test(norm) || norm.includes("\0")) { res.writeHead(403).end("Forbidden"); return; }
  let filePath = norm === "/" ? "/index.html" : norm;
  filePath = path.join(ROOT, path.normalize(filePath).replace(/^(\.\.[/\\])+/, ""));
  const dataDir = path.join(ROOT, "data") + path.sep;
  if (!filePath.startsWith(ROOT) || (filePath + path.sep).startsWith(dataDir)) { res.writeHead(403).end("Forbidden"); return; }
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
    // 连接建立后，若有遗留 pending 任务也立即逐条推送（节点按任务号定向领取）
    for (const pending of store.listTasks(uid).filter((t) => t.status === "pending").reverse()) {
      const full = store.getTask(uid, pending.id); if (full) res.write(`event: task\ndata: ${JSON.stringify({ task: full })}\n\n`);
    }
    req.on("close", () => { clearInterval(hb); unsub(); });
    return;
  }
  if (urlPath === "/api/agent/status" && method === "GET") {
    return sendJson(res, 200, { ok: true, online: agentOnlineCount(uid), pending: store.listTasks(uid).filter((t) => t.status === "pending").length });
  }
  // 执行节点兜底执行用：WorkBuddy 内置引擎不可用时，节点凭服务令牌调用平台已配置的模型（供应商由服务端固定，令牌不能任选）
  if (urlPath === "/api/agent/chat" && method === "POST") {
    if (!viaToken) return sendJson(res, 403, { ok: false, error: "仅执行节点服务令牌可用" });
    const body = await readBody(req);
    const messages = (Array.isArray(body.messages) ? body.messages : []).filter((m) => m && ["system", "user", "assistant"].includes(m.role) && typeof m.content === "string").slice(-12);
    if (!messages.length || messages.reduce((n, m) => n + m.content.length, 0) > 200000) return sendJson(res, 400, { ok: false, error: "messages 为空或过长" });
    const p = PROVIDERS[AGENT_FALLBACK_PROVIDER] || {};
    const apiKey = p.baseUrl ? store.getSecret(uid, AGENT_FALLBACK_PROVIDER) : "";
    if (!apiKey) return sendJson(res, 400, { ok: false, error: `平台尚未配置 ${(p.label || AGENT_FALLBACK_PROVIDER)} 的接口密钥，无法兜底执行` });
    try {
      return sendJson(res, 200, { ok: true, output: await callModel({ provider: AGENT_FALLBACK_PROVIDER, baseUrl: p.baseUrl, model: p.model, apiKey }, messages, { maxTokens: 8000, timeoutMs: 240000 }) });
    } catch (e) { return sendJson(res, 502, { ok: false, error: "兜底模型调用失败：" + e.message }); }
  }
  if (urlPath === "/api/agent/pull" && method === "GET") {
    const wanted = new URLSearchParams(qs).get("task") || "";
    const task = store.pullTask(uid, viaToken ? "bearer-agent" : "web", wanted);
    if (task && task.error) return sendJson(res, 409, { ok: false, error: task.error, status: task.status });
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

  /* ===== 豆包接入：登录状态 / 登录二维码（仅管理员，二维码有效期约 1 分钟，过期后重新生成） ===== */
  if (urlPath === "/api/doubao/status" && method === "GET") {
    if (!doubaoInstalled()) return sendJson(res, 200, { ok: true, installed: false, loggedIn: false });
    const viaBridge = await doubaoBridge("status", {}, 60000); // 桥在线时以桥（登录用户身份）的结果为准
    if (viaBridge) return sendJson(res, 200, { ...viaBridge, bridge: true });
    // 登录流程进行中（二维码已生成、等待手机扫码确认）不查询也不判定：此时的输出是中间态，不能当作已登录
    if (doubaoLoginProc) return sendJson(res, 200, { ok: true, installed: true, loggedIn: false, pending: true, detail: "二维码已生成，等待手机扫码并确认" });
    const r = await doubaoSpawn(["auth", "status", "--verify"], "", 30000);
    const all = r.ok ? (r.out + "\n" + r.err) : (r.error || "");
    // 只有输出明确且不含「未登录 / 无法启动 / 缺失 / 错误」等标记才算已登录；空输出或异常一律按未登录处理
    const BAD = /login_required|auth_unavailable|internal_error|无法启动|缺失|无效|ENOENT|error/i;
    return sendJson(res, 200, { ok: true, installed: true, loggedIn: !!r.ok && !!all.trim() && !BAD.test(all), detail: String(all).trim().slice(0, 200), lastLogin: doubaoLoginLast });
  }
  if (urlPath === "/api/doubao/cancel-login" && method === "POST") {
    if (user.role !== "admin") return sendJson(res, 403, { ok: false, error: "仅管理员可操作" });
    await doubaoBridge("cancel-login", {}, 10000); // 停止豆包桥的自动续码
    if (doubaoLoginProc) { try { doubaoLoginProc.kill(); } catch (e) {} }
    return sendJson(res, 200, { ok: true });
  }
  if (urlPath === "/api/doubao/login-qr" && method === "POST") {
    if (user.role !== "admin") return sendJson(res, 403, { ok: false, error: "仅管理员可生成豆包登录二维码" });
    if (!doubaoInstalled()) return sendJson(res, 400, { ok: false, error: "未安装豆包命令行工具" });
    const viaBridge = await doubaoBridge("login", {}, 70000); // 桥在线时由桥以登录用户身份发起登录（登录态归登录用户所有）
    if (viaBridge) return sendJson(res, 200, viaBridge.ok ? { ok: true } : viaBridge);
    if (doubaoLoginProc) return sendJson(res, 200, { ok: true, pending: true });
    const proc = spawn(process.execPath, [DOUBAO_RUN, "login", "--qr=png"], { cwd: DOUBAO_DIR, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: doubaoEnv() });
    doubaoLoginProc = proc; doubaoQrAt = 0; let buf = "";
    const take = (d) => { buf += d; const m = buf.match(/QR_IMAGE=(.+)/); if (m && !doubaoQrAt) { try { fs.copyFileSync(m[1].trim(), DOUBAO_QR); doubaoQrAt = Date.now(); } catch (e) {} } };
    proc.stdout.on("data", take); proc.stderr.on("data", take);
    proc.on("error", () => { doubaoLoginProc = null; });
    proc.on("close", () => { doubaoLoginProc = null; doubaoQrAt = 0; doubaoLoginLast = buf.replace(/QR_IMAGE=.+\r?\n?/, "").trim().split(/\r?\n/).filter(Boolean).slice(-3).join("；").slice(-300); try { fs.unlinkSync(DOUBAO_QR); } catch (e) {} });
    for (let i = 0; i < 200 && !doubaoQrAt; i++) await new Promise((r) => setTimeout(r, 250)); // 服务账户下冷启动较慢，最多等 50 秒
    return sendJson(res, 200, doubaoQrAt ? { ok: true } : { ok: false, error: "二维码生成失败：" + buf.slice(0, 200) });
  }
  if (urlPath === "/api/doubao/qr" && method === "GET") {
    if (user.role !== "admin" || !fs.existsSync(DOUBAO_QR)) return sendJson(res, 404, { ok: false, error: "二维码不存在或已过期" });
    res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    return res.end(fs.readFileSync(DOUBAO_QR));
  }

  /* ===== 单模型直调 ===== */
  if (urlPath === "/api/chat" && method === "POST") {
    const body = await readBody(req);
    const ag = body.agent || body;
    const p = PROVIDERS[ag.provider] || {};
    ag.baseUrl = ag.baseUrl || p.baseUrl || "";
    ag.model = ag.model || p.model || "";
    if (p.queue) return sendJson(res, 400, { ok: false, error: "WorkBuddy 执行节点不支持直调，请在「协同工作」中派单执行" });
    ag.apiKey = p.noKey ? "" : store.getSecret(uid, ag.provider);
    return sendJson(res, 200, { ok: true, output: await callModel(ag, body.messages || [{ role: "user", content: body.task || "" }], body.options || {}) });
  }

  /* ===== 协同 ===== */
  if (urlPath === "/api/collab" && method === "POST") {
    const body = await readBody(req);
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no" });
    const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    emit("start", { mode: body.mode, agents: (body.agents || []).map((x) => x.name), mock: !!body.mock });
    try { await runCollab(body, emit, user); emit("finished", { ok: true }); }
    catch (e) { emit("error", { message: e.message || String(e) }); }
    return res.end();
  }

  /* ===== v2 命名空间：运行/记忆/技能/Agent/追踪/审计 ===== */
  if (urlPath.startsWith("/api/v2/")) {
    const handled = await v2api.handle({
      urlPath, qs, method, req, res, sendJson, readBody, user,
      callModel, store, PROVIDERS, agentBroadcast, agentOnlineCount, executor
    });
    if (handled) return;
  }

  serveStatic(req, res, urlPath);
}));

/* 内置执行节点（wb-worker.js）用的服务令牌：首次启动自动生成并绑定管理员，令牌只落本机 data/worker_token */
function ensureWorkerToken() {
  const file = path.join(ROOT, "data", "worker_token");
  try {
    if (fs.existsSync(file)) {
      const t = fs.readFileSync(file, "utf8").trim();
      if (store.userByToken(t)) return;
    }
    const admin = auth.firstUserByRole("admin");
    if (!admin) return;
    fs.writeFileSync(file, store.createToken(admin.id, "内置执行节点 wb-worker"), { encoding: "utf8", mode: 0o600 });
    console.log("已为内置执行节点生成服务令牌：" + file);
  } catch (e) { console.error("执行节点令牌生成失败：", e.message); }
}

server.listen(PORT, HOST, () => {
  ensureWorkerToken();
  console.log(`AI 协同工作台已启动: http://localhost:${PORT}`);
  console.log(`远程访问: http://<本机IP>:${PORT}`);
});
