/**
 * WorkBuddy 执行节点（无人值守守护）
 * 平台是主控：本节点长连接工作台实时收单 → 按任务号定向领取 → 调用本机 WorkBuddy 内置引擎执行 → 结果回写平台。
 * 落地改动不由本节点直接写文件，而是由执行节点在产出中给出 <<<EXEC>>>…<<<END>>> 指令块，
 * 平台执行器统一做白名单校验 / 自动备份 / 回滚 / 审计。
 *
 * 认证：使用工作台首启时自动生成的内置服务令牌 data/worker_token（绑定管理员，仅本机可读）。
 * 引擎：优先调用本机 WorkBuddy 内置命令行引擎；该引擎不可用时（安装包只带精简构建、无登录界面而未登录，或本机未安装）
 *       自动改用「平台兜底执行」：由平台已配置的模型作答，节点代为执行只读检索（见下方「平台兜底执行」）。
 * 自测：WB_WORKER_BACKEND=echo 时不调用引擎，直接回写一段含落地指令块的模拟结果，用于验证收单/领取/回写链路。
 */
"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const DIR = __dirname;
const BASE = (process.env.WB_BASE || "http://127.0.0.1:8003").replace(/\/+$/, "");
const TOKEN_FILE = path.join(DIR, "data", "worker_token");
const PID_FILE = path.join(DIR, "data", "worker.pid");
const LOG = path.join(DIR, "data", "worker.log");
const PLATFORM_DIR = "D:\\NEOPS_v11.5_Pro";
/* 执行后端：workbuddy=调用本机 WorkBuddy 内置引擎；echo=自测（不调引擎，回写含落地指令的模拟结果），仅用于验证收单/回写/落地链路 */
function backend() {
  return process.env.WB_WORKER_BACKEND === "echo" ? "echo" : "workbuddy"; // 自测后端只能由手工启动时显式指定，常驻节点永远走真实引擎
}
const TASK_TIMEOUT_MS = 25 * 60 * 1000; // 须小于平台队列 30 分钟的 running 超时
const TIER_TO_EFFORT = { "快速": "low", "均衡": "medium", "极致": "high" };

/* ---------- 日志 / 互斥 ---------- */
function log(msg) {
  try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\r\n`, "utf8"); } catch (e) {}
  console.log(msg);
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }
function acquireLock() {
  try {
    const old = Number(fs.readFileSync(PID_FILE, "utf8").trim());
    if (old && old !== process.pid && pidAlive(old)) { log(`已有执行节点实例 PID=${old}，本实例退出`); process.exit(0); }
  } catch (e) {}
  fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
  fs.writeFileSync(PID_FILE, String(process.pid));
}
process.on("exit", () => { try { if (Number(fs.readFileSync(PID_FILE, "utf8").trim()) === process.pid) fs.unlinkSync(PID_FILE); } catch (e) {} });

/* ---------- 定位 WorkBuddy 内置引擎 ---------- */
function findCli() {
  if (process.env.WB_CLI && fs.existsSync(process.env.WB_CLI)) return process.env.WB_CLI;
  const root = "C:\\Program Files\\WorkBuddy\\versions";
  let best = null;
  try {
    for (const v of fs.readdirSync(root)) {
      const bin = path.join(root, v, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
      if (!fs.existsSync(bin)) continue;
      const score = v.split(".").map((n) => parseInt(n, 10) || 0);
      if (!best || score[0] > best.score[0] || (score[0] === best.score[0] && (score[1] > best.score[1] || (score[1] === best.score[1] && score[2] > best.score[2])))) best = { bin, score };
    }
  } catch (e) {}
  return best ? best.bin : null;
}

/* ---------- 调用引擎（无头模式） ---------- */
function runCli({ prompt, model, effort, attachDir }) {
  const cli = findCli();
  if (!cli) return Promise.resolve({ ok: false, error: "未找到 WorkBuddy 内置引擎（C:\\Program Files\\WorkBuddy\\versions\\*\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy）" });
  const args = [
    cli, "-p",
    "--model", model || "auto",
    "--effort", effort || "medium",
    "--output-format", "json",
    "--max-turns", "12",
    "--no-session-persistence",
    "--tools", "Read,Grep,Glob",
    "--add-dir", PLATFORM_DIR,
    ...(attachDir ? ["--add-dir", attachDir] : []),
    "-y",
  ];
  return new Promise((resolve) => {
    let out = "", err = "", done = false;
    let child;
    try {
      // WorkBuddy 安装包只带 lite-wb 构建（cli/dist/codebuddy-lite-wb.mjs），须显式指定；否则入口按 headless/full 找不到模块
      const WORK_CWD = path.join(DIR, "data", "worker_cwd");
      fs.mkdirSync(WORK_CWD, { recursive: true });
      child = spawn(process.execPath, args, {
        cwd: WORK_CWD, // 平台目录只经 --add-dir 授权只读访问，不在其内启动引擎
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1" },
      });
    } catch (e) { return resolve({ ok: false, error: "引擎启动失败：" + e.message }); }
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); try { child.kill(); } catch (e) {} resolve(r); };
    const timer = setTimeout(() => finish({ ok: false, error: "引擎执行超时（25 分钟）" }), TASK_TIMEOUT_MS);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => finish({ ok: false, error: "引擎进程错误：" + e.message }));
    child.on("close", (code) => {
      if (/Authentication required/i.test(err + out)) return finish({ ok: false, notLoggedIn: true, error: "执行节点未登录 WorkBuddy 账号" });
      const text = extractResult(out) || out.trim();
      if (!text) return finish({ ok: false, error: ("引擎无输出（exit " + code + "）：" + err.trim().slice(0, 400)).trim() });
      finish({ ok: true, result: text });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
  });
}
/* --output-format json：取 result 字段；兼容单对象 / 结果数组 / 非 JSON 原文 */
function extractResult(out) { const s = String(out || "").trim();
  if (!s) return "";
  try {
    const j = JSON.parse(s);
    const pick = (x) => (x && typeof x === "object" && typeof x.result === "string") ? x.result : null;
    const hit = pick(j) || (Array.isArray(j) ? pick(j[j.length - 1]) : null);
    if (hit) return hit;
  } catch (e) {}
  return s;
}

/* ---------- 平台兜底执行（WorkBuddy 内置引擎不可用时自动启用） ----------
 * 模型经平台 /api/agent/chat 调用（供应商由平台服务端固定，当前为 DeepSeek）；模型不直接读盘，
 * 而是在答复中输出 <<<TOOL>>>{...}<<<END>>> 检索指令块，由本节点在平台目录内只读执行后回填，直到给出最终答复。
 * 本节点始终不写平台目录：写文件只经平台落地执行器（预检 → 验收 → 落地）。 */
const FALLBACK_ROUNDS = Number(process.env.WB_FALLBACK_ROUNDS) || 8;
const READ_MAX_BYTES = 48 * 1024;
const SKIP_DIRS = new Set(["node_modules", "__pycache__", ".git"]);
const TEXT_EXT = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".html", ".css", ".json", ".md", ".txt", ".yml", ".yaml", ".ini", ".toml", ".sql", ".sh", ".bat", ".cmd", ".ps1", ".xml", ".csv", ".log", ".env", ".cfg", ".conf"]);
const TOOL_RE = /<<<TOOL>>>\s*([\s\S]*?)\s*<<<END>>>/g;
const PLATFORM_ROOT = path.resolve(PLATFORM_DIR);
/* 只读附加范围：SOP 技能包（任务常需核实技能包现状，如「继续未完成的任务」）。
 * 仅允许读取，写入仍只走平台落地执行器且只允许平台目录。 */
const SKILL_RO_DIRS = [path.join(os.homedir(), ".workbuddy", "skills", "neops-fix-sop")];
function inPlatform(p) {
  const abs = path.resolve(PLATFORM_ROOT, String(p || "").trim().replace(/\\/g, "/").replace(/^\/+/, ""));
  return abs === PLATFORM_ROOT || abs.toLowerCase().startsWith(PLATFORM_ROOT.toLowerCase() + path.sep) ? abs : null;
}
function readScope(p) {
  const raw = String(p || ".").trim().replace(/\\/g, "/");
  const inP = inPlatform(raw || ".");
  if (inP) return inP;
  const abs = path.resolve(raw || ".");
  for (const d of SKILL_RO_DIRS) {
    const root = path.resolve(d);
    if (abs === root || abs.toLowerCase().startsWith(root.toLowerCase() + path.sep)) return abs;
  }
  return null;
}
function relLabel(fp) {
  const abs = path.resolve(fp);
  return abs.toLowerCase().startsWith(PLATFORM_ROOT.toLowerCase() + path.sep) ? path.relative(PLATFORM_ROOT, abs) : abs;
}
function clip(s, n) { s = String(s == null ? "" : s); return s.length > n ? s.slice(0, n) + `\n…（内容过长已截断，共 ${s.length} 字）` : s; }
function runTool(name, args) {
  try {
    if (name === "read_file") {
      const abs = readScope(args.path);
      if (!abs) return { ok: false, error: "路径不在允许读取的范围内（平台目录 " + PLATFORM_DIR + " 或 SOP 技能包目录）：" + args.path };
      if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) return { ok: false, error: "文件不存在：" + args.path };
      if (fs.statSync(abs).size > 5 * 1024 * 1024) return { ok: false, error: "文件超过 5MB，不支持读取：" + args.path };
      const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/);
      const from = Math.max(0, (Number(args.offset) || 1) - 1);
      const count = Math.min(Number(args.limit) || 400, 800);
      return { ok: true, output: `（共 ${lines.length} 行）\n` + clip(lines.slice(from, from + count).map((l, i) => `${from + i + 1}: ${l}`).join("\n"), READ_MAX_BYTES) };
    }
    if (name === "list_dir") {
      const abs = readScope(args.path || ".");
      if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return { ok: false, error: "目录不存在或不在允许读取的范围内：" + (args.path || ".") };
      const ents = fs.readdirSync(abs, { withFileTypes: true }).filter((e) => !e.name.startsWith(".")).slice(0, 300);
      return { ok: true, output: clip(ents.map((e) => (e.isDirectory() ? "[目录] " : "[文件] ") + e.name).join("\n"), READ_MAX_BYTES) || "（空目录）" };
    }
    if (name === "grep") {
      const abs = readScope(args.path || ".");
      if (!abs || !fs.existsSync(abs)) return { ok: false, error: "搜索路径不存在或不在允许读取的范围内：" + (args.path || ".") };
      const re = new RegExp(String(args.pattern || ""), "i");
      const hits = []; let files = 0;
      (function walk(d, depth) {
        if (hits.length >= 60 || files >= 500 || depth > 6) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (hits.length >= 60 || files >= 500) return;
          if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
          const fp = path.join(d, e.name);
          if (e.isDirectory()) { walk(fp, depth + 1); continue; }
          if (!TEXT_EXT.has(path.extname(e.name).toLowerCase())) continue;
          let lines; try { if (fs.statSync(fp).size > 2 * 1024 * 1024) continue; lines = fs.readFileSync(fp, "utf8").split(/\r?\n/); } catch (x) { continue; }
          files++;
          for (let i = 0; i < lines.length && hits.length < 60; i++) if (re.test(lines[i])) hits.push(relLabel(fp) + ":" + (i + 1) + ": " + lines[i].trim().slice(0, 240));
        }
      })(abs, 0);
      return { ok: true, output: hits.length ? clip(hits.join("\n"), READ_MAX_BYTES) : "无匹配" };
    }
    return { ok: false, error: "未知工具：" + name };
  } catch (e) { return { ok: false, error: "检索失败：" + e.message }; }
}
async function chat(messages) {
  const r = await api("POST", "/api/agent/chat", { messages });
  if (!r.ok || !r.data || r.data.ok === false || !r.data.output) throw new Error((r.data && r.data.error) || "平台模型调用失败（HTTP " + r.status + "）");
  return String(r.data.output);
}
async function runFallback(prompt) {
  const system = [
    "你是 NEOPS 运维平台的执行节点，负责按工作指令给出可直接落地、可验收的执行产出，全中文、结论前置。",
    `平台代码目录：${PLATFORM_DIR}（只读；另可只读 SOP 技能包目录 ${SKILL_RO_DIRS[0]}）。你不能直接读盘：需要查看时，在答复中输出检索指令块，格式严格为 <<<TOOL>>>{"tool":"read_file","args":{"path":"center/backend_service/xxx.py","offset":1,"limit":200}}<<<END>>>，一次可输出多个。`,
    "可用工具：read_file（读文件，path 为相对平台目录或绝对路径，offset 起始行，limit 行数）、list_dir（列目录，args: path）、grep（正则搜索，args: pattern、path 可选，默认全平台）。",
    "规则：1）先检索核实再下结论，不得编造文件内容；2）信息足够后立即给出最终答复，最终答复中不得再含检索指令块；3）任务若带有【落地指令约定】：经检索确认需要改文件时，最终答复必须以 <<<EXEC>>>…<<<END>>> 指令块结尾（没有指令块平台就不会落地）；经检索确认无需改文件、或目标不在平台可写目录内时，在末尾单独一行输出 <<<NOEXEC>>>理由<<<END>>>；不得以「需用户确认」「待拍板」代替二者之一，也不得无标记结束；目标已完成的，输出 NOEXEC 并附核实证据；4）附所依据的文件路径与行号。",
  ].join("\n");
  const msgs = [{ role: "system", content: system }, { role: "user", content: prompt + (/任务附件/.test(prompt) ? "\n\n（说明：当前为平台兜底执行，不支持查看图片，附件仅列出文件名；请在答复中写明哪些附件未能查看。）" : "") }];
  let reminded = 0; // 任务带落地约定而答复漏了指令块时，最多追问两次
  for (let round = 0; round < FALLBACK_ROUNDS; round++) {
    const last = round === FALLBACK_ROUNDS - 1;
    if (last) msgs.push({ role: "user", content: "检索与追问次数已用完，请立即基于已有信息给出最终答复，不要再输出检索指令块。" });
    let timer; // 响应到达后立即清掉超时计时器，避免空等计时器拖住进程
    const out = await Promise.race([chat(msgs), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("平台模型响应超时（10 分钟）")), 10 * 60 * 1000); })]).finally(() => clearTimeout(timer));
    const calls = last ? [] : [...out.matchAll(TOOL_RE)];
    if (!calls.length) {
      const text = out.replace(TOOL_RE, "").trim();
      // 任务要求落地但答复没有指令块 → 追问（最多两次），强制二选一（给指令块 / 明确声明无需改动），避免任务不了了之
      if (reminded < 2 && /【落地指令约定】/.test(prompt) && !/<<<EXEC>>>/.test(text) && !/<<<NOEXEC>>>/.test(text) && round < FALLBACK_ROUNDS - 1) {
        reminded++;
        const stronger = reminded === 2 ? "\n这是第二次追问：仍无标记的答复将被平台标注为「未按落地约定交付」，验收会判为未通过并触发重做。已有检索证据足够判断时，直接给指令块，不要再次只给分析。" : "";
        msgs.push({ role: "assistant", content: out }, { role: "user", content: `任务带有【落地指令约定】，但你的答复没有落地指令块，平台不会落地任何改动。现在必须二选一，并在答复最末尾输出对应标记：\nA）经检索确认需要改文件 → 输出完整的 <<<EXEC>>>…<<<END>>> 指令块（只写你已检索核实过的文件；replace 的 find 必须逐字取自文件原文）；\nB）经检索确认无需改任何文件、目标已完成、或目标不在平台可写目录内 → 单独一行输出 <<<NOEXEC>>>理由<<<END>>>。\n不要以「需用户确认」代替二者之一，也不要无标记结束。${stronger}` });
        continue;
      }
      const noTag = /【落地指令约定】/.test(prompt) && !/<<<EXEC>>>/.test(text) && !/<<<NOEXEC>>>/.test(text);
      return noTag ? text + "\n\n【执行节点·未按落地约定交付】本答复缺少 <<<EXEC>>> 指令块或 <<<NOEXEC>>> 声明，平台不会落盘任何改动，验收应判为未通过。" : text;
    }
    msgs.push({ role: "assistant", content: out });
    msgs.push({ role: "user", content: calls.map((m) => {
      let c; try { c = JSON.parse(m[1]); } catch (e) { return "检索指令不是合法 JSON，已忽略。"; }
      const res = runTool(c.tool, c.args || {});
      return `【检索结果 ${c.tool}】\n${res.ok ? res.output : "失败：" + res.error}`;
    }).join("\n\n") });
  }
  return "";
}

/* ---------- 平台接口 ---------- */
function token() { try { return fs.readFileSync(TOKEN_FILE, "utf8").trim(); } catch (e) { return ""; } }
async function api(method, p, body) {
  const h = { authorization: "Bearer " + token() };
  if (body) h["content-type"] = "application/json";
  const r = await fetch(BASE + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  let d = null; try { d = await r.json(); } catch (e) {}
  return { status: r.status, ok: r.ok, data: d };
}

/* ---------- 执行单个任务 ---------- */
async function runTask(id) {
  const pulled = await api("GET", "/api/agent/pull?task=" + encodeURIComponent(id));
  if (!pulled.ok || !pulled.data || !pulled.data.task) { log(`[${id}] 未领取到任务：${pulled.data ? pulled.data.error : "HTTP " + pulled.status}`); return; }
  const t = pulled.data.task;
  log(`[${id}] 已领取 · ${t.title} · 模型=${t.model || "auto"} · 档位=${t.tier || "均衡"}`);
  // 附件落盘并把本机路径交给引擎（截图等图片由引擎用 Read 工具直接查看）
  let prompt = t.task, attachDir = null;
  try {
    const imgs = (t.files || []).filter((f) => f.dataUrl);
    if (imgs.length) {
      attachDir = path.join(DIR, "data", "worker_cwd", "attachments", id);
      fs.mkdirSync(attachDir, { recursive: true });
      const lines = [];
      for (const f of imgs) {
        const ext = (f.mime.split("/")[1] || "png").replace("jpeg", "jpg");
        const fp = path.join(attachDir, String(f.name || f.id).replace(/[\\/:*?"<>|]/g, "_").replace(/\.[^.]*$/, "") + "." + ext);
        fs.writeFileSync(fp, Buffer.from(f.dataUrl.split(",")[1], "base64"));
        lines.push(`- ${f.name}（${f.mime}，${Math.round(f.size / 1024)} KB）：${fp}`);
      }
      prompt += `\n\n--- 任务附件（${imgs.length} 个，已保存到本机，必须先用 Read 工具逐个查看图片内容再作答）---\n${lines.join("\n")}`;
    }
  } catch (e) { log(`[${id}] 附件落盘失败：${e.message}`); }
  let r;
  if (backend() === "echo") {
    const ph = /验收/.test(t.title) ? "验收" : /派发/.test(t.title) ? "派发" : "执行";
    if (ph === "验收") r = { ok: true, result: "【执行节点 · 自测验收】执行产出与预检一致，6 项验收要点全部通过。\n<<<VERDICT>>>PASS<<<END>>>" };
    else if (ph === "派发") r = { ok: true, result: "【执行节点 · 自测派发】工作指令：在运维平台 docs 目录新建 ai_workbench_验收探针.md，两行内容：标题「# AI 工作平台落地链路验收」与说明「本文件由协同工作流经落地执行器自动写入」。验收要点：路径、文件名、两行内容逐字一致、无附带改动。" };
    else r = { ok: true, result: `【执行节点 · 自测回写】已收到任务「${t.title}」，收单/领取/回写链路正常。按要求在 docs 目录新建验收文件：\n<<<EXEC>>>\n[{\"path\":\"docs/ai_workbench_验收探针.md\",\"op\":\"write\",\"content\":\"# AI 工作平台落地链路验收\\n本文件由协同工作流经落地执行器自动写入\\n\"}]\n<<<END>>>` };
  } else {
    r = await runCli({ prompt, model: t.model, effort: TIER_TO_EFFORT[t.tier] || "medium", attachDir });
    // 内置引擎不可用（未登录 / 本机未安装）→ 自动改用平台兜底执行，任务不落空
    if (!r.ok && (r.notLoggedIn || !findCli())) {
      log(`[${id}] 内置引擎不可用（${r.error}），自动改用平台兜底执行`);
      try {
        r = { ok: true, result: "【执行节点 · 平台兜底执行】WorkBuddy 内置引擎未登录，本任务已自动改用平台模型并实时读取平台文件完成，所列依据均可核对。\n\n" + await runFallback(prompt) };
      } catch (e) { r = { ok: false, error: "WorkBuddy 内置引擎未登录，平台兜底执行也未完成：" + e.message }; }
    }
  }
  if (r.ok) log(`[${id}] 执行完成 · 回写 ${r.result.length} 字`);
  else log(`[${id}] 执行失败 · ${r.error}`);
  await api("POST", `/api/agent/tasks/${id}/result`, r.ok ? { ok: true, result: r.result } : { ok: false, error: r.error });
}

/* ---------- 主循环：实时收单 → 串行执行 ---------- */
const queue = []; let busy = false;
async function pump() {
  if (busy) return; busy = true;
  try { while (queue.length) { const id = queue.shift(); try { await runTask(id); } catch (e) { log(`[${id}] 异常：${e.message}`); } } }
  finally { busy = false; }
}
function onTask(task) {
  if (!task || !task.id || task.status !== "pending") return;
  if (queue.includes(task.id)) return; // 重连时会重推积压任务，已排队的不重复
  queue.push(task.id); pump();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function connect() {
  let backoff = 1000;
  for (;;) {
    try {
      const ctrl = new AbortController();
      const resp = await fetch(BASE + "/api/agent/stream", { headers: { authorization: "Bearer " + token() }, signal: ctrl.signal });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      backoff = 1000;
      log(`已连接工作台 ${BASE}（实时收单中）`);
      const reader = resp.body.getReader(); const dec = new TextDecoder(); let buf = "";
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true }); let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          let ev = "message", data = "";
          for (const line of chunk.split("\n")) { if (line.startsWith("event:")) ev = line.slice(6).trim(); else if (line.startsWith("data:")) data += line.slice(5).trim(); }
          if (ev === "task" && data) { try { onTask(JSON.parse(data).task); } catch (e) {} }
        }
      }
      throw new Error("连接被关闭");
    } catch (e) {
      if (e.name === "AbortError") return;
      log(`连接断开：${e.message} · ${Math.round(backoff / 1000)} 秒后重连`);
      await sleep(backoff); backoff = Math.min(backoff * 2, 30000);
    }
  }
}

if (require.main === module) {
  acquireLock();
  log(`执行节点启动 PID=${process.pid} 引擎=${findCli() || "未找到（将使用平台兜底执行）"} 平台目录=${PLATFORM_DIR}`);
  connect();
}
module.exports = { runFallback, runTool, inPlatform };
