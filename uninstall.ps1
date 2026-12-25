# Antigravity Context Ring Uninstaller
param(
    [string]$CustomTargetDir = $env:AGY_TEST_TARGET_DIR,
    [string]$CustomConfigFile = $env:AGY_TEST_CONFIG_FILE
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$homeDir = [System.Environment]::GetFolderPath('UserProfile')
$targetDir = if ($CustomTargetDir) { $CustomTargetDir } else { Join-Path $homeDir ".gemini\config\plugins\antigravity-context-ring" }
$configFile = if ($CustomConfigFile) { $CustomConfigFile } elseif ($CustomTargetDir) { Join-Path $CustomTargetDir "sandbox_config.json" } else { Join-Path $homeDir ".gemini\config\config.json" }
$markerFile = Join-Path $targetDir ".shortcut-cdp-marker.json"

function Write-Utf8NoBomAtomic {
    param(
        [string]$Path,
        [string]$Content
    )
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $tmpPath = "$Path.$PID.$(Get-Random).tmp"
    try {
        [System.IO.File]::WriteAllText($tmpPath, $Content, $utf8NoBom)
        Move-Item -LiteralPath $tmpPath -Destination $Path -Force
    } catch {
        if (Test-Path -LiteralPath $tmpPath) {
            Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue
        }
        [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
    }
}

# 提前读取安装器写入的快捷方式标记，避免删除插件目录后丢失记录
$markedShortcuts = @()
if (-not $CustomTargetDir -and (Test-Path -LiteralPath $markerFile)) {
    try {
        $markerObj = (Get-Content -LiteralPath $markerFile -Raw -Encoding UTF8) | ConvertFrom-Json -ErrorAction Stop
        $markedShortcuts = @($markerObj.patchedShortcuts | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })
    } catch {
        $markedShortcuts = @()
    }
}

Write-Host "==========================================" -ForegroundColor Cyan
Write-Host "   Antigravity Context Ring Uninstaller   " -ForegroundColor Cyan
Write-Host "==========================================" -ForegroundColor Cyan

# 1. 禁用配置 (必须在杀进程前执行，即使插件是通过 opt-out 默认启用也写入 enabled: false，防止 restart_policy: always 拉起锁定目录)
if (Test-Path -LiteralPath $configFile) {
    Write-Host "[1/3] Updating plugin configuration to disabled..." -ForegroundColor Yellow
    try {
        $raw = Get-Content -LiteralPath $configFile -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($raw)) {
            $config = [PSCustomObject]@{ plugins = [PSCustomObject]@{} }
        } else {
            $config = $raw | ConvertFrom-Json -ErrorAction Stop
        }
        if ($null -eq $config -or $config.GetType().Name -ne 'PSCustomObject') {
            throw "config.json must be a JSON object"
        }
        if (-not $config.PSObject.Properties['plugins']) {
            $config | Add-Member -NotePropertyName 'plugins' -NotePropertyValue ([PSCustomObject]@{})
        } elseif ($null -eq $config.plugins) {
            $config.plugins = [PSCustomObject]@{}
        } elseif ($config.plugins.GetType().Name -ne 'PSCustomObject') {
            throw "plugins must be a JSON object"
        }

        if (-not $config.plugins.PSObject.Properties['antigravity-context-ring'] -or $null -eq $config.plugins.'antigravity-context-ring') {
            if ($config.plugins.PSObject.Properties['antigravity-context-ring']) {
                $config.plugins.'antigravity-context-ring' = [PSCustomObject]@{ enabled = $false }
            } else {
                $config.plugins | Add-Member -NotePropertyName 'antigravity-context-ring' -NotePropertyValue ([PSCustomObject]@{ enabled = $false })
            }
        } else {
            $pluginNode = $config.plugins.'antigravity-context-ring'
            if ($pluginNode.GetType().Name -eq 'PSCustomObject') {
                if ($pluginNode.PSObject.Properties['enabled']) {
                    $pluginNode.enabled = $false
                } else {
                    $pluginNode | Add-Member -NotePropertyName 'enabled' -NotePropertyValue $false
                }
            } else {
                throw "plugins.antigravity-context-ring must be a JSON object"
            }
        }
        $jsonContent = $config | ConvertTo-Json -Depth 20
        Write-Utf8NoBomAtomic -Path $configFile -Content $jsonContent
    } catch {
        Write-Warning "Skipped updating config.json due to error."
    }
}

# 2. 精准终止正在运行的 Sidecar 守护进程（严格白名单，绝不误杀 Antigravity GUI）
Write-Host "[2/3] Terminating running Sidecar daemon..." -ForegroundColor Yellow
function Stop-SidecarProcesses {
    try {
        Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'Antigravity.exe'" -ErrorAction SilentlyContinue | Where-Object {
            $cmd = [string]$_.CommandLine
            if ([string]::IsNullOrWhiteSpace($cmd)) { return $false }
            if (-not [string]::IsNullOrWhiteSpace($CustomTargetDir)) {
                $normCmd = $cmd.Replace('\', '/').ToLower()
                $normTarget = $CustomTargetDir.Trim().Replace('\', '/').ToLower()
                if ($normCmd.IndexOf($normTarget) -lt 0) { return $false }
            } elseif ($cmd.Replace('\', '/').ToLower().IndexOf('clean_test_sandbox') -ge 0) {
                return $false
            }
            $isNodeProc = ([string]$_.Name -ieq 'node.exe')
            $hasFlag = ($cmd -match '(?:^|\s)--sidecar=antigravity-context-ring(?:\s|$)')
            $hasMainBoundary = ($cmd -match '(?:^|[\s"''\\/])main\.mjs(?:$|[\s"''])')
            $hasExactRingPath = ($cmd -match '(?:^|[\s"''])[^"'']*antigravity-context-ring[\\/]sidecars[\\/]ring[\\/]main\.mjs(?:$|[\s"''])')
            $hasElectronAsNode = ($cmd -match 'electron_run_as_node|sidecar_sdk|register_loader\.js')
            (($hasFlag -and $hasMainBoundary) -or ($hasExactRingPath -and ($isNodeProc -or $hasElectronAsNode))) -and ($_.ProcessId -ne $PID)
        } | ForEach-Object {
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        }
    } catch {}
}
Stop-SidecarProcesses
Start-Sleep -Milliseconds 600

# 3. 移除插件文件（带句柄释放重试；使用 -LiteralPath 避免通配符展开，等价于 Test-Path $targetDir 残留检查）
Write-Host "[3/3] Cleaning up plugin files..." -ForegroundColor Yellow
if (Test-Path -LiteralPath $targetDir) {
    for ($i = 0; $i -lt 5; $i++) {
        try {
            Remove-Item -LiteralPath $targetDir -Recurse -Force -ErrorAction Stop
            if (-not (Test-Path -LiteralPath $targetDir)) { break }
        } catch {
            if ($i -lt 4) {
                Stop-SidecarProcesses
                Start-Sleep -Milliseconds 500
            }
        }
    }
}
if (Test-Path -LiteralPath $targetDir) {
    Write-Warning "Plugin directory still exists after cleanup retries: $targetDir"
    exit 1
}

# 4. 非测试模式下，仅还原由安装器标记过的快捷方式中的 --remote-debugging-port=0（保留用户原有配置）
if (-not $CustomTargetDir -and $markedShortcuts.Count -gt 0) {
    try {
        $wshShell = New-Object -ComObject WScript.Shell
        foreach ($scPath in $markedShortcuts) {
            if (Test-Path -LiteralPath $scPath) {
                try {
                    $sc = $wshShell.CreateShortcut($scPath)
                    $argsStr = [string]$sc.Arguments
                    if ($argsStr -match '--remote-debugging-port=0') {
                        $sc.Arguments = (($argsStr -replace '(?:^|\s)--remote-debugging-port=0(?=\s|$)', ' ') -replace '\s{2,}', ' ').Trim()
                        $sc.Save()
                        Write-Host "[CDP] Restored installer-patched Windows shortcut: $scPath" -ForegroundColor Cyan
                    }
                } catch {}
            }
        }
    } catch {}
}

Write-Host "------------------------------------------" -ForegroundColor Green
Write-Host "[SUCCESS] Plugin uninstalled successfully!" -ForegroundColor Green
Write-Host "Note: Restart Antigravity to restore clean default UI." -ForegroundColor Cyan
Write-Host "------------------------------------------" -ForegroundColor Green
