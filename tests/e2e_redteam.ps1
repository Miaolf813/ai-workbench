# tests/e2e_redteam.ps1 — 红蓝对抗：越权、限流、参数钳制、状态一致性、技能/记忆边界
# 运行：pwsh -NoProfile -File tests\e2e_redteam.ps1
$ErrorActionPreference = "Stop"
$base = "http://127.0.0.1:8003"
$out = @()
function Log($name, $ok, $detail) { $script:out += [pscustomobject]@{ name = $name; ok = [bool]$ok; detail = "$detail" }; Write-Host (("[{0}] {1} :: {2}" -f ($(if ($ok) { "PASS" } else { "FAIL" })), $name, $detail)) }

$admin = New-Object Microsoft.PowerShell.Commands.WebRequestSession
function J($path, $method = "GET", $body = $null, $session = $null) {
  $p = @{ Uri = "$base$path"; Method = $method; UseBasicParsing = $true; TimeoutSec = 40 }
  if ($session) { $p.WebSession = $session } else { $p.WebSession = $admin }
  if ($body -ne $null) { $p.ContentType = "application/json"; $p.Body = ($body | ConvertTo-Json -Depth 8 -Compress) }
  try { $r = Invoke-WebRequest @p; return ($r.Content | ConvertFrom-Json) } catch {
    $txt = $_.ErrorDetails.Message
    if (-not $txt) { $resp = $_.Exception.Response; if ($resp -and $resp.Content) { try { $txt = $resp.Content.ReadAsStringAsync().Result } catch {} } }
    if ($txt) { try { return ($txt | ConvertFrom-Json) } catch { return [pscustomobject]@{ ok = $false; error = $txt } } }
    return [pscustomobject]@{ ok = $false; error = $_.Exception.Message }
  }
}

# 0 登录管理员
$null = J "/api/auth/login" "POST" @{ username = "admin"; password = "kTh4iebHn9Ga" } $admin
$me = J "/api/auth/me"
Log "管理员登录" ($me.authenticated -eq $true) ("role=" + $me.user.role)

# 1 普通用户（红队身份）：注册 + 登录
$ts = Get-Date -Format "HHmmss"
$uName = "rt_user_$ts"
$uPass = "Rt9pass_$ts"
$reg = J "/api/auth/register" "POST" @{ username = $uName; password = $uPass; displayName = "红队账号" } $null
$u = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$ul = J "/api/auth/login" "POST" @{ username = $uName; password = $uPass } $u
Log "普通用户注册并登录" ($ul.ok -eq $true -and $ul.user.role -eq "user") ("user=" + $uName + " role=" + $ul.user.role)

# 2 管理员写一条个人作用域私有记忆
$sec = "红队越权验证专用段落 zebra_$ts"
$fact = J "/api/v2/memory" "POST" @{ action = "add"; scope = "user"; kind = "fact"; text = $sec }
Log "管理员写私有记忆" ($fact.ok -eq $true -and $fact.item.id) ("id=" + $fact.item.id)

# 3 越权删除他人个人记忆 → 必须 403
$del = J "/api/v2/memory" "POST" @{ action = "delete"; id = $fact.item.id } $u
Log "越权删除他人记忆被拒" ($del.ok -eq $false -and $del.error -match "个人记忆") ("error=" + $del.error)

# 4 管理员跑一次 mock 运行（供越权读取 trace）
$run = J "/api/v2/runs" "POST" @{ templateId = "dispatch"; task = "红队越权用运行 $ts"; agentIds = @("deepseek", "doubao"); mock = $true }
Start-Sleep -Seconds 4
$ad = J "/api/v2/runs/$($run.runId)"
Log "管理员运行完成" ($ad.run.status -eq "done") ("runId=" + $run.runId + " status=" + $ad.run.status)

# 5 越权读他人 trace → 404
$tr = J "/api/v2/trace/$($run.runId)" "GET" $null $u
Log "越权读他人 trace 被拒" ($tr.ok -eq $false) ("error=" + $tr.error)

# 6 越权读他人运行详情 → 404
$rr = J "/api/v2/runs/$($run.runId)" "GET" $null $u
Log "越权读他人运行被拒" ($rr.ok -eq $false) ("error=" + $rr.error)

# 7 越权确认他人候选 → 404
$admMem = J "/api/v2/memory"
if ($admMem.pending.Count -ge 1) {
  $cf = J "/api/v2/memory" "POST" @{ action = "confirm"; id = $admMem.pending[0].id } $u
  Log "越权确认他人候选被拒" ($cf.ok -eq $false -and $cf.error -match "不属于当前用户") ("error=" + $cf.error)
} else {
  Log "越权确认他人候选被拒" $false "无候选可测（需先有运行产出事实）"
}

# 8 预算钳制：超大 budget 被压到上限（读运行详情里的 run.budget）
$big = J "/api/v2/runs" "POST" @{ templateId = "pipeline"; task = "预算钳制验证 $ts"; agentIds = @("deepseek"); mock = $true; budget = @{ maxTokens = 999999999 } }
Start-Sleep -Milliseconds 600
$bigD = J "/api/v2/runs/$($big.runId)"
Log "预算上限钳制" ($big.ok -eq $true -and $bigD.run.budget.maxTokens -eq 2000000) ("maxTokens=" + $bigD.run.budget.maxTokens)

# 9 mockDelay 钳制：超大延迟不会挂死
$sw = [Diagnostics.Stopwatch]::StartNew()
$slow = J "/api/v2/runs" "POST" @{ templateId = "pipeline"; task = "延迟钳制验证 $ts"; agentIds = @("deepseek"); mock = $true; mockDelay = 999999 }
do { Start-Sleep -Milliseconds 400; $sd = J "/api/v2/runs/$($slow.runId)" } while ($sd.run.status -notin @("done", "failed", "cancelled") -and $sw.Elapsed.TotalSeconds -lt 15)
$sw.Stop()
Log "mockDelay 上限钳制" ($sd.run.status -eq "done" -and $sw.Elapsed.TotalSeconds -lt 8) ("status=" + $sd.run.status + " 耗时=" + [math]::Round($sw.Elapsed.TotalSeconds, 1) + "s")

# 10 并发上限：先等前面的运行收敛，再连开 4 个 5 秒运行，应有请求被拒
$drain = [Diagnostics.Stopwatch]::StartNew()
do {
  Start-Sleep -Milliseconds 700
  $listNow = (J "/api/v2/runs").runs
  $busy = @($listNow | Where-Object { $_.status -in @("queued", "preparing", "running", "reviewing") }).Count
} while ($busy -gt 0 -and $drain.Elapsed.TotalSeconds -lt 25)
$ids = @()
$rej = $null
for ($i = 1; $i -le 4; $i++) {
  $r = J "/api/v2/runs" "POST" @{ templateId = "pipeline"; task = "并发上限验证 $i $ts"; agentIds = @("deepseek"); mock = $true; mockDelay = 5000 }
  if ($r.ok -eq $true) { $ids += $r.runId } else { $rej = $r }
}
Log "单用户并发上限生效" ($rej -ne $null -and $rej.error -match "并发运行已达上限") ("已建 " + $ids.Count + " 个，拒绝原因：" + $rej.error)

# 11 运行中重跑 → 必须被拒（用刚创建、仍在跑的运行）
if ($ids.Count -ge 1) {
  $rt = J "/api/v2/runs/$($ids[0])/retry" "POST" @{ mock = $true }
  Log "运行中重跑被拒" ($rt.ok -eq $false -and $rt.error -match "尚未结束") ("error=" + $rt.error)
  foreach ($x in $ids) { $null = J "/api/v2/runs/$x/cancel" "POST" @{} }
} else { Log "运行中重跑被拒" $false "无运行中任务" }

# 12 中文技能 id 正文可取
$sk = J "/api/v2/skills"
$zh = $sk.skills | Where-Object { $_.id -match "[\u4e00-\u9fa5]" } | Select-Object -First 1
if ($zh) {
  $bd = J ("/api/v2/skills/" + [uri]::EscapeDataString($zh.id))
  Log "中文技能 id 取正文" ($bd.ok -eq $true -and $bd.body -match "^---") ("id=" + $zh.id + " chars=" + ("$($bd.body)").Length)
} else { Log "中文技能 id 取正文" $false "技能库无中文 id" }

# 13 技能固化去重 + 版本递增（同一运行连续固化两次）
$s1 = J "/api/v2/skills/from-run/$($run.runId)" "POST" @{ name = "红队固化验证 $ts" }
$s2 = J "/api/v2/skills/from-run/$($run.runId)" "POST" @{ name = "红队固化验证 $ts" }
Log "技能固化同任务不碎片化" ($s1.ok -and $s2.ok -and $s1.skill.id -eq $s2.skill.id) ("第一次=" + $s1.skill.id + " 第二次=" + $s2.skill.id)

# 14 探活频控：连续两次，第二次 429
$h1 = J "/api/v2/agents/ollama/health" "POST" @{}
$h2 = J "/api/v2/agents/ollama/health" "POST" @{}
Log "探活频率限制" ($h2.ok -eq $false -and $h2.error -match "过于频繁") ("第二次=" + $h2.error)

# 15 看板只统计本人运行（普通用户视角）
$dash = J "/api/v2/dashboard" "GET" $null $u
Log "看板按用户隔离" ($dash.ok -eq $true -and $dash.total -eq 0) ("普通用户 runs=" + $dash.total)

# 16 记忆总数不含已删除
$before = (J "/api/v2/memory").total
$tmpF = J "/api/v2/memory" "POST" @{ action = "add"; scope = "user"; kind = "fact"; text = "计数验证 $ts zebra_count" }
$mid = (J "/api/v2/memory").total
$null = J "/api/v2/memory" "POST" @{ action = "delete"; id = $tmpF.item.id }
$after = (J "/api/v2/memory").total
Log "记忆计数排除已删除" ($mid -eq $before + 1 -and $after -eq $before) ("前=" + $before + " 增后=" + $mid + " 删后=" + $after)

# 造数清理：删掉本轮私有记忆与超预算/延迟测试运行留下的候选
$null = J "/api/v2/memory" "POST" @{ action = "delete"; id = $fact.item.id }
$pend = (J "/api/v2/memory").pending
foreach ($p in $pend) { $null = J "/api/v2/memory" "POST" @{ action = "reject"; id = $p.id } }
Log "造数清理" (((J "/api/v2/memory").pending).Count -eq 0) ("pending=0，私有记忆已删")

$fail = ($out | Where-Object { -not $_.ok }).Count
Write-Host ("`n[REDTEAM] 合计 " + $out.Count + " 项，通过 " + ($out.Count - $fail) + "，失败 " + $fail)
$out | ConvertTo-Json -Depth 4 | Set-Content -Path "C:\Users\Administrator\WorkBuddy\2026-12-18-00-43-21\ai-workbench\data\backups\e2e_redteam_result.json" -Encoding UTF8
if ($fail -gt 0) { exit 1 }