const NATIVE_HOST = 'com.inkloom.bridge';
let nativePort = null;
let reconnectTimer = null;
let chunkBuffer = new Map();
let pendingReqs = new Map();

let bridgeState = {
  connected: false,
  lastSyncAt: null,
  compareStaging: null,
  activeProjectBadge: '',
  daemonStatus: null,
  lastError: '',
};

function reassembleIfChunked(msg) {
  if (!msg || msg.__inkloom_chunk_v1 !== true) return msg;
  const { transferId, index, total, dataB64 } = msg;
  let slot = chunkBuffer.get(transferId);
  if (!slot) {
    slot = { parts: new Array(total).fill(null), count: 0 };
    chunkBuffer.set(transferId, slot);
  }
  if (slot.parts[index] === null) {
    slot.parts[index] = dataB64;
    slot.count++;
  }
  if (slot.count >= total) {
    chunkBuffer.delete(transferId);
    const json = new TextDecoder('utf-8').decode(
      Uint8Array.from(atob(slot.parts.join('')), (c) => c.charCodeAt(0))
    );
    return JSON.parse(json);
  }
  return null;
}

function connectToNativeHost() {
  if (nativePort) return;
  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST);
    bridgeState.connected = true;
    bridgeState.lastError = '';

    nativePort.onMessage.addListener((rawMsg) => {
      const msg = reassembleIfChunked(rawMsg);
      if (!msg) return;

      if (msg.reqId && pendingReqs.has(msg.reqId)) {
        const resolver = pendingReqs.get(msg.reqId);
        pendingReqs.delete(msg.reqId);
        resolver(msg);
      }

      if (msg.type === 'HEARTBEAT_ACK') {
        bridgeState.connected = true;
        bridgeState.lastSyncAt = new Date().toISOString();
        bridgeState.daemonStatus = msg.status || null;
        if (msg.compareStaging !== undefined) {
          bridgeState.compareStaging = msg.compareStaging;
          chrome.storage.local.set({ inkloomCompareStaging: msg.compareStaging });
        }
        if (msg.nextJob) {
          void dispatchAutoTemporaryChatJob(msg.nextJob);
        }
      }
    });

    nativePort.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError?.message || 'Native host disconnected';
      nativePort = null;
      bridgeState.connected = false;
      bridgeState.lastError = err;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connectToNativeHost, 4000);
    });

    sendNative({ type: 'HEARTBEAT', version: '2.2.0', projectBadge: bridgeState.activeProjectBadge });
  } catch (err) {
    nativePort = null;
    bridgeState.connected = false;
    bridgeState.lastError = err.message;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectToNativeHost, 6000);
  }
}

function sendNative(payload) {
  if (!nativePort) connectToNativeHost();
  if (!nativePort) return Promise.resolve({ ok: false, error: '未连接本地 Native Host' });
  const reqId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      pendingReqs.delete(reqId);
      resolve({ ok: false, error: 'Native Host 响应超时' });
    }, 15000);
    pendingReqs.set(reqId, (res) => {
      clearTimeout(t);
      resolve(res);
    });
    try {
      nativePort.postMessage({ ...payload, reqId });
    } catch (err) {
      clearTimeout(t);
      pendingReqs.delete(reqId);
      resolve({ ok: false, error: err.message });
    }
  });
}

async function dispatchAutoTemporaryChatJob(job) {
  try {
    const modelId = encodeURIComponent(job.modelId || 'gemini-4-argon');
    const url = `https://aistudio.google.com/prompts/new_chat?model=${modelId}`;
    await chrome.storage.local.set({ inkloomActiveAutoJob: job });
    await chrome.tabs.create({ url, active: false });
  } catch (err) {
    await sendNative({
      type: 'JOB_RESULT',
      jobId: job.jobId,
      error: `创建 AI Studio 标签页失败: ${err.message}`,
    });
  }
}

setInterval(() => {
  void sendNative({
    type: 'HEARTBEAT',
    version: '2.2.0',
    projectBadge: bridgeState.activeProjectBadge,
  });
}, 8000);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.action === 'GET_BRIDGE_STATE') {
    if (!bridgeState.connected || !bridgeState.daemonStatus) {
      sendNative({
        type: 'HEARTBEAT',
        version: '2.2.0',
        projectBadge: bridgeState.activeProjectBadge,
      })
        .catch(() => {})
        .finally(() => sendResponse({ ...bridgeState }));
      return true;
    }
    sendResponse({ ...bridgeState });
    return false;
  }

  if (msg?.action === 'REPORT_PROJECT_BADGE') {
    bridgeState.activeProjectBadge = msg.projectBadge || '';
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.action === 'WRITEBACK_COMPARE') {
    sendNative({
      type: 'WRITEBACK_COMPARE',
      bookId: msg.bookId,
      chapterId: msg.chapterId,
      title: msg.title || '',
      content: msg.content || '',
      modelUsed: msg.modelUsed || 'AI Studio Compare',
    }).then(sendResponse);
    return true;
  }

  if (msg?.action === 'REPORT_AUTO_JOB_RESULT') {
    chrome.storage.local.remove('inkloomActiveAutoJob');
    sendNative({
      type: 'JOB_RESULT',
      jobId: msg.jobId,
      content: msg.content || '',
      error: msg.error || '',
      statusCode: msg.statusCode || 200,
      triggerFreeze: Boolean(msg.triggerFreeze),
    }).then(sendResponse);
    return true;
  }

  if (msg?.action === 'TRIGGER_FREEZE') {
    sendNative({
      type: 'FREEZE_TRACK_B',
      reason: msg.reason || '检测到 AI Studio 验证或限额异常',
    }).then(sendResponse);
    return true;
  }

  return false;
});

connectToNativeHost();
