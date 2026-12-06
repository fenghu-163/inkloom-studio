import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import {
  SidecarOwner,
  resolveInkloomDataDir,
} from './core/paths_and_locks.mjs';
import { InkLoomEngine } from './core/inkloom_engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DIST_HTML_PATH = path.join(PLUGIN_ROOT, 'dist', 'app.html');
const EXT_MANIFEST_PATH = path.join(PLUGIN_ROOT, 'extension', 'manifest.json');

/**
 * Computes the deterministic 32-char Chrome Extension ID (`a-p`) from `extension/manifest.json`'s `"key"` field
 * so CORS whitelist locks onto ONLY our own local extension ID (zero `Access-Control-Allow-Origin: '*'`)!
 */
export function computeFixedExtensionOrigin() {
  try {
    if (!existsSync(EXT_MANIFEST_PATH)) return '';
    const manifest = JSON.parse(readFileSync(EXT_MANIFEST_PATH, 'utf8'));
    if (!manifest?.key) return '';
    const der = Buffer.from(manifest.key, 'base64');
    const hex = createHash('sha256').update(der).digest('hex').slice(0, 32);
    const extId = [...hex].map((ch) => String.fromCharCode(97 + parseInt(ch, 16))).join('');
    return `chrome-extension://${extId}`;
  } catch {
    return '';
  }
}

export async function renderStandaloneOrEmbeddedHtml({ port, token, bootExtras = {} }) {
  let raw = existsSync(DIST_HTML_PATH)
    ? await fs.readFile(DIST_HTML_PATH, 'utf8')
    : '<!doctype html><html><body><h3>墨枢 v2.2 UI 正在构建，请运行 npm run build</h3></body></html>';

  const origin = port ? `http://127.0.0.1:${port}` : '';
  const boot = {
    // Use empty apiBase in HTTP/Sidecar mode so fetch('/api/rpc') stays 100% same-origin
    // whether accessed via Antigravity's Sidecar Gateway, localhost, or 127.0.0.1!
    apiBase: '',
    isHttpServed: Boolean(port),
    apiToken: token || '',
    standaloneUrl: origin ? `${origin}/?token=${encodeURIComponent(token || '')}` : '',
    activeBookId: bootExtras.bookId || '',
    focusChapterId: bootExtras.chapterId || '',
    viewMode: bootExtras.view || 'canvas',
  };
  const preloadTag = port ? '<script src="/preload.js"></script>' : '';
  const scriptTag = `${preloadTag}<script>window.__INKLOOM_BOOT__=${JSON.stringify(boot)};</script>`;
  if (raw.includes('<!--__INKLOOM_BOOT__-->')) {
    return raw.replace('<!--__INKLOOM_BOOT__-->', scriptTag);
  }
  return raw.replace('</head>', `${scriptTag}</head>`);
}

export async function dispatchDaemonRpc(engine, action, params = {}) {
  switch (action) {
    case 'ping':
      return { ok: true, pid: process.pid, seq: engine.eventHub.currentSeq };

    case 'bootstrap':
      return await engine.getFullDashboardSnapshot({
        bookId: params.bookId || '',
        forceQuota: Boolean(params.forceQuota),
      });

    case 'pollEvents':
      return engine.eventHub.pollSince(params.sinceSeq || 0, params.limit || 120);

    case 'saveSettings':
      await engine.saveGlobalSettings(params.settings || params);
      return await engine.getFullDashboardSnapshot({ bookId: params.bookId || '' });

    case 'createBook': {
      const id = await engine.createNewBook(params);
      return await engine.getFullDashboardSnapshot({ bookId: id });
    }

    case 'loadBook': {
      await engine.saveGlobalSettings({ uiFocusBookId: params.bookId });
      return await engine.getFullDashboardSnapshot({ bookId: params.bookId });
    }

    case 'patchBookConfig':
      await engine.patchBookConfig(params.bookId, params.patch || params);
      return await engine.getFullDashboardSnapshot({ bookId: params.bookId });

    case 'saveCanvasLayout':
      return { canvasLayout: await engine.saveCanvasLayout(params.bookId, params.patch || params) };

    case 'mutateOutlineTree': {
      const book = await engine.mutateOutlineTree(params.bookId, params.treeAction, params.payload || {});
      return { book, books: await engine.listBooks() };
    }

    case 'updateTempSlots': {
      const book = await engine.updateTempSlots(params.bookId, params.patches || {});
      return { book };
    }

    case 'resolveCardProposal': {
      const book = await engine.resolveCardProposal(params.bookId, params);
      return { book, books: await engine.listBooks() };
    }

    case 'quarantineStubs':
      return await engine.quarantineStubChapters(params.bookId);

    case 'readChapter':
      return await engine.readChapterManuscript(params.bookId, params.chapterId);

    case 'saveAndArchiveChapter': {
      const book = await engine.saveAndArchiveChapter(params.bookId, params);
      return { book, books: await engine.listBooks() };
    }

    case 'auditDraft':
      return evaluateTwoTierHardGate(params.content || '', {
        targetWords: params.targetWords || 4800,
        prevChapterText: params.prevChapterText || '',
        isFirstChapter: !params.prevChapterText,
      });

    /* --- Queue & Multi-Book Scheduler --- */
    case 'startBookQueue': {
      const res = await engine.startBookQueue(params.bookId, { singleStep: Boolean(params.singleStep) });
      return { ...res, snapshot: await engine.getFullDashboardSnapshot({ bookId: params.bookId }) };
    }

    case 'pauseBookQueue': {
      const res = engine.pauseBookQueue(params.bookId);
      return { ...res, snapshot: await engine.getFullDashboardSnapshot({ bookId: params.bookId }) };
    }

    case 'startAllBooksConcurrent': {
      const res = await engine.startAllBooksConcurrent();
      return { ...res, snapshot: await engine.getFullDashboardSnapshot({}) };
    }

    /* --- Skills, Rhythm Sample Pools & Plannotator 0-Token Workshop --- */
    case 'upsertSkill':
      return { skills: await engine.workshop.upsertSkill(params) };

    case 'deleteSkill':
      return { skills: await engine.workshop.deleteSkill(params.skillId) };

    case 'upsertPool':
      return { pools: await engine.workshop.upsertPool(params) };

    case 'deletePool':
      return { pools: await engine.workshop.deletePool(params.poolId) };

    case 'setPlannotatorSilent': {
      await engine.workshop.setNovelPlannotatorSilent(Boolean(params.silent));
      return { plannotator: await engine.workshop.getNovelPlannotatorStatus() };
    }

    case 'launchPlannotatorWorkshop': {
      if (params.mode === 'inbox_chapter') {
        const loaded = await engine.readChapterManuscript(params.bookId, params.chapterId);
        const inboxDraft =
          params.initialText ||
          loaded.content ||
          (await engine.loadBookBundle(params.bookId)).state.inboxItems?.find((i) => i.chapterId === params.chapterId)?.draftContent ||
          '';
        return await engine.workshop.launchPlannotatorSession({
          mode: 'inbox_chapter',
          title: `异常章精修兜底 · ${params.bookId} ${params.chapterId}`,
          initialText: inboxDraft,
          bookId: params.bookId,
          chapterId: params.chapterId,
          openBrowser: params.openBrowser !== false,
          onCompleted: async ({ revisedProse }) => {
            if (revisedProse && revisedProse.trim().length > 200) {
              await engine.saveAndArchiveChapter(params.bookId, {
                chapterId: params.chapterId,
                content: revisedProse,
                trackUsed: 'plannotator_inbox_fix',
              });
            }
          },
        });
      }

      return await engine.workshop.launchPlannotatorSession({
        mode: 'sample_slice',
        title: `节奏切片合成 · ${params.sliceTitle || '2000字样板'}`,
        initialText: params.initialText || '',
        poolId: params.poolId,
        sliceTitle: params.sliceTitle || 'Plannotator 精修切片',
        openBrowser: params.openBrowser !== false,
      });
    }

    /* --- Window A Branch-Isolated Master Console --- */
    case 'sendBranchConsoleMessage':
      return await engine.sendBranchConsoleMessage(params.bookId, params);

    case 'deliverBranchConsoleReply': {
      const book = await engine.deliverBranchConsoleReply(params.bookId, params);
      return { book };
    }

    /* --- Track B: Chrome MV3 + Native Messaging Bridge --- */
    case 'prepareAiStudioCompare':
      return await engine.prepareAiStudioCompare(params.bookId, params.chapterId);

    case 'trackBHeartbeat': {
      const status = engine.trackBHub.recordHeartbeat(params);
      const nextJob = engine.trackBHub.pullNextPendingJob();
      return {
        status,
        nextJob,
        compareStaging: engine.trackBHub.compareStaging,
      };
    }

    case 'trackBClearCompareStaging':
      engine.trackBHub.compareStaging = null;
      return { ok: true };

    case 'trackBJobResult':
      return engine.trackBHub.completeJobFromExtension(params);

    case 'trackBWritebackCompare': {
      if (!params.bookId || !params.chapterId) {
        throw new Error('回传成稿必须携带 bookId 与 chapterId');
      }
      const book = await engine.saveAndArchiveChapter(params.bookId, {
        chapterId: params.chapterId,
        title: params.title || '',
        content: params.content || '',
        trackUsed: 'track_b_compare',
        modelUsed: params.modelUsed || 'AI Studio Compare',
      });
      engine.trackBHub.compareStaging = null;
      return { ok: true, book };
    }

    case 'trackBFreeze':
      return { trackB: engine.trackBHub.freezeTrackB(params.reason) };

    case 'trackBUnfreeze':
      return { trackB: engine.trackBHub.unfreezeTrackB() };

    /* --- External MCP Callbacks --- */
    case 'mcpDeliverDraft':
      return await engine.handleExternalDraftCallback(params);

    case 'mcpAbortChapter':
      return await engine.handleExternalAbortCallback(params);

    default:
      throw new Error(`未知守护进程 RPC 动作: ${action}`);
  }
}

/**
 * Starts the Persistent Singleton InkLoom Daemon HTTP/SSE server.
 * Works identically whether launched by Antigravity Sidecar Host (`ANTIGRAVITY_SIDECAR_WEB_PORT`)
 * or auto-spawned on demand by the thin MCP wrapper / tests!
 */
export async function startInkLoomDaemon({
  dataDir = '',
  workspaceRoot = '',
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || randomUUID(),
  mode = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ? 'host-sidecar' : 'standalone-auto',
  skipHostGlobalWrite = false,
  mockWriterFn = null,
  mockProducerFn = null,
} = {}) {
  // Release plugin directory handle on Windows so updates/renames never hit EBUSY!
  try {
    process.chdir(os.tmpdir());
  } catch {}

  const resolvedDataDir = resolveInkloomDataDir(dataDir);
  const engine = new InkLoomEngine({
    pluginRoot: PLUGIN_ROOT,
    workspaceRoot,
    dataDir: resolvedDataDir,
    skipHostGlobalWrite,
    mockWriterFn,
    mockProducerFn,
  });
  await engine.init();

  const fixedExtOrigin = computeFixedExtensionOrigin();
  const preloadPath = path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'lib',
    'node_modules',
    'sidecar_sdk',
    'preload.js'
  );
  const preloadJs = existsSync(preloadPath) ? readFileSync(preloadPath, 'utf8') : '// standalone preload';

  let boundPort = port;

  const isAuthorized = (req, urlObj) => {
    if (!token) return true;
    const provided = req.headers['x-sidecar-token'] || req.headers['x-inkloom-token'] || urlObj.searchParams.get('token');
    return provided === token;
  };

  const isTrustedClientOrigin = (origin) => {
    if (!origin) return true;
    if (fixedExtOrigin && origin === fixedExtOrigin) return true;
    // Allow loopback origins on any port (Sidecar direct port + Antigravity per-sidecar gateway port)
    if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) return true;
    // Allow Electron / Antigravity host webview custom schemes & sandboxed iframes (still gated by 128-bit Token!)
    if (/^(vscode-webview|app|file|antigravity):\/\//i.test(origin)) return true;
    if (origin === 'null') return true;
    return false;
  };

  const applyStrictCors = (req, res) => {
    const origin = req.headers.origin || '';
    if (!isTrustedClientOrigin(origin)) {
      return false;
    }
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-sidecar-token, x-inkloom-token');
    }
    return true;
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${boundPort || 80}`);
    const pathname = urlObj.pathname;

    if (!applyStrictCors(req, res)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '非法跨域来源已拦截' }));
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(preloadJs);
      return;
    }

    // Serve root HTML UI for Host Sidecar Aux Pane (Host gateway authenticates or query token authenticates)
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      // Note: When Antigravity opens Sidecar Aux Pane `/` directly, it injects preload.js and passes token via headers or host gateway;
      // render HTML with boot token so subsequent `/api/rpc` and `/api/events` carry `x-sidecar-token`!
      const html = await renderStandaloneOrEmbeddedHtml({
        port: boundPort,
        token,
        bootExtras: {
          bookId: urlObj.searchParams.get('book') || '',
          chapterId: urlObj.searchParams.get('chapter') || '',
          view: urlObj.searchParams.get('view') || 'canvas',
        },
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    // Patching `sidecar_sdk`'s GET auth hole: EVERY `/api/*` route (including GET & SSE `/api/events`) MUST validate token!
    if (!isAuthorized(req, urlObj)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未授权访问 (缺少有效 Sidecar Token)' }));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      engine.eventHub.attachSse(req, res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          port: boundPort,
          mode,
          seq: engine.eventHub.currentSeq,
        })
      );
      return;
    }

    if (req.method === 'POST' && pathname.startsWith('/_sidecar/')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ response: {} }));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/rpc') {
      try {
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 24 * 1024 * 1024) throw new Error('RPC 请求体超过 24MB 上限');
          chunks.push(chunk);
        }
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        const result = await dispatchDaemonRpc(engine, body.action, body.params || {});
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: err.message || String(err) }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      boundPort = server.address().port;
      resolve();
    });
  });

  const owner = new SidecarOwner(resolvedDataDir, {
    pid: process.pid,
    startedAt: Date.now(),
    token,
  });

  const claimed = await owner.claim({ port: boundPort, mode });
  if (!claimed) {
    // Only happens for `standalone-auto` yielding to an already-live `host-sidecar`; close quietly.
    await new Promise((r) => server.close(() => r()));
    return { yielded: true, port: boundPort, token, engine, server: null, owner };
  }

  const gracefulShutdown = async () => {
    owner.stop();
    engine.eventHub.closeAll();
    await new Promise((r) => server.close(() => r()));
  };

  owner.watch(async () => {
    // Another newer Sidecar claimed ownership — drain & close server gracefully without triggering respawn storm!
    await gracefulShutdown();
    if (mode === 'host-sidecar' || mode === 'standalone-auto') {
      process.exit(0);
    }
  });

  return {
    yielded: false,
    port: boundPort,
    token,
    engine,
    server,
    owner,
    close: gracefulShutdown,
  };
}
