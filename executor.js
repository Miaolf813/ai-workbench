/* 落地执行器 —— 把工作台指令安全地落到 NEOPS 平台真实文件（备份/应用/回滚/审计）
 * 安全约束：
 *  - 目标根固定为 D:\NEOPS_v11.5_Pro，禁止越界
 *  - 目录白名单，禁止数据库/密钥/备份目录
 *  - 仅结构化操作 replace/append/write，不执行任意命令
 *  - 每次改动前自动备份原文件，支持原样回滚
 */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PLATFORM_ROOT = "D:\\NEOPS_v11.5_Pro";
const BACKUP_DIR = path.join(PLATFORM_ROOT, "data", "backups", "ai-workbench-exec");
const AUDIT_FILE = path.join(BACKUP_DIR, "audit.jsonl");
const JOBS_FILE = path.join(BACKUP_DIR, "jobs.json");

// 允许改动的目录（相对平台根）；数据库/密钥/备份/运行时数据一律禁止
const ALLOW_DIRS = [
  "center", "docs", "dashboard", "finance", "guardian", "deploy",
  "mobile", "assets", "scripts", "tools",
];
const DENY_SEGMENTS = [
  "mysql_data", "node_modules", ".venv", ".git", "data", "logs",
  "neops_backup", "call_recordings",
];
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function ensureDirs() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function resolveSafe(relPath) {
  const p = String(relPath || "").trim().replace(/\\/g, "/");
  if (!p || p.includes("\0") || /(^|\/)\.\.(\/|$)/.test(p)) throw new Error("非法路径");
  const segs = p.split("/").filter(Boolean);
  if (!segs.length) throw new Error("空路径");
  if (DENY_SEGMENTS.some((d) => segs.includes(d))) throw new Error("禁止改动该目录（安全限制）");
  if (!ALLOW_DIRS.includes(segs[0])) throw new Error("目标目录不在白名单内：" + segs[0]);
  const abs = path.join(PLATFORM_ROOT, ...segs);
  if (!abs.startsWith(PLATFORM_ROOT)) throw new Error("路径越界");
  return abs;
}

function audit(rec) {
  ensureDirs();
  fs.appendFileSync(AUDIT_FILE, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + "\n", "utf8");
}

function loadJobs() {
  try { if (fs.existsSync(JOBS_FILE)) return JSON.parse(fs.readFileSync(JOBS_FILE, "utf8")); } catch (e) {}
  return [];
}
function saveJobs(jobs) {
  ensureDirs();
  fs.writeFileSync(JOBS_FILE, JSON.stringify(jobs, null, 2), "utf8");
}

/** 预览变更（不落盘）：校验路径、计算 diff 摘要 */
function preview(ops) {
  const results = [];
  for (const op of ops) {
    const abs = resolveSafe(op.path);
    const exists = fs.existsSync(abs);
    const before = exists ? fs.readFileSync(abs) : Buffer.alloc(0);
    if (before.length > MAX_FILE_BYTES) throw new Error("文件过大，拒绝：" + op.path);
    let after;
    if (op.op === "write") after = Buffer.from(String(op.content || ""), "utf8");
    else if (op.op === "append") after = Buffer.concat([before, Buffer.from(String(op.content || ""), "utf8")]);
    else if (op.op === "replace") {
      if (!exists) throw new Error("replace 目标不存在：" + op.path);
      const needle = String(op.find || "");
      if (!needle) throw new Error("replace 缺少 find");
      const text = before.toString("utf8");
      if (!text.includes(needle)) throw new Error("未找到要替换的内容：" + op.path);
      after = Buffer.from(text.replace(needle, String(op.replacement || "")), "utf8");
    } else throw new Error("未知操作：" + op.op);
    if (after.length > MAX_FILE_BYTES) throw new Error("变更后文件过大：" + op.path);
    results.push({
      path: op.path, op: op.op, existed: exists,
      beforeBytes: before.length, afterBytes: after.length,
      beforeSha: sha256(before), afterSha: sha256(after),
      changed: !before.equals(after),
      _after: after.toString("base64"),
      _before: exists ? before.toString("base64") : null,
    });
  }
  return results;
}

/** 应用变更：先备份原文件，再写入，记录 job 供回滚 */
function apply(jobId, ops, meta = {}) {
  ensureDirs();
  const previewed = preview(ops);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const job = {
    id: jobId || ("exec_" + crypto.randomBytes(6).toString("hex")),
    ts: new Date().toISOString(),
    meta,
    status: "applying",
    changes: [],
  };
  try {
    for (const p of previewed) {
      const abs = resolveSafe(p.path);
      const backupRel = path.join("ai-workbench-exec", stamp, p.path.replace(/[\/\\]/g, "__"));
      const backupAbs = path.join(PLATFORM_ROOT, "data", "backups", backupRel);
      fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
      if (p.existed) fs.writeFileSync(backupAbs, Buffer.from(p._before, "base64"));
      fs.writeFileSync(abs, Buffer.from(p._after, "base64"));
      job.changes.push({
        path: p.path, op: p.op,
        backup: p.existed ? backupRel : null,
        beforeSha: p.beforeSha, afterSha: p.afterSha,
      });
      audit({ job: job.id, action: "apply", path: p.path, op: p.op, beforeSha: p.beforeSha, afterSha: p.afterSha });
    }
    job.status = "applied";
  } catch (e) {
    job.status = "failed";
    job.error = e.message || String(e);
    // 失败则回滚已应用的变更
    for (const c of job.changes) {
      try {
        const abs = resolveSafe(c.path);
        if (c.backup) {
          const backupAbs = path.join(PLATFORM_ROOT, "data", "backups", c.backup);
          fs.writeFileSync(abs, fs.readFileSync(backupAbs));
        } else fs.unlinkSync(abs);
        audit({ job: job.id, action: "auto-rollback", path: c.path });
      } catch (e2) {}
    }
  }
  const jobs = loadJobs(); jobs.push(job); saveJobs(jobs);
  return job;
}

/** 回滚某个 job 的全部变更 */
function rollback(jobId) {
  const jobs = loadJobs();
  const job = jobs.find((j) => j.id === jobId);
  if (!job) return { ok: false, error: "任务不存在" };
  if (job.status !== "applied") return { ok: false, error: "任务未成功应用，无需回滚" };
  for (const c of job.changes) {
    const abs = resolveSafe(c.path);
    if (c.backup) {
      const backupAbs = path.join(PLATFORM_ROOT, "data", "backups", c.backup);
      fs.writeFileSync(abs, fs.readFileSync(backupAbs));
    } else if (fs.existsSync(abs)) fs.unlinkSync(abs);
    audit({ job: job.id, action: "rollback", path: c.path });
  }
  job.status = "rolled_back"; job.rolledBackAt = new Date().toISOString();
  saveJobs(jobs);
  return { ok: true, job };
}

function listJobs() { return loadJobs().slice().reverse().slice(0, 50); }
function getJob(id) { return loadJobs().find((j) => j.id === id) || null; }
function readFile(relPath) {
  const abs = resolveSafe(relPath);
  if (!fs.existsSync(abs)) return { ok: false, error: "文件不存在" };
  const buf = fs.readFileSync(abs);
  return { ok: true, text: buf.toString("utf8"), bytes: buf.length, sha: sha256(buf) };
}

module.exports = {
  PLATFORM_ROOT, ALLOW_DIRS, DENY_SEGMENTS,
  resolveSafe, preview, apply, rollback, listJobs, getJob, readFile, audit,
};
