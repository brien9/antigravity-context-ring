import { discoverLanguageServer, discoverAllLanguageServers } from './ls-discovery.mjs';
import { rpcCall, isRetryableRpcError } from './rpc-client.mjs';
import { processTrajectorySteps } from './context-calculator.mjs';
import {
  isKnownModel,
  isCatalogedModel,
  normalizeModelLookupKey,
  getPlatformTruncationLimit,
  isSameModelFamily,
  shouldApplyRuntimeLimit,
  hasCustomLimitOverride,
  resolveStaticCanonicalKey,
} from './model-limits.mjs';

const memoryCache = new Map();
const MEMORY_CACHE_TTL = 8000; // 8秒内存瞬时命中缓存，杜绝重复RPC冲刷
const MAX_MEMORY_CACHE_SIZE = 50; // 对齐前端一级内存缓存上限（50个会话），防止无限驻留

// 备选 LS 强制重扫冷却时间（10s），严守死胡同 15 防止单 LS 环境高频扫盘
const ALT_LS_RESCAN_COOLDOWN_MS = 10_000;
let lastAltLsForceRescanAt = 0;

// 动态模型目录缓存（遇到未知或未编目模型时按需从 LS GetUserStatus 同步，并在运行态自学习限额）
const DYNAMIC_MODEL_CATALOG_TTL_MS = 5 * 60 * 1000;
const DYNAMIC_MODEL_FAILURE_COOLDOWN_MS = 30 * 1000; // 未知模型目录拉取失败或返回空列表时的退避冷却时间，防止每次轮询连环重试
const dynamicModelCatalog = {
  models: new Set(),
  aliases: new Map(),
  limits: new Map(),
  fetchedAt: 0,
  lastAttemptAt: 0,
  lastFailedAt: 0,
};

export function clearDynamicModelCatalog() {
  dynamicModelCatalog.models.clear();
  dynamicModelCatalog.aliases.clear();
  dynamicModelCatalog.limits.clear();
  dynamicModelCatalog.fetchedAt = 0;
  dynamicModelCatalog.lastAttemptAt = 0;
  dynamicModelCatalog.lastFailedAt = 0;
}

function registerDynamicModelToken(token, canonicalModel = '') {
  if (typeof token !== 'string') return;
  const clean = token.trim();
  if (!clean) return;
  dynamicModelCatalog.models.add(clean);
  dynamicModelCatalog.models.add(clean.toUpperCase());
  const norm = normalizeModelLookupKey(clean);
  if (norm) dynamicModelCatalog.models.add(norm);

  if (typeof canonicalModel === 'string' && canonicalModel.trim()) {
    const canonicalClean = canonicalModel.trim();
    dynamicModelCatalog.aliases.set(clean, canonicalClean);
    dynamicModelCatalog.aliases.set(clean.toUpperCase(), canonicalClean);
    if (norm) dynamicModelCatalog.aliases.set(norm, canonicalClean);
  }
}

function registerDynamicModelLimit(token, maxTokens) {
  if (typeof token !== 'string') return;
  const clean = token.trim();
  if (!clean) return;
  const limitNum = Number(maxTokens);
  if (!Number.isSafeInteger(limitNum) || limitNum <= 0) return;
  dynamicModelCatalog.limits.set(clean, limitNum);
  dynamicModelCatalog.limits.set(clean.toUpperCase(), limitNum);
  const norm = normalizeModelLookupKey(clean);
  if (norm) dynamicModelCatalog.limits.set(norm, limitNum);
}

function applyDynamicLimitIfApplicable(calc, candidateModel, options = {}) {
  if (!calc || !candidateModel) return;
  const customLimits = options.customLimits;
  const dynamicAliases = options.dynamicModelAliases || dynamicModelCatalog.aliases;
  const dynamicLimits = options.dynamicModelLimits || dynamicModelCatalog.limits;
  let resolvedLimit = getPlatformTruncationLimit(candidateModel, customLimits, dynamicAliases, dynamicLimits);
  const runtimeLimit = Number(options.runtimeMaxContextTokens);
  const runtimeModel = typeof options.runtimeContextModel === 'string' ? options.runtimeContextModel.trim() : '';
  if (
    !hasCustomLimitOverride(candidateModel, customLimits, dynamicAliases) &&
    shouldApplyRuntimeLimit(candidateModel, runtimeModel, resolvedLimit, runtimeLimit, dynamicAliases)
  ) {
    resolvedLimit = runtimeLimit;
  }
  if (typeof resolvedLimit === 'number' && resolvedLimit > 0 && resolvedLimit !== calc.contextLimit) {
    calc.contextLimit = resolvedLimit;
    const used = Number(calc.contextUsed) || 0;
    calc.usageRatio = Math.min(Math.max(used / resolvedLimit, 0), 1);
    calc.isOverLimit = used >= resolvedLimit;
  }
}

/**
 * 若遇到静态模型表未能精确收录的新模型，按需从 LS GetUserStatus（兼容 GetCascadeModelConfigData）懒同步官方模型列表，
 * 自动消除未来新模型的“未知模型限制”告警并同步远端模型限额（已编目模型或 TTL 命中时 0 次额外 RPC）。
 */
export async function resolveDynamicModelState(calc, lsRef, rpcCaller, options = {}) {
  if (!calc || options._skipDynamicModelLookup) return calc;
  const candidateModel = calc.model || calc.selectedModel || calc.executionModel;
  if (!candidateModel) return calc;

  const dynamicAliases = options.dynamicModelAliases || dynamicModelCatalog.aliases;
  const dynamicModels = options.dynamicKnownModels || dynamicModelCatalog.models;
  const dynamicLimits = options.dynamicModelLimits || dynamicModelCatalog.limits;

  const alreadyCataloged = isCatalogedModel(
    candidateModel,
    options.customLimits,
    dynamicAliases,
    dynamicModels,
    dynamicLimits
  );

  if (!calc.isUnknownModel && alreadyCataloged) {
    applyDynamicLimitIfApplicable(calc, candidateModel, options);
    return calc;
  }

  if (calc.isUnknownModel && alreadyCataloged && isKnownModel(candidateModel, options.customLimits, dynamicModels, dynamicLimits)) {
    calc.isUnknownModel = false;
    applyDynamicLimitIfApplicable(calc, candidateModel, options);
    return calc;
  }

  // 若模型仅通过关键词识别为已知且已有运行态尾游标限额，无需额外发起目录查询
  if (
    !calc.isUnknownModel &&
    Number.isSafeInteger(Number(options.runtimeMaxContextTokens)) &&
    Number(options.runtimeMaxContextTokens) > 0
  ) {
    return calc;
  }

  const now = Date.now();
  if (now - dynamicModelCatalog.fetchedAt < DYNAMIC_MODEL_CATALOG_TTL_MS && dynamicModelCatalog.models.size > 0) {
    if (isCatalogedModel(candidateModel, options.customLimits, dynamicAliases, dynamicModels, dynamicLimits)) {
      calc.isUnknownModel = false;
      applyDynamicLimitIfApplicable(calc, candidateModel, options);
    }
    return calc;
  }

  if (!calc.isUnknownModel && now - dynamicModelCatalog.lastAttemptAt < DYNAMIC_MODEL_CATALOG_TTL_MS) {
    return calc;
  }
  if (
    calc.isUnknownModel &&
    dynamicModelCatalog.lastFailedAt > 0 &&
    now - dynamicModelCatalog.lastFailedAt < DYNAMIC_MODEL_FAILURE_COOLDOWN_MS
  ) {
    return calc;
  }
  dynamicModelCatalog.lastAttemptAt = now;

  try {
    const resp = await rpcCaller(lsRef, 'GetUserStatus', {
      metadata: { ideName: 'antigravity', extensionName: 'antigravity' }
    }, 2500);
    let configs = resp?.userStatus?.cascadeModelConfigData?.clientModelConfigs ||
      resp?.cascadeModelConfigData?.clientModelConfigs ||
      resp?.clientModelConfigs;
    if (!Array.isArray(configs) && resp?.useCascadeModelConfigDataFallback) {
      const fallbackResp = await rpcCaller(lsRef, 'GetCascadeModelConfigData', {
        metadata: { ideName: 'antigravity', extensionName: 'antigravity' }
      }, 2500);
      configs = fallbackResp?.clientModelConfigs || fallbackResp?.cascadeModelConfigData?.clientModelConfigs;
    }
    if (Array.isArray(configs) && configs.length > 0) {
      dynamicModelCatalog.fetchedAt = now;
      dynamicModelCatalog.lastFailedAt = 0;
      for (const cfg of configs) {
        if (!cfg || typeof cfg !== 'object') continue;
        const canonicalModel = typeof cfg.modelOrAlias?.model === 'string' ? cfg.modelOrAlias.model.trim() : '';
        const candidateTokens = [canonicalModel, cfg.modelId, cfg.label]
          .filter(t => typeof t === 'string' && t.trim())
          .map(t => t.trim());
        const rawCfgLimit = cfg.maxContextTokens ?? cfg.maxTokens ?? cfg.contextWindowTokens ?? cfg.modelOrAlias?.maxContextTokens;
        const cfgLimit = (rawCfgLimit !== undefined && rawCfgLimit !== null) ? Number(rawCfgLimit) : NaN;
        const hasExplicitCfgLimit = Number.isSafeInteger(cfgLimit) && cfgLimit > 0;

        let catalogedToken = '';
        for (const tok of candidateTokens) {
          if (isCatalogedModel(tok, options.customLimits, dynamicModelCatalog.aliases, null, dynamicModelCatalog.limits)) {
            catalogedToken = tok;
            break;
          }
        }
        const hasCatalogedLimit = Boolean(catalogedToken);

        let staticCanonical = canonicalModel ? resolveStaticCanonicalKey(canonicalModel) : null;
        if (!staticCanonical) {
          for (const tok of [cfg.modelId, cfg.label]) {
            if (typeof tok === 'string' && tok.trim()) {
              const hit = resolveStaticCanonicalKey(tok.trim());
              if (hit) {
                staticCanonical = hit;
                break;
              }
            }
          }
        }

        const aliasTarget = (!canonicalModel || resolveStaticCanonicalKey(canonicalModel))
          ? canonicalModel
          : (staticCanonical || canonicalModel);
        const resolvedAliasTarget = aliasTarget || canonicalModel;

        registerDynamicModelToken(canonicalModel, resolvedAliasTarget);
        registerDynamicModelToken(cfg.modelId, resolvedAliasTarget);
        registerDynamicModelToken(cfg.label, resolvedAliasTarget);

        if (hasExplicitCfgLimit || hasCatalogedLimit) {
          const effectiveCfgLimit = hasExplicitCfgLimit
            ? cfgLimit
            : getPlatformTruncationLimit(
                catalogedToken,
                options.customLimits,
                dynamicModelCatalog.aliases,
                dynamicModelCatalog.limits
              );
          if (Number.isSafeInteger(effectiveCfgLimit) && effectiveCfgLimit > 0) {
            if (canonicalModel) registerDynamicModelLimit(canonicalModel, effectiveCfgLimit);
            if (cfg.modelId) registerDynamicModelLimit(cfg.modelId, effectiveCfgLimit);
            if (cfg.label) registerDynamicModelLimit(cfg.label, effectiveCfgLimit);
          }
        }
      }
      if (isKnownModel(candidateModel, options.customLimits, dynamicModelCatalog.models, dynamicModelCatalog.limits)) {
        calc.isUnknownModel = false;
        applyDynamicLimitIfApplicable(calc, candidateModel, options);
      }
    } else {
      dynamicModelCatalog.lastFailedAt = now;
    }
  } catch {
    dynamicModelCatalog.lastFailedAt = now;
    // 静默兜底：LS 不支持或超时时保留原状态，不阻塞上下文快照返回
  }
  return calc;
}

/**
 * 通过轻量尾游标 RPC GetCascadeTrajectoryGeneratorMetadata 获取运行态实际下发的 maxContextTokens。
 * 仅当步骤含 sourceTrajectoryStepInfo.metadataIndex 且游标相比缓存有推进时发起 1 次 RPC（includeMessages=false）；
 * 无游标或游标未变化时直接命中缓存，发起 0 次额外 RPC。
 */
export async function resolveRuntimeGeneratorMetadata(lsRef, rpcCaller, targetCascadeId, analysisSteps, cachedRuntimeMeta = null) {
  if (!lsRef || !rpcCaller || !targetCascadeId || !Array.isArray(analysisSteps) || analysisSteps.length === 0) {
    return null;
  }

  let lastMetaIdx = null;
  for (let i = analysisSteps.length - 1; i >= 0; i--) {
    const idx = analysisSteps[i]?.metadata?.sourceTrajectoryStepInfo?.metadataIndex;
    if (Number.isSafeInteger(idx) && idx >= 0) {
      lastMetaIdx = idx;
      break;
    }
  }
  if (lastMetaIdx === null) {
    return null;
  }

  if (
    cachedRuntimeMeta &&
    cachedRuntimeMeta.metadataIndex === lastMetaIdx &&
    Number.isSafeInteger(cachedRuntimeMeta.maxContextTokens) &&
    cachedRuntimeMeta.maxContextTokens > 0
  ) {
    if (cachedRuntimeMeta.gmModel) {
      registerDynamicModelToken(cachedRuntimeMeta.gmModel, cachedRuntimeMeta.gmModel);
      registerDynamicModelLimit(cachedRuntimeMeta.gmModel, cachedRuntimeMeta.maxContextTokens);
    }
    return cachedRuntimeMeta;
  }

  try {
    const gmResp = await rpcCaller(lsRef, 'GetCascadeTrajectoryGeneratorMetadata', {
      cascadeId: targetCascadeId,
      generatorMetadataOffset: lastMetaIdx,
      includeMessages: false
    }, 2500);
    const list = gmResp?.generatorMetadata;
    if (Array.isArray(list) && list.length > 0) {
      const lastGm = list[list.length - 1];
      const gmModel = typeof lastGm?.chatModel?.model === 'string' ? lastGm.chatModel.model.trim() : '';
      const displayName = typeof lastGm?.chatModel?.modelDisplayName === 'string' ? lastGm.chatModel.modelDisplayName.trim() : '';
      const responseModel = typeof lastGm?.chatModel?.responseModel === 'string' ? lastGm.chatModel.responseModel.trim() : '';
      const planModel = typeof lastGm?.plannerConfig?.planModel === 'string' ? lastGm.plannerConfig.planModel.trim() : '';
      const modelName = typeof lastGm?.plannerConfig?.modelName === 'string' ? lastGm.plannerConfig.modelName.trim() : '';
      const rawMax = lastGm?.chatModel?.chatStartMetadata?.contextWindowMetadata?.maxContextTokens;
      const maxTokens = (rawMax !== undefined && rawMax !== null) ? Number(rawMax) : NaN;
      if (Number.isSafeInteger(maxTokens) && maxTokens > 0) {
        const canonical = gmModel || planModel;
        if (gmModel) {
          registerDynamicModelToken(gmModel, gmModel);
          registerDynamicModelLimit(gmModel, maxTokens);
        }
        if (displayName) {
          registerDynamicModelToken(displayName, canonical || displayName);
          registerDynamicModelLimit(displayName, maxTokens);
        }
        if (responseModel) {
          registerDynamicModelToken(responseModel, canonical || responseModel);
          registerDynamicModelLimit(responseModel, maxTokens);
        }
        if (planModel && (!gmModel || isSameModelFamily(planModel, gmModel, dynamicModelCatalog.aliases))) {
          registerDynamicModelToken(planModel, planModel);
          registerDynamicModelLimit(planModel, maxTokens);
          if (modelName) {
            registerDynamicModelToken(modelName, planModel);
            registerDynamicModelLimit(modelName, maxTokens);
          }
        }
        if (canonical) {
          for (const [aliasKey, targetCanonical] of dynamicModelCatalog.aliases.entries()) {
            if (targetCanonical === canonical) {
              registerDynamicModelLimit(aliasKey, maxTokens);
            }
          }
        }
        return {
          metadataIndex: lastMetaIdx,
          gmModel: gmModel || planModel,
          maxContextTokens: maxTokens
        };
      }
    }
  } catch {
    // 静默兜底：RPC 不支持或超时时回退既有缓存或静态阈值，不阻塞快照返回
  }

  return (cachedRuntimeMeta && Number.isSafeInteger(cachedRuntimeMeta.maxContextTokens) && cachedRuntimeMeta.maxContextTokens > 0)
    ? cachedRuntimeMeta
    : null;
}

// 会话级轨迹增量缓存 (Incremental Trajectory Cache)
// 只有可见分屏的活跃会话才会频繁刷新，容量取小值即可；每会话最多驻留 5000 个瘦身后的步骤
const trajectoryCache = new Map();
const MAX_TRAJECTORY_CACHE_SIZE = 50;

// 记忆已确认响应超过 50MB 的超大轨迹，后续刷新直走轻量 GeneratorMetadata 降级通道，避免每 8 秒重复拉取 50MB 流量
const oversizedTrajectories = new Set();
const MAX_OVERSIZED_TRAJECTORIES = 50;

function markOversizedTrajectory(normCid) {
  const key = normalizeCacheCid(normCid);
  if (!key) return;
  if (oversizedTrajectories.has(key)) {
    oversizedTrajectories.delete(key);
  } else if (oversizedTrajectories.size >= MAX_OVERSIZED_TRAJECTORIES) {
    const oldest = oversizedTrajectories.values().next().value;
    if (oldest !== undefined) oversizedTrajectories.delete(oldest);
  }
  oversizedTrajectories.add(key);
}

// 会话与语言服务器实例绑定映射 (Session-to-LanguageServer Binding)
const sessionLsBindings = new Map();
const MAX_SESSION_BINDINGS = 100;

function normalizeCacheCid(normCid) {
  if (!normCid) return '';
  return typeof normCid === 'string' ? normCid.toLowerCase() : String(normCid).toLowerCase();
}

export function getSessionLsBinding(normCid) {
  const key = normalizeCacheCid(normCid);
  if (!key) return null;
  return sessionLsBindings.get(key) || null;
}

export function setSessionLsBinding(normCid, ls) {
  const key = normalizeCacheCid(normCid);
  if (!key || !ls) return;
  if (sessionLsBindings.has(key)) {
    sessionLsBindings.delete(key);
  } else if (sessionLsBindings.size >= MAX_SESSION_BINDINGS) {
    const oldest = sessionLsBindings.keys().next().value;
    if (oldest !== undefined) sessionLsBindings.delete(oldest);
  }
  sessionLsBindings.set(key, ls);
}

export function clearSessionLsBindings(normCid = null) {
  if (normCid) {
    const key = normalizeCacheCid(normCid);
    if (key) sessionLsBindings.delete(key);
  } else {
    sessionLsBindings.clear();
  }
}

export function is404RpcError(err) {
  if (!err) return false;
  if (err.statusCode === 404 || err.code === 404) return true;
  if (err.code === 'not_found' || err.code === 'NOT_FOUND') return true;
  if (typeof err.message === 'string' && (/404/i.test(err.message) || /not[-_ ]?found/i.test(err.message))) {
    return true;
  }
  return false;
}

export function isResponseTooLargeError(err) {
  return Boolean(
    err &&
    (err.code === 'ERR_RESPONSE_TOO_LARGE' ||
      (typeof err.message === 'string' && /response too large/i.test(err.message)))
  );
}

export function getBackendTrajectoryCache(normCid) {
  const key = normalizeCacheCid(normCid);
  if (!key) return null;
  return trajectoryCache.get(key) || null;
}

export function clearBackendTrajectoryCache(normCid = null) {
  if (normCid) {
    const key = normalizeCacheCid(normCid);
    if (key) {
      trajectoryCache.delete(key);
      oversizedTrajectories.delete(key);
    }
  } else {
    trajectoryCache.clear();
    oversizedTrajectories.clear();
  }
}

export function setBackendTrajectoryCache(normCid, entry) {
  const key = normalizeCacheCid(normCid);
  if (!key || !entry) return;
  if (trajectoryCache.has(key)) {
    trajectoryCache.delete(key);
  } else if (trajectoryCache.size >= MAX_TRAJECTORY_CACHE_SIZE) {
    const oldestKey = trajectoryCache.keys().next().value;
    if (oldestKey !== undefined) {
      trajectoryCache.delete(oldestKey);
    }
  }
  trajectoryCache.set(key, entry);
}

export function _getTrajectoryCacheInfo() {
  return {
    size: trajectoryCache.size,
    maxSize: MAX_TRAJECTORY_CACHE_SIZE,
    has: (cid) => cid ? trajectoryCache.has(normalizeCacheCid(cid)) : false,
    clear: () => trajectoryCache.clear()
  };
}

function buildModelHintSignature(options = {}) {
  const selected = typeof options?.selectedModel === 'string' ? options.selectedModel.trim().toLowerCase() : '';
  const fallback = typeof options?.fallbackModel === 'string' ? options.fallbackModel.trim().toLowerCase() : '';
  return `${selected}|${fallback}`;
}

export function getBackendCachedSnapshot(normCid, now = Date.now(), options = {}) {
  if (!normCid) return null;
  const cached = memoryCache.get(normCid);
  if (!cached) return null;
  const modelSig = typeof options === 'string' ? options : buildModelHintSignature(options);
  if (now - cached.time < MEMORY_CACHE_TTL && (cached.modelSig ?? '|') === modelSig) {
    // 命中刷新 LRU 顺序
    memoryCache.delete(normCid);
    memoryCache.set(normCid, cached);
    return cached.result;
  }
  memoryCache.delete(normCid);
  return null;
}

export function setBackendCachedSnapshot(normCid, result, now = Date.now(), options = {}) {
  if (!normCid || !result) return;
  const modelSig = typeof options === 'string' ? options : buildModelHintSignature(options);
  if (memoryCache.has(normCid)) {
    memoryCache.delete(normCid);
  } else if (memoryCache.size >= MAX_MEMORY_CACHE_SIZE) {
    // 优先清理已过期的条目
    for (const [k, v] of memoryCache.entries()) {
      if (now - v.time >= MEMORY_CACHE_TTL) {
        memoryCache.delete(k);
      }
    }
    // 若仍达上限，按 LRU 淘汰最久未访问的会话
    if (memoryCache.size >= MAX_MEMORY_CACHE_SIZE) {
      const oldestKey = memoryCache.keys().next().value;
      if (oldestKey !== undefined) {
        memoryCache.delete(oldestKey);
      }
    }
  }
  memoryCache.set(normCid, { result, time: now, modelSig });
}

function formatK(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return '0K';
  const k = tokens / 1000;
  return `${k.toFixed(1)}K`;
}

/**
 * 格式化输出给 UI 的极简上下文数据模型
 */
export function formatContextResult(calc) {
  if (!calc || !calc.ready) {
    const isAwaiting = Boolean(calc?.awaitingSnapshot);
    const limit = (typeof calc?.contextLimit === 'number' && Number.isFinite(calc.contextLimit) && calc.contextLimit > 0)
      ? calc.contextLimit
      : 256_000;
    return {
      ready: false,
      awaitingSnapshot: isAwaiting,
      used: 0,
      limit,
      ratio: 0,
      usedK: '—',
      limitK: isAwaiting ? formatK(limit) : '—',
      percent: '—',
      tooltip: isAwaiting ? `等待首轮上下文账单 · 上限 ${formatK(limit)}` : '暂无上下文数据',
      isEstimated: false,
      source: isAwaiting ? 'awaiting-snapshot' : 'none',
      compressionDetected: false,
      compressionDrop: 0,
      isOverLimit: false,
      selectedModel: calc?.selectedModel || calc?.model || '',
      executionModel: calc?.executionModel || '',
      checkpointModel: '',
      stepCount: calc?.stepCount || 0,
      lastStepIndex: calc?.lastStepIndex ?? -1,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      isUnknownModel: !!calc?.isUnknownModel,
      isTruncated: !!calc?.isTruncated,
      isWindowed: !!calc?.isWindowed,
      totalSteps: calc?.totalSteps || calc?.stepCount || 0,
      windowStartStep: calc?.windowStartStep || 0,
      modelLimits: Object.fromEntries(dynamicModelCatalog.limits),
    };
  }

  const ratio = Math.min(Math.max(calc.usageRatio || 0, 0), 1);
  const percentNum = (ratio * 100).toFixed(1);
  const usedK = formatK(calc.contextUsed);
  const limitK = formatK(calc.contextLimit);

  // 严格按危害等级排序：平台截断超限 (>=100%) > 临界告警 (>=90%) > 历史上下文压缩 > 步数超长截断 > 未知模型提示
  let tooltip = `${percentNum}% · ${usedK} / ${limitK} 上下文已使用`;
  if (calc.isOverLimit || ratio >= 1) {
    const compressSuffix = calc.compressionDetected ? ` 曾压缩 ${formatK(calc.compressionDrop || 0)}` : '';
    tooltip = `${percentNum}% · ${usedK} / ${limitK} 已达截断阈值${compressSuffix}`;
  } else if (ratio >= 0.90) {
    const compressSuffix = calc.compressionDetected ? ` 曾压缩 ${formatK(calc.compressionDrop || 0)}` : '';
    tooltip = `${percentNum}% · ${usedK} / ${limitK} 接近截断${compressSuffix}`;
  } else if (calc.compressionDetected) {
    const dropK = formatK(calc.compressionDrop || 0);
    tooltip = `${percentNum}% · ${usedK} / ${limitK} 上下文已压缩 释放 ${dropK}`;
  } else if (calc.isTruncated && !calc.isWindowed) {
    tooltip = `${percentNum}% · ${usedK} / ${limitK} 会话数据不完整`;
  } else if (calc.isUnknownModel) {
    const defaultTag = calc.contextLimit && calc.contextLimit !== 256_000 ? `默认${limitK}` : '默认256K';
    tooltip = `${percentNum}% · ${usedK} / ${limitK} 未知模型限制 ${defaultTag}`;
  }
  if (calc.isWindowed) {
    tooltip += ` · 长会话尾部 ${calc.stepCount}/${calc.totalSteps} 步`;
  }

  return {
    ready: true,
    used: calc.contextUsed,
    limit: calc.contextLimit,
    ratio,
    usedK,
    limitK,
    percent: `${percentNum}%`,
    tooltip,
    isEstimated: calc.isEstimated,
    source: calc.source || 'ls-rpc',
    compressionDetected: calc.compressionDetected,
    compressionDrop: calc.compressionDrop,
    isOverLimit: !!calc.isOverLimit,
    selectedModel: calc.selectedModel || calc.model || '',
    executionModel: calc.executionModel || '',
    checkpointModel: calc.checkpointModel || '',
    stepCount: calc.stepCount || 0,
    lastStepIndex: calc.lastStepIndex ?? -1,
    inputTokens: calc.inputTokens || 0,
    outputTokens: calc.outputTokens || 0,
    cacheReadTokens: calc.cacheReadTokens || 0,
    cacheCreationTokens: calc.cacheCreationTokens || 0,
    isUnknownModel: !!calc.isUnknownModel,
    isTruncated: !!calc.isTruncated,
    isWindowed: !!calc.isWindowed,
    totalSteps: calc.totalSteps || calc.stepCount || 0,
    windowStartStep: calc.windowStartStep || 0,
    modelLimits: Object.fromEntries(dynamicModelCatalog.limits),
  };
}

/**
 * 提取轻量 step 指纹，用于跨页首步比对与重复熔断
 * 优先 s?.metadata?.modelApiContentId，次选 s?.stepIndex / s?.id / 复合字符串
 */
export function getStepFingerprint(s) {
  if (!s || typeof s !== 'object') return String(s);
  const meta = s.metadata;
  if (meta?.modelApiContentId !== undefined && meta?.modelApiContentId !== null && meta.modelApiContentId !== '') {
    return `content:${meta.modelApiContentId}`;
  }
  if (s.stepIndex !== undefined && s.stepIndex !== null && s.stepIndex !== '') {
    return `idx:${s.stepIndex}`;
  }
  if (s.id !== undefined && s.id !== null && s.id !== '') {
    return `id:${s.id}`;
  }
  // 复合字符串提取（涵盖时间戳、步骤类型、用户输入、系统消息、Planner文本/思考/工具调用、Token指标等）
  const type = s.type || '';
  const created = (meta?.createdAt !== undefined && meta?.createdAt !== null && meta.createdAt !== '') ? meta.createdAt : '';
  const text = s.userInput?.userResponse ||
               s.plannerResponse?.response ||
               s.plannerResponse?.thinking ||
               s.systemMessage?.message ||
               s.systemMessage?.content ||
               s.systemMessage?.text ||
               '';
  let toolPart = '';
  if (Array.isArray(s.plannerResponse?.toolCalls) && s.plannerResponse.toolCalls.length > 0) {
    toolPart = s.plannerResponse.toolCalls
      .map(tc => `${tc?.name || ''}:${(tc?.argumentsJson || '').slice(0, 30)}`)
      .join(';');
  }
  let metaPart = '';
  if (meta?.toolCallOutputTokens != null) {
    metaPart += `:toolOut=${meta.toolCallOutputTokens}`;
  }
  if (meta?.modelUsage) {
    metaPart += `:usage=${meta.modelUsage.inputTokens || 0}+${meta.modelUsage.outputTokens || 0}`;
  }

  if (created || text || toolPart || metaPart) {
    return `comp:${created}|${type}|${text.slice(0, 60)}|${toolPart.slice(0, 60)}${metaPart}`;
  }

  // 针对无特异字段的对象，安全 JSON 序列化（带 WeakSet 防范循环引用）
  try {
    const seen = new WeakSet();
    const jsonStr = JSON.stringify(s, (k, v) => {
      if (typeof v === 'object' && v !== null) {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    });
    return `json:${type}_${jsonStr.slice(0, 120)}`;
  } catch {
    const keys = Object.keys(s).sort().join(',');
    return `obj:${type}_${keys}`;
  }
}

/**
 * 提取深层内容签名，用于历史回退/重写比对
 */
export function getStepContentSignature(s) {
  if (!s || typeof s !== 'object') return String(s);
  const meta = s.metadata;
  const type = s.type || '';
  const created = (meta?.createdAt !== undefined && meta?.createdAt !== null && meta.createdAt !== '') ? meta.createdAt : '';
  const text = s.userInput?.userResponse ||
               s.plannerResponse?.response ||
               s.plannerResponse?.thinking ||
               s.systemMessage?.message ||
               s.systemMessage?.content ||
               s.systemMessage?.text ||
               '';
  let toolPart = '';
  if (Array.isArray(s.plannerResponse?.toolCalls) && s.plannerResponse.toolCalls.length > 0) {
    toolPart = s.plannerResponse.toolCalls
      .map(tc => `${tc?.name || ''}:${(tc?.argumentsJson || '').slice(0, 30)}`)
      .join(';');
  }
  let metaPart = '';
  if (meta?.toolCallOutputTokens != null) {
    metaPart += `:toolOut=${meta.toolCallOutputTokens}`;
  }
  if (meta?.modelUsage) {
    metaPart += `:usage=${meta.modelUsage.inputTokens || 0}+${meta.modelUsage.outputTokens || 0}`;
  }
  return `${type}|${created}|${text.slice(0, 80)}|${toolPart}|${metaPart}`;
}

/**
 * 提取唯一 stepKey，优先显式唯一键，次选复合指纹
 */
export function extractStepKey(s, occurrence = 0) {
  if (!s || typeof s !== 'object') return String(s);
  const rawExplicit = s.stepIndex ?? s.id ?? s.metadata?.modelApiContentId;
  if (rawExplicit !== undefined && rawExplicit !== null && rawExplicit !== '') {
    return String(rawExplicit);
  }
  const fp = getStepFingerprint(s);
  return `${fp}#${occurrence}`;
}

/**
 * 步骤稳定身份（仅含生成后不再变化的字段）：用于增量拼接的连续性校验。
 * 刻意排除 response/thinking/modelUsage/toolCallOutputTokens 等流式生成过程中会持续变化的字段，
 * 否则正在生成的尾步每次轮询都会被误判为“历史被改写”，导致增量缓存在活跃回合几乎永远回退全量。
 * 历史回退/重写会产生新的 createdAt，因此仍可被识别。
 */
export function getStableStepIdentity(s) {
  if (!s || typeof s !== 'object') return String(s);
  const meta = s.metadata;
  const explicit = s.stepIndex ?? s.id ?? meta?.modelApiContentId ?? '';
  const created = meta?.createdAt ?? '';
  return `${explicit}|${s.type || ''}|${created}`;
}

const pickDefined = (src, keys) => {
  const out = {};
  let has = false;
  for (const k of keys) {
    if (src[k] !== undefined) {
      out[k] = src[k];
      has = true;
    }
  }
  return has ? out : null;
};

/**
 * 步骤瘦身投影：只保留上下文计算、指纹去重与连续性校验实际读取的字段。
 * 工具结果类步骤可能携带数十 KB 的文件内容/命令输出，增量缓存若原样驻留
 * （最多 N 个会话 × 5000 步）会让 Sidecar 内存膨胀到数百 MB。
 * 对完全不含已知字段的异常对象保持原样，避免指纹退化碰撞。
 */
export function projectStep(s) {
  if (!s || typeof s !== 'object') return s;
  const out = {};
  let known = false;
  for (const k of ['type', 'stepIndex', 'id']) {
    if (s[k] !== undefined) {
      out[k] = s[k];
      known = true;
    }
  }
  const meta = s.metadata;
  if (meta && typeof meta === 'object') {
    const m = pickDefined(meta, ['generatorModel', 'toolCallOutputTokens', 'modelUsage', 'modelApiContentId', 'createdAt']);
    const pm = m || {};
    if (meta.requestedModel && typeof meta.requestedModel === 'object') {
      pm.requestedModel = { model: meta.requestedModel.model };
    }
    const rawMetaIdx = meta.sourceTrajectoryStepInfo?.metadataIndex;
    if (Number.isSafeInteger(rawMetaIdx) && rawMetaIdx >= 0) {
      pm.sourceTrajectoryStepInfo = { metadataIndex: rawMetaIdx };
    }
    if (m || pm.requestedModel || pm.sourceTrajectoryStepInfo) {
      out.metadata = pm;
      known = true;
    }
  }
  const ui = s.userInput;
  if (ui && typeof ui === 'object') {
    const u = {};
    if (ui.userResponse !== undefined) u.userResponse = ui.userResponse;
    const pc = ui.userConfig?.plannerConfig;
    if (pc && typeof pc === 'object') {
      u.userConfig = { plannerConfig: { planModel: pc.planModel, modelName: pc.modelName } };
    }
    out.userInput = u;
    known = true;
  }
  const sm = s.systemMessage;
  if (sm && typeof sm === 'object') {
    const m = pickDefined(sm, ['message', 'content', 'text']);
    if (m) {
      out.systemMessage = m;
      known = true;
    }
  }
  const pr = s.plannerResponse;
  if (pr && typeof pr === 'object') {
    const p = pickDefined(pr, ['response', 'thinking']) || {};
    if (Array.isArray(pr.toolCalls)) {
      p.toolCalls = pr.toolCalls.map(tc => (tc && typeof tc === 'object')
        ? { name: tc.name, argumentsJson: tc.argumentsJson }
        : tc);
    }
    out.plannerResponse = p;
    known = true;
  }
  return known ? out : s;
}

/**
 * 带单次重连自愈的 RPC 调用封装（配合 ls-discovery 乐观缓存）
 * 仅连接级故障或 CSRF 鉴权失败才强制重新发现，业务错误（如 404 会话不存在）直接抛出，
 * 避免每次轮询都拉起 PowerShell/netstat 全量扫描却依然失败的空转。
 * @param {Object} [deps] - 可注入依赖（仅供测试）：{ rpcCall, discoverLanguageServer }
 */
export async function rpcCallWithRetry(lsRef, method, params, timeoutMs, deps = {}) {
  const call = deps.rpcCall || rpcCall;
  const discover = deps.discoverLanguageServer || discoverLanguageServer;
  try {
    return await call(lsRef.current, method, params, timeoutMs);
  } catch (err) {
    if (!isRetryableRpcError(err)) throw err;
    lsRef.forceDiscoveredInRequest = true;
    lastAltLsForceRescanAt = Date.now();
    const refreshedLs = await discover(true);
    if (!refreshedLs) {
      err.discoveryExhausted = true;
      lsRef.current = null;
      throw err;
    }
    lsRef.current = refreshedLs;
    return await call(lsRef.current, method, params, timeoutMs);
  }
}

/**
 * 获取指定会话的上下文监控快照
 * @param {string|null} conversationId - 当前活跃输入框所处的会话 ID
 * @param {boolean} [force=false] - 是否强制穿透 8s 内存短时缓存，获取最新轨迹
 * @param {Object} [options={}] - 可选配置（如 selectedModel、fallbackModel 等）
 * @returns {Promise<Object>}
 */
export async function getContextSnapshot(conversationId = null, force = false, options = {}) {
  let resolvedNormCid = null;
  try {
    if (conversationId !== null && conversationId !== undefined && typeof conversationId !== 'string') {
      return formatContextResult({ ready: false });
    }
    resolvedNormCid = conversationId ? conversationId.toLowerCase() : null;
    const normCid = resolvedNormCid;
    const safeOptions = (options && typeof options === 'object') ? options : {};
    options = safeOptions;
    const modelSig = buildModelHintSignature(options);
    const now = Date.now();
    if (normCid && !force) {
      const hit = getBackendCachedSnapshot(normCid, now, modelSig);
      if (hit) return hit;
    }
    const boundLs = normCid ? getSessionLsBinding(normCid) : null;
    const initialLs = options._ls || boundLs || (await discoverLanguageServer(false));
    if (!initialLs) {
      if (resolvedNormCid) clearSessionLsBindings(resolvedNormCid);
      return formatContextResult({ ready: false });
    }
    const lsRef = { current: initialLs };
    const rpcCaller = (target, method, params, timeout) => {
      if (options._discoverLanguageServer) {
        return rpcCallWithRetry(target, method, params, timeout, {
          rpcCall: options._rpcCall,
          discoverLanguageServer: options._discoverLanguageServer
        });
      }
      if (options._rpcCall) {
        return options._rpcCall(target, method, params, timeout);
      }
      return rpcCallWithRetry(target, method, params, timeout);
    };

    const extractUniqueAltServers = (list, currentLs) => {
      if (!Array.isArray(list)) return [];
      const seenPorts = new Set();
      if (currentLs?.port) seenPorts.add(currentLs.port);
      const uniqueAlts = [];
      for (const s of list) {
        if (!s || !s.port) continue;
        if (!seenPorts.has(s.port)) {
          seenPorts.add(s.port);
          uniqueAlts.push(s);
        }
      }
      return uniqueAlts;
    };

    const getAlternativeServers = async (currentLs) => {
      if (options._allLs) {
        return extractUniqueAltServers(options._allLs, currentLs);
      }
      const discoverAll = options._discoverAllLanguageServers || discoverAllLanguageServers;
      const canCallRealDiscovery = Boolean(options._discoverAllLanguageServers || (!options._ls && !options._rpcCall));
      if (!canCallRealDiscovery) {
        return [];
      }
      // 先读 60s 发现缓存；若过滤当前 LS 后无可用备选且距上次强制重扫已满 10s 冷却期
      // （且当前请求尚未执行过 force 发现，严守死胡同 15 防二次扫盘），允许触发一次 discoverAll(true) 发现新启动的 LS。
      let all = await discoverAll(false);
      let uniqueAlts = extractUniqueAltServers(all, currentLs);
      const nowTs = Date.now();
      if (
        uniqueAlts.length === 0 &&
        !lsRef.forceDiscoveredInRequest &&
        nowTs - lastAltLsForceRescanAt >= ALT_LS_RESCAN_COOLDOWN_MS
      ) {
        lastAltLsForceRescanAt = nowTs;
        lsRef.forceDiscoveredInRequest = true;
        all = await discoverAll(true);
        uniqueAlts = extractUniqueAltServers(all, currentLs);
      }
      return uniqueAlts;
    };

    let targetCascadeId = conversationId;

    // 如果前端未提供有效 conversationId，则 fallback 查询最新活跃轨迹
    if (!targetCascadeId) {
      let resp = null;
      try {
        resp = await rpcCaller(lsRef, 'GetAllCascadeTrajectories', {
          metadata: { ideName: 'antigravity', extensionName: 'antigravity' }
        }, 4000);
      } catch (err) {
        if (!is404RpcError(err) && !isRetryableRpcError(err)) {
          // 静默容错，后续尝试备选 LS
        }
      }
      let summaries = resp?.trajectorySummaries || {};
      let entries = Object.entries(summaries);

      // 如果当前 LS 没有轨迹，自动尝试备选存活 LS
      if (entries.length === 0) {
        const altServers = await getAlternativeServers(lsRef.current);
        for (const altLs of altServers) {
          const altRef = { current: altLs, forceDiscoveredInRequest: lsRef.forceDiscoveredInRequest };
          try {
            const altResp = await rpcCaller(altRef, 'GetAllCascadeTrajectories', {
              metadata: { ideName: 'antigravity', extensionName: 'antigravity' }
            }, 4000);
            const altSummaries = altResp?.trajectorySummaries || {};
            const altEntries = Object.entries(altSummaries);
            if (altEntries.length > 0 && altRef.current) {
              lsRef.current = altRef.current;
              entries = altEntries;
              break;
            }
          } catch {} finally {
            if (altRef.forceDiscoveredInRequest) {
              lsRef.forceDiscoveredInRequest = true;
            }
          }
        }
      }

      if (entries.length > 0) {
        entries.sort((a, b) => {
          const tA = a[1]?.lastModifiedTime || '';
          const tB = b[1]?.lastModifiedTime || '';
          return tB.localeCompare(tA);
        });
        targetCascadeId = entries[0][0];
        resolvedNormCid = targetCascadeId.toLowerCase();
        setSessionLsBinding(resolvedNormCid, lsRef.current);
      }
    }

    if (!targetCascadeId) {
      return formatContextResult({ ready: false });
    }

    // Fallback 解析出 targetCascadeId 后，二次检查内存缓存避免重复全量拉取
    resolvedNormCid = targetCascadeId.toLowerCase();
    if (!normCid && !force) {
      const hit = getBackendCachedSnapshot(resolvedNormCid, Date.now(), modelSig);
      if (hit) return hit;
    }

    const cachedTraj = getBackendTrajectoryCache(resolvedNormCid);

    // 固定 1000 步等长分页。常规会话完整读取；超长会话仅读取最新尾部窗口，
    // 避免“只分析最早 5000 步、最新 Checkpoint 永远看不到”的失真。
    const PAGE_SIZE = 1000;
    const MAX_PREFIX_PAGES = 5;
    const MAX_PREFIX_STEPS = PAGE_SIZE * MAX_PREFIX_PAGES;
    const TAIL_WINDOW_STEPS = 5000;

    const fetchPage = async (pageStart) => {
      const stepsResp = await rpcCaller(lsRef, 'GetCascadeTrajectorySteps', {
        cascadeId: targetCascadeId,
        startIndex: pageStart,
        endIndex: pageStart + PAGE_SIZE
      }, 8000);
      return Array.isArray(stepsResp?.steps) ? stepsResp.steps : [];
    };

    const fetchOversizedTrajectoryFallback = async () => {
      const fetchGmFromTarget = async (targetRef) => {
        let totalStepsCount = 0;
        let totalGmCount = 0;
        try {
          const trajResp = await rpcCaller(targetRef, 'GetCascadeTrajectory', {
            cascadeId: targetCascadeId
          }, 5000);
          const rawTotalSteps = Number(trajResp?.numTotalSteps);
          if (Number.isSafeInteger(rawTotalSteps) && rawTotalSteps > 0) {
            totalStepsCount = rawTotalSteps;
          }
          const rawTotalGm = Number(trajResp?.numTotalGeneratorMetadata);
          if (Number.isSafeInteger(rawTotalGm) && rawTotalGm > 0) {
            totalGmCount = rawTotalGm;
          }
        } catch {}

        const gmOffset = (Number.isSafeInteger(totalGmCount) && totalGmCount > 200)
          ? (totalGmCount - 200)
          : 0;
        const gmResp = await rpcCaller(targetRef, 'GetCascadeTrajectoryGeneratorMetadata', {
          cascadeId: targetCascadeId,
          generatorMetadataOffset: gmOffset,
          includeMessages: false
        }, 5000);
        return {
          numTotalSteps: totalStepsCount,
          list: gmResp?.generatorMetadata
        };
      };

      let numTotalSteps = 0;
      let list = null;
      let needsAltFallback = false;
      try {
        const primary = await fetchGmFromTarget(lsRef);
        numTotalSteps = primary.numTotalSteps;
        list = primary.list;
        if (!Array.isArray(list) || list.length === 0) {
          needsAltFallback = true;
        }
      } catch (gmErr) {
        if (is404RpcError(gmErr) || isRetryableRpcError(gmErr)) {
          needsAltFallback = true;
        } else {
          return formatContextResult({ ready: false });
        }
      }

      if (needsAltFallback) {
        const altServers = await getAlternativeServers(lsRef.current);
        for (const altLs of altServers) {
          const altRef = { current: altLs, forceDiscoveredInRequest: lsRef.forceDiscoveredInRequest };
          try {
            const altRes = await fetchGmFromTarget(altRef);
            if (Array.isArray(altRes.list) && altRes.list.length > 0 && altRef.current) {
              lsRef.current = altRef.current;
              setSessionLsBinding(resolvedNormCid, altRef.current);
              numTotalSteps = altRes.numTotalSteps;
              list = altRes.list;
              needsAltFallback = false;
              break;
            }
          } catch {} finally {
            if (altRef.forceDiscoveredInRequest) {
              lsRef.forceDiscoveredInRequest = true;
            }
          }
        }
      }

      if (!Array.isArray(list) || list.length === 0) {
        if (needsAltFallback) {
          oversizedTrajectories.delete(resolvedNormCid);
          clearSessionLsBindings(resolvedNormCid);
        }
        return formatContextResult({ ready: false });
      }

      const syntheticSteps = [];
      let seqIdx = 0;
      let latestRuntimeLimit;
      let latestRuntimeModel = '';

      for (const gm of list) {
        if (!gm || typeof gm !== 'object') continue;
        const gmModel = typeof gm?.chatModel?.model === 'string' ? gm.chatModel.model.trim() : '';
        const displayName = typeof gm?.chatModel?.modelDisplayName === 'string' ? gm.chatModel.modelDisplayName.trim() : '';
        const responseModel = typeof gm?.chatModel?.responseModel === 'string' ? gm.chatModel.responseModel.trim() : '';
        const planModel = typeof gm?.plannerConfig?.planModel === 'string' ? gm.plannerConfig.planModel.trim() : '';
        const modelName = typeof gm?.plannerConfig?.modelName === 'string' ? gm.plannerConfig.modelName.trim() : '';
        const cw = gm?.chatModel?.chatStartMetadata?.contextWindowMetadata;
        const rawMax = cw?.maxContextTokens;
        const maxTokens = (rawMax !== undefined && rawMax !== null) ? Number(rawMax) : NaN;
        if (Number.isSafeInteger(maxTokens) && maxTokens > 0) {
          latestRuntimeLimit = maxTokens;
          latestRuntimeModel = gmModel || planModel;
          const canonical = gmModel || planModel;
          if (gmModel) {
            registerDynamicModelToken(gmModel, gmModel);
            registerDynamicModelLimit(gmModel, maxTokens);
          }
          if (displayName) {
            registerDynamicModelToken(displayName, canonical || displayName);
            registerDynamicModelLimit(displayName, maxTokens);
          }
          if (responseModel) {
            registerDynamicModelToken(responseModel, canonical || responseModel);
            registerDynamicModelLimit(responseModel, maxTokens);
          }
          if (planModel && (!gmModel || isSameModelFamily(planModel, gmModel, dynamicModelCatalog.aliases))) {
            registerDynamicModelToken(planModel, planModel);
            registerDynamicModelLimit(planModel, maxTokens);
            if (modelName) {
              registerDynamicModelToken(modelName, planModel);
              registerDynamicModelLimit(modelName, maxTokens);
            }
          }
        }

        if (planModel) {
          syntheticSteps.push({
            type: 'CORTEX_STEP_TYPE_USER_INPUT',
            stepIndex: seqIdx++,
            userInput: {
              userResponse: '',
              userConfig: { plannerConfig: { planModel } }
            }
          });
        }

        const usage = gm?.chatModel?.usage;
        const hasUsageTokens = usage && typeof usage === 'object' && (
          Number(usage.inputTokens) > 0 ||
          Number(usage.cacheReadTokens) > 0 ||
          Number(usage.cacheCreationTokens) > 0 ||
          Number(usage.outputTokens) > 0
        );
        if (hasUsageTokens) {
          const normalizedUsage = (typeof usage.model === 'string' && usage.model.trim())
            ? usage
            : { ...usage, model: gmModel || planModel };
          syntheticSteps.push({
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            stepIndex: seqIdx++,
            metadata: {
              generatorModel: gmModel || planModel,
              modelUsage: normalizedUsage
            }
          });
        } else {
          const rawEstUsed = Number(cw?.estimatedTokensUsed);
          const estUsed = Number.isFinite(rawEstUsed) ? Math.round(rawEstUsed) : NaN;
          if (Number.isSafeInteger(estUsed) && estUsed > 0) {
            syntheticSteps.push({
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              stepIndex: seqIdx++,
              metadata: {
                generatorModel: gmModel || planModel,
                modelUsage: {
                  model: gmModel || planModel,
                  inputTokens: estUsed,
                  outputTokens: 0,
                  cacheReadTokens: 0,
                  cacheCreationTokens: 0
                }
              }
            });
          }
        }
      }

      if (syntheticSteps.length === 0) {
        return formatContextResult({ ready: false });
      }
      if (numTotalSteps > 0) {
        const lastStep = syntheticSteps[syntheticSteps.length - 1];
        lastStep.stepIndex = Math.max(lastStep.stepIndex, numTotalSteps - 1);
      }

      const calcOptions = {
        ...options,
        dynamicKnownModels: options.dynamicKnownModels || dynamicModelCatalog.models,
        dynamicModelAliases: options.dynamicModelAliases || dynamicModelCatalog.aliases,
        dynamicModelLimits: options.dynamicModelLimits || dynamicModelCatalog.limits,
        runtimeMaxContextTokens: latestRuntimeLimit,
        runtimeContextModel: latestRuntimeModel,
        isTruncated: false,
        isWindowed: false,
        totalSteps: numTotalSteps || syntheticSteps.length,
        windowStartStep: 0,
        initialCompressionDetected: false,
        initialCompressionDrop: 0,
      };
      const calc = processTrajectorySteps(syntheticSteps, calcOptions);
      await resolveDynamicModelState(calc, lsRef, rpcCaller, calcOptions);
      const result = formatContextResult(calc);
      if (result && result.ready) {
        result.cid = targetCascadeId;
        result.conversationId = targetCascadeId;
        markOversizedTrajectory(resolvedNormCid);
        setBackendCachedSnapshot(resolvedNormCid, result, Date.now(), modelSig);
        setSessionLsBinding(resolvedNormCid, lsRef.current);
      }
      return result;
    };

    if (oversizedTrajectories.has(resolvedNormCid)) {
      return await fetchOversizedTrajectoryFallback();
    }

    // 全量拉取执行器（冷启动或增量守卫失效回退时调用）
    const executeFullFetch = async () => {
      const seenStepKeys = new Set();
      const seenPageSignatures = new Set();
      const globalFingerprintCounts = new Map();
      const prefixSteps = [];
      let startIndex = 0;
      let prefixPageFullAtCap = false;

      const appendPageSteps = (pageSteps, pageStartIndex, target = prefixSteps) => {
        // 检测服务端忽略 startIndex 重复吐出整页无 ID 步骤的死循环（整页指纹签名命中既有页时立即短路熔断）
        let hasAnyExplicitId = false;
        const pageFps = new Array(pageSteps.length);
        for (let i = 0; i < pageSteps.length; i++) {
          const s = pageSteps[i];
          const rawExplicit = s ? (s.stepIndex ?? s.id ?? s.metadata?.modelApiContentId) : null;
          if (rawExplicit !== undefined && rawExplicit !== null && rawExplicit !== '') {
            hasAnyExplicitId = true;
          } else {
            pageFps[i] = getStepFingerprint(s);
          }
        }
        if (!hasAnyExplicitId && pageSteps.length > 0) {
          const pageSig = `${pageSteps.length}:${pageFps.join('\u0001')}`;
          if (seenPageSignatures.has(pageSig)) {
            return 0;
          }
          seenPageSignatures.add(pageSig);
        }

        let addedInPage = 0;
        for (let sIdx = 0; sIdx < pageSteps.length; sIdx++) {
          const s = pageSteps[sIdx];
          // 第三道防线（严防跨页首步碰撞与重复熔断）：
          // 优先显式唯一键；若无显式 ID，采用复合指纹 + 跨页全局频次计数（occurrence），避免后续页中合法同内容步骤碰撞丢步。
          let stepKey;
          const rawExplicit = s ? (s.stepIndex ?? s.id ?? s.metadata?.modelApiContentId) : null;
          const explicitKey = (rawExplicit !== undefined && rawExplicit !== null && rawExplicit !== '') ? rawExplicit : null;
          if (explicitKey != null) {
            stepKey = String(explicitKey);
          } else {
            const fp = pageFps[sIdx] ?? getStepFingerprint(s);
            const count = globalFingerprintCounts.get(fp) || 0;
            globalFingerprintCounts.set(fp, count + 1);
            stepKey = `${fp}#${count}`;
          }

          if (!seenStepKeys.has(stepKey)) {
            seenStepKeys.add(stepKey);
            target.push(s);
            addedInPage++;
          }
        }
        return addedInPage;
      };

      for (let page = 0; page < MAX_PREFIX_PAGES; page++) {
        let pageSteps = [];
        if (page === 0) {
          let needsFallback = false;
          try {
            pageSteps = await fetchPage(startIndex);
            if (!pageSteps || pageSteps.length === 0) {
              needsFallback = true;
            }
          } catch (fetchErr) {
            if (isResponseTooLargeError(fetchErr)) {
              return await fetchOversizedTrajectoryFallback();
            }
            if (is404RpcError(fetchErr) || isRetryableRpcError(fetchErr)) {
              needsFallback = true;
            } else {
              throw fetchErr;
            }
          }

          if (needsFallback) {
            const altServers = await getAlternativeServers(lsRef.current);
            for (const altLs of altServers) {
              const altRef = { current: altLs, forceDiscoveredInRequest: lsRef.forceDiscoveredInRequest };
              try {
                const altResp = await rpcCaller(altRef, 'GetCascadeTrajectorySteps', {
                  cascadeId: targetCascadeId,
                  startIndex: 0,
                  endIndex: PAGE_SIZE
                }, 8000);
                const altSteps = Array.isArray(altResp?.steps) ? altResp.steps : [];
                if (altSteps.length > 0 && altRef.current) {
                  lsRef.current = altRef.current;
                  setSessionLsBinding(resolvedNormCid, altRef.current);
                  pageSteps = altSteps;
                  needsFallback = false;
                  break;
                } else {
                  try {
                    const sumResp = await rpcCaller(altRef, 'GetAllCascadeTrajectories', {
                      metadata: { ideName: 'antigravity', extensionName: 'antigravity' }
                    }, 4000);
                    const altSums = sumResp?.trajectorySummaries || {};
                    if ((altSums[targetCascadeId] || Object.keys(altSums).some(k => k.toLowerCase() === resolvedNormCid)) && altRef.current) {
                      lsRef.current = altRef.current;
                      setSessionLsBinding(resolvedNormCid, altRef.current);
                      pageSteps = altSteps;
                      needsFallback = false;
                      break;
                    }
                  } catch {}
                }
              } catch {} finally {
                if (altRef.forceDiscoveredInRequest) {
                  lsRef.forceDiscoveredInRequest = true;
                }
              }
            }
            if (needsFallback) {
              clearSessionLsBindings(resolvedNormCid);
            }
          }
        } else {
          try {
            pageSteps = await fetchPage(startIndex);
          } catch (fetchErr) {
            if (isResponseTooLargeError(fetchErr)) {
              return await fetchOversizedTrajectoryFallback();
            }
            throw fetchErr;
          }
        }

        if (pageSteps.length === 0) break;

        const addedInPage = appendPageSteps(pageSteps, startIndex);
        if (addedInPage === 0) break;
        if (page === 0 && pageSteps.length > PAGE_SIZE) break;
        if (pageSteps.length < PAGE_SIZE) break;

        if (page === MAX_PREFIX_PAGES - 1) {
          prefixPageFullAtCap = true;
          break;
        }
        startIndex += pageSteps.length;
      }

      let analysisSteps = prefixSteps;
      let isTruncated = false;
      let isWindowed = false;
      let totalSteps = prefixSteps.length;
      let windowStartStep = 0;
      let allSteps = [...prefixSteps];

      if (prefixSteps.length === MAX_PREFIX_STEPS && prefixPageFullAtCap) {
        // 单步前瞻只用于区分“恰好 5000 步”与“超过 5000 步”，不把 5001 当作粗略截断证据。
        let boundaryProbe;
        try {
          boundaryProbe = await fetchPage(MAX_PREFIX_STEPS);
        } catch (probeErr) {
          if (isResponseTooLargeError(probeErr)) {
            return await fetchOversizedTrajectoryFallback();
          }
          throw probeErr;
        }
        if (boundaryProbe.length === 0) {
          totalSteps = MAX_PREFIX_STEPS;
        } else {
          let authoritativeTotal = null;
          try {
            const summariesResp = await rpcCaller(lsRef, 'GetAllCascadeTrajectories', {
              metadata: { ideName: 'antigravity', extensionName: 'antigravity' }
            }, 4000);
            const summaries = summariesResp?.trajectorySummaries || {};
            const summary = summaries[targetCascadeId] ||
              Object.entries(summaries).find(([cid]) => cid.toLowerCase() === targetCascadeId.toLowerCase())?.[1];
            const rawTotal = summary?.stepCount;
            const parsedTotal = (typeof rawTotal === 'number' || typeof rawTotal === 'string') ? Number(rawTotal) : NaN;
            if (Number.isSafeInteger(parsedTotal) && parsedTotal > MAX_PREFIX_STEPS) {
              authoritativeTotal = parsedTotal;
            }
          } catch {}

          if (authoritativeTotal !== null) {
            totalSteps = authoritativeTotal;
            const tailStart = Math.max(0, totalSteps - TAIL_WINDOW_STEPS);

            // 离尾部不足 5000 步时，前缀与尾部会重叠：按真实步号合并去重，并保留查询期间实时新增的尾部步骤。
            const indexed = new Map();
            const putIndexed = (step, fallbackIndex) => {
              const actual = (Number.isSafeInteger(step?.stepIndex) && step.stepIndex >= 0)
                ? step.stepIndex
                : fallbackIndex;
              if (actual >= tailStart && !indexed.has(actual)) {
                indexed.set(actual, step);
                if (actual + 1 > totalSteps) {
                  totalSteps = actual + 1;
                }
              }
            };
            prefixSteps.forEach((step, i) => putIndexed(step, i));
            boundaryProbe.forEach((step, i) => putIndexed(step, MAX_PREFIX_STEPS + i));

            // 修复 tailStart <= 5000 时的重叠分页拉取逻辑：
            // boundaryProbe 已经拉取了 MAX_PREFIX_STEPS 到 MAX_PREFIX_STEPS + boundaryProbe.length，
            // 故尾部拉取游标必须从已拉取步数与 tailStart 的较大值开始，杜绝第 5000 步附近重复拉取！
            let tailCursor = Math.max(MAX_PREFIX_STEPS + boundaryProbe.length, tailStart);
            while (tailCursor < totalSteps) {
              let pageSteps;
              try {
                pageSteps = await fetchPage(tailCursor);
              } catch (tailErr) {
                if (isResponseTooLargeError(tailErr)) {
                  return await fetchOversizedTrajectoryFallback();
                }
                throw tailErr;
              }
              if (pageSteps.length === 0) break;
              pageSteps.forEach((step, i) => putIndexed(step, tailCursor + i));
              tailCursor += pageSteps.length;
              if (pageSteps.length < PAGE_SIZE) break;
            }

            const sortedEntries = Array.from(indexed.entries()).sort((a, b) => a[0] - b[0]);
            const trimmedEntries = sortedEntries.length > TAIL_WINDOW_STEPS
              ? sortedEntries.slice(sortedEntries.length - TAIL_WINDOW_STEPS)
              : sortedEntries;
            analysisSteps = trimmedEntries.map(([, step]) => step);
            windowStartStep = trimmedEntries.length > 0 ? trimmedEntries[0][0] : tailStart;
            isWindowed = analysisSteps.length < totalSteps;
            isTruncated = isWindowed;
            allSteps = analysisSteps;
          } else {
            // 无法取得权威总步数时，明确标记为客户端窗口，不伪装成完整轨迹。
            totalSteps = Math.max(MAX_PREFIX_STEPS + boundaryProbe.length, MAX_PREFIX_STEPS);
            if (boundaryProbe.length > 0) {
              analysisSteps = prefixSteps.concat(boundaryProbe);
              allSteps = analysisSteps;
            }
            windowStartStep = 0;
            isWindowed = true;
            isTruncated = true;
          }
        }
      }

      // 去重完成后统一瘦身，缓存与计算只持有必要字段（计算结果与原始对象完全一致）。
      // 全量路径下 allSteps 与 analysisSteps 内容恒等，共享同一份投影数组避免双份驻留。
      analysisSteps = analysisSteps.map(projectStep);
      allSteps = analysisSteps;

      const runtimeMeta = await resolveRuntimeGeneratorMetadata(
        lsRef,
        rpcCaller,
        targetCascadeId,
        analysisSteps,
        cachedTraj?.runtimeMeta
      );

      const calcOptions = {
        ...options,
        dynamicKnownModels: options.dynamicKnownModels || dynamicModelCatalog.models,
        dynamicModelAliases: options.dynamicModelAliases || dynamicModelCatalog.aliases,
        dynamicModelLimits: options.dynamicModelLimits || dynamicModelCatalog.limits,
        runtimeMaxContextTokens: runtimeMeta?.maxContextTokens,
        runtimeContextModel: runtimeMeta?.gmModel,
        isTruncated,
        isWindowed,
        totalSteps,
        windowStartStep,
        initialCompressionDetected: isWindowed ? (cachedTraj?.compressionDetected || false) : false,
        initialCompressionDrop: isWindowed ? (cachedTraj?.compressionDrop || 0) : 0,
      };
      const calc = processTrajectorySteps(analysisSteps, calcOptions);
      await resolveDynamicModelState(calc, lsRef, rpcCaller, calcOptions);
      const result = formatContextResult(calc);
      if (result && result.ready) {
        result.cid = targetCascadeId;
        result.conversationId = targetCascadeId;
        setBackendCachedSnapshot(resolvedNormCid, result, Date.now(), modelSig);
        setBackendTrajectoryCache(resolvedNormCid, {
          allSteps,
          analysisSteps,
          totalSteps,
          windowStartStep,
          isWindowed,
          isTruncated,
          contextUsed: result.used,
          lastStepIndex: result.lastStepIndex,
          compressionDetected: calc.compressionDetected || false,
          compressionDrop: calc.compressionDrop || 0,
          runtimeMeta,
          modelSig,
          time: Date.now()
        });
        setSessionLsBinding(resolvedNormCid, lsRef.current);
      } else if (result && result.awaitingSnapshot) {
        result.cid = targetCascadeId;
        result.conversationId = targetCascadeId;
        setSessionLsBinding(resolvedNormCid, lsRef.current);
      }
      return result;
    };

    // 检查是否存在当前会话的增量轨迹缓存
    if (!cachedTraj || !Array.isArray(cachedTraj.allSteps) || cachedTraj.allSteps.length === 0) {
      return await executeFullFetch();
    }

    // 执行会话级轨迹增量缓存拉取
    try {
      const cachedSteps = cachedTraj.allSteps;
      const cachedCount = cachedSteps.length;
      const isWindowed = !!cachedTraj.isWindowed;
      const windowStartStep = cachedTraj.windowStartStep || 0;
      const previousTotal = isWindowed ? (cachedTraj.totalSteps || cachedCount) : cachedCount;

      // 计算起始页下标：对齐 1000 步整页边界，确保覆盖未满整页，并利用重叠步校验连续性
      let incrementalStart;
      if (!isWindowed) {
        incrementalStart = Math.floor(Math.max(0, cachedCount - 1) / PAGE_SIZE) * PAGE_SIZE;
      } else {
        incrementalStart = Math.floor(Math.max(0, previousTotal - 1) / PAGE_SIZE) * PAGE_SIZE;
        // 防线：如果窗口化缓存的起始偏移越界（无重叠或负偏移），说明窗口已脱节，必须回退全量
        if (incrementalStart < windowStartStep || incrementalStart > windowStartStep + cachedCount) {
          clearBackendTrajectoryCache(resolvedNormCid);
          return await executeFullFetch();
        }
      }

      const pageSteps = (await fetchPage(incrementalStart)).map(projectStep);

      // --- 守卫 1: 空数据检测（若原本应有步骤的页返回空，说明被删除或重置）---
      if (pageSteps.length === 0) {
        clearBackendTrajectoryCache(resolvedNormCid);
        return await executeFullFetch();
      }

      // --- 守卫 2: 步骤数量缩水检测（历史回退/rewind，全量覆盖非窗口与窗口化）---
      let currentEnd = incrementalStart + pageSteps.length;
      if (currentEnd < previousTotal) {
        clearBackendTrajectoryCache(resolvedNormCid);
        return await executeFullFetch();
      }

      // --- 守卫 3: 重叠步骤一致性比对（步号/唯一键/指纹/文本内容签名），识别历史回退后的原位重写与分叉 ---
      let overlapStartInCache = 0;
      let overlapCount = 0;
      if (!isWindowed) {
        overlapStartInCache = incrementalStart;
        overlapCount = Math.min(pageSteps.length, Math.max(0, cachedCount - incrementalStart));
      } else {
        const offsetInWindow = incrementalStart - windowStartStep;
        if (offsetInWindow < 0 || offsetInWindow > cachedCount) {
          clearBackendTrajectoryCache(resolvedNormCid);
          return await executeFullFetch();
        }
        overlapStartInCache = offsetInWindow;
        overlapCount = Math.min(pageSteps.length, Math.max(0, cachedCount - offsetInWindow));
      }

      for (let i = 0; i < overlapCount; i++) {
        const expectedStep = cachedSteps[overlapStartInCache + i];
        const actualStep = pageSteps[i];
        if (!expectedStep || !actualStep) continue;

        const isLatestCachedStep = (overlapStartInCache + i === cachedSteps.length - 1);
        if (isLatestCachedStep) {
          // 活跃尾步：模型流式生成或工具执行中，文本内容与 Token 会持续增长。
          // 解耦 extractStepKey，仅校验 getStableStepIdentity 连续性，允许流式文本与 Token 增长；
          // 若身份变更（如发生回退或编辑）则立即判定失效回退全量。
          if (getStableStepIdentity(expectedStep) !== getStableStepIdentity(actualStep)) {
            clearBackendTrajectoryCache(resolvedNormCid);
            return await executeFullFetch();
          }
        } else {
          // 历史已完成步骤：执行全量深度三重校验（键名、内容签名、指纹），严防中间篡改
          if (
            extractStepKey(expectedStep, i) !== extractStepKey(actualStep, i) ||
            getStepContentSignature(expectedStep) !== getStepContentSignature(actualStep) ||
            getStepFingerprint(expectedStep) !== getStepFingerprint(actualStep)
          ) {
            clearBackendTrajectoryCache(resolvedNormCid);
            return await executeFullFetch();
          }
        }
      }

      // --- 守卫 4: stepIndex 单调递增与连续性校验 ---
      const validatePageOrder = (steps) => {
        for (let i = 1; i < steps.length; i++) {
          const prev = steps[i - 1];
          const curr = steps[i];
          if (prev?.stepIndex != null && curr?.stepIndex != null) {
            if (curr.stepIndex <= prev.stepIndex) {
              return false;
            }
          }
        }
        return true;
      };

      if (!validatePageOrder(pageSteps)) {
        clearBackendTrajectoryCache(resolvedNormCid);
        return await executeFullFetch();
      }

      // 连续性校验通过：合并新步骤
      let updatedAllSteps;
      let newTotalSteps;
      let newWindowStartStep = 0;
      let newIsWindowed = false;
      let newIsTruncated = false;
      let analysisSteps;

      if (!isWindowed) {
        updatedAllSteps = cachedSteps.slice(0, incrementalStart).concat(pageSteps);
        currentEnd = incrementalStart + pageSteps.length;
        let lastPage = pageSteps;

        // 若当前页刚好满 1000 步，继续拉取后续新增页（直到不足整页或到达前缀上限）
        while (lastPage.length === PAGE_SIZE && currentEnd < MAX_PREFIX_STEPS) {
          const nextPage = (await fetchPage(currentEnd)).map(projectStep);
          if (nextPage.length === 0) break;
          if (!validatePageOrder(nextPage)) {
            clearBackendTrajectoryCache(resolvedNormCid);
            return await executeFullFetch();
          }
          const lastInPrev = updatedAllSteps[updatedAllSteps.length - 1];
          if (lastInPrev?.stepIndex != null && nextPage[0]?.stepIndex != null) {
            if (nextPage[0].stepIndex <= lastInPrev.stepIndex) {
              clearBackendTrajectoryCache(resolvedNormCid);
              return await executeFullFetch();
            }
          }
          for (const s of nextPage) updatedAllSteps.push(s);
          currentEnd += nextPage.length;
          lastPage = nextPage;
          if (nextPage.length < PAGE_SIZE) break;
        }

        newTotalSteps = updatedAllSteps.length;

        // 若步数达到或超过 MAX_PREFIX_STEPS (5000) 且最后一页满整页，
        // 进行前向探测 fetchPage(MAX_PREFIX_STEPS)，仅当探测返回 > 0 步时（确为超长会话）才清缓存并执行全量拉取；
        // 否则（恰好 5000 步）保留增量缓存，消除每回合强制全量拉取的抖动。
        if (newTotalSteps >= MAX_PREFIX_STEPS && lastPage.length === PAGE_SIZE) {
          const probeSteps = await fetchPage(MAX_PREFIX_STEPS);
          if (probeSteps.length > 0) {
            clearBackendTrajectoryCache(resolvedNormCid);
            return await executeFullFetch();
          } else {
            analysisSteps = updatedAllSteps;
            newWindowStartStep = 0;
            newIsWindowed = false;
            newIsTruncated = false;
          }
        } else {
          analysisSteps = updatedAllSteps;
          newWindowStartStep = 0;
          newIsWindowed = false;
          newIsTruncated = false;
        }
      } else {
        // 长会话已窗口化状态下的增量拼接
        const offsetInWindow = incrementalStart - windowStartStep;
        if (offsetInWindow < 0 || offsetInWindow > cachedSteps.length) {
          clearBackendTrajectoryCache(resolvedNormCid);
          return await executeFullFetch();
        }

        let merged = cachedSteps.slice(0, offsetInWindow).concat(pageSteps);
        currentEnd = incrementalStart + pageSteps.length;
        let lastPage = pageSteps;
        let catchupSteps = 0;
        const MAX_INCREMENTAL_CATCHUP_STEPS = MAX_PREFIX_STEPS;

        while (lastPage.length === PAGE_SIZE) {
          // 防御性熔断守卫：如果单次增量追赶已满上限且仍有满页，说明单次增量过大或服务端分页死循环异常
          // 主动清理缓存回退 executeFullFetch 走权威全量探针流程，绝不陷入理论无限循环
          if (catchupSteps >= MAX_INCREMENTAL_CATCHUP_STEPS) {
            clearBackendTrajectoryCache(resolvedNormCid);
            return await executeFullFetch();
          }

          const nextPage = (await fetchPage(currentEnd)).map(projectStep);
          if (nextPage.length === 0) break;
          if (!validatePageOrder(nextPage)) {
            clearBackendTrajectoryCache(resolvedNormCid);
            return await executeFullFetch();
          }
          const lastInPrev = merged[merged.length - 1];
          if (lastInPrev?.stepIndex != null && nextPage[0]?.stepIndex != null) {
            if (nextPage[0].stepIndex <= lastInPrev.stepIndex) {
              clearBackendTrajectoryCache(resolvedNormCid);
              return await executeFullFetch();
            }
          }
          for (const s of nextPage) merged.push(s);
          catchupSteps += nextPage.length;
          currentEnd += nextPage.length;
          lastPage = nextPage;
          if (nextPage.length < PAGE_SIZE) break;
        }

        if (currentEnd < previousTotal) {
          clearBackendTrajectoryCache(resolvedNormCid);
          return await executeFullFetch();
        }

        newTotalSteps = currentEnd;
        if (newTotalSteps < merged.length) newTotalSteps = merged.length;
        const tailStart = Math.max(0, newTotalSteps - TAIL_WINDOW_STEPS);
        if (merged.length > TAIL_WINDOW_STEPS) {
          analysisSteps = merged.slice(merged.length - TAIL_WINDOW_STEPS);
        } else {
          analysisSteps = merged;
        }
        updatedAllSteps = analysisSteps;
        newWindowStartStep = tailStart;
        newIsWindowed = true;
        newIsTruncated = true;
      }

      const runtimeMeta = await resolveRuntimeGeneratorMetadata(
        lsRef,
        rpcCaller,
        targetCascadeId,
        analysisSteps,
        cachedTraj?.runtimeMeta
      );

      const calcOptions = {
        ...options,
        dynamicKnownModels: options.dynamicKnownModels || dynamicModelCatalog.models,
        dynamicModelAliases: options.dynamicModelAliases || dynamicModelCatalog.aliases,
        dynamicModelLimits: options.dynamicModelLimits || dynamicModelCatalog.limits,
        runtimeMaxContextTokens: runtimeMeta?.maxContextTokens,
        runtimeContextModel: runtimeMeta?.gmModel,
        isTruncated: newIsTruncated,
        isWindowed: newIsWindowed,
        totalSteps: newTotalSteps,
        windowStartStep: newWindowStartStep,
        initialCompressionDetected: newIsWindowed ? (cachedTraj?.compressionDetected || false) : false,
        initialCompressionDrop: newIsWindowed ? (cachedTraj?.compressionDrop || 0) : 0,
      };
      const calc = processTrajectorySteps(analysisSteps, calcOptions);

      // --- 守卫 5: 大幅压缩/断裂检测 ---
      // 仅在首次检测到压缩或发生更深层大幅压缩（额外降幅 >= 15K）时才失效回退重锚定，
      // 避免会话曾发生压缩后永久退化为全量拉取的致命缺陷
      const isNewCompression = calc.compressionDetected && (
        !cachedTraj.compressionDetected ||
        (calc.compressionDrop || 0) > (cachedTraj.compressionDrop || 0) + 15000
      );
      if (isNewCompression) {
        clearBackendTrajectoryCache(resolvedNormCid);
        return await executeFullFetch();
      }

      await resolveDynamicModelState(calc, lsRef, rpcCaller, calcOptions);
      const result = formatContextResult(calc);
      if (result && result.ready) {
        result.cid = targetCascadeId;
        result.conversationId = targetCascadeId;
        setBackendCachedSnapshot(resolvedNormCid, result, Date.now(), modelSig);
        setBackendTrajectoryCache(resolvedNormCid, {
          allSteps: updatedAllSteps,
          analysisSteps,
          totalSteps: newTotalSteps,
          windowStartStep: newWindowStartStep,
          isWindowed: newIsWindowed,
          isTruncated: newIsTruncated,
          contextUsed: result.used,
          lastStepIndex: result.lastStepIndex,
          compressionDetected: calc.compressionDetected || false,
          compressionDrop: calc.compressionDrop || 0,
          runtimeMeta,
          modelSig,
          time: Date.now()
        });
        setSessionLsBinding(resolvedNormCid, lsRef.current);
      } else if (result && result.awaitingSnapshot) {
        result.cid = targetCascadeId;
        result.conversationId = targetCascadeId;
        setSessionLsBinding(resolvedNormCid, lsRef.current);
      }
      return result;
    } catch (incErr) {
      clearBackendTrajectoryCache(resolvedNormCid);
      if (isResponseTooLargeError(incErr)) {
        return await fetchOversizedTrajectoryFallback();
      }
      if (incErr?.discoveryExhausted) {
        clearSessionLsBindings(resolvedNormCid);
        return formatContextResult({ ready: false });
      }
      return await executeFullFetch();
    }
  } catch (error) {
    if (resolvedNormCid) clearSessionLsBindings(resolvedNormCid);
    return formatContextResult({ ready: false });
  }
}

/**
 * 导出内存短时缓存诊断辅助（仅供测试或调试）
 */
export function _getMemoryCacheInfo() {
  return {
    size: memoryCache.size,
    maxSize: MAX_MEMORY_CACHE_SIZE,
    has: (cid) => cid ? memoryCache.has(cid.toLowerCase()) : false,
    clear: () => {
      memoryCache.clear();
      trajectoryCache.clear();
      oversizedTrajectories.clear();
      sessionLsBindings.clear();
      clearDynamicModelCatalog();
      lastAltLsForceRescanAt = 0;
    }
  };
}
