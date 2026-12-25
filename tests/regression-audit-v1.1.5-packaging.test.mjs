import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm, mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  packageZip,
  createPosixZipBuffer,
  isWindowsSidecarCommandLine,
  resolveHomeDir,
  checkNodeRuntimeCompatibility,
  getCdpNotReadyHint,
  readShortcutMarker,
  writeShortcutMarker,
  SHORTCUT_MARKER_FILE
} from '../manage.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

function parseZipCentralDirectory(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, 'ZIP 必须包含合法 EOCD 尾记录');
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const cdCount = buf.readUInt16LE(eocd + 10);
  const entries = [];
  let pos = cdOffset;
  for (let n = 0; n < cdCount; n++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50, 'Central Directory 签名必须合法');
    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const flags = buf.readUInt16LE(pos + 8);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const extAttr = buf.readUInt32LE(pos + 38);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    entries.push({
      name,
      size: uncompSize,
      hostOS: versionMadeBy >> 8,
      utf8Flag: Boolean(flags & 0x0800),
      unixMode: (extAttr >>> 16) & 0xffff
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

test('【审计回归 P1】POSIX ZIP 打包：正斜杠路径、hostOS=3、.sh 0755 权限、含 LICENSE/README_EN 且不篡改源码文件', async () => {
  const installPs1Path = join(ROOT, 'install.ps1');
  const uninstallPs1Path = join(ROOT, 'uninstall.ps1');
  const beforeInstallStat = await stat(installPs1Path);
  const beforeUninstallStat = await stat(uninstallPs1Path);

  const zipPath = await packageZip();
  assert.ok(existsSync(zipPath), 'packageZip 必须成功生成 ZIP 文件');

  // 确认未原地重写源码中的 .ps1 文件
  const afterInstallStat = await stat(installPs1Path);
  const afterUninstallStat = await stat(uninstallPs1Path);
  assert.equal(afterInstallStat.mtimeMs, beforeInstallStat.mtimeMs, 'packageZip 不得原地修改源码 install.ps1');
  assert.equal(afterUninstallStat.mtimeMs, beforeUninstallStat.mtimeMs, 'packageZip 不得原地修改源码 uninstall.ps1');

  const entries = parseZipCentralDirectory(await readFile(zipPath));
  assert.ok(entries.length > 0, 'ZIP 必须包含打包条目');

  for (const e of entries) {
    assert.equal(e.name.includes('\\'), false, `ZIP 条目路径严禁包含反斜杠: ${e.name}`);
    assert.equal(e.hostOS, 3, `ZIP 条目必须声明 hostOS=3 (Unix): ${e.name}`);
    assert.equal(e.utf8Flag, true, `ZIP 条目必须启用 UTF-8 标志位: ${e.name}`);
  }

  const byName = new Map(entries.map((e) => [e.name, e]));
  for (const required of [
    'antigravity-context-ring/LICENSE',
    'antigravity-context-ring/README.md',
    'antigravity-context-ring/README_EN.md',
    'antigravity-context-ring/plugin.json',
    'antigravity-context-ring/install.sh',
    'antigravity-context-ring/uninstall.sh',
    'antigravity-context-ring/install.ps1',
    'antigravity-context-ring/uninstall.ps1',
    'antigravity-context-ring/manage.mjs',
    'antigravity-context-ring/assets/ring-widget.cjs',
    'antigravity-context-ring/sidecars/ring/main.mjs'
  ]) {
    assert.ok(byName.has(required), `分发包必须包含 ${required}`);
  }

  assert.equal(byName.get('antigravity-context-ring/install.sh').unixMode & 0o777, 0o755, 'install.sh 必须保留 0755 可执行权限');
  assert.equal(byName.get('antigravity-context-ring/uninstall.sh').unixMode & 0o777, 0o755, 'uninstall.sh 必须保留 0755 可执行权限');
  assert.equal(byName.get('antigravity-context-ring/plugin.json').unixMode & 0o777, 0o644, '普通文件必须使用 0644 权限');
  assert.equal(byName.get('antigravity-context-ring/LICENSE').unixMode & 0o777, 0o644, 'LICENSE 必须使用 0644 权限');

  // 确认纯内存构造器也严格规范化反斜杠
  const sampleBuf = createPosixZipBuffer([
    { name: 'pkg\\run.sh', data: Buffer.from('#!/bin/sh\n'), mode: 0o755 },
    { name: 'pkg\\meta.json', data: Buffer.from('{}\n'), mode: 0o644 }
  ]);
  const sampleEntries = parseZipCentralDirectory(sampleBuf);
  assert.equal(sampleEntries[0].name, 'pkg/run.sh');
  assert.equal(sampleEntries[0].unixMode & 0o777, 0o755);
  assert.equal(sampleEntries[1].name, 'pkg/meta.json');
  assert.equal(sampleEntries[1].unixMode & 0o777, 0o644);
});

test('【审计回归 P2】manage.mjs import 安全隔离与未知子命令非零退出', async () => {
  const manageUrl = pathToFileURL(join(ROOT, 'manage.mjs')).href;
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;

  // 即使宿主脚本 argv[2] 恰好是 install/uninstall/status/package，导入 manage.mjs 也绝不触发 CLI 副作用
  for (const word of ['install', 'uninstall', 'status', 'package']) {
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(manageUrl)}); console.log("IMPORT_SAFE_OK");`, word],
      { cwd: ROOT, env: childEnv }
    );
    assert.equal(stdout.trim(), 'IMPORT_SAFE_OK', `import manage.mjs 时 argv[2]=${word} 绝不能自动执行 CLI 动作`);
  }

  // 未知子命令必须以非 0 退出码结束
  let unknownFailed = false;
  try {
    await execFileAsync(process.execPath, [join(ROOT, 'manage.mjs'), 'bogus-subcommand'], { cwd: ROOT, env: childEnv });
  } catch (err) {
    unknownFailed = true;
    assert.notEqual(err.code, 0, '未知子命令必须返回非 0 退出码');
  }
  assert.equal(unknownFailed, true, 'node manage.mjs bogus-subcommand 必须失败退出');
});

test('【审计回归 P3】Windows 进程白名单严格隔离 Antigravity GUI 与无关 Node 进程', () => {
  // 合法 Sidecar：必须命中
  assert.equal(
    isWindowsSidecarCommandLine(
      'node.exe',
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\alice\\.gemini\\config\\plugins\\antigravity-context-ring\\sidecars\\ring\\main.mjs" --sidecar=antigravity-context-ring',
      2001,
      1000
    ),
    true
  );
  assert.equal(
    isWindowsSidecarCommandLine(
      'Antigravity.exe',
      '"C:\\Program Files\\Antigravity\\Antigravity.exe" "C:\\Users\\alice\\.gemini\\config\\plugins\\antigravity-context-ring\\sidecars\\ring\\main.mjs" --sidecar=antigravity-context-ring',
      2002,
      1000
    ),
    true
  );
  assert.equal(
    isWindowsSidecarCommandLine(
      'node.exe',
      'node.exe C:\\Users\\alice\\.gemini\\config\\plugins\\antigravity-context-ring\\sidecars\\ring\\main.mjs',
      2003,
      1000
    ),
    true
  );

  // 误杀防护：Antigravity IDE GUI 通过命令行打开插件源码文件 main.mjs -> 绝不命中！
  assert.equal(
    isWindowsSidecarCommandLine(
      'Antigravity.exe',
      '"C:\\Program Files\\Antigravity\\Antigravity.exe" "E:\\antigravity-context-ring\\sidecars\\ring\\main.mjs"',
      3001,
      1000
    ),
    false,
    'Antigravity.exe GUI 打开插件 main.mjs 时绝不能被误杀'
  );

  // 误杀防护：无词边界匹配 notmain.mjs / 伪造后缀 --sidecar=antigravity-context-ring-fake -> 绝不命中！
  assert.equal(
    isWindowsSidecarCommandLine(
      'node.exe',
      'node.exe C:\\tools\\notmain.mjs --cwd=E:\\antigravity-context-ring',
      3002,
      1000
    ),
    false
  );
  assert.equal(
    isWindowsSidecarCommandLine(
      'node.exe',
      'node.exe C:\\tools\\main.mjs --sidecar=antigravity-context-ring-fake',
      3003,
      1000
    ),
    false
  );
  // 自身 PID 排除
  assert.equal(
    isWindowsSidecarCommandLine(
      'node.exe',
      'node.exe main.mjs --sidecar=antigravity-context-ring',
      1000,
      1000
    ),
    false
  );
});

test('【审计回归 P4】跨平台 HOME/Node22/ps -axww/CDP 提示与包元数据一致性', async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.engines?.node, '>=22.0.0', 'package.json 必须声明 engines.node >=22.0.0');

  const llmsFull = await readFile(join(ROOT, 'docs', 'llms-full.txt'), 'utf8');
  assert.match(llmsFull, /Runtime:\s*Node\.js 22\+/, 'docs/llms-full.txt 必须标注 Node.js 22+');

  const manageSrc = await readFile(join(ROOT, 'manage.mjs'), 'utf8');
  assert.ok(manageSrc.includes("execFileAsync('ps', ['-axww', '-o', 'pid=,command=']"), 'manage.mjs POSIX 进程扫描必须使用 ps -axww 防止 80 列截断');

  const installShSrc = await readFile(join(ROOT, 'install.sh'), 'utf8');
  assert.match(installShSrc, /-lt 22/, 'install.sh 必须校验 Node.js 22+ 主版本');
  assert.equal(installShSrc.includes('\r\n'), false, 'install.sh 必须保持纯 LF 换行符');
  assert.equal(installShSrc.startsWith('\uFEFF'), false, 'install.sh 严禁携带 UTF-8 BOM');

  const uninstallShSrc = await readFile(join(ROOT, 'uninstall.sh'), 'utf8');
  assert.equal(uninstallShSrc.includes('\r\n'), false, 'uninstall.sh 必须保持纯 LF 换行符');
  assert.equal(uninstallShSrc.startsWith('\uFEFF'), false, 'uninstall.sh 严禁携带 UTF-8 BOM');

  // HOME 跨平台优先级
  assert.equal(resolveHomeDir({ USERPROFILE: 'C:\\Users\\win', HOME: '/home/linux' }, 'linux'), '/home/linux');
  assert.equal(resolveHomeDir({ USERPROFILE: 'C:\\Users\\win', HOME: '/home/linux' }, 'darwin'), '/home/linux');
  assert.equal(resolveHomeDir({ USERPROFILE: 'C:\\Users\\win', HOME: '/home/linux' }, 'win32'), 'C:\\Users\\win');

  // Node 22 运行时校验
  assert.equal(checkNodeRuntimeCompatibility({ node: '20.18.0' }, false).ok, false);
  assert.equal(checkNodeRuntimeCompatibility({ node: '22.0.0' }, true).ok, true);

  // macOS/Linux CDP 提示不得出现 Windows 快捷方式文案
  assert.doesNotMatch(getCdpNotReadyHint('darwin'), /快捷方式/);
  assert.match(getCdpNotReadyHint('darwin'), /open -a Antigravity --args --remote-debugging-port=0/);
  assert.doesNotMatch(getCdpNotReadyHint('linux'), /快捷方式/);
  assert.match(getCdpNotReadyHint('linux'), /--remote-debugging-port=0/);
});

test('【审计回归 P5】Windows PowerShell: 通配符方括号路径 (-LiteralPath)、旧 sidecars 清理、opt-out 卸载禁用与快捷方式标记读写', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅在 Windows 环境下验证 PowerShell 安装/卸载行为');
    return;
  }

  const sandboxRoot = join(ROOT, 'dist', 'audit_v115_ps_[bracket]_sandbox');
  const targetDir = join(sandboxRoot, 'plugin_[1]');
  const configFile = join(sandboxRoot, 'config_[1].json');

  await rm(sandboxRoot, { recursive: true, force: true });
  await mkdir(sandboxRoot, { recursive: true });

  try {
    // 1. 预埋旧版本残留文件，验证升级安装会清理旧 sidecars 文件
    const staleFile = join(targetDir, 'sidecars', 'ring', 'stale-removed-module.mjs');
    await mkdir(dirname(staleFile), { recursive: true });
    await writeFile(staleFile, '// stale\n', 'utf8');

    await execFileAsync('powershell', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', join(ROOT, 'install.ps1')
    ], {
      env: { ...process.env, AGY_TEST_TARGET_DIR: targetDir, AGY_TEST_CONFIG_FILE: configFile }
    });

    assert.equal(existsSync(join(targetDir, 'plugin.json')), true, '带方括号路径必须能正常安装');
    assert.equal(existsSync(staleFile), false, '升级安装必须清理旧版本遗留在 sidecars 下的冗余文件');

    // 2. 验证快捷方式标记读写去重
    await writeShortcutMarker(targetDir, ['C:\\Desktop\\Antigravity.lnk', 'c:\\desktop\\antigravity.lnk']);
    const loadedMarker = await readShortcutMarker(targetDir);
    assert.deepEqual(loadedMarker, ['C:\\Desktop\\Antigravity.lnk']);
    assert.equal(existsSync(join(targetDir, SHORTCUT_MARKER_FILE)), true);

    // 3. 模拟 opt-out 安装（config.json 中原本没有 antigravity-context-ring 键），验证 uninstall.ps1 仍写入 enabled: false 并删净方括号目录
    await writeFile(configFile, JSON.stringify({ plugins: { 'other-plugin': { enabled: true } } }, null, 2), 'utf8');
    await execFileAsync('powershell', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', join(ROOT, 'uninstall.ps1')
    ], {
      env: { ...process.env, AGY_TEST_TARGET_DIR: targetDir, AGY_TEST_CONFIG_FILE: configFile }
    });

    assert.equal(existsSync(targetDir), false, '带方括号的插件目录必须被 -LiteralPath 彻底移除');
    const cfgAfter = JSON.parse(await readFile(configFile, 'utf8'));
    assert.equal(cfgAfter.plugins['antigravity-context-ring']?.enabled, false, 'opt-out 安装卸载时也必须写入 enabled: false');
    assert.equal(cfgAfter.plugins['other-plugin']?.enabled, true, '其他插件配置必须完整保留');
  } finally {
    await rm(sandboxRoot, { recursive: true, force: true });
  }
});

test('【审计回归 P6】install.ps1 / uninstall.ps1 编码规范 (UTF-8 BOM + CRLF) 与缺失 node.exe 防护', async () => {
  for (const name of ['install.ps1', 'uninstall.ps1']) {
    const buf = await readFile(join(ROOT, name));
    assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, true, `${name} 必须携带 UTF-8 BOM`);
    const text = buf.toString('utf8');
    assert.ok(text.includes('\r\n'), `${name} 必须使用 CRLF 换行符`);
    assert.equal(/(?<!\r)\n/.test(text), false, `${name} 不得混入裸 LF 换行符`);
  }

  const installPs1 = await readFile(join(ROOT, 'install.ps1'), 'utf8');
  assert.match(installPs1, /Get-Command node\.exe/, 'install.ps1 启动 Sidecar 前必须检测 node.exe 是否存在于 PATH');
  assert.match(installPs1, /Test-IsAntigravityHostRunning/, 'install.ps1 必须过滤无窗口 ELECTRON_RUN_AS_NODE Sidecar 进程');
  assert.match(installPs1, /GetFolderPath\('Desktop'\)/, 'install.ps1 必须通过 GetFolderPath("Desktop") 兼容 OneDrive 重定向桌面');
});
