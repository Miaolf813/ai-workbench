# tests/e2e_http.ps1 — v2 全接口端到端实测（真实登录态）
$ErrorActionPreference = "Stop"
$base = "http://127.0.0.1:8003"
$out  = @()
function Log($name, $ok, $detail) {
  $script:out += [pscustomobject]@{ name = $name; ok = [bool]$ok; detail = "$detail" }
  Write-Host ("[" + $(if ($ok) { "PASS" } else { "FAIL" }) + "] " + $name + " :: " + $detail)
}

$s = $null
# 1 登录
$r = Invoke-WebRequest -Uri "$base/api/auth/login" -Method POST -ContentType "application/json" -Body (@{username="admin";password="kTh4iebHn9Ga"} | ConvertTo-Json) -SessionVariable s -UseBasicParsing
$lj = $r.Content | ConvertFrom-Json
Log "登录 admin" ($lj.ok -eq $true) ("role=" + $lj.user.role + " id=" + $lj.user.id)
$H = @{ "Content-Type" = "application/json" }

function Get-J($path) { $x = Invoke-WebRequest -Uri "$base$path" -WebSession $s -UseBasicParsing -TimeoutSec 20; return ($x.Content | ConvertFrom-Json) }
function Post-J($path, $obj) { $x = Invoke-WebRequest -Uri "$base$path" -Method POST -WebSession $s -ContentType "application/json" -Body ($obj | ConvertTo-Json -Depth 6) -UseBasicParsing -TimeoutSec 30; return ($x.Content | ConvertFrom-Json) }

# 2 模板
$t = Get-J "/api/v2/templates"
Log "模板库读取" ($t.ok -and $t.templates.Count -ge 7) ("count=" + $t.templates.Count + " ids=" + ($t.templates.id -join ","))

# 3 Agent 注册表
$a = Get-J "/api/v2/agents"
Log "Agent 注册表" ($a.ok -and $a.agents.Count -ge 3) ("count=" + $a.agents.Count + " ids=" + ($a.agents.id -join ","))
$a0 = $a.agents[0].id

# 4 记忆：新增
$before = (Get-J "/api/v2/memory").total
$m1 = Post-J "/api/v2/memory" @{ action="add"; text="实测记忆项：财务链路必须包含软删站（振达永久保留）"; scope="project"; kind="rule" }
Log "记忆新增" ($m1.ok -and $m1.item.id) ("id=" + $m1.item.id)
# 5 记忆：检索
$m2 = Get-J ("/api/v2/memory?q=" + [uri]::EscapeDataString("财务 软删站"))
$hit = ($m2.items | Where-Object { $_.id -eq $m1.item.id }).Count
Log "记忆检索命中" ($hit -ge 1) ("items=" + $m2.items.Count + " 命中新增项=" + $hit)
# 6 记忆：删除
$m3 = Post-J "/api/v2/memory" @{ action="delete"; id=$m1.item.id }
$m4 = Get-J ("/api/v2/memory?q=" + [uri]::EscapeDataString("软删站"))
$still = ($m4.items | Where-Object { $_.id -eq $m1.item.id }).Count
Log "记忆删除生效" ($m3.ok -and $still -eq 0) ("删除后仍命中=" + $still)

# 7 技能库
$sk = Get-J "/api/v2/skills"
Log "技能库读取" ($sk.ok) ("count=" + $sk.skills.Count)

# 8 运行：模拟模式 dispatch
$run = Post-J "/api/v2/runs" @{ templateId="dispatch"; task="实测：为新能源运维公司写一份 AI 运维方案，要求可落地并给实施步骤"; agentIds=@($a0); mock=$true }
Log "创建运行" ($run.ok -and $run.runId) ("runId=" + $run.runId + " memory=" + $run.memory)
$rid = $run.runId
$deadline = (Get-Date).AddSeconds(40)
$detail = $null
do {
  Start-Sleep -Milliseconds 800
  $detail = Get-J "/api/v2/runs/$rid"
} while ($detail.run.status -notin @("done","failed","cancelled") -and (Get-Date) -lt $deadline)
Log "运行完成" ($detail.run.status -eq "done") ("status=" + $detail.run.status + " verdict=" + $detail.run.verdict + " steps=" + $detail.steps.Count + " tokens=" + $detail.run.usage.tokens + " err=" + $detail.run.error)
Log "验收闸门 PASS" ($detail.run.verdict -eq "PASS") ("verdict=" + $detail.run.verdict)
Log "步骤落盘可复盘" ($detail.steps.Count -ge 3) ("steps=" + ($detail.steps | ForEach-Object { $_.nodeId + ":" + $_.status }) -join " | ")
Log "上下文包在位" ($null -ne $detail.ctx -and $detail.ctx.budget.used -gt 0) ("used=" + $detail.ctx.budget.used + " facts=" + $detail.ctx.facts.Count)

# 9 追踪
$tr = Get-J "/api/v2/trace/$rid"
Log "追踪事件" ($tr.ok -and $tr.events.Count -ge 3) ("events=" + $tr.events.Count)

# 10 记忆候选（运行回写）
$pend = (Get-J "/api/v2/memory").pending
Log "记忆回写候选" ($pend.Count -ge 1) ("pending=" + $pend.Count)
if ($pend.Count -ge 1) {
  $cf = Post-J "/api/v2/memory" @{ action="confirm"; id=$pend[0].id; scope="project" }
  $script:factId = $cf.item.id
  Log "候选确认入长期记忆" ($cf.ok -and $cf.item.id) ("text=" + $cf.item.text)
}

# 11 其余模板
$tplOk = @()
foreach ($tid in @("parallel","ensemble","pipeline","review","router","plan-first")) {
  $rr = Post-J "/api/v2/runs" @{ templateId=$tid; task="实测模板 $tid 是否跑通"; agentIds=@($a0); mock=$true }
  $d = $null; $dl = (Get-Date).AddSeconds(30)
  do { Start-Sleep -Milliseconds 700; $d = Get-J "/api/v2/runs/$($rr.runId)" } while ($d.run.status -notin @("done","failed","cancelled") -and (Get-Date) -lt $dl)
  $tplOk += ($tid + "=" + $d.run.status + "/" + $d.steps.Count + "步")
  Log ("模板跑通 " + $tid) ($d.run.status -eq "done" -and $d.steps.Count -ge 1) ("status=" + $d.run.status + " steps=" + $d.steps.Count + " err=" + $d.run.error)
}

# 12 取消（用带延迟的模拟运行，200ms 后取消）
$cr = Post-J "/api/v2/runs" @{ templateId="pipeline"; task="取消语义实测"; agentIds=@($a0); mock=$true; mockDelay=1500 }
Start-Sleep -Milliseconds 200
$cc = Post-J "/api/v2/runs/$($cr.runId)/cancel" @{}
Start-Sleep -Milliseconds 300
$cd = Get-J "/api/v2/runs/$($cr.runId)"
Log "取消语义" ($cc.ok -and $cd.run.status -eq "cancelled") ("status=" + $cd.run.status)

# 13 重跑
$rr2 = Post-J "/api/v2/runs/$rid/retry" @{ mock=$true }
Log "重跑" ($rr2.ok -and $rr2.runId) ("newRun=" + $rr2.runId + " from=" + $rr2.retriedFrom)

# 14 从运行固化技能
$sn = Post-J "/api/v2/skills/from-run/$rid" @{ name="实测固化技能" }
Log "固化技能" ($sn.ok -and $sn.skill.id) ("id=" + $sn.skill.id)

# 15 成本看板 / 审计
$db = Get-J "/api/v2/dashboard"
Log "成本看板" ($db.ok -and $db.total -ge 1) ("runs=" + $db.total + " tokens=" + $db.tokens)
$au = Get-J "/api/v2/audit"
Log "审计流" ($au.ok) ("jobs=" + $au.jobs.Count)

# 16 旧链路不回归（带登录态，逐页校验真实页面标识而非登录页重定向）
$pageExpect = @{
  "/collab.html"      = "协同"
  "/index.html"       = "AI 工作台"
  "/integrate.html"   = "集成中心"
  "/deploy.html"      = "落地执行"
  "/ui/console.html"  = "控制台"
}
foreach ($p in $pageExpect.Keys) {
  $x = Invoke-WebRequest -Uri "$base$p" -WebSession $s -UseBasicParsing -TimeoutSec 10
  $hit = ($x.Content -match [regex]::Escape($pageExpect[$p])) -and ($x.RawContentLength -ne 8004)
  Log ("旧页面可用 " + $p) ($x.StatusCode -eq 200 -and $hit) ("status=" + $x.StatusCode + " bytes=" + $x.RawContentLength)
}
$x2 = Invoke-WebRequest -Uri "$base/login.html" -UseBasicParsing -TimeoutSec 10
Log "登录页可用 /login.html" ($x2.StatusCode -eq 200 -and $x2.Content -match "登录") ("bytes=" + $x2.RawContentLength)
# 17 旧协同接口（SSE）可用性：只验证返回 200 且首事件到达
try {
  $body = @{ mode="parallel"; task="旧链路连通性检测"; agents=@(@{id="a1";name="测试AI";provider=$a0}); mock=$true } | ConvertTo-Json -Depth 5
  $resp = Invoke-WebRequest -Uri "$base/api/collab" -Method POST -WebSession $s -ContentType "application/json" -Body $body -UseBasicParsing -TimeoutSec 15
  Log "旧协同接口 SSE" ($resp.StatusCode -eq 200 -and $resp.Content -match "event: start") ("bytes=" + $resp.Content.Length)
} catch { Log "旧协同接口 SSE" $false ($_.Exception.Message) }

# 18 造数清理（清空候选 + 删除实测确认的长期记忆，测试零残留）
$left = 0
foreach ($p in ((Get-J "/api/v2/memory").pending)) { Post-J "/api/v2/memory" @{ action="reject"; id=$p.id } | Out-Null; $left++ }
if ($script:factId) {
  $dl = Post-J "/api/v2/memory" @{ action="delete"; id=$script:factId }
  Log "造数清理 长期记忆" ($dl.ok -eq $true) ("deleted=" + $script:factId + " 候选rejected=" + $left)
}
$rest = (Get-J "/api/v2/memory").pending
Log "候选已清空" ($rest.Count -eq 0) ("pending=" + $rest.Count)

$fail = ($out | Where-Object { -not $_.ok }).Count
Write-Host ("`n[E2E] 合计 " + $out.Count + " 项，通过 " + ($out.Count - $fail) + "，失败 " + $fail)
$out | ConvertTo-Json -Depth 4 | Set-Content -Path "C:\Users\Administrator\WorkBuddy\2026-12-18-00-43-21\ai-workbench\data\backups\e2e_http_result.json" -Encoding UTF8
if ($fail -gt 0) { exit 1 }