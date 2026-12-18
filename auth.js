/* 认证模块 —— 用户存储 / 密码哈希 / 会话 / 限流（零依赖） */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DATA_DIR = path.join(__dirname, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const CRED_FILE = path.join(DATA_DIR, "ADMIN_CREDENTIALS.txt");
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
const SESSION_TTL = 24 * 60 * 60 * 1000; // 24h
const COOKIE_NAME = "wb_session";

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- 用户存储 ---------- */
function loadUsers() {
  try {
    if (!fs.existsSync(USERS_FILE)) return [];
    const arr = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function saveUsers(users) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), { encoding: "utf8", mode: 0o600 });
}

/* ---------- 密码哈希（scrypt + 随机盐） ---------- */
function hashPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, "hex") : crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return { salt: salt.toString("hex"), hash: hash.toString("hex") };
}
function verifyPassword(password, saltHex, hashHex) {
  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    const actual = crypto.scryptSync(String(password), salt, expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch (e) { return false; }
}

/* ---------- 首次初始化管理员 ---------- */
function ensureAdmin() {
  const users = loadUsers();
  if (users.some((u) => u.role === "admin")) return;
  const password = crypto.randomBytes(9).toString("base64url"); // 强随机初始密码
  const { salt, hash } = hashPassword(password);
  const admin = {
    id: "u_" + crypto.randomBytes(6).toString("hex"),
    username: "admin",
    displayName: "管理员",
    role: "admin",
    salt, hash,
    createdAt: new Date().toISOString(),
  };
  saveUsers([admin]);
  const text = [
    "AI 工作台 · 初始管理员凭据（请登录后立即妥善保管）",
    "用户名: admin",
    "密码: " + password,
    "生成时间: " + new Date().toLocaleString("zh-CN"),
    "说明: 该文件仅存于服务器本地，不会被 Web 服务对外提供。",
  ].join("\r\n");
  try { fs.writeFileSync(CRED_FILE, text, { encoding: "utf8", mode: 0o600 }); } catch (e) {}
  console.log("\n========================================");
  console.log("首次初始化 · 管理员账号已创建");
  console.log("  用户名: admin");
  console.log("  密码:   " + password);
  console.log("  凭据文件: " + CRED_FILE);
  console.log("========================================\n");
}

/* ---------- 会话表（落盘持久化：服务重启不掉登录） ---------- */
function loadSessions() {
  try {
    if (!fs.existsSync(SESSIONS_FILE)) return {};
    return JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8")) || {};
  } catch (e) { return {}; }
}
function saveSessions(obj) {
  try { fs.writeFileSync(SESSIONS_FILE, JSON.stringify(obj), { encoding: "utf8", mode: 0o600 }); } catch (e) {}
}
const sessions = new Map(Object.entries(loadSessions())); // token -> { userId, expiresAt }
function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { userId, expiresAt: Date.now() + SESSION_TTL });
  saveSessions(Object.fromEntries(sessions));
  return token;
}
function getSession(token) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expiresAt) { sessions.delete(token); saveSessions(Object.fromEntries(sessions)); return null; }
  return s;
}
function destroySession(token) {
  if (token) { sessions.delete(token); saveSessions(Object.fromEntries(sessions)); }
}

/* ---------- 登录失败限流 ---------- */
const attempts = new Map(); // key -> { count, until }
function rateLimited(key) {
  const rec = attempts.get(key);
  if (!rec) return false;
  if (Date.now() > rec.until) { attempts.delete(key); return false; }
  return rec.count >= 5;
}
function recordFail(key) {
  const rec = attempts.get(key) || { count: 0, until: Date.now() + 15 * 60 * 1000 };
  rec.count += 1;
  attempts.set(key, rec);
}
function clearFails(key) { attempts.delete(key); }

/* ---------- Cookie 工具 ---------- */
function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function sessionCookie(token, maxAge = SESSION_TTL) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAge / 1000)}`;
}
function clearCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/* ---------- 业务逻辑 ---------- */
function register(username, password, displayName) {
  username = String(username || "").trim().toLowerCase();
  if (!/^[a-z0-9_.-]{3,24}$/.test(username)) return { ok: false, error: "用户名需 3-24 位，仅小写字母/数字/_/./-" };
  if (String(password || "").length < 8) return { ok: false, error: "密码至少 8 位" };
  if (loadUsers().some((u) => u.username === username)) return { ok: false, error: "用户名已存在" };
  const { salt, hash } = hashPassword(password);
  const user = {
    id: "u_" + crypto.randomBytes(6).toString("hex"),
    username, displayName: String(displayName || username).slice(0, 30), role: "user",
    salt, hash, createdAt: new Date().toISOString(),
  };
  const users = loadUsers();
  users.push(user);
  saveUsers(users);
  return { ok: true, user: publicUser(user) };
}
function login(username, password) {
  username = String(username || "").trim().toLowerCase();
  const user = loadUsers().find((u) => u.username === username);
  if (!user || !verifyPassword(password, user.salt, user.hash)) return { ok: false, error: "用户名或密码错误" };
  return { ok: true, user: publicUser(user), token: createSession(user.id) };
}
function publicUser(u) {
  return { id: u.id, username: u.username, displayName: u.displayName, role: u.role };
}
function currentUser(token) {
  const s = getSession(token);
  if (!s) return null;
  const user = loadUsers().find((u) => u.id === s.userId);
  return user ? publicUser(user) : null;
}
function publicUserById(id) {
  const user = loadUsers().find((u) => u.id === id);
  return user ? publicUser(user) : null;
}
/* 按角色取首个账号（内置执行节点绑定管理员用） */
function firstUserByRole(role) {
  const user = loadUsers().find((u) => u.role === role);
  return user ? publicUser(user) : null;
}
function changePassword(userId, oldPassword, newPassword) {
  const users = loadUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) return { ok: false, error: "用户不存在" };
  if (!verifyPassword(oldPassword, user.salt, user.hash)) return { ok: false, error: "原密码错误" };
  if (String(newPassword || "").length < 8) return { ok: false, error: "新密码至少 8 位" };
  const { salt, hash } = hashPassword(newPassword);
  user.salt = salt; user.hash = hash;
  saveUsers(users);
  return { ok: true };
}

ensureAdmin();

module.exports = {
  COOKIE_NAME, parseCookies, sessionCookie, clearCookie,
  rateLimited, recordFail, clearFails,
  register, login, currentUser, publicUserById, firstUserByRole, destroySession, changePassword,
};
