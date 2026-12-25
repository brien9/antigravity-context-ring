import { rm, mkdir, cp, readFile, writeFile, rename, readdir, stat } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { cleanOrphanInstances, scanHostPids, isContextRingProcess } from './sidecars/ring/main.mjs';
import { discoverLanguageServer } from './sidecars/ring/ls-discovery.mjs';
import { discoverTargets } from './sidecars/ring/runtime-bridge.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const SOURCE = dirname(__filename);

const MIN_NODE_MAJOR = 22;
const SHORTCUT_MARKER_FILE = '.shortcut-cdp-marker.json';
const SUBPROCESS_OPTS = { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 };

function resolveHomeDir(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    return env.USERPROFILE || homedir() || env.HOME || 'C:\\Users\\default';
  }
  return env.HOME || homedir() || '';
}

const HOME = resolveHomeDir();
const PLUGINS_DIR = join(HOME, '.gemini', 'config', 'plugins');
const TARGET_DIR = process.env.AGY_TEST_TARGET_DIR || join(PLUGINS_DIR, 'antigravity-context-ring');
const CONFIG_FILE = process.env.AGY_TEST_CONFIG_FILE ||
  (process.env.AGY_TEST_TARGET_DIR ? join(process.env.AGY_TEST_TARGET_DIR, 'sandbox_config.json') : join(HOME, '.gemini', 'config', 'config.json'));

const PLUGIN_KEY = 'antigravity-context-ring';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkNodeRuntimeCompatibility(
  versions = process.versions,
  hasWebSocket = typeof globalThis.WebSocket === 'function'
) {
  const version = String(versions?.node || '0.0.0');
  const major = Number.parseInt(version.split('.')[0], 10) || 0;
  return {
    ok: major >= MIN_NODE_MAJOR && Boolean(hasWebSocket),
    major,
    version,
    hasWebSocket: Boolean(hasWebSocket)
  };
}

function getCdpNotReadyHint(platform = process.platform) {
  if (platform === 'win32') {
    return '未就绪 (缺少 DevToolsActivePort，请通过带 --remote-debugging-port=0 的桌面/开始菜单快捷方式重启 Antigravity)';
  }
  if (platform === 'darwin') {
    return '未就绪 (缺少 DevToolsActivePort，请使用 open -a Antigravity --args --remote-debugging-port=0 重启 Antigravity)';
  }
  return '未就绪 (缺少 DevToolsActivePort，请使用 antigravity --remote-debugging-port=0 或在 .desktop 启动项中添加该参数后重启 Antigravity)';
}

function normalizeConfigForWrite(config, file) {
  if (!isRecord(config)) {
    throw new Error(`配置文件必须是 JSON 对象；已停止写入并保留原文件: ${file}`);
  }
  if (config.plugins === undefined || config.plugins === null) {
    config.plugins = {};
  }
  if (!isRecord(config.plugins)) {
    throw new Error(`配置字段 plugins 必须是 JSON 对象；已停止写入并保留原文件: ${file}`);
  }
  if (config.plugins[PLUGIN_KEY] === null) {
    config.plugins[PLUGIN_KEY] = {};
  }
  if (config.plugins[PLUGIN_KEY] !== undefined && !isRecord(config.plugins[PLUGIN_KEY])) {
    throw new Error(`配置字段 plugins.${PLUGIN_KEY} 必须是 JSON 对象；已停止写入并保留原文件: ${file}`);
  }
  return config;
}

async function readJsonForWrite(file) {
  if (!existsSync(file)) return {};
  const text = await readFile(file, 'utf8');
  const normalizedText = text.replace(/^\uFEFF/, '');
  if (!normalizedText.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(normalizedText);
  } catch {
    throw new Error(`配置文件不是合法 JSON；已停止写入并保留原文件: ${file}`);
  }
  return normalizeConfigForWrite(parsed, file);
}

async function readJson(file, fallback = {}) {
  try {
    const text = await readFile(file, 'utf8');
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

async function writeJson(file, data) {
  const payload = JSON.stringify(data, null, 2) + '\n';
  const tmpFile = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await writeFile(tmpFile, payload, 'utf8');
    await rename(tmpFile, file);
  } catch {
    try { await rm(tmpFile, { force: true }); } catch {}
    await writeFile(file, payload, 'utf8');
  }
}

/**
 * 判定插件在 config.json 中是否处于启用状态
 * 兼容显式启用 (enabled: true) 与 Antigravity 新版插件系统的 opt-out 默认启用语义 (目录完整部署且 enabled !== false)
 */
function isPluginEnabledInConfig(config, filesHealthy = false, pluginKey = PLUGIN_KEY) {
  const explicit = config?.plugins?.[pluginKey]?.enabled;
  if (typeof explicit === 'boolean') {
    return explicit;
  }
  return Boolean(filesHealthy);
}

function getHostProfileDir() {
  if (process.env.AGY_TEST_TARGET_DIR) {
    return join(process.env.AGY_TEST_TARGET_DIR, '__isolated_profile__');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(HOME, 'AppData', 'Roaming');
    return join(appData, 'Antigravity');
  }
  if (process.platform === 'darwin') {
    return join(HOME, 'Library', 'Application Support', 'Antigravity');
  }
  return join(process.env.XDG_CONFIG_HOME || join(HOME, '.config'), 'Antigravity');
}

function hasActiveCdpPortFile(profileDir = getHostProfileDir()) {
  if (existsSync(join(profileDir, 'DevToolsActivePort'))) {
    return true;
  }
  if (!process.env.AGY_TEST_TARGET_DIR && process.env.AGY_BROWSER_ACTIVE_PORT_FILE) {
    return existsSync(process.env.AGY_BROWSER_ACTIVE_PORT_FILE);
  }
  return false;
}

/**
 * 严格判定 Windows 进程命令行是否为本插件 Sidecar 进程
 * 防止 Antigravity.exe IDE 宿主以 CLI 打开插件源码文件时被误杀
 */
function isWindowsSidecarCommandLine(
  procName,
  commandLine,
  processId = null,
  currentPid = process.pid,
  testTargetDir = ''
) {
  if (!commandLine || typeof commandLine !== 'string') return false;
  if (processId !== null && Number(processId) === Number(currentPid)) return false;

  const lowerName = String(procName || '').trim().toLowerCase();
  const isNodeProc = lowerName === 'node.exe';
  const isAntigravityProc = lowerName === 'antigravity.exe';
  if (!isNodeProc && !isAntigravityProc) return false;

  const normCmdLower = commandLine.replace(/\\/g, '/').toLowerCase();
  const trimmedTarget = String(testTargetDir || '').trim();
  if (trimmedTarget) {
    const normTarget = trimmedTarget.replace(/\\/g, '/').toLowerCase();
    if (!normCmdLower.includes(normTarget)) return false;
  } else if (normCmdLower.includes('clean_test_sandbox')) {
    return false;
  }

  const hasFlag = /(?:^|\s)--sidecar=antigravity-context-ring(?:\s|$)/i.test(commandLine);
  const hasMainBoundary = /(?:^|[\s"'\\/])main\.mjs(?:$|[\s"'])/i.test(commandLine);
  const hasExactRingPath = /(?:^|[\s"'])[^"']*antigravity-context-ring[\\/]sidecars[\\/]ring[\\/]main\.mjs(?:$|[\s"'])/i.test(commandLine);
  const hasElectronAsNode = /electron_run_as_node|sidecar_sdk|register_loader\.js/i.test(commandLine);

  return (hasFlag && hasMainBoundary) || (hasExactRingPath && (isNodeProc || hasElectronAsNode));
}

function buildWindowsSidecarFilterPs(currentPid = process.pid, testTargetDir = '') {
  const trimmedTarget = String(testTargetDir || '').trim();
  const targetFilter = trimmedTarget
    ? `$normTarget = '${trimmedTarget.replace(/\\/g, '/').replace(/'/g, "''").toLowerCase()}'; if ($cmd.Replace('\\', '/').ToLower().IndexOf($normTarget) -lt 0) { return $false }; `
    : `if ($cmd.Replace('\\', '/').ToLower().IndexOf('clean_test_sandbox') -ge 0) { return $false }; `;

  return (
    `Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'Antigravity.exe'" | Where-Object { ` +
    `$cmd = $_.CommandLine; ` +
    `if ([string]::IsNullOrWhiteSpace($cmd)) { return $false }; ` +
    targetFilter +
    `$isNodeProc = ([string]$_.Name -ieq 'node.exe'); ` +
    `$hasFlag = ($cmd -match '(?:^|\\s)--sidecar=antigravity-context-ring(?:\\s|$)'); ` +
    `$hasMainBoundary = ($cmd -match '(?:^|[\\s"''\\\\/])main\\.mjs(?:$|[\\s"''])'); ` +
    `$hasExactRingPath = ($cmd -match '(?:^|[\\s"''])[^"'']*antigravity-context-ring[\\\\/]sidecars[\\\\/]ring[\\\\/]main\\.mjs(?:$|[\\s"''])'); ` +
    `$hasElectronAsNode = ($cmd -match 'electron_run_as_node|sidecar_sdk|register_loader\\.js'); ` +
    `((($hasFlag -and $hasMainBoundary) -or ($hasExactRingPath -and ($isNodeProc -or $hasElectronAsNode))) -and ($_.ProcessId -ne ${currentPid})) ` +
    `}`
  );
}

function normalizeShortcutPaths(paths) {
  const seen = new Set();
  const result = [];
  for (const p of Array.isArray(paths) ? paths : []) {
    if (typeof p !== 'string' || !p.trim()) continue;
    const trimmed = p.trim();
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(trimmed);
    }
  }
  return result;
}

async function readShortcutMarker(targetDir = TARGET_DIR) {
  const markerPath = join(targetDir, SHORTCUT_MARKER_FILE);
  if (!existsSync(markerPath)) return [];
  const data = await readJson(markerPath, {});
  return normalizeShortcutPaths(data?.patchedShortcuts);
}

async function writeShortcutMarker(targetDir, patchedShortcuts) {
  const normalized = normalizeShortcutPaths(patchedShortcuts);
  const markerPath = join(targetDir, SHORTCUT_MARKER_FILE);
  if (normalized.length === 0) {
    if (existsSync(markerPath)) {
      await rm(markerPath, { force: true }).catch(() => {});
    }
    return;
  }
  await writeJson(markerPath, { patchedShortcuts: normalized });
}

/**
 * 在 Windows 环境下幂等配置桌面与开始菜单快捷方式的 --remote-debugging-port=0 启动参数
 * 沙箱测试模式下（设置 AGY_TEST_TARGET_DIR）严格跳过，防止触碰真实用户快捷方式
 * 安装时打印修改路径并写入标记文件；卸载时仅还原由安装器写入的快捷方式，保留用户原有参数
 */
async function configureWindowsShortcuts(enable = true, options = {}) {
  if (process.platform !== 'win32' || (process.env.AGY_TEST_TARGET_DIR && !options.forceForTest)) return [];
  const targetDir = options.targetDir || TARGET_DIR;

  try {
    if (enable) {
      const existingMarked = await readShortcutMarker(targetDir);
      const psCmd =
        `$candidates = @(` +
        `(Join-Path ([System.Environment]::GetFolderPath('Desktop')) 'Antigravity.lnk'), ` +
        `(Join-Path $env:USERPROFILE 'Desktop\\Antigravity.lnk'), ` +
        `(Join-Path ([System.Environment]::GetFolderPath('CommonDesktopDirectory')) 'Antigravity.lnk'), ` +
        `(Join-Path ([System.Environment]::GetFolderPath('Programs')) 'Antigravity.lnk'), ` +
        `(Join-Path ([System.Environment]::GetFolderPath('Programs')) 'Antigravity\\Antigravity.lnk'), ` +
        `(Join-Path ([System.Environment]::GetFolderPath('CommonPrograms')) 'Antigravity.lnk'), ` +
        `(Join-Path ([System.Environment]::GetFolderPath('CommonPrograms')) 'Antigravity\\Antigravity.lnk')` +
        `); ` +
        `$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase); ` +
        `$shell = New-Object -ComObject WScript.Shell; ` +
        `$patched = @(); ` +
        `foreach ($p in $candidates) { ` +
        `if ([string]::IsNullOrWhiteSpace($p) -or -not $seen.Add($p)) { continue }; ` +
        `if (Test-Path -LiteralPath $p) { ` +
        `try { ` +
        `$sc = $shell.CreateShortcut($p); ` +
        `$argsStr = [string]$sc.Arguments; ` +
        `if ($argsStr -notmatch '--remote-debugging-port') { ` +
        `$sc.Arguments = ($argsStr + ' --remote-debugging-port=0').Trim(); ` +
        `$sc.Save(); ` +
        `$patched += $p ` +
        `} ` +
        `} catch {} ` +
        `} ` +
        `}; ` +
        `ConvertTo-Json -InputObject @($patched) -Compress`;

      const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psCmd], SUBPROCESS_OPTS);
      const parsed = JSON.parse((stdout || '[]').trim() || '[]');
      const newlyPatched = normalizeShortcutPaths(Array.isArray(parsed) ? parsed : [parsed]);
      const allMarked = normalizeShortcutPaths([...existingMarked, ...newlyPatched]);
      await writeShortcutMarker(targetDir, allMarked);
      for (const scPath of newlyPatched) {
        console.log(`[CDP] 已为 Windows 快捷方式补齐 --remote-debugging-port=0: ${scPath}`);
      }
      return newlyPatched;
    }

    const markerPaths = normalizeShortcutPaths(options.markerPaths);
    if (markerPaths.length === 0) {
      return [];
    }
    const serializedPaths = markerPaths.map((p) => `'${p.replace(/'/g, "''")}'`).join(', ');
    const psCmd =
      `$paths = @(${serializedPaths}); ` +
      `$shell = New-Object -ComObject WScript.Shell; ` +
      `$restored = @(); ` +
      `foreach ($p in $paths) { ` +
      `if (Test-Path -LiteralPath $p) { ` +
      `try { ` +
      `$sc = $shell.CreateShortcut($p); ` +
      `$argsStr = [string]$sc.Arguments; ` +
      `if ($argsStr -match '--remote-debugging-port=0') { ` +
      `$sc.Arguments = (($argsStr -replace '(?:^|\\s)--remote-debugging-port=0(?=\\s|$)', ' ') -replace '\\s{2,}', ' ').Trim(); ` +
      `$sc.Save(); ` +
      `$restored += $p ` +
      `} ` +
      `} catch {} ` +
      `} ` +
      `}; ` +
      `ConvertTo-Json -InputObject @($restored) -Compress`;

    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psCmd], SUBPROCESS_OPTS);
    const parsed = JSON.parse((stdout || '[]').trim() || '[]');
    const restored = normalizeShortcutPaths(Array.isArray(parsed) ? parsed : [parsed]);
    for (const scPath of restored) {
      console.log(`[CDP] 已还原安装器写入的 Windows 快捷方式参数: ${scPath}`);
    }
    return restored;
  } catch {
    return [];
  }
}

async function pruneStaleFiles(srcDir, dstDir) {
  if (!existsSync(dstDir)) return;
  const entries = await readdir(dstDir, { withFileTypes: true });
  for (const entry of entries) {
    const dstPath = join(dstDir, entry.name);
    const srcPath = join(srcDir, entry.name);
    if (!existsSync(srcPath)) {
      await rm(dstPath, { recursive: true, force: true }).catch(() => {});
    } else if (entry.isDirectory()) {
      await pruneStaleFiles(srcPath, dstPath);
    }
  }
}

async function install() {
  const runtimeCheck = checkNodeRuntimeCompatibility();
  if (!runtimeCheck.ok) {
    throw new Error(
      `需要 Node.js ${MIN_NODE_MAJOR}+（含原生 WebSocket）以运行 Context Ring，当前版本为 v${runtimeCheck.version}`
    );
  }

  // 先行校验 config.json，防止配置损坏时提前杀进程或半部署到 ~/.gemini/config/plugins/
  await readJsonForWrite(CONFIG_FILE);

  console.log('[0/4] 正在安全清理历史残留 Sidecar 孤儿进程...');
  await cleanOrphanInstances().catch(() => {});

  console.log('[1/4] 正在准备插件目标目录...');
  await mkdir(dirname(TARGET_DIR), { recursive: true });
  await mkdir(TARGET_DIR, { recursive: true });

  console.log('[2/4] 正在复制运行时模块...');
  await mkdir(join(TARGET_DIR, 'assets'), { recursive: true });
  await cp(join(SOURCE, 'assets', 'ring-widget.cjs'), join(TARGET_DIR, 'assets', 'ring-widget.cjs'), { force: true });
  // 升级时仅精确裁剪旧版冗余文件而非整目录 rmdir，避免 Windows 下宿主自动拉起锁定 sidecars/ring 导致 EBUSY
  await pruneStaleFiles(join(SOURCE, 'sidecars'), join(TARGET_DIR, 'sidecars'));
  for (const item of ['sidecars', 'plugin.json']) {
    const src = join(SOURCE, item);
    const dst = join(TARGET_DIR, item);
    await cp(src, dst, { recursive: true, force: true });
  }

  console.log('[3/4] 正在配置 config.json...');
  await mkdir(dirname(CONFIG_FILE), { recursive: true });
  const config = await readJsonForWrite(CONFIG_FILE);
  if (!config.plugins) config.plugins = {};
  if (!config.plugins[PLUGIN_KEY]) config.plugins[PLUGIN_KEY] = {};
  config.plugins[PLUGIN_KEY].enabled = true;
  await writeJson(CONFIG_FILE, config);

  await configureWindowsShortcuts(true, { targetDir: TARGET_DIR });

  const hostPids = await scanHostPids().catch(() => new Set());
  if (hostPids.size > 0 && !process.env.AGY_TEST_TARGET_DIR) {
    // 拷贝新版本后再次清理可能由宿主在拷贝间隙提前拉起的旧进程，确保运行的始终是最新代码
    await cleanOrphanInstances().catch(() => {});
    await new Promise(r => setTimeout(r, 300));
    const existingPids = await findRunningSidecarPids();
    if (existingPids.length === 0) {
      console.log('[4/4] 检测到 Antigravity 正在运行，正在后台拉起 Sidecar 守护进程...');
      const mainScript = join(TARGET_DIR, 'sidecars', 'ring', 'main.mjs');
      let startedViaWmi = false;
      if (process.platform === 'win32') {
        try {
          const wmiCmdLine = `"${process.execPath}" "${mainScript}" --sidecar=antigravity-context-ring`;
          const psSpawn = `$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}; $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${wmiCmdLine.replace(/'/g, "''")}'; ProcessStartupInformation=$si}; if ($res.ReturnValue -ne 0) { throw 'WMI create failed' }`;
          await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psSpawn], SUBPROCESS_OPTS);
          startedViaWmi = true;
        } catch {}
      }
      if (!startedViaWmi) {
        const child = spawn(process.execPath, [mainScript, '--sidecar=antigravity-context-ring'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
        child.unref();
      }
    } else {
      console.log(`[4/4] 检测到 Sidecar 守护进程已在运行中 (PID: ${existingPids.join(', ')})，无需重复启动。`);
    }
  }

  console.log(`\n[SUCCESS] 安装成功！插件路径: ${TARGET_DIR}`);
  if (!process.env.AGY_TEST_TARGET_DIR) {
    if (hostPids.size > 0 && hasActiveCdpPortFile()) {
      console.log('检测到 CDP 通道已就绪，圆环将在数秒内自动挂载。');
    } else if (process.platform === 'win32') {
      console.log('提示: Antigravity v2.33+ 默认关闭 CDP，请通过桌面或开始菜单中的 Antigravity 快捷方式重启客户端生效。');
    } else if (process.platform === 'darwin') {
      console.log('提示: Antigravity v2.33+ 默认关闭 CDP，请使用 `open -a Antigravity --args --remote-debugging-port=0` 重启客户端生效。');
    } else {
      console.log('提示: Antigravity v2.33+ 默认关闭 CDP，请使用 `antigravity --remote-debugging-port=0`（或在 .desktop 启动项中追加该参数）重启客户端生效。');
    }
  }
}

async function uninstall() {
  const shortcutMarkerPaths = await readShortcutMarker(TARGET_DIR);

  console.log('[0/3] 正在禁用插件配置...');
  if (existsSync(CONFIG_FILE)) {
    try {
      const config = await readJsonForWrite(CONFIG_FILE);
      if (!config.plugins) config.plugins = {};
      if (!config.plugins[PLUGIN_KEY]) config.plugins[PLUGIN_KEY] = {};
      config.plugins[PLUGIN_KEY].enabled = false;
      await writeJson(CONFIG_FILE, config);
    } catch (err) {
      console.warn(`[WARN] 配置文件无法安全解析，已跳过配置更新且未覆盖原文件: ${err.message}`);
    }
  }

  console.log('[1/3] 正在安全终止运行中的 Sidecar 进程...');
  // 必须在禁用配置之后终止进程，防止 Antigravity 宿主因 restart_policy: always 自动将 Sidecar 重新拉起锁定目录
  await cleanOrphanInstances().catch(() => {});
  await new Promise(r => setTimeout(r, 600));

  console.log('[2/3] 正在清理插件文件...');
  if (existsSync(TARGET_DIR)) {
    for (let i = 0; i < 5; i++) {
      try {
        await rm(TARGET_DIR, { recursive: true, force: true });
        if (!existsSync(TARGET_DIR)) break;
      } catch {}
      if (i < 4) {
        // 若 Windows 仍有文件句柄锁，再次深度清理并退避等待
        await cleanOrphanInstances().catch(() => {});
        await new Promise(r => setTimeout(r, 500));
      }
    }
  }
  if (existsSync(TARGET_DIR)) {
    console.error(`[ERROR] 插件目录清理失败，仍有残留文件: ${TARGET_DIR}`);
    process.exit(1);
  }
  await configureWindowsShortcuts(false, { markerPaths: shortcutMarkerPaths });
  console.log('[SUCCESS] 卸载完成！重启 Antigravity 后界面即可恢复默认状态。');
}

async function findRunningSidecarPids() {
  const pids = [];
  const testTargetDir = (process.env.AGY_TEST_TARGET_DIR || '').trim();
  if (process.platform === 'win32') {
    try {
      const psCmd = `${buildWindowsSidecarFilterPs(process.pid, testTargetDir)} | Select-Object -ExpandProperty ProcessId`;
      const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psCmd], SUBPROCESS_OPTS);
      for (const line of stdout.split(/\r?\n/)) {
        const pid = parseInt(line.trim(), 10);
        if (Number.isInteger(pid) && pid > 0) pids.push(pid);
      }
    } catch {}
  } else {
    try {
      const { stdout } = await execFileAsync('ps', ['-axww', '-o', 'pid=,command='], SUBPROCESS_OPTS);
      for (const line of stdout.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(.+)$/);
        if (match) {
          const pid = parseInt(match[1], 10);
          const cmd = match[2];
          if (isContextRingProcess(cmd, pid, process.pid, testTargetDir)) {
            pids.push(pid);
          }
        }
      }
    } catch {}
  }
  return pids;
}

async function status() {
  console.log('==========================================');
  console.log('   Antigravity Context Ring Status        ');
  console.log('==========================================');

  const runtimeCheck = checkNodeRuntimeCompatibility();
  const dirExists = existsSync(TARGET_DIR);
  const pluginJsonExists = existsSync(join(TARGET_DIR, 'plugin.json'));
  const mainExists = existsSync(join(TARGET_DIR, 'sidecars', 'ring', 'main.mjs'));
  const widgetExists = existsSync(join(TARGET_DIR, 'assets', 'ring-widget.cjs'));
  const filesHealthy = dirExists && pluginJsonExists && mainExists && widgetExists;

  const config = existsSync(CONFIG_FILE) ? await readJson(CONFIG_FILE, {}) : {};
  const explicitEnabled = config?.plugins?.[PLUGIN_KEY]?.enabled;
  const enabled = isPluginEnabledInConfig(config, filesHealthy, PLUGIN_KEY);

  const hostPids = await scanHostPids().catch(() => new Set());
  const sidecarPids = await findRunningSidecarPids();
  const lsInfo = await discoverLanguageServer(false).catch(() => null);
  const profileDir = getHostProfileDir();
  let cdpPort = null;
  try {
    const portFile = join(profileDir, 'DevToolsActivePort');
    if (existsSync(portFile)) {
      const rawPort = Number((await readFile(portFile, 'utf8')).split(/\r?\n/)[0]);
      if (Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535) {
        cdpPort = rawPort;
      }
    }
  } catch {}
  const cdpTargets = await discoverTargets(profileDir).catch(() => null);

  const configStatusLabel = enabled
    ? (explicitEnabled === true ? '已启用 (enabled: true)' : '已启用 (默认启用 / opt-out)')
    : '未启用';

  console.log(`运行环境: Node.js v${runtimeCheck.version} (${runtimeCheck.ok ? '支持原生 WebSocket' : `警告: 需要 Node.js ${MIN_NODE_MAJOR}+`})`);
  console.log(`插件目录: ${TARGET_DIR} (${filesHealthy ? '已部署且完整' : '未部署或缺失文件'})`);
  console.log(`配置状态: ${configStatusLabel} (${CONFIG_FILE})`);
  console.log(`宿主进程: ${hostPids.size > 0 ? `运行中 (PIDs: ${Array.from(hostPids).join(', ')})` : '未检测到运行中的 Antigravity'}`);
  console.log(`守护进程: ${sidecarPids.length > 0 ? `运行中 (PIDs: ${sidecarPids.join(', ')})` : '未运行'}`);
  console.log(`语言服务: ${lsInfo ? `已连接 (127.0.0.1:${lsInfo.port}, PID: ${lsInfo.pid}, TLS: ${lsInfo.useTls})` : '未发现活跃 Language Server'}`);
  console.log(`CDP 通道: ${cdpTargets ? `已就绪 (端口: ${cdpPort ?? '未知'}, 可注入窗口: ${cdpTargets.length})` : getCdpNotReadyHint(process.platform)}`);
  console.log('------------------------------------------');
}

async function ensurePs1Utf8Bom(filePath) {
  if (!existsSync(filePath)) return;
  const raw = await readFile(filePath, 'utf8');
  if (!raw.startsWith('\uFEFF')) {
    await writeFile(filePath, '\uFEFF' + raw, 'utf8');
  }
}

// 预计算 IEEE 802.3 CRC-32 查找表（零外部依赖生成标准 POSIX ZIP）
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeDosDateTime(dateInput) {
  const d = dateInput instanceof Date && !Number.isNaN(dateInput.getTime()) ? dateInput : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

/**
 * 构建跨平台 POSIX 兼容 ZIP 二进制缓冲：
 * - 所有路径强制使用正斜杠 '/'（符合 PKWARE APPNOTE §4.4.17.1）
 * - versionMadeBy 写入 hostOS=3 (Unix)，保留 0755/0644/040755 POSIX 权限位
 * - 无任何外部 Shell / Compress-Archive / zip CLI 调用，零命令注入风险
 */
function createPosixZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const posixName = String(entry.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const isDir = Boolean(entry.isDirectory) || posixName.endsWith('/');
    const finalName = isDir && !posixName.endsWith('/') ? `${posixName}/` : posixName;
    const nameBuf = Buffer.from(finalName, 'utf8');
    const rawBuf = isDir ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '');
    const crc = crc32(rawBuf);

    let compBuf = rawBuf;
    let method = 0;
    if (!isDir && rawBuf.length > 0) {
      const deflated = deflateRawSync(rawBuf, { level: 6 });
      if (deflated.length < rawBuf.length) {
        compBuf = deflated;
        method = 8;
      }
    }

    const { dosTime, dosDate } = encodeDosDateTime(entry.mtime);
    const unixMode = isDir
      ? 0o040755
      : (entry.mode ? (0o100000 | (entry.mode & 0o777)) : (finalName.endsWith('.sh') ? 0o100755 : 0o100644));
    const extAttr = ((unixMode << 16) | (isDir ? 0x10 : 0)) >>> 0;

    // Local File Header (30 bytes)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);        // version needed: 2.0
    lfh.writeUInt16LE(0x0800, 6);    // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);        // extra field length

    localParts.push(lfh, nameBuf, compBuf);

    // Central Directory File Header (46 bytes)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // hostOS=3 (Unix), spec 2.0
    cdh.writeUInt16LE(20, 6);            // version needed: 2.0
    cdh.writeUInt16LE(0x0800, 8);        // UTF-8 filename flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);            // extra len
    cdh.writeUInt16LE(0, 32);            // comment len
    cdh.writeUInt16LE(0, 34);            // disk number
    cdh.writeUInt16LE(0, 36);            // internal attr
    cdh.writeUInt32LE(extAttr, 38);      // external attr (POSIX mode)
    cdh.writeUInt32LE(offset, 42);       // local header offset

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

async function collectDirectoryZipEntries(dirPath, rootDir) {
  const entries = [];
  const items = await readdir(dirPath, { withFileTypes: true });
  items.sort((a, b) => a.name.localeCompare(b.name, 'en'));

  for (const item of items) {
    const fullPath = join(dirPath, item.name);
    const relPosix = relative(rootDir, fullPath).replace(/\\/g, '/');
    const info = await stat(fullPath);

    if (item.isDirectory()) {
      entries.push({
        name: `${relPosix}/`,
        isDirectory: true,
        mtime: info.mtime
      });
      entries.push(...await collectDirectoryZipEntries(fullPath, rootDir));
    } else if (item.isFile()) {
      const data = await readFile(fullPath);
      const isShellScript = relPosix.endsWith('.sh');
      entries.push({
        name: relPosix,
        isDirectory: false,
        data,
        mode: isShellScript ? 0o755 : 0o644,
        mtime: info.mtime
      });
    }
  }
  return entries;
}

async function packageZip() {
  const distDir = join(SOURCE, 'dist');
  await mkdir(distDir, { recursive: true });
  const pluginInfo = await readJson(join(SOURCE, 'plugin.json'), { version: '1.1.5' });
  const safeVersion = String(pluginInfo.version || '1.1.5').replace(/[^0-9A-Za-z._-]/g, '') || '1.1.5';
  const zipPath = join(distDir, `antigravity-context-ring-v${safeVersion}.zip`);

  // 临时准备打包目录结构（绝不原地修改源码仓库中的任何文件，使用独立目录+原子替换避免并发冲突）
  const uniqueSuffix = `${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  const stageRoot = join(distDir, `stage_${uniqueSuffix}`);
  const stageDir = join(stageRoot, 'antigravity-context-ring');
  const tmpZipPath = `${zipPath}.${uniqueSuffix}.tmp`;
  await rm(stageRoot, { recursive: true, force: true });
  await mkdir(stageDir, { recursive: true });

  try {
    await mkdir(join(stageDir, 'assets'), { recursive: true });
    await cp(join(SOURCE, 'assets', 'ring-widget.cjs'), join(stageDir, 'assets', 'ring-widget.cjs'), { force: true });

    const itemsToPack = [
      'sidecars',
      'plugin.json',
      'install.ps1',
      'uninstall.ps1',
      'install.sh',
      'uninstall.sh',
      'manage.mjs',
      'README.md',
      'README_EN.md',
      'LICENSE'
    ];
    for (const item of itemsToPack) {
      const p = join(SOURCE, item);
      if (existsSync(p)) {
        await cp(p, join(stageDir, item), { recursive: true });
      }
    }

    // 仅对 stage 临时副本确保 PowerShell 脚本携带 UTF-8 BOM（兼容 Windows PowerShell 5.1）
    await ensurePs1Utf8Bom(join(stageDir, 'install.ps1'));
    await ensurePs1Utf8Bom(join(stageDir, 'uninstall.ps1'));

    console.log('正在生成跨平台 POSIX 兼容独立安装包...');
    const entries = await collectDirectoryZipEntries(stageRoot, stageRoot);
    const zipBuffer = createPosixZipBuffer(entries);
    await writeFile(tmpZipPath, zipBuffer);
    await rename(tmpZipPath, zipPath);
  } finally {
    await rm(tmpZipPath, { force: true }).catch(() => {});
    await rm(stageRoot, { recursive: true, force: true });
  }

  console.log(`打包成功！压缩包已生成至:\n${zipPath}`);
  return zipPath;
}

const isDirectRun = Boolean(process.argv[1]) && (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
})();

if (isDirectRun) {
  const action = process.argv[2];
  const runCli = async () => {
    if (action === 'install') {
      await install();
    } else if (action === 'uninstall') {
      await uninstall();
    } else if (action === 'status') {
      await status();
    } else if (action === 'package') {
      await packageZip();
    } else {
      console.log('用法: node manage.mjs [install | uninstall | status | package]');
      if (action) {
        process.exitCode = 1;
      }
    }
  };
  runCli().catch((err) => {
    console.error(`[ERROR] ${err?.message || err}`);
    process.exitCode = 1;
  });
}

export {
  install,
  uninstall,
  status,
  packageZip,
  normalizeConfigForWrite,
  readJsonForWrite,
  writeJson,
  isPluginEnabledInConfig,
  findRunningSidecarPids,
  resolveHomeDir,
  checkNodeRuntimeCompatibility,
  getCdpNotReadyHint,
  isWindowsSidecarCommandLine,
  buildWindowsSidecarFilterPs,
  createPosixZipBuffer,
  readShortcutMarker,
  writeShortcutMarker,
  MIN_NODE_MAJOR,
  SHORTCUT_MARKER_FILE,
  TARGET_DIR,
  CONFIG_FILE,
  PLUGIN_KEY
};
