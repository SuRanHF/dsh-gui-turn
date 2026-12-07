# 用法:  .\curl.ps1 "你的问题"
param([string]$Prompt = "ping")

$home_ = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$endpoint = Join-Path $home_ 'gui-turn.endpoint.json'
if (-not (Test-Path $endpoint)) { Write-Error "未找到 $endpoint，桌面端装好 dsh-gui-turn 了吗？"; exit 1 }

$ep = Get-Content $endpoint -Raw | ConvertFrom-Json
$origin = $ep.origin.TrimEnd('/')
$headers = @{}
if ($ep.token) { $headers['Authorization'] = "Bearer $($ep.token)" }
$body = @{ prompt = $Prompt; timeoutMs = 120000 } | ConvertTo-Json -Compress

$r = Invoke-RestMethod -Uri "$origin/gui-turn/turn" -Method POST -Headers $headers -ContentType 'application/json' -Body $body -TimeoutSec 600
if (-not $r.ok) { Write-Error ($r.error | ConvertTo-Json -Compress); exit 1 }
Write-Output ('session: ' + $r.value.sessionId)
Write-Output ('reason : ' + $r.value.reason)
Write-Output '---'
Write-Output $r.value.finalText
