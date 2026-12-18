/**
 * WorkBuddy 执行节点（无人值守守护）
 * 平台是主控：本节点长连接工作台实时收单 → 按任务号定向领取 → 调用本机 WorkBuddy 内置引擎执行 → 结果回写平台。
 * 落地改动不由本节点直接写文件，而是由执行节点在产出中给出 <<<EXEC>>>…<<<END>>> 指令块，
 * 平台执行器统一做白名单校验 / 自动备份 / 回滚 / 审计。
 *
 * 认证：使用工作台首启时自动生成的内置服务令牌 data/worker_token（绑定管理员，仅本机可读）。
 * 引擎：WorkBuddy 桌面版自带的内置命令行引擎（需在其命令行里登录一次账号，见 README「执行节点」）。
 * 自测：WB_WORKER_BACKEND=echo 时不调用引擎，直接回写一段含落地指令块的模拟结果，用于验证收单/领取/回写链路。
 */
"use strict";
const fs = require("fs");
const path = require("path");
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
  }
  if (r.ok) log(`[${id}] 执行完成 · 回写 ${r.result.length} 字`);
  else log(`[${id}] 执行失败 · ${r.error}`);
  const errorText = r.notLoggedIn
    ? "执行节点未登录 WorkBuddy 账号：请在终端执行  node \"" + findCli() + "\"  然后输入 /login 完成一次账号登录，之后任务会自动执行。"
    : r.error;
  await api("POST", `/api/agent/tasks/${id}/result`, r.ok ? { ok: true, result: r.result } : { ok: false, error: errorText });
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

acquireLock();
log(`执行节点启动 PID=${process.pid} 引擎=${findCli() || "未找到"} 平台目录=${PLATFORM_DIR}`);
connect();
