import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  getContextSnapshot,
  getSessionLsBinding,
  resolveDynamicModelState,
  clearDynamicModelCatalog,
  _getMemoryCacheInfo,
} from '../sidecars/ring/context-service.mjs';
import { processTrajectorySteps, StepType } from '../sidecars/ring/context-calculator.mjs';
import {
  isSameModelFamily,
  isPlanExecutePartnerModel,
  shouldApplyRuntimeLimit,
  resolveCanonicalKey,
  resolveModelFamilyKey,
} from '../sidecars/ring/model-limits.mjs';
import {
  extractTokenAndPid,
  writeDiskCache,
  readDiskCache,
  getDiskCacheFile,
} from '../sidecars/ring/ls-discovery.mjs';
import {
  isContextRingProcess,
  isPosixAntigravityHostExecutable,
} from '../sidecars/ring/main.mjs';

test('【v1.1.5 审计 #9.1】Alt-LS 故障转移后必须绑定重发现得到的 altRef.current，绝不绑定死端口 altLs', async () => {
  _getMemoryCacheInfo().clear();
  const ls1 = { port: 5101, csrfToken: 't1', useTls: false };
  const ls2Dead = { port: 5102, csrfToken: 't2', useTls: false };
  const ls3Live = { port: 5103, csrfToken: 't3', useTls: false };

  let discoverCalls = 0;
  const snap = await getContextSnapshot('cid-v115-alt-failover', true, {
    _ls: ls1,
    _allLs: [ls1, ls2Dead],
    _discoverLanguageServer: async () => {
      discoverCalls++;
      return ls3Live;
    },
    _rpcCall: async (ls, method) => {
      if (ls.port === 5101) {
        const e = new Error('HTTP 404');
        e.statusCode = 404;
        e.retryable = false;
        throw e;
      }
      if (ls.port === 5102) {
        const e = new Error('ECONNREFUSED');
        e.code = 'ECONNREFUSED';
        throw e;
      }
      if (ls.port === 5103 && method === 'GetCascadeTrajectorySteps') {
        return {
          steps: [{
            type: StepType.CHECKPOINT,
            stepIndex: 0,
            metadata: { modelUsage: { model: 'MODEL_PLACEHOLDER_M532', inputTokens: 12000, outputTokens: 200 } }
          }]
        };
      }
      return {};
    }
  });

  assert.equal(snap.ready, true);
  assert.equal(discoverCalls, 1);
  assert.equal(getSessionLsBinding('cid-v115-alt-failover')?.port, 5103, '必须绑定存活的新 LS 端口 5103，绝非死端口 5102');
});

test('【v1.1.5 审计 #9.2】超大轨迹（>50MB）尾部窗口兜底、Alt-LS 故障转移、usage.model 补齐与浮点估算取整', async () => {
  const ls1 = { port: 5201, csrfToken: 't1', useTls: false };
  const ls2 = { port: 5202, csrfToken: 't2', useTls: false };

  // (a) 超过 5000 步时 boundaryProbe 触发 ERR_RESPONSE_TOO_LARGE 必须无缝进入 GeneratorMetadata 降级通道
  _getMemoryCacheInfo().clear();
  let gmCalls = 0;
  const snapBoundaryLarge = await getContextSnapshot('cid-v115-tail-50mb', true, {
    _ls: ls1,
    _rpcCall: async (ref, method, params) => {
      if (method === 'GetCascadeTrajectorySteps') {
        if (params.startIndex < 5000) {
          return {
            steps: Array.from({ length: 1000 }, (_, i) => ({
              stepIndex: params.startIndex + i,
              type: StepType.USER_INPUT,
              userInput: { userResponse: 'step' }
            }))
          };
        }
        const err = new Error('RPC response too large');
        err.code = 'ERR_RESPONSE_TOO_LARGE';
        err.retryable = false;
        throw err;
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        gmCalls++;
        return {
          generatorMetadata: [{
            chatModel: {
              model: 'MODEL_PLACEHOLDER_M532',
              chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 42345.6, maxContextTokens: 512000 } }
            },
            plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' }
          }]
        };
      }
      return {};
    }
  });
  assert.equal(snapBoundaryLarge.ready, true, 'boundaryProbe >50MB 必须降级成功');
  assert.equal(gmCalls, 1);
  assert.equal(snapBoundaryLarge.used, 42346, '浮点 estimatedTokensUsed 必须四舍五入为安全整数，避免被 extractModelUsage 静默丢弃');

  // (b) 已被标记为 oversized 的会话在遇到 404 时必须尝试备选 LS
  const snapAltOversized = await getContextSnapshot('cid-v115-tail-50mb', true, {
    _ls: ls2,
    _allLs: [ls2, ls1],
    _rpcCall: async (ref, method) => {
      const ls = ref.current || ref;
      if (ls.port === 5202) {
        const err = new Error('HTTP 404');
        err.statusCode = 404;
        err.retryable = false;
        throw err;
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        return {
          generatorMetadata: [{
            chatModel: { model: 'MODEL_PLACEHOLDER_M532', usage: { inputTokens: 60000, outputTokens: 200 } },
            plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' }
          }]
        };
      }
      return {};
    }
  });
  assert.equal(snapAltOversized.ready, true, 'oversized 降级通道遇 404 时必须成功切换到备选 LS');
  assert.equal(getSessionLsBinding('cid-v115-tail-50mb')?.port, 5201);

  // (c) usage 缺失 model 字段时必须回填 gmModel，防止跨模型切换误报压缩
  _getMemoryCacheInfo().clear();
  const snapSwitch = await getContextSnapshot('cid-v115-oversized-switch', true, {
    _ls: ls1,
    _rpcCall: async (ref, method) => {
      if (method === 'GetCascadeTrajectorySteps') {
        const err = new Error('RPC response too large');
        err.code = 'ERR_RESPONSE_TOO_LARGE';
        err.retryable = false;
        throw err;
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        return {
          generatorMetadata: [
            { chatModel: { model: 'MODEL_PLACEHOLDER_M532', usage: { inputTokens: 100000, outputTokens: 100 } }, plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } },
            { chatModel: { model: 'MODEL_CLAUDE_4_SONNET', usage: { inputTokens: 40000, outputTokens: 100 } }, plannerConfig: { planModel: 'MODEL_CLAUDE_4_SONNET' } }
          ]
        };
      }
      return {};
    }
  });
  assert.equal(snapSwitch.ready, true);
  assert.equal(snapSwitch.compressionDetected, false, 'usage 补齐 gmModel 后跨模型切换绝不能误报压缩');
});

test('【v1.1.5 审计 #9.4】extractTokenAndPid 严防 *-token 参数劫持并支持 >64 字符长令牌', () => {
  const hijackedLine = '1234 language_server --auth-token=aaaaaaaaaaaaaaaaaaaaaaaaaaaa --csrf_token=bbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const parsed = extractTokenAndPid(hijackedLine);
  assert.equal(parsed?.csrfToken, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbb', '必须精准提取 --csrf_token 而非前序 --auth-token');

  const onlyAuthLine = '1234 language_server --auth-token=aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  assert.equal(extractTokenAndPid(onlyAuthLine), null, '独立的 --auth-token 不得被误判为 CSRF Token');

  const longToken = 'c'.repeat(80);
  const longLine = `5678 language_server --csrf_token=${longToken}`;
  assert.equal(extractTokenAndPid(longLine)?.csrfToken, longToken, '80 字符长 CSRF Token 必须完整保留，不得静默截断为 64 字符');
});

test('【v1.1.5 审计 #9.6】M669 (512K) 与 Flash 3.8 (256K) 模型族隔离 + Hydrogen M432..M434 搭档保护', () => {
  assert.equal(isSameModelFamily('MODEL_PLACEHOLDER_M669', 'MODEL_PLACEHOLDER_M319'), false, 'M669 (512K) 与 Flash 3.8 (256K) 不得同族');
  assert.equal(shouldApplyRuntimeLimit('MODEL_PLACEHOLDER_M319', 'MODEL_PLACEHOLDER_M669', 256_000, 512_000), false, 'M669 的 512K 运行态上限不得覆盖 Flash 3.8 的 256K');
  assert.equal(isSameModelFamily('MODEL_PLACEHOLDER_M669', 'gemini-flash-worker-agy'), true);

  for (const hydroId of ['MODEL_PLACEHOLDER_M432', 'MODEL_PLACEHOLDER_M433', 'MODEL_PLACEHOLDER_M434']) {
    assert.equal(isPlanExecutePartnerModel('MODEL_PLACEHOLDER_M537', hydroId), true, `Orchestrator 与 ${hydroId} 必须识别为 Plan-Execute 搭档`);
  }
});

test('【v1.1.5 审计 #7.1 / #9.10】getContextSnapshot 对非字符串 conversationId 必须安全返回 ready:false 且不抛异常', async () => {
  for (const badCid of [12345, {}, [], true]) {
    const res = await getContextSnapshot(badCid, true, {});
    assert.equal(res.ready, false);
    assert.equal(res.source, 'none');
  }
});

test('【v1.1.5 审计 #8.3 / #9.8】进程匹配与 POSIX 宿主判定严禁误伤 Antigravity IDE GUI 与 language_server', () => {
  // IDE GUI 打开插件 main.mjs 文件（无 --sidecar= 且无 ELECTRON_RUN_AS_NODE）绝不能被识别为 Sidecar
  const guiOpeningMain = '"C:\\Program Files\\Antigravity\\Antigravity.exe" "E:\\antigravity-context-ring\\sidecars\\ring\\main.mjs"';
  assert.equal(isContextRingProcess(guiOpeningMain, 3001, 9999, ''), false, 'IDE GUI 打开 main.mjs 绝不能被误判为 Sidecar');

  // macOS 含空格未加引号的 node 路径与混合大小写插件目录应正常识别
  const macSpaceNode = '/Users/John Doe/bin/node /Users/John Doe/Antigravity-Context-Ring/sidecars/ring/main.mjs --sidecar=antigravity-context-ring';
  assert.equal(isContextRingProcess(macSpaceNode, 3002, 9999, ''), true);

  // POSIX 宿主判定必须排除携带 --override_ide_name antigravity 的 language_server 与普通编辑器
  assert.equal(isPosixAntigravityHostExecutable('/Applications/Antigravity.app/Contents/MacOS/Antigravity'), true);
  assert.equal(isPosixAntigravityHostExecutable('/usr/bin/antigravity --type=renderer'), true);
  assert.equal(isPosixAntigravityHostExecutable('/opt/antigravity/language_server_linux_x64 --override_ide_name antigravity'), false);
  assert.equal(isPosixAntigravityHostExecutable('vim /Users/alice/antigravity-context-ring/README.md'), false);
});

test('【v1.1.5 审计 #9.11】跨页合法相同无 ID 步骤保留 + 长会话尾部合并保留实时新增步骤', async () => {
  _getMemoryCacheInfo().clear();
  const ls = { port: 5301, csrfToken: 't', useTls: false };

  // 1. 跨页合法相同无 ID 步骤（如 page 0 与 page 1 均含 "continue" 用户输入）不得被误删
  const snapCrossPage = await getContextSnapshot('cid-v115-cross-page-noid', true, {
    _ls: ls,
    _rpcCall: async (ref, method, params) => {
      if (method !== 'GetCascadeTrajectorySteps') return {};
      if (params.startIndex === 0) {
        const steps = Array.from({ length: 999 }, (_, i) => ({
          type: StepType.PLANNER_RESPONSE,
          plannerResponse: { response: `Page0-${i}` }
        }));
        steps.push({ type: StepType.USER_INPUT, userInput: { userResponse: 'continue' } });
        return { steps };
      }
      if (params.startIndex === 1000) {
        return {
          steps: [
            { type: StepType.USER_INPUT, userInput: { userResponse: 'continue' } },
            { type: StepType.PLANNER_RESPONSE, plannerResponse: { response: 'Page1-final' } }
          ]
        };
      }
      return { steps: [] };
    }
  });
  assert.equal(snapCrossPage.stepCount, 1002, '第 1 页中与第 0 页同文本的合法无 ID 步骤必须保留，总计 1002 步');

  // 2. 长会话尾部合并期间若服务端在尾页新增超出 authoritativeTotal 的实时步（6500, 6501），必须保留最新步
  _getMemoryCacheInfo().clear();
  const snapLiveTail = await getContextSnapshot('cid-v115-live-tail', true, {
    _ls: ls,
    _rpcCall: async (ref, method, params) => {
      if (method === 'GetAllCascadeTrajectories') {
        return { trajectorySummaries: { 'cid-v115-live-tail': { stepCount: 6500 } } };
      }
      if (method === 'GetCascadeTrajectorySteps') {
        const end = Math.min(params.endIndex, 6502); // 模拟查询期间尾页新增 2 步 (6500, 6501)
        const count = Math.max(0, end - params.startIndex);
        return {
          steps: Array.from({ length: count }, (_, i) => {
            const idx = params.startIndex + i;
            return {
              stepIndex: idx,
              type: StepType.CHECKPOINT,
              metadata: {
                modelUsage: {
                  model: 'MODEL_PLACEHOLDER_M532',
                  inputTokens: 10000 + idx,
                  outputTokens: 10
                }
              }
            };
          })
        };
      }
      return {};
    }
  });
  assert.equal(snapLiveTail.lastStepIndex, 6501, '尾部合并必须保留超出旧 stepCount 的最新实时步 6501');
  assert.equal(snapLiveTail.totalSteps, 6502);
});

test('【v1.1.5 审计 #9.12】压缩检测器规范化模型别名↔枚举，避免同模型不同表示法吞掉真实压缩', () => {
  const res = processTrajectorySteps([
    {
      type: StepType.CHECKPOINT,
      stepIndex: 1,
      metadata: { modelUsage: { model: 'gemini-4-neon-high', inputTokens: 100_000, outputTokens: 100 } }
    },
    {
      type: StepType.CHECKPOINT,
      stepIndex: 2,
      metadata: { modelUsage: { model: 'MODEL_PLACEHOLDER_M532', inputTokens: 30_000, outputTokens: 100 } }
    }
  ]);
  assert.equal(res.compressionDetected, true, 'gemini-4-neon-high 与 MODEL_PLACEHOLDER_M532 属同一规范模型，70K 暴跌必须触发压缩');
  assert.equal(res.compressionDrop, 70_000);
});

test('【v1.1.5 审计 #9.13】未知模型目录拉取失败具备退避冷却 + 多跳动态别名规范化解析', async () => {
  clearDynamicModelCatalog();
  const lsRef = { current: { port: 5401, csrfToken: 't', useTls: false } };
  let calls = 0;
  const failingRpc = async () => {
    calls++;
    throw new Error('RPC timeout');
  };
  await resolveDynamicModelState({ model: 'unknown-brand-new-xyz', isUnknownModel: true, contextLimit: 256_000, contextUsed: 1000 }, lsRef, failingRpc, {});
  await resolveDynamicModelState({ model: 'unknown-brand-new-xyz', isUnknownModel: true, contextLimit: 256_000, contextUsed: 1000 }, lsRef, failingRpc, {});
  assert.equal(calls, 1, '未知模型 GetUserStatus 失败后在冷却期内不得连环重试');

  // 多跳动态别名解析：my-alias -> MODEL_PLACEHOLDER_M999 -> MODEL_PLACEHOLDER_M533 (FAMILY_NEON)
  const aliases = new Map([
    ['my-alias', 'MODEL_PLACEHOLDER_M999'],
    ['MODEL_PLACEHOLDER_M999', 'MODEL_PLACEHOLDER_M533'],
  ]);
  assert.equal(resolveCanonicalKey('my-alias', aliases), 'MODEL_PLACEHOLDER_M533');
  assert.equal(resolveModelFamilyKey('my-alias', aliases), 'FAMILY_NEON');
});

test('【v1.1.5 审计 #9.3 / #9.5 / #9.7 / #9.15】源码加固校验（ps -axww、timeout/maxBuffer、discoverySeq、原子写盘与 unhandledRejection）', () => {
  const lsCode = readFileSync(new URL('../sidecars/ring/ls-discovery.mjs', import.meta.url), 'utf8');
  const mainCode = readFileSync(new URL('../sidecars/ring/main.mjs', import.meta.url), 'utf8');

  assert.ok(lsCode.includes("'-axww'"), 'ls-discovery.mjs 必须使用 ps -axww 防截断');
  assert.ok(lsCode.includes('maxBuffer: CMD_MAX_BUFFER'), 'ls-discovery.mjs 必须设置 maxBuffer');
  assert.ok(lsCode.includes('discoverySeq'), 'ls-discovery.mjs 必须具备单调发现代数守卫');
  assert.ok(lsCode.includes('renameSync(tmpFile, targetFile)'), 'writeDiskCache 必须使用临时文件原子 rename 落盘');

  assert.ok(mainCode.includes("'-axww'"), 'main.mjs 必须使用 ps -axww 防截断');
  assert.ok(mainCode.includes('timeout: PS_TIMEOUT_MS'), 'main.mjs PowerShell 子进程必须配置 timeout 防 WMI 死锁');
  assert.ok(mainCode.includes('maxBuffer: CMD_MAX_BUFFER'), 'main.mjs 子进程必须配置 maxBuffer');
  assert.ok(mainCode.includes("process.on('unhandledRejection'"), 'main.mjs 必须注册兜底 unhandledRejection 处理器');

  // 实测 writeDiskCache 原子写盘读写往返
  const origTarget = process.env.AGY_TEST_TARGET_DIR;
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-v115-atomic-'));
  process.env.AGY_TEST_TARGET_DIR = sandbox;
  try {
    const payload = { port: 49123, csrfToken: 'atomic-test-token-1234567890', useTls: true };
    writeDiskCache(payload);
    assert.equal(existsSync(getDiskCacheFile()), true);
    assert.deepEqual(readDiskCache(), payload);
  } finally {
    if (origTarget !== undefined) process.env.AGY_TEST_TARGET_DIR = origTarget;
    else delete process.env.AGY_TEST_TARGET_DIR;
    rmSync(sandbox, { recursive: true, force: true });
  }
});
