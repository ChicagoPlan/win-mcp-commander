# remote_guard.ps1 — 원격 종료 정책(모든 기기 공통, 2026-12-01 보스 결정). 윈커맨드 설치 묶음에 포함(2026-12-05).
# 원격(mstsc)이 끊기면 작업 스케줄러(chplan_remote_guard)가 이 스크립트를 실행한다.
#  1) 세션을 PC 본체 화면(console)으로 돌려놓는다 → 화면이 살아 있어 Inventor 등이 흰 화면이 되지 않는다.
#  2) 곧바로 화면보호기(빈 화면)를 띄운다 → 본체 모니터에 작업 화면이 보이지 않는다.
#  3) 본체에서 키보드·마우스로 화면보호기를 끄면 즉시 윈도우 잠금 → 윈도우 비밀번호가 있어야 들어간다.
#  4) 그 사이 보스가 다시 원격 접속하면 화면보호기만 닫고 잠그지 않는다(원격 접속을 방해하지 않음).
# 로그: C:\AI\chplan_remote_guard\remote_guard.log
$ErrorActionPreference = 'Continue'
$dir = 'C:\AI\chplan_remote_guard'
$log = Join-Path $dir 'remote_guard.log'
function Log($m) { try { Add-Content -LiteralPath $log -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + ' ' + $m) -Encoding UTF8 } catch { } }
Add-Type -AssemblyName System.Windows.Forms
$isRemote = { [System.Windows.Forms.SystemInformation]::TerminalServerSession }

Start-Sleep -Seconds 2   # 끊김 처리가 끝날 때까지 잠깐 기다림
$sid = (Get-Process -Id $PID).SessionId
Log ("disconnect detected, session " + $sid)

# 1) 본체 화면으로 돌려놓기
$out = & tscon.exe $sid /dest:console 2>&1 | Out-String
Log ("tscon -> console: " + $out.Trim())
Start-Sleep -Milliseconds 800
if (& $isRemote) { Log 'still remote after tscon, stop (no screensaver)'; exit 0 }

# 2) 화면보호기(빈 화면)
$scr = Join-Path $env:WINDIR 'System32\scrnsave.scr'
$p = Start-Process -FilePath $scr -ArgumentList '/s' -PassThru
Log ("screensaver started pid " + $p.Id)

# 3)/4) 감시: 원격 재접속이면 화면보호기만 닫음, 본체 입력으로 꺼지면 잠금
while ($true) {
  Start-Sleep -Milliseconds 500
  if (& $isRemote) {
    try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch { }
    Log 'remote reconnected -> screensaver closed, no lock'
    break
  }
  if ($p.HasExited) {
    rundll32.exe user32.dll,LockWorkStation
    Log 'screensaver dismissed at console -> locked'
    break
  }
}
