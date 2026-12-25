import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RuntimeBridgeManager } from './runtime-bridge.mjs';
import { discoverLanguageServer } from './ls-discovery.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PS_TIMEOUT_MS = 8000;
const CMD_MAX_BUFFER = 10 * 1024 * 1024; // 10 MiB，防止活跃主机进程列表触发 Node 默认 1 MiB 截断

/**
 * 精准识别是否为本插件的 Sidecar 守护进程
 * 严格白名单三重校验：
 * 1. 必须是受支持的 JS/Electron 运行时可执行程序（node 或 Antigravity/agy-node/electron）
 * 2. 专属标识完整匹配（完整参数边界，杜绝子串碰撞），且入口脚本为 main.mjs
 * 3. 或明确属于 antigravity-context-ring 插件目录下的 main.mjs
 * 4. 严格排除自身进程 ID 与无关宿主 GUI 进程
 */
export function isContextRingProcess(commandLine, processId = null, currentPid = process.pid, testTargetDir = process.env.AGY_TEST_TARGET_DIR) {
  if (!commandLine || typeof commandLine !== 'string') return false;
  if (processId !== null && Number(processId) === Number(currentPid)) return false;

  const cmd = commandLine.trim();
  const strippedCmd = cmd.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '');
  const exeMatch = strippedCmd.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const exePath = (exeMatch?.[1] || exeMatch?.[2] || exeMatch?.[3] || '').replace(/\\/g, '/').toLowerCase();
  const exeBase = exePath.split('/').pop() || '';
  const hasQuotedOrSimpleRuntime = /^(?:node|antigravity|electron|agy-node)(?:\.exe|\.cmd)?$/.test(exeBase);
  // 兼容 macOS/Linux 下 `ps` 不对含空格可执行路径加引号的情况（如 /Users/John Doe/bin/node ...）
  const hasUnquotedSpaceRuntime = !hasQuotedOrSimpleRuntime &&
    /^(?:\/[^"']+\/)(?:node|antigravity|electron|agy-node)(?:\.exe|\.cmd)?(?:\s|$)/i.test(strippedCmd.replace(/\\/g, '/'));
  const isSupportedRuntime = hasQuotedOrSimpleRuntime || hasUnquotedSpaceRuntime;
  if (!isSupportedRuntime) return false;

  const normalizedCmd = cmd.replace(/\\/g, '/');
  const normalizedLower = normalizedCmd.toLowerCase();

  if (testTargetDir && typeof testTargetDir === 'string' && testTargetDir.trim()) {
    const normalizedTarget = testTargetDir.trim().replace(/\\/g, '/').toLowerCase();
    if (!normalizedLower.includes(normalizedTarget)) {
      return false;
    }
  } else if (normalizedLower.includes('clean_test_sandbox')) {
    return false;
  }

  const hasExactRingMain = /(?:^|\s|["'])[^"']*antigravity-context-ring\/sidecars\/ring\/main\.mjs(?:["']|\s|$)/i.test(normalizedCmd);
  const hasRingMainScript = /(?:^|\s|["'])[^"']*sidecars\/ring\/main\.mjs(?:["']|\s|$)/i.test(normalizedCmd);
  const hasLocalMain = /(?:^|\s)["']?[^"']*\bmain\.mjs["']?(?:\s|$)/i.test(normalizedCmd);
  const isNodeLikeRuntime = /^(?:node|agy-node)(?:\.exe|\.cmd)?$/.test(exeBase) ||
    /^(?:\/[^"']+\/)(?:node|agy-node)(?:\.exe|\.cmd)?(?:\s|$)/i.test(strippedCmd.replace(/\\/g, '/'));
  const isElectronAsNode = normalizedLower.includes('electron_run_as_node') ||
    normalizedLower.includes('sidecar_sdk') ||
    normalizedLower.includes('register_loader.js');

  // 1. 专属 Sidecar 参数完整独立匹配（杜绝子串碰撞如 --sidecar=antigravity-context-ring-fake）
  const hasExactSidecarFlag = /(?:^|\s)--sidecar=antigravity-context-ring(?:\s|$)/.test(cmd);
  if (hasExactSidecarFlag) {
    if (hasRingMainScript || hasLocalMain) {
      return true;
    }
  }

  // 2. 严格专属路径：仅当运行在 Node/agy-node 或显式 Electron-as-Node 上下文时，匹配插件目录精确入口 sidecars/ring/main.mjs，
  //    严禁将 Antigravity IDE GUI 打开该文件（如 Antigravity.exe ...\antigravity-context-ring\sidecars\ring\main.mjs）误判为 Sidecar
  if (hasExactRingMain && (isNodeLikeRuntime || isElectronAsNode)) {
    return true;
  }

  return false;
}

/**
 * 判断进程命令行是否为真正的 Antigravity 宿主 GUI/服务进程（排除 Electron-as-Node 拉起的 Sidecar 自身及其他插件 Sidecar）
 */
export function isAntigravityHostCommandLine(commandLine, processId = null, currentPid = process.pid) {
  if (processId !== null && Number(processId) === Number(currentPid)) return false;
  if (!commandLine || typeof commandLine !== 'string') return true;
  const lower = commandLine.replace(/\\/g, '/').toLowerCase();
  if (
    lower.includes('--sidecar=') ||
    lower.includes('sidecar_sdk') ||
    lower.includes('register_loader.js') ||
    lower.includes('electron_run_as_node') ||
    /(?:^|\s|["'/])main\.mjs(?:\s|["']|$)/.test(lower)
  ) {
    return false;
  }
  return true;
}

/**
 * 精准判断 POSIX 进程命令行是否由 Antigravity 宿主可执行文件启动
 * 排除仅在参数中出现 "antigravity" 的无关进程（如 language_server --override_ide_name antigravity、编辑器/终端等）
 */
export function isPosixAntigravityHostExecutable(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') return false;
  const lower = commandLine.trim().replace(/\\/g, '/').toLowerCase();
  if (!lower) return false;
  if (lower.includes('language_server')) return false;
  if (/antigravity\.app\/contents\//i.test(lower)) return true;
  const stripped = lower.replace(/^(?:[a-z_][a-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '');
  const exeMatch = stripped.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const exePath = exeMatch?.[1] || exeMatch?.[2] || exeMatch?.[3] || '';
  const exeBase = exePath.split('/').pop() || '';
  return exeBase === 'antigravity' || exeBase === 'antigravity-bin' || exeBase.startsWith('antigravity-');
}

export async function cleanOrphanInstances() {
  const testTargetDir = (process.env.AGY_TEST_TARGET_DIR || '').trim();
  if (process.platform === 'win32') {
    try {
      const targetFilter = testTargetDir
        ? `$normTarget = '${testTargetDir.replace(/\\/g, '/').replace(/'/g, "''").toLowerCase()}'; if ($cmd.Replace('\\', '/').ToLower().IndexOf($normTarget) -lt 0) { return $false }; `
        : `if ($cmd.Replace('\\', '/').ToLower().IndexOf('clean_test_sandbox') -ge 0) { return $false }; `;
      // 严格白名单：仅允许专属 --sidecar=antigravity-context-ring 或 Node/ELECTRON_RUN_AS_NODE + 精确插件入口路径，绝不误杀 Antigravity IDE GUI
      const psCmd = `Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'Antigravity.exe' OR Name = 'agy-node.exe' OR Name = 'electron.exe'" | Where-Object { ` +
        `$cmd = $_.CommandLine; ` +
        `if ([string]::IsNullOrWhiteSpace($cmd)) { return $false }; ` +
        targetFilter +
        `$hasFlag = ($cmd -match '(?:^|\\s)--sidecar=antigravity-context-ring(?:\\s|$)'); ` +
        `$hasExactRingMain = ($cmd -match '(?:^|\\s|["''])[^"'']*antigravity-context-ring[\\\\/]sidecars[\\\\/]ring[\\\\/]main\\.mjs(?:["'']|\\s|$)'); ` +
        `$hasLocalMain = ($cmd -match '(?:^|\\s|["''\\\\/])main\\.mjs(?:["'']|\\s|$)'); ` +
        `$isNodeRuntime = ($_.Name -ieq 'node.exe' -or $_.Name -ieq 'agy-node.exe'); ` +
        `$isElectronAsNode = ($cmd -match 'ELECTRON_RUN_AS_NODE' -or $cmd -match 'sidecar_sdk' -or $cmd -match 'register_loader\\.js'); ` +
        `((($hasFlag -and ($hasExactRingMain -or $hasLocalMain)) -or ($hasExactRingMain -and ($isNodeRuntime -or $isElectronAsNode))) -and ($_.ProcessId -ne ${process.pid})) ` +
        `} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
      await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
        encoding: 'utf8',
        timeout: PS_TIMEOUT_MS,
        maxBuffer: CMD_MAX_BUFFER
      });
    } catch {}
  } else {
    try {
      const { stdout } = await execFileAsync('ps', ['-axww', '-o', 'pid=,command='], {
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: CMD_MAX_BUFFER
      });
      for (const line of stdout.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(.+)$/);
        if (match) {
          const pid = parseInt(match[1], 10);
          const cmd = match[2];
          if (isContextRingProcess(cmd, pid, process.pid, testTargetDir)) {
            try { process.kill(pid, 'SIGTERM'); } catch {}
          }
        }
      }
    } catch {}
  }
}

export async function scanHostPids() {
  if (process.env.AGY_HOST_PID) {
    const pid = parseInt(process.env.AGY_HOST_PID, 10);
    if (Number.isInteger(pid) && pid > 0) return new Set([pid]);
  }
  if (process.platform === 'win32') {
    try {
      const psCmd = `Get-CimInstance Win32_Process -Filter "Name = 'Antigravity.exe'" -ErrorAction Stop | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress`;
      const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
        encoding: 'utf8',
        timeout: PS_TIMEOUT_MS,
        maxBuffer: CMD_MAX_BUFFER
      });
      const raw = stdout.trim();
      if (!raw || raw === 'null') return new Set();
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const pids = [];
      for (const item of list) {
        const pid = Number(item?.ProcessId);
        if (Number.isInteger(pid) && pid > 0 && isAntigravityHostCommandLine(item?.CommandLine || '', pid, process.pid)) {
          pids.push(pid);
        }
      }
      return new Set(pids);
    } catch {
      try {
        // WMI 降级分支：仅采集拥有可见主窗口句柄的宿主 GUI 进程，防止将无窗口的 ELECTRON_RUN_AS_NODE Sidecar 孤儿（如 swarm_board）误判为宿主
        const psFallback = `Get-Process antigravity -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.Id -ne ${process.pid} } | Select-Object -ExpandProperty Id`;
        const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-Command', psFallback], {
          encoding: 'utf8',
          timeout: PS_TIMEOUT_MS,
          maxBuffer: CMD_MAX_BUFFER
        });
        const pids = stdout.trim().split(/\r?\n/).map(s => parseInt(s.trim(), 10)).filter(n => Number.isInteger(n) && n > 0 && n !== process.pid);
        return new Set(pids);
      } catch {}
    }
  } else {
    try {
      const { stdout } = await execFileAsync('ps', ['-axww', '-o', 'pid=,command='], {
        encoding: 'utf8',
        timeout: 3000,
        maxBuffer: CMD_MAX_BUFFER
      });
      const pids = [];
      for (const line of stdout.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(.+)$/);
        if (!match) continue;
        const pid = parseInt(match[1], 10);
        const cmd = match[2];
        if (Number.isInteger(pid) && pid > 0 && isPosixAntigravityHostExecutable(cmd) && isAntigravityHostCommandLine(cmd, pid, process.pid)) {
          pids.push(pid);
        }
      }
      return new Set(pids);
    } catch {
      try {
        const { stdout } = await execFileAsync('pgrep', ['-f', '-i', 'antigravity'], { encoding: 'utf8', timeout: 3000, maxBuffer: CMD_MAX_BUFFER });
        const rawPids = stdout.trim().split(/\s+/).map(s => parseInt(s.trim(), 10)).filter(n => Number.isInteger(n) && n > 0 && n !== process.pid);
        const verifiedPids = [];
        for (const pid of rawPids) {
          try {
            const { stdout: cmdOut } = await execFileAsync('ps', ['-ww', '-p', String(pid), '-o', 'command='], {
              encoding: 'utf8',
              timeout: 1500,
              maxBuffer: CMD_MAX_BUFFER
            });
            const trimmedCmd = cmdOut.trim();
            if (isPosixAntigravityHostExecutable(trimmedCmd) && isAntigravityHostCommandLine(trimmedCmd, pid, process.pid)) {
              verifiedPids.push(pid);
            }
          } catch {}
        }
        return new Set(verifiedPids);
      } catch {}
    }
  }
  return new Set();
}

export function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function startHostWatchdog(shutdown) {
  let localHostPids = new Set();
  let localDeadChecks = 0;
  let localHostEverDiscovered = false;
  let watchdogBusy = false;
  let timer = null;

  const isTimerStopped = () => !timer || Boolean(timer._destroyed);

  watchdogBusy = true;
  scanHostPids().then(pids => {
    if (isTimerStopped()) return;
    localHostPids = pids;
    if (localHostPids.size > 0) {
      localHostEverDiscovered = true;
      console.log(`[ContextRing] Bound to Antigravity host (PIDs: ${Array.from(localHostPids).join(', ')})`);
    }
  }).catch(() => {}).finally(() => {
    watchdogBusy = false;
  });

  timer = setInterval(async () => {
    if (watchdogBusy) return;
    if (isTimerStopped()) return;
    watchdogBusy = true;

    try {
      let alive = false;
      for (const pid of localHostPids) {
        if (isPidAlive(pid)) {
          alive = true;
          break;
        }
      }

      if (!alive) {
        const freshPids = await scanHostPids();
        if (isTimerStopped()) return;
        if (freshPids.size === 0) {
          // 非 Windows 平台或未发现有效宿主时的空 PID 自杀防御：
          // 若从未探测到有效宿主 PID（如未注入 AGY_HOST_PID 且平台无 antigravity 进程），不触发退出
          if (!localHostEverDiscovered) {
            return;
          }
          localDeadChecks++;
          if (localDeadChecks >= 2) {
            console.log('[ContextRing] Antigravity host terminated. Sidecar exiting.');
            clearInterval(timer);
            shutdown();
          }
        } else {
          localHostPids = freshPids;
          localHostEverDiscovered = true;
          localDeadChecks = 0;
        }
      } else {
        localDeadChecks = 0;
      }
    } finally {
      watchdogBusy = false;
    }
  }, 2500);

  return timer;
}

async function main() {
  const rootDir = join(__dirname, '..', '..');
  const widgetFile = join(rootDir, 'assets', 'ring-widget.cjs');

  let rawWidget = await readFile(widgetFile, 'utf8');
  const widgetCode = rawWidget.trim();

  // 冷启动零阻塞：后台异步执行 Language Server 预发现与历史孤儿进程清理，不阻塞首屏 CDP 注入
  const bgBootstrapPromise = discoverLanguageServer(false)
    .catch(() => null)
    .finally(() => cleanOrphanInstances().catch(() => {}));

  // 启动轻量存活服务（响应 Antigravity 宿主平台分配的 Sidecar Web 端口健康检查）
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Antigravity Context Ring Active');
  });

  const sidecarPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) || 0;
  let listenRetried = false;
  server.on('error', async (err) => {
    if (err.code === 'EADDRINUSE' && !listenRetried) {
      listenRetried = true;
      await cleanOrphanInstances().catch(() => {});
      setTimeout(() => {
        try { server.listen(sidecarPort, '127.0.0.1'); } catch {}
      }, 200);
    }
  });
  server.listen(sidecarPort, '127.0.0.1', () => {
    const bound = server.address()?.port;
    console.log(`[ContextRing] Sidecar heartbeat server listening on 127.0.0.1:${bound}`);
  });

  // 计算 Antigravity profile 目录（测试沙箱模式下严格隔离，避免抢占宿主真实 CDP 连接）
  let profileDir;
  if (process.env.AGY_TEST_TARGET_DIR) {
    profileDir = join(process.env.AGY_TEST_TARGET_DIR, '__isolated_profile__');
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(process.env.USERPROFILE || 'C:\\Users\\default', 'AppData', 'Roaming');
    profileDir = join(appData, 'Antigravity');
  } else if (process.platform === 'darwin') {
    profileDir = join(process.env.HOME || '', 'Library', 'Application Support', 'Antigravity');
  } else {
    profileDir = join(process.env.XDG_CONFIG_HOME || join(process.env.HOME || '', '.config'), 'Antigravity');
  }

  const manager = new RuntimeBridgeManager(profileDir, widgetCode);
  manager.start();

  let watchdog = null;
  const shutdown = () => {
    if (watchdog) clearInterval(watchdog);
    manager.stop();
    server.close();
    process.exit(0);
  };

  watchdog = startHostWatchdog(shutdown);
  void bgBootstrapPromise;

  process.on('unhandledRejection', (reason) => {
    console.error('[ContextRing] Unhandled promise rejection (caught by safety handler):', reason);
  });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

import { realpathSync } from 'node:fs';

const isDirectRun = Boolean(process.argv[1]) && (() => {
  try {
    const entryPath = realpathSync(process.argv[1]);
    const modulePath = realpathSync(fileURLToPath(import.meta.url));
    return entryPath === modulePath;
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
})();

if (isDirectRun) {
  main().catch((err) => {
    console.error('[ContextRing] Fatal error:', err);
    process.exit(1);
  });
}
