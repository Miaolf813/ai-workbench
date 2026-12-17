/* AI 协同工作台 —— 前端逻辑（零依赖） */
"use strict";

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const AGENT_COLORS = ["#5b8cff", "#a06bff", "#22c55e", "#ffb020", "#e879a6", "#00c4cc"];
const ROLE_LABEL = { "主笔": "主笔", "评审": "评审", "修订": "修订", "综合": "综合", "调度": "调度", "执行": "执行" };

let PROVIDERS = {};
let mode = "parallel";
let agents = [];
let running = false;
let abortController = null;
let finalText = "";

/* ---------- 初始化 ---------- */
async function init() {
  try {
    const r = await fetch("/api/providers");
    const d = await r.json();
    PROVIDERS = d.providers || {};
  } catch (e) {
    // 直接用 file:// 打开时无 API，给出降级预设
    PROVIDERS = {
      volcengine: { label: "豆包 · 火山方舟", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", model: "doubao-seed-1-6-250615", keyHint: "ARK_API_KEY" },
      deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", keyHint: "sk-..." },
      moonshot: { label: "Kimi · Moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k", keyHint: "sk-..." },
      qwen: { label: "通义千问 · 百炼", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", keyHint: "sk-..." },
      ollama: { label: "Ollama 本地", baseUrl: "http://localhost:11434/v1", model: "qwen2.5", keyHint: "无需 Key", noKey: true },
      custom: { label: "自定义", baseUrl: "", model: "", keyHint: "自定义" },
    };
    $("#engineBadge").innerHTML = '<span class="dot" style="background:var(--amber)"></span>静态模式';
  }

  // 主题
  const savedTheme = localStorage.getItem("cb-theme") || "dark";
  document.documentElement.setAttribute("data-theme", savedTheme);

  // 默认三个参与 AI
  agents = [
    mkAgent("豆包", "volcengine", "创意与内容", 0),
    mkAgent("DeepSeek", "deepseek", "逻辑与分析", 1),
    mkAgent("Kimi", "moonshot", "综合与校验", 2),
  ];
  renderAgents();
  bindEvents();
}

function mkAgent(name, provider, role, idx) {
  const p = PROVIDERS[provider] || {};
  return {
    id: "ag_" + Math.random().toString(36).slice(2, 8),
    name, provider, role,
    baseUrl: p.baseUrl || "", model: p.model || "", apiKey: "",
    color: AGENT_COLORS[idx % AGENT_COLORS.length],
  };
}

/* ---------- 参与 AI 渲染 ---------- */
function renderAgents() {
  const wrap = $("#agentList");
  wrap.innerHTML = agents.map((ag, i) => {
    const opts = Object.entries(PROVIDERS).map(([k, v]) =>
      `<option value="${k}" ${k === ag.provider ? "selected" : ""}>${esc(v.label)}</option>`).join("");
    const p = PROVIDERS[ag.provider] || {};
    return `
      <div class="cb-agent" data-id="${ag.id}">
        <div class="cb-agent-head">
          <span class="cb-agent-color" style="background:${ag.color}"></span>
          <span class="cb-agent-title">AI ${i + 1}</span>
          <span class="cb-agent-role">${esc(ag.role || "成员")}</span>
          <button class="cb-agent-del" data-act="del" title="移除"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        </div>
        <div class="cb-agent-grid">
          <div class="cb-field"><label>名称</label><input data-f="name" value="${esc(ag.name)}" maxlength="16" /></div>
          <div class="cb-field"><label>角色</label><input data-f="role" value="${esc(ag.role || "")}" maxlength="12" placeholder="如：评审" /></div>
          <div class="cb-field full"><label>服务商</label><select data-f="provider">${opts}</select></div>
          <div class="cb-field"><label>模型</label><input data-f="model" value="${esc(ag.model)}" placeholder="${esc(p.model || '模型名')}" /></div>
          <div class="cb-field"><label>API Key ${p.noKey ? "(无需)" : ""}</label><input data-f="apiKey" type="password" value="${esc(ag.apiKey)}" placeholder="${esc(p.keyHint || 'sk-...')}" ${p.noKey ? "disabled" : ""} /></div>
          <div class="cb-field full"><label>接口地址 (可留空用预设)</label><input data-f="baseUrl" value="${esc(ag.baseUrl)}" placeholder="${esc(p.baseUrl || 'https://...')}" /></div>
        </div>
      </div>`;
  }).join("");
}

/* ---------- 事件 ---------- */
function bindEvents() {
  // 任务快捷按钮
  $$(".cb-quick").forEach((b) => b.addEventListener("click", () => {
    $("#taskInput").value = b.dataset.task;
  }));

  // 模式选择
  $$(".cb-mode").forEach((b) => b.addEventListener("click", () => {
    mode = b.dataset.mode;
    $$(".cb-mode").forEach((x) => x.classList.toggle("active", x === b));
    // 角色提示随模式变化
    const hints = {
      parallel: "并行/众包模式建议 2-4 个；各自独立作答。",
      ensemble: "众包模式：所有 AI 先作答，最后一个作为「综合」角色汇总。",
      pipeline: "流水接力：按上方顺序依次执行，A 的产出交给 B 继续完善。",
      review: "主笔评审：第 1 个为主笔，第 2 个为评审，主笔按意见修订。",
      router: "智能调度：第 1 个为调度 AI，分析任务后分派给其余 AI。",
    };
    $("#agentHint").textContent = hints[mode];
  }));

  // 参与 AI 字段编辑（事件委托）
  $("#agentList").addEventListener("input", onAgentField);
  $("#agentList").addEventListener("change", onAgentField);
  $("#agentList").addEventListener("click", (e) => {
    if (e.target.closest('[data-act="del"]')) {
      const id = e.target.closest(".cb-agent").dataset.id;
      agents = agents.filter((a) => a.id !== id);
      renderAgents();
    }
  });

  $("#addAgentBtn").addEventListener("click", () => {
    if (agents.length >= 6) return toast("最多 6 个 AI");
    agents.push(mkAgent("AI " + (agents.length + 1), "custom", "成员", agents.length));
    renderAgents();
    $("#agentList").scrollTop = $("#agentList").scrollHeight;
  });

  // 参数
  $("#tempRange").addEventListener("input", (e) => { $("#tempVal").textContent = e.target.value; });
  $("#roundsRange").addEventListener("input", (e) => { $("#roundsVal").textContent = e.target.value; });

  // 主题
  $("#themeToggle").addEventListener("click", () => {
    const t = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", t);
    localStorage.setItem("cb-theme", t);
  });

  // 运行 / 停止
  $("#runBtn").addEventListener("click", run);
  $("#stopBtn").addEventListener("click", () => {
    if (abortController) abortController.abort();
  });

  // 结果操作
  $("#copyBtn").addEventListener("click", () => {
    navigator.clipboard.writeText(finalText).then(() => toast("结果已复制")).catch(() => toast("复制失败"));
  });
  $("#clearBtn").addEventListener("click", clearResult);
}

function onAgentField(e) {
  const f = e.target.dataset.f;
  if (!f) return;
  const card = e.target.closest(".cb-agent");
  const ag = agents.find((a) => a.id === card.dataset.id);
  if (!ag) return;
  ag[f] = e.target.value;
  if (f === "provider") {
    const p = PROVIDERS[e.target.value] || {};
    ag.baseUrl = p.baseUrl || "";
    ag.model = p.model || "";
    ag.apiKey = "";
    renderAgents();
  }
}

function esc(s = "") {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.remove("show"), 2200);
}

/* ---------- 运行协同 ---------- */
async function run() {
  const task = $("#taskInput").value.trim();
  if (!task) { toast("请先填写任务描述"); return; }
  if (agents.length < 1) { toast("至少配置一个 AI"); return; }
  if (running) return;

  running = true;
  finalText = "";
  $("#runBtn").disabled = true;
  $("#runBtn").querySelector("span").textContent = "协同进行中…";
  $("#stopBtn").hidden = false;
  $("#resultActions").hidden = true;
  $("#finalCard").hidden = true;
  $("#placeholder")?.remove();

  const stream = $("#stream");
  stream.innerHTML = "";
  $("#resultSubtitle").textContent = `模式：${modeLabel(mode)} · 参与 AI：${agents.length} 个 · 正在协同…`;

  cleanupAgents();
  const payload = {
    mode, task,
    agents: agents.map((a) => ({
      id: a.id, name: a.name, role: a.role, provider: a.provider,
      baseUrl: a.baseUrl || (PROVIDERS[a.provider]?.baseUrl || ""),
      model: a.model || (PROVIDERS[a.provider]?.model || ""),
      apiKey: a.apiKey, noKey: !!PROVIDERS[a.provider]?.noKey,
    })),
    options: {
      temperature: parseFloat($("#tempRange").value),
      rounds: parseInt($("#roundsRange").value, 10),
    },
    mock: $("#mockToggle").checked,
  };

  abortController = new AbortController();
  const stepEls = {};

  try {
    const resp = await fetch("/api/collab", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: abortController.signal,
    });
    if (!resp.ok) throw new Error("服务响应异常: HTTP " + resp.status);

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        handleSSE(chunk, stepEls, stream);
      }
    }
  } catch (e) {
    if (e.name === "AbortError") {
      appendSystemNote("已停止运行");
    } else {
      appendSystemNote("错误：" + e.message, true);
    }
  } finally {
    running = false;
    abortController = null;
    $("#runBtn").disabled = false;
    $("#runBtn").querySelector("span").textContent = "开始协同";
    $("#stopBtn").hidden = true;
    if (finalText) $("#resultActions").hidden = false;
  }
}

function cleanupAgents() {
  // 校验：真实模式下缺 Key 的给出提示
  if ($("#mockToggle").checked) return;
  const missing = agents.filter((a) => !a.apiKey && !PROVIDERS[a.provider]?.noKey);
  if (missing.length) toast(`提示：${missing.length} 个 AI 未填 Key，将调用失败`);
}

function modeLabel(m) {
  return ({ parallel: "并行独立", ensemble: "众包综合", pipeline: "流水接力", review: "主笔评审", router: "智能调度" })[m] || m;
}

/* ---------- SSE 事件处理 ---------- */
function handleSSE(chunk, stepEls, stream) {
  let event = "message", data = "";
  for (const line of chunk.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trim();
  }
  if (!data) return;
  let d;
  try { d = JSON.parse(data); } catch (e) { return; }

  if (event === "start") {
    appendSystemNote(`引擎启动 · ${modeLabel(d.mode)} 模式 · ${d.mock ? "演示数据" : "真实模型调用"}`);
  } else if (event === "step_start") {
    stepEls[d.i] = appendStep(d);
  } else if (event === "step_done") {
    updateStep(stepEls[d.i], d);
  } else if (event === "done") {
    showFinal(d);
  } else if (event === "error") {
    appendSystemNote("引擎错误：" + d.message, true);
  } else if (event === "finished") {
    $("#resultSubtitle").textContent = `协同完成 · ${modeLabel(mode)}`;
  }
}

function appendSystemNote(text, isError = false) {
  const div = document.createElement("div");
  div.className = "cb-sys-note";
  div.style.cssText = `text-align:center;font-size:11px;color:${isError ? "var(--red)" : "var(--text-3)"};padding:8px;margin-bottom:10px;`;
  div.textContent = text;
  $("#stream").appendChild(div);
  $("#stream").scrollTop = $("#stream").scrollHeight;
}

function appendStep(d) {
  const wrap = document.createElement("div");
  wrap.className = "cb-step running";
  const nodeNum = d.i + 1;
  wrap.innerHTML = `
    <div class="cb-step-rail"><div class="cb-step-node">${nodeNum}</div></div>
    <div class="cb-step-main">
      <div class="cb-step-top">
        <span class="cb-step-agent">${esc(d.agentName)}</span>
        <span class="cb-step-phase">${esc(ROLE_LABEL[d.phase] || d.phase)}</span>
        <span class="cb-step-status">进行中 <span class="cb-typing"><i></i><i></i><i></i></span></span>
      </div>
      <div class="cb-step-input">输入：${esc(d.input || "")}</div>
      <div class="cb-step-output empty">正在生成…</div>
    </div>`;
  $("#stream").appendChild(wrap);
  $("#stream").scrollTop = $("#stream").scrollHeight;
  return wrap;
}

function updateStep(el, d) {
  if (!el) return;
  el.classList.remove("running");
  el.classList.add(d.status === "error" ? "error" : "done");
  const status = el.querySelector(".cb-step-status");
  const out = el.querySelector(".cb-step-output");
  if (d.status === "error") {
    status.textContent = "失败";
    out.classList.remove("empty");
    out.textContent = "调用失败：" + (d.error || "未知错误");
  } else {
    status.textContent = `完成 · ${(d.ms / 1000).toFixed(1)}s${d.mock ? " · 演示" : ""}`;
    out.classList.remove("empty");
    out.textContent = d.output || "（无输出）";
  }
  $("#stream").scrollTop = $("#stream").scrollHeight;
}

function showFinal(d) {
  finalText = d.final || "";
  const card = $("#finalCard");
  card.hidden = false;
  $("#finalBody").textContent = finalText;
  $("#finalMeta").textContent = `${d.stepCount} 个协同步骤 · ${d.mock ? "演示数据" : "真实调用"}`;
  $("#resultActions").hidden = false;
  card.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function clearResult() {
  $("#stream").innerHTML = "";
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
