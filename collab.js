/* AI 协同工作台 —— 前端逻辑（零依赖） */
"use strict";

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const AGENT_COLORS = ["#5b8cff", "#a06bff", "#22c55e", "#ffb020", "#e879a6", "#00c4cc"];
const ROLE_LABEL = { "派发": "派发", "主笔": "主笔", "评审": "评审", "修订": "修订", "综合": "综合", "调度": "调度", "执行": "执行", "验收": "验收" };
const FALLBACK_PROVIDERS = {
  volcengine: { label: "豆包 · 火山方舟", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-seed-1-6-250615" },
  deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  moonshot: { label: "Kimi · Moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" },
  qwen: { label: "通义千问 · 百炼", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
  ollama: { label: "Ollama 本地", baseUrl: "http://localhost:11434/v1", model: "qwen2.5", noKey: true },
  workbuddy: { label: "平台执行节点（本机）", baseUrl: "", model: "平台模型（只读检索）", noKey: true, queue: true },
  doubao: { label: "豆包（本机豆包账号）", baseUrl: "", model: "豆包默认模型", noKey: true },
  custom: { label: "自定义", baseUrl: "", model: "" },
};

// WorkBuddy 可用模型与推理档位（与 WorkBuddy 客户端一致）
const WB_MODELS = [
  { id: "Hy4", label: "Hy4", ratio: "0.29x" },
  { id: "Hy4 flash", label: "Hy4 flash", ratio: "限时免费", note: "限时免费" },
  { id: "DeepSeek-V4.1-Flash", label: "DeepSeek-V4.1-Flash", ratio: "0.11x", note: "夜间折扣" },
  { id: "MiniMax-M4", label: "MiniMax-M4", ratio: "0.35x" },
  { id: "MiniMax-M4-Highspeed", label: "MiniMax-M4-Highspeed", ratio: "0.7x" },
  { id: "GLM-5.4", label: "GLM-5.4", ratio: "0.69x", note: "订阅优先" },
];
const WB_TIERS = [
  { id: "快速", label: "快速", ratio: "0.15x" },
  { id: "均衡", label: "均衡", ratio: "0.50x" },
  { id: "极致", label: "极致", ratio: "1.00x" },
];

let PROVIDERS = {};
let mode = "router";
let agents = [];
let attachments = [];      // 已上传并归属当前用户的文件
let secretStatus = {};     // 各服务商密钥托管状态
let running = false;
let abortController = null;
let finalText = "";

/* ---------- 配置持久化：配置存浏览器本地，下次打开/刷新不重置 ---------- */
const CFG_KEY = "cb-config-v3"; // v3：WorkBuddy 执行节点已停用，旧配置迁移时移除该节点并保留其余项
const CFG_OLD_KEYS = ["cb-config-v2", "cb-config-v1"];
const MODE_HINT = {
  dispatch: "派发·执行·验收：第 1 个 AI 负责派发与验收，其余 AI 执行；验收通过才落地到运维平台。",
  parallel: "并行/众包模式建议 2-4 个；各自独立作答。",
  ensemble: "众包模式：所有 AI 先作答，最后一个作为「综合」角色汇总。",
  pipeline: "流水接力：按上方顺序依次执行，A 的产出交给 B 继续完善。",
  review: "主笔评审：第 1 个为主笔，第 2 个为评审，主笔按意见修订。",
  router: "智能调度：第 1 个为调度 AI，分析任务后分派给其余 AI。",
};
function setMode(m) {
  mode = MODE_HINT[m] ? m : "router";
  $$(".cb-mode").forEach((x) => x.classList.toggle("active", x.dataset.mode === mode));
  const h = $("#agentHint");
  if (h) h.textContent = MODE_HINT[mode];
  const list = $("#modeList");
  if (list) list.classList.add("collapsed"); // 选定后始终收起，只显示当前模式
  saveConfig();
}
function loadConfig() {
  let raw = null, fromKey = "";
  try { raw = localStorage.getItem(CFG_KEY); } catch (e) {}
  if (!raw) {
    for (const k of CFG_OLD_KEYS) {
      try { const old = localStorage.getItem(k); if (old) { raw = old; fromKey = k; try { localStorage.removeItem(k); } catch (e) {} break; } } catch (e) {}
    }
  }
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== "object") return null;
    if (fromKey) {
      // v1 的默认模式作废，统一用新的默认模式（智能调度）
      if (fromKey === "cb-config-v1") delete j.mode;
      // 执行节点改名：不再使用 WorkBuddy 名称（引擎已停用），统一显示为「执行节点」
      if (Array.isArray(j.agents)) {
        j.agents = j.agents.map((a) => (a && a.provider === "workbuddy" ? Object.assign({}, a, { name: "执行节点", role: "执行" }) : a));
      }
    }
    return j;
  } catch (e) { return null; }
}
function updateBlockSums() {
  const ai = $("#aiSum");
  if (ai) ai.textContent = agents.length ? `${agents.length} 个` : "";
  const ps = $("#paramsSum");
  if (ps) {
    const parts = [];
    if ($("#tempRange")) parts.push(`温度 ${$("#tempRange").value}`);
    if ($("#roundsRange")) parts.push(`评审 ${$("#roundsRange").value} 轮`);
    if ($("#mockToggle") && $("#mockToggle").checked) parts.push("演示模式");
    if ($("#landingToggle") && $("#landingToggle").checked) parts.push("结果落地");
    ps.textContent = parts.join(" · ");
  }
}
function saveConfig() {
  updateBlockSums();
  try {
    localStorage.setItem(CFG_KEY, JSON.stringify({
      mode,
      agents: agents.map((a) => ({ id: a.id, name: a.name, provider: a.provider, role: a.role, baseUrl: a.baseUrl, model: a.model, tier: a.tier, customModel: a.customModel, color: a.color })),
      task: ($("#taskInput") && $("#taskInput").value) || "",
      mock: !!($("#mockToggle") && $("#mockToggle").checked),
      landing: !!($("#landingToggle") && $("#landingToggle").checked),
      vision: !!($("#visionToggle") && $("#visionToggle").checked),
      temp: $("#tempRange") ? $("#tempRange").value : undefined,
      rounds: $("#roundsRange") ? $("#roundsRange").value : undefined,
    }));
  } catch (e) {}
}
function restoreUi(s) {
  if (typeof s.task === "string" && s.task) $("#taskInput").value = s.task;
  if ($("#mockToggle") && typeof s.mock === "boolean") $("#mockToggle").checked = s.mock;
  if ($("#landingToggle") && typeof s.landing === "boolean") $("#landingToggle").checked = s.landing;
  if ($("#visionToggle") && typeof s.vision === "boolean") $("#visionToggle").checked = s.vision;
  if ($("#tempRange") && s.temp != null) { $("#tempRange").value = s.temp; $("#tempVal").textContent = s.temp; }
  if ($("#roundsRange") && s.rounds != null) { $("#roundsRange").value = s.rounds; $("#roundsVal").textContent = s.rounds; }
}

/* ---------- 初始化 ---------- */
async function init() {
  let online = true;
  try {
    const d = await (await fetch("/api/providers")).json();
    PROVIDERS = d.providers || {};
  } catch (e) { online = false; PROVIDERS = FALLBACK_PROVIDERS; }
  $("#engineBadge").innerHTML = online
    ? '<span class="dot"></span>引擎在线'
    : '<span class="dot" style="background:var(--amber)"></span>离线（服务未启动，仅可查看）';

  document.documentElement.setAttribute("data-theme", localStorage.getItem("cb-theme") || "dark");

  // 工作空间上下文（来自主工作台 URL 参数）
  const wsParams = new URLSearchParams(location.search);
  const wsName = wsParams.get("name");
  const platform = wsParams.get("platform");
  const platPath = wsParams.get("path");
  window.currentWorkspace = { id: wsParams.get("ws") || "", name: wsName || "", platform: platform || "", path: platPath || "" };
  if (wsName) {
    const badge = $("#cbWsBadge");
    if (badge) {
      badge.hidden = false;
      $("#cbWsName").textContent = platform ? `${wsName} · ${platform}` : wsName;
    }
  }

  if (online) {
    await Promise.all([loadSecrets(), loadFiles(), checkOllama(), refreshNodeStatus()]);
    setInterval(refreshNodeStatus, 10000); // 仅刷新执行节点在线徽标（任务收发走实时推送，不轮询）
  }

  // 默认配置：DeepSeek 负责调度；本机「执行节点」负责只读检索平台文件与执行（WorkBuddy 引擎已停用、不再出现）
  const saved = loadConfig();
  if (saved && Array.isArray(saved.agents) && saved.agents.length) {
    agents = saved.agents.slice(0, 6).map((a, i) => {
      const base = mkAgent(a.name || "AI", PROVIDERS[a.provider] ? a.provider : "custom", a.role || "成员", i);
      return Object.assign(base, { id: a.id || base.id, baseUrl: a.baseUrl != null ? a.baseUrl : base.baseUrl, model: a.model != null ? a.model : base.model, tier: a.tier || base.tier, customModel: a.customModel || "" });
    });
  } else {
    agents = [
      mkAgent("DeepSeek", "deepseek", "调度", 1),
      mkAgent("执行节点", "workbuddy", "执行", 2),
    ];
    if (agents[1]) agents[1].tier = "均衡";
  }
  bindEvents();
  if (saved) restoreUi(saved);
  setMode(saved && saved.mode ? saved.mode : "router");
  renderAgents();
}

/* 执行节点在线状态（在线数 = 实时长连接数） */
async function refreshNodeStatus() {
  const el = $("#nodeBadge");
  if (!el) return;
  try {
    const d = await (await fetch("/api/agent/status")).json();
    el.innerHTML = `<span class="dot"></span>执行节点：${d.online ? `在线 ${d.online}` : "未启用"}${d.pending ? ` · 待执行 ${d.pending}` : ""}`;
    el.classList.toggle("offline", !d.online);
  } catch (e) { el.classList.add("offline"); }
}

async function loadSecrets() {
  try { secretStatus = (await (await fetch("/api/secrets")).json()).status || {}; } catch (e) { secretStatus = {}; }
}
async function loadFiles() {
  try { attachments = (await (await fetch("/api/files")).json()).files || []; } catch (e) { attachments = []; }
  renderAttachments();
}
async function checkOllama() {
  try {
    const d = await (await fetch("/api/ollama")).json();
    if (d.available && d.models.length) {
      $("#ollamaHint").hidden = false;
      $("#ollamaHint span").textContent = `检测到本机 Ollama 模型：${d.models.slice(0, 4).join("、")}。选用「Ollama 本地」服务商无需任何密钥，数据不出本机。`;
    }
  } catch (e) {}
}

function mkAgent(name, provider, role, idx) {
  const p = PROVIDERS[provider] || {};
  return { id: "ag_" + Math.random().toString(36).slice(2, 8), name, provider, role, baseUrl: p.baseUrl || "", model: p.queue ? "Hy4 flash" : (p.model || ""), color: AGENT_COLORS[idx % AGENT_COLORS.length] };
}

/* ---------- 参与 AI 渲染 ---------- */
function renderAgents(focusId) {
  const wrap = $("#agentList");
  wrap.innerHTML = agents.map((ag, i) => {
    const opts = Object.entries(PROVIDERS).map(([k, v]) => `<option value="${k}" ${k === ag.provider ? "selected" : ""}>${esc(v.label)}</option>`).join("");
    const p = PROVIDERS[ag.provider] || {};
    const st = secretStatus[ag.provider];
    const sourceText = st?.source === "server" ? "由服务器环境变量托管" : "已加密存于服务器保险库";
    const keyLabel = p.queue
      ? "执行节点：平台派单给 WorkBuddy 自动执行，无需 Key"
      : p.noKey ? "API 密钥：无需" : st?.configured ? `API 密钥：${sourceText}` : "API 密钥：未配置";
    return `
      <div class="cb-agent" data-id="${ag.id}">
        <div class="cb-agent-head">
          <span class="cb-agent-color" style="background:${ag.color}"></span>
          <span class="cb-agent-title">AI ${i + 1}</span>
          <span class="cb-agent-role">${esc(ag.role || "成员")}</span>
          <span class="cb-agent-order" title="排列顺序：第1个为调度/主笔，其余为执行">
            <span class="cb-order-label">顺序</span>
            <button class="cb-order-btn" data-act="moveUp" ${i === 0 ? "disabled" : ""} title="上移">↑</button>
            <button class="cb-order-btn" data-act="moveDown" ${i === agents.length - 1 ? "disabled" : ""} title="下移">↓</button>
          </span>
          <button class="cb-agent-del" data-act="del" title="移除"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        </div>
        <div class="cb-agent-grid">
          <div class="cb-field"><label>名称</label><input data-f="name" value="${esc(ag.name)}" maxlength="16" /></div>
          <div class="cb-field"><label>角色</label><input data-f="role" value="${esc(ag.role || "")}" maxlength="12" placeholder="如：评审" /></div>
          <div class="cb-field full"><label>服务商</label><select data-f="provider">${opts}</select></div>
          ${p.queue ? `
          <div class="cb-field full"><label>WorkBuddy 模型</label>
            <select data-f="model">
              ${WB_MODELS.map((m) => `<option value="${esc(m.id)}" ${m.id === ag.model ? "selected" : ""}>${esc(m.label)} · ${esc(m.ratio)}${m.note ? "（" + esc(m.note) + "）" : ""}</option>`).join("")}
              ${WB_MODELS.some((m) => m.id === ag.model) ? "" : `<option value="${esc(ag.model)}" selected>${esc(ag.model || "自定义模型")}</option>`}
            </select>
          </div>
          <div class="cb-field full"><label>推理档位</label>
            <div class="wb-tier-row">${WB_TIERS.map((t) => `<button type="button" class="wb-tier ${t.id === (ag.tier || "均衡") ? "active" : ""}" data-tier="${esc(t.id)}">${esc(t.label)} <small>${esc(t.ratio)}</small></button>`).join("")}</div>
          </div>
          <div class="cb-field full"><label>自定义模型（可选，填了则覆盖上方选择）</label><input data-f="customModel" value="${esc(ag.customModel || "")}" placeholder="例如：Hy4-flash-2026" /></div>
          ` : `
          <div class="cb-field"><label>模型</label><input data-f="model" value="${esc(ag.model)}" placeholder="${esc(p.model || "模型名")}" /></div>
          <div class="cb-field"><label>接口地址 (可留空用预设)</label><input data-f="baseUrl" value="${esc(ag.baseUrl)}" placeholder="${esc(p.baseUrl || "https://...")}" /></div>
          `}
          <div class="cb-field full key-field">
            <label class="${st?.configured || p.queue ? "ok" : ""}">${keyLabel}</label>
            ${p.queue ? `<div class="wb-queue-hint">平台派单后由后台执行节点（wb-worker）实时领取，调用本机 WorkBuddy 账号的模型执行并自动回写；结果自动进入下一位 AI 验收。顶部徽标显示执行节点在线状态。</div>` : ""}
            ${p.noKey ? "" : `<div class="key-row">
              <input data-f="newKey" type="password" autocomplete="off" placeholder="${st?.configured ? "输入新密钥可替换（回车保存）" : "粘贴 API Key，回车保存到服务器"}" />
              <button type="button" data-act="saveKey" title="保存到服务器">保存</button>
              ${st?.source === "vault" ? '<button type="button" class="danger" data-act="clearKey" title="删除已托管的密钥">删除</button>' : ""}
            </div>`}
          </div>
        </div>
      </div>`;
  }).join("");
  if (focusId) wrap.querySelector(`.cb-agent[data-id="${focusId}"] input[data-f="newKey"]`)?.focus();
  saveConfig(); // 新增/删除/排序/改档位/换服务商均经此渲染，统一落一次本地保存
}

/* ---------- 附件 ---------- */
function renderAttachments() {
  const list = $("#attList");
  const total = attachments.length;
  $("#attCount").textContent = total ? `${total} 个` : "";
  list.innerHTML = attachments.map((f) => `
    <div class="cb-att" data-id="${esc(f.id)}">
      <span class="cb-att-ico">${f.mime.startsWith("image/") ? "图" : "文"}</span>
      <span class="cb-att-name" title="${esc(f.name)}">${esc(f.name)}</span>
      <span class="cb-att-meta">${fmtSize(f.size)}${f.textChars ? ` · 已提取 ${f.textChars} 字` : f.mime.startsWith("image/") ? " · 图片" : " · 无可提取文本"}</span>
      <a class="cb-att-link" href="/api/files/${esc(f.id)}" target="_blank" rel="noopener" title="打开">查看</a>
      <button class="cb-att-del" data-act="delAtt" title="删除">×</button>
    </div>`).join("") || '<p class="cb-att-empty">尚未添加附件。上传后会自动提取文本内容并随任务发送给各个 AI。</p>';
}

function fmtSize(n) { return n < 1024 ? n + " B" : n < 1048576 ? Math.round(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB"; }

async function uploadFiles(fileList) {
  const files = Array.from(fileList || []).slice(0, 8);
  if (!files.length) return;
  const fd = new FormData();
  files.forEach((f) => fd.append("files", f));
  $("#attStatus").textContent = `正在上传 ${files.length} 个文件…`;
  try {
    const d = await (await fetch("/api/upload", { method: "POST", body: fd })).json();
    if (d.errors?.length) toast(d.errors.join("；"));
    await loadFiles();
    $("#attStatus").textContent = d.ok ? `已上传 ${d.files.length} 个文件` : "上传失败";
  } catch (e) {
    $("#attStatus").textContent = location.protocol === "file:" || e.message === "Failed to fetch"
      ? "上传失败：工作台服务未运行，请通过服务地址打开本页"
      : "上传失败：" + e.message;
  }
  setTimeout(() => { $("#attStatus").textContent = ""; }, 4000);
}

/* ---------- 事件 ---------- */
function bindEvents() {
  $$(".cb-quick").forEach((b) => b.addEventListener("click", () => { $("#taskInput").value = b.dataset.task; }));

  // 协同模式列表默认折叠（只显示当前模式）：折叠态点击展开全部，选中后自动收起
  $$(".cb-mode").forEach((b) => b.addEventListener("click", () => {
    const list = $("#modeList");
    if (list && list.classList.contains("collapsed")) { list.classList.remove("collapsed"); return; }
    setMode(b.dataset.mode);
  }));

  // 第 3、4 项（参与 AI / 运行参数）默认折叠：点击标题行展开，再点收起
  $$(".cb-block-toggle").forEach((h) => h.addEventListener("click", (e) => {
    if (e.target.closest("button")) return; // 「+ 添加」按钮自行处理展开
    const b = document.getElementById(h.dataset.target);
    if (b) b.classList.toggle("collapsed");
  }));

  // 附件：输入框内直接粘贴 / 拖放
  $("#attInput").addEventListener("change", (e) => { uploadFiles(e.target.files); e.target.value = ""; });
  $("#attPick").addEventListener("click", () => $("#attInput").click());
  const box = $("#taskBox");
  box.addEventListener("paste", (e) => {
    const items = Array.from(e.clipboardData?.items || []).filter((i) => i.kind === "file").map((i) => i.getAsFile()).filter(Boolean);
    if (!items.length) return;
    e.preventDefault();
    uploadFiles(items);
  });
  let dragDepth = 0;
  const setOver = (on) => { box.classList.toggle("over", on); $("#taskOver").hidden = !on; };
  box.addEventListener("dragenter", (e) => { e.preventDefault(); if (++dragDepth === 1) setOver(true); });
  box.addEventListener("dragover", (e) => e.preventDefault());
  box.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; setOver(false); } });
  box.addEventListener("drop", (e) => {
    e.preventDefault(); dragDepth = 0; setOver(false);
    uploadFiles(e.dataTransfer.files);
  });
  $("#attList").addEventListener("click", async (e) => {
    const row = e.target.closest(".cb-att"); if (!row) return;
    if (e.target.closest('[data-act="delAtt"]')) {
      await fetch("/api/files/" + row.dataset.id, { method: "DELETE" });
      loadFiles();
    }
  });

  // 参与 AI
  $("#agentList").addEventListener("change", onAgentField);
  $("#agentList").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.dataset.f === "newKey") { e.preventDefault(); saveKey(e.target.closest(".cb-agent")); }
  });
  $("#agentList").addEventListener("click", async (e) => {
    const card = e.target.closest(".cb-agent"); if (!card) return;
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "del") { agents = agents.filter((a) => a.id !== card.dataset.id); renderAgents(); }
    else if (act === "moveUp" || act === "moveDown") {
      const idx = agents.findIndex((a) => a.id === card.dataset.id);
      const swap = idx + (act === "moveUp" ? -1 : 1);
      if (idx >= 0 && swap >= 0 && swap < agents.length) {
        [agents[idx], agents[swap]] = [agents[swap], agents[idx]];
        renderAgents();
        toast("已调整顺序：第 1 个为调度/主笔，其余为执行");
      }
    }
    else if (e.target.closest(".wb-tier")) {
      const tier = e.target.closest(".wb-tier").dataset.tier;
      const ag = agents.find((a) => a.id === card.dataset.id);
      if (ag) { ag.tier = tier; renderAgents(); toast("推理档位：" + tier); }
    }
    else if (act === "saveKey") saveKey(card);
    else if (act === "clearKey") {
      const ag = agents.find((a) => a.id === card.dataset.id);
      if (ag && confirm("删除服务器上为该服务商托管的密钥？")) { await fetch("/api/secrets/" + ag.provider, { method: "DELETE" }); await loadSecrets(); renderAgents(); toast("已删除托管的密钥"); }
    }
  });
  $("#addAgentBtn").addEventListener("click", () => {
    const blk = $("#blockAi"); if (blk) blk.classList.remove("collapsed");
    if (agents.length >= 6) return toast("最多 6 个 AI");
    agents.push(mkAgent("AI " + (agents.length + 1), "custom", "成员", agents.length));
    renderAgents();
    $("#agentList").scrollTop = $("#agentList").scrollHeight;
  });

  $("#tempRange").addEventListener("input", (e) => { $("#tempVal").textContent = e.target.value; saveConfig(); });
  $("#roundsRange").addEventListener("input", (e) => { $("#roundsVal").textContent = e.target.value; saveConfig(); });
  // 任务文字、开关变化即保存，刷新/重开页面后原样恢复
  $("#taskInput").addEventListener("input", saveConfig);
  ["#mockToggle", "#landingToggle", "#visionToggle"].forEach((sel) => { const el = $(sel); if (el) el.addEventListener("change", saveConfig); });

  $("#themeToggle").addEventListener("click", () => {
    const t = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", t);
    localStorage.setItem("cb-theme", t);
  });

  $("#runBtn").addEventListener("click", run);
  $("#stopBtn").addEventListener("click", () => { if (abortController) abortController.abort(); });
  $("#copyBtn").addEventListener("click", () => navigator.clipboard.writeText(finalText).then(() => toast("结果已复制")).catch(() => toast("复制失败")));
  $("#clearBtn").addEventListener("click", clearResult);
}

async function saveKey(card) {
  const ag = agents.find((a) => a.id === card.dataset.id);
  const input = card.querySelector('input[data-f="newKey"]');
  if (!ag || !input) return;
  const value = input.value.trim();
  if (!value) return toast("请先粘贴 API Key");
  input.value = ""; // 只提交一次，浏览器内存随即清空，不再持有
  const d = await (await fetch("/api/secrets", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider: ag.provider, apiKey: value }) })).json();
  if (!d.ok) return toast(d.error || "保存失败");
  await loadSecrets();
  renderAgents();
  toast(`密钥已加密保存到服务器（${d.masked}）`);
}

function onAgentField(e) {
  const f = e.target.dataset.f;
  if (!f || f === "newKey") return;
  const card = e.target.closest(".cb-agent");
  const ag = agents.find((a) => a.id === card.dataset.id);
  if (!ag) return;
  ag[f] = e.target.value;
  if (f === "provider") {
    const p = PROVIDERS[e.target.value] || {};
    ag.baseUrl = p.baseUrl || "";
    ag.model = p.queue ? "Hy4 flash" : (p.model || "");
    if (p.queue) ag.tier = ag.tier || "均衡";
    renderAgents();
  } else saveConfig();
}

function esc(s = "") {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.remove("show"), 2400);
}

/* ---------- 运行协同 ---------- */
async function run() {
  let task = $("#taskInput").value.trim();
  if (!task) { toast("请先填写任务描述"); return; }
  // 注入工作空间 + 绑定平台上下文：让各 AI 明确这是哪个业务平台的工作
  const cw = window.currentWorkspace || {};
  if (cw.name) {
    let header = `【工作空间：${cw.name}`;
    if (cw.platform) header += ` · 绑定平台：${cw.platform}`;
    if (cw.path) header += ` · 代码目录：${cw.path}`;
    header += `】\n`;
    task = header + task;
  }
  if (agents.length < 1) { toast("至少配置一个 AI"); return; }
  if (running) return;
  const mock = $("#mockToggle").checked;

  running = true;
  finalText = "";
  $("#runBtn").disabled = true;
  $("#runBtn").querySelector("span").textContent = "协同进行中…";
  $("#stopBtn").hidden = false;
  $("#resultActions").hidden = true;
  $("#finalCard").hidden = true;
  $("#stream").innerHTML = "";
  $("#resultBanner")?.remove();
  $("#resultSubtitle").textContent = `模式：${modeLabel(mode)} · 参与 AI：${agents.length} 个 · 附件：${attachments.length} 个 · 正在协同…`;

  const missing = agents.filter((a) => !mock && !PROVIDERS[a.provider]?.noKey && !secretStatus[a.provider]?.configured);
  if (missing.length) toast(`提示：${missing.length} 个 AI 尚未托管密钥，对应步骤会失败并给出指引`);

  const payload = {
    mode, task, mock,
    landing: $("#landingToggle")?.checked || false,
    attachmentIds: attachments.map((f) => f.id),
    agents: agents.map((a) => ({ id: a.id, name: a.name, role: a.role, provider: a.provider, baseUrl: a.baseUrl, model: a.model, tier: a.tier || "均衡", customModel: a.customModel || "" })),
    options: { temperature: parseFloat($("#tempRange").value), rounds: parseInt($("#roundsRange").value, 10), vision: $("#visionToggle").checked },
  };

  abortController = new AbortController();
  const stepEls = {};
  try {
    const resp = await fetch("/api/collab", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: abortController.signal });
    if (!resp.ok) throw new Error("服务响应异常: HTTP " + resp.status);
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) { handleSSE(buf.slice(0, idx), stepEls); buf = buf.slice(idx + 2); }
    }
  } catch (e) {
    appendSystemNote(e.name === "AbortError" ? "已停止运行" : "错误：" + e.message, e.name !== "AbortError");
  } finally {
    running = false;
    abortController = null;
    $("#runBtn").disabled = false;
    $("#runBtn").querySelector("span").textContent = "开始协同";
    $("#stopBtn").hidden = true;
    if (finalText) $("#resultActions").hidden = false;
  }
}

function modeLabel(m) { return ({ dispatch: "派发·执行·验收", parallel: "并行独立", ensemble: "众包综合", pipeline: "流水接力", review: "主笔评审", router: "智能调度" })[m] || m; }

function handleSSE(chunk, stepEls) {
  let event = "message", data = "";
  for (const line of chunk.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trim();
  }
  if (!data) return;
  let d; try { d = JSON.parse(data); } catch (e) { return; }
  if (event === "start") appendSystemNote(`引擎启动 · ${modeLabel(d.mode)} 模式 · ${d.mock ? "演示数据" : "真实模型调用（密钥由服务器注入）"}`);
  else if (event === "attachments") appendAttachments(d.files);
  else if (event === "queue_wait") appendSystemNote(`已派单给 ${d.agentName}（${ROLE_LABEL[d.phase] || d.phase}）· 任务号 ${d.taskId}，${d.online ? "执行节点在线，等待领取回写…" : "⚠️ 执行节点离线，任务已入队，节点上线后自动执行"}`);
  else if (event === "landing_precheck") appendSystemNote(`落地预检：${d.note}`);
  else if (event === "step_start") stepEls[d.i] = appendStep(d);
  else if (event === "step_done") updateStep(stepEls[d.i], d);
  else if (event === "landing") showLanding(d);
  else if (event === "done") showFinal(d);
  else if (event === "error") appendSystemNote("引擎错误：" + d.message, true);
  else if (event === "finished") $("#resultSubtitle").textContent = `协同完成 · ${modeLabel(mode)}`;
}

function appendAttachments(files) {
  if (!files.length) return;
  const div = document.createElement("div");
  div.className = "cb-att-note";
  div.innerHTML = `<strong>已随任务发送 ${files.length} 个附件</strong>` + files.map((f) =>
    `<span>${esc(f.name)} · ${f.sentAsImage ? "原图直传视觉模型" : f.textChars ? `文本 ${f.textChars} 字已注入任务` : "无可提取文本"}</span>`).join("");
  $("#stream").appendChild(div);
}
function appendSystemNote(text, isError = false) {
  const div = document.createElement("div");
  div.className = "cb-sys-note" + (isError ? " err" : "");
  div.textContent = text;
  $("#stream").appendChild(div);
  scrollResultBottom();
}
function appendStep(d) {
  const wrap = document.createElement("div");
  wrap.className = "cb-step running";
  wrap.innerHTML = `
    <div class="cb-step-rail"><div class="cb-step-node">${d.i + 1}</div></div>
    <div class="cb-step-main">
      <div class="cb-step-top">
        <span class="cb-step-agent">${esc(d.agentName)}</span>
        <span class="cb-step-phase">${esc(ROLE_LABEL[d.phase] || d.phase)}</span>
        <span class="cb-step-status">进行中 <span class="cb-typing"><i></i><i></i><i></i></span></span>
      </div>
      <div class="cb-step-input">${esc(d.input || "")}</div>
      <div class="cb-step-output empty">正在生成…</div>
    </div>`;
  $("#stream").appendChild(wrap);
  scrollResultBottom();
  return wrap;
}
function updateStep(el, d) {
  if (!el) return;
  el.classList.remove("running");
  el.classList.add(d.status === "error" ? "error" : "done");
  const status = el.querySelector(".cb-step-status");
  const out = el.querySelector(".cb-step-output");
  out.classList.remove("empty");
  if (d.status === "error") { status.textContent = "失败"; out.innerHTML = "<b style='color:var(--red,#f85149)'>" + esc(d.error || "未知错误") + "</b>"; }
  else {
    status.textContent = `完成 · ${(d.ms / 1000).toFixed(1)}s${d.mock ? " · 演示" : ""}`;
    out.innerHTML = renderMd(d.output || "（无输出）");
    attachCollapse(out, d.output || ""); // 长产出默认折叠，过程区只留每步要点，全文点开再看
  }
  scrollResultBottom();
}
/* 长产出默认折叠为约 8 行，提供「展开全文 / 收起」 */
function attachCollapse(out, text) {
  if (String(text || "").length < 420) return;
  out.classList.add("clamp");
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "cb-step-more"; btn.textContent = `展开全文（${String(text).length} 字）`;
  btn.addEventListener("click", () => { const open = out.classList.toggle("open"); btn.textContent = open ? "收起" : `展开全文（${String(text).length} 字）`; });
  out.after(btn);
}
function showLanding(d) {
  const ok = !!d.applied;
  const div = document.createElement("div");
  div.className = "cb-landing " + (ok ? "ok" : "fail");
  const lines = [];
  lines.push(`<strong>${ok ? "已落地到运维平台" : "落地未执行"}</strong>`);
  if (ok && d.changes) {
    lines.push(`<span>已改 ${d.changes.length} 个文件（改前自动备份，可回滚）：</span>`);
    lines.push(d.changes.map((c) => `<code>${esc(c.path)}</code> <small>${esc(c.op)}</small>`).join(""));
    if (d.job) lines.push(`<small>任务号 ${esc(d.job.id)}</small>`);
  } else if (d.reason) {
    lines.push(`<span>${esc(d.reason)}</span>`);
  }
  div.innerHTML = lines.join("");
  $("#stream").appendChild(div);
}

/* 把模型产出渲染成可读内容：指令块换成中文标签，再做轻量 Markdown 排版 */
function renderMd(text) {
  let s = String(text || "");
  s = s.replace(/<<<EXEC>>>?[\s\S]*?(?:<<<END>>>|<\/EXEC>>>)/g, (m) => { const n = (m.match(/"path"/g) || []).length; return `【落地指令块：${n} 条文件变更，结果见下方落地状态】`; });
  s = s.replace(/<<<VERDICT>>>\s*PASS\s*<<<END>>>/g, "【验收结论：通过】").replace(/<<<VERDICT>>>\s*FAIL\s*<<<END>>>/g, "【验收结论：未通过】");
  s = s.replace(/<<<NOEXEC>>>([\s\S]*?)<<<END>>>/g, "【经核查无需改动文件】$1");
  const blocks = [];
  s = s.replace(/```[a-zA-Z]*\n?([\s\S]*?)```/g, (m, c) => { blocks.push("<pre>" + esc(c) + "</pre>"); return "\u0000" + (blocks.length - 1) + "\u0000"; });
  // 行内：粗体 / 斜体 / 代码；成对匹配后残留的单个标记与指令块尖括号一律清除，不让原始符号外露
  const inline = (t) => t.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>").replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, "$1<i>$2</i>")
    .replace(/\*\*/g, "").replace(/<\/?EXEC>>>?/gi, "").replace(/<<<(?:END)?>>>/g, "").replace(/^\s*#{1,6}\s*/, "");
  const raw = esc(s).split("\n");
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i].trim();
    if (!t) continue;
    if (/^\u0000\d+\u0000$/.test(t)) { out.push(t); continue; }
    if (/^\|.+\|$/.test(t)) { // Markdown 表格：连续的 | a | b | 行渲染为表格，分隔行丢弃
      const rows = [];
      while (i < raw.length && /^\|.+\|$/.test(raw[i].trim())) { const r = raw[i].trim(); i++; if (!/^\|[\s:|-]+\|$/.test(r)) rows.push(r.slice(1, -1).split("|").map((c) => c.trim())); }
      i--;
      out.push("<table>" + rows.map((r, n) => "<tr>" + r.map((c) => (n === 0 ? "<th>" : "<td>") + inline(c) + (n === 0 ? "</th>" : "</td>")).join("") + "</tr>").join("") + "</table>");
      continue;
    }
    const h = t.match(/^#{1,6}\s+(.*?)\s*#*$/);
    if (h) { out.push("<h4>" + inline(h[1]) + "</h4>"); continue; }
    out.push("<p>" + inline(t.replace(/^[-*•]\s+/, "•　").replace(/^\d+[.、)]\s+/, (m) => "<b>" + m.trim() + "</b> ")) + "</p>");
  }
  return out.join("\n").replace(/\u0000(\d+)\u0000/g, (m, i) => blocks[i]);
}
/* 结果区 .cb-result 是统一滚动容器：过程记录与最终结果在同一列接续，滚动到底 */
function scrollResultBottom() { const box = document.querySelector(".cb-result"); if (box) box.scrollTop = box.scrollHeight; }
function showBanner(kind, html) {
  $("#resultBanner")?.remove();
  const div = document.createElement("div");
  div.id = "resultBanner";
  div.className = "cb-banner " + kind;
  div.innerHTML = html;
  const stream = $("#stream");
  stream.insertBefore(div, stream.firstChild);
}
function showFinal(d) {
  finalText = d.final || "";
  const steps = d.steps || [];
  const execFailed = steps.filter((x) => x.phase === "执行" && x.status === "error");
  const usedFallback = steps.some((x) => x.phase === "执行" && /平台模型执行|平台兜底执行/.test(String(x.output || x.text || x.result || "")));
  const landed = d.landing && d.landing.applied;
  const vSteps = steps.filter((x) => x.phase === "验收" && x.status === "done");
  const vText = vSteps.length ? String(vSteps[vSteps.length - 1].output || "") : "";
  const verdictPass = /<<<VERDICT>>>\s*PASS\s*<<<END>>>/.test(vText);
  const verdictFail = /<<<VERDICT>>>\s*FAIL\s*<<<END>>>/.test(vText);
  const roundsRun = vSteps.length;
  const fallbackNote = usedFallback ? "<span>本机执行节点调用平台模型完成，已实时读取平台文件，依据可核对。</span>" : "";
  if (execFailed.length) {
    showBanner("fail", `<strong>执行环节失败</strong><span>${esc(execFailed[0].error || "未知错误")}</span>`);
  } else if (verdictFail) {
    const retryNote = roundsRun > 1 ? `已自动回传验收意见重做 ${roundsRun - 1} 轮（共 ${roundsRun} 次执行）仍未通过；` : `已执行 1 轮，验收未通过；`;
    showBanner("fail", `<strong>验收未通过，任务未闭环</strong><span>${retryNote}具体未通过项见下方验收结论。</span>${fallbackNote}`);
  } else if (landed) {
    showBanner("ok", `<strong>执行完成并已落地到运维平台</strong><span>${d.landing.changes.map((c) => `<code>${esc(c.path)}</code>`).join(" ")}</span>${fallbackNote}`);
  } else if (d.landing && d.landing.reason) {
    showBanner("warn", `<strong>${verdictPass ? "验收通过，未改动运维平台文件" : "执行完成，未改动运维平台文件"}</strong><span>${esc(d.landing.reason)}</span>${fallbackNote}`);
  } else if (verdictPass) {
    showBanner("ok", `<strong>验收通过${roundsRun > 1 ? `（共 ${roundsRun} 轮）` : ""}</strong>${fallbackNote}`);
  } else {
    showBanner("ok", `<strong>执行完成</strong>${fallbackNote}`);
  }
  $("#finalCard").hidden = false;
  $("#finalBody").innerHTML = renderMd(finalText);
  $("#finalMeta").textContent = `${d.stepCount} 个协同步骤 · ${d.mock ? "演示数据" : "真实调用"}`;
  scrollResultBottom();
  $("#resultActions").hidden = false;
  $("#finalCard").scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function clearResult() {
  $("#stream").innerHTML = `<div class="cb-placeholder" id="placeholder">
    <div class="cb-placeholder-ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="3"/><circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="5" cy="18" r="2"/><circle cx="19" cy="18" r="2"/><path d="M7 7.5 10 10.5M17 7.5 14 10.5M7 16.5 10 13.5M17 16.5 14 13.5"/></svg></div>
    <h3>多个 AI 将在这里协作</h3>
    <p>选择协作模式、配置参与 AI，然后开始。每一步交接都会实时呈现。</p>
  </div>`;
  $("#finalCard").hidden = true;
  $("#resultActions").hidden = true;
  finalText = "";
  $("#resultSubtitle").textContent = "配置完成后点击「开始协同」，实时查看每个 AI 的分工与产出";
}

init();
