param(
    [string]$CustomTargetDir = $env:AGY_TEST_TARGET_DIR,
    [string]$CustomConfigFile = $env:AGY_TEST_CONFIG_FILE
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$scriptDir = $PSScriptRoot
$homeDir = [System.Environment]::GetFolderPath('UserProfile')
$pluginsDir = Join-Path $homeDir ".gemini\config\plugins"
$targetDir = if ($CustomTargetDir) { $CustomTargetDir } else { Join-Path $pluginsDir "antigravity-context-ring" }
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

function Read-ValidatedConfig {
    param([string]$Path)
    if (Test-Path -LiteralPath $Path) {
        $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($raw)) {
            $cfg = [PSCustomObject]@{ plugins = [PSCustomObject]@{} }
        } else {
            try {
                $cfg = $raw | ConvertFrom-Json -ErrorAction Stop
            } catch {
                throw "config.json is not valid JSON. The original file was not modified; please repair it and run the installer again. Path: $Path"
            }
            if ($null -eq $cfg -or $cfg.GetType().Name -ne 'PSCustomObject') {
                throw "config.json must contain a JSON object. The original file was not modified. Path: $Path"
            }
        }
    } else {
        $cfg = [PSCustomObject]@{ plugins = [PSCustomObject]@{} }
    }

    if (-not $cfg.PSObject.Properties['plugins']) {
        $cfg | Add-Member -NotePropertyName 'plugins' -NotePropertyValue ([PSCustomObject]@{})
    } elseif ($null -eq $cfg.plugins) {
        $cfg.plugins = [PSCustomObject]@{}
    } elseif ($cfg.plugins.GetType().Name -ne 'PSCustomObject') {
        throw "config.json field 'plugins' must be a JSON object. The original file was not modified. Path: $Path"
    }

    $pluginProp = $cfg.plugins.PSObject.Properties['antigravity-context-ring']
    if (-not $pluginProp) {
        $cfg.plugins | Add-Member -NotePropertyName 'antigravity-context-ring' -NotePropertyValue ([PSCustomObject]@{ enabled = $true })
    } elseif ($null -eq $cfg.plugins.'antigravity-context-ring') {
        $cfg.plugins.'antigravity-context-ring' = [PSCustomObject]@{ enabled = $true }
    } else {
        $pluginNode = $cfg.plugins.'antigravity-context-ring'
        if ($pluginNode.GetType().Name -ne 'PSCustomObject') {
            throw "config.json field 'plugins.antigravity-context-ring' must be a JSON object. The original file was not modified. Path: $Path"
        }
        # Windows PowerShell 5.1 对 [PSCustomObject]@{} 直接赋新属性会报错，必须 Add-Member。
        if ($pluginNode.PSObject.Properties['enabled']) {
            $pluginNode.enabled = $true
        } else {
            $pluginNode | Add-Member -NotePropertyName 'enabled' -NotePropertyValue $true
        }
    }
    return $cfg
}

function Test-IsSidecarProcess {
    param(
        [string]$ProcessName,
        [string]$CommandLine,
        [int]$ProcessId
    )
    if ([string]::IsNullOrWhiteSpace($CommandLine) -or $ProcessId -eq $PID) { return $false }
    if (-not [string]::IsNullOrWhiteSpace($CustomTargetDir)) {
        $normCmd = $CommandLine.Replace('\', '/').ToLower()
        $normTarget = $CustomTargetDir.Trim().Replace('\', '/').ToLower()
        if ($normCmd.IndexOf($normTarget) -lt 0) { return $false }
    } elseif ($CommandLine.Replace('\', '/').ToLower().IndexOf('clean_test_sandbox') -ge 0) {
        return $false
    }
    $isNodeProc = ($ProcessName -ieq 'node.exe')
    $hasFlag = ($CommandLine -match '(?:^|\s)--sidecar=antigravity-context-ring(?:\s|$)')
    $hasMainBoundary = ($CommandLine -match '(?:^|[\s"''\\/])main\.mjs(?:$|[\s"''])')
    $hasExactRingPath = ($CommandLine -match '(?:^|[\s"''])[^"'']*antigravity-context-ring[\\/]sidecars[\\/]ring[\\/]main\.mjs(?:$|[\s"''])')
    $hasElectronAsNode = ($CommandLine -match 'electron_run_as_node|sidecar_sdk|register_loader\.js')
    return (($hasFlag -and $hasMainBoundary) -or ($hasExactRingPath -and ($isNodeProc -or $hasElectronAsNode)))
}

function Test-IsAntigravityHostRunning {
    try {
        $hostProcs = Get-CimInstance Win32_Process -Filter "Name = 'Antigravity.exe'" -ErrorAction Stop | Where-Object {
            $cmd = [string]$_.CommandLine
            if ([string]::IsNullOrWhiteSpace($cmd)) { return $true }
            $lower = $cmd.Replace('\', '/').ToLower()
            -not (
                $lower.Contains('--sidecar=') -or
                $lower.Contains('sidecar_sdk') -or
                $lower.Contains('register_loader.js') -or
                $lower.Contains('electron_run_as_node') -or
                ($lower -match '(?:^|[\s"''/])main\.mjs(?:$|[\s"''])')
            )
        }
        return [bool]$hostProcs
    } catch {
        $fallback = Get-Process antigravity -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }
        return [bool]$fallback
    }
}

Write-Host "==========================================" -ForegroundColor Cyan
Write-Host "   Antigravity Context Ring Installer     " -ForegroundColor Cyan
Write-Host "==========================================" -ForegroundColor Cyan

# 先行校验 config.json，防止损坏配置在杀死进程或部署文件后才失败
$validatedConfig = Read-ValidatedConfig -Path $configFile

# 0. 精准终止历史残留 Sidecar 孤儿进程（严格白名单，绝不误杀 Antigravity GUI）
Write-Host "[0/4] Terminating orphan Sidecar processes..." -ForegroundColor Yellow
try {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'Antigravity.exe'" -ErrorAction SilentlyContinue | Where-Object {
        Test-IsSidecarProcess -ProcessName ([string]$_.Name) -CommandLine ([string]$_.CommandLine) -ProcessId ([int]$_.ProcessId)
    } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
} catch {
    # 受限或沙箱策略下可能无法访问 CIM，忽略并继续
}

# 1. 确保插件目录存在
Write-Host "[1/4] Preparing plugin directories..." -ForegroundColor Yellow
$targetParent = Split-Path -Parent $targetDir
if ($targetParent -and -not (Test-Path -LiteralPath $targetParent -ErrorAction SilentlyContinue)) {
    try { New-Item -ItemType Directory -Force -Path $targetParent | Out-Null } catch {}
}
if (-not (Test-Path -LiteralPath $targetDir -ErrorAction SilentlyContinue)) {
    New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
}

# 2. 拷贝运行时模块（升级前先清理旧 sidecars 目录，杜绝旧版本冗余文件残留）
Write-Host "[2/4] Deploying runtime files..." -ForegroundColor Yellow
$targetAssets = Join-Path $targetDir "assets"
if (-not (Test-Path -LiteralPath $targetAssets -ErrorAction SilentlyContinue)) {
    New-Item -ItemType Directory -Force -Path $targetAssets | Out-Null
}
$widgetSrc = Join-Path $scriptDir "assets\ring-widget.cjs"
if (Test-Path -LiteralPath $widgetSrc) {
    Copy-Item -LiteralPath $widgetSrc -Destination $targetAssets -Force
} else {
    throw "Missing core installation file: assets\ring-widget.cjs"
}

$sourceSidecars = Join-Path $scriptDir "sidecars"
$targetSidecars = Join-Path $targetDir "sidecars"
if (Test-Path -LiteralPath $targetSidecars) {
    # 仅裁剪目标目录中已不存在于新版本的残留文件，避免整目录删除在宿主自动拉起时触发目录锁
    Get-ChildItem -LiteralPath $targetSidecars -Recurse -File -Force | ForEach-Object {
        $rel = $_.FullName.Substring($targetSidecars.Length).TrimStart('\', '/')
        $expectedSrc = Join-Path $sourceSidecars $rel
        if (-not (Test-Path -LiteralPath $expectedSrc)) {
            Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
        }
    }
    Get-ChildItem -LiteralPath $targetSidecars -Recurse -Directory -Force | Sort-Object { $_.FullName.Length } -Descending | ForEach-Object {
        $rel = $_.FullName.Substring($targetSidecars.Length).TrimStart('\', '/')
        $expectedSrc = Join-Path $sourceSidecars $rel
        if (-not (Test-Path -LiteralPath $expectedSrc)) {
            Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

$itemsToCopy = @("sidecars", "plugin.json")
foreach ($item in $itemsToCopy) {
    $src = Join-Path $scriptDir $item
    if (Test-Path -LiteralPath $src) {
        Copy-Item -LiteralPath $src -Destination $targetDir -Recurse -Force
    } else {
        throw "Missing core installation file: $item"
    }
}

# 3. 原子更新 config.json 启用插件
Write-Host "[3/4] Activating plugin in config.json..." -ForegroundColor Yellow
$configParent = Split-Path -Parent $configFile
if ($configParent -and -not (Test-Path -LiteralPath $configParent -ErrorAction SilentlyContinue)) {
    New-Item -ItemType Directory -Force -Path $configParent | Out-Null
}
$config = Read-ValidatedConfig -Path $configFile
$jsonContent = $config | ConvertTo-Json -Depth 20
Write-Utf8NoBomAtomic -Path $configFile -Content $jsonContent

# 3.5 非测试模式下，幂等为桌面（含 OneDrive 重定向）与开始菜单快捷方式补齐 --remote-debugging-port=0，并写入标记文件
if (-not $CustomTargetDir) {
    try {
        $existingMarked = New-Object 'System.Collections.Generic.List[string]'
        if (Test-Path -LiteralPath $markerFile) {
            try {
                $markerObj = (Get-Content -LiteralPath $markerFile -Raw -Encoding UTF8) | ConvertFrom-Json -ErrorAction Stop
                foreach ($entry in @($markerObj.patchedShortcuts)) {
                    if (-not [string]::IsNullOrWhiteSpace([string]$entry)) {
                        $existingMarked.Add([string]$entry)
                    }
                }
            } catch {}
        }

        $shortcutPaths = @(
            (Join-Path ([System.Environment]::GetFolderPath('Desktop')) "Antigravity.lnk"),
            (Join-Path $homeDir "Desktop\Antigravity.lnk"),
            (Join-Path ([System.Environment]::GetFolderPath('CommonDesktopDirectory')) "Antigravity.lnk"),
            (Join-Path ([System.Environment]::GetFolderPath('Programs')) "Antigravity.lnk"),
            (Join-Path ([System.Environment]::GetFolderPath('Programs')) "Antigravity\Antigravity.lnk"),
            (Join-Path ([System.Environment]::GetFolderPath('CommonPrograms')) "Antigravity.lnk"),
            (Join-Path ([System.Environment]::GetFolderPath('CommonPrograms')) "Antigravity\Antigravity.lnk")
        )
        $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
        $markedSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
        foreach ($m in $existingMarked) { [void]$markedSet.Add($m) }

        $wshShell = New-Object -ComObject WScript.Shell
        foreach ($scPath in $shortcutPaths) {
            if ([string]::IsNullOrWhiteSpace($scPath) -or -not $seen.Add($scPath)) { continue }
            if (Test-Path -LiteralPath $scPath) {
                try {
                    $sc = $wshShell.CreateShortcut($scPath)
                    $argsStr = [string]$sc.Arguments
                    if ($argsStr -notmatch '--remote-debugging-port') {
                        $sc.Arguments = ($argsStr + ' --remote-debugging-port=0').Trim()
                        $sc.Save()
                        [void]$markedSet.Add($scPath)
                        Write-Host "[CDP] Patched Windows shortcut with --remote-debugging-port=0: $scPath" -ForegroundColor Cyan
                    }
                } catch {}
            }
        }
        if ($markedSet.Count -gt 0) {
            $markerJson = ([PSCustomObject]@{ patchedShortcuts = @($markedSet) } | ConvertTo-Json -Depth 5)
            Write-Utf8NoBomAtomic -Path $markerFile -Content $markerJson
        }
    } catch {}
}

# 4. 若 Antigravity 宿主正在运行，校验系统 Node.js 22+ 可用后自动无感拉起 Sidecar 守护进程（测试隔离模式跳过）
$antigravityHostRunning = Test-IsAntigravityHostRunning
if ($antigravityHostRunning -and -not $CustomTargetDir) {
    $existingSidecar = Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'Antigravity.exe'" -ErrorAction SilentlyContinue | Where-Object {
        Test-IsSidecarProcess -ProcessName ([string]$_.Name) -CommandLine ([string]$_.CommandLine) -ProcessId ([int]$_.ProcessId)
    }
    if (-not $existingSidecar) {
        $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
        if (-not $nodeCmd) {
            $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
        }
        if (-not $nodeCmd) {
            Write-Warning "[4/4] node.exe not found in PATH; skipped immediate Sidecar hot-start. Restart Antigravity so its built-in runtime starts the Sidecar automatically."
        } else {
            $wsCheck = ''
            try {
                $wsCheck = (& $nodeCmd.Source -p "typeof globalThis.WebSocket === 'function' && parseInt(process.versions.node.split('.')[0], 10) >= 22 ? 'ok' : process.versions.node" 2>$null)
            } catch {}
            if ($wsCheck -ne 'ok') {
                Write-Warning "[4/4] System Node.js ($wsCheck) is below v22 or lacks native WebSocket; skipped manual node.exe hot-start. Restart Antigravity so its built-in runtime launches the Sidecar (or upgrade Node.js to 22+)."
            } else {
                Write-Host "[4/4] Antigravity host is running, starting Sidecar daemon..." -ForegroundColor Cyan
                $mainScript = Join-Path $targetDir "sidecars\ring\main.mjs"
                Start-Process -FilePath $nodeCmd.Source -ArgumentList @("`"$mainScript`"", "--sidecar=antigravity-context-ring") -WindowStyle Hidden
                Write-Host "Sidecar daemon started and bound to Antigravity host!" -ForegroundColor Green
            }
        }
    } else {
        Write-Host "[4/4] Sidecar daemon is already running and active." -ForegroundColor Green
    }
}

Write-Host "------------------------------------------" -ForegroundColor Green
Write-Host "[SUCCESS] Installation complete! Target: $targetDir" -ForegroundColor Green
if (-not $CustomTargetDir) {
    $activePortFile = Join-Path (Join-Path $env:APPDATA "Antigravity") "DevToolsActivePort"
    if ($antigravityHostRunning -and (Test-Path -LiteralPath $activePortFile)) {
        Write-Host "Note: CDP channel is active; the ring will attach automatically within seconds." -ForegroundColor Cyan
    } else {
        Write-Host "Note: Antigravity v2.33+ disables CDP by default. Restart Antigravity via the patched Desktop/Start Menu shortcut (--remote-debugging-port=0) to activate." -ForegroundColor Cyan
    }
} else {
    Write-Host "Note: Sidecar daemon is bound to the Antigravity host lifecycle." -ForegroundColor Cyan
}
Write-Host "------------------------------------------" -ForegroundColor Green
