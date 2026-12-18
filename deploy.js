/* 落地执行面板 —— 读文件/编辑/预览/执行/回滚 */
"use strict";
const $ = (s) => document.querySelector(s);
let editMode = "write";

function toast(msg, ok = true) {
  const t = $("#dpToast");
  t.textContent = msg; t.className = "dp-toast show " + (ok ? "ok" : "err");
  clearTimeout(t._t); t._t = setTimeout(() => t.className = "dp-toast", 3000);
}
async function api(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  const d = await r.json();
  if (!r.ok || d.ok === false) throw new Error(d.error || "请求失败");
  return d;
}
function buildOps() {
  const path = $("#dpPath").value.trim();
  if (!path) throw new Error("请填写文件路径");
  const content = $("#dpContent").value;
  if (editMode === "replace") {
    const find = $("#dpFind").value;
    if (!find) throw new Error("请填写要查找的文本");
    return [{ op: "replace", path, find, replacement: content }];
  }
  if (editMode === "append") return [{ op: "append", path, content }];
  return [{ op: "write", path, content }];
}

async function loadMeta() {
  const r = await fetch("/api/exec/meta"); const d = await r.json();
  if (!d.admin) { toast("仅管理员可用", false); return; }
  $("#dpRoot").textContent = d.root;
  $("#dpAllow").textContent = "允许目录：" + d.allowDirs.join(" / ") + "　禁止：" + d.denyDirs.join(" / ");
}

async function readFile() {
  const path = $("#dpPath").value.trim();
  if (!path) return toast("请填写路径", false);
  try {
    const d = await api("/api/exec/read", { path });
    $("#dpContent").value = d.text;
    toast(`已读取 ${d.bytes} 字节`);
  } catch (e) { toast(e.message, false); }
}

async function preview() {
  try {
    const d = await api("/api/exec/preview", { ops: buildOps() });
    const box = $("#dpPreviewBox");
    box.innerHTML = d.changes.map((c) => `
      <div class="dp-change">
        <div class="dp-change-head"><code>${esc(c.path)}</code><span>${esc(c.op)}</span></div>
        <div class="dp-change-meta">${c.existed ? "已存在" : "新文件"} · 改前 ${c.beforeBytes} B → 改后 ${c.afterBytes} B · ${c.changed ? "有变更" : "无变化"}</div>
      </div>`).join("");
    toast("预览完成");
  } catch (e) { toast(e.message, false); }
}

async function apply() {
  if (!confirm("确认真实修改运维平台文件？改动会自动备份，可回滚。")) return;
  try {
    const d = await api("/api/exec/apply", { confirm: true, ops: buildOps(), note: "落地执行面板" });
    toast(`已落地：${d.job.id}（${d.job.status}）`);
    loadJobs();
  } catch (e) { toast(e.message, false); }
}

async function loadJobs() {
  const r = await fetch("/api/exec/jobs"); const d = await r.json();
  const box = $("#dpJobs");
  const jobs = d.jobs || [];
  if (!jobs.length) { box.innerHTML = '<p class="dp-empty">暂无执行记录</p>'; return; }
  box.innerHTML = jobs.map((j) => `
    <div class="dp-job">
      <div class="dp-job-head">
        <span class="dp-job-status ${esc(j.status)}">${esc(j.status)}</span>
        <code>${esc(j.id)}</code>
        <small>${esc(j.ts)}</small>
      </div>
      <div class="dp-job-changes">${(j.changes || []).map((c) => `<code>${esc(c.path)}</code> <small>${esc(c.op)}</small>`).join("")}</div>
      ${j.status === "applied" ? `<button class="dp-mini dp-rollback" data-job="${esc(j.id)}">回滚</button>` : ""}
    </div>`).join("");
  box.querySelectorAll(".dp-rollback").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("确认回滚这次改动？文件将恢复到修改前。")) return;
    try { await api("/api/exec/rollback/" + b.dataset.job, {}); toast("已回滚"); loadJobs(); }
    catch (e) { toast(e.message, false); }
  }));
}

function esc(s = "") { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

document.querySelectorAll(".dp-tab").forEach((t) => t.addEventListener("click", () => {
  document.querySelectorAll(".dp-tab").forEach((x) => x.classList.toggle("active", x === t));
  editMode = t.dataset.mode;
  $("#dpReplaceRow").hidden = editMode !== "replace";
}));

$("#dpRead").addEventListener("click", readFile);
$("#dpPreview").addEventListener("click", preview);
$("#dpApply").addEventListener("click", apply);
$("#dpRefresh").addEventListener("click", loadJobs);

loadMeta(); loadJobs();
