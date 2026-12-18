/* 集成中心 —— 服务令牌 + 任务队列（零依赖） */
"use strict";

const $ = (s) => document.querySelector(s);
const esc = (s = "") => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const STATUS = { pending: "待领取", running: "执行中", done: "已完成", failed: "失败" };
let currentToken = "";
let picked = new Set();
let timer = null;

function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove("show"), 2400);
}
async function api(url, opts) {
  const r = await fetch(url, opts);
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) { location.href = "/login.html"; throw new Error("未登录"); }
  return d;
}

function buildPrompt() {
  const origin = location.origin;
  const tok = currentToken || "<你的服务令牌>";
  return [
    `请用命令行（curl）完成下面这套流程，不要打开浏览器：`,
    `1) 领取任务：`,
    `   curl -s -H "Authorization: Bearer ${tok}" ${origin}/api/agent/pull`,
    `2) 返回里 task 为 null 时，回复“当前没有待办任务”并结束。`,
    `3) 有任务时：认真阅读 task.title、task.task，以及 task.files（附件文本已内含在 text 字段，图片在 dataUrl 字段）。`,
    `   按要求完成任务；需要本地文件处理时可用你的文件工具。`,
    `4) 把完整结果写入临时文件 result.json（格式：{"ok":true,"result":"你的完整结果"}，注意 JSON 转义），然后回写：`,
    `   curl -s -X POST -H "Authorization: Bearer ${tok}" -H "Content-Type: application/json" -d @result.json ${origin}/api/agent/tasks/<task.id>/result`,
    `5) 回写成功后删除 result.json，并把任务 id 与回写状态告诉我。`,
  ].join("\n");
}

async function loadFiles() {
  const d = await api("/api/files");
  $("#attPickList").innerHTML = (d.files || []).map((f) =>
    `<span class="ig-att-opt ${picked.has(f.id) ? "on" : ""}" data-id="${esc(f.id)}">${esc(f.name)}</span>`).join("")
    || '<span class="ig-empty">暂无已上传的文件</span>';
}
$("#attPickList").addEventListener("click", (e) => {
  const lab = e.target.closest(".ig-att-opt"); if (!lab) return;
  const id = lab.dataset.id;
  picked.has(id) ? picked.delete(id) : picked.add(id);
  lab.classList.toggle("on", picked.has(id));
});

async function loadTasks() {
  const d = await api("/api/tasks");
  const list = $("#taskList");
  list.innerHTML = (d.tasks || []).map((t) => `
    <div class="ig-task">
      <div class="ig-task-top"><strong title="${esc(t.title)}">${esc(t.title || "未命名任务")}</strong><span class="badge ${t.status}">${STATUS[t.status] || t.status}</span></div>
      <pre>${esc(t.status === "failed" ? "失败原因：" + t.error : t.result || t.task)}</pre>
      <small>${new Date(t.createdAt).toLocaleString("zh-CN")}${t.attachments.length ? " · 附件 " + t.attachments.length + " 个" : ""}${t.status === "done" ? " · 执行方 " + esc(t.worker) : ""}</small>
    </div>`).join("") || '<p class="ig-empty">还没有任务。在上方填写后发布。</p>';
}

async function loadTokens() {
  const d = await api("/api/tokens");
  $("#tokenList").innerHTML = (d.tokens || []).map((t) => `
    <div class="ig-token-row"><span>${esc(t.name)}<small>生成于 ${new Date(t.createdAt).toLocaleString("zh-CN")}${t.lastUsed ? " · 最近使用 " + new Date(t.lastUsed).toLocaleString("zh-CN") : " · 尚未使用"}</small></span>
    <code>••••${esc(t.id.slice(-4))}</code><button data-id="${esc(t.id)}">吊销</button></div>`).join("")
    || '<p class="ig-empty">尚未生成服务令牌</p>';
}
$("#tokenList").addEventListener("click", async (e) => {
  const id = e.target.closest("button[data-id]")?.dataset.id;
  if (id && confirm("吊销后使用该令牌的 Agent 将立即失去访问权限，确认？")) { await api("/api/tokens/" + id, { method: "DELETE" }); loadTokens(); toast("令牌已吊销"); }
});

$("#tokenForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const d = await api("/api/tokens", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: $("#tokenName").value.trim() }) });
  if (!d.ok || !d.token) return toast("生成失败");
  currentToken = d.token; // 仅保留在页面内存
  $("#tokenName").value = "";
  $("#tokenOnce").hidden = false;
  $("#tokenValue").textContent = currentToken;
  $("#promptText").textContent = buildPrompt();
  loadTokens();
  toast("令牌已生成，请立即复制保存");
});

$("#taskForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const d = await api("/api/tasks", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: $("#taskTitle").value.trim(), task: $("#taskText").value.trim(), attachments: [...picked] }) });
  if (!d.ok) return toast("发布失败");
  $("#taskTitle").value = ""; $("#taskText").value = "";
  loadTasks();
  toast("任务已进入队列，等待 WorkBuddy 领取");
});

function copy(text) { navigator.clipboard.writeText(text).then(() => toast("已复制")).catch(() => toast("复制失败")); }
$("#copyToken").addEventListener("click", () => copy(currentToken));
$("#copyPrompt").addEventListener("click", () => copy($("#promptText").textContent));

document.documentElement.setAttribute("data-theme", localStorage.getItem("cb-theme") || "dark");
$("#themeBtn").addEventListener("click", () => {
  const t = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", t); localStorage.setItem("cb-theme", t);
});

$("#promptText").textContent = buildPrompt();
(async () => { await loadFiles(); await loadTokens(); await loadTasks(); refreshDoubao(); })();
setInterval(async () => { await loadTasks(); await loadTokens(); }, 5000);

/* ---- 豆包接入：登录状态 + 登录二维码（二维码约 1 分钟有效，点击按钮后立刻出现，扫完自动显示登录成功） ---- */
let doubaoTimer = null;
async function doubaoStatus() { try { return await api("/api/doubao/status"); } catch (e) { return { installed: false }; } }
async function refreshDoubao() {
  const s = await doubaoStatus(); const el = $("#doubaoStatus"), btn = $("#doubaoQrBtn");
  if (!s.installed) { el.textContent = "豆包命令行工具未安装（ai-workbench/data/doubao-cli），无法接入。"; btn.disabled = true; return; }
  if (s.pending) { el.textContent = "二维码已生成：请立刻用手机豆包 App 扫码，并在手机上点确认。确认后这里会变为「已登录」。"; return; }
  if (s.loggedIn) {
    el.textContent = "已登录：在「协同工作」添加 AI 时选择「豆包（本机豆包账号）」即可参与协同。";
    btn.style.display = "none"; $("#doubaoQrBox").hidden = true; // 按钮样式自带 display，会盖掉 hidden 属性，须直接写样式
    if (doubaoTimer) { clearInterval(doubaoTimer); doubaoTimer = null; toast("豆包登录成功"); }
    return;
  }
  el.textContent = (s.lastLogin ? "最近一次登录结果：" + s.lastLogin + " " : "") + "未登录：点击「生成登录二维码」，出现后立刻用手机豆包 App 扫码并在手机上确认。";
}
function doubaoStop() {
  if (doubaoTimer) { clearInterval(doubaoTimer); doubaoTimer = null; }
  $("#doubaoQrBox").hidden = true;
  fetch("/api/doubao/cancel-login", { method: "POST", keepalive: true }).catch(() => {}); // 告诉服务端停止自动换码
}
$("#doubaoQrStop").addEventListener("click", () => { doubaoStop(); $("#doubaoStatus").textContent = "已停止自动换码。需要登录时再点击「重新生成二维码」。"; });
window.addEventListener("pagehide", doubaoStop); // 离开页面即停止，避免后台无人扫码时一直换码占用豆包
$("#doubaoQrBtn").addEventListener("click", async () => {
  const btn = $("#doubaoQrBtn"); btn.disabled = true; btn.textContent = "正在生成（约 1 秒）…";
  const d = await api("/api/doubao/login-qr", { method: "POST" });
  btn.disabled = false; btn.textContent = "重新生成二维码";
  if (!d.ok) return toast(d.error || "二维码生成失败");
  if (!d.pending) { $("#doubaoQrBox").hidden = false; $("#doubaoQrImg").src = "/api/doubao/qr?t=" + Date.now(); }
  if (doubaoTimer) clearInterval(doubaoTimer);
  doubaoTimer = setInterval(async () => {
    const s = await doubaoStatus();
    if (s.loggedIn) { doubaoStop(); refreshDoubao(); return; }
    // 二维码过期后服务端会自动换成新码：持续刷新显示的图片即可，无需用户重复点击
    if (!$("#doubaoQrBox").hidden) $("#doubaoQrImg").src = "/api/doubao/qr?t=" + Date.now();
  }, 4000);
});
