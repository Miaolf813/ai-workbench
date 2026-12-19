// ui/console.js — 控制台 v2 前端（无依赖）
(function () {
  var S = { templates: [], agents: [], picked: [], nodeOnline: 0, runId: "", es: null };

  // 队列型执行节点（WorkBuddy）的判定：兼容 kind 的两种写法与 provider 名
  function isNode(a) { return a && (a.kind === "queue-node" || a.kind === "queue" || a.provider === "workbuddy"); }

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function ts(iso) { try { return new Date(iso).toLocaleTimeString("zh-CN", { hour12: false }); } catch (e) { return ""; } }

  function api(path, opts) {
    opts = opts || {};
    return fetch(path, {
      method: opts.method || "GET",
      headers: opts.body ? { "Content-Type": "application/json" } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: "same-origin"
    }).then(function (r) { return r.json().catch(function () { return { ok: false, error: "响应非 JSON（HTTP " + r.status + "）" }; }); });
  }

  /* ---------- tabs ---------- */
  document.querySelectorAll(".tab").forEach(function (t) {
    t.onclick = function () {
      document.querySelectorAll(".tab").forEach(function (x) { x.classList.remove("on"); });
      document.querySelectorAll(".wrap").forEach(function (x) { x.classList.remove("on"); });
      t.classList.add("on");
      $("w-" + t.dataset.tab).classList.add("on");
      if (t.dataset.tab === "mem") loadMemory();
      if (t.dataset.tab === "skill") loadSkills();
      if (t.dataset.tab === "agent") loadAgentsTab();
    };
  });

  /* ---------- 初始化 ---------- */
  function boot() {
    api("/api/auth/me").then(function (r) {
      $("health").textContent = r && r.authenticated ? ("已登录 · " + (r.user.displayName || r.user.username || r.user.id)) : "未登录";
      if (!r || !r.authenticated) { $("health").style.color = "#f85149"; $("health").textContent = "未登录，请先到登录页"; }
      else { $("health").style.color = "#3fb950"; }
    });
    api("/api/v2/templates").then(function (r) {
      S.templates = (r && r.templates) || [];
      $("tpl").innerHTML = S.templates.map(function (t) { return '<option value="' + esc(t.id) + '">' + esc(t.name) + " · " + esc(t.desc || "") + "</option>"; }).join("");
    });
    api("/api/v2/agents").then(function (r) {
      S.agents = (r && r.agents) || [];
      S.nodeOnline = (r && r.nodeOnline) || 0;
      // 自动接入：首次打开时默认选中执行节点（WorkBuddy）与第一个可用模型（DeepSeek），无需手工配置
      if (!S.picked.length) {
        // 派发者优先用已配密钥的 DeepSeek；其次才用已探活为 ok 的模型，避免默认选中没密钥的供应商
        var firstModel = S.agents.filter(function (a) { return a.enabled !== false && !isNode(a) && a.provider === "deepseek"; })[0]
          || S.agents.filter(function (a) { return a.enabled !== false && !isNode(a) && a.kind === "model" && a.health && a.health.status === "ok"; })[0];
        if (firstModel) S.picked.push(firstModel.id);
        S.agents.forEach(function (a) { if (a.enabled !== false && isNode(a) && S.picked.indexOf(a.id) < 0) S.picked.push(a.id); });
      }
      renderChips();
      var ns = $("nodeStat");
      if (ns) { ns.textContent = S.nodeOnline > 0 ? "执行节点在线 " + S.nodeOnline : "执行节点离线"; ns.style.color = S.nodeOnline > 0 ? "#3fb950" : "#f85149"; }
    });
    loadRuns();
  }

  function renderChips() {
    $("agentChips").innerHTML = S.agents.map(function (a) {
      var on = S.picked.indexOf(a.id) >= 0;
      var node = isNode(a);
      var tag = node ? (S.nodeOnline > 0 ? "（执行节点 · 在线）" : "（执行节点 · 离线）") : "";
      var st = a.enabled === false ? "；已停用" : (a.health && a.health.status ? "；健康 " + a.health.status : "");
      return '<span class="chip' + (on ? " on" : "") + '" data-id="' + esc(a.id) + '" title="' + esc(a.name + st) + '">' + esc(a.name) + esc(tag) + "</span>";
    }).join("") || '<span class="meta">注册表为空：请检查服务端 PROVIDERS 配置</span>';
    $("agentChips").querySelectorAll(".chip").forEach(function (c) {
      c.onclick = function () {
        var id = c.dataset.id;
        var i = S.picked.indexOf(id);
        if (i >= 0) S.picked.splice(i, 1); else S.picked.push(id);
        renderChips();
      };
    });
  }

  /* ---------- 运行 ---------- */
  function loadRuns() {
    api("/api/v2/runs").then(function (r) {
      var runs = (r && r.runs) || [];
      $("runCount").textContent = runs.length;
      $("runs").innerHTML = runs.map(function (x) {
        return '<div class="item" data-id="' + esc(x.id) + '">' +
          '<div class="t">' + esc(x.title || "(无标题)") + "</div>" +
          '<div class="m"><span class="st s-' + esc(x.status) + '">' + esc(x.status) + "</span>" +
          "<span>" + esc(x.templateId) + "</span><span>" + esc(x.tokens || 0) + " tok</span>" +
          "<span>" + esc(x.createdAt ? x.createdAt.slice(5, 19).replace("T", " ") : "") + "</span>" +
          (x.verdict ? '<span class="k">' + esc(x.verdict) + "</span>" : "") + "</div></div>";
      }).join("") || '<span class="meta">还没有运行记录</span>';
      $("runs").querySelectorAll(".item").forEach(function (el) { el.onclick = function () { openRun(el.dataset.id); }; });
    });
  }

  $("start").onclick = function () {
    var body = {
      templateId: $("tpl").value,
      task: $("task").value.trim(),
      agentIds: S.picked,
      mock: $("mock").checked,
      landing: $("landing").checked
    };
    if (!body.task) { $("startErr").textContent = "任务描述不能为空"; return; }
    if (!body.agentIds.length) { $("startErr").textContent = "请选择至少一个 AI"; return; }
    $("startErr").textContent = "";
    $("start").disabled = true;
    api("/api/v2/runs", { method: "POST", body: body }).then(function (r) {
      $("start").disabled = false;
      if (!r || !r.ok) { $("startErr").textContent = (r && r.error) || "创建失败"; return; }
      $("startHint").textContent = "已创建 " + r.runId + " · 记忆命中 " + (r.memory || 0) + " 条 · 技能命中 " + ((r.skills || []).join("、") || "0") + " 个";
      openRun(r.runId);
      loadRuns();
    }).catch(function (e) { $("start").disabled = false; $("startErr").textContent = e.message; });
  };

  function openRun(id) {
    S.runId = id;
    if (S.es) { try { S.es.close(); } catch (e) {} S.es = null; }
    api("/api/v2/runs/" + id).then(function (r) {
      if (!r || !r.ok) { $("detailEmpty").textContent = (r && r.error) || "读取失败"; return; }
      renderRun(r);
      if (["done", "failed", "cancelled"].indexOf(r.run.status) < 0) watch(id);
    });
  }

  function renderRun(data) {
    var run = data.run;
    $("detailEmpty").style.display = "none";
    $("detail").style.display = "block";
    $("dTitle").textContent = run.title || run.id;
    $("dStatus").className = "st s-" + run.status;
    $("dStatus").textContent = run.status + (run.degraded ? " · 部分节点失败（" + ((run.degradedNodes || []).join("、") || "见步骤") + "）" : "");
    $("dVerdict").innerHTML = run.verdict ? '<span class="k">VERDICT ' + esc(run.verdict) + "</span>" : "";
    $("dMeta").textContent = "模板 " + run.templateId + " · " + (run.agentIds || []).join(" / ") + " · " + run.id + (run.error ? " · 错误：" + run.error : "");
    var b = run.ctxBudget || {};
    $("dBudget").textContent = b.window ? ("工作记忆预算：" + b.used + " / " + Math.round(b.window * b.cap) + " tok（占用 " + Math.round((b.used / (b.window * b.cap)) * 100) + "%）· 累计 " + ((run.usage || {}).tokens || 0) + " tok") : "";
    var land = run.landing;
    $("dLanding").innerHTML = land ? ('<div class="hint" style="margin-top:6px;color:' + (land.applied ? "#3fb950" : "#d29922") + '">落地：' + (land.applied ? "已应用 " + (land.changes || []).length + " 项变更（job " + esc(land.jobId || "") + "）" : "未落地 — " + esc(land.reason || "")) + "</div>") : "";

    var ctx = data.ctx;
    $("dCtx").innerHTML = ctx ? ("目标：" + esc(ctx.goal && ctx.goal.text) + "<br>事实 " + ((ctx.facts || []).length) + " 条 · 决策 " + ((ctx.decisions || []).length) + " 条 · 摘要：" + esc(ctx.summary || "—")) : "—";

    renderSteps(data.steps || []);
    $("dFinal").textContent = run.final || "—";

    var pend = (data.pending || []).filter(function (p) { return (run.memoryCandidates || []).indexOf(p.id) >= 0; });
    if (pend.length) {
      $("dCandBox").hidden = false;
      $("dCand").innerHTML = pend.map(function (p) {
        return '<div class="flex" style="justify-content:space-between;border-bottom:1px solid #30363d;padding:6px 0"><span>[' + esc(p.kind) + "] " + esc(p.text) + '</span><span><button class="ghost" data-ok="' + esc(p.id) + '">确认入长期记忆</button> <button class="ghost" data-no="' + esc(p.id) + '">忽略</button></span></div>';
      }).join("");
      $("dCand").querySelectorAll("[data-ok]").forEach(function (b) { b.onclick = function () { api("/api/v2/memory", { method: "POST", body: { action: "confirm", id: b.dataset.ok } }).then(function () { openRun(S.runId); }); }; });
      $("dCand").querySelectorAll("[data-no]").forEach(function (b) { b.onclick = function () { api("/api/v2/memory", { method: "POST", body: { action: "reject", id: b.dataset.no } }).then(function () { openRun(S.runId); }); }; });
    } else { $("dCandBox").hidden = true; }
  }

  function renderSteps(steps) {
    if (!steps.length) { $("dSteps").innerHTML = '<span class="meta">运行中，等待首个节点…</span>'; return; }
    $("dSteps").innerHTML = steps.map(function (s) {
      var cls = s.status === "failed" ? "fail" : (s.status === "running" ? "run" : "");
      return '<div class="node ' + cls + '">' +
        '<div class="nhead"><b>' + esc(s.nodeId) + "</b><span class=\"tag\">" + esc(s.role) + "</span><span>" + esc(s.agentName) + "</span>" +
        '<span class="st s-' + esc(s.status) + '">' + esc(s.status) + "</span>" +
        (s.verdict ? '<span class="k">' + esc(s.verdict) + "</span>" : "") +
        '<span class="meta">' + (s.tokens || 0) + " tok · " + (s.ms || 0) + "ms</span></div>" +
        (s.error ? '<div class="err">' + esc(s.error) + "</div>" : "") +
        '<pre class="out">' + esc(String(s.output || "").slice(0, 900)) + "</pre></div>";
    }).join("");
  }

  function watch(id) {
    try {
      var es = new EventSource("/api/v2/runs/" + id + "/stream");
      S.es = es;
      es.addEventListener("node_done", function () { refresh(id); });
      es.addEventListener("node_start", function () { refresh(id); });
      es.addEventListener("run_status", function (e) { try { var d = JSON.parse(e.data); if (d.status) refresh(id); } catch (x) {} });
      es.addEventListener("done", function () { try { es.close(); } catch (x) {} S.es = null; refresh(id); loadRuns(); });
      es.addEventListener("error", function () { try { es.close(); } catch (x) {} S.es = null; setTimeout(function () { refresh(id); }, 800); });
    } catch (e) { setTimeout(function () { refresh(id); }, 1500); }
  }
  function refresh(id) {
    api("/api/v2/runs/" + id).then(function (r) { if (r && r.ok && S.runId === id) renderRun(r); });
  }

  $("btnCancel").onclick = function () { if (S.runId) api("/api/v2/runs/" + S.runId + "/cancel", { method: "POST" }).then(function () { refresh(S.runId); }); };
  $("btnRetry").onclick = function () { if (S.runId) api("/api/v2/runs/" + S.runId + "/retry", { method: "POST", body: { mock: $("mock").checked, landing: $("landing").checked } }).then(function (r) { if (r && r.ok) { openRun(r.runId); loadRuns(); } }); };

  /* ---------- 记忆 ---------- */
  function loadMemory() {
    var q = $("memQ").value.trim();
    api("/api/v2/memory" + (q ? "?q=" + encodeURIComponent(q) : "")).then(function (r) {
      if (!r || !r.ok) return;
      $("memTotal").textContent = "长期记忆 " + (r.total || 0) + " 条";
      $("pendCount").textContent = (r.pending || []).length;
      $("pendList").innerHTML = (r.pending || []).map(function (p) {
        return '<div class="flex" style="justify-content:space-between;border-bottom:1px solid #30363d;padding:5px 0"><span>[' + esc(p.kind) + "] " + esc(p.text) + '</span><span><button class="ghost" data-c="' + esc(p.id) + '">确认</button> <button class="ghost" data-r="' + esc(p.id) + '">忽略</button></span></div>';
      }).join("") || '<span class="meta">暂无候选</span>';
      $("pendList").querySelectorAll("[data-c]").forEach(function (b) { b.onclick = function () { api("/api/v2/memory", { method: "POST", body: { action: "confirm", id: b.dataset.c, scope: "project" } }).then(loadMemory); }; });
      $("pendList").querySelectorAll("[data-r]").forEach(function (b) { b.onclick = function () { api("/api/v2/memory", { method: "POST", body: { action: "reject", id: b.dataset.r } }).then(loadMemory); }; });
      var items = r.items || [];
      $("memList").innerHTML = items.length ? items.map(function (f) {
        return '<div style="border-bottom:1px solid #30363d;padding:5px 0"><span class="tag">' + esc(f.scope) + "/" + esc(f.kind) + "</span> " + esc(f.text) + ' <button class="ghost" data-d="' + esc(f.id) + '">删除</button></div>';
      }).join("") : (q ? "无命中" : "输入关键词后显示");
      $("memList").querySelectorAll("[data-d]").forEach(function (b) { b.onclick = function () { api("/api/v2/memory", { method: "POST", body: { action: "delete", id: b.dataset.d } }).then(loadMemory); }; });
      $("sessList").innerHTML = (r.sessions || []).map(function (s) { return '<div style="border-bottom:1px solid #30363d;padding:4px 0">' + esc(s.title) + ' <span class="meta">' + esc(String(s.at || "").slice(5, 19)) + "</span><br><span class=meta>" + esc(s.summary || "") + "</span></div>"; }).join("") || "—";
    });
  }
  $("memQ").onkeydown = function (e) { if (e.key === "Enter") loadMemory(); };
  $("memAdd").onclick = function () {
    var t = $("memText").value.trim();
    if (!t) return;
    api("/api/v2/memory", { method: "POST", body: { action: "add", text: t, scope: $("memScope").value, kind: $("memKind").value } }).then(function () { $("memText").value = ""; loadMemory(); });
  };

  /* ---------- 技能 ---------- */
  function loadSkills() {
    api("/api/v2/skills").then(function (r) {
      var list = (r && r.skills) || [];
      $("skillCount").textContent = list.length;
      $("skillBody").innerHTML = list.map(function (s) {
        return "<tr><td>" + esc(s.name) + "<br><span class=meta>" + esc(s.id) + "</span></td><td>" + esc(s.version) + "</td><td>" + esc((s.triggers || []).join("、")) + "</td><td>" + esc((s.tags || []).join("、")) + "</td><td>" + esc(s.uses) + " 次 / " + (s.successRate == null ? "—" : esc(s.successRate) + "%") + '</td><td><button class="ghost" data-v="' + esc(s.id) + '">看正文</button></td></tr>';
      }).join("") || '<tr><td colspan="6" class="meta">技能库为空：完成一次成功运行后，用下方「从运行固化技能」生成草案</td></tr>';
      $("skillBody").querySelectorAll("[data-v]").forEach(function (b) { b.onclick = function () { api("/api/v2/skills/" + encodeURIComponent(b.dataset.v)).then(function (x) { $("skillBodyView").textContent = (x && x.body) || "读取失败"; }); }; });
    });
  }
  $("solidBtn").onclick = function () {
    var id = $("solidRun").value.trim();
    if (!id) { $("solidMsg").textContent = "请填运行号"; return; }
    api("/api/v2/skills/from-run/" + id, { method: "POST", body: { name: $("solidName").value.trim() } }).then(function (r) {
      $("solidMsg").textContent = r && r.ok ? ("已生成技能：" + r.skill.id + "（" + r.skill.path + "）") : ((r && r.error) || "失败");
      loadSkills();
    });
  };

  /* ---------- Agent / 成本 ---------- */
  function loadAgentsTab() {
    api("/api/v2/agents").then(function (r) {
      var list = (r && r.agents) || [];
      $("agentBody").innerHTML = list.map(function (a) {
        return "<tr><td>" + esc(a.id) + "</td><td>" + esc(a.name) + "</td><td>" + esc(a.kind) + "</td><td>" + esc((a.caps || []).join("、")) + '</td><td><span class="st ' + (a.health.status === "ok" ? "s-done" : a.health.status === "down" ? "s-failed" : "s-queued") + '">' + esc(a.health.status) + '</span></td><td class="meta">' + esc(a.health.ok) + " 成 / " + esc(a.health.fail) + ' 败</td><td><button class="ghost" data-h="' + esc(a.id) + '">探活</button></td></tr>';
      }).join("");
      $("agentBody").querySelectorAll("[data-h]").forEach(function (b) {
        b.onclick = function () {
          b.disabled = true; b.textContent = "探测中";
          api("/api/v2/agents/" + b.dataset.h + "/health", { method: "POST" }).then(function (x) { b.disabled = false; b.textContent = "探活"; alert((x && (x.message || x.error)) || "完成"); loadAgentsTab(); });
        };
      });
    });
    api("/api/v2/dashboard").then(function (r) {
      if (!r || !r.ok) return;
      var rows = Object.keys(r.byTemplate || {}).map(function (k) { var v = r.byTemplate[k]; return "<tr><td>" + esc(k) + "</td><td>" + v.runs + "</td><td>" + v.tokens + "</td><td>" + v.fail + "</td></tr>"; }).join("");
      $("dash").innerHTML = "累计运行 " + r.total + " 次 · 累计 " + r.tokens + " token<table><thead><tr><th>模板</th><th>次数</th><th>tokens</th><th>失败</th></tr></thead><tbody>" + (rows || '<tr><td colspan=4 class=meta>暂无</td></tr>') + "</tbody></table>";
    });
    api("/api/v2/audit").then(function (r) {
      var jobs = (r && r.jobs) || [];
      $("audit").innerHTML = jobs.length ? jobs.map(function (j) { return '<div style="border-bottom:1px solid #30363d;padding:4px 0">' + esc(j.id || "") + " · " + esc(j.status || "") + " · " + esc(j.by || "") + " · " + ((j.changes || []).length) + " 个文件 · " + esc(String(j.at || "").slice(0, 19)) + "</div>"; }).join("") : "暂无落地记录";
    });
  }

  boot();
})();