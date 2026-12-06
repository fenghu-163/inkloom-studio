// CRITICAL: Redirect console.log to stderr IMMEDIATELY before importing anything!
// Any accidental text written to stdout corrupts the 4-byte uint32LE Native Messaging frame header and crashes Chrome's pipe.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
console.log = console.error;

import { NativeFrameDecoder, encodeNativeMessageFrames } from './protocol.mjs';
import { callDaemonRpc } from '../server/core/daemon_client.mjs';

const decoder = new NativeFrameDecoder();

function sendToExtension(payload) {
  const frames = encodeNativeMessageFrames(payload);
  for (const frame of frames) {
    rawStdoutWrite(frame);
  }
}

async function handleExtensionMessage(msg) {
  const reqId = msg?.reqId || '';
  const type = msg?.type || '';

  try {
    if (type === 'PING' || type === 'HEARTBEAT') {
      const res = await callDaemonRpc('trackBHeartbeat', {
        version: msg.version || '2.2.0',
        projectBadge: msg.projectBadge || '',
      });
      sendToExtension({ reqId, ok: true, type: 'HEARTBEAT_ACK', ...res });
      return;
    }

    if (type === 'WRITEBACK_COMPARE') {
      const res = await callDaemonRpc('trackBWritebackCompare', {
        bookId: msg.bookId,
        chapterId: msg.chapterId,
        title: msg.title || '',
        content: msg.content || '',
        modelUsed: msg.modelUsed || 'AI Studio Compare',
      });
      sendToExtension({ reqId, ok: true, type: 'WRITEBACK_ACK', bookId: msg.bookId, chapterId: msg.chapterId, result: res.ok });
      return;
    }

    if (type === 'CLEAR_COMPARE_STAGING') {
      await callDaemonRpc('trackBClearCompareStaging', {});
      sendToExtension({ reqId, ok: true });
      return;
    }

    if (type === 'JOB_RESULT') {
      const res = await callDaemonRpc('trackBJobResult', {
        jobId: msg.jobId,
        content: msg.content || '',
        error: msg.error || '',
        statusCode: msg.statusCode || 200,
        triggerFreeze: Boolean(msg.triggerFreeze),
      });
      sendToExtension({ reqId, ok: true, ...res });
      return;
    }

    if (type === 'FREEZE_TRACK_B') {
      const res = await callDaemonRpc('trackBFreeze', {
        reason: msg.reason || '网页端触发 429/403/验证拦截',
      });
      sendToExtension({ reqId, ok: true, ...res });
      return;
    }

    sendToExtension({ reqId, ok: false, error: `未知桥接消息类型: ${type}` });
  } catch (err) {
    sendToExtension({ reqId, ok: false, error: err.message || String(err) });
  }
}

// Keep stdin in raw binary Buffer mode — NEVER call process.stdin.setEncoding('utf8')!
process.stdin.on('data', (chunk) => {
  try {
    const messages = decoder.push(chunk);
    for (const msg of messages) {
      void handleExtensionMessage(msg);
    }
  } catch (err) {
    console.error('[inkloom-native-host] Frame decode error:', err.message);
  }
});

// Cleanly terminate when Chrome closes the native messaging port (prevent orphan node.exe processes!)
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
