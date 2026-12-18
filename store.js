/* 存储模块 —— 附件上传 / 文本提取 / 密钥保险库 / 任务队列 / 服务令牌（零依赖） */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");

const DATA_DIR = path.join(__dirname, "data");
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
const INDEX_FILE = path.join(UPLOAD_DIR, "index.json");
const SECRETS_FILE = path.join(DATA_DIR, "secrets.json");
const MASTER_KEY_FILE = path.join(DATA_DIR, ".master-key");
const TASKS_FILE = path.join(DATA_DIR, "tasks.json");
const TOKENS_FILE = path.join(DATA_DIR, "service_tokens.json");

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_FILES_PER_REQUEST = 8;
const MAX_TEXT_CHARS = 20000;
const MAX_IMAGE_TO_MODEL_BYTES = 3 * 1024 * 1024;

const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const TEXT_TYPES = { ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".log": "text/plain", ".xml": "text/xml", ".html": "text/html", ".yaml": "text/yaml", ".yml": "text/yaml", ".ini": "text/plain", ".conf": "text/plain", ".py": "text/plain", ".js": "text/plain", ".ts": "text/plain", ".tsv": "text/tab-separated-values" };
const OFFICE_TYPES = { ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".pdf": "application/pdf" };
const ALLOWED = { ...IMAGE_TYPES, ...TEXT_TYPES, ...OFFICE_TYPES };

for (const d of [DATA_DIR, UPLOAD_DIR]) if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });

function readJson(file, fallback) {
  try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback; } catch (e) { return fallback; }
}
function writeJson(file, obj) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}
const uid = (p) => p + "_" + crypto.randomBytes(8).toString("hex");

/* ====================== 附件 ====================== */
function parseMultipart(buf, contentTypeHeader) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentTypeHeader || "");
  if (!m) throw new Error("缺少 multipart boundary");
  const delim = Buffer.from("--" + (m[1] || m[2]).trim());
  const marks = []; let from = 0;
  while (true) { const i = buf.indexOf(delim, from); if (i < 0) break; marks.push(i); from = i + delim.length; }
  if (marks.length < 1) throw new Error("multipart 格式错误");
  if (!marks[marks.length - 1]) marks.push(buf.length);
  const parts = [];
  for (let k = 0; k < marks.length - 1; k++) {
    let s = marks[k] + delim.length;
    if (buf[s] === 45 && buf[s + 1] === 45) break;
    if (buf[s] === 13 && buf[s + 1] === 10) s += 2;
    let e = marks[k + 1];
    if (buf[e - 2] === 13 && buf[e - 1] === 10) e -= 2;
    const headEnd = buf.indexOf("\r\n\r\n", s);
    if (headEnd < 0 || headEnd > e) continue;
    const head = buf.slice(s, headEnd).toString("utf8");
    const data = buf.slice(headEnd + 4, e);
    const name = /name="([^"]*)"/i.exec(head)?.[1] || "";
    const filename = /filename="([^"]*)"/i.exec(head)?.[1] || "";
    const type = /content-type:\s*([^\r\n;]+)/i.exec(head)?.[1]?.trim().toLowerCase() || "application/octet-stream";
    parts.push({ name, filename: decodeURIComponent(filename), contentType: type, data });
  }
  return parts;
}
function sniffImage(buf) {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && buf.toString("ascii", 0, 3) === "GIF") return "image/gif";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}
function saveUpload(userId, part) {
  const safe = String(part.filename || "file").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 120);
  const ext = path.extname(safe).toLowerCase();
  const sniffed = sniffImage(part.data);
  let mime = ALLOWED[ext];
  if (!mime && sniffed) mime = sniffed; // 无扩展名但内容是图片
  if (!mime) throw new Error(`不支持的文件类型：${ext || "未知"}（支持图片、文本/代码、docx/xlsx/pdf）`);
  if (IMAGE_TYPES[ext] && !sniffed) throw new Error("文件内容不是有效图片");
  if (part.data.length === 0) throw new Error("文件为空");
  if (part.data.length > MAX_FILE_BYTES) throw new Error("单个文件不得超过 8MB");
  mime = sniffed || mime;
  const id = uid("f");
  const dir = path.join(UPLOAD_DIR, userId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const stored = id + (ext || (mime === "image/png" ? ".png" : ".bin"));
  fs.writeFileSync(path.join(dir, stored), part.data, { mode: 0o600 });
  const index = readJson(INDEX_FILE, { files: [] });
  const rec = {
    id, userId, name: safe, size: part.data.length, mime, stored,
    sha256: crypto.createHash("sha256").update(part.data).digest("hex"),
    text: extractText(ext, part.data), createdAt: new Date().toISOString(),
  };
  index.files.push(rec);
  writeJson(INDEX_FILE, index);
  return publicFile(rec);
}
function findFile(userId, id) {
  const rec = readJson(INDEX_FILE, { files: [] }).files.find((f) => f.id === id);
  if (!rec || rec.userId !== userId) return null; // 严格按用户隔离
  return rec;
}
function readFileBuffer(rec) {
  return fs.readFileSync(path.join(UPLOAD_DIR, rec.userId, rec.stored));
}
function deleteFile(userId, id) {
  const index = readJson(INDEX_FILE, { files: [] });
  const rec = index.files.find((f) => f.id === id && f.userId === userId);
  if (!rec) return false;
  index.files = index.files.filter((f) => f.id !== id);
  writeJson(INDEX_FILE, index);
  try { fs.unlinkSync(path.join(UPLOAD_DIR, userId, rec.stored)); } catch (e) {}
  return true;
}
function listFiles(userId) {
  return readJson(INDEX_FILE, { files: [] }).files.filter((f) => f.userId === userId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(publicFile);
}
function publicFile(f) {
  return { id: f.id, name: f.name, size: f.size, mime: f.mime, createdAt: f.createdAt, textChars: (f.text || "").length };
}
/* 供协同/任务使用：文本 + 图片 dataURL */
function filesForPrompt(userId, ids) {
  const out = [];
  for (const id of (ids || []).slice(0, MAX_FILES_PER_REQUEST)) {
    const f = findFile(userId, id); if (!f) continue;
    const item = { id: f.id, name: f.name, mime: f.mime, size: f.size, text: f.text || "" };
    if (f.mime.startsWith("image/") && f.size <= MAX_IMAGE_TO_MODEL_BYTES) {
      item.dataUrl = `data:${f.mime};base64,${readFileBuffer(f).toString("base64")}`;
    }
    out.push(item);
  }
  return out;
}

/* ---------- 文本提取 ---------- */
function stripTags(xml) {
  return xml.replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
function zipEntries(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  let eocd = -1;
  for (let p = buf.length - 22; p >= min; p--) if (buf.readUInt32LE(p) === 0x06054b50) { eocd = p; break; }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  const out = new Map(); let p = cdOff;
  for (let k = 0; k < count && p + 46 <= buf.length; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    if (name.endsWith("/") || lho + 30 > buf.length) continue;
    const ln = buf.readUInt16LE(lho + 26), le = buf.readUInt16LE(lho + 28), ds = lho + 30 + ln + le;
    if (ds + csize > buf.length) continue;
    const comp = buf.subarray(ds, ds + csize);
    try { const data = method === 0 ? comp : method === 8 ? zlib.inflateRawSync(comp) : null; if (data) out.set(name, data); } catch (e) {}
  }
  return out;
}
function pdfText(buf) {
  let s = "";
  try {
    const str = buf.toString("latin1");
    const re = /\(((?:\\.|[^\\)])*)\)\s*Tj/g; let m;
    while ((m = re.exec(str)) && s.length < MAX_TEXT_CHARS) s += m[1].replace(/\\([()\\])/g, "$1").replace(/\\n/g, "\n") + " ";
  } catch (e) {}
  return s.replace(/\s+/g, " ").trim();
}
function extractText(ext, buf) {
  try {
    if (TEXT_TYPES[ext]) return buf.toString("utf8").slice(0, MAX_TEXT_CHARS * 3).slice(0, MAX_TEXT_CHARS);
    if (ext === ".docx") {
      const z = zipEntries(buf); if (!z || !z.has("word/document.xml")) return "";
      return stripTags(z.get("word/document.xml").toString("utf8").replace(/<\/w:p>/g, "\n")).slice(0, MAX_TEXT_CHARS);
    }
    if (ext === ".xlsx") {
      const z = zipEntries(buf); if (!z) return "";
      let s = "";
      if (z.has("xl/sharedStrings.xml")) s += stripTags(z.get("xl/sharedStrings.xml").toString("utf8").replace(/<\/si>/g, "\n")) + "\n";
      return s.slice(0, MAX_TEXT_CHARS);
    }
    if (ext === ".pdf") { const t = pdfText(buf); return t.length >= 20 ? t.slice(0, MAX_TEXT_CHARS) : ""; }
  } catch (e) {}
  return "";
}

/* ====================== 密钥保险库 ====================== */
function masterKey() {
  if (fs.existsSync(MASTER_KEY_FILE)) return Buffer.from(fs.readFileSync(MASTER_KEY_FILE, "utf8").trim(), "hex");
  const k = crypto.randomBytes(32);
  fs.writeFileSync(MASTER_KEY_FILE, k.toString("hex"), { encoding: "utf8", mode: 0o600 });
  return k;
}
function envKey(provider) { return process.env["WB_KEY_" + String(provider || "").toUpperCase()] || ""; }
function setSecret(userId, provider, apiKey) {
  apiKey = String(apiKey || "").trim();
  if (!apiKey || apiKey.length < 8) return { ok: false, error: "密钥格式不正确" };
  if (!/^[a-z0-9_-]{1,32}$/i.test(provider)) return { ok: false, error: "服务商标识不合法" };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", masterKey(), iv);
  const ct = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);
  const all = readJson(SECRETS_FILE, {});
  all[userId] = all[userId] || {};
  all[userId][provider] = { iv: iv.toString("hex"), ct: ct.toString("hex"), tag: cipher.getAuthTag().toString("hex"), at: new Date().toISOString() };
  writeJson(SECRETS_FILE, all);
  return { ok: true, masked: mask(apiKey), source: "vault" };
}
function deleteSecret(userId, provider) {
  const all = readJson(SECRETS_FILE, {});
  if (all[userId]?.[provider]) { delete all[userId][provider]; writeJson(SECRETS_FILE, all); }
  return { ok: true };
}
function getSecret(userId, provider) {
  const rec = readJson(SECRETS_FILE, {})[userId]?.[provider];
  if (rec) {
    try {
      const d = crypto.createDecipheriv("aes-256-gcm", masterKey(), Buffer.from(rec.iv, "hex"));
      d.setAuthTag(Buffer.from(rec.tag, "hex"));
      return Buffer.concat([d.update(Buffer.from(rec.ct, "hex")), d.final()]).toString("utf8");
    } catch (e) { return ""; }
  }
  return envKey(provider); // 管理员在服务器环境变量托管的密钥
}
function secretSource(userId, provider) {
  if (readJson(SECRETS_FILE, {})[userId]?.[provider]) return "vault";
  return envKey(provider) ? "server" : "";
}
function mask(k) { return k.length <= 4 ? "••••" : "••••" + k.slice(-4); }
function secretStatus(userId, providers) {
  const out = {};
  for (const p of providers) { const src = secretSource(userId, p); out[p] = { configured: !!src, source: src }; }
  return out;
}

/* ====================== 任务队列（外部 Agent 如 WorkBuddy 领取执行） ====================== */
// 队列时效：pending 无人领取 / running 节点领取后失联，超过 TTL 即判超时，防止僵尸任务阻塞后续派单
const TASK_PENDING_TTL_MS = 30 * 60 * 1000;
const TASK_RUNNING_TTL_MS = 30 * 60 * 1000;
const MAX_TASK_CHARS = 60000;
function loadTasks() {
  const all = readJson(TASKS_FILE, []);
  const now = Date.now(); let expired = 0;
  for (const t of all) {
    const isStalePending = t.status === "pending" && now - Date.parse(t.createdAt) > TASK_PENDING_TTL_MS;
    const isStaleRunning = t.status === "running" && now - Date.parse(t.startedAt || t.createdAt) > TASK_RUNNING_TTL_MS;
    if (isStalePending || isStaleRunning) {
      t.status = "failed";
      t.error = isStalePending
        ? "任务超时：30 分钟内无执行节点领取（执行节点离线）"
        : "任务超时：执行节点领取后 30 分钟内未回写结果";
      t.finishedAt = new Date().toISOString(); expired++;
    }
  }
  if (expired) writeJson(TASKS_FILE, all);
  return all;
}
function createTask(userId, { title, task, attachments = [], source = "web", model = "", tier = "" }) {
  const all = loadTasks();
  const t = {
    id: uid("t"), userId, title: String(title || "").slice(0, 120), task: String(task || "").slice(0, MAX_TASK_CHARS),
    model: String(model || "").slice(0, 60), tier: String(tier || "").slice(0, 20),
    attachmentIds: attachments.slice(0, MAX_FILES_PER_REQUEST).map((a) => (typeof a === "string" ? a : a.id)),
    status: "pending", result: "", error: "", worker: "", createdAt: new Date().toISOString(), startedAt: "", finishedAt: "",
  };
  all.push(t); writeJson(TASKS_FILE, all);
  return publicTask(t);
}
function publicTask(t) {
  return { id: t.id, title: t.title, task: t.task, model: t.model, tier: t.tier, attachments: t.attachmentIds, status: t.status, result: t.result, error: t.error, worker: t.worker, createdAt: t.createdAt, finishedAt: t.finishedAt };
}
function listTasks(userId) { return loadTasks().filter((t) => t.userId === userId).slice(-50).reverse().map(publicTask); }
function getTask(userId, id) {
  const t = loadTasks().find((x) => x.id === id && x.userId === userId);
  return t ? publicTask(t) : null;
}
/* 领取任务：指定 taskId 时只领该任务（与实时推送配套，避免领到别的积压单）；不指定则取最早的 pending */
function pullTask(userId, worker, taskId) {
  const all = loadTasks();
  let t;
  if (taskId) {
    t = all.find((x) => x.id === taskId && x.userId === userId);
    if (!t) return { error: "任务不存在：" + taskId };
    if (t.status !== "pending") return { error: "任务不可领取（当前状态 " + t.status + "）：" + taskId, status: t.status };
  } else {
    t = all.find((x) => x.userId === userId && x.status === "pending");
    if (!t) return null;
  }
  t.status = "running"; t.worker = worker; t.startedAt = new Date().toISOString();
  writeJson(TASKS_FILE, all);
  const files = filesForPrompt(userId, t.attachmentIds);
  return { ...publicTask(t), files };
}
function finishTask(userId, id, { ok = true, result = "", error = "" }) {
  const all = loadTasks();
  const t = all.find((x) => x.id === id && x.userId === userId);
  if (!t) return { ok: false, error: "任务不存在" };
  if (t.status === "done") return { ok: false, error: "任务已完成，不可重复提交" };
  t.status = ok ? "done" : "failed"; t.result = String(result || "").slice(0, 60000); t.error = String(error || "").slice(0, 500);
  t.finishedAt = new Date().toISOString();
  writeJson(TASKS_FILE, all);
  return { ok: true, task: publicTask(t) };
}

/* ====================== 服务令牌（Bearer） ====================== */
function createToken(userId, name) {
  const token = "wb_" + crypto.randomBytes(24).toString("hex");
  const all = readJson(TOKENS_FILE, {});
  all[crypto.createHash("sha256").update(token).digest("hex")] = { userId, name: String(name || "agent").slice(0,40), createdAt: new Date().toISOString(), lastUsed: "" };
  writeJson(TOKENS_FILE, all);
  return token; // 仅此一次返回明文
}
function userByToken(token) {
  if (!/^wb_[a-f0-9]{48}$/.test(token || "")) return null;
  const h = crypto.createHash("sha256").update(token).digest("hex");
  const all = readJson(TOKENS_FILE, {});
  const rec = all[h];
  if (!rec) return null;
  rec.lastUsed = new Date().toISOString(); writeJson(TOKENS_FILE, all);
  return rec.userId;
}
function listTokens(userId) {
  return Object.entries(readJson(TOKENS_FILE, {})).filter(([, v]) => v.userId === userId)
    .map(([h, v]) => ({ id: h.slice(0, 12), name: v.name, createdAt: v.createdAt, lastUsed: v.lastUsed }));
}
function revokeToken(userId, idPrefix) {
  const all = readJson(TOKENS_FILE, {});
  for (const h of Object.keys(all)) if (h.startsWith(idPrefix) && all[h].userId === userId) { delete all[h]; }
  writeJson(TOKENS_FILE, all);
  return { ok: true };
}

module.exports = {
  MAX_FILE_BYTES, MAX_FILES_PER_REQUEST, TASK_PENDING_TTL_MS, MAX_TASK_CHARS,
  parseMultipart, saveUpload, findFile, readFileBuffer, deleteFile, listFiles, filesForPrompt,
  setSecret, deleteSecret, getSecret, secretStatus, mask, envKey,
  createTask, listTasks, getTask, pullTask, finishTask,
  createToken, userByToken, listTokens, revokeToken,
};
