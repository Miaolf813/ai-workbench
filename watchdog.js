/**
 * 工作台常驻看护
 * 每 5 秒探测 127.0.0.1:8003，不可达则后台拉起 server.js。
 * watchdog.pid 保证同一时刻只有一个看护实例；日志写 data/watchdog.log。
 */
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const DIR = __dirname;
const PORT = Number(process.env.WB_PORT || 8003);
const LOG = path.join(DIR, "data", "watchdog.log");
const PID_FILE = path.join(DIR, "data", "watchdog.pid");
const SERVER = path.join(DIR, "server.js");
const WORKER = path.join(DIR, "wb-worker.js");
const WORKER_PID_FILE = path.join(DIR, "data", "worker.pid");
const INTERVAL = 5000;

function log(msg) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\r\n`, "utf8");
  } catch (_) {}
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

// 互斥：已有看护实例则直接退出
try {
  const old = Number(fs.readFileSync(PID_FILE, "utf8").trim());
  if (old && old !== process.pid && pidAlive(old)) {
    log(`已有看护实例 PID=${old}，本实例退出`);
    process.exit(0);
  }
} catch (_) {}
try { fs.mkdirSync(path.dirname(PID_FILE), { recursive: true }); fs.writeFileSync(PID_FILE, String(process.pid)); } catch (_) {}

function portOpen(cb) {
  const socket = net.connect(PORT, "127.0.0.1");
  let done = false;
  const finish = (v) => { if (!done) { done = true; socket.destroy(); cb(v); } };
  socket.once("connect", () => finish(true));
  socket.once("error", () => finish(false));
  socket.setTimeout(1500, () => finish(false));
}

function startServer() {
  const out = fs.openSync(LOG, "a");
  const child = spawn(process.execPath, [SERVER], {
    cwd: DIR,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, PORT: String(PORT) },
  });
  child.unref();
  log(`拉起服务 PID=${child.pid}`);
}

/* 执行节点（WorkBuddy 无人值守收单执行）与网关一样常驻：掉线即拉起 */
function startWorker() {
  const out = fs.openSync(LOG, "a");
  const child = spawn(process.execPath, [WORKER], {
    cwd: DIR,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, PORT: String(PORT) },
  });
  child.unref();
  log(`拉起执行节点 PID=${child.pid}`);
}
function workerAlive() {
  try {
    const pid = Number(fs.readFileSync(WORKER_PID_FILE, "utf8").trim());
    return !!pid && pidAlive(pid);
  } catch (e) { return false; }
}

/* 豆包桥（以登录用户身份运行，代网关调用豆包）：不在线则通过计划任务以登录用户身份拉起；SYSTEM 账户不能直接拉起用户进程 */
const BRIDGE_PORT = 8004;
const BRIDGE_TASK = "AIWorkbench_DoubaoBridge";
let bridgeLastRun = 0;
function bridgeOpen(cb) {
  const socket = net.connect(BRIDGE_PORT, "127.0.0.1");
  let done = false;
  const finish = (v) => { if (!done) { done = true; socket.destroy(); cb(v); } };
  socket.once("connect", () => finish(true));
  socket.once("error", () => finish(false));
  socket.setTimeout(1500, () => finish(false));
}
function startBridge() {
  if (Date.now() - bridgeLastRun < 30000) return; // 计划任务拉起有延迟，30 秒内不重复拉
  bridgeLastRun = Date.now();
  const child = spawn("schtasks", ["/run", "/tn", BRIDGE_TASK], { windowsHide: true, stdio: "ignore" });
  child.on("error", () => {});
  log("豆包桥不在线，已请求以登录用户身份拉起");
}

function tick() {
  if (!workerAlive()) { log("执行节点不在运行，准备拉起"); startWorker(); }
  bridgeOpen((open) => { if (!open) startBridge(); });
  portOpen((open) => { if (!open) { log("探测端口不通，准备拉起"); startServer(); } });
}

process.on("exit", () => { try { if (Number(fs.readFileSync(PID_FILE, "utf8").trim()) === process.pid) fs.unlinkSync(PID_FILE); } catch (_) {} });

log(`看护启动 PID=${process.pid} 端口=${PORT}`);
tick();
setInterval(tick, INTERVAL);
