import {
  getPlatformTruncationLimit,
  DEFAULT_PLATFORM_LIMIT,
  isKnownModel,
  isPlanExecutePartnerModel,
  shouldApplyRuntimeLimit,
  resolveModelFamilyKey,
  resolveCanonicalKey,
  hasCustomLimitOverride,
} from './model-limits.mjs';

// 步骤类型常量（对齐 Antigravity Language Server 协议）
export const StepType = {
  USER_INPUT: 'CORTEX_STEP_TYPE_USER_INPUT',
  PLANNER_RESPONSE: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
  CHECKPOINT: 'CORTEX_STEP_TYPE_CHECKPOINT',
  INVOKE_SUBAGENT: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
  GENERATE_IMAGE: 'CORTEX_STEP_TYPE_GENERATE_IMAGE',
  SYSTEM_MESSAGE: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
};

// 触发上下文压缩检测的双重门槛（绝对值 + 比例）
export const COMPRESSION_MIN_DROP_TOKENS = 15_000; // 绝对降幅下限：15K Tokens
export const COMPRESSION_MIN_DROP_RATIO = 0.25;   // 相对降幅下限：25%
export const COMPRESSION_MIN_DROP = COMPRESSION_MIN_DROP_TOKENS; // 向后兼容别名

/**
 * 归一化模型标识，防止同模型不同大小写或首尾空格导致误判为模型切换
 */
export function normalizeModelId(model) {
  return typeof model === 'string' ? model.trim().toLowerCase() : '';
}

// 系统 Prompt / 环境基础开销（当没有 Checkpoint 时的基准托底）
export const SYSTEM_PROMPT_OVERHEAD = 10_000;

/**
 * 根据纯文本内容估算 Token 数量
 * ASCII 字符：~4 字符/Token
 * 非 ASCII 字符（中文、日文、特殊符号等）：~1.5 字符/Token
 */
export function estimateTokensFromText(text = '') {
  if (!text || typeof text !== 'string') return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) {
      asciiChars++;
    } else {
      nonAsciiChars++;
    }
  }
  return Math.ceil(asciiChars / 4 + nonAsciiChars / 1.5);
}

/**
 * 解析用户输入步骤文本
 */
function parseUserInputText(step) {
  const ui = step.userInput;
  if (!ui || typeof ui !== 'object') return '';
  return typeof ui.userResponse === 'string' ? ui.userResponse : '';
}

/**
 * 解析系统消息步骤文本（如 Swarm Worker 初始任务分配、留言板唤醒及 /btw 侧边上下文注入）
 */
function parseSystemMessageText(step) {
  const sm = step.systemMessage;
  if (!sm || typeof sm !== 'object') return '';
  if (typeof sm.message === 'string') return sm.message;
  if (typeof sm.content === 'string') return sm.content;
  if (typeof sm.text === 'string') return sm.text;
  return '';
}

/**
 * 解析 Planner 响应步骤文本（包含响应文本、思考文本、工具调用入参）
 */
function parsePlannerResponseText(step) {
  const pr = step.plannerResponse;
  if (!pr || typeof pr !== 'object') return '';
  const responseText = typeof pr.response === 'string' ? pr.response : '';
  const thinkingText = typeof pr.thinking === 'string' ? pr.thinking : '';
  let toolCallsText = '';
  if (Array.isArray(pr.toolCalls)) {
    for (const tc of pr.toolCalls) {
      if (tc && typeof tc.argumentsJson === 'string') {
        toolCallsText += tc.argumentsJson;
      }
    }
  }
  return responseText + thinkingText + toolCallsText;
}

/**
 * 从步骤元数据中安全提取实际 modelUsage 硬件级指标
 */
export function extractModelUsage(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const mu = meta.modelUsage;
  if (!mu || typeof mu !== 'object' || Array.isArray(mu)) return null;

  const parseCount = (val) => {
    if (val === undefined || val === null) return 0;
    const num = Number(val);
    return Number.isSafeInteger(num) && num >= 0 ? num : null;
  };

  const inputTokens = parseCount(mu.inputTokens);
  const outputTokens = parseCount(mu.outputTokens);
  const cacheReadTokens = parseCount(mu.cacheReadTokens);
  const cacheCreationTokens = parseCount(mu.cacheCreationTokens);

  if (inputTokens === null || outputTokens === null || cacheReadTokens === null || cacheCreationTokens === null) {
    return null;
  }

  if (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheCreationTokens > 0) {
    return {
      model: typeof mu.model === 'string' ? mu.model : '',
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
    };
  }
  return null;
}

/**
 * 核心纯函数：分析 steps 列表，计算上下文占用状态
 * @param {Array} steps - 轨迹步骤列表
 * @param {Object} [options] - 可选参数
 * @param {string} [options.fallbackModel] - 外部指定的会话初始模型
 * @param {string} [options.selectedModel] - 外部指定的用户主选模型（决定分母）
 * @param {Object} [options.customLimits] - 自定义平台阈值映射
 * @returns {Object} 计算结果
 */
export function processTrajectorySteps(steps = [], options = {}) {
  const initialSelected = options.selectedModel || '';
  const fallbackModel = options.fallbackModel || '';
  const isTruncated = !!options.isTruncated;
  if (!Array.isArray(steps) || steps.length === 0) {
    const emptyModel = initialSelected || fallbackModel;
    const limit = emptyModel
      ? getPlatformTruncationLimit(emptyModel, options.customLimits, options.dynamicModelAliases, options.dynamicModelLimits)
      : DEFAULT_PLATFORM_LIMIT;
    const known = isKnownModel(emptyModel, options.customLimits, options.dynamicKnownModels, options.dynamicModelLimits);
    return {
      ready: false, // 无有效步骤，处于中性等待状态
      contextUsed: 0,
      contextLimit: limit,
      usageRatio: 0,
      model: emptyModel,
      selectedModel: emptyModel,
      executionModel: '',
      checkpointModel: '',
      isEstimated: true,
      compressionDetected: Boolean(options.initialCompressionDetected),
      compressionDrop: Number(options.initialCompressionDrop) || 0,
      isOverLimit: false,
      source: 'none',
      stepCount: 0,
      lastStepIndex: -1,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      isUnknownModel: !known && !!emptyModel,
      isTruncated,
      isWindowed: false,
      totalSteps: 0,
      windowStartStep: 0,
    };
  }

  // 模型身份三层解耦：
  // 1. selectedModel: 用户主选模型（决定 contextLimit 分母，仅受 USER_INPUT 主配置驱动）
  // 2. executionModel: 执行当前具体步骤的模型（用于记录最后运行特征）
  // 3. checkpointModel: 生成真实用量快照的物理模型
  let selectedModel = initialSelected;
  let executionModel = '';
  let checkpointModel = '';
  // 本轮 USER_INPUT 未显式指定模型时，允许紧随其后的权威 Checkpoint 重新锚定分母，
  // 修复“首轮显式锁定后，后续切模型但仍沿用旧分母”的混合路径。
  let awaitingCheckpointModelReanchor = false;
  let latestUserInputIndex = -1;

  let lastModelUsage = null;
  let usageSource = 'none'; // 'checkpoint' | 'planner' | 'estimated'

  // 压缩状态机与水位基准跟踪
  let lastCheckpointInputTokens = -1;
  let baselinePeakTokens = 0;
  let lastCheckpointModel = '';
  let lastCheckpointStepIndex = -1;

  let compressionDetected = Boolean(options.initialCompressionDetected);
  let compressionDrop = Number(options.initialCompressionDrop) || 0;

  let estimationDeltaSinceSnapshot = 0;
  let toolCallOutputsSinceSnapshot = 0;
  let hasPlannerResponse = false;
  let hasSystemMessage = false;

  const resolveCheckpointModelKey = (model) => {
    if (!model || typeof model !== 'string') return '';
    const trimmed = model.trim();
    if (!trimmed) return '';
    const canonical = resolveCanonicalKey(trimmed, options.dynamicModelAliases);
    return normalizeModelId(canonical || trimmed);
  };

  const updateCompressionState = (currentInputTotal, currentModel = '', currentStepIndex = -1) => {
    if (!Number.isFinite(currentInputTotal) || currentInputTotal <= 0) {
      return;
    }

    const normModel = resolveCheckpointModelKey(currentModel);

    // 1. 初始化首个有效基准点
    if (lastCheckpointInputTokens <= 0) {
      lastCheckpointInputTokens = currentInputTotal;
      baselinePeakTokens = currentInputTotal;
      lastCheckpointModel = normModel;
      lastCheckpointStepIndex = currentStepIndex;
      return;
    }

    // 防线 1：轨迹步数单调性守卫（防止用户在历史节点重试/回退导致步数倒退被误判为压缩）
    if (currentStepIndex >= 0 && lastCheckpointStepIndex >= 0 && currentStepIndex <= lastCheckpointStepIndex) {
      lastCheckpointInputTokens = currentInputTotal;
      baselinePeakTokens = currentInputTotal;
      if (normModel) lastCheckpointModel = normModel;
      lastCheckpointStepIndex = currentStepIndex;
      return;
    }

    // 防线 2：模型连续性守卫（跨模型载荷重构：异构 Thinking 块剥离、System Prompt 与工具模板切换）
    // 注意：若 normModel 为空（部分中间步骤缺失 model 字段），默认继承上一有效模型，避免误触发模型切换；
    // 同时，Orchestrator (M667/M668) 与其绑定执行模型 M669 共享同一累积上下文窗口，二者交替不视为跨模型重置。
    const isPartnerTransition = !!(
      normModel &&
      lastCheckpointModel &&
      isPlanExecutePartnerModel(normModel, lastCheckpointModel, options.dynamicModelAliases)
    );
    const isModelSwitched = !!(
      normModel &&
      lastCheckpointModel &&
      normModel !== lastCheckpointModel &&
      !isPartnerTransition
    );
    if (isModelSwitched) {
      // 关键：模型发生切换时，立即将基准与峰值重锚定（Re-anchor）到新模型的当前水位！
      // 既不误报压缩，又彻底消除下一回合（同模型）因拿旧模型高水位比对导致的延迟误报
      lastCheckpointInputTokens = currentInputTotal;
      baselinePeakTokens = currentInputTotal;
      lastCheckpointModel = normModel;
      lastCheckpointStepIndex = currentStepIndex;
      return;
    }

    // 防线 3：同模型下的双门槛断崖检测（绝对降幅 >= 15K 且 相对降幅 >= 25%）
    const referenceTokens = Math.max(lastCheckpointInputTokens, baselinePeakTokens || 0);
    const dropTokens = referenceTokens - currentInputTotal;
    const dropRatio = referenceTokens > 0 ? dropTokens / referenceTokens : 0;

    if (
      dropTokens >= COMPRESSION_MIN_DROP_TOKENS &&
      dropRatio >= COMPRESSION_MIN_DROP_RATIO
    ) {
      compressionDetected = true;
      compressionDrop = Math.max(compressionDrop, dropTokens);
      // 触发压缩后，将峰值重锚定到压缩后的新水位
      baselinePeakTokens = currentInputTotal;
    } else {
      // 正常增长或微小波动，更新当前模型段内的峰值水位
      baselinePeakTokens = Math.max(baselinePeakTokens || 0, currentInputTotal);
    }

    lastCheckpointInputTokens = currentInputTotal;
    if (normModel) lastCheckpointModel = normModel;
    lastCheckpointStepIndex = currentStepIndex;
  };

  const applyAuthoritativeModelAnchor = (candidateUsageModel, actualStepIndex) => {
    if (!candidateUsageModel) return;
    // 保护 Orchestrator 主模型：当主选模型已是 Orchestrator (M667/M668) 时，其绑定的执行子模型 M669 不得篡改主模型身份
    const isCurrentSelectedOrchestrator =
      resolveModelFamilyKey(selectedModel, options.dynamicModelAliases) === 'FAMILY_ORCHESTRATOR';
    if (
      isCurrentSelectedOrchestrator &&
      isPlanExecutePartnerModel(selectedModel, candidateUsageModel, options.dynamicModelAliases)
    ) {
      if (awaitingCheckpointModelReanchor && actualStepIndex > latestUserInputIndex) {
        awaitingCheckpointModelReanchor = false;
      }
      return;
    }

    // 若此前因截断窗口或执行步先锚定了 M669，遇到绑定的主规划模型 M667/M668 时立即恢复为主规划模型
    const isCandidateOrchestrator =
      resolveModelFamilyKey(candidateUsageModel, options.dynamicModelAliases) === 'FAMILY_ORCHESTRATOR';
    if (
      isCandidateOrchestrator &&
      selectedModel &&
      isPlanExecutePartnerModel(selectedModel, candidateUsageModel, options.dynamicModelAliases)
    ) {
      selectedModel = candidateUsageModel;
      awaitingCheckpointModelReanchor = false;
      return;
    }

    // 场景 A：0 USER_INPUT 会话（如 Swarm Worker 独立轨迹或纯 Checkpoint 历史片段），允许权威快照动态锚定分母
    if (latestUserInputIndex === -1) {
      selectedModel = candidateUsageModel;
      return;
    }

    // 场景 B：常规会话中当前回合 USER_INPUT 未携带显式 planModel，由该回合首个权威快照重锚定
    if (awaitingCheckpointModelReanchor && actualStepIndex > latestUserInputIndex) {
      selectedModel = candidateUsageModel;
      awaitingCheckpointModelReanchor = false;
    }
  };

  let maxStepIndex = -1;

  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    if (!step || typeof step !== 'object') continue;

    // 轨迹分页可能只返回尾部窗口，必须保留服务端真实步号，不能拿数组下标冒充。
    const baseStepOffset = (Number.isSafeInteger(options.windowStartStep) && options.windowStartStep > 0)
      ? options.windowStartStep
      : 0;
    const actualStepIndex = (Number.isSafeInteger(step.stepIndex) && step.stepIndex >= 0)
      ? step.stepIndex
      : baseStepOffset + idx;
    if (actualStepIndex > maxStepIndex) maxStepIndex = actualStepIndex;

    const stepType = step.type || '';
    const meta = step.metadata;
    const stepModel = (meta && typeof meta.generatorModel === 'string') ? meta.generatorModel : '';

    // 记录执行模型（最后发生执行的模型）
    if (stepModel) {
      executionModel = stepModel;
    }
    const rm = meta?.requestedModel;
    if (rm && typeof rm.model === 'string' && rm.model) {
      executionModel = rm.model;
    }

    // 1. 用户输入处理：仅当在 USER_INPUT 中明确指定主计划模型时，才更新主模型 selectedModel
    if (stepType === StepType.USER_INPUT) {
      const text = parseUserInputText(step);
      estimationDeltaSinceSnapshot += estimateTokensFromText(text);

      const ui = step.userInput;
      const userConfig = ui?.userConfig;
      const plannerConfig = userConfig?.plannerConfig;
      const selected = plannerConfig?.planModel || plannerConfig?.modelName;
      latestUserInputIndex = actualStepIndex;
      if (typeof selected === 'string' && selected) {
        selectedModel = selected;
        awaitingCheckpointModelReanchor = false;
      } else {
        // 新回合未携带模型配置：若外部提供了当前 UI 选中模型则先作为过渡候选，等该回合的首个权威 Checkpoint 到达后再锚定分母。
        if (initialSelected) {
          selectedModel = initialSelected;
        }
        awaitingCheckpointModelReanchor = true;
      }
    }

    // 1b. 系统消息步骤增量估算（Swarm Worker 初始 brief / 留言板唤醒 / 侧边提问前缀）
    if (stepType === StepType.SYSTEM_MESSAGE) {
      hasSystemMessage = true;
      const text = parseSystemMessageText(step);
      estimationDeltaSinceSnapshot += estimateTokensFromText(text);
    }

    // 2. Planner 步骤增量估算
    if (stepType === StepType.PLANNER_RESPONSE) {
      hasPlannerResponse = true;
      const text = parsePlannerResponseText(step);
      estimationDeltaSinceSnapshot += estimateTokensFromText(text);
    }

    // 3. 先累加增量 toolCallOutputTokens（若当前步骤包含权威快照，将在下方步驟 4/5 中被统一重置归零）
    if (meta) {
      const rawToolOut = meta.toolCallOutputTokens;
      const toolOut = (rawToolOut !== undefined && rawToolOut !== null) ? Number(rawToolOut) : 0;
      if (Number.isSafeInteger(toolOut) && toolOut > 0) {
        toolCallOutputsSinceSnapshot += toolOut;
      }
    }

    // 4. Checkpoint 处理（权威全量快照）
    if (stepType === StepType.CHECKPOINT && meta) {
      const usage = extractModelUsage(meta);
      if (usage) {
        if (usage.model) {
          checkpointModel = usage.model;
          applyAuthoritativeModelAnchor(usage.model, actualStepIndex);
        }

        const currentInputTotal = usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens;
        updateCompressionState(currentInputTotal, usage.model, actualStepIndex);

        lastModelUsage = usage;
        usageSource = 'checkpoint';
        // 遇到 Checkpoint 后，之前的估算与当前步工具增量全部清空归零，以 Checkpoint 为新基准
        estimationDeltaSinceSnapshot = 0;
        toolCallOutputsSinceSnapshot = 0;
      }
    }

    // 5. Planner 自身若携带 modelUsage 快照
    if (stepType === StepType.PLANNER_RESPONSE && meta) {
      const usage = extractModelUsage(meta);
      if (usage) {
        if (usage.model) {
          checkpointModel = usage.model;
          applyAuthoritativeModelAnchor(usage.model, actualStepIndex);
        }

        const currentInputTotal = usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens;
        updateCompressionState(currentInputTotal, usage.model, actualStepIndex);

        lastModelUsage = usage;
        usageSource = 'planner';
        estimationDeltaSinceSnapshot = 0;
        toolCallOutputsSinceSnapshot = 0;
      }
    }
  }

  // 严禁子 Agent 或普通步骤篡改分母：
  // 决定分母容量（contextLimit）的标尺严格遵从：selectedModel -> checkpointModel -> executionModel -> fallback
  const effectiveCapacityModel = selectedModel || checkpointModel || executionModel || initialSelected || fallbackModel;
  let contextLimit = getPlatformTruncationLimit(
    effectiveCapacityModel,
    options.customLimits,
    options.dynamicModelAliases,
    options.dynamicModelLimits
  );
  const runtimeLimit = Number(options.runtimeMaxContextTokens);
  const runtimeModel = typeof options.runtimeContextModel === 'string' ? options.runtimeContextModel.trim() : '';
  const hasExplicitCustomLimit = hasCustomLimitOverride(effectiveCapacityModel, options.customLimits, options.dynamicModelAliases);
  if (
    !hasExplicitCustomLimit &&
    shouldApplyRuntimeLimit(effectiveCapacityModel, runtimeModel, contextLimit, runtimeLimit, options.dynamicModelAliases)
  ) {
    contextLimit = runtimeLimit;
  }
  const known = isKnownModel(effectiveCapacityModel, options.customLimits, options.dynamicKnownModels, options.dynamicModelLimits);
  const isUnknownModel = !known && !!effectiveCapacityModel;

  const stepCount = steps.length;
  const lastStepIndex = maxStepIndex >= 0 ? maxStepIndex : steps.length - 1;
  const isWindowed = !!options.isWindowed;
  const totalSteps = Number.isSafeInteger(options.totalSteps) && options.totalSteps >= 0
    ? options.totalSteps
    : stepCount;
  const windowStartStep = Number.isSafeInteger(options.windowStartStep) && options.windowStartStep >= 0
    ? options.windowStartStep
    : 0;

  // 优先级 1：有 modelUsage 快照基准
  if (lastModelUsage) {
    // Antigravity Cortex 协议实测口径：
    // inputTokens 为本轮未命中缓存的新增输入 Token，cacheReadTokens 为命中 Prefix Cache 的历史上下文 Token，
    // cacheCreationTokens 为新建缓存的输入 Token；完整上下文物理占用 = 三者之和 + outputTokens
    const totalInputTokens = lastModelUsage.inputTokens + lastModelUsage.cacheReadTokens + lastModelUsage.cacheCreationTokens;
    const baseUsed = totalInputTokens + lastModelUsage.outputTokens;
    // 方案 C：已有权威快照时，结算前只叠加服务端给出的 toolCallOutputTokens，
    // 不再叠加本地字符启发式估算的文本增量（误差来源），文本增量等下一次结算由服务端账单体现
    const totalUsed = baseUsed + toolCallOutputsSinceSnapshot;
    const ratio = contextLimit > 0 ? totalUsed / contextLimit : 0;

    return {
      ready: true,
      contextUsed: Math.max(0, Math.round(totalUsed)),
      contextLimit,
      usageRatio: Math.min(Math.max(ratio, 0), 1),
      model: effectiveCapacityModel,
      selectedModel: selectedModel || effectiveCapacityModel,
      executionModel: executionModel || effectiveCapacityModel,
      checkpointModel: checkpointModel || lastModelUsage.model,
      isEstimated: toolCallOutputsSinceSnapshot > 0,
      compressionDetected,
      compressionDrop,
      isOverLimit: totalUsed >= contextLimit,
      source: usageSource,
      stepCount,
      lastStepIndex,
      inputTokens: lastModelUsage.inputTokens,
      outputTokens: lastModelUsage.outputTokens,
      cacheReadTokens: lastModelUsage.cacheReadTokens,
      cacheCreationTokens: lastModelUsage.cacheCreationTokens,
      isUnknownModel,
      isTruncated,
      isWindowed,
      totalSteps,
      windowStartStep,
    };
  }

  // 优先级 2a：新会话首轮刚发出 USER_INPUT、模型尚未回复且尚无权威 modelUsage 快照时，
  // 不再用 10K + 字数猜一个偏低数值，直接返回中性等待态（awaitingSnapshot）等待首轮真实账单落地
  const isInitialUserTurnAwaitingUsage =
    !hasPlannerResponse &&
    !hasSystemMessage &&
    toolCallOutputsSinceSnapshot === 0 &&
    !isTruncated &&
    !isUnknownModel &&
    stepCount <= 2 &&
    latestUserInputIndex >= 0;

  if (isInitialUserTurnAwaitingUsage) {
    return {
      ready: false,
      awaitingSnapshot: true,
      contextUsed: 0,
      contextLimit,
      usageRatio: 0,
      model: effectiveCapacityModel,
      selectedModel: selectedModel || effectiveCapacityModel,
      executionModel: executionModel || effectiveCapacityModel,
      checkpointModel: '',
      isEstimated: false,
      compressionDetected,
      compressionDrop,
      isOverLimit: false,
      source: 'awaiting-snapshot',
      stepCount,
      lastStepIndex,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      isUnknownModel,
      isTruncated,
      isWindowed,
      totalSteps,
      windowStartStep,
    };
  }

  // 优先级 2b：非首轮纯用户输入场景（如 Swarm Worker SYSTEM_MESSAGE、多步/截断/无快照兜底轨迹）保留估算兼容
  const estimatedUsed = SYSTEM_PROMPT_OVERHEAD + toolCallOutputsSinceSnapshot + estimationDeltaSinceSnapshot;
  const ratio = contextLimit > 0 ? estimatedUsed / contextLimit : 0;

  return {
    ready: true,
    contextUsed: Math.max(0, Math.round(estimatedUsed)),
    contextLimit,
    usageRatio: Math.min(Math.max(ratio, 0), 1),
    model: effectiveCapacityModel,
    selectedModel: selectedModel || effectiveCapacityModel,
    executionModel: executionModel || effectiveCapacityModel,
    checkpointModel: '',
    isEstimated: true,
    compressionDetected,
    compressionDrop,
    isOverLimit: estimatedUsed >= contextLimit,
    source: 'estimated',
    stepCount,
    lastStepIndex,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    isUnknownModel,
    isTruncated,
    isWindowed,
    totalSteps,
    windowStartStep,
  };
}
