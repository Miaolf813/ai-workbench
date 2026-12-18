/**
 * 豆包桥（以登录用户身份常驻的小进程）
 * 工作台网关由开机计划任务以 SYSTEM 账户运行，而豆包命令行的设备身份与登录态按 Windows 账户加密保存，
 * SYSTEM 账户既读不到也不稳定（实测共享服务超时）。本进程以登录用户的身份运行，代网关调用豆包命令行。
 * 接口（仅本机，须带 x-bridge-token）：POST /status 登录状态；POST /login 生成登录二维码（写入 data/doubao-login-qr.png）；POST /ask 执行单次任务。
 * 看护：watchdog.js 探测本端口，不通则通过计划任务 AIWorkbench_DoubaoBridge 以登录用户身份拉起。
 */
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const DIR = __dirname;
const PORT = Number(process.env.WB_DOUBAO_BRIDGE_PORT) || 8004;
const RUN = path.join(DIR, "data", "doubao-cli", "node_modules", "@bytedance", "doubao-cli", "scripts", "run.cjs");
const WORK = path.join(DIR, "data", "doubao_cwd"); // 隔离工作区：豆包只在这个空目录内工作
const QR = path.join(DIR, "data", "doubao-login-qr.png");
const TOKEN_FILE = path.join(DIR, "data", "doubao_bridge_token");
const PID_FILE = path.join(DIR, "data", "doubao_bridge.pid");
const LOG = path.join(DIR, "data", "doubao_bridge.log");
const BAD = /login_required|auth_unavailable|internal_error|service_unavailable|无法启动|缺失|无效|ENOENT|error/i;

function log(msg) { try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\r\n`, "utf8"); } catch (e) {} }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }
/* 互斥：已有实例在运行则退出 */
try {
  const old = Number(fs.readFileSync(PID_FILE, "utf8").trim());
  if (old && old !== process.pid && pidAlive(old)) { log(`已有豆包桥实例 PID=${old}，本实例退出`); process.exit(0); }
} catch (e) {}
try { fs.mkdirSync(path.dirname(PID_FILE), { recursive: true }); fs.writeFileSync(PID_FILE, String(process.pid)); } catch (e) {}
process.on("exit", () => { try { if (Number(fs.readFileSync(PID_FILE, "utf8").trim()) === process.pid) fs.unlinkSync(PID_FILE); } catch (e) {} });
/* 本机访问令牌：首启生成，网关读取同一文件后随请求带来 */
let TOKEN = "";
try { TOKEN = fs.readFileSync(TOKEN_FILE, "utf8").trim(); } catch (e) {}
if (!TOKEN) { TOKEN = crypto.randomBytes(24).toString("hex"); try { fs.writeFileSync(TOKEN_FILE, TOKEN, { mode: 0o600 }); } catch (e) {} }

function installed() { try { return fs.existsSync(RUN); } catch (e) { return false; } }
function spawnDoubao(args, input, timeoutMs) {
  return new Promise((resolve) => {
    if (!installed()) return resolve({ ok: false, error: "未安装豆包命令行工具（ai-workbench/data/doubao-cli）" });
    let out = "", err = "", done = false, child;
    try {
      fs.mkdirSync(WORK, { recursive: true });
      child = spawn(process.execPath, [RUN, ...args], { cwd: path.join(DIR, "data", "doubao-cli"), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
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

/* 登录二维码：同一时刻只允许一个登录流程；结果文案留给页面显示原因
 * 自动续码：二维码约 1 分钟过期。开启登录后若流程以过期/失败结束，自动重新发起并覆盖二维码文件，
 * 直到登录成功或调用方取消，避免用户扫到过期码。 */
let loginProc = null, qrAt = 0, loginLast = "", loginBuf = "", wantLogin = false, loginRetry = null, loginTries = 0;
const LOGIN_MAX_TRIES = 30; // 自动续码上限：约 30 分钟后自动停止，避免无人扫码时无限占用豆包后台
function startLogin() {
  wantLogin = true;
  if (loginProc) return;
  loginTries += 1;
  loginProc = spawn(process.execPath, [RUN, "login", "--qr=png"], { cwd: path.join(DIR, "data", "doubao-cli"), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  qrAt = 0; loginBuf = "";
  const take = (d) => {
    loginBuf += d; const m = loginBuf.match(/QR_IMAGE=(.+)/);
    if (m && !qrAt) { try { fs.copyFileSync(m[1].trim(), QR); qrAt = Date.now(); log("登录二维码已生成"); } catch (e) {} }
  };
  loginProc.stdout.on("data", take); loginProc.stderr.on("data", take);
  loginProc.on("error", () => { loginProc = null; });
  loginProc.on("close", (code) => {
    loginLast = loginBuf.replace(/QR_IMAGE=.+\r?\n?/, "").trim().split(/\r?\n/).filter(Boolean).slice(-3).join("；").slice(-300);
    log(`登录流程结束 code=${code} 结果=${loginLast}`);
    loginProc = null; qrAt = 0; try { fs.unlinkSync(QR); } catch (e) {}
    const ok = code === 0 && !/auth_unavailable|过期|login_required|error/i.test(loginLast);
    if (ok) { wantLogin = false; return; }
    if (wantLogin && loginTries >= LOGIN_MAX_TRIES) { wantLogin = false; log("自动续码已达上限，停止；需要时请重新点击生成登录二维码"); return; }
    if (wantLogin) {
      clearTimeout(loginRetry);
      loginRetry = setTimeout(() => { if (wantLogin && !loginProc) { log("自动重新生成登录二维码"); try { startLogin(); } catch (e) { log("自动重试失败：" + e.message); } } }, 1200);
    }
  });
}
async function status() {
  if (!installed()) return { ok: true, installed: false, loggedIn: false, bridge: true };
  if (loginProc) return { ok: true, installed: true, loggedIn: false, pending: true, bridge: true, detail: "二维码已生成，等待手机扫码并确认", lastLogin: loginLast };
  const r = await spawnDoubao(["auth", "status", "--verify"], "", 45000);
  const all = r.ok ? (r.out + "\n" + r.err) : (r.error || "");
  return { ok: true, installed: true, bridge: true, loggedIn: !!r.ok && !!all.trim() && !BAD.test(all), detail: String(all).trim().slice(0, 200), lastLogin: loginLast };
}

function json(res, code, obj) { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); }
function readBody(req) {
  return new Promise((resolve) => {
    let s = ""; const chunks = []; let size = 0;
    req.on("data", (c) => { size += c.length; if (size > 2e6) { req.destroy(); return; } chunks.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}
async function handle(req, res) {
  try {
    if (req.method !== "POST") return json(res, 404, { ok: false, error: "not found" });
    if (!TOKEN || req.headers["x-bridge-token"] !== TOKEN) return json(res, 401, { ok: false, error: "unauthorized" });
    const body = await readBody(req);
    if (body.cmd === "status") return json(res, 200, await status());
    if (body.cmd === "login") {
      if (!installed()) return json(res, 400, { ok: false, error: "未安装豆包命令行工具" });
      if (!loginProc) startLogin();
      for (let i = 0; i < 200 && !qrAt; i++) { await new Promise((r) => setTimeout(r, 250)); if (!loginProc) break; }
      return json(res, 200, qrAt ? { ok: true } : { ok: false, error: "二维码生成失败：" + loginBuf.slice(0, 200) + (loginLast ? "；" + loginLast : "") });
    }
    if (body.cmd === "cancel-login") {
      wantLogin = false; clearTimeout(loginRetry); loginTries = 0;
      if (loginProc) { try { loginProc.kill(); } catch (e) {} }
      return json(res, 200, { ok: true });
    }
    if (body.cmd === "ask") {
      // 先判登录态：未登录立即返回原因，不启动任务进程空等（否则会卡到超时）
      const st = await status();
      if (!st.loggedIn) return json(res, 200, { ok: false, error: st.pending ? "豆包正在等待手机扫码登录，登录完成后再执行" : "豆包未登录：请到「集成中心 → 豆包接入」生成登录二维码，用手机豆包扫码" });
      const model = String(body.model || "").trim();
      const args = ["-p", "-", "--output-format", "json", "--permission-mode", "ask_risky", "-C", WORK, ...(model && !/默认|内置/.test(model) ? ["--model", model] : [])];
      const r = await spawnDoubao(args, String(body.prompt || "").slice(0, 250000), Number(body.timeoutMs) || 240000);
      return json(res, 200, r);
    }
    return json(res, 400, { ok: false, error: "unknown cmd" });
  } catch (e) { json(res, 500, { ok: false, error: e.message || String(e) }); }
}

fs.mkdirSync(path.dirname(LOG), { recursive: true });
http.createServer(handle).listen(PORT, "127.0.0.1", () => log(`豆包桥启动 PID=${process.pid} 端口=${PORT} 用户目录=${process.env.USERPROFILE}`));
