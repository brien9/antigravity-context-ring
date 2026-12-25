import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { getContextSnapshot } from './context-service.mjs';

const logBridge = (msg) => {
  console.log(`[ContextRing] ${msg}`);
};

const BINDING = '__agContextRingCall';

function jsonGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
          resolve(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
      // 响应中途断开时 timeout 不再触发，显式结算防止 sync 巡检永久卡死在 syncInFlight
      res.on('error', reject);
      res.on('close', () => {
        if (!res.complete) reject(new Error('Response aborted'));
      });
    });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('Timeout')));
    req.end();
  });
}

/**
 * 校验目标页面 URL 或 ExecutionContext Origin 是否属于受信任的 Antigravity 工作台来源
 * 仅允许本机回环 http(s)://127.0.0.1|localhost|[::1] 及本地应用协议 (vscode-file:/file:/app:/antigravity:)，
 * 拒绝外部公网页面 (如 https://example.com) 及占位页/扩展页/沙箱页。
 */
export function isTrustedWorkbenchUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (/^(?:data:|about:|devtools:|chrome-error:|chrome-extension:|chrome:|plugin:|blob:|javascript:|view-source:)/i.test(trimmed)) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'vscode-file:' || protocol === 'file:' || protocol === 'app:' || protocol === 'antigravity:') {
    return true;
  }
  if (protocol === 'http:' || protocol === 'https:') {
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  }
  return false;
}

/**
 * 判定 CDP Target 是否为可安全注入插件的真实应用页面
 * 过滤宿主冷启动 Splash / 暗色背景占位页 (data:text/html,...)、about:blank、devtools:、chrome-extension:、plugin: 以及外部公网 https:// 页面，
 * 防止占位页误注入抢占连接数、或向第三方页面暴露 Sidecar 通信桥接。
 * 兼容单测中未提供 url 字段的 Mock Target。
 */
export function isInjectablePageTarget(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) {
    return false;
  }
  if (typeof target.url === 'string' && target.url.trim().length > 0) {
    return isTrustedWorkbenchUrl(target.url);
  }
  return true;
}

export async function discoverTargets(profileDir) {
  let text = null;
  try {
    text = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8');
  } catch {
    if (!process.env.AGY_TEST_TARGET_DIR && process.env.AGY_BROWSER_ACTIVE_PORT_FILE) {
      try {
        text = await readFile(process.env.AGY_BROWSER_ACTIVE_PORT_FILE, 'utf8');
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }

  const port = Number(text.split(/\r?\n/)[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  let list;
  try {
    list = await jsonGet(port, '/json/list');
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;

  // 只有成功拿到 CDP 列表时才返回数组；过滤掉 data:text/html 等启动过渡占位页
  return list.filter(isInjectablePageTarget);
}

export class CdpConnection {
  constructor(url, options = {}) {
    this.url = url;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
    this.onContextCreated = typeof options?.onContextCreated === 'function' ? options.onContextCreated : null;
    this.lastSnapshotLog = new Map();
    this.mainFrameId = null;
    this.frameTreeQueried = false;
    this.executionContexts = new Map();
    this.contextTrackingActive = false;
  }

  setMainFrameId(frameId) {
    if (typeof frameId === 'string' && frameId.trim()) {
      this.mainFrameId = frameId.trim();
      this.contextTrackingActive = true;
    }
  }

  _isTopLevelTrustedEntry(entry) {
    if (!entry || !entry.isDefault) return false;
    if (entry.type && entry.type !== 'default') return false;
    if (this.mainFrameId && entry.frameId !== this.mainFrameId) {
      return false;
    }
    if (entry.origin) {
      if (entry.origin === 'null' || !isTrustedWorkbenchUrl(entry.origin)) {
        return false;
      }
    }
    return true;
  }

  _recordExecutionContext(context) {
    if (!context || typeof context.id !== 'number') return false;
    this.contextTrackingActive = true;
    const auxData = context.auxData && typeof context.auxData === 'object' ? context.auxData : null;
    const entry = {
      id: context.id,
      frameId: typeof auxData?.frameId === 'string' ? auxData.frameId : null,
      isDefault: auxData ? auxData.isDefault !== false : true,
      type: typeof auxData?.type === 'string' ? auxData.type : 'default',
      origin: typeof context.origin === 'string' ? context.origin.trim() : ''
    };
    this.executionContexts.set(context.id, entry);
    return this._isTopLevelTrustedEntry(entry);
  }

  isTrustedExecutionContext(executionContextId) {
    // 单测直接构造未建立 CDP 上下文追踪的实例时保持兼容
    if (!this.contextTrackingActive) {
      return true;
    }
    if (typeof executionContextId !== 'number') return false;
    const entry = this.executionContexts.get(executionContextId);
    if (!entry) return false;
    return this._isTopLevelTrustedEntry(entry);
  }

  getTopLevelContextId() {
    let latest = null;
    for (const entry of this.executionContexts.values()) {
      if (this._isTopLevelTrustedEntry(entry)) {
        latest = entry.id;
      }
    }
    return latest;
  }

  async open() {
    this.ws = new globalThis.WebSocket(this.url);
    this.ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.id) {
          const item = this.pending.get(msg.id);
          if (item) {
            clearTimeout(item.timer);
            this.pending.delete(msg.id);
            if (msg.error) item.reject(new Error(msg.error.message || 'CDP Error'));
            else item.resolve(msg.result || {});
          }
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING) {
          void this.handleBinding(msg.params).catch(() => {});
        } else if (msg.method === 'Runtime.executionContextCreated') {
          const isTopTrusted = this._recordExecutionContext(msg.params?.context);
          if (isTopTrusted) {
            try { this.onContextCreated?.(msg.params?.context); } catch {}
          }
        } else if (msg.method === 'Runtime.executionContextDestroyed') {
          if (typeof msg.params?.executionContextId === 'number') {
            this.executionContexts.delete(msg.params.executionContextId);
          }
        } else if (msg.method === 'Runtime.executionContextsCleared') {
          this.executionContexts.clear();
        }
      } catch {}
    });

    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const item of this.pending.values()) {
        clearTimeout(item.timer);
        item.reject(new Error('Connection closed'));
      }
      this.pending.clear();
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP connect timeout')), 4000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      this.ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(err);
      }, { once: true });
    });
  }

  command(method, params = {}, timeoutMs = 3000) {
    if (this.closed || !this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('Not connected'));
    }
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timeout: ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async handleBinding(params) {
    if (this.closed || !params || typeof params !== 'object') return;
    if (!this.isTrustedExecutionContext(params.executionContextId)) return;

    let payload;
    try {
      payload = typeof params.payload === 'string' ? JSON.parse(params.payload) : null;
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return;
    }

    const { id, type } = payload;
    if ((typeof id !== 'string' || !id) && typeof id !== 'number') {
      return;
    }
    const input = (payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input))
      ? payload.input
      : null;

    let result = { ready: false };

    if (type === 'snapshot') {
      const rawCid = input?.conversationId;
      if (rawCid !== undefined && rawCid !== null && typeof rawCid !== 'string') {
        result = { ready: false, error: 'invalid-conversation-id' };
      } else {
        const reqCid = (typeof rawCid === 'string' && rawCid.trim()) ? rawCid : null;
        const force = !!input?.force;
        const calcOptions = {};
        if (typeof input?.selectedModel === 'string' && input.selectedModel) {
          calcOptions.selectedModel = input.selectedModel;
        }
        if (typeof input?.fallbackModel === 'string' && input.fallbackModel) {
          calcOptions.fallbackModel = input.fallbackModel;
        }
        try {
          const snapshot = await getContextSnapshot(reqCid, force, calcOptions);
          if (this.closed) return;
          // 浅拷贝后再补充 cid/conversationId，避免原地修改 context-service 内存缓存中的共享快照引用
          result = (snapshot && typeof snapshot === 'object') ? { ...snapshot } : { ready: false };
          if (reqCid) {
            result.cid = reqCid;
            result.conversationId = result.conversationId || reqCid;
          }
        } catch {
          if (this.closed) return;
          result = { ready: false, error: 'snapshot-error' };
        }
        this._logSnapshotResult(reqCid, force, result);
      }
    }

    if (this.closed) return;

    const replyScript = `window.__agContextRingBridge?.resolve(${JSON.stringify(id)}, ${JSON.stringify(result)})`;
    try {
      await this.command('Runtime.evaluate', {
        expression: replyScript,
        contextId: params.executionContextId
      });
    } catch {}
  }

  _logSnapshotResult(reqCid, force, result) {
    const logKey = reqCid || '__default__';
    const sig = result?.ready
      ? `ok:${result.used}/${result.limit}/${result.percent}`
      : 'not-ready';
    const now = Date.now();
    const prev = this.lastSnapshotLog.get(logKey);
    const shouldEmit = !prev ||
      prev.sig !== sig ||
      (now - prev.at >= 60_000);

    if (!shouldEmit) {
      prev.suppressed++;
      return;
    }

    const suppressed = prev?.suppressed || 0;
    const suffix = suppressed > 0 ? ` (suppressed ${suppressed})` : '';
    if (result?.ready) {
      logBridge(`Snapshot OK: cid=${reqCid} force=${force} used=${result.used} (${result.usedK}) limit=${result.limitK} ratio=${result.percent}${suffix}`);
    } else {
      logBridge(`Snapshot NOT ready: cid=${reqCid}${suffix}`);
    }

    if (this.lastSnapshotLog.has(logKey)) {
      this.lastSnapshotLog.delete(logKey);
    } else if (this.lastSnapshotLog.size >= 100) {
      const oldestKey = this.lastSnapshotLog.keys().next().value;
      if (oldestKey !== undefined) {
        this.lastSnapshotLog.delete(oldestKey);
      }
    }
    this.lastSnapshotLog.set(logKey, { sig, at: now, suppressed: 0 });
  }

  close() {
    this.closed = true;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('Connection closed'));
    }
    this.pending.clear();
    try { this.ws?.close(); } catch {}
  }
}

// 注入到宿主页面的宿主通信 Bridge 代码
function getBridgeScript(bindingName) {
  return `
    (function() {
      if (window !== window.top) return;
      delete window.__agContextRingBridge;
      delete window.__agContextRingHost;

      const bridgeInstId = 'br_' + Math.random().toString(36).slice(2, 10);
      const pending = new Map();
      let seq = 0;

      const call = (type, input) => new Promise((resolve) => {
        const id = bridgeInstId + '_' + (++seq);
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ ready: false, offline: true });
        }, 8500);
        pending.set(id, { resolve, timer });
        try {
          window['${bindingName}'](JSON.stringify({ id, type, input }));
        } catch {
          clearTimeout(timer);
          pending.delete(id);
          resolve({ ready: false, offline: true });
        }
      });

      window.__agContextRingBridge = {
        resolve(id, result) {
          const item = pending.get(id);
          if (item) {
            clearTimeout(item.timer);
            pending.delete(id);
            item.resolve(result);
          }
        }
      };

      window.__agContextRingHost = {
        getSnapshot: (input) => call('snapshot', input)
      };
    })();
  `;
}

/**
 * 管理与宿主窗口的 CDP 连接与注入
 */
export class RuntimeBridgeManager {
  constructor(profileDir, widgetCode, options = {}) {
    this.profileDir = profileDir;
    this.widgetCode = widgetCode;
    this.discoverTargets = typeof options.discoverTargets === 'function' ? options.discoverTargets : discoverTargets;
    this.connections = new Map();
    this.running = false;
    this.pollTimer = null;
    this.bootstrapTimer = null;
    // CDP 目标发现与脚本注入巡检的防重入锁与挂起重试机制
    this.syncInFlight = false;
    this.syncPending = false;
    this.generation = 0;
    this.targetInspectionInFlight = false;
  }

  start() {
    this.running = true;
    this.generation++;
    this.syncPending = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.bootstrapTimer) {
      clearInterval(this.bootstrapTimer);
      this.bootstrapTimer = null;
    }
    this.sync();
    // 冷启动前 15 秒采用 500ms 快频探测，一旦成功注入目标窗口立即自动退订，消除错失首拍干等 3 秒的冷启动延迟
    const bootstrapStart = Date.now();
    this.bootstrapTimer = setInterval(() => {
      if (!this.running || this.connections.size > 0 || (Date.now() - bootstrapStart >= 15000)) {
        if (this.bootstrapTimer) {
          clearInterval(this.bootstrapTimer);
          this.bootstrapTimer = null;
        }
        return;
      }
      this.sync();
    }, 500);
    this.pollTimer = setInterval(() => this.sync(), 3000);
  }

  stop() {
    this.running = false;
    this.generation++;
    this.syncPending = false;
    this.syncInFlight = false;
    this.targetInspectionInFlight = false;
    if (this.bootstrapTimer) {
      clearInterval(this.bootstrapTimer);
      this.bootstrapTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const conn of this.connections.values()) {
      conn.close();
    }
    this.connections.clear();
  }

  async sync() {
    if (!this.running) return;

    if (this.syncInFlight) {
      // 锁占用期间有新同步请求到达，设置 pending 标志，确保当前轮结束后再次执行以同步最新状态
      this.syncPending = true;
      return;
    }

    this.syncInFlight = true;
    this.targetInspectionInFlight = true;
    const currentGen = this.generation;

    try {
      // 循环处理，直到没有 pending 的请求，且当前生命周期仍有效
      do {
        this.syncPending = false;
        await this._performSync(currentGen);
        if (!this.running || this.generation !== currentGen) {
          break;
        }
      } while (this.syncPending && this.running && this.generation === currentGen);
    } finally {
      // 仅当仍处于同一生命周期世代时才释放锁，避免旧世代异步退出时覆盖新 start() 的运行锁
      if (this.generation === currentGen) {
        this.syncInFlight = false;
        this.targetInspectionInFlight = false;
      }
    }
  }

  async _performSync(gen) {
    if (!this.running || this.generation !== gen) return;

    const rawTargets = await this.discoverTargets(this.profileDir);
    if (!this.running || this.generation !== gen) return;

    const targets = Array.isArray(rawTargets) ? rawTargets.filter(isInjectablePageTarget) : null;

    if (targets !== null) {
      const activeUrls = new Set(targets.map(t => t.webSocketDebuggerUrl));

      // 仅当目标列表发现成功时，才按列表清理已经消失的页面
      for (const [url, conn] of this.connections.entries()) {
        if (!activeUrls.has(url) || conn.closed) {
          conn.close();
          this.connections.delete(url);
        }
      }
    } else {
      // 发现失败不代表页面消失：保留健康连接并继续巡检，仅移除本地已明确关闭的连接
      for (const [url, conn] of this.connections.entries()) {
        if (conn.closed) {
          conn.close();
          this.connections.delete(url);
        }
      }
    }

    if (!this.running || this.generation !== gen) return;

    // 连接新目标或巡检存量目标；发现失败时不引入新目标，但继续巡检所有存量连接
    const targetsToProcess = targets !== null
      ? targets
      : Array.from(this.connections.keys(), url => ({ webSocketDebuggerUrl: url }));

    for (const target of targetsToProcess) {
      if (!this.running || this.generation !== gen) return;

      const url = target.webSocketDebuggerUrl;
      let conn = this.connections.get(url);

      if (!conn) {
        logBridge(`Found new target: ${target.title || target.url || url}`);
        conn = new CdpConnection(url, {
          onContextCreated: () => {
            if (this.running && !conn.closed) {
              this.sync();
            }
          }
        });
        try {
          await conn.open();
          if (!this.running || this.generation !== gen) {
            conn.close();
            return;
          }

          const [frameTreeRes] = await Promise.all([
            conn.command('Page.getFrameTree').catch(() => null),
            conn.command('Runtime.enable')
          ]);
          conn.frameTreeQueried = true;
          if (!this.running || this.generation !== gen) {
            conn.close();
            return;
          }
          if (frameTreeRes?.frameTree?.frame?.id) {
            conn.setMainFrameId(frameTreeRes.frameTree.frame.id);
          }

          const topContextId = conn.getTopLevelContextId();
          const bindingParams = typeof topContextId === 'number'
            ? { name: BINDING, executionContextId: topContextId }
            : { name: BINDING };
          await conn.command('Runtime.addBinding', bindingParams).catch(() => {});
          if (!this.running || this.generation !== gen) {
            conn.close();
            return;
          }

          await conn.command('Runtime.evaluate', { expression: getBridgeScript(BINDING) });
          if (!this.running || this.generation !== gen) {
            conn.close();
            return;
          }

          const injectCode = `${this.widgetCode}\nif (typeof installAgContextRingWidget === 'function') { installAgContextRingWidget(); }`;
          await conn.command('Runtime.evaluate', { expression: injectCode });
          if (!this.running || this.generation !== gen) {
            conn.close();
            return;
          }

          this.connections.set(url, conn);
          logBridge(`Successfully connected and injected widget to ${url}`);
        } catch (err) {
          conn.close();
          continue;
        }
      } else {
        // 对已连接页面进行定期巡检，若页面发生路由重载或 Bridge 丢失，自动补漏注入
        try {
          const checkScript = `Boolean(window.__agContextRingInstalled && window.__agContextRingHost && window.__agContextRingBridge)`;
          const checkRes = await conn.command('Runtime.evaluate', { expression: checkScript, returnByValue: true });
          if (!this.running || this.generation !== gen) return;

          if (!checkRes?.result?.value) {
            if (!conn.mainFrameId && !conn.frameTreeQueried) {
              conn.frameTreeQueried = true;
              const frameTreeRes = await conn.command('Page.getFrameTree').catch(() => null);
              if (!this.running || this.generation !== gen) return;
              if (frameTreeRes?.frameTree?.frame?.id) {
                conn.setMainFrameId(frameTreeRes.frameTree.frame.id);
              }
            }
            const topContextId = conn.getTopLevelContextId();
            const bindingParams = typeof topContextId === 'number'
              ? { name: BINDING, executionContextId: topContextId }
              : { name: BINDING };
            await conn.command('Runtime.addBinding', bindingParams).catch(() => {});
            if (!this.running || this.generation !== gen) return;

            await conn.command('Runtime.evaluate', { expression: getBridgeScript(BINDING) });
            if (!this.running || this.generation !== gen) return;

            const injectCode = `${this.widgetCode}\nif (typeof installAgContextRingWidget === 'function') { installAgContextRingWidget(); }`;
            await conn.command('Runtime.evaluate', { expression: injectCode });
          }
        } catch {
          conn.close();
          this.connections.delete(url);
        }
      }
    }
  }
}
