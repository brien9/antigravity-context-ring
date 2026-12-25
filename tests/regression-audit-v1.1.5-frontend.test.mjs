import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  isTrustedWorkbenchUrl,
  isInjectablePageTarget,
  CdpConnection,
  RuntimeBridgeManager
} from '../sidecars/ring/runtime-bridge.mjs';
import { setBackendCachedSnapshot, getBackendCachedSnapshot, _getMemoryCacheInfo } from '../sidecars/ring/context-service.mjs';

const require = createRequire(import.meta.url);
const installAgContextRingWidget = require('../assets/ring-widget.cjs');
const { inferClientModelLimit, clearClientModelLimits } = installAgContextRingWidget;

function makeShadowMap() {
  const map = new Map();
  for (const id of ['ring-bar', 'tooltip-text', 'context-ring', 'ring-container', 'tooltip']) {
    const classes = new Set();
    map.set(id, {
      id,
      style: {},
      textContent: '',
      hidden: true,
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); }
      },
      addEventListener() {},
      removeEventListener() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 19, height: 19 })
    });
  }
  return map;
}

test('【v1.1.5 审计 #7.1 & #7.15】CdpConnection.handleBinding 免疫非法 payload / 非字符串 cid，且绝不原地篡改后端缓存快照引用', async () => {
  const cdp = new CdpConnection('ws://127.0.0.1:9999');
  const evaluated = [];
  cdp.command = async (method, params) => {
    if (method === 'Runtime.evaluate') {
      evaluated.push(params.expression);
    }
    return {};
  };

  // 1. 非对象 JSON ("null" / "123" / "[]") 与畸形 JSON 必须静默忽略且不抛错
  await assert.doesNotReject(() => cdp.handleBinding({ executionContextId: 1, payload: 'null' }));
  await assert.doesNotReject(() => cdp.handleBinding({ executionContextId: 1, payload: '123' }));
  await assert.doesNotReject(() => cdp.handleBinding({ executionContextId: 1, payload: '[]' }));
  await assert.doesNotReject(() => cdp.handleBinding({ executionContextId: 1, payload: '{broken' }));
  assert.equal(evaluated.length, 0, '非法 payload 不应触发 Runtime.evaluate 回传');

  // 2. 非字符串 conversationId 返回干净错误响应，绝不触发未捕获异常导致 Sidecar 崩溃
  await assert.doesNotReject(() => cdp.handleBinding({
    executionContextId: 1,
    payload: JSON.stringify({ id: 'bad_cid_1', type: 'snapshot', input: { conversationId: 12345 } })
  }));
  assert.equal(evaluated.length, 1);
  assert.ok(evaluated[0].includes('"invalid-conversation-id"'), `应返回 invalid-conversation-id 错误，实际: ${evaluated[0]}`);

  // 3. 验证通过缓存命中的快照浅拷贝回传：不原地修改 context-service memoryCache 中保存的共享对象
  _getMemoryCacheInfo().clear();
  const lowerCid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const upperCid = lowerCid.toUpperCase();
  const cachedObj = {
    ready: true,
    cid: lowerCid,
    conversationId: lowerCid,
    used: 10000,
    limit: 256000,
    ratio: 10000 / 256000,
    usedK: '10.0K',
    limitK: '256.0K',
    percent: '3.9%'
  };
  setBackendCachedSnapshot(lowerCid, cachedObj, Date.now(), {});

  await cdp.handleBinding({
    executionContextId: 1,
    payload: JSON.stringify({ id: 'clone_1', type: 'snapshot', input: { conversationId: upperCid } })
  });

  const stillCached = getBackendCachedSnapshot(lowerCid, Date.now(), {});
  assert.equal(stillCached.cid, lowerCid, '后端缓存对象中的 cid 绝不能被 handleBinding 原地篡改为大写入参');
  assert.ok(evaluated[1].includes(`"cid":"${upperCid}"`), '回传给页面的克隆对象应携带请求侧的 cid');
  _getMemoryCacheInfo().clear();
});

test('【v1.1.5 审计 #7.3】isInjectablePageTarget 与 CdpConnection 严格限制工作台来源与顶层执行上下文，阻断 iframe / 外部页面访问', async () => {
  // 1. URL 允许清单与外部页面拦截
  assert.equal(isTrustedWorkbenchUrl('https://127.0.0.1:8927/?project=test'), true);
  assert.equal(isTrustedWorkbenchUrl('http://localhost:9003/'), true);
  assert.equal(isTrustedWorkbenchUrl('https://[::1]:8927/'), true);
  assert.equal(isTrustedWorkbenchUrl('vscode-file://vscode-app/index.html'), true);
  assert.equal(isTrustedWorkbenchUrl('file:///C:/Antigravity/index.html'), true);
  assert.equal(isTrustedWorkbenchUrl('app://workbench/index.html'), true);
  assert.equal(isTrustedWorkbenchUrl('antigravity://main'), true);

  assert.equal(isInjectablePageTarget({ type: 'page', url: 'https://example.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9/1' }), false, '必须拒绝外部公网 https 页面');
  assert.equal(isInjectablePageTarget({ type: 'page', url: 'https://accounts.google.com/o/oauth2', webSocketDebuggerUrl: 'ws://127.0.0.1:9/2' }), false, '必须拒绝 OAuth 外部页面');
  assert.equal(isInjectablePageTarget({ type: 'page', url: 'http://evil.local/test', webSocketDebuggerUrl: 'ws://127.0.0.1:9/3' }), false, '必须拒绝非回环 http 页面');
  assert.equal(isInjectablePageTarget({ type: 'page', url: 'about:srcdoc', webSocketDebuggerUrl: 'ws://127.0.0.1:9/4' }), false, '必须拒绝 about:srcdoc');
  assert.equal(isInjectablePageTarget({ type: 'page', url: 'blob:https://127.0.0.1:8927/abc', webSocketDebuggerUrl: 'ws://127.0.0.1:9/5' }), false, '必须拒绝 blob: URL');
  assert.equal(isInjectablePageTarget({ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9/6' }), true, '保留无 url 字段的 Mock Target 兼容');

  // 2. CdpConnection 执行上下文追踪与 Runtime.addBinding 顶层上下文绑定
  const origWebSocket = globalThis.WebSocket;
  const sentCommands = [];
  let activeWs = null;

  class MockCdpWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.listeners = { open: [], message: [], close: [], error: [] };
      activeWs = this;
      setTimeout(() => {
        this.readyState = 1;
        for (const fn of this.listeners.open) fn({});
      }, 1);
    }
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      sentCommands.push(msg);
      queueMicrotask(() => {
        if (this.readyState !== 1) return;
        if (msg.method === 'Page.getFrameTree') {
          this._emit({ id: msg.id, result: { frameTree: { frame: { id: 'FRAME_MAIN' } } } });
          return;
        }
        if (msg.method === 'Runtime.enable') {
          this._emit({
            method: 'Runtime.executionContextCreated',
            params: { context: { id: 10, origin: 'https://127.0.0.1:8927', auxData: { isDefault: true, type: 'default', frameId: 'FRAME_MAIN' } } }
          });
          this._emit({
            method: 'Runtime.executionContextCreated',
            params: { context: { id: 20, origin: 'https://127.0.0.1:8927', auxData: { isDefault: true, type: 'default', frameId: 'FRAME_IFRAME' } } }
          });
          this._emit({
            method: 'Runtime.executionContextCreated',
            params: { context: { id: 30, origin: 'https://127.0.0.1:8927', auxData: { isDefault: false, type: 'isolated', frameId: 'FRAME_MAIN' } } }
          });
          this._emit({
            method: 'Runtime.executionContextCreated',
            params: { context: { id: 40, origin: 'https://evil.com', auxData: { isDefault: true, type: 'default', frameId: 'FRAME_MAIN' } } }
          });
          this._emit({
            method: 'Runtime.executionContextCreated',
            params: { context: { id: 50, origin: 'null', auxData: { isDefault: true, type: 'default', frameId: 'FRAME_MAIN' } } }
          });
        }
        this._emit({ id: msg.id, result: {} });
      });
    }
    _emit(payload) {
      const data = JSON.stringify(payload);
      for (const fn of this.listeners.message) fn({ data });
    }
    close() {
      this.readyState = 3;
      for (const fn of this.listeners.close) fn({});
    }
  }

  globalThis.WebSocket = MockCdpWebSocket;
  const manager = new RuntimeBridgeManager('/mock-profile', 'function installAgContextRingWidget(){}', {
    discoverTargets: async () => [{
      type: 'page',
      url: 'https://127.0.0.1:8927/?project=test',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9999/devtools/page/main'
    }]
  });

  try {
    manager.start();
    await new Promise(r => setTimeout(r, 60));

    const addBindingCmd = sentCommands.find(c => c.method === 'Runtime.addBinding');
    assert.ok(addBindingCmd, '必须发送 Runtime.addBinding');
    assert.equal(addBindingCmd.params.executionContextId, 10, 'Runtime.addBinding 必须绑定到顶层受信任 executionContextId=10');

    const conn = manager.connections.get('ws://127.0.0.1:9999/devtools/page/main');
    assert.ok(conn, '应建立连接');
    assert.equal(conn.isTrustedExecutionContext(10), true, '顶层默认上下文 id=10 应受信任');
    assert.equal(conn.isTrustedExecutionContext(20), false, 'iframe 子帧上下文 id=20 必须拒绝');
    assert.equal(conn.isTrustedExecutionContext(30), false, 'isolated 世界 id=30 必须拒绝');
    assert.equal(conn.isTrustedExecutionContext(40), false, '外部来源 https://evil.com 必须拒绝');
    assert.equal(conn.isTrustedExecutionContext(50), false, '沙箱 null 来源必须拒绝');
    assert.equal(conn.isTrustedExecutionContext(999), false, '未知 executionContextId 必须拒绝');

    // 通过 WebSocket 推送 iframe 发来的 Runtime.bindingCalled（以及非法 null），验证被静默拒绝且不触发 Runtime.evaluate
    const evalCountBefore = sentCommands.filter(c => c.method === 'Runtime.evaluate').length;
    activeWs._emit({
      method: 'Runtime.bindingCalled',
      params: { name: '__agContextRingCall', executionContextId: 20, payload: JSON.stringify({ id: 'iframe_1', type: 'snapshot', input: {} }) }
    });
    activeWs._emit({
      method: 'Runtime.bindingCalled',
      params: { name: '__agContextRingCall', executionContextId: 10, payload: 'null' }
    });
    await new Promise(r => setTimeout(r, 40));
    const evalCountAfter = sentCommands.filter(c => c.method === 'Runtime.evaluate').length;
    assert.equal(evalCountAfter, evalCountBefore, 'iframe 请求与顶层畸形 null payload 均不得产生回传 evaluate');

    // 上下文销毁后不再受信任
    activeWs._emit({ method: 'Runtime.executionContextDestroyed', params: { executionContextId: 10 } });
    assert.equal(conn.isTrustedExecutionContext(10), false, '已销毁的 executionContextId 必须立即撤销信任');
  } finally {
    manager.stop();
    globalThis.WebSocket = origWebSocket;
  }
});

test('【v1.1.5 审计 #7.7】RuntimeBridgeManager.sync() 在 stop()/start() 跨世代交叠时旧世代 finally 不得破坏新世代互斥锁', async () => {
  let resolveGen1 = null;
  let resolveGen2 = null;
  let discoverCalls = 0;

  const manager = new RuntimeBridgeManager('/mock-profile', '/* widget */', {
    discoverTargets: () => {
      discoverCalls++;
      if (discoverCalls === 1) {
        return new Promise(r => { resolveGen1 = r; });
      }
      if (discoverCalls === 2) {
        return new Promise(r => { resolveGen2 = r; });
      }
      return Promise.resolve([]);
    }
  });

  try {
    manager.start(); // Gen 1 发起 discoverTargets 并挂起
    assert.equal(manager.syncInFlight, true);
    assert.equal(discoverCalls, 1);

    manager.stop();  // Gen 2 (停止)
    manager.start(); // Gen 3 立即发起新 discoverTargets 并挂起
    assert.equal(manager.syncInFlight, true);
    assert.equal(discoverCalls, 2);

    // 让已过期的 Gen 1 结束并执行其 finally 块
    resolveGen1([]);
    await new Promise(r => setTimeout(r, 20));

    assert.equal(manager.syncInFlight, true, '旧世代 finally 绝不能清零新世代正在持有的 syncInFlight 锁');
    assert.equal(manager.targetInspectionInFlight, true, '旧世代 finally 绝不能清零新世代 targetInspectionInFlight');

    // 新世代进行期间若再来 sync() 必须排队而非并发重入
    manager.sync();
    assert.equal(discoverCalls, 2, '锁未被破坏时并发 sync() 必须合并为 syncPending 而非重入');
    assert.equal(manager.syncPending, true);

    // 释放新世代
    resolveGen2([]);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(discoverCalls, 3, '新世代完成后应正常消费 syncPending 执行一次补充同步');
    assert.equal(manager.syncInFlight, false);
  } finally {
    manager.stop();
  }
});

test('【v1.1.5 审计 #7.2】主窗格新建草稿与右侧 subagentView 共存时，主草稿绝不向上爬升窃取子代理会话 ID', async () => {
  const WORKER_CID = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
  const rpcCalls = [];
  const shadowByKey = new Map();
  const mockBody = { isConnected: true, parentElement: null };

  // 右侧 subagentView 结构
  const subagentConvSibling = {
    isConnected: true,
    hasAttribute: (attr) => attr === 'data-cascade-id',
    getAttribute: (attr) => attr === 'data-cascade-id' ? WORKER_CID : ''
  };

  // 公共工作台根节点（位于 document.body 下，同时包裹主草稿窗格与右侧 subagentView）
  const workbenchRoot = {
    isConnected: true,
    parentElement: mockBody,
    textContent: '今天有什么我们可以一起完成的？',
    matches: () => false,
    hasAttribute: () => false,
    closest: () => null,
    // 关键：在公共根节点调用 querySelector('[data-testid="subagent-tab-conversation"][data-cascade-id]') 会命中右侧子代理！
    querySelector: (sel) => sel.includes('subagent-tab-conversation') ? subagentConvSibling : null,
    querySelectorAll: () => []
  };

  // 主窗格：新建空白草稿（无 conversationId、无 data-cascade-id）
  const mainDraftWrapper = {
    isConnected: true,
    parentElement: workbenchRoot,
    textContent: '今天有什么我们可以一起完成的？',
    matches: (sel) => sel.includes('welcome'),
    hasAttribute: () => false,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const mainFlex = {
    isConnected: true,
    insertedNodes: [],
    contains(n) { return this.insertedNodes.includes(n); },
    insertBefore(n) { if (!this.insertedNodes.includes(n)) this.insertedNodes.push(n); }
  };
  const mainDraftProvider = {
    getState: () => ({ conversationId: '', turns: [], trajectorySlice: { totalStepsLength: 0 } }),
    onDidChange: () => () => {}
  };
  const mainDraftBox = {
    isConnected: true,
    parentElement: mainDraftWrapper,
    __reactFiber$test: { memoizedProps: { cascadeContext: { state: { agentStateProvider: mainDraftProvider } } } },
    getClientRects: () => [{ width: 500, height: 100 }],
    hasAttribute: () => false,
    closest: () => null,
    querySelector: (sel) => sel.includes('model-selector-trigger') ? mainModel : null,
    contains: (n) => mainFlex.insertedNodes.includes(n) || n === mainModel || n === mainEditor
  };
  const mainModel = {
    isConnected: true,
    parentElement: mainFlex,
    textContent: 'Gemini 4 Argon',
    getAttribute: () => '',
    getClientRects: () => [{ width: 90, height: 24 }],
    closest: (sel) => sel.includes('agent-input-box') ? mainDraftBox : (sel.includes('flex-1') ? mainFlex : null)
  };
  const mainEditor = {
    isConnected: true,
    getClientRects: () => [{ width: 450, height: 50 }],
    addEventListener() {},
    removeEventListener() {},
    closest: (sel) => sel.includes('agent-input-box') ? mainDraftBox : null
  };

  // 右侧 subagentView 容器（位于同一 workbenchRoot 之下）
  const subpaneRoot = {
    isConnected: true,
    parentElement: workbenchRoot,
    hasAttribute: (attr) => attr === 'data-media-drop-scope',
    getAttribute: (attr) => attr === 'data-media-drop-scope' ? 'subpane' : '',
    querySelector: (sel) => sel.includes('subagent-tab-conversation') ? subagentConvSibling : null,
    closest: (sel) => sel.includes('subpane') ? subpaneRoot : null
  };
  const subComposerWrapper = {
    isConnected: true,
    parentElement: subpaneRoot,
    hasAttribute: (attr) => attr === 'data-side-panel-composer',
    matches: (sel) => sel.includes('data-side-panel-composer'),
    closest: (sel) => {
      if (sel.includes('subpane')) return subpaneRoot;
      if (sel.includes('data-side-panel-composer')) return subComposerWrapper;
      return null;
    }
  };
  const subFooterLeft = {
    isConnected: true,
    appendedNodes: [],
    contains(n) { return this.appendedNodes.includes(n); },
    appendChild(n) { if (!this.appendedNodes.includes(n)) this.appendedNodes.push(n); }
  };
  const subagentBox = {
    isConnected: true,
    parentElement: subComposerWrapper,
    getClientRects: () => [{ width: 340, height: 80 }],
    hasAttribute: () => false,
    closest: (sel) => {
      if (sel.includes('subpane')) return subpaneRoot;
      if (sel.includes('data-side-panel-composer')) return subComposerWrapper;
      return null;
    },
    querySelector: (sel) => sel.includes('agy-composer-footer') ? subFooterLeft : null,
    contains: (n) => subFooterLeft.appendedNodes.includes(n) || n === subFooterLeft || n === subagentEditor
  };
  const subagentEditor = {
    isConnected: true,
    getClientRects: () => [{ width: 320, height: 48 }],
    addEventListener() {},
    removeEventListener() {},
    closest: (sel) => sel.includes('agent-input-box') ? subagentBox : null
  };

  let created = 0;
  globalThis.location = { pathname: '/' };
  globalThis.window = {
    top: null,
    innerWidth: 1440,
    __agContextRingHost: {
      getSnapshot: async (req) => {
        rpcCalls.push(req.conversationId);
        return {
          ready: true,
          cid: WORKER_CID,
          conversationId: WORKER_CID,
          used: 128000,
          limit: 512000,
          ratio: 0.25,
          usedK: '128.0K',
          limitK: '512.0K',
          percent: '25.0%',
          tooltip: '25.0% · 128.0K / 512.0K 上下文已使用'
        };
      }
    },
    addEventListener() {},
    removeEventListener() {}
  };
  globalThis.window.top = globalThis.window;
  globalThis.document = {
    documentElement: {},
    body: mockBody,
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => mainDraftBox,
    querySelectorAll: (sel) => {
      if (sel.includes('contenteditable')) return [mainEditor, subagentEditor];
      if (sel.includes('model-selector-trigger')) return [mainModel];
      return [];
    },
    createElement: () => {
      const key = ++created === 1 ? 'main' : 'sub';
      const sMap = makeShadowMap();
      shadowByKey.set(key, sMap);
      return {
        id: '',
        style: {},
        isConnected: true,
        previousElementSibling: key === 'main' ? mainModel : null,
        addEventListener() {},
        remove() { this.isConnected = false; },
        attachShadow: () => ({
          innerHTML: '',
          getElementById: (id) => sMap.get(id),
          querySelector: () => ({ style: {} })
        })
      };
    }
  };
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  globalThis.getComputedStyle = () => ({ visibility: 'visible' });
  globalThis.MutationObserver = class { observe() {} disconnect() {} };

  try {
    installAgContextRingWidget();
    await new Promise(r => setTimeout(r, 60));

    const mainTip = shadowByKey.get('main')?.get('tooltip-text')?.textContent || '';
    const subTip = shadowByKey.get('sub')?.get('tooltip-text')?.textContent || '';
    assert.match(mainTip, /^新会话 · 0\.0K \/ 512\.0K 上下文未占用/, `主草稿窗格绝不能窃取右侧子代理 CID，实际: ${mainTip}`);
    assert.equal(subTip, '25.0% · 128.0K / 512.0K 上下文已使用', '右侧 subagentView 仍须正常提取自身 WORKER_CID 并渲染');
    assert.equal(rpcCalls.length, 1, '仅有 subagentView 发起 1 次 WORKER_CID 请求，主草稿 0 请求');
  } finally {
    globalThis.window?.__agContextRingDispose?.();
    delete globalThis.location;
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.localStorage;
    delete globalThis.getComputedStyle;
    delete globalThis.MutationObserver;
  }
});

test('【v1.1.5 审计 #7.4】destroyPaneInstance 卸载窗格时立即解绑 editor focus 监听并清理绑定标记，杜绝分离 DOM 泄漏', async () => {
  const CID = '12121212-3434-5656-7878-909090909090';
  let paneMounted = true;
  let mutationCb = null;
  let focusRemoveCalls = 0;

  const mockBody = { isConnected: true, parentElement: null };
  const box = {
    get isConnected() { return paneMounted; },
    parentElement: mockBody,
    __reactFiber$test: {
      memoizedProps: {
        cascadeContext: {
          state: {
            agentStateProvider: {
              getState: () => ({ conversationId: CID, turns: [{ id: '1' }] }),
              onDidChange: () => () => {}
            }
          }
        }
      }
    },
    getClientRects: () => paneMounted ? [{ width: 400, height: 100 }] : [],
    closest: () => null,
    contains: () => paneMounted
  };
  const flexContainer = {
    isConnected: true,
    insertedNodes: [],
    contains(n) { return this.insertedNodes.includes(n); },
    insertBefore(n) { if (!this.insertedNodes.includes(n)) this.insertedNodes.push(n); }
  };
  const modelEl = {
    get isConnected() { return paneMounted; },
    parentElement: flexContainer,
    textContent: 'Gemini 4 Argon',
    getAttribute: () => '',
    getClientRects: () => paneMounted ? [{ width: 80, height: 24 }] : [],
    closest: (sel) => sel.includes('agent-input-box') ? box : (sel.includes('flex') ? flexContainer : null)
  };
  const editorEl = {
    get isConnected() { return paneMounted; },
    getClientRects: () => paneMounted ? [{ width: 380, height: 60 }] : [],
    addEventListener() {},
    removeEventListener(evt) { if (evt === 'focus') focusRemoveCalls++; },
    closest: (sel) => sel.includes('agent-input-box') ? box : null
  };

  const shadowMap = makeShadowMap();
  globalThis.location = { pathname: `/c/${CID}` };
  globalThis.window = {
    top: null,
    innerWidth: 1440,
    __agContextRingHost: { getSnapshot: async () => ({ ready: true, cid: CID, used: 1000, limit: 512000, ratio: 1000 / 512000 }) },
    addEventListener() {},
    removeEventListener() {}
  };
  globalThis.window.top = globalThis.window;
  globalThis.document = {
    documentElement: {},
    body: mockBody,
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => paneMounted ? box : null,
    querySelectorAll: (sel) => {
      if (!paneMounted) return [];
      if (sel.includes('contenteditable')) return [editorEl];
      if (sel.includes('model-selector-trigger')) return [modelEl];
      return [];
    },
    createElement: () => ({
      id: '',
      style: {},
      isConnected: true,
      previousElementSibling: modelEl,
      addEventListener() {},
      remove() { this.isConnected = false; },
      attachShadow: () => ({
        innerHTML: '',
        getElementById: (id) => shadowMap.get(id),
        querySelector: () => ({ style: {} })
      })
    })
  };
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  globalThis.getComputedStyle = () => ({ visibility: 'visible' });
  globalThis.MutationObserver = class {
    constructor(cb) { mutationCb = cb; }
    observe() {}
    disconnect() {}
  };

  try {
    installAgContextRingWidget();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(editorEl.__agRingBound, true, '挂载后 editor 应绑定 focus 监听');

    // 模拟关闭该分屏（不调用全局 __agContextRingDispose），触发 MutationObserver -> mount() -> destroyPaneInstance()
    paneMounted = false;
    mutationCb();
    await new Promise(r => setTimeout(r, 160));

    assert.equal(focusRemoveCalls, 1, '分屏销毁时必须调用 editor.removeEventListener("focus", ...)');
    assert.equal(editorEl.__agRingBound, undefined, '分屏销毁后必须清除 editor.__agRingBound');
    assert.equal(editorEl.__agRingFocusHandler, undefined, '分屏销毁后必须清除 editor.__agRingFocusHandler');
  } finally {
    globalThis.window?.__agContextRingDispose?.();
    delete globalThis.location;
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.localStorage;
    delete globalThis.getComputedStyle;
    delete globalThis.MutationObserver;
  }
});

test('【v1.1.5 审计 #7.5】从已识别会话切入无法识别会话视图时清除旧环为未就绪等待态，真离线仍保留 (离线) 提示', async () => {
  const CID = '33333333-4444-5555-6666-777777777777';
  let currentCid = CID;
  let nextResp = {
    ready: true,
    cid: CID,
    conversationId: CID,
    used: 128000,
    limit: 256000,
    ratio: 0.5,
    usedK: '128.0K',
    limitK: '256.0K',
    percent: '50.0%',
    tooltip: '50.0% · 128.0K / 256.0K 上下文已使用'
  };

  const windowListeners = new Map();
  const mockBody = { isConnected: true, parentElement: null };
  const realTurnEl = {
    isConnected: true,
    matches: (sel) => sel.includes('user-input-step'),
    querySelector: () => null,
    getClientRects: () => [{ width: 300, height: 40 }],
    closest: () => null,
    textContent: '真实历史消息'
  };
  const convView = {
    isConnected: true,
    parentElement: mockBody,
    matches: (sel) => sel.includes('conversation-view'),
    closest: (sel) => sel.includes('conversation-view') ? convView : null,
    hasAttribute: () => false,
    getAttribute: () => null,
    querySelector: (sel) => sel.includes('user-input-step') ? realTurnEl : null,
    querySelectorAll: (sel) => sel.includes('user-input-step') ? [realTurnEl] : []
  };
  const box = {
    isConnected: true,
    parentElement: convView,
    __reactFiber$test: {
      memoizedProps: {
        cascadeContext: {
          state: {
            agentStateProvider: {
              getState: () => ({ conversationId: currentCid, turns: [{ id: 't1' }], trajectorySlice: { totalStepsLength: 5 } }),
              onDidChange: () => () => {}
            }
          }
        }
      }
    },
    getClientRects: () => [{ width: 400, height: 100 }],
    closest: (sel) => sel.includes('conversation-view') ? convView : null,
    contains: () => true
  };
  const flexContainer = {
    isConnected: true,
    insertedNodes: [],
    contains(n) { return this.insertedNodes.includes(n); },
    insertBefore(n) { if (!this.insertedNodes.includes(n)) this.insertedNodes.push(n); }
  };
  const modelEl = {
    isConnected: true,
    parentElement: flexContainer,
    textContent: 'Claude Opus 5.5',
    getAttribute: () => '',
    getClientRects: () => [{ width: 80, height: 24 }],
    closest: (sel) => sel.includes('agent-input-box') ? box : (sel.includes('flex') ? flexContainer : null)
  };
  const editorEl = {
    isConnected: true,
    getClientRects: () => [{ width: 380, height: 60 }],
    addEventListener() {},
    removeEventListener() {},
    closest: (sel) => sel.includes('agent-input-box') ? box : null
  };

  const shadowMap = makeShadowMap();
  globalThis.location = { pathname: '/' };
  globalThis.window = {
    top: null,
    innerWidth: 1440,
    __agContextRingHost: { getSnapshot: async () => nextResp },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { windowListeners.get(type)?.delete(fn); },
    dispatchEvent(evt) {
      for (const fn of Array.from(windowListeners.get(evt.type) || [])) fn(evt);
    }
  };
  globalThis.window.top = globalThis.window;
  globalThis.document = {
    documentElement: {},
    body: mockBody,
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => box,
    querySelectorAll: (sel) => {
      if (sel.includes('contenteditable')) return [editorEl];
      if (sel.includes('model-selector-trigger')) return [modelEl];
      return [];
    },
    createElement: () => ({
      id: '',
      style: {},
      isConnected: true,
      previousElementSibling: modelEl,
      addEventListener() {},
      remove() { this.isConnected = false; },
      attachShadow: () => ({
        innerHTML: '',
        getElementById: (id) => shadowMap.get(id),
        querySelector: () => ({ style: {} })
      })
    })
  };
  globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  globalThis.getComputedStyle = () => ({ visibility: 'visible' });
  globalThis.MutationObserver = class { observe() {} disconnect() {} };

  try {
    installAgContextRingWidget();
    await new Promise(r => setTimeout(r, 50));
    assert.equal(shadowMap.get('tooltip-text').textContent, '50.0% · 128.0K / 256.0K 上下文已使用');

    // 1. 真实离线：同会话下 RPC 返回 { ready: false } 必须保留旧环并加 (离线)
    nextResp = { ready: false };
    globalThis.window.dispatchEvent({ type: 'focus' });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(shadowMap.get('ring-bar').style.opacity, '0.7');
    assert.match(shadowMap.get('tooltip-text').textContent, /\(离线\)$/);

    // 2. 切入无法识别会话 (currentCid = null, 非草稿)：必须清空旧环并展示未识别等待态，绝不能滞留旧会话 + (离线)
    currentCid = null;
    globalThis.window.dispatchEvent({ type: 'focus' });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(shadowMap.get('tooltip-text').textContent, '无法识别当前会话，正在等待宿主加载');
    assert.equal(shadowMap.get('ring-bar').style.opacity, '0');
    assert.equal(shadowMap.get('context-ring').classList.contains('unready'), true);
  } finally {
    globalThis.window?.__agContextRingDispose?.();
    delete globalThis.location;
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.localStorage;
    delete globalThis.getComputedStyle;
    delete globalThis.MutationObserver;
  }
});

test('【v1.1.5 审计 #7.6 & #7.8】Fiber 权威快照不跨族污染模型限额缓存，且 60s rpcCooldownUntil 在切会话或 force=true 时立即解除', async () => {
  const CID_A = 'aaaa1111-2222-3333-4444-555566667777';
  const CID_B = 'bbbb1111-2222-3333-4444-555566667777';
  let activeCid = CID_A;
  let onDidChangeCb = null;
  const rpcCalls = [];
  let rpcShouldFail = true;

  const storageMap = new Map();
  const windowListeners = new Map();
  const mockBody = { isConnected: true, parentElement: null };

  let useDegradedStepsOnly = false;
  const provider = {
    getState: () => {
      if (useDegradedStepsOnly) {
        return {
          conversationId: activeCid,
          turns: [{ id: 't1' }],
          trajectorySlice: {
            totalStepsLength: 10,
            steps: [{ stepIndex: 9, metadata: { modelUsage: { inputTokens: 102400, outputTokens: 0, model: 'MODEL_PLACEHOLDER_M402' } } }]
          }
        };
      }
      return {
        conversationId: activeCid,
        turns: [{ id: 't1' }],
        trajectorySlice: { totalStepsLength: 10 },
        // 模拟 Gemini 4 512K 窗口下的 Fiber contextWindowUsage（不含模型名）
        contextWindowUsage: {
          estimatedTokensUsed: 102400,
          maxContextTokens: 512000,
          lastStepIndex: 9
        }
      };
    },
    onDidChange: (cb) => {
      onDidChangeCb = cb;
      return () => { onDidChangeCb = null; };
    }
  };
  const box = {
    isConnected: true,
    parentElement: mockBody,
    __reactFiber$test: { memoizedProps: { cascadeContext: { state: { agentStateProvider: provider } } } },
    getClientRects: () => [{ width: 400, height: 100 }],
    closest: () => null,
    contains: () => true
  };
  const flexContainer = {
    isConnected: true,
    insertedNodes: [],
    contains(n) { return this.insertedNodes.includes(n); },
    insertBefore(n) { if (!this.insertedNodes.includes(n)) this.insertedNodes.push(n); }
  };
  // UI 下拉按钮已切到 256K 的 Claude Opus 5.5，但 Fiber contextWindowUsage 仍为 512K
  const modelEl = {
    isConnected: true,
    parentElement: flexContainer,
    textContent: 'Claude Opus 5.5',
    getAttribute: () => '',
    getClientRects: () => [{ width: 80, height: 24 }],
    closest: (sel) => sel.includes('agent-input-box') ? box : (sel.includes('flex') ? flexContainer : null)
  };
  const editorEl = {
    isConnected: true,
    getClientRects: () => [{ width: 380, height: 60 }],
    addEventListener() {},
    removeEventListener() {},
    closest: (sel) => sel.includes('agent-input-box') ? box : null
  };

  const shadowMap = makeShadowMap();
  globalThis.location = { pathname: '/' };
  globalThis.window = {
    top: null,
    innerWidth: 1440,
    __agContextRingHost: {
      getSnapshot: async (req) => {
        rpcCalls.push({ cid: req.conversationId, force: !!req.force });
        if (rpcShouldFail) return { ready: false };
        return {
          ready: true,
          cid: req.conversationId,
          conversationId: req.conversationId,
          used: 64000,
          limit: 256000,
          ratio: 0.25,
          usedK: '64.0K',
          limitK: '256.0K',
          percent: '25.0%',
          tooltip: '25.0% · 64.0K / 256.0K 上下文已使用'
        };
      }
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { windowListeners.get(type)?.delete(fn); },
    dispatchEvent(evt) {
      for (const fn of Array.from(windowListeners.get(evt.type) || [])) fn(evt);
    }
  };
  globalThis.window.top = globalThis.window;
  globalThis.document = {
    documentElement: {},
    body: mockBody,
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => box,
    querySelectorAll: (sel) => {
      if (sel.includes('contenteditable')) return [editorEl];
      if (sel.includes('model-selector-trigger')) return [modelEl];
      return [];
    },
    createElement: () => ({
      id: '',
      style: {},
      isConnected: true,
      previousElementSibling: modelEl,
      addEventListener() {},
      remove() { this.isConnected = false; },
      attachShadow: () => ({
        innerHTML: '',
        getElementById: (id) => shadowMap.get(id),
        querySelector: () => ({ style: {} })
      })
    })
  };
  globalThis.localStorage = {
    getItem: (k) => storageMap.get(k) || null,
    setItem: (k, v) => storageMap.set(k, v),
    removeItem: (k) => storageMap.delete(k)
  };
  globalThis.getComputedStyle = () => ({ visibility: 'visible' });
  globalThis.MutationObserver = class { observe() {} disconnect() {} };

  try {
    clearClientModelLimits();
    installAgContextRingWidget();
    await new Promise(r => setTimeout(r, 50));

    // #7.6 验证：Claude Opus 5.5 绝不能被 Fiber 的 512000 污染进动态限额缓存
    assert.equal(inferClientModelLimit('Claude Opus 5.5'), 256_000, 'Fiber 无权威模型标识时绝不能用 512K 污染 Claude Opus 5.5');
    assert.equal(storageMap.get('ag_ring_model_limits_v1'), undefined, 'LocalStorage 不应被写入跨族污染限额');

    // 此时 CID_A 因 RPC 失败 + Fiber 兜底进入了 60s rpcCooldownUntil：
    // 验证被动 focus 确实命中冷却（不新增 RPC）
    const countAfterInit = rpcCalls.length;
    assert.equal(countAfterInit, 1);
    globalThis.window.dispatchEvent({ type: 'focus' });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(rpcCalls.length, 1, '同会话冷却期内被动刷新应复用 Fiber 快照，不发 RPC');

    // #7.8 验证 1：仅剩降级 fiber-steps 兜底时，agentStateProvider.onDidChange (force=true) 必须绕过 60s 冷却发起 RPC
    assert.ok(typeof onDidChangeCb === 'function');
    useDegradedStepsOnly = true;
    onDidChangeCb();
    await new Promise(r => setTimeout(r, 310)); // 等待 250ms debounce
    assert.equal(rpcCalls.length, 2, '降级 fiber-steps 场景下 force=true 必须绕过 60s rpcCooldownUntil');
    assert.equal(rpcCalls[1].force, true);

    // #7.8 验证 2：切换到新会话 CID_B 时必须立即清空 rpcCooldownUntil，被动刷新直接请求后端 RPC
    useDegradedStepsOnly = false;
    rpcShouldFail = false;
    activeCid = CID_B;
    globalThis.window.dispatchEvent({ type: 'focus' });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(rpcCalls.length, 3, '切换会话后必须清空 rpcCooldownUntil 并立即请求 CID_B 后端快照');
    assert.equal(rpcCalls[2].cid, CID_B);
    assert.equal(shadowMap.get('tooltip-text').textContent, '25.0% · 64.0K / 256.0K 上下文已使用');
  } finally {
    globalThis.window?.__agContextRingDispose?.();
    clearClientModelLimits();
    delete globalThis.location;
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.localStorage;
    delete globalThis.getComputedStyle;
    delete globalThis.MutationObserver;
  }
});

test('【v1.1.5 审计 #7.15】inferClientModelLimit 与后端 model-limits 对齐 Claude 3.5 / 3.7 (160K)', () => {
  clearClientModelLimits();
  assert.equal(inferClientModelLimit('claude-3.5-sonnet'), 160_000);
  assert.equal(inferClientModelLimit('claude-3-5-sonnet'), 160_000);
  assert.equal(inferClientModelLimit('claude-3.7-sonnet'), 160_000);
  assert.equal(inferClientModelLimit('MODEL_CLAUDE_3_7_SONNET'), 160_000);
  assert.equal(inferClientModelLimit('MODEL_CLAUDE_3_5_SONNET'), 160_000);
  assert.equal(inferClientModelLimit('claude-opus-5.5'), 256_000, 'Claude 5.5 必须维持 256K');
});
