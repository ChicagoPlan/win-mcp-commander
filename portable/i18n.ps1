# Win_MCP_Commander UI language (English default, Korean supported). Setting: "language": "en" | "ko" in commander.config.json
$script:LangCfg = if ($env:COMMANDER_CONFIG) { $env:COMMANDER_CONFIG } else { Join-Path $here 'commander.config.json' }
$script:S = @{
  en = @{
    deny_title = 'Win_MCP_Commander - Blocked folders'
    deny_intro = "Checked folders (and everything below them) cannot be accessed by Claude.`nGray folders are protected by default and cannot be unchecked. Changes apply immediately after saving."
    locked = '(protected by default)'; btn_save = 'Save'; btn_close = 'Close'; unreadable = '(cannot open)'
    no_config = 'Config file not found. Run local_install.bat first.'
    cant_locked = 'Default-protected folders cannot be unchecked.'
    cant_parent = 'A parent folder is blocked, so this folder cannot be unblocked alone. Uncheck the parent first.'
    saved = 'Saved ({0} blocked folders). Applied immediately.'; save_failed = 'Save failed: {0}'
    menu_deny = 'Blocked folders...'; menu_update = 'Check for updates'; menu_log = 'Open log folder'; menu_lang = 'Language'; menu_exit = 'Quit tray icon'
    menu_remote = 'Remote desktop'; remote_none = '(no devices)'; remote_err = 'List file error'
    no_node = 'node.exe not found.'; upd_title = 'Win_MCP_Commander update'; upd_fail = 'Check failed: {0}'
  }
  ko = @{
    deny_title = 'Win_MCP_Commander - 금지 폴더 선택'
    deny_intro = "체크한 폴더는 Claude가 접근할 수 없습니다 (하위 폴더 전부 포함).`n회색 폴더는 기본 보호라서 해제할 수 없습니다. 저장 후 바로 적용됩니다."
    locked = '(기본 보호)'; btn_save = '저장'; btn_close = '닫기'; unreadable = '(열 수 없음)'
    no_config = '설정 파일이 없습니다. 먼저 local_install.bat 를 실행하세요.'
    cant_locked = '기본 보호 폴더는 해제할 수 없습니다.'
    cant_parent = '상위 폴더가 금지라서 이 폴더만 풀 수 없습니다. 상위 폴더를 먼저 해제하세요.'
    saved = '저장했습니다 (금지 폴더 {0}개). 바로 적용됩니다.'; save_failed = '저장 실패: {0}'
    menu_deny = '금지 폴더 설정...'; menu_update = '업데이트 확인'; menu_log = '로그 폴더 열기'; menu_lang = '언어 / Language'; menu_exit = '트레이 종료'
    menu_remote = '원격접속'; remote_none = '(기기 없음)'; remote_err = '목록 파일 오류'
    no_node = 'node.exe 를 찾을 수 없습니다.'; upd_title = 'Win_MCP_Commander 업데이트'; upd_fail = '확인 실패: {0}'
  }
}
function Get-Lang { try { $l = (Get-Content -LiteralPath $script:LangCfg -Raw -Encoding UTF8 | ConvertFrom-Json).language; if ($l -eq 'ko') { return 'ko' } } catch {}; return 'en' }
function Set-Lang([string]$l) {
  $j = Get-Content -LiteralPath $script:LangCfg -Raw -Encoding UTF8 | ConvertFrom-Json
  $j | Add-Member -NotePropertyName language -NotePropertyValue $l -Force
  $tmp = "$($script:LangCfg).tmp"; [System.IO.File]::WriteAllText($tmp, ($j | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $script:LangCfg -Force
}
function T([string]$k) { $l = Get-Lang; if ($script:S[$l].ContainsKey($k)) { return $script:S[$l][$k] } else { return $script:S['en'][$k] } }
