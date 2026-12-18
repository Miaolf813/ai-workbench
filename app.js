/* ============================================================
 * AI 工作台 —— 应用逻辑
 * 所有数据保存在浏览器 localStorage，零后端、零依赖。
 * ============================================================ */

"use strict";

/* ---------- 内置工具目录 ----------
 * 字段：id / name / url / desc / category / icon / color
 * category 取值见 CATEGORIES。color 用于卡片顶部高亮条。
 */
const BUILTIN_TOOLS = [
  // 对话助手
  { id: "doubao",     name: "豆包",        url: "https://www.doubao.com/",        desc: "字节跳动旗下 AI 助手，聊天、写作、绘画一站搞定", category: "chat",    icon: "🫘", color: "#5b8cff" },
  { id: "workbuddy",  name: "WorkBuddy",   url: "https://www.workbuddy.cn/",      desc: "腾讯 AI 工作台，专业任务执行的智能体平台",       category: "chat",    icon: "🤝", color: "#a06bff" },
  { id: "deepseek",   name: "DeepSeek",    url: "https://chat.deepseek.com/",     desc: "深度求索对话助手，擅长推理与代码",                category: "chat",    icon: "🐋", color: "#4d6bfe" },
  { id: "tongyi",     name: "通义千问",     url: "https://tongyi.aliyun.com/",     desc: "阿里云大模型，问答、创作、文档解析全能",          category: "chat",    icon: "🟣", color: "#7c5cff" },
  { id: "kimi",       name: "Kimi",        url: "https://kimi.moonshot.cn/",      desc: "月之暗面长文本助手，超长文档阅读与写作",          category: "chat",    icon: "🌙", color: "#22c55e" },
  { id: "wenxin",     name: "文心一言",     url: "https://yiyan.baidu.com/",       desc: "百度大模型，多模态理解与中文创作",                category: "chat",    icon: "📚", color: "#4e6ef2" },
  { id: "zhipu",      name: "智谱清言",     url: "https://chatglm.cn/",            desc: "GLM 系列模型，对话、写作与代码兼顾",              category: "chat",    icon: "🧠", color: "#3b82f6" },
  { id: "chatgpt",    name: "ChatGPT",     url: "https://chat.openai.com/",       desc: "OpenAI 通用对话助手，多场景全能",                 category: "chat",    icon: "🟢", color: "#10a37f" },
  { id: "claude",     name: "Claude",      url: "https://claude.ai/",             desc: "Anthropic 助手，长文写作与深度分析见长",          category: "chat",    icon: "🟠", color: "#d97757" },
  { id: "gemini",     name: "Gemini",      url: "https://gemini.google.com/",     desc: "Google 多模态 AI，图文语音混合交互",              category: "chat",    icon: "✨", color: "#4285f4" },

  // 编程开发
  { id: "cursor",     name: "Cursor",      url: "https://www.cursor.com/",        desc: "AI 原生代码编辑器，智能补全与对话式改码",         category: "code",    icon: "⌨️", color: "#8b5cf6" },
  { id: "copilot",    name: "GitHub Copilot", url: "https://github.com/features/copilot", desc: "代码助手，行内补全与聊天式开发",              category: "code",    icon: "🐙", color: "#6e40c9" },
  { id: "lingma",     name: "通义灵码",     url: "https://lingma.aliyun.com/",     desc: "阿里智能编码助手，IDE 内全流程辅助",             category: "code",    icon: "💡", color: "#ff6a00" },
  { id: "trae",       name: "Trae",        url: "https://www.trae.ai/",           desc: "字节 AI IDE，Builder 模式从需求到代码",           category: "code",    icon: "🛠️", color: "#00b96b" },
  { id: "codegeex",   name: "CodeGeeX",    url: "https://codegeex.cn/",           desc: "智谱多语言代码生成模型插件",                      category: "code",    icon: "🧩", color: "#2f6fed" },

  // 设计创意
  { id: "midjourney", name: "Midjourney",  url: "https://www.midjourney.com/",    desc: "高质量 AI 绘画，艺术风格与创意图像",              category: "design",  icon: "🎨", color: "#e879a6" },
  { id: "jimeng",     name: "即梦",        url: "https://jimeng.jianying.com/",   desc: "字节 AI 创作平台，图片与视频生成",                category: "design",  icon: "🌈", color: "#ff5c8a" },
  { id: "kling",      name: "可灵",        url: "https://klingai.kuaishou.com/",  desc: "快手 AI 视频生成，动态画面创作",                  category: "design",  icon: "🎬", color: "#ff8a00" },
  { id: "canva",      name: "Canva",       url: "https://www.canva.cn/",          desc: "在线设计平台，海量模板与 AI 设计工具",           category: "design",  icon: "🖼️", color: "#00c4cc" },
  { id: "figma",      name: "Figma",       url: "https://www.figma.com/",         desc: "协同界面设计工具，原型与组件化设计",              category: "design",  icon: "🎯", color: "#f24e1e" },

  // 效率办公
  { id: "tencentdoc", name: "腾讯文档",     url: "https://docs.qq.com/",          desc: "在线协作文档、表格与幻灯片",                      category: "office",  icon: "📄", color: "#2b7fff" },
  { id: "notion",     name: "Notion",      url: "https://www.notion.so/",         desc: "一体化知识库与项目管理，模板生态丰富",            category: "office",  icon: "📓", color: "#909090" },
  { id: "feishu",     name: "飞书",        url: "https://www.feishu.cn/",         desc: "企业协作平台，文档、沟通与多维表格",              category: "office",  icon: "🪁", color: "#3370ff" },
  { id: "wps",        name: "WPS AI",      url: "https://www.wps.cn/",            desc: "智能办公套件，文档写作与演示辅助",                category: "office",  icon: "📊", color: "#ff4d4f" },
];

const CATEGORIES = [
  { key: "chat",   label: "对话助手", color: "#5b8cff" },
  { key: "code",   label: "编程开发", color: "#a06bff" },
  { key: "design", label: "设计创意", color: "#e879a6" },
  { key: "office", label: "效率办公", color: "#22c55e" },
];

const STORAGE_KEY = "ai-workbench-state-v1";
const WS_KEY = "ai-workbench-workspaces-v1";
const DEFAULT_STATE = {
  favorites: [],
  customTools: [],
  visits: {},
  lastUsed: {},
  notes: "",
  todos: [],
  theme: "dark",
  view: "grid",
};

/* ---------- 工作空间定义 ---------- */
// 预置运维工作空间：服务于 NEOPS 新能源运维平台的日常工作
const OPS_WORKSPACE_ID = "ws_ops";
// 绑定的真实运维平台（来自本机事实）
const OPS_PLATFORM = {
  name: "NEOPS_v11.5_Pro",
  desc: "新能源运维平台 · 集控端 + 场站端 + 手机 APP",
  path: "D:\\NEOPS_v11.5_Pro",
  backend: "http://localhost:8002/",
  station: "印尼宾坦港湾光伏（station_id=1，92 台设备，13.06MW）+ 4 个云场站",
  chains: "工单 / 告警 / 两票 / 反馈闭环",
  isolation: "一场站一库多租户，主库 neops_center + 各场站子库",
};
const OPS_PRESET = {
  todos: [
    { id: "ops_t1", text: "查看昨夜告警清单，确认是否有未闭环项", done: false, ts: Date.now() },
    { id: "ops_t2", text: "巡检场站设备在线率与发电量", done: false, ts: Date.now() },
    { id: "ops_t3", text: "跟进待处理工单，核对两票执行情况", done: false, ts: Date.now() },
  ],
  notes: `绑定平台：${OPS_PLATFORM.name}\n代码目录：${OPS_PLATFORM.path}\n核心链路：${OPS_PLATFORM.chains}\n\n用途：围绕 NEOPS 运维平台，聚合告警、工单、两票、巡检、报告等工作。\n\n建议：把常用场站后台、监控、报表页面加到「我添加的工具」，并在 AI 协同工作台里用「做诊断」「改汇报」快速模板。`,
  toolIds: [],
  platform: OPS_PLATFORM,
};

function uid() { return "id_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); }

function makeDefaultWorkspaces() {
  const opsData = {
    ...structuredClone(DEFAULT_STATE),
    todos: OPS_PRESET.todos.map((t) => ({ ...t })),
    notes: OPS_PRESET.notes,
    platform: structuredClone(OPS_PLATFORM),
  };
  return [
    { id: OPS_WORKSPACE_ID, name: "运维平台", icon: "⚡", desc: "NEOPS 新能源运维平台", builtin: true, platform: OPS_PLATFORM, data: opsData },
    { id: "ws_default", name: "我的工作台", icon: "🧰", desc: "通用工作空间", builtin: true, data: structuredClone(DEFAULT_STATE) },
  ];
}

/* ---------- 状态管理 ---------- */
let workspaceStore = loadWorkspaces();
let state = loadState();
let currentFilter = "all";
let searchQuery = "";

function loadWorkspaces() {
  try {
    const raw = localStorage.getItem(WS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.spaces) && parsed.spaces.length) {
        // 迁移：给运维平台空间补上平台绑定（不覆盖用户已有的待办/便签/收藏）
        const ops = parsed.spaces.find((s) => s.id === OPS_WORKSPACE_ID);
        if (ops) {
          ops.platform = structuredClone(OPS_PLATFORM);
          if (ops.data && !ops.data.platform) ops.data.platform = structuredClone(OPS_PLATFORM);
        }
        return parsed;
      }
    }
  } catch (e) { console.warn("读取工作空间失败", e); }
  // 迁移：把旧的单体 state 作为"我的工作台"初始数据
  const fresh = makeDefaultWorkspaces();
  try {
    const oldRaw = localStorage.getItem(STORAGE_KEY);
    if (oldRaw) {
      const old = JSON.parse(oldRaw);
      fresh[1].data = { ...structuredClone(DEFAULT_STATE), ...old };
    }
  } catch (e) {}
  const store = { activeId: OPS_WORKSPACE_ID, spaces: fresh };
  try { localStorage.setItem(WS_KEY, JSON.stringify(store)); } catch (e) {}
  return store;
}

function saveWorkspaces() {
  // 把当前 state 写回当前工作空间
  const cur = workspaceStore.spaces.find((s) => s.id === workspaceStore.activeId);
  if (cur) cur.data = structuredClone(state);
  try { localStorage.setItem(WS_KEY, JSON.stringify(workspaceStore)); } catch (e) {}
}

function activeWorkspace() {
  return workspaceStore.spaces.find((s) => s.id === workspaceStore.activeId) || workspaceStore.spaces[0];
}

function loadState() {
  const active = activeWorkspace();
  if (active && active.data) return { ...structuredClone(DEFAULT_STATE), ...structuredClone(active.data) };
  return structuredClone(DEFAULT_STATE);
}

function saveState() {
  // 保留旧键兼容，同时写入工作空间存储
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) {}
  saveWorkspaces();
}

/* ---------- DOM 引用 ---------- */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const el = {
  sidebar: $("#sidebar"), sidebarCollapse: $("#sidebarCollapse"),
  menuToggle: $("#menuToggle"), overlay: $("#overlay"),
  searchInput: $("#searchInput"), themeToggle: $("#themeToggle"),
  addToolBtn: $("#addToolBtn"),
  categoryNav: $("#categoryNav"),
  greeting: $("#greeting"), clockTime: $("#clockTime"), clockDate: $("#clockDate"),
  statTotal: $("#statTotal"), statFav: $("#statFav"), statVisits: $("#statVisits"), statTodos: $("#statTodos"),
  sectionTitle: $("#sectionTitle"), sectionDesc: $("#sectionDesc"),
  toolsGrid: $("#toolsGrid"), emptyState: $("#emptyState"),
  todoForm: $("#todoForm"), todoInput: $("#todoInput"), todoList: $("#todoList"),
  todoBadge: $("#todoBadge"), clearDone: $("#clearDone"),
  notesArea: $("#notesArea"), saveStatus: $("#saveStatus"),
  modalBackdrop: $("#modalBackdrop"), modalClose: $("#modalClose"), modalCancel: $("#modalCancel"), toolForm: $("#toolForm"),
  editBackdrop: $("#editBackdrop"), editClose: $("#editClose"), editCancel: $("#editCancel"), editForm: $("#editForm"), editDelete: $("#editDelete"),
  toast: $("#toast"),
  wsList: $("#wsList"), wsAdd: $("#wsAdd"), wsName: $("#wsName"), wsIcon: $("#wsIcon"), wsDesc: $("#wsDesc"),
  wsCurrentName: $("#wsCurrentName"), wsCurrentIcon: $("#wsCurrentIcon"), wsPanel: $("#wsPanel"), wsToggle: $("#wsToggle"),
  wsBackdrop: $("#wsBackdrop"), wsDelete: $("#wsDelete"), wsSave: $("#wsSave"), wsCancel: $("#wsCancel"),
  platformCard: $("#platformCard"), platformName: $("#platformName"), platformDesc: $("#platformDesc"),
  platformPath: $("#platformPath"), platformStation: $("#platformStation"), platformChains: $("#platformChains"),
  platformIso: $("#platformIso"), platformOpen: $("#platformOpen"),
};

/* ---------- 工具函数 ---------- */
function allTools() { return [...BUILTIN_TOOLS, ...state.customTools]; }
function getTool(id) { return allTools().find((t) => t.id === id); }
function escapeHtml(str = "") {
  return String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); }
  catch (e) { return url; }
}
function categoryOf(key) { return CATEGORIES.find((c) => c.key === key); }

let toastTimer;
function toast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove("show"), 2200);
}

/* ---------- 工作空间：渲染与切换 ---------- */
function renderWorkspace() {
  const ws = activeWorkspace();
  if (el.wsCurrentName) el.wsCurrentName.textContent = ws.name;
  if (el.wsCurrentIcon) el.wsCurrentIcon.textContent = ws.icon || "📁";
  if (!el.wsList) return;
  el.wsList.innerHTML = workspaceStore.spaces.map((s) => `
    <div class="ws-item ${s.id === workspaceStore.activeId ? "active" : ""}" data-ws="${escapeHtml(s.id)}">
      <span class="ws-item-icon">${escapeHtml(s.icon || "📁")}</span>
      <span class="ws-item-text"><strong>${escapeHtml(s.name)}</strong><small>${escapeHtml(s.desc || "")}</small></span>
      ${s.id === workspaceStore.activeId ? '<span class="ws-item-check">✓</span>' : ""}
    </div>
  `).join("");
}

function switchWorkspace(id) {
  if (id === workspaceStore.activeId) return;
  saveWorkspaces();
  workspaceStore.activeId = id;
  try { localStorage.setItem(WS_KEY, JSON.stringify(workspaceStore)); } catch (e) {}
  state = loadState();
  currentFilter = "all";
  searchQuery = "";
  if (el.searchInput) el.searchInput.value = "";
  applyTheme();
  renderWorkspace();
  renderPlatform();
  syncCollabLink();
  renderTools();
  renderTodos();
  if (el.notesArea) el.notesArea.value = state.notes || "";
  closeWsPanel();
  toast(`已切换到「${activeWorkspace().name}」`);
}

function renderPlatform() {
  const p = activeWorkspace()?.platform;
  if (!el.platformCard) return;
  if (!p) { el.platformCard.hidden = true; return; }
  el.platformCard.hidden = false;
  if (el.platformName) el.platformName.textContent = p.name || "—";
  if (el.platformDesc) el.platformDesc.textContent = p.desc || "";
  if (el.platformPath) el.platformPath.textContent = p.path || "—";
  if (el.platformStation) el.platformStation.textContent = p.station || "—";
  if (el.platformChains) el.platformChains.textContent = p.chains || "—";
  if (el.platformIso) el.platformIso.textContent = p.isolation || "—";
  if (el.platformOpen) el.platformOpen.href = p.backend || "#";
}

function syncCollabLink() {
  const ws = activeWorkspace();
  const p = ws.platform;
  $$(".cb-entry").forEach((a) => {
    const base = "collab.html";
    let href = `${base}?ws=${encodeURIComponent(ws.id)}&name=${encodeURIComponent(ws.name)}`;
    if (p) href += `&platform=${encodeURIComponent(p.name)}&path=${encodeURIComponent(p.path || "")}`;
    a.href = href;
  });
}

function openWsPanel() { if (el.wsPanel) el.wsPanel.hidden = false; }
function closeWsPanel() { if (el.wsPanel) el.wsPanel.hidden = true; }

function openWsModal(mode) {
  // mode: 'create' | 'rename'
  if (!el.wsBackdrop) return;
  const ws = activeWorkspace();
  el.wsBackdrop.dataset.mode = mode;
  if (mode === "rename") {
    el.wsName.value = ws.name;
    el.wsIcon.value = ws.icon || "📁";
    el.wsDesc.value = ws.desc || "";
    if (el.wsDelete) el.wsDelete.hidden = !!ws.builtin;
    if (el.wsSave) el.wsSave.textContent = "保存修改";
  } else {
    el.wsName.value = "";
    el.wsIcon.value = "📁";
    el.wsDesc.value = "";
    if (el.wsDelete) el.wsDelete.hidden = true;
    if (el.wsSave) el.wsSave.textContent = "创建工作空间";
  }
  el.wsBackdrop.hidden = false;
  el.wsName.focus();
}

function saveWsForm() {
  const name = el.wsName.value.trim();
  if (!name) { toast("请输入工作空间名称"); el.wsName.focus(); return; }
  const mode = el.wsBackdrop.dataset.mode;
  const icon = el.wsIcon.value.trim() || "📁";
  const desc = el.wsDesc.value.trim();
  if (mode === "rename") {
    const ws = activeWorkspace();
    ws.name = name; ws.icon = icon; ws.desc = desc;
    toast("工作空间已更新");
  } else {
    const id = "ws_" + uid();
    workspaceStore.spaces.push({ id, name, icon, desc, builtin: false, data: structuredClone(DEFAULT_STATE) });
    workspaceStore.activeId = id;
    saveWorkspaces();
    state = loadState();
    toast(`已创建「${name}」`);
  }
  try { localStorage.setItem(WS_KEY, JSON.stringify(workspaceStore)); } catch (e) {}
  el.wsBackdrop.hidden = true;
  currentFilter = "all"; searchQuery = "";
  if (el.searchInput) el.searchInput.value = "";
  applyTheme(); renderWorkspace(); renderPlatform(); syncCollabLink(); renderTools(); renderTodos();
  if (el.notesArea) el.notesArea.value = state.notes || "";
}

function deleteWs() {
  const ws = activeWorkspace();
  if (ws.builtin) { toast("预置工作空间不可删除"); return; }
  if (workspaceStore.spaces.length <= 1) { toast("至少保留一个工作空间"); return; }
  if (!confirm(`确定删除工作空间「${ws.name}」？其中所有数据将一并删除，不可恢复。`)) return;
  workspaceStore.spaces = workspaceStore.spaces.filter((s) => s.id !== ws.id);
  workspaceStore.activeId = workspaceStore.spaces[0].id;
  try { localStorage.setItem(WS_KEY, JSON.stringify(workspaceStore)); } catch (e) {}
  el.wsBackdrop.hidden = true;
  state = loadState();
  applyTheme(); renderWorkspace(); renderPlatform(); renderTools(); renderTodos();
  if (el.notesArea) el.notesArea.value = state.notes || "";
  toast("工作空间已删除");
}

/* ---------- 渲染：分类导航 ---------- */
function renderCategoryNav() {
  el.categoryNav.innerHTML = CATEGORIES.map((c) => `
    <button class="nav-item" data-filter="${c.key}">
      <span class="nav-icon"><span style="display:grid;place-items:center;width:20px;height:20px;color:${c.color}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/></svg>
      </span></span>
      <span class="nav-name">${c.label}</span>
      <span class="nav-count" data-count-cat="${c.key}">0</span>
    </button>
  `).join("");
  updateNavCounts();
}

function updateNavCounts() {
  const tools = allTools();
  $("#count-all").textContent = tools.length;
  $("#count-favorites").textContent = state.favorites.length;
  $("#count-recent").textContent = Object.keys(state.lastUsed).length;
  $("#count-custom").textContent = state.customTools.length;
  CATEGORIES.forEach((c) => {
    const node = document.querySelector(`[data-count-cat="${c.key}"]`);
    if (node) node.textContent = tools.filter((t) => t.category === c.key).length;
  });
}

/* ---------- 渲染：工具卡片 ---------- */
function filteredTools() {
  const q = searchQuery.trim().toLowerCase();
  let list = allTools();

  if (q) {
    list = list.filter((t) =>
      [t.name, t.desc, t.category, hostOf(t.url)].join(" ").toLowerCase().includes(q)
    );
  } else if (currentFilter === "favorites") {
    list = list.filter((t) => state.favorites.includes(t.id));
  } else if (currentFilter === "recent") {
    list = list
      .filter((t) => state.lastUsed[t.id])
      .sort((a, b) => state.lastUsed[b.id] - state.lastUsed[a.id]);
  } else if (currentFilter === "custom") {
    list = list.filter((t) => state.customTools.some((c) => c.id === t.id));
  } else if (currentFilter !== "all") {
    list = list.filter((t) => t.category === currentFilter);
  }
  return list;
}

const SECTION_TITLES = {
  all: ["全部工具", "点击卡片即可在新标签页打开工具"],
  favorites: ["我的收藏", "你标记收藏的常用工具"],
  recent: ["最近使用", "按最近打开时间排序"],
  custom: ["我添加的工具", "你自己创建的工具都在这里"],
};

function renderTools() {
  const list = filteredTools();
  el.toolsGrid.classList.toggle("list-view", state.view === "list");
  $$(".chip").forEach((c) => c.classList.toggle("active", c.dataset.view === state.view));

  if (!searchQuery.trim()) {
    const title = SECTION_TITLES[currentFilter];
    if (title) {
      el.sectionTitle.textContent = title[0];
      el.sectionDesc.textContent = title[1];
    } else {
      const cat = categoryOf(currentFilter);
      el.sectionTitle.textContent = cat ? cat.label : "工具";
      el.sectionDesc.textContent = `共 ${list.length} 个工具`;
    }
  } else {
    el.sectionTitle.textContent = "搜索结果";
    el.sectionDesc.textContent = `找到 ${list.length} 个匹配的工具`;
  }

  el.toolsGrid.innerHTML = list.map((t) => {
    const cat = categoryOf(t.category);
    const isFav = state.favorites.includes(t.id);
    const isCustom = state.customTools.some((c) => c.id === t.id);
    const visited = !!state.lastUsed[t.id];
    return `
      <article class="tool-card" data-id="${escapeHtml(t.id)}" style="--tool-color:${escapeHtml(t.color || "#5b8cff")}" tabindex="0" role="link" aria-label="打开 ${escapeHtml(t.name)}">
        <div class="tool-top">
          <div class="tool-logo">${escapeHtml(t.icon || "🔧")}</div>
          <div class="tool-meta">
            <div class="tool-name">${escapeHtml(t.name)} ${visited ? '<span class="visited-dot" title="最近使用过"></span>' : ""}</div>
            <div class="tool-cat">${cat ? cat.label : "其他"}</div>
          </div>
        </div>
        <div class="tool-desc">${escapeHtml(t.desc || "暂无描述")}</div>
        <div class="tool-bottom">
          <span class="tool-host">${escapeHtml(hostOf(t.url))}</span>
          <div class="tool-actions">
            <button class="tool-action fav ${isFav ? "active" : ""}" data-act="fav" title="${isFav ? "取消收藏" : "收藏"}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2Z"/></svg>
            </button>
            ${isCustom ? `<button class="tool-action" data-act="edit" title="编辑"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>` : ""}
            <button class="tool-action" data-act="open" title="打开"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3"/></svg></button>
          </div>
        </div>
      </article>
    `;
  }).join("");

  el.emptyState.hidden = list.length > 0;
  updateNavCounts();
  renderStats();
}

/* ---------- 渲染：统计 ---------- */
function renderStats() {
  const totalVisits = Object.values(state.visits).reduce((a, b) => a + b, 0);
  el.statTotal.textContent = allTools().length;
  el.statFav.textContent = state.favorites.length;
  el.statVisits.textContent = totalVisits;
  el.statTodos.textContent = state.todos.filter((t) => !t.done).length;
}

/* ---------- 渲染：待办 ---------- */
function renderTodos() {
  if (state.todos.length === 0) {
    el.todoList.innerHTML = '<li class="todo-empty">还没有待办，添加一条开始吧</li>';
  } else {
    el.todoList.innerHTML = state.todos.map((t) => `
      <li class="todo-item ${t.done ? "done" : ""}" data-id="${escapeHtml(t.id)}">
        <button class="todo-check" data-act="toggle" aria-label="切换完成状态">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6 9 17l-5-5"/></svg>
        </button>
        <span class="todo-text">${escapeHtml(t.text)}</span>
        <button class="todo-del" data-act="del" aria-label="删除"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
      </li>
    `).join("");
  }
  const done = state.todos.filter((t) => t.done).length;
  el.todoBadge.textContent = `${state.todos.length - done} / ${state.todos.length} 项`;
  el.clearDone.hidden = done === 0;
  renderStats();
}

/* ---------- 打开工具（记录访问） ---------- */
function openTool(id) {
  const t = getTool(id);
  if (!t) return;
  state.visits[id] = (state.visits[id] || 0) + 1;
  state.lastUsed[id] = Date.now();
  saveState();
  renderTools();
  window.open(t.url, "_blank", "noopener,noreferrer");
}

/* ---------- 主题 ---------- */
function applyTheme() {
  document.documentElement.setAttribute("data-theme", state.theme);
}
function toggleTheme() {
  state.theme = state.theme === "dark" ? "light" : "dark";
  applyTheme();
  saveState();
  toast(state.theme === "dark" ? "已切换到深色主题" : "已切换到浅色主题");
}

/* ---------- 时钟 ---------- */
function updateClock() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  el.clockTime.textContent = `${hh}:${mm}`;
  const week = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"][now.getDay()];
  el.clockDate.textContent = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 · ${week}`;
  const h = now.getHours();
  el.greeting.textContent = h < 6 ? "夜深了，注意休息" : h < 11 ? "早上好，欢迎回来" : h < 14 ? "中午好，欢迎回来" : h < 18 ? "下午好，欢迎回来" : "晚上好，欢迎回来";
}

/* ===================== 事件绑定 ===================== */

// 工作空间切换器
if (el.wsToggle) el.wsToggle.addEventListener("click", (e) => {
  e.stopPropagation();
  if (el.wsPanel.hidden) openWsPanel(); else closeWsPanel();
});
document.addEventListener("click", (e) => {
  if (!e.target.closest(".ws-switcher")) closeWsPanel();
});
if (el.wsList) el.wsList.addEventListener("click", (e) => {
  const item = e.target.closest(".ws-item");
  if (item) switchWorkspace(item.dataset.ws);
});
if (el.wsAdd) el.wsAdd.addEventListener("click", () => { closeWsPanel(); openWsModal("create"); });
if (el.wsBackdrop) {
  el.wsBackdrop.addEventListener("click", (e) => { if (e.target === el.wsBackdrop) el.wsBackdrop.hidden = true; });
  if (el.wsSave) el.wsSave.addEventListener("click", saveWsForm);
  if (el.wsCancel) el.wsCancel.addEventListener("click", () => { el.wsBackdrop.hidden = true; });
  if (el.wsDelete) el.wsDelete.addEventListener("click", deleteWs);
}
// 顶栏重命名入口（若存在）
const wsRenameBtn = $("#wsRenameBtn");
if (wsRenameBtn) wsRenameBtn.addEventListener("click", () => { closeWsPanel(); openWsModal("rename"); });

// 分类/筛选导航（事件委托，覆盖动态生成的分类按钮）
document.addEventListener("click", (e) => {
  const nav = e.target.closest(".nav-item[data-filter]");
  if (nav) {
    currentFilter = nav.dataset.filter;
    searchQuery = "";
    el.searchInput.value = "";
    $$(".nav-item[data-filter]").forEach((n) => n.classList.toggle("active", n === nav));
    renderTools();
    closeSidebar();
    return;
  }
});

// 工具卡片交互（事件委托）
el.toolsGrid.addEventListener("click", (e) => {
  const card = e.target.closest(".tool-card");
  if (!card) return;
  const id = card.dataset.id;
  const actionBtn = e.target.closest("[data-act]");
  if (actionBtn) {
    const act = actionBtn.dataset.act;
    if (act === "fav") {
      const i = state.favorites.indexOf(id);
      if (i >= 0) state.favorites.splice(i, 1);
      else state.favorites.push(id);
      saveState();
      renderTools();
      toast(i >= 0 ? "已取消收藏" : "已加入收藏");
    } else if (act === "open") {
      openTool(id);
    } else if (act === "edit") {
      openEditModal(id);
    }
    return;
  }
  openTool(id);
});
el.toolsGrid.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    const card = e.target.closest(".tool-card");
    if (card && e.target === card) { e.preventDefault(); openTool(card.dataset.id); }
  }
});

// 搜索
el.searchInput.addEventListener("input", (e) => {
  searchQuery = e.target.value;
  renderTools();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "/" && document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "TEXTAREA" && !isModalOpen()) {
    e.preventDefault();
    el.searchInput.focus();
  }
  if (e.key === "Escape") { closeModals(); closeSidebar(); }
});

// 视图切换
$$(".chip").forEach((chip) => chip.addEventListener("click", () => {
  state.view = chip.dataset.view;
  saveState();
  renderTools();
}));

// 主题
el.themeToggle.addEventListener("click", toggleTheme);

// 侧边栏
function closeSidebar() {
  if (window.innerWidth <= 860) {
    el.sidebar.classList.add("collapsed");
    el.overlay.classList.remove("show");
  }
}
el.sidebarCollapse.addEventListener("click", () => {
  el.sidebar.classList.add("collapsed");
});
el.menuToggle.addEventListener("click", () => {
  el.sidebar.classList.remove("collapsed");
  el.overlay.classList.add("show");
});
el.overlay.addEventListener("click", closeSidebar);
window.addEventListener("resize", () => {
  if (window.innerWidth > 860) { el.sidebar.classList.remove("collapsed"); el.overlay.classList.remove("show"); }
  else { el.sidebar.classList.add("collapsed"); }
});

/* ---------- 待办 ---------- */
el.todoForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = el.todoInput.value.trim();
  if (!text) return;
  state.todos.unshift({ id: uid(), text, done: false, ts: Date.now() });
  el.todoInput.value = "";
  saveState();
  renderTodos();
});
el.todoList.addEventListener("click", (e) => {
  const li = e.target.closest(".todo-item");
  if (!li) return;
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const id = li.dataset.id;
  if (btn.dataset.act === "toggle") {
    const t = state.todos.find((x) => x.id === id);
    if (t) t.done = !t.done;
  } else if (btn.dataset.act === "del") {
    state.todos = state.todos.filter((x) => x.id !== id);
  }
  saveState();
  renderTodos();
});
el.clearDone.addEventListener("click", () => {
  state.todos = state.todos.filter((t) => !t.done);
  saveState();
  renderTodos();
});

/* ---------- 便签（防抖自动保存） ---------- */
let notesTimer;
el.notesArea.addEventListener("input", () => {
  el.saveStatus.textContent = "输入中…";
  el.saveStatus.classList.add("saving");
  clearTimeout(notesTimer);
  notesTimer = setTimeout(() => {
    state.notes = el.notesArea.value;
    saveState();
    el.saveStatus.textContent = "已保存";
    el.saveStatus.classList.remove("saving");
  }, 500);
});

/* ---------- 添加 / 编辑工具模态框 ---------- */
function isModalOpen() {
  return !el.modalBackdrop.hidden || !el.editBackdrop.hidden;
}
function fillCategorySelects() {
  const opts = CATEGORIES.map((c) => `<option value="${c.key}">${c.label}</option>`).join("");
  $("#fCategory").innerHTML = opts;
  $("#eCategory").innerHTML = opts;
}
function openAddModal() {
  el.toolForm.reset();
  $("#fIcon").value = "🔧";
  el.modalBackdrop.hidden = false;
  setTimeout(() => $("#fName").focus(), 50);
}
function closeModals() {
  el.modalBackdrop.hidden = true;
  el.editBackdrop.hidden = true;
}
function openEditModal(id) {
  const t = getTool(id);
  if (!t || !state.customTools.some((c) => c.id === id)) return;
  $("#eId").value = t.id;
  $("#eName").value = t.name;
  $("#eUrl").value = t.url;
  $("#eDesc").value = t.desc || "";
  $("#eCategory").value = t.category;
  $("#eIcon").value = t.icon || "🔧";
  el.editBackdrop.hidden = false;
}
function uid() { return "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

el.addToolBtn.addEventListener("click", openAddModal);
el.modalClose.addEventListener("click", closeModals);
el.modalCancel.addEventListener("click", closeModals);
el.modalBackdrop.addEventListener("click", (e) => { if (e.target === el.modalBackdrop) closeModals(); });
el.editClose.addEventListener("click", closeModals);
el.editCancel.addEventListener("click", closeModals);
el.editBackdrop.addEventListener("click", (e) => { if (e.target === el.editBackdrop) closeModals(); });

el.toolForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const name = $("#fName").value.trim();
  let url = $("#fUrl").value.trim();
  if (!name || !url) return;
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  state.customTools.push({
    id: uid(), name, url,
    desc: $("#fDesc").value.trim(),
    category: $("#fCategory").value,
    icon: $("#fIcon").value.trim() || "🔧",
    color: categoryOf($("#fCategory").value)?.color || "#5b8cff",
  });
  saveState();
  closeModals();
  renderTools();
  toast("工具已添加");
});

el.editForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const id = $("#eId").value;
  let url = $("#eUrl").value.trim();
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  const cat = $("#eCategory").value;
  const t = state.customTools.find((x) => x.id === id);
  if (!t) return;
  Object.assign(t, {
    name: $("#eName").value.trim(), url,
    desc: $("#eDesc").value.trim(), category: cat,
    icon: $("#eIcon").value.trim() || "🔧",
    color: categoryOf(cat)?.color || "#5b8cff",
  });
  saveState();
  closeModals();
  renderTools();
  toast("已保存修改");
});

el.editDelete.addEventListener("click", () => {
  const id = $("#eId").value;
  state.customTools = state.customTools.filter((x) => x.id !== id);
  state.favorites = state.favorites.filter((f) => f !== id);
  delete state.visits[id];
  delete state.lastUsed[id];
  saveState();
  closeModals();
  renderTools();
  toast("工具已删除");
});

/* ===================== 初始化 ===================== */
function init() {
  applyTheme();
  fillCategorySelects();
  renderWorkspace();
  renderPlatform();
  renderCategoryNav();
  syncCollabLink();

  // 默认激活"全部工具"
  $$('.nav-item[data-filter="all"]').forEach((n) => n.classList.add("active"));

  el.notesArea.value = state.notes || "";
  renderTodos();
  renderTools();
  updateClock();
  setInterval(updateClock, 30000);

  if (window.innerWidth <= 860) el.sidebar.classList.add("collapsed");
}

init();
