import {
  App,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const BOOT = window.__INKLOOM_BOOT__ || {
  apiBase: '',
  isHttpServed: false,
  apiToken: '',
  standaloneUrl: '',
  activeBookId: '',
  focusChapterId: '',
  viewMode: 'canvas',
};

const VALID_THEMES = new Set(['xuan', 'lamp', 'minimal', 'journal']);
const THEME_OPTIONS = [
  { id: 'xuan', label: '📜 宣纸' },
  { id: 'lamp', label: '🪔 台灯' },
  { id: 'minimal', label: '✒️ 极简' },
  { id: 'journal', label: '🏷️ 手账' },
];

let mcpApp = null;
let hostCaps = {};
let pollTimer = null;
let sseSource = null;
let toastTimer = null;
let pendingBackgroundRender = false;

const state = {
  books: [],
  book: null,
  skills: [],
  pools: [],
  models: [],
  quota: { ok: false, groups: {} },
  trackB: { connected: false, frozen: false },
  plannotator: { installed: false, mode: 'annotate', isSilentForBatch: false },
  settings: {},
  latestSeq: 0,

  uiTheme: 'xuan',
  themeExplicitlySet: false,

  mainView:
    BOOT.viewMode === 'outlines'
      ? 'outlines'
      : BOOT.viewMode === 'cockpit'
      ? 'cockpit'
      : 'canvas', // 'canvas' | 'cockpit' | 'outlines'
  rightConsoleTab: 'chat', // 'chat' | 'workshop'
  readerMode: 'annotated', // 'annotated' | 'raw'
  selectedChapterId: BOOT.focusChapterId || '',
  loadedManuscript: null,
  editingParaIdx: -1,

  // Infinite Editorial Canvas & Per-Card Companion Chat state
  canvasFocusedChapId: '',
  expandedCompletedChaps: new Set(),
  canvasChatCard: null, // null | { sessionKey, title, kind, chapterId, nodeId }
  canvasChatModelSlug: 'gemini-4-neon',
  crystalFilter: 'all',
  vaultFilter: 'archived', // 'archived' | 'planned' | 'completed' | 'all'
  vaultSearch: '',

  selectedPoolId: '',
  sliceExtractorChapterId: '',
  sliceExtractorTitle: '',
  sliceExtractorText: '',

  consoleInput: '',
  consoleSending: false,

  modal: null,
  standaloneUrl: BOOT.standaloneUrl || '',
};

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function applyThemeToDom(theme) {
  const safe = VALID_THEMES.has(theme) ? theme : 'xuan';
  state.uiTheme = safe;
  if (document.documentElement) document.documentElement.dataset.inkTheme = safe;
  if (document.body) document.body.dataset.inkTheme = safe;
}

function showToast(msg, ms = 3400) {
  if (!document.body) return;
  let el = document.getElementById('inkloom-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'inkloom-toast';
    el.className = 'toast-banner';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.style.display = 'block';
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.style.display = 'none';
  }, ms);
}

/* ==================== CSP-SAFE DUAL-CHANNEL RPC & EVENT SYNC ==================== */

function useMcpBridgeOnly() {
  return Boolean(mcpApp && hostCaps?.serverTools && !BOOT.isHttpServed && !BOOT.apiBase);
}

function resolveApiUrl(relPath) {
  if (BOOT.apiBase) return `${BOOT.apiBase}${relPath}`;
  return relPath;
}

async function callRpc(action, params = {}) {
  if (mcpApp && hostCaps?.serverTools && !BOOT.isHttpServed) {
    try {
      const res = await mcpApp.callServerTool({
        name: 'app_rpc',
        arguments: { action, params },
      });
      if (res?.structuredContent) return res.structuredContent;
    } catch (err) {
      if (useMcpBridgeOnly()) throw err;
    }
  }

  const headers = { 'Content-Type': 'application/json' };
  const urlToken = new URLSearchParams(window.location.search).get('token') || BOOT.apiToken || '';
  if (urlToken) {
    headers['x-sidecar-token'] = urlToken;
    headers['x-inkloom-token'] = urlToken;
  }

  const targetUrl = resolveApiUrl('/api/rpc');
  const fetcher = window.sidecar?.fetch ? window.sidecar.fetch : (u, opts) => fetch(u, opts);
  const resp = await fetcher(targetUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action, params }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.ok) {
    throw new Error(json.error || `操作失败: ${action} (HTTP ${resp.status})`);
  }
  return json.result;
}

function ingestSnapshot(snap) {
  if (!snap) return;
  if (snap.books) state.books = snap.books;
  if (snap.book !== undefined) state.book = snap.book;
  if (snap.skills) state.skills = snap.skills;
  if (snap.pools) state.pools = snap.pools;
  if (snap.models) state.models = snap.models;
  if (snap.quota) state.quota = snap.quota;
  if (snap.trackB) state.trackB = snap.trackB;
  if (snap.plannotator) state.plannotator = snap.plannotator;
  if (snap.settings) {
    state.settings = snap.settings;
    if (!state.themeExplicitlySet && VALID_THEMES.has(snap.settings.uiTheme)) {
      applyThemeToDom(snap.settings.uiTheme);
    }
  }
  if (snap.standaloneUrl) state.standaloneUrl = snap.standaloneUrl;
  if (typeof snap.latestSeq === 'number') state.latestSeq = Math.max(state.latestSeq, snap.latestSeq);

  if (!state.selectedPoolId && state.pools.length) {
    state.selectedPoolId = state.pools[0].id;
  }
  if (state.book && (!state.selectedChapterId || !state.book.trunkChapters.some((c) => c.chapterId === state.selectedChapterId))) {
    const latestDone = state.book.diskChapIds[state.book.diskChapIds.length - 1];
    state.selectedChapterId = latestDone || state.book.trunkChapters[0]?.chapterId || 'ch_0001';
  }
  if (state.book && !state.canvasFocusedChapId) {
    const firstQueued = state.book.trunkChapters.find((c) => c.queued && c.status !== 'completed');
    const firstUnfinished = state.book.trunkChapters.find((c) => c.status !== 'completed');
    state.canvasFocusedChapId =
      firstQueued?.chapterId ||
      firstUnfinished?.chapterId ||
      state.book.trunkChapters[state.book.trunkChapters.length - 1]?.chapterId ||
      'ch_0001';
  }
}

function isUserTypingInsideApp() {
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName;
  return tag === 'TEXTAREA' || (tag === 'INPUT' && active.type !== 'button' && active.type !== 'checkbox');
}

async function handleIncomingEvent(ev) {
  if (!ev || !ev.type) return;
  state.latestSeq = Math.max(state.latestSeq, ev.seq || 0);

  const refreshTypes = new Set([
    'book_updated',
    'chapter_archived',
    'inbox_item_added',
    'queue_started',
    'queue_stopped',
    'job_phase',
    'gate_evaluated',
    'plannotator_synthesized',
    'plannotator_inbox_resolved',
    'console_chat_reply',
    'track_b_frozen',
    'track_b_unfrozen',
  ]);

  if (ev.type === 'chapter_archived') {
    showToast(`✅ 《${ev.payload.chapterId}》门禁通过已归档 (${ev.payload.words}字 · IQR=${ev.payload.iqr})`);
    if (state.book?.id === ev.payload.bookId) {
      state.selectedChapterId = ev.payload.chapterId;
      void loadSelectedChapter(ev.payload.chapterId);
    }
  } else if (ev.type === 'inbox_item_added') {
    showToast(`🟠 《${ev.payload.item?.chapterId}》已转入待人工处理收件箱`, 4500);
  } else if (ev.type === 'track_b_frozen') {
    showToast(`❄️ 轨道 B 触发风控保护已冻结并无损切回轨道 A：${ev.payload.reason}`, 5000);
  } else if (ev.type === 'plannotator_synthesized') {
    showToast(`🎉 Plannotator 样板零Token合成入池完成（嵌入 ${ev.payload.appliedCount} 处批注）！`);
  }

  if (refreshTypes.has(ev.type)) {
    const snap = await callRpc('bootstrap', { bookId: state.book?.id || '' }).catch(() => null);
    if (snap) {
      ingestSnapshot(snap);
      if (isUserTypingInsideApp()) {
        pendingBackgroundRender = true;
      } else {
        renderApp();
      }
    }
  }
}

function startRealtimeSync() {
  const urlToken = new URLSearchParams(window.location.search).get('token') || BOOT.apiToken || '';
  if (useMcpBridgeOnly() || !urlToken) {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      try {
        const res = await callRpc('pollEvents', { sinceSeq: state.latestSeq });
        for (const ev of res?.events || []) {
          await handleIncomingEvent(ev);
        }
      } catch {}
    }, 1800);
    return;
  }

  try {
    const sseUrl = resolveApiUrl(`/api/events?token=${encodeURIComponent(urlToken)}`);
    sseSource = new EventSource(sseUrl);
    sseSource.onerror = () => {
      if (!pollTimer) {
        pollTimer = setInterval(async () => {
          try {
            const res = await callRpc('pollEvents', { sinceSeq: state.latestSeq });
            for (const ev of res?.events || []) {
              await handleIncomingEvent(ev);
            }
          } catch {}
        }, 2200);
      }
    };
    const eventNames = [
      'book_updated',
      'chapter_archived',
      'inbox_item_added',
      'queue_started',
      'queue_stopped',
      'job_phase',
      'gate_evaluated',
      'plannotator_synthesized',
      'plannotator_inbox_resolved',
      'console_chat_reply',
      'track_b_frozen',
      'track_b_unfrozen',
      'track_failover',
    ];
    for (const name of eventNames) {
      sseSource.addEventListener(name, (e) => {
        try {
          void handleIncomingEvent(JSON.parse(e.data));
        } catch {}
      });
    }
  } catch {}
}

async function loadSelectedChapter(chapterId) {
  if (!state.book || !chapterId) return;
  try {
    state.selectedChapterId = chapterId;
    state.editingParaIdx = -1;
    state.loadedManuscript = await callRpc('readChapter', {
      bookId: state.book.id,
      chapterId,
    });
    renderApp();
  } catch (err) {
    showToast(`读取章节失败: ${err.message}`);
  }
}

/* ==================== LAYOUT & GEOMETRY HELPERS ==================== */

function collectActiveCanvasArcs(tree) {
  const arcs = [];
  for (const vol of tree?.root?.children || []) {
    if (vol.kind !== 'volume') continue;
    const renderedGroups = new Set();
    for (const child of vol.children || []) {
      if (child.branchGroupId) {
        if (renderedGroups.has(child.branchGroupId)) continue;
        renderedGroups.add(child.branchGroupId);
        const siblings = (vol.children || []).filter((n) => n.branchGroupId === child.branchGroupId);
        const active = siblings.find((n) => n.isActiveBranch !== false) || siblings[0];
        arcs.push({ arc: active, siblings, volTitle: vol.title });
      } else {
        arcs.push({ arc: child, siblings: [child], volTitle: vol.title });
      }
    }
  }
  return arcs;
}

function formatBookTitle(title) {
  const clean = String(title || '').replace(/^《+|》+$/g, '').trim();
  return `《${clean}》`;
}

function getVisibleCanvasChapters(b) {
  const trunk = b?.trunkChapters || [];
  if (!trunk.length) return [];
  const pinnedSet = new Set(b.state?.canvasLayout?.pinnedChapterIds || []);
  const hiddenSet = new Set(b.state?.canvasLayout?.hiddenChapterIds || []);
  const chosenIds = new Set();

  for (const c of trunk) {
    if (c.queued && c.status !== 'completed' && !hiddenSet.has(c.chapterId)) chosenIds.add(c.chapterId);
  }
  let unfinCount = 0;
  for (const c of trunk) {
    if (c.status !== 'completed' && unfinCount < 2) {
      if (!hiddenSet.has(c.chapterId)) chosenIds.add(c.chapterId);
      unfinCount++;
    }
  }
  const completed = trunk.filter((c) => c.status === 'completed');
  for (const c of completed.slice(-1)) {
    if (!hiddenSet.has(c.chapterId)) chosenIds.add(c.chapterId);
  }
  for (const pid of pinnedSet) {
    if (!hiddenSet.has(pid)) chosenIds.add(pid);
  }
  if (state.canvasFocusedChapId && !hiddenSet.has(state.canvasFocusedChapId)) {
    chosenIds.add(state.canvasFocusedChapId);
  }

  return trunk.filter((c) => chosenIds.has(c.chapterId));
}

function computeEditorialV3Positions(b) {
  const tree = b.outlineTree;
  const arcEntries = collectActiveCanvasArcs(tree);
  const displayArcs =
    arcEntries.length > 1
      ? arcEntries.filter((e) => !String(e.arc.id).startsWith('arc_unindexed_disk')).slice(-2)
      : arcEntries.slice(-2);

  const visibleChaps = getVisibleCanvasChapters(b);
  const focusedId =
    state.canvasFocusedChapId ||
    visibleChaps.find((c) => c.status !== 'completed')?.chapterId ||
    visibleChaps[visibleChaps.length - 1]?.chapterId ||
    '';

  const pos = { __layout_v6: { x: 6, y: 1 } };

  // Left subtle desk plinths
  pos.master_root = { x: 16, y: 86 };
  pos.agent_a = { x: 16, y: 274 };

  // Main Plot Arc Zone (completed seal cards first, then active/unfinished cards!)
  const orderedChaps = [
    ...visibleChaps.filter((c) => c.status === 'completed'),
    ...visibleChaps.filter((c) => c.status !== 'completed'),
  ];
  let chapCursorX = 336;
  const chapY = 136;
  orderedChaps.forEach((ch) => {
    const isHero = ch.chapterId === focusedId || ch.queued || b.activeJob?.chapterId === ch.chapterId;
    const isCompact = ch.status === 'completed' && !isHero && !state.expandedCompletedChaps.has(ch.chapterId);
    const w = isCompact ? 212 : 336;
    pos[`chap_${ch.chapterId}`] = { x: chapCursorX, y: chapY };
    chapCursorX += w + 18;
  });

  const primaryArc = displayArcs[displayArcs.length - 1];
  const zoneWidth = Math.max(660, chapCursorX - 280 + 14);
  if (primaryArc) {
    pos[`arc_${primaryArc.arc.id}`] = { x: 280, y: 78 };
  }
  displayArcs.slice(0, -1).forEach((entry, idx) => {
    pos[`arc_${entry.arc.id}`] = { x: 280, y: 510 + idx * 140 };
  });

  // Crystal & Tag Strip neatly beneath the main arc zone
  pos.crystal_dock = { x: 280, y: 472 };

  // Right column: To-Do Sticky Note at top-right, restrained Writer & Vault plinths below
  const rightX = Math.max(960, 280 + zoneWidth + 18);
  pos.todo_note = { x: rightX, y: 78 };
  pos.writer_pod = { x: rightX, y: 268 };
  pos.vault_pod = { x: rightX, y: 454 };

  return pos;
}

function getEffectiveCanvasPositions(b) {
  const layout = b?.state?.canvasLayout || {};
  const saved = layout.positions || {};
  const defaults = computeEditorialV3Positions(b);
  if (!saved.__layout_v6) {
    return { needsSave: true, positions: defaults, panX: 12, panY: 64, zoom: 0.71 };
  }
  return {
    needsSave: false,
    positions: { ...defaults, ...saved },
    panX: typeof layout.panX === 'number' ? layout.panX : 12,
    panY: typeof layout.panY === 'number' ? layout.panY : 64,
    zoom: typeof layout.zoom === 'number' ? layout.zoom : 0.71,
  };
}

function cubicWirePath(x1, y1, x2, y2) {
  const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function syncViewportGrid(viewport, panX, panY, zoom) {
  if (!viewport) return;
  const baseGap = state.uiTheme === 'lamp' ? 24 : state.uiTheme === 'minimal' ? 20 : state.uiTheme === 'journal' ? 18 : 22;
  const scaled = Math.max(10, baseGap * zoom);
  viewport.style.setProperty('--grid-size', `${scaled.toFixed(2)}px`);
  viewport.style.setProperty('--grid-x', `${Math.round(panX)}px`);
  viewport.style.setProperty('--grid-y', `${Math.round(panY)}px`);
}

function refreshCanvasWiresInDom() {
  const svg = document.getElementById('inkloom-canvas-svg');
  const world = document.getElementById('inkloom-canvas-world');
  if (!svg || !world) return;

  const rectMap = new Map();
  world.querySelectorAll('.canvas-node[data-node-key]').forEach((el) => {
    const k = el.dataset.nodeKey;
    const x = parseFloat(el.style.left) || 0;
    const y = parseFloat(el.style.top) || 0;
    const w = el.offsetWidth || 248;
    const h = el.offsetHeight || 120;
    const rPort = el.querySelector('.cnode-port.right');
    const lPort = el.querySelector('.cnode-port.left');
    const portY = (rPort ? rPort.offsetTop + 5 : lPort ? lPort.offsetTop + 5 : 33);
    rectMap.set(k, { x, y, w, h, portY });
  });

  svg.querySelectorAll('g.cwire-group[data-from][data-to]').forEach((grp) => {
    const a = rectMap.get(grp.dataset.from);
    const b = rectMap.get(grp.dataset.to);
    if (!a || !b) return;
    const x1 = a.x + a.w;
    const y1 = a.y + a.portY;
    const x2 = b.x;
    const y2 = b.y + b.portY;
    const d = cubicWirePath(x1, y1, x2, y2);
    grp.querySelectorAll('path').forEach((p) => p.setAttribute('d', d));
    const delBtn = grp.querySelector('.cwire-del-btn');
    if (delBtn) {
      delBtn.setAttribute('transform', `translate(${Math.round((x1 + x2) / 2)}, ${Math.round((y1 + y2) / 2)})`);
    }
  });
}

/* ==================== RENDER HELPERS ==================== */

function renderQuotaSection() {
  const groups = state.quota?.groups || {};
  const entries = Object.values(groups);
  if (!entries.length) {
    return `<div class="text-dim" style="font-size:11px;">额度遥测就绪中…</div>`;
  }

  return entries
    .map((g) => {
      const w5 = g.windows?.['5h'];
      const ww = g.windows?.weekly;
      const p5 = w5?.remaining !== null && w5?.remaining !== undefined ? Math.round(w5.remaining * 100) : null;
      const pw = ww?.remaining !== null && ww?.remaining !== undefined ? Math.round(ww.remaining * 100) : null;
      const locked = Boolean(w5?.disabled || ww?.disabled || pw === 0);
      const cls = locked ? 'danger' : (p5 !== null && p5 < 20) || (pw !== null && pw < 15) ? 'warn' : '';

      return `
        <div class="quota-row">
          <div class="quota-label">
            <span>${esc(g.name)} ${locked ? '<span class="badge badge-red">周限锁死</span>' : ''}</span>
            <span>5h:${p5 !== null ? `${p5}%` : '-'} · 周:${pw !== null ? `${pw}%` : '-'}</span>
          </div>
          <div class="quota-bar">
            <div class="quota-fill ${cls}" style="width:${locked ? 100 : Math.max(4, p5 ?? 100)}%"></div>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderVaultChipsInnerHtml(b) {
  if (!b) return '';
  const visibleIds = new Set(getVisibleCanvasChapters(b).map((c) => c.chapterId));
  const archivedSet = new Set(b.state?.canvasLayout?.archivedChapterIds || []);
  const offCanvasChaps = (b.trunkChapters || []).filter((c) => !visibleIds.has(c.chapterId));

  const effectiveFilter =
    state.vaultFilter === 'archived' && !offCanvasChaps.some((c) => archivedSet.has(c.chapterId))
      ? 'all'
      : state.vaultFilter;

  const q = state.vaultSearch.trim().toLowerCase();
  const filtered = offCanvasChaps
    .slice()
    .reverse()
    .filter((c) => {
      if (effectiveFilter === 'archived' && !archivedSet.has(c.chapterId)) return false;
      if (effectiveFilter === 'planned' && c.status === 'completed') return false;
      if (effectiveFilter === 'completed' && c.status !== 'completed') return false;
      if (q && !`${c.chapterId} ${c.title || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });

  if (!filtered.length) {
    return `<div class="text-dim" style="font-size:11px;padding:6px 2px;">收纳匣暂无对应章节卡（画布卡片点「📦」或拖入此处即可收纳）。</div>`;
  }

  return filtered
    .map((c) => {
      const isArch = archivedSet.has(c.chapterId);
      const icon = isArch ? '📦' : c.status === 'completed' ? '📄' : '📝';
      return `
        <div
          class="vault-chap-chip ${isArch ? 'is-explicit-archived' : ''}"
          draggable="true"
          data-drag-chap="${esc(c.chapterId)}"
          data-act="unarchive-chap-card"
          data-chap="${esc(c.chapterId)}"
          title="拖入右侧画布任意位置，或单击直接弹回画布"
        >
          <span>${icon}</span>
          <strong>${esc(c.chapterId)}</strong>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:110px;">${esc(c.title)}</span>
          <span style="opacity:0.6;font-size:10px;">↗</span>
        </div>
      `;
    })
    .join('');
}

function renderSidebarCardVaultSection(b) {
  if (!b) return '';
  const visibleIds = new Set(getVisibleCanvasChapters(b).map((c) => c.chapterId));
  const archivedSet = new Set(b.state?.canvasLayout?.archivedChapterIds || []);
  const offCanvasChaps = (b.trunkChapters || []).filter((c) => !visibleIds.has(c.chapterId));
  const archivedCount = offCanvasChaps.filter((c) => archivedSet.has(c.chapterId)).length;

  return `
    <div class="rail-section sidebar-vault-section" id="sidebar-card-vault">
      <div class="rail-sec-head">
        <span>📦 章节收纳匣 (${offCanvasChaps.length})</span>
        <span class="badge">可拖出</span>
      </div>
      <div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:6px;">
        ${[
          ['archived', `归档 (${archivedCount})`],
          ['planned', '待写'],
          ['completed', '已定稿'],
          ['all', '全部'],
        ]
          .map(
            ([k, lbl]) =>
              `<button class="btn btn-sm ${state.vaultFilter === k ? 'btn-primary' : ''}" type="button" data-act="set-vault-filter" data-filter="${k}">${lbl}</button>`
          )
          .join('')}
      </div>
      <input
        id="vault-search-inp"
        type="text"
        value="${esc(state.vaultSearch)}"
        placeholder="搜章节号或标题拖回画布…"
        style="width:100%;margin-bottom:6px;padding:4px 7px;font-size:11px;"
      />
      <div class="vault-chip-list" id="vault-chip-list">
        ${renderVaultChipsInnerHtml(b)}
      </div>
    </div>
  `;
}

function renderLeftRail() {
  const b = state.book;
  const inboxCount = (b?.state?.inboxItems || []).filter((i) => !i.resolved).length;
  const propCount = (b?.state?.pendingStagingCards || []).filter((p) => p.status === 'pending').length;
  const tempCount = Object.keys(b?.state?.tempSlots || {}).length;
  const quotaEntries = Object.values(state.quota?.groups || {});
  const hasQuotaWarning = quotaEntries.some((g) => g.windows?.weekly?.disabled || g.windows?.weekly?.remaining === 0);

  return `
    <aside class="left-rail">
      <div class="brand-box">
        <div class="brand-title">
          <span class="brand-seal">墨</span>
          <span>墨枢 InkLoom</span>
          <span class="version-pill">v2.2</span>
        </div>
        ${
          state.standaloneUrl
            ? `<button class="btn btn-sm" data-act="open-standalone" title="在独立浏览器标签页打开">↗ 全屏</button>`
            : ''
        }
      </div>

      <div class="rail-section">
        <div class="rail-sec-head">
          <span>📚 书架与队列 (${state.books.length})</span>
          <div style="display:flex;gap:4px;">
            <button class="btn btn-sm" data-act="open-new-book">+ 新书</button>
            <button class="btn btn-sm btn-primary" data-act="start-all-books" title="所有已勾选入队书籍错峰并发开跑">齐发</button>
          </div>
        </div>
        <div class="book-list">
          ${state.books
            .map((item) => {
              const isAct = item.id === b?.id;
              const statusBadge = item.queueRunning
                ? `<span class="badge badge-green">▶ ${esc(item.activeJob?.chapterId || '运行中')}</span>`
                : item.unresolvedInboxCount > 0
                ? `<span class="badge badge-red">待决 ${item.unresolvedInboxCount}</span>`
                : `<span class="badge badge-muted">空闲</span>`;
              const trackLabel = item.preferredTrack === 'track_b' ? '轨道B·AI Studio' : '轨道A·反重力';
              return `
                <div class="book-item ${isAct ? 'active' : ''}" data-act="switch-book" data-book="${esc(item.id)}">
                  <div class="book-item-top">
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(item.title)}</span>
                    ${statusBadge}
                  </div>
                  <div class="book-item-meta">
                    <span>${esc(trackLabel)}</span>
                    <span>成稿 ${item.chapterCount} · 排队 ${item.queuedCount}</span>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </div>

      ${renderSidebarCardVaultSection(b)}

      <div class="rail-section">
        <div class="rail-sec-head">
          <span>🛡️ 人工决策与体检</span>
        </div>
        <div class="inbox-btn-stack">
          <button class="alert-drawer-btn" data-act="open-modal" data-modal="inbox">
            <span>📥 异常收件箱</span>
            ${inboxCount > 0 ? `<span class="red-dot">${inboxCount}</span>` : `<span class="badge badge-green">0 积压</span>`}
          </button>
          <button class="alert-drawer-btn" data-act="open-modal" data-modal="proposals">
            <span>📝 待审提案 & 状态晶片</span>
            ${
              propCount > 0
                ? `<span class="red-dot">${propCount} 待拍板</span>`
                : `<span class="badge">${tempCount} 晶片</span>`
            }
          </button>
          <button class="alert-drawer-btn" data-act="open-modal" data-modal="health">
            <span>🩺 书库断档与废稿体检</span>
            ${
              b?.health && !b.health.healthy
                ? `<span class="badge badge-amber">需关注</span>`
                : `<span class="badge badge-green">健康</span>`
            }
          </button>
        </div>
      </div>

      <div class="rail-section">
        <details class="rail-details" ${hasQuotaWarning || state.trackB.frozen ? 'open' : ''}>
          <summary>
            <span>🔋 双轨额度 & 桥接状态</span>
            <span>${state.trackB.frozen ? '❄️' : state.trackB.connected ? '🟢' : '▾'}</span>
          </summary>
          <div style="margin-top:8px;">
            <div style="display:flex;justify-content:flex-end;margin-bottom:4px;">
              <button class="btn btn-sm" data-act="refresh-quota">↻ 刷新额度</button>
            </div>
            ${renderQuotaSection()}
            <div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border-line);display:flex;flex-direction:column;gap:6px;font-size:11.5px;">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <span>🌐 轨道B Chrome桥</span>
                ${
                  state.trackB.frozen
                    ? `<button class="btn btn-sm btn-danger" data-act="unfreeze-track-b">❄️ 已冻结(解冻)</button>`
                    : state.trackB.connected
                    ? `<span class="badge badge-green">在线 ${esc(state.trackB.activeAiStudioProjectBadge || '')}</span>`
                    : `<span class="badge badge-muted">未连接</span>`
                }
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <span>🖊️ Plannotator</span>
                <button class="btn btn-sm" data-act="toggle-plannotator-silent">
                  ${state.plannotator.isSilentForBatch ? '🔕 静默态' : '🔔 弹窗态'}
                </button>
              </div>
            </div>
          </div>
        </details>
      </div>

      <div style="margin-top:auto;display:flex;gap:6px;">
        <button class="btn" style="flex:1;justify-content:center;" data-act="open-modal" data-modal="settings">⚙️ 全局与轨道护栏设置</button>
      </div>
    </aside>
  `;
}

function renderTopBar() {
  const b = state.book;
  if (!b) return '';

  return `
    <header class="top-header">
      <div class="view-tabs">
        <button class="view-tab ${state.mainView === 'canvas' ? 'active' : ''}" data-act="set-view" data-view="canvas">
          🗺️ 无限创作画布
        </button>
        <button class="view-tab ${state.mainView === 'cockpit' ? 'active' : ''}" data-act="set-view" data-view="cockpit">
          📖 队列与成稿检阅
        </button>
        <button class="view-tab ${state.mainView === 'outlines' ? 'active' : ''}" data-act="set-view" data-view="outlines">
          🌳 大纲树 & 样本工坊
        </button>
      </div>

      <div class="header-right-cluster">
        <div class="book-config-strip">
          <select data-act="change-book-cfg" data-field="boundSkillId" title="独立写作 Skill">
            ${state.skills
              .map((s) => `<option value="${esc(s.id)}" ${b.state.boundSkillId === s.id ? 'selected' : ''}>Skill: ${esc(s.name)}</option>`)
              .join('')}
          </select>

          <select data-act="change-book-cfg" data-field="writerModelSlug" title="主力写手模型">
            ${state.models
              .map(
                (m) =>
                  `<option value="${esc(m.slug)}" ${b.state.writerModelSlug === m.slug ? 'selected' : ''}>${esc(m.label)}${
                    m.aiStudioSupported !== false ? ' [双轨]' : ' [仅轨A]'
                  }</option>`
              )
              .join('')}
          </select>

          <select data-act="change-book-cfg" data-field="preferredTrack" title="首选写作轨道">
            <option value="track_a" ${b.state.preferredTrack === 'track_a' ? 'selected' : ''}>轨道 A · 反重力</option>
            <option value="track_b" ${b.state.preferredTrack === 'track_b' ? 'selected' : ''}>轨道 B · AI Studio 4a</option>
            <option value="direct_api" ${b.state.preferredTrack === 'direct_api' ? 'selected' : ''}>直连自定义 API</option>
          </select>
        </div>

        <div class="theme-switcher" title="切换画布与工作台视觉风格">
          ${THEME_OPTIONS.map(
            (t) =>
              `<button type="button" class="theme-pill ${state.uiTheme === t.id ? 'active' : ''}" data-act="set-theme" data-theme="${t.id}">${t.label}</button>`
          ).join('')}
        </div>
      </div>
    </header>
  `;
}

function renderCockpitView() {
  const b = state.book;
  if (!b) return `<div class="stage-body"><div class="panel-card">请先在左侧创建或选择一本书籍。</div></div>`;

  const queuedChaps = b.trunkChapters.filter((c) => c.queued && c.status !== 'completed');
  const prod = b.state.lastProducerReport;
  const ms = state.loadedManuscript;
  const gate = ms?.gate;
  const rhythm = gate?.rhythm;

  return `
    <div class="stage-body">
      ${
        b.health && !b.health.healthy
          ? `
          <div class="notice-warn" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <div style="font-size:12.5px;">
              <strong>⚠️ 书库数据体检提示：</strong>
              ${b.health.stubChapters.length ? `检测到 ${b.health.stubChapters.length} 个残废测试章 (${b.health.stubChapters.map((s) => s.chapterId).join(', ')})；` : ''}
              ${b.health.outlineCardLagChapters > 2 ? `磁盘正文已至 ${b.health.maxDiskChapId}，但卷纲细纲停在 ${b.health.maxOutlinedChapId}（滞后 ${b.health.outlineCardLagChapters} 章）；` : ''}
              ${b.health.brickChapters.length ? `历史单行未分段章节: ${b.health.brickChapters.map((x) => x.chapterId).join(', ')}。` : ''}
            </div>
            <div style="display:flex;gap:8px;">
              ${
                b.health.stubChapters.length
                  ? `<button class="btn btn-amber" data-act="quarantine-stubs">🧹 一键备份清理残废章</button>`
                  : ''
              }
              <button class="btn" data-act="open-modal" data-modal="health">查看详情</button>
            </div>
          </div>`
          : ''
      }

      <div class="cockpit-grid">
        <div class="panel-card">
          <div class="panel-head">
            <span>🚄 ${esc(formatBookTitle(b.title))}串行接力队列 (${queuedChaps.length} 章待写)</span>
            <div style="display:flex;gap:6px;">
              ${
                b.activeJob
                  ? `<button class="btn btn-danger" data-act="pause-queue">⏸ 暂停队列 (${esc(b.activeJob.phase)})</button>`
                  : `
                    <button class="btn btn-green" data-act="start-queue" data-single="1" ${queuedChaps.length ? '' : 'disabled'}>⚡ 试跑首章</button>
                    <button class="btn btn-primary" data-act="start-queue" data-single="0" ${queuedChaps.length ? '' : 'disabled'}>▶ 启动全自动接力</button>
                  `
              }
            </div>
          </div>

          ${
            queuedChaps.length
              ? `<div class="queue-pill-list">
                  ${queuedChaps
                    .map(
                      (c, i) => `
                      <div class="queue-chip">
                        <span>#${i + 1} <strong>${esc(c.chapterId)}</strong> 《${esc(c.title)}》 (${c.targetWords || 4800}字)</span>
                        <button class="btn btn-sm" data-act="unqueue-chap" data-node="${esc(c.id)}">✕</button>
                      </div>`
                    )
                    .join('')}
                </div>`
              : `<div class="text-muted" style="font-size:12px;">当前队列为空。在无限画布或大纲树写好单章【起/承/转/合】后勾选「入队」即可挂机连跑。</div>`
          }

          <div style="display:flex;align-items:center;justify-content:space-between;padding-top:8px;border-top:1px solid var(--border-line);font-size:12px;flex-wrap:wrap;gap:6px;">
            <span class="text-muted">
              回流幂等游标：<span class="mono-code">${esc(b.state.lastRefluxedChapterId || '尚无')}</span>
              ${b.state.lastRefluxedSha256 ? `<span class="badge badge-green">SHA256已锁</span>` : ''}
            </span>
            <button class="btn btn-sm btn-amber" data-act="send-compare">🌐 送当前章入 AI Studio Compare</button>
          </div>
        </div>

        <div class="panel-card">
          <div class="panel-head">
            <span>🎬 章际二合一制片官 (${b.state.producerMode === 'local_fast' ? '本地0ms极速态' : 'Flash交接态'})</span>
            <select data-act="change-book-cfg" data-field="producerMode" style="font-size:11px;padding:2px 6px;">
              <option value="track_a_flash" ${b.state.producerMode === 'track_a_flash' ? 'selected' : ''}>轨道A Flash制片</option>
              <option value="local_fast" ${b.state.producerMode === 'local_fast' ? 'selected' : ''}>本地确定性选卡</option>
              <option value="direct_api" ${b.state.producerMode === 'direct_api' ? 'selected' : ''}>直连API制片</option>
            </select>
          </div>
          ${
            prod
              ? `
              <div style="font-size:12px;display:flex;flex-direction:column;gap:6px;">
                <div>
                  目标章: <strong>${esc(prod.chapterId)}</strong> ·
                  ${prod.passed ? '<span class="badge badge-green">预检通过</span>' : '<span class="badge badge-red">预检拦截</span>'}
                  ${prod.refluxedPrevId ? `<span class="badge">已同步回流 ${esc(prod.refluxedPrevId)}</span>` : ''}
                </div>
                <div class="text-muted">精选装卡 (${(prod.selectedCardIds || []).length}): <span class="mono-code">${esc((prod.selectedCardIds || []).join(', '))}</span></div>
                <div class="text-muted">匹配节奏切片池: <span class="badge badge-blue">${esc(prod.rhythmPoolId)}</span> · ${esc(prod.producerNote || '')}</div>
                ${
                  prod.issues?.length
                    ? `<div class="text-danger">拦截原因: ${esc(prod.issues.join('；'))}</div>`
                    : ''
                }
              </div>`
              : `<div class="text-muted" style="font-size:12px;">队列发车时自动单次完成「上章 ≤450字临时态回流 + 暂存新设定提案 + 下章死人防复活预检与精准选卡」。</div>`
          }
        </div>
      </div>

      <div class="panel-card">
        <div class="panel-head">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span>📜 成稿精读与两级硬门禁体检</span>
            <select data-act="select-manuscript-chap">
              ${b.trunkChapters
                .slice()
                .reverse()
                .map(
                  (c) =>
                    `<option value="${esc(c.chapterId)}" ${state.selectedChapterId === c.chapterId ? 'selected' : ''}>${esc(
                      c.chapterId
                    )} · ${esc(c.title)} ${c.status === 'completed' ? '✓' : '(未成稿)'}</option>`
                )
                .join('')}
            </select>
            ${
              ms?.predecessorChapterId
                ? `<span class="text-muted" style="font-size:11px;">前驱寻址: ${esc(ms.predecessorChapterId)}</span>`
                : ''
            }
          </div>

          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-sm" data-act="toggle-reader-mode">
              ${state.readerMode === 'annotated' ? '📝 切换纯文本编辑' : '🔍 切换黄标段落巡检'}
            </button>
            <button class="btn btn-sm" data-act="open-chap-plannotator">🖊️ Plannotator 划词批改</button>
            <button class="btn btn-sm btn-primary" data-act="save-export-chap">💾 保存成稿并导出 TXT</button>
          </div>
        </div>

        ${
          gate
            ? `
            <div class="gate-strip">
              ${
                gate.tier === 'green_pass'
                  ? `<span class="badge badge-green">🟢 一级绿灯直通</span>`
                  : gate.tier === 'yellow_pass'
                  ? `<span class="badge badge-amber">🟡 二级黄标放行</span>`
                  : `<span class="badge badge-red">🔴 一级红牌结构拦截</span>`
              }
              <div class="metric-box">
                <span class="metric-label">净字数 [${gate.bounds.minWords}~${gate.bounds.maxWords}]</span>
                <span class="metric-val">${rhythm.netChars} 字</span>
              </div>
              <div class="metric-box">
                <span class="metric-label">呼吸节拍 IQR (≥22)</span>
                <span class="metric-val">${rhythm.iqr}</span>
              </div>
              <div class="metric-box">
                <span class="metric-label">段落 / 最长段 (≤480)</span>
                <span class="metric-val">${rhythm.paraCount} 段 / ${rhythm.maxParaLen} 字</span>
              </div>
              <div class="metric-box">
                <span class="metric-label">首500字复读率 (≤25%)</span>
                <span class="metric-val">${(gate.opening20GramOverlap * 100).toFixed(1)}%</span>
              </div>
              <div class="metric-box">
                <span class="metric-label">黑名单 / 破折号</span>
                <span class="metric-val">${rhythm.blacklistHitCount} / ${rhythm.explanatoryDashCount}</span>
              </div>
              <div class="waveform-bars" title="前45段长度起伏波形">
                ${(rhythm.waveform || [])
                  .slice(0, 45)
                  .map((len) => {
                    const h = Math.max(3, Math.min(22, Math.round((len / 130) * 22)));
                    return `<div class="wave-bar ${len > 300 ? 'warn' : ''}" style="height:${h}px"></div>`;
                  })
                  .join('')}
              </div>
            </div>
            ${
              gate.redReasons?.length
                ? `<div class="text-danger" style="font-size:12px;">❌ 红牌项：${esc(gate.redReasons.join(' ｜ '))}</div>`
                : ''
            }
            ${
              gate.yellowWarnings?.length
                ? `<div class="text-warn" style="font-size:12px;">💡 黄标微瑕提示（点击下方高亮段落可原地润色）：${esc(
                    gate.yellowWarnings.join(' ｜ ')
                  )}</div>`
                : ''
            }
          `
            : ''
        }

        ${
          state.readerMode === 'raw' || !ms?.exists
            ? `
            <textarea id="raw-manuscript-editor" rows="16" placeholder="在此粘贴或编辑章节纯正文，点击右上角「保存成稿并导出 TXT」即可原子落盘…">${esc(
              ms?.content || ''
            )}</textarea>`
            : `
            <div class="manuscript-reader">
              ${(rhythm?.paragraphs || [])
                .map((p, idx) =>
                  state.editingParaIdx === idx
                    ? `
                    <div style="display:flex;gap:6px;align-items:flex-start;">
                      <textarea id="inline-para-input" rows="3" style="flex:1;">${esc(p.text)}</textarea>
                      <button class="btn btn-sm btn-green" data-act="commit-para-edit" data-idx="${idx}">保存段</button>
                      <button class="btn btn-sm" data-act="cancel-para-edit">取消</button>
                    </div>`
                    : `
                    <div class="para-row ${p.isYellowHighlight ? 'yellow-hit' : ''}" data-act="edit-para" data-idx="${idx}">
                      <span>　　${esc(p.text)}</span>
                      ${
                        p.warnings?.length
                          ? `<span class="badge badge-amber" style="margin-left:8px;">${esc(p.warnings.join(', '))}</span>`
                          : ''
                      }
                    </div>`
                )
                .join('')}
            </div>`
        }
      </div>
    </div>
  `;
}

function renderTreeNodesRecursive(nodes) {
  if (!Array.isArray(nodes) || !nodes.length) return '';

  const renderedGroups = new Set();
  const blocks = [];

  for (const node of nodes) {
    if (node.branchGroupId) {
      if (renderedGroups.has(node.branchGroupId)) continue;
      renderedGroups.add(node.branchGroupId);
      const groupSiblings = nodes.filter((n) => n.branchGroupId === node.branchGroupId);
      const activeNode = groupSiblings.find((n) => n.isActiveBranch !== false) || groupSiblings[0];

      blocks.push(`
        <div class="tree-node">
          ${
            groupSiblings.length > 1
              ? `<div class="branch-tabs">
                  <span class="text-muted" style="font-size:11px;">🌿 分支切换:</span>
                  ${groupSiblings
                    .map(
                      (sib) => `
                      <span class="branch-pill ${sib.id === activeNode.id ? 'active' : ''}" data-act="switch-branch" data-node="${esc(sib.id)}">
                        ${esc(sib.branchLabel || sib.title)}
                      </span>`
                    )
                    .join('')}
                </div>`
              : ''
          }
          ${renderSingleTreeNodeCard(activeNode)}
        </div>
      `);
    } else {
      blocks.push(`<div class="tree-node">${renderSingleTreeNodeCard(node)}</div>`);
    }
  }

  return blocks.join('');
}

function renderSingleTreeNodeCard(node) {
  if (node.kind === 'chapter') {
    const statusBadge =
      node.status === 'completed'
        ? `<span class="badge badge-green">已定稿</span>`
        : node.queued
        ? `<span class="badge badge-blue">排队中</span>`
        : node.status === 'suspended'
        ? `<span class="badge badge-muted">悬置占位</span>`
        : `<span class="badge">已展开细纲</span>`;

    return `
      <div class="tree-card chapter-leaf ${node.queued ? 'queued' : ''}">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:6px;">
            <button class="btn btn-sm" data-act="toggle-collapse" data-node="${esc(node.id)}">${node.collapsed ? '▶' : '▼'}</button>
            <strong>${esc(node.chapterId)}</strong>
            <input type="text" value="${esc(node.title)}" style="width:165px;font-weight:600;" data-act="edit-node-field" data-node="${esc(node.id)}" data-field="title" />
            ${statusBadge}
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <input type="number" value="${node.targetWords || 4800}" step="200" style="width:72px;" title="目标字数" data-act="edit-node-field" data-node="${esc(node.id)}" data-field="targetWords" />
            <select data-act="edit-node-field" data-node="${esc(node.id)}" data-field="rhythmPoolId" style="max-width:130px;">
              <option value="">🎵 制片自动匹配</option>
              ${state.pools
                .map((p) => `<option value="${esc(p.id)}" ${node.rhythmPoolId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`)
                .join('')}
            </select>
            ${
              node.status !== 'completed'
                ? `<button class="btn btn-sm ${node.queued ? 'btn-primary' : ''}" data-act="toggle-queue" data-node="${esc(node.id)}">
                    ${node.queued ? '☑ 已入队' : '☐ 勾选入队'}
                  </button>`
                : `<button class="btn btn-sm" data-act="jump-read-chap" data-chap="${esc(node.chapterId)}">📖 阅览</button>`
            }
          </div>
        </div>
        ${
          node.collapsed
            ? ''
            : `
            <div class="steps-grid">
              <div class="step-field">
                <label>起（切入画面与前文衔接）</label>
                <textarea data-act="edit-node-field" data-node="${esc(node.id)}" data-field="qi" placeholder="填入起部具体场景与动作…">${esc(node.qi || '')}</textarea>
              </div>
              <div class="step-field">
                <label>承（铺垫推进与算账博弈）</label>
                <textarea data-act="edit-node-field" data-node="${esc(node.id)}" data-field="cheng" placeholder="填入承部细节递进…">${esc(node.cheng || '')}</textarea>
              </div>
              <div class="step-field">
                <label>转（预期违背或冲突高潮）</label>
                <textarea data-act="edit-node-field" data-node="${esc(node.id)}" data-field="zhuan" placeholder="填入转部核心爆点…">${esc(node.zhuan || '')}</textarea>
              </div>
              <div class="step-field">
                <label>合（余波收束与下章悬念钩子）</label>
                <textarea data-act="edit-node-field" data-node="${esc(node.id)}" data-field="he" placeholder="填入合部画面落点…">${esc(node.he || '')}</textarea>
              </div>
            </div>`
        }
      </div>
    `;
  }

  const kindLabel =
    node.kind === 'volume' ? '📘 分卷' : node.kind === 'major_arc' ? '⚔️ 大副本' : node.kind === 'minor_arc' ? '🧩 小副本' : '🎬 场景幕';

  return `
    <div class="tree-card">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:6px;">
          <button class="btn btn-sm" data-act="toggle-collapse" data-node="${esc(node.id)}">${node.collapsed ? '▶' : '▼'}</button>
          <span class="badge">${kindLabel}</span>
          <input type="text" value="${esc(node.title)}" style="width:210px;font-weight:600;" data-act="edit-node-field" data-node="${esc(node.id)}" data-field="title" />
          ${node.branchLabel ? `<span class="badge badge-blue">${esc(node.branchLabel)}</span>` : ''}
        </div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;">
          ${
            node.kind !== 'volume'
              ? `<button class="btn btn-sm" data-act="fork-branch" data-node="${esc(node.id)}" title="基于此副本分叉平行新方案">🌿 开新分支</button>`
              : ''
          }
          ${
            node.kind === 'volume'
              ? `<button class="btn btn-sm" data-act="add-child-node" data-parent="${esc(node.id)}" data-kind="major_arc">+ 大副本</button>`
              : `<button class="btn btn-sm" data-act="add-child-node" data-parent="${esc(node.id)}" data-kind="minor_arc">+ 子副本</button>`
          }
          <button class="btn btn-sm btn-green" data-act="add-child-node" data-parent="${esc(node.id)}" data-kind="chapter">+ 单章细纲</button>
        </div>
      </div>
      <div style="margin-top:6px;">
        <input type="text" value="${esc(node.summary || '')}" class="text-muted" placeholder="1~2句远期悬置概念占位（未推进到此时无需提前展开）…" style="width:100%;" data-act="edit-node-field" data-node="${esc(node.id)}" data-field="summary" />
      </div>
      ${node.collapsed ? '' : renderTreeNodesRecursive(node.children || [])}
    </div>
  `;
}

function renderOutlinesAndWorkshopView() {
  const b = state.book;
  if (!b) return '';
  const tree = b.outlineTree;
  const curBranchId = tree.currentConsoleBranchId || 'branch_main_trunk';
  const branchSession = tree.activeBranchSessions?.[curBranchId] || { branchId: curBranchId, messages: [] };
  const activePool = state.pools.find((p) => p.id === state.selectedPoolId) || state.pools[0];
  const boundSkill = state.skills.find((s) => s.id === b.state.boundSkillId) || state.skills[0];
  const pkgChars =
    (boundSkill?.content?.length || 0) +
    (activePool?.slices || []).reduce((acc, s) => acc + (s.content?.length || 0), 0) +
    220;

  return `
    <div class="stage-body" style="overflow:hidden;">
      <div class="outlines-split">
        <div class="scroll-col">
          <div class="panel-head">
            <span>🌳 自由多级懒展开大纲树</span>
            <button class="btn btn-sm btn-primary" data-act="add-child-node" data-parent="root" data-kind="volume">+ 新分卷</button>
          </div>

          <details class="surface-inset">
            <summary style="cursor:pointer;font-weight:600;color:var(--text-main);">🧭 MASTER 三句核心定调 & 🔒 未爆暗线（仅窗口A可见）</summary>
            <div style="margin-top:8px;display:flex;flex-direction:column;gap:5px;font-size:12px;">
              ${(tree.tones || []).map((t) => `<div><strong>${esc(t.key)}：</strong>${esc(t.value)}</div>`).join('')}
              <div class="text-danger" style="margin-top:4px;">
                <strong>未爆暗线 (${(tree.secrets || []).length} 条)：</strong>
                ${(tree.secrets || []).map((s) => `[${esc(s.title)}]`).join(' · ')}
              </div>
            </div>
          </details>

          <div>
            ${renderTreeNodesRecursive(tree.root?.children || [])}
          </div>
        </div>

        <div class="scroll-col">
          <div class="view-tabs" style="align-self:flex-start;">
            <button class="view-tab ${state.rightConsoleTab === 'chat' ? 'active' : ''}" data-act="set-right-tab" data-tab="chat">
              🧠 分支隔离大纲总控台
            </button>
            <button class="view-tab ${state.rightConsoleTab === 'workshop' ? 'active' : ''}" data-act="set-right-tab" data-tab="workshop">
              🎵 2,000字切片样本工坊
            </button>
          </div>

          ${
            state.rightConsoleTab === 'chat'
              ? `
              <div class="text-muted" style="display:flex;align-items:center;justify-content:space-between;font-size:11.5px;">
                <span>隔离分支：<span class="mono-code">${esc(curBranchId)}</span> ${
                  branchSession.conversationId ? `<span class="badge badge-green">已绑会话 ${esc(branchSession.conversationId.slice(0, 8))}</span>` : '<span class="badge badge-blue">首轮自动建会话</span>'
                }</span>
              </div>
              <div class="chat-stream">
                ${
                  branchSession.messages?.length
                    ? branchSession.messages
                        .map(
                          (m) => `
                          <div class="chat-msg ${m.role === 'user' ? 'user' : 'assistant'}">${esc(m.content)}</div>`
                        )
                        .join('')
                    : `<div class="text-dim" style="margin:auto;text-align:center;padding:24px;">
                        当前处于分支 <strong>${esc(curBranchId)}</strong> 的独立总控对话。<br/>
                        仅注入公共祖先定调 + 当前激活分支树干，彻底隔离废弃分支与 chapters/ 正文。
                      </div>`
                }
              </div>
              <div style="display:flex;gap:8px;">
                <textarea id="console-chat-input" rows="3" style="flex:1;" placeholder="让总控架构师推演下一副本分支，或直接扩写 ch_XXXX 的起承转合四步细纲…">${esc(
                  state.consoleInput
                )}</textarea>
                <button class="btn btn-primary" data-act="send-console-chat" ${state.consoleSending ? 'disabled' : ''}>
                  ${state.consoleSending ? '推演中…' : '发送推演'}
                </button>
              </div>
            `
              : `
              <div style="display:flex;flex-direction:column;gap:10px;">
                <div class="surface-inset" style="display:flex;align-items:center;justify-content:space-between;">
                  <span>📏 静态头部容量守卫（Skill + 3段切片 ≤ 9,500字）</span>
                  <span class="badge ${pkgChars <= 9500 ? 'badge-green' : 'badge-red'}">${pkgChars} / 9,500 字</span>
                </div>

                <div style="display:flex;gap:6px;align-items:center;">
                  <label style="font-size:12px;">当前节奏池:</label>
                  <select data-act="select-pool" style="flex:1;">
                    ${state.pools
                      .map((p) => `<option value="${esc(p.id)}" ${activePool?.id === p.id ? 'selected' : ''}>${esc(p.name)} (${(p.slices || []).length}/3段)</option>`)
                      .join('')}
                  </select>
                  <button class="btn btn-sm" data-act="create-new-pool">+ 新建节奏池</button>
                </div>

                ${
                  activePool
                    ? `
                    <div style="display:flex;flex-direction:column;gap:8px;">
                      <div class="text-muted" style="font-size:11.5px;">触发场景标签: ${(activePool.sceneTags || []).map((t) => `<span class="badge">${esc(t)}</span>`).join(' ')}</div>
                      ${(activePool.slices || [])
                        .map(
                          (sl, idx) => `
                          <div class="tree-card" style="font-size:12px;">
                            <div style="display:flex;justify-content:space-between;margin-bottom:5px;">
                              <strong>切片 #${idx + 1}：《${esc(sl.title)}》 (${sl.chars} 字)</strong>
                              <button class="btn btn-sm btn-danger" data-act="delete-slice" data-idx="${idx}">移除</button>
                            </div>
                            <div class="text-muted" style="max-height:110px;overflow-y:auto;line-height:1.65;white-space:pre-wrap;">${esc(sl.content).replace(
                              /【批注[：:]([^】]+)】/g,
                              '<span class="inline-note-highlight">【批注：$1】</span>'
                            )}</div>
                          </div>`
                        )
                        .join('')}
                    </div>`
                    : ''
                }

                <div class="tree-card">
                  <div style="font-weight:600;margin-bottom:6px;">🖊️ Plannotator 块级偏移 0-Token 合成入池</div>
                  <div class="text-muted" style="font-size:11.5px;margin-bottom:6px;">
                    自动拷贝至 <span class="mono-code">staging/*.txt</span> 临时副本激活 DOM 精确偏移，划词写批注点「通过」即嵌入 <span class="mono-code">【批注：...】</span> 入池。
                  </div>
                  <div style="display:flex;gap:6px;margin-bottom:6px;">
                    <input id="slice-title-inp" type="text" placeholder="切片标题（如：高燃走廊突围单幕切片）" value="${esc(state.sliceExtractorTitle)}" style="flex:1;" />
                  </div>
                  <textarea id="slice-raw-inp" rows="5" style="width:100%;" placeholder="粘贴一段 ~2,000 字的大章局部单幕连续场景…">${esc(
                    state.sliceExtractorText
                  )}</textarea>
                  <div style="display:flex;gap:8px;margin-top:7px;">
                    <button class="btn btn-primary" data-act="launch-plannotator-slice">🖊️ 唤起 Plannotator 精修合成</button>
                    <button class="btn btn-green" data-act="direct-save-slice">📥 直接存入当前节奏池</button>
                  </div>
                </div>
              </div>
            `
          }
        </div>
      </div>
    </div>
  `;
}

function renderModal() {
  if (!state.modal) return '';
  const b = state.book;
  const m = state.modal;

  let inner = '';
  let compact = false;

  if (m.type === 'inbox') {
    const items = (b?.state?.inboxItems || []).filter((i) => !i.resolved);
    inner = `
      <div class="panel-head">
        <span>📥 待人工处理异常收件箱 (${items.length})</span>
        <button class="btn btn-sm" data-act="close-modal">✕ 关闭</button>
      </div>
      ${
        items.length === 0
          ? `<div class="text-muted" style="padding:16px 0;">当前无任何卡壳或门禁红牌章节，流水线畅通。</div>`
          : items
              .map(
                (it) => `
                <div class="tree-card" style="display:flex;flex-direction:column;gap:7px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;">
                    <strong>${esc(it.chapterId)} 《${esc(it.title)}》 · <span class="badge badge-red">${esc(it.reasonType)}</span></strong>
                    <span class="text-muted" style="font-size:11px;">${esc(it.createdAt)}</span>
                  </div>
                  <div class="text-danger" style="font-size:12px;">原因：${esc((it.issues || []).join('；'))}</div>
                  ${
                    it.draftContent
                      ? `<textarea id="inbox-draft-${esc(it.id)}" rows="6">${esc(it.draftContent)}</textarea>`
                      : ''
                  }
                  <div style="display:flex;gap:8px;">
                    <button class="btn btn-sm btn-primary" data-act="inbox-plannotator" data-chap="${esc(it.chapterId)}" data-id="${esc(it.id)}">🖊️ 唤起 Plannotator 精修</button>
                    ${
                      it.draftContent
                        ? `<button class="btn btn-sm btn-green" data-act="inbox-force-approve" data-chap="${esc(it.chapterId)}" data-id="${esc(it.id)}">✓ 人工确认落盘</button>`
                        : `<button class="btn btn-sm" data-act="jump-outline" data-chap="${esc(it.chapterId)}">🌳 去大纲树加厚细纲</button>`
                    }
                  </div>
                </div>`
              )
              .join('')
      }
    `;
  } else if (m.type === 'proposals') {
    const pending = (b?.state?.pendingStagingCards || []).filter((p) => p.status === 'pending');
    const tempEntries = Object.entries(b?.state?.tempSlots || {});
    const totalTempChars = tempEntries.reduce((a, [k, v]) => a + k.length + v.length, 0);

    inner = `
      <div class="panel-head">
        <span>📝 待审设定提案 & 实时状态晶片</span>
        <button class="btn btn-sm" data-act="close-modal">✕ 关闭</button>
      </div>
      <div class="notice-info" style="font-size:12px;">
        暂存提案在审批前已自动对后续章节生效（防连跑吃书），同时严守磁盘 <span class="mono-code">cards/*.md</span> 只读铁律，由你一键拍板合并。
      </div>
      ${
        pending.length
          ? pending
              .map(
                (p) => `
                <div class="tree-card" style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                  <div style="flex:1;">
                    <div><strong>${esc(p.entityName)}</strong> <span class="badge">${esc(p.targetFile)}</span> <span class="text-muted" style="font-size:11px;">源自 ${esc(p.sourceChapterId)}</span></div>
                    <input id="prop-txt-${esc(p.id)}" type="text" value="${esc(p.proposalText)}" style="width:100%;margin-top:5px;" />
                  </div>
                  <div style="display:flex;gap:6px;">
                    <button class="btn btn-sm btn-green" data-act="resolve-proposal" data-id="${esc(p.id)}" data-dec="approve">✓ 合入磁盘卡</button>
                    <button class="btn btn-sm btn-danger" data-act="resolve-proposal" data-id="${esc(p.id)}" data-dec="reject">✕ 驳回</button>
                  </div>
                </div>`
              )
              .join('')
          : `<div class="text-muted" style="font-size:12px;">当前无待审批永久设定提案。</div>`
      }

      <div style="border-top:1px solid var(--border-line);padding-top:10px;">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
          <strong>🩹 实时状态晶片 (${totalTempChars} / 450 字上限)</strong>
          <button class="btn btn-sm" data-act="open-edit-temp-slot" data-key="" data-val="">+ 新增状态晶片</button>
        </div>
        ${
          tempEntries.length
            ? tempEntries
                .map(
                  ([k, v]) => `
                  <div style="display:flex;gap:6px;margin-bottom:5px;align-items:center;">
                    <span class="badge" style="min-width:84px;">${esc(k)}</span>
                    <input type="text" value="${esc(v)}" style="flex:1;" readonly />
                    <button class="btn btn-sm" data-act="open-edit-temp-slot" data-key="${esc(k)}" data-val="${esc(v)}">编辑</button>
                    <button class="btn btn-sm btn-danger" data-act="clear-temp-slot" data-key="${esc(k)}">清空</button>
                  </div>`
                )
                .join('')
            : `<div class="text-muted" style="font-size:12px;">当前全部角色/据点临时状态晶片为空。</div>`
        }
      </div>
    `;
  } else if (m.type === 'health') {
    const h = b?.health || {};
    inner = `
      <div class="panel-head">
        <span>🩺 ${esc(formatBookTitle(b?.title))}书库真值对账体检</span>
        <button class="btn btn-sm" data-act="close-modal">✕ 关闭</button>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;font-size:12.5px;">
        <div>有效章节数：<strong>${h.validChapterCount || 0}</strong> 章（最新成稿: <span class="mono-code">${esc(h.maxDiskChapId || '无')}</span>，最新细纲: <span class="mono-code">${esc(h.maxOutlinedChapId || '无')}</span>）</div>
        <div>已挂载设定卡：<strong>${h.cardsCount || 0}</strong> 张 · 死人防复活备案 (<span class="mono-code">deceased_registry</span>)：${h.hasDeceasedRegistry ? '<span class="badge badge-green">已生效</span>' : '<span class="badge badge-amber">未检测到</span>'}</div>
        ${
          h.stubChapters?.length
            ? `<div class="text-warn">发现残废测试文件 (${h.stubChapters.length} 个)：${h.stubChapters.map((s) => `${s.chapterId} (${s.netChars}字)`).join(', ')}
                <button class="btn btn-sm btn-amber" data-act="quarantine-stubs" style="margin-left:8px;">🧹 安全备份隔离残废文件</button>
              </div>`
            : `<div class="text-ok">✓ 无残废空壳章节文件</div>`
        }
        ${
          h.brickChapters?.length
            ? `<div class="text-warn">历史单行未分段砖块章：${h.brickChapters.map((x) => `${x.chapterId} (${x.netChars}字仅${x.paraCount}段)`).join(', ')}</div>`
            : ''
        }
      </div>
    `;
  } else if (m.type === 'new_book') {
    inner = `
      <div class="panel-head">
        <span>➕ 开新书并绑定独立写作 Skill</span>
        <button class="btn btn-sm" data-act="close-modal">✕ 关闭</button>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <div>
          <label>英文目录 ID (novels/&lt;book_id&gt;):</label>
          <input id="nb-id" type="text" placeholder="如: xianxia_sword_01" style="width:100%;margin-top:4px;" />
        </div>
        <div>
          <label>小说书名:</label>
          <input id="nb-title" type="text" placeholder="如: 烬海铸剑录" style="width:100%;margin-top:4px;" />
        </div>
        <div>
          <label>绑定独立写作 Skill:</label>
          <select id="nb-skill" style="width:100%;margin-top:4px;">
            ${state.skills.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}
          </select>
        </div>
        <div>
          <label>单章目标字数:</label>
          <input id="nb-words" type="number" value="2500" style="width:100%;margin-top:4px;" />
        </div>
      </div>
      <div>
        <label>核心故事味道定调 (一句话):</label>
        <input id="nb-tone" type="text" placeholder="如: 硬核修真器道基建，重灵矿算计与同门护短烟火气" style="width:100%;margin-top:4px;" />
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn btn-primary" data-act="submit-new-book">🚀 创建三目录仓库并纳管</button>
      </div>
    `;
  } else if (m.type === 'compare_ready') {
    const cmp = m.compare;
    const targetModelLabel = cmp.modelId || 'gemini-4-argon';
    inner = `
      <div class="panel-head">
        <span>🌐 已装填 AI Studio (${esc(targetModelLabel)}) 精修包</span>
        <button class="btn btn-sm" data-act="close-modal">✕ 关闭</button>
      </div>
      <div class="notice-info" style="font-size:12px;">
        已自动锁定目标模型为 <span class="mono-code">${esc(targetModelLabel)}</span>。打开 AI Studio 后可点右上角悬浮胶囊「📋 复制待精修指令」填入，生成完毕后点「📥 一键回传墨枢」即可去思维链落盘。
      </div>
      <div>
        <label class="text-muted" style="font-size:11.5px;">System Instructions（已含独立Skill + 局部切片样板）：</label>
        <textarea rows="5" style="width:100%;margin-top:4px;" readonly>${esc(cmp.systemInstructions)}</textarea>
      </div>
      <div>
        <label class="text-muted" style="font-size:11.5px;">本章动态输入（已内联前驱章全文 + 四步细纲 + 精选卡）：</label>
        <textarea rows="6" style="width:100%;margin-top:4px;" readonly>${esc(cmp.userDynamicInput)}</textarea>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn" data-act="copy-compare-prompt">📋 复制完整组合指令</button>
        <button class="btn btn-primary" data-act="open-aistudio-url" data-url="${esc(cmp.targetUrl)}">↗ 打开 AI Studio (${esc(targetModelLabel)})</button>
      </div>
    `;
  } else if (m.type === 'settings') {
    const s = state.settings || {};
    inner = `
      <div class="panel-head">
        <span>⚙️ 全局并发调度与轨道护栏配置</span>
        <button class="btn btn-sm" data-act="close-modal">✕ 关闭</button>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <div>
          <label>AI Studio 白名单关键词 (可选):</label>
          <input id="cfg-free-proj" type="text" value="${esc(s.aiStudioFreeProjectKeyword || '')}" placeholder="留空默认放行当前 4a 账号全部项目" style="width:100%;margin-top:4px;" />
        </div>
        <div>
          <label>AI Studio 黑名单关键词 (可选):</label>
          <input id="cfg-paid-proj" type="text" value="${esc(s.aiStudioPaidProjectKeyword || '')}" placeholder="可选填入不想误触的项目名" style="width:100%;margin-top:4px;" />
        </div>
        <div>
          <label>跨书并发错峰间隔 (毫秒):</label>
          <input id="cfg-stagger" type="number" value="${s.staggerLaunchMs ?? 2500}" style="width:100%;margin-top:4px;" />
        </div>
        <div>
          <label>可选直连 API BaseURL:</label>
          <input id="cfg-api-url" type="text" value="${esc(s.directLlmBaseUrl || 'https://api.deepseek.com')}" style="width:100%;margin-top:4px;" />
        </div>
        <div>
          <label>可选直连 API Model:</label>
          <input id="cfg-api-model" type="text" value="${esc(s.directLlmModel || 'deepseek-chat')}" style="width:100%;margin-top:4px;" />
        </div>
        <div>
          <label>可选直连 API Key:</label>
          <input id="cfg-api-key" type="password" value="${esc(s.directLlmApiKeyMasked || '')}" placeholder="留空则纯用双轨零账单通道" style="width:100%;margin-top:4px;" />
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn btn-primary" data-act="save-global-settings">💾 保存全局设置</button>
      </div>
    `;
  } else if (m.type === 'fork_branch') {
    compact = true;
    inner = `
      <div class="panel-head">
        <span>🌿 开新平行副本分支</span>
        <button class="btn btn-sm" data-act="close-modal">✕ 关闭</button>
      </div>
      <div class="text-muted" style="font-size:12px;">旧分支将自动折叠保留，新分支拥有完全独立的窗口 A 对话上下文，绝不串味。</div>
      <div>
        <label>新分支方案名称:</label>
        <input id="modal-fork-label" type="text" value="夜潜智取方案 B" style="width:100%;margin-top:4px;" data-modal-autofocus="1" />
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn" data-act="close-modal">取消</button>
        <button class="btn btn-primary" data-act="submit-fork-branch" data-node="${esc(m.nodeId)}">创建并切入新分支</button>
      </div>
    `;
  } else if (m.type === 'new_pool') {
    compact = true;
    inner = `
      <div class="panel-head">
        <span>🎵 新建场景节奏样本池</span>
        <button class="btn btn-sm" data-act="close-modal">✕ 关闭</button>
      </div>
      <div>
        <label>样本池名称:</label>
        <input id="modal-pool-name" type="text" placeholder="如：高压潜入暗杀" style="width:100%;margin-top:4px;" data-modal-autofocus="1" />
      </div>
      <div>
        <label>匹配场景关键词（逗号分隔）:</label>
        <input id="modal-pool-tags" type="text" value="潜入,暗杀,夜行" style="width:100%;margin-top:4px;" />
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn" data-act="close-modal">取消</button>
        <button class="btn btn-primary" data-act="submit-new-pool">创建样本池</button>
      </div>
    `;
  } else if (m.type === 'new_chip') {
    compact = true;
    inner = `
      <div class="panel-head">
        <span>🏷️ 随手凝晶环境/道具便签</span>
        <button class="btn btn-sm" data-act="close-modal">✕ 关闭</button>
      </div>
      <div>
        <label>便签标题:</label>
        <input id="modal-chip-name" type="text" placeholder="如：暴雨返程视线受阻" style="width:100%;margin-top:4px;" data-modal-autofocus="1" />
      </div>
      <div>
        <label>注入给写手的具体环境 / 道具细节:</label>
        <textarea id="modal-chip-snippet" rows="3" style="width:100%;margin-top:4px;" placeholder="如：返程公路突降泥雨，雨刮器半卡死，皮卡大灯可视距离不足15米。"></textarea>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn" data-act="close-modal">取消</button>
        <button class="btn btn-primary" data-act="submit-new-chip">凝结签条</button>
      </div>
    `;
  } else if (m.type === 'edit_temp_slot') {
    compact = true;
    inner = `
      <div class="panel-head">
        <span>🩹 ${m.key ? `编辑状态晶片 · ${esc(m.key)}` : '新增实时状态晶片'}</span>
        <button class="btn btn-sm" data-act="close-modal">✕ 关闭</button>
      </div>
      <div>
        <label>角色 / 势力 / 时间线槽位名 (≤24字):</label>
        <input id="modal-slot-key" type="text" value="${esc(m.key || '')}" placeholder="如：女主 / 时间线 / 车队" ${m.key ? 'readonly' : 'data-modal-autofocus="1"'} style="width:100%;margin-top:4px;" />
      </div>
      <div>
        <label>当前即时动态边界 (≤60字，留空即清除):</label>
        <textarea id="modal-slot-val" rows="3" ${m.key ? 'data-modal-autofocus="1"' : ''} style="width:100%;margin-top:4px;" placeholder="如：轻伤 · 随车队返程护卫主角">${esc(m.val || '')}</textarea>
      </div>
      <div style="display:flex;justify-content:space-between;gap:8px;">
        ${
          m.key
            ? `<button class="btn btn-danger" data-act="submit-temp-slot" data-clear="1">🗑️ 清除该晶片</button>`
            : `<span></span>`
        }
        <div style="display:flex;gap:8px;">
          <button class="btn" data-act="close-modal">取消</button>
          <button class="btn btn-primary" data-act="submit-temp-slot">保存晶片</button>
        </div>
      </div>
    `;
  }

  return `
    <div class="modal-backdrop" data-act="backdrop-close">
      <div class="modal-box ${compact ? 'modal-compact' : ''}">
        ${inner}
      </div>
    </div>
  `;
}

function parseFourStepsFromReplyText(text) {
  const s = String(text || '');
  const pick = (label) => {
    const re = new RegExp(`(?:\\*\\*${label}\\*\\*|【${label}】|^\\s*[-*]?\\s*${label})\\s*[：:]\\s*([^\\n]+)`, 'im');
    const m = s.match(re);
    return m ? m[1].replace(/^\*\*|\*\*$/g, '').trim() : '';
  };
  return {
    qi: pick('起'),
    cheng: pick('承'),
    zhuan: pick('转'),
    he: pick('合'),
  };
}

function renderCanvasChatDrawer(b) {
  const card = state.canvasChatCard;
  if (!card) return '';
  const tree = b.outlineTree;
  const session = tree?.activeBranchSessions?.[card.sessionKey] || {
    branchId: card.sessionKey,
    messages: [],
  };

  const quickPrompts =
    card.kind === 'chapter'
      ? [
          `请结合上一章落点与当前设定，把 ${card.chapterId} 扩写为高密度【起/承/转/合】四步细纲（约350字）`,
          `帮我检查 ${card.chapterId} 细纲的冲突转折够不够支撑 ${b.state.targetWordsDefault || 4800} 字，给出加厚方案`,
        ]
      : card.kind === 'setting'
      ? ['帮我补充该设定在后续副本中的人物反差细节与「注：」防崩硬边界', '梳理该角色与主角团当前的利益纠葛']
      : ['推演下一阶段副本的 2 套差异化平行走向方案', '规划接下来 3 章的递进矛盾节奏与卡点钩子'];

  return `
    <aside class="canvas-chat-drawer">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <div style="display:flex;align-items:center;gap:6px;overflow:hidden;">
          <span style="font-size:15px;">💬</span>
          <strong style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--font-display);">${esc(card.title)}</strong>
        </div>
        <button class="btn btn-sm" type="button" data-act="close-card-chat">✕ 收起</button>
      </div>

      <div class="text-muted" style="display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;">
        <span>
          🔒 窗口A物理隔离态 ·
          ${
            session.conversationId
              ? `<span class="badge badge-green">已连会话 ${esc(session.conversationId.slice(0, 8))}</span>`
              : `<span class="badge badge-blue">独立新会话</span>`
          }
        </span>
        <select id="canvas-chat-model-sel" style="font-size:11px;padding:2px 6px;">
          ${state.models
            .map(
              (m) =>
                `<option value="${esc(m.slug)}" ${state.canvasChatModelSlug === m.slug ? 'selected' : ''}>${esc(
                  m.label.split(' ')[0] + ' ' + (m.label.split(' ')[2] || '')
                )}</option>`
            )
            .join('')}
        </select>
      </div>

      <div class="chat-stream" id="canvas-card-chat-stream" style="max-height:none;">
        ${
          session.messages?.length
            ? session.messages
                .map((m, idx) => {
                  const steps = card.kind === 'chapter' && m.role === 'assistant' ? parseFourStepsFromReplyText(m.content) : null;
                  const canExtract = Boolean(steps && (steps.qi || steps.cheng || steps.zhuan || steps.he));
                  return `
                    <div class="chat-msg ${m.role === 'user' ? 'user' : 'assistant'}">
                      <div>${esc(m.content)}</div>
                      ${
                        canExtract
                          ? `<div style="margin-top:7px;padding-top:6px;border-top:1px dashed var(--border-line);display:flex;justify-content:flex-end;">
                              <button class="btn btn-sm btn-green" data-act="apply-reply-steps-to-card" data-msg-idx="${idx}" data-chap="${esc(
                              card.chapterId
                            )}" data-node="${esc(card.nodeId)}">
                                ⚡ 提取【起/承/转/合】填入 ${esc(card.chapterId)}
                              </button>
                            </div>`
                          : ''
                      }
                    </div>
                  `;
                })
                .join('')
            : `<div class="text-dim" style="margin:auto;text-align:center;padding:18px;font-size:12px;line-height:1.65;">
                已接入画布卡片 <strong>${esc(card.title)}</strong> 专属伴随对话。<br/>
                自动挂载 MASTER 定调 + 当前激活分支树干（严格禁读 chapters/ 正文防串味）。
              </div>`
        }
      </div>

      <div class="prompt-chip-row">
        ${quickPrompts
          .map(
            (qp) =>
              `<span class="prompt-quick-chip" data-act="fill-quick-card-prompt" data-prompt="${esc(qp)}">✨ ${esc(
                qp.slice(0, 22)
              )}…</span>`
          )
          .join('')}
      </div>

      <div style="display:flex;gap:7px;align-items:flex-end;">
        <textarea id="canvas-card-chat-input" rows="3" style="flex:1;" placeholder="向这张卡片发指令（Ctrl+Enter 发送）…">${esc(
          state.consoleInput
        )}</textarea>
        <button class="btn btn-primary" style="height:64px;" data-act="send-card-chat" ${state.consoleSending ? 'disabled' : ''}>
          ${state.consoleSending ? '推演中…' : '发送'}
        </button>
      </div>
    </aside>
  `;
}

/* ==================== VIEW 0: EDITORIAL INFINITE CANVAS ==================== */

function renderInfiniteCanvasView() {
  const b = state.book;
  if (!b) return `<div class="stage-body"><div class="panel-card">请先在左侧创建或选择一本书籍。</div></div>`;

  const eff = getEffectiveCanvasPositions(b);
  if (eff.needsSave) {
    b.state.canvasLayout = {
      ...(b.state.canvasLayout || {}),
      panX: eff.panX,
      panY: eff.panY,
      zoom: eff.zoom,
      positions: eff.positions,
    };
    void callRpc('saveCanvasLayout', {
      bookId: b.id,
      patch: { panX: eff.panX, panY: eff.panY, zoom: eff.zoom, positions: eff.positions },
    }).catch(() => {});
  }

  const layout = b.state?.canvasLayout || {};
  const panX = eff.panX;
  const panY = eff.panY;
  const zoom = eff.zoom;
  const posMap = eff.positions;

  const tree = b.outlineTree;
  const arcEntries = collectActiveCanvasArcs(tree);
  const displayArcs =
    arcEntries.length > 1
      ? arcEntries.filter((e) => !String(e.arc.id).startsWith('arc_unindexed_disk')).slice(-2)
      : arcEntries.slice(-2);

  const visibleChaps = getVisibleCanvasChapters(b);
  const focusedChap =
    b.trunkChapters.find((c) => c.chapterId === state.canvasFocusedChapId) ||
    visibleChaps.find((c) => c.status !== 'completed') ||
    visibleChaps[visibleChaps.length - 1] ||
    b.trunkChapters[b.trunkChapters.length - 1];
  const focusedManualSet = new Set(focusedChap?.manualCardIds || []);

  // Choose the ONE Hero Chapter on canvas (active running > queued > focused unfinished > focused)
  const heroChapId =
    b.activeJob?.chapterId ||
    visibleChaps.find((c) => c.queued && c.status !== 'completed')?.chapterId ||
    focusedChap?.chapterId ||
    '';

  const getPos = (k, dx, dy) => {
    const p = posMap[k];
    return p && typeof p.x === 'number' && typeof p.y === 'number' ? p : { x: dx, y: dy };
  };

  const posMaster = getPos('master_root', 18, 86);
  const posArch = getPos('agent_a', 18, 274);
  const posCrystals = getPos('crystal_dock', 284, 472);
  const posTodo = getPos('todo_note', 980, 76);
  const posWriter = getPos('writer_pod', 980, 268);
  const posVault = getPos('vault_pod', 980, 454);

  const orderedChaps = [
    ...visibleChaps.filter((c) => c.status === 'completed'),
    ...visibleChaps.filter((c) => c.status !== 'completed'),
  ];
  const chapPosMap = new Map();
  let chapRightBound = 920;
  orderedChaps.forEach((ch, idx) => {
    const k = `chap_${ch.chapterId}`;
    const p = getPos(k, 342 + idx * 240, 134);
    const isHero = ch.chapterId === heroChapId;
    const isCompact = ch.status === 'completed' && !isHero && !state.expandedCompletedChaps.has(ch.chapterId);
    const w = isCompact ? 212 : 336;
    chapPosMap.set(k, { ...p, w, isHero, isCompact });
    chapRightBound = Math.max(chapRightBound, p.x + w);
  });

  const primaryArcEntry = displayArcs[displayArcs.length - 1];
  const primaryArcKey = primaryArcEntry ? `arc_${primaryArcEntry.arc.id}` : '';
  const primaryArcPos = primaryArcKey ? getPos(primaryArcKey, 284, 76) : { x: 284, y: 76 };
  const primaryArcWidth = Math.max(660, chapRightBound - primaryArcPos.x + 22);

  // Foreshadowing arcs above the Plot Zone (from `tree.secrets`) — anchored cleanly on zone top border!
  const secrets = (tree.secrets || []).slice(0, 2);
  const foreshadowArcs = secrets.map((sec, idx) => {
    const sx = primaryArcPos.x + 110 + idx * 180;
    const ex = Math.min(primaryArcPos.x + primaryArcWidth - 80, sx + 260);
    const sy = primaryArcPos.y;
    const cy = primaryArcPos.y - 46 - idx * 34;
    const mx = Math.round((sx + ex) / 2);
    const apexY = Math.round(0.25 * sy + 0.75 * cy);
    return {
      secret: sec,
      d: `M ${sx} ${sy} C ${sx + 55} ${cy}, ${ex - 55} ${cy}, ${ex} ${sy}`,
      mx,
      my: apexY,
      labelTop: apexY - 22,
      labelLeft: mx,
    };
  });

  // Wires between pipeline nodes
  const severedSet = new Set(layout.severedWires || []);
  const customWires = Array.isArray(layout.customWires) ? layout.customWires : [];
  const nodeGeo = new Map([
    ['master_root', { ...posMaster, w: 248 }],
    ['agent_a', { ...posArch, w: 248 }],
    ['writer_pod', { ...posWriter, w: 248 }],
    ['vault_pod', { ...posVault, w: 248 }],
  ]);
  for (const [k, v] of chapPosMap.entries()) nodeGeo.set(k, { x: v.x, y: v.y, w: v.w });

  const wireSeen = new Set();
  const wires = [];
  const pushWire = (from, to, cls) => {
    const id = `${from}->${to}`;
    if (severedSet.has(id) || wireSeen.has(id)) return;
    const a = nodeGeo.get(from);
    const bNode = nodeGeo.get(to);
    if (!a || !bNode) return;
    wireSeen.add(id);
    const x1 = a.x + a.w;
    const y1 = a.y + 33;
    const x2 = bNode.x;
    const y2 = bNode.y + 33;
    wires.push({
      id,
      from,
      to,
      cls,
      d: cubicWirePath(x1, y1, x2, y2),
      mx: Math.round((x1 + x2) / 2),
      my: Math.round((y1 + y2) / 2),
    });
  };

  // Sequential chain between ordered chapters + active connection to writer_pod
  for (let i = 0; i < orderedChaps.length - 1; i++) {
    pushWire(`chap_${orderedChaps[i].chapterId}`, `chap_${orderedChaps[i + 1].chapterId}`, 'cwire cwire-arc');
  }
  orderedChaps.forEach((ch) => {
    if (ch.queued || b.activeJob?.chapterId === ch.chapterId || ch.chapterId === heroChapId) {
      pushWire(`chap_${ch.chapterId}`, 'writer_pod', ch.queued || b.activeJob?.chapterId === ch.chapterId ? 'cwire cwire-queue' : 'cwire cwire-control');
    }
  });
  if (orderedChaps.length) {
    pushWire('agent_a', `chap_${orderedChaps[0].chapterId}`, 'cwire cwire-control');
  }
  pushWire('writer_pod', 'vault_pod', 'cwire cwire-gate');
  for (const cw of customWires) pushWire(cw.from, cw.to, 'cwire cwire-queue');

  // State Chips (`tempSlots`) & Setting Tags (`cards` + `customChips`)
  const tempEntries = Object.entries(b.state?.tempSlots || {});
  const allCrystals = [
    ...(b.cards || []).map((c) => ({
      id: c.id,
      name: c.name,
      cat: c.type === 'protagonist' ? 'protag' : c.type === 'mechanism' ? 'mech' : 'world',
      icon: c.type === 'protagonist' ? '👤' : c.type === 'mechanism' ? '⚙️' : c.type === 'deceased_registry' ? '🪦' : '🏛️',
      tip: c.desc,
      canChat: true,
    })),
    ...(layout.customChips || []).map((ch) => ({
      id: ch.id,
      name: ch.name,
      cat: 'custom',
      icon: '✦',
      tip: ch.snippet,
      isCustom: true,
      canChat: false,
    })),
  ].filter((item) => state.crystalFilter === 'all' || item.cat === state.crystalFilter);

  const inboxItems = (b.state?.inboxItems || []).filter((i) => !i.resolved);
  const pendingProps = (b.state?.pendingStagingCards || []).filter((p) => p.status === 'pending');
  const hasTodoAlerts = inboxItems.length > 0 || pendingProps.length > 0 || (b.health && !b.health.healthy);

  const queuedCount = b.trunkChapters.filter((c) => c.queued && c.status !== 'completed').length;
  const gate = state.loadedManuscript?.gate;
  const rhythm = gate?.rhythm;
  const activeChatKey = state.canvasChatCard?.sessionKey || '';

  return `
    <div
      class="canvas-viewport"
      id="inkloom-canvas-viewport"
      style="--grid-size:${Math.max(10, (state.uiTheme === 'lamp' ? 24 : state.uiTheme === 'minimal' ? 20 : state.uiTheme === 'journal' ? 18 : 22) * zoom).toFixed(2)}px;--grid-x:${Math.round(panX)}px;--grid-y:${Math.round(panY)}px;"
    >
      <!-- Top Floating HUD -->
      <div class="canvas-hud-top">
        <span class="badge" id="canvas-zoom-badge">🔍 ${Math.round(zoom * 100)}%</span>
        <button class="btn btn-sm" data-act="canvas-reset-view" title="重置视野与缩放">🎯 归位</button>
        <button class="btn btn-sm" data-act="canvas-auto-layout" title="按案头稿纸拓扑重新排布">✨ 整理桌面</button>
        ${
          (layout.severedWires || []).length > 0
            ? `<button class="btn btn-sm btn-amber" data-act="canvas-restore-wires">🔗 恢复连线 (${layout.severedWires.length})</button>`
            : ''
        }
        <button class="btn btn-sm btn-primary" data-act="canvas-new-next-chap">+ 新增下一章</button>
        <button class="btn btn-sm" data-act="canvas-add-custom-chip">+ 凝晶便签</button>
        <button class="btn btn-sm" data-act="open-edit-temp-slot" data-key="" data-val="">+ 状态晶片</button>
      </div>

      <div class="canvas-legend-hint">
        剧情段（大区） · 章节（稿纸/聚光） · 状态（签条） · 伏笔（上方丝线） · 待决（右侧便签）
      </div>

      <!-- Infinite 2D Pan/Zoom World -->
      <div
        class="canvas-world"
        id="inkloom-canvas-world"
        style="transform: translate3d(${panX}px, ${panY}px, 0) scale(${zoom});"
      >
        <svg class="canvas-wires-svg" id="inkloom-canvas-svg">
          ${foreshadowArcs
            .map(
              (fa) => `
              <g class="foreshadow-group">
                <path class="foreshadow-path" d="${fa.d}"></path>
                <circle class="foreshadow-dot" cx="${fa.mx}" cy="${fa.my}" r="3"></circle>
              </g>`
            )
            .join('')}
          ${wires
            .map(
              (w) => `
              <g class="cwire-group" data-from="${esc(w.from)}" data-to="${esc(w.to)}">
                <path class="cwire-hit" d="${w.d}"></path>
                <path class="${w.cls}" d="${w.d}"></path>
                <g
                  class="cwire-del-btn"
                  data-act="sever-canvas-wire"
                  data-from="${esc(w.from)}"
                  data-to="${esc(w.to)}"
                  transform="translate(${w.mx}, ${w.my})"
                >
                  <title>剪断此条连接线</title>
                  <circle r="10" class="cwire-del-bg"></circle>
                  <path d="M -3.4 -3.4 L 3.4 3.4 M 3.4 -3.4 L -3.4 3.4" class="cwire-del-x"></path>
                </g>
              </g>`
            )
            .join('')}
        </svg>

        <!-- Foreshadowing Labels -->
        ${foreshadowArcs
          .map(
            (fa) => `
            <div
              class="foreshadow-label"
              style="left:${fa.labelLeft}px;top:${fa.labelTop}px;"
              data-act="open-card-chat"
              data-session="master_root"
              data-kind="master"
              data-title="🧭 总纲伏笔 · ${esc(fa.secret.title)}"
              title="${esc(fa.secret.desc)}"
            >
              ${state.uiTheme === 'lamp' ? '◇' : '伏 ·'} ${esc(fa.secret.title)}
            </div>`
          )
          .join('')}

        <!-- 1. Plot Arc Backdrop Zone (包裹章节的剧情段大区域) -->
        ${
          primaryArcEntry
            ? (() => {
                const { arc, siblings, volTitle } = primaryArcEntry;
                const sessKey = arc.branchId || arc.id;
                const completedInArc = (arc.children || []).filter((c) => c.status === 'completed').length;
                const totalInArc = (arc.children || []).length;
                const cleanArcTitle = String(arc.title || '').replace(/`/g, '').replace(/[（(][^）)]*[）)]/g, '').trim() || arc.title;
                return `
                  <div
                    class="arc-backdrop-zone"
                    data-arc-zone="${esc(primaryArcKey)}"
                    style="left:${primaryArcPos.x}px;top:${primaryArcPos.y}px;width:${primaryArcWidth}px;min-height:372px;padding-left:${
                  state.uiTheme === 'xuan' ? '52px' : '16px'
                };"
                  >
                    <div class="arc-zone-vertical-title" title="${esc(arc.title)} · ${esc(volTitle)}">${esc(cleanArcTitle)}</div>
                    <div class="arc-zone-head">
                      <div class="arc-zone-title-wrap">
                        <span class="arc-zone-title">剧情段 · ${esc(cleanArcTitle)} <span style="font-weight:400;font-size:12px;">${completedInArc} / ${totalInArc} 章</span></span>
                        ${
                          siblings.length > 1
                            ? `<div class="branch-tabs" style="margin:0;">
                                ${siblings
                                  .map(
                                    (sib) =>
                                      `<span class="branch-pill ${sib.id === arc.id ? 'active' : ''}" data-act="switch-branch" data-node="${esc(
                                        sib.id
                                      )}">${esc(sib.branchLabel || sib.title)}</span>`
                                  )
                                  .join('')}
                              </div>`
                            : ''
                        }
                      </div>
                      <div class="arc-zone-controls">
                        <button class="btn btn-sm" data-act="open-card-chat" data-session="${esc(sessKey)}" data-kind="arc" data-title="⚔️ 剧情段 · ${esc(arc.title)}">💬 推演</button>
                        <button class="btn btn-sm" data-act="fork-branch" data-node="${esc(arc.id)}">🌿 分支</button>
                        <button class="btn btn-sm btn-green" data-act="add-child-node" data-parent="${esc(arc.id)}" data-kind="chapter">+ 单章</button>
                      </div>
                    </div>

                    <div class="arc-zone-summary">
                      <span class="text-dim" style="font-size:11px;white-space:nowrap;">${esc(volTitle)} ·</span>
                      <input
                        type="text"
                        value="${esc(arc.summary || '')}"
                        placeholder="填入本剧情段核心矛盾与推进目标…"
                        data-act="edit-node-field"
                        data-node="${esc(arc.id)}"
                        data-field="summary"
                      />
                    </div>
                  </div>
                `;
              })()
            : ''
        }

        <!-- 2. Chapter Sheets (稿纸质感：已完成章默认紧凑印章，主战/未完成章唯一聚光展开) -->
        ${orderedChaps
          .map((ch) => {
            const ck = `chap_${ch.chapterId}`;
            const cp = chapPosMap.get(ck);
            const chatKey = `card_${ch.chapterId}`;
            const isFocused = focusedChap?.chapterId === ch.chapterId;
            const isHero = cp.isHero;
            const isCompact = cp.isCompact;
            const manualIds = ch.manualCardIds || [];
            const isDone = ch.status === 'completed';
            const stepSummary = [ch.qi, ch.cheng, ch.zhuan, ch.he].filter(Boolean).join(' · ') || '点击展开填写【起/承/转/合】四步细纲…';
            const filledSteps = [ch.qi, ch.cheng, ch.zhuan, ch.he].filter((x) => String(x || '').trim()).length;
            const wordMeta = b.state?.chapterHistoryMeta?.[ch.chapterId]?.words;

            if (isCompact) {
              return `
                <div
                  class="canvas-node chapter-sheet is-completed is-compact ${isFocused ? 'is-focused' : ''} ${
                activeChatKey === chatKey ? 'cnode-chat-open' : ''
              }"
                  data-node-key="${esc(ck)}"
                  data-act="focus-canvas-chap"
                  data-chap="${esc(ch.chapterId)}"
                  style="left:${cp.x}px;top:${cp.y}px;"
                >
                  <div class="washi-tape"></div>
                  <div class="cnode-port left"></div>
                  <div class="cnode-port right"></div>
                  <div class="chap-seal-stamp">定稿</div>

                  <div class="chap-sheet-head">
                    <span class="chap-sheet-id">${esc(ch.chapterId.toUpperCase())} · ${wordMeta ? `${wordMeta}字` : '已定稿'}</span>
                    <div style="display:flex;gap:3px;">
                      <button class="btn btn-sm" type="button" data-act="toggle-chap-compact" data-chap="${esc(ch.chapterId)}" title="展开四步细纲">▾</button>
                      <button class="btn btn-sm" type="button" data-act="archive-chap-card" data-chap="${esc(ch.chapterId)}" title="归档收入左侧收纳匣">📦</button>
                    </div>
                  </div>
                  <div class="chap-sheet-title">${esc(ch.title)}</div>
                  <div class="chap-compact-snippet">${esc(stepSummary)}</div>
                  <div class="chap-status-line">
                    <span class="text-ok" style="font-size:11.5px;font-weight:600;">${
                      state.uiTheme === 'journal' ? '✓ 定稿' : state.uiTheme === 'lamp' ? '● 已定稿' : '已定稿'
                    }</span>
                    <div style="display:flex;gap:4px;">
                      <button class="btn btn-sm" type="button" data-act="jump-read-chap" data-chap="${esc(ch.chapterId)}">📖 阅览</button>
                      <button
                        class="btn btn-sm"
                        type="button"
                        data-act="open-card-chat"
                        data-session="${esc(chatKey)}"
                        data-kind="chapter"
                        data-chap="${esc(ch.chapterId)}"
                        data-node="${esc(ch.id)}"
                        data-title="${esc(ch.chapterId)} 《${esc(ch.title)}》"
                      >💬</button>
                    </div>
                  </div>
                </div>
              `;
            }

            return `
              <div
                class="canvas-node chapter-sheet ${isHero ? 'is-hero' : ''} ${isDone ? 'is-completed' : ''} ${isFocused ? 'is-focused' : ''} ${
              activeChatKey === chatKey ? 'cnode-chat-open' : ''
            }"
                data-node-key="${esc(ck)}"
                data-act="focus-canvas-chap"
                data-chap="${esc(ch.chapterId)}"
                style="left:${cp.x}px;top:${cp.y}px;"
              >
                <div class="washi-tape"></div>
                <div class="cnode-port left"></div>
                <div class="cnode-port right"></div>
                ${isDone ? `<div class="chap-seal-stamp">定稿</div>` : ''}

                <div class="chap-sheet-head">
                  <div style="display:flex;align-items:center;gap:5px;">
                    <span class="chap-sheet-id">${esc(ch.chapterId.toUpperCase())}</span>
                    <input
                      type="text"
                      class="chap-title-inp"
                      value="${esc(ch.title)}"
                      data-act="edit-node-field"
                      data-node="${esc(ch.id)}"
                      data-field="title"
                    />
                  </div>
                  <div style="display:flex;gap:4px;align-items:center;">
                    ${
                      isDone
                        ? `<button class="btn btn-sm" type="button" data-act="toggle-chap-compact" data-chap="${esc(ch.chapterId)}" title="收起为定稿卡片">▴</button>`
                        : ''
                    }
                    <button
                      class="btn btn-sm btn-primary"
                      type="button"
                      data-act="open-card-chat"
                      data-session="${esc(chatKey)}"
                      data-kind="chapter"
                      data-chap="${esc(ch.chapterId)}"
                      data-node="${esc(ch.id)}"
                      data-title="${esc(ch.chapterId)} 《${esc(ch.title)}》"
                    >💬</button>
                    <button
                      class="btn btn-sm"
                      type="button"
                      title="归档收入左侧收纳匣"
                      data-act="archive-chap-card"
                      data-chap="${esc(ch.chapterId)}"
                      data-node="${esc(ch.id)}"
                    >📦</button>
                  </div>
                </div>

                <div class="chap-status-line">
                  <div style="display:flex;align-items:center;gap:6px;">
                    ${
                      b.activeJob?.chapterId === ch.chapterId
                        ? `<span class="text-warn" style="font-weight:700;">${state.uiTheme === 'lamp' ? '✦' : '✒'} 写作中… (${esc(b.activeJob.phase)})</span>`
                        : isDone
                        ? `<span class="text-ok" style="font-weight:600;">✓ 已定稿</span>`
                        : ch.queued
                        ? `<span class="text-ok" style="font-weight:600;">● 已连写手待写</span>`
                        : isHero
                        ? `<span style="font-weight:600;">${state.uiTheme === 'lamp' ? '✦' : '✒'} 当前聚焦主战章</span>`
                        : `<span class="text-muted">待排纲</span>`
                    }
                    <input
                      type="number"
                      value="${ch.targetWords || 4800}"
                      step="200"
                      style="width:62px;padding:1px 5px;font-size:11px;"
                      title="目标字数"
                      data-act="edit-node-field"
                      data-node="${esc(ch.id)}"
                      data-field="targetWords"
                    />
                  </div>
                  ${
                    !isDone
                      ? `<button class="btn btn-sm ${ch.queued ? 'btn-green' : ''}" data-act="toggle-queue" data-node="${esc(ch.id)}">
                          ${ch.queued ? '● 已入队' : '○ 连线入队'}
                        </button>`
                      : `<button class="btn btn-sm" data-act="jump-read-chap" data-chap="${esc(ch.chapterId)}">📖 阅览</button>`
                  }
                </div>

                <div class="chap-hero-progress"><div style="width:${Math.max(15, filledSteps * 25)}%"></div></div>

                <div class="cnode-mini-steps">
                  <div>
                    <label>起</label>
                    <textarea data-act="edit-node-field" data-node="${esc(ch.id)}" data-field="qi" placeholder="起势画面…">${esc(ch.qi || '')}</textarea>
                  </div>
                  <div>
                    <label>承</label>
                    <textarea data-act="edit-node-field" data-node="${esc(ch.id)}" data-field="cheng" placeholder="推进博弈…">${esc(ch.cheng || '')}</textarea>
                  </div>
                  <div>
                    <label>转</label>
                    <textarea data-act="edit-node-field" data-node="${esc(ch.id)}" data-field="zhuan" placeholder="冲突爆点…">${esc(ch.zhuan || '')}</textarea>
                  </div>
                  <div>
                    <label>合</label>
                    <textarea data-act="edit-node-field" data-node="${esc(ch.id)}" data-field="he" placeholder="章末钩子…">${esc(ch.he || '')}</textarea>
                  </div>
                </div>

                <div class="text-muted" style="display:flex;align-items:center;justify-content:space-between;gap:5px;font-size:11px;">
                  <span>🏷️ 锁卡 ${manualIds.length ? `${manualIds.length} 枚` : '自动选卡'}</span>
                  <select data-act="edit-node-field" data-node="${esc(ch.id)}" data-field="rhythmPoolId" style="font-size:10.5px;padding:1px 5px;max-width:130px;">
                    <option value="">🎵 自动匹配切片池</option>
                    ${state.pools
                      .map((p) => `<option value="${esc(p.id)}" ${ch.rhythmPoolId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`)
                      .join('')}
                  </select>
                </div>
              </div>
            `;
          })
          .join('')}

        <!-- 3. State Chips & Setting Tags Strip (签条 / 胶囊 / 等宽条 / 手账贴) -->
        <div
          class="canvas-node crystal-strip-zone"
          data-node-key="crystal_dock"
          style="left:${posCrystals.x}px;top:${posCrystals.y}px;width:${Math.max(660, primaryArcWidth)}px;"
        >
          <div class="crystal-strip-head">
            <div class="crystal-strip-title">
              <span>🏷️ 状态晶片与设定签条</span>
              <span class="badge" id="crystal-target-badge">装入 ➔ ${esc(focusedChap?.chapterId || '未选章')}</span>
              <button class="btn btn-sm" data-act="open-edit-temp-slot" data-key="" data-val="">+ 状态</button>
            </div>
            <div style="display:flex;gap:4px;flex-wrap:wrap;">
              ${[
                ['all', '全部'],
                ['protag', '主角'],
                ['mech', '机制'],
                ['world', '势力/配角'],
                ['custom', '便签'],
              ]
                .map(
                  ([k, lbl]) =>
                    `<button class="btn btn-sm ${state.crystalFilter === k ? 'btn-primary' : ''}" data-act="set-crystal-filter" data-filter="${k}">${lbl}</button>`
                )
                .join('')}
            </div>
          </div>

          <div class="crystal-tag-row">
            ${
              tempEntries.length
                ? tempEntries
                    .map(([k, v]) => {
                      const shortVal = v.length > 18 ? v.slice(0, 18) + '…' : v;
                      return `
                        <span
                          class="state-chip-tag"
                          data-act="open-edit-temp-slot"
                          data-key="${esc(k)}"
                          data-val="${esc(v)}"
                          title="${esc(k)}：${esc(v)}（点击编辑或清除）"
                        >
                          <strong>${esc(k)}</strong><span class="state-chip-tag-val">· ${esc(shortVal)}</span>
                        </span>
                      `;
                    })
                    .join('')
                : `<span class="text-dim" style="font-size:11.5px;">暂无实时状态晶片（点「+ 状态」添加，或由制片官自动回流）</span>`
            }
          </div>

          <div class="crystal-tag-row crystal-tags-scroll">
            ${allCrystals
              .map((c) => {
                const eq = focusedManualSet.has(c.id);
                return `
                  <span class="crystal-chip ${eq ? 'equipped' : ''}" title="${esc(c.tip || '')}">
                    <span data-act="toggle-equip-crystal" data-cid="${esc(c.id)}">${c.icon} ${esc(c.name)} ${eq ? '✓' : ''}</span>
                    ${
                      c.canChat
                        ? `<span style="opacity:0.7;padding-left:2px;" title="就该设定发起对话" data-act="open-card-chat" data-session="setting_${esc(
                            c.id
                          )}" data-kind="setting" data-title="设定卡 · ${esc(c.name)}">💬</span>`
                        : `<span class="text-danger" style="padding-left:2px;" title="删除便签" data-act="delete-custom-chip" data-cid="${esc(c.id)}">×</span>`
                    }
                  </span>
                `;
              })
              .join('')}
          </div>
        </div>

        <!-- 4. To-Do / Decision Sticky Note (待决 / 记得便签) -->
        <div
          class="canvas-node todo-note-card"
          data-node-key="todo_note"
          style="left:${posTodo.x}px;top:${posTodo.y}px;"
        >
          <div class="todo-note-head">
            <span>${
              state.uiTheme === 'journal'
                ? '记得！'
                : state.uiTheme === 'minimal'
                ? '需要你决定'
                : state.uiTheme === 'lamp'
                ? '● 待你决定'
                : '待 决'
            }</span>
            <span class="badge ${hasTodoAlerts ? 'badge-red' : 'badge-green'}">${inboxItems.length + pendingProps.length} 项</span>
          </div>

          ${
            !hasTodoAlerts
              ? `<div class="text-muted" style="font-size:11.5px;">暂无逾期伏笔、卡壳章节或待审批设定，案头清朗。</div>`
              : `
                ${
                  inboxItems.length
                    ? `<div class="todo-note-item" data-act="open-modal" data-modal="inbox">
                        <span>📥 ${inboxItems.length} 章触发门禁/报缺</span>
                        <span class="text-danger">处理 ↗</span>
                      </div>`
                    : ''
                }
                ${
                  pendingProps.length
                    ? `<div class="todo-note-item" data-act="open-modal" data-modal="proposals">
                        <span>📝 ${pendingProps.length} 条新设定待拍板<br/><span class="text-muted" style="font-size:11px;">${esc(
                        pendingProps.slice(0, 2).map((p) => p.entityName).join('、')
                      )}${pendingProps.length > 2 ? ' 等' : ''}</span></span>
                        <span class="text-danger">审阅 ↗</span>
                      </div>`
                    : ''
                }
                ${
                  b.health && !b.health.healthy
                    ? `<div class="todo-note-item" data-act="open-modal" data-modal="health">
                        <span>🩺 书库体检提示${b.health.outlineCardLagChapters > 2 ? `（细纲滞后 ${b.health.outlineCardLagChapters} 章）` : ''}</span>
                        <span class="text-warn">查看 ↗</span>
                      </div>`
                    : ''
                }
              `
          }
        </div>

        <!-- 5. Restrained Desk Plinths: Left Side (MASTER + Architect A) -->
        <div
          class="canvas-node station-plinth ${activeChatKey === 'master_root' ? 'cnode-chat-open' : ''}"
          data-node-key="master_root"
          style="left:${posMaster.x}px;top:${posMaster.y}px;"
        >
          <div class="cnode-port right"></div>
          <div class="plinth-head">
            <span class="plinth-title">🧭 全书总纲 & 暗线</span>
            <button
              class="btn btn-sm"
              data-act="open-card-chat"
              data-session="master_root"
              data-kind="master"
              data-title="🧭 全书总纲与暗线母核"
            >💬</button>
          </div>
          <div class="text-muted" style="font-size:11px;display:flex;flex-direction:column;gap:3px;">
            ${(tree.tones || [])
              .slice(0, 2)
              .map((t) => `<div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><strong>${esc(t.key)}:</strong> ${esc(t.value)}</div>`)
              .join('')}
            <div style="display:flex;justify-content:space-between;align-items:center;margin-top:2px;">
              <span class="badge">🔒 未爆暗线 ${(tree.secrets || []).length} 条</span>
              <span class="mono-code" style="font-size:10px;">MASTER.md</span>
            </div>
          </div>
        </div>

        <div
          class="canvas-node station-plinth ${activeChatKey === (tree.currentConsoleBranchId || 'branch_main_trunk') ? 'cnode-chat-open' : ''}"
          data-node-key="agent_a"
          style="left:${posArch.x}px;top:${posArch.y}px;"
        >
          <div class="cnode-port right"></div>
          <div class="plinth-head">
            <span class="plinth-title">🧠 窗口 A 总控工位</span>
            <button
              class="btn btn-sm btn-primary"
              data-act="open-card-chat"
              data-session="${esc(tree.currentConsoleBranchId || 'branch_main_trunk')}"
              data-kind="architect"
              data-title="🧠 窗口A总控架构师 (${esc(tree.currentConsoleBranchId || '主干')})"
            >💬 接入</button>
          </div>
          <div class="text-muted" style="font-size:11px;line-height:1.45;">
            仅读激活主干与设定卡推演细纲，物理隔绝正文防膨胀。
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="badge">${esc((tree.currentConsoleBranchId || '主干').slice(0, 14))}</span>
            <button class="btn btn-sm" data-act="set-view" data-view="outlines">🌳 树/样本池</button>
          </div>
        </div>

        <!-- 6. Restrained Desk Plinths: Right Side (Isolated Writer Pod + Hard Gate Vault) -->
        <div
          class="canvas-node station-plinth is-isolated"
          data-node-key="writer_pod"
          style="left:${posWriter.x}px;top:${posWriter.y}px;"
        >
          <div class="cnode-port left"></div>
          <div class="cnode-port right"></div>
          <div class="plinth-head">
            <span class="plinth-title">✍️ 隔离写手接力台</span>
            <span class="badge badge-red">🔒 禁对话</span>
          </div>
          <div style="font-size:11.5px;display:flex;justify-content:space-between;align-items:center;">
            <span class="text-muted">排队：<strong>${queuedCount} 章</strong></span>
            ${
              b.activeJob
                ? `<span class="badge badge-green">▶ ${esc(b.activeJob.chapterId)}</span>`
                : `<span class="badge">待命</span>`
            }
          </div>
          <div style="display:flex;gap:5px;">
            ${
              b.activeJob
                ? `<button class="btn btn-danger btn-sm" style="flex:1;justify-content:center;" data-act="pause-queue">⏸ 暂停</button>`
                : `
                  <button class="btn btn-green btn-sm" style="flex:1;justify-content:center;" data-act="start-queue" data-single="1" ${
                    queuedCount ? '' : 'disabled'
                  }>⚡ 试跑首章</button>
                  <button class="btn btn-primary btn-sm" style="flex:1;justify-content:center;" data-act="start-queue" data-single="0" ${
                    queuedCount ? '' : 'disabled'
                  }>▶ 自动连跑</button>
                `
            }
          </div>
        </div>

        <div
          class="canvas-node station-plinth"
          data-node-key="vault_pod"
          style="left:${posVault.x}px;top:${posVault.y}px;"
        >
          <div class="cnode-port left"></div>
          <div class="plinth-head">
            <span class="plinth-title">⚖️ 硬门禁 & 成稿晶库</span>
            <span class="badge badge-green">${b.diskChapIds.length} 章</span>
          </div>
          <div style="font-size:11.5px;display:flex;align-items:center;justify-content:space-between;gap:4px;">
            <span>聚焦：<strong>${esc(state.selectedChapterId)}</strong></span>
            ${
              gate
                ? gate.tier === 'green_pass'
                  ? `<span class="badge badge-green">绿灯 · ${rhythm?.netChars}字</span>`
                  : gate.tier === 'yellow_pass'
                  ? `<span class="badge badge-amber">黄标 · ${rhythm?.netChars}字</span>`
                  : `<span class="badge badge-red">红牌拦截</span>`
                : ''
            }
          </div>
          <div style="display:flex;gap:4px;flex-wrap:wrap;">
            <button class="btn btn-sm btn-primary" data-act="set-view" data-view="cockpit">📖 检阅舱</button>
            <button class="btn btn-sm" data-act="send-compare">🌐 AI Studio</button>
            <button class="btn btn-sm" data-act="open-chap-plannotator">🖊️</button>
          </div>
        </div>
      </div>

      ${renderCanvasChatDrawer(b)}
    </div>
  `;
}

/* ==================== PRESERVING RENDER & FOCUS ==================== */

function captureScrollAndFocusState() {
  const scrollMap = {};
  const targets = [
    ['.left-rail', '.left-rail'],
    ['.stage-body', '.stage-body'],
    ['.manuscript-reader', '.manuscript-reader'],
    ['#vault-chip-list', '#vault-chip-list'],
    ['#canvas-card-chat-stream', '#canvas-card-chat-stream'],
  ];
  for (const [key, sel] of targets) {
    const el = document.querySelector(sel);
    if (el) scrollMap[key] = el.scrollTop;
  }
  document.querySelectorAll('.scroll-col').forEach((el, idx) => {
    scrollMap[`scroll-col-${idx}`] = el.scrollTop;
  });

  const active = document.activeElement;
  let focusInfo = null;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')) {
    focusInfo = {
      id: active.id || '',
      act: active.dataset?.act || '',
      node: active.dataset?.node || '',
      field: active.dataset?.field || '',
      value: active.value,
      selStart: typeof active.selectionStart === 'number' ? active.selectionStart : null,
      selEnd: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
    };
  }
  return { scrollMap, focusInfo };
}

function restoreScrollAndFocusState(snap) {
  if (!snap) return;
  for (const [key, top] of Object.entries(snap.scrollMap || {})) {
    if (key.startsWith('scroll-col-')) {
      const idx = Number(key.replace('scroll-col-', ''));
      const el = document.querySelectorAll('.scroll-col')[idx];
      if (el) el.scrollTop = top;
    } else {
      const el = document.querySelector(key);
      if (el) el.scrollTop = top;
    }
  }

  const fi = snap.focusInfo;
  if (fi) {
    let el = fi.id ? document.getElementById(fi.id) : null;
    if (!el && fi.act && fi.node && fi.field) {
      el = document.querySelector(`[data-act="${fi.act}"][data-node="${fi.node}"][data-field="${fi.field}"]`);
    }
    if (el) {
      el.focus({ preventScroll: true });
      if (typeof fi.selStart === 'number' && typeof el.setSelectionRange === 'function') {
        try {
          el.setSelectionRange(fi.selStart, fi.selEnd ?? fi.selStart);
        } catch {}
      }
    }
  } else {
    const autoEl = document.querySelector('[data-modal-autofocus="1"]');
    if (autoEl) {
      autoEl.focus({ preventScroll: true });
      if (typeof autoEl.select === 'function') autoEl.select();
    }
  }
}

function renderApp() {
  const root = document.getElementById('app');
  if (!root) return;
  pendingBackgroundRender = false;
  const preserved = captureScrollAndFocusState();

  const stageHtml =
    state.mainView === 'canvas'
      ? renderInfiniteCanvasView()
      : state.mainView === 'cockpit'
      ? renderCockpitView()
      : renderOutlinesAndWorkshopView();

  root.innerHTML = `
    ${renderLeftRail()}
    <main class="main-stage">
      ${renderTopBar()}
      ${stageHtml}
    </main>
    ${renderModal()}
  `;

  restoreScrollAndFocusState(preserved);

  const chatStream = document.getElementById('canvas-card-chat-stream');
  if (chatStream && !preserved.scrollMap?.['#canvas-card-chat-stream']) {
    chatStream.scrollTop = chatStream.scrollHeight;
  }

  if (state.mainView === 'canvas') {
    refreshCanvasWiresInDom();
    requestAnimationFrame(() => refreshCanvasWiresInDom());
  }
}

/* ==================== EVENT DELEGATION ==================== */

function attachGlobalListeners() {
  const root = document.getElementById('app');

  root.addEventListener('focusout', () => {
    if (pendingBackgroundRender) {
      setTimeout(() => {
        if (pendingBackgroundRender && !isUserTypingInsideApp()) {
          renderApp();
        }
      }, 60);
    }
  });

  root.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;

    try {
      if (act === 'set-theme') {
        const theme = btn.dataset.theme;
        if (!VALID_THEMES.has(theme)) return;
        state.themeExplicitlySet = true;
        applyThemeToDom(theme);
        renderApp();
        void callRpc('saveSettings', { uiTheme: theme, bookId: state.book?.id || '' }).catch(() => {});
      } else if (act === 'set-view') {
        state.mainView = btn.dataset.view;
        renderApp();
      } else if (act === 'set-right-tab') {
        state.rightConsoleTab = btn.dataset.tab;
        renderApp();
      } else if (act === 'open-standalone') {
        if (mcpApp && hostCaps?.openLinks && state.standaloneUrl) {
          await mcpApp.openLink({ url: state.standaloneUrl });
        } else if (state.standaloneUrl) {
          window.open(state.standaloneUrl, '_blank');
        }
      } else if (act === 'switch-book') {
        const snap = await callRpc('loadBook', { bookId: btn.dataset.book });
        state.selectedChapterId = '';
        state.canvasFocusedChapId = '';
        ingestSnapshot(snap);
        await loadSelectedChapter(state.selectedChapterId);
      } else if (act === 'open-modal') {
        state.modal = { type: btn.dataset.modal };
        renderApp();
      } else if (act === 'open-new-book') {
        state.modal = { type: 'new_book' };
        renderApp();
      } else if (act === 'close-modal' || act === 'backdrop-close') {
        if (act === 'backdrop-close' && ev.target !== btn) return;
        state.modal = null;
        renderApp();
      } else if (act === 'refresh-quota') {
        const snap = await callRpc('bootstrap', { bookId: state.book?.id || '', forceQuota: true });
        ingestSnapshot(snap);
        renderApp();
        showToast('已刷新双窗口实时额度池');
      } else if (act === 'unfreeze-track-b') {
        const res = await callRpc('trackBUnfreeze', {});
        state.trackB = res.trackB;
        renderApp();
        showToast('已解除轨道 B 冻结保护');
      } else if (act === 'toggle-plannotator-silent') {
        const res = await callRpc('setPlannotatorSilent', { silent: !state.plannotator.isSilentForBatch });
        state.plannotator = res.plannotator;
        renderApp();
        showToast(state.plannotator.isSilentForBatch ? '已切至量产静默态' : '已开启自动批注弹窗态');
      } else if (act === 'quarantine-stubs') {
        const res = await callRpc('quarantineStubs', { bookId: state.book.id });
        state.book = res.book;
        renderApp();
        showToast(`已安全备份清理 ${res.quarantined.length} 个残废测试章并重整卷纲！`);
      } else if (act === 'start-queue') {
        const singleStep = btn.dataset.single === '1';
        const res = await callRpc('startBookQueue', { bookId: state.book.id, singleStep });
        ingestSnapshot(res.snapshot);
        renderApp();
        showToast(singleStep ? '⚡ 已发车单章试跑！' : '🚀 已启动单书串行全自动接力！');
      } else if (act === 'pause-queue') {
        const res = await callRpc('pauseBookQueue', { bookId: state.book.id });
        ingestSnapshot(res.snapshot);
        renderApp();
        showToast('已请求当前章完成后安全暂停队列');
      } else if (act === 'start-all-books') {
        const res = await callRpc('startAllBooksConcurrent', {});
        ingestSnapshot(res.snapshot);
        renderApp();
        showToast(`已错峰并发拉起 ${res.launched.length} 本书队列！`);
      } else if (act === 'unqueue-chap' || act === 'toggle-queue') {
        ev.stopPropagation();
        const res = await callRpc('mutateOutlineTree', {
          bookId: state.book.id,
          treeAction: 'toggleQueue',
          payload: { nodeId: btn.dataset.node },
        });
        state.book = res.book;
        state.books = res.books;
        const toggledChap = state.book.trunkChapters.find((c) => c.id === btn.dataset.node);
        if (toggledChap?.queued) {
          const wId = `chap_${toggledChap.chapterId}->writer_pod`;
          const sev = (state.book.state?.canvasLayout?.severedWires || []).filter((x) => x !== wId);
          const lRes = await callRpc('saveCanvasLayout', {
            bookId: state.book.id,
            patch: { severedWires: sev },
          });
          state.book.state.canvasLayout = lRes.canvasLayout;
        }
        renderApp();
      } else if (act === 'toggle-chap-compact') {
        ev.stopPropagation();
        const cid = btn.dataset.chap;
        if (state.expandedCompletedChaps.has(cid)) state.expandedCompletedChaps.delete(cid);
        else state.expandedCompletedChaps.add(cid);
        renderApp();
      } else if (act === 'toggle-collapse') {
        const curCollapsed = btn.textContent.trim() === '▶';
        const res = await callRpc('mutateOutlineTree', {
          bookId: state.book.id,
          treeAction: 'updateNode',
          payload: { nodeId: btn.dataset.node, collapsed: !curCollapsed, compileToDisk: false },
        });
        state.book = res.book;
        renderApp();
      } else if (act === 'add-child-node') {
        const res = await callRpc('mutateOutlineTree', {
          bookId: state.book.id,
          treeAction: 'addChildNode',
          payload: { parentId: btn.dataset.parent, kind: btn.dataset.kind },
        });
        state.book = res.book;
        state.books = res.books;
        renderApp();
      } else if (act === 'fork-branch') {
        state.modal = { type: 'fork_branch', nodeId: btn.dataset.node };
        renderApp();
      } else if (act === 'submit-fork-branch') {
        const label = document.getElementById('modal-fork-label')?.value?.trim();
        if (!label) return;
        const res = await callRpc('mutateOutlineTree', {
          bookId: state.book.id,
          treeAction: 'forkBranch',
          payload: { nodeId: btn.dataset.node, branchLabel: label },
        });
        state.modal = null;
        state.book = res.book;
        renderApp();
        showToast(`🌿 已创建并切入平行分支「${label}」（总控会话已独立隔离）`);
      } else if (act === 'switch-branch') {
        const res = await callRpc('mutateOutlineTree', {
          bookId: state.book.id,
          treeAction: 'switchBranch',
          payload: { nodeId: btn.dataset.node },
        });
        state.book = res.book;
        renderApp();
        showToast('已切换激活副本分支并同步更新磁盘卷纲');
      } else if (act === 'jump-read-chap') {
        ev.stopPropagation();
        state.mainView = 'cockpit';
        await loadSelectedChapter(btn.dataset.chap);
      } else if (act === 'jump-outline') {
        state.modal = null;
        state.mainView = 'outlines';
        renderApp();
      } else if (act === 'toggle-reader-mode') {
        state.readerMode = state.readerMode === 'annotated' ? 'raw' : 'annotated';
        renderApp();
      } else if (act === 'edit-para') {
        state.editingParaIdx = Number(btn.dataset.idx);
        renderApp();
      } else if (act === 'cancel-para-edit') {
        state.editingParaIdx = -1;
        renderApp();
      } else if (act === 'commit-para-edit') {
        const idx = Number(btn.dataset.idx);
        const newPara = document.getElementById('inline-para-input')?.value?.trim() || '';
        const paras = (state.loadedManuscript?.gate?.rhythm?.paragraphs || []).map((p, i) => (i === idx ? newPara : p.text));
        const rebuilt = `# 第 ${state.selectedChapterId.replace(/\D+/g, '')} 章\n\n${paras.filter(Boolean).join('\n\n')}\n`;
        const res = await callRpc('saveAndArchiveChapter', {
          bookId: state.book.id,
          chapterId: state.selectedChapterId,
          content: rebuilt,
          trackUsed: 'inline_yellow_polish',
        });
        state.book = res.book;
        state.books = res.books;
        state.editingParaIdx = -1;
        await loadSelectedChapter(state.selectedChapterId);
        showToast('✨ 段落润色已保存并同步导出排版 TXT！');
      } else if (act === 'save-export-chap') {
        const rawEl = document.getElementById('raw-manuscript-editor');
        const content = rawEl ? rawEl.value : state.loadedManuscript?.content || '';
        const res = await callRpc('saveAndArchiveChapter', {
          bookId: state.book.id,
          chapterId: state.selectedChapterId,
          content,
          trackUsed: 'manual_workbench',
        });
        state.book = res.book;
        state.books = res.books;
        await loadSelectedChapter(state.selectedChapterId);
        showToast('💾 成稿已原子落盘并导出 TXT！');
      } else if (act === 'open-chap-plannotator' || act === 'inbox-plannotator') {
        const chap = btn.dataset.chap || state.selectedChapterId;
        const draftEl = btn.dataset.id ? document.getElementById(`inbox-draft-${btn.dataset.id}`) : null;
        const res = await callRpc('launchPlannotatorWorkshop', {
          mode: 'inbox_chapter',
          bookId: state.book.id,
          chapterId: chap,
          initialText: draftEl ? draftEl.value : state.loadedManuscript?.content || '',
        });
        showToast(`🖊️ 已在浏览器打开 Plannotator 中文精修页 (${res.proxyUrl})`);
      } else if (act === 'inbox-force-approve') {
        const draft = document.getElementById(`inbox-draft-${btn.dataset.id}`)?.value || '';
        const res = await callRpc('saveAndArchiveChapter', {
          bookId: state.book.id,
          chapterId: btn.dataset.chap,
          content: draft,
          trackUsed: 'inbox_manual_approve',
        });
        state.book = res.book;
        state.books = res.books;
        renderApp();
        showToast('已确认落盘并从异常收件箱销账！');
      } else if (act === 'resolve-proposal') {
        const txt = document.getElementById(`prop-txt-${btn.dataset.id}`)?.value || '';
        const res = await callRpc('resolveCardProposal', {
          bookId: state.book.id,
          proposalId: btn.dataset.id,
          decision: btn.dataset.dec,
          editedText: txt,
        });
        state.book = res.book;
        state.books = res.books;
        renderApp();
        showToast(btn.dataset.dec === 'approve' ? '✓ 已合入磁盘 cards/ 永久设定卡！' : '已驳回该提案');
      } else if (act === 'open-edit-temp-slot') {
        state.modal = {
          type: 'edit_temp_slot',
          key: btn.dataset.key || '',
          val: btn.dataset.val || '',
        };
        renderApp();
      } else if (act === 'submit-temp-slot') {
        const key = document.getElementById('modal-slot-key')?.value?.trim();
        const isClear = btn.dataset.clear === '1';
        const val = isClear ? '' : document.getElementById('modal-slot-val')?.value?.trim() || '';
        if (!key) return;
        const res = await callRpc('updateTempSlots', {
          bookId: state.book.id,
          patches: { [key]: val },
        });
        state.modal = null;
        state.book = res.book;
        renderApp();
        showToast(val ? `🏷️ 已更新状态晶片「${key}」` : `🗑️ 已清除状态晶片「${key}」`);
      } else if (act === 'clear-temp-slot') {
        const res = await callRpc('updateTempSlots', {
          bookId: state.book.id,
          patches: { [btn.dataset.key]: '' },
        });
        state.book = res.book;
        renderApp();
      } else if (act === 'send-compare') {
        const targetChap =
          state.book.trunkChapters.find((c) => c.queued && c.status !== 'completed')?.chapterId || state.selectedChapterId;
        const cmp = await callRpc('prepareAiStudioCompare', {
          bookId: state.book.id,
          chapterId: targetChap,
        });
        state.modal = { type: 'compare_ready', compare: cmp };
        renderApp();
      } else if (act === 'copy-compare-prompt') {
        const cmp = state.modal?.compare;
        if (cmp) {
          await navigator.clipboard?.writeText(`${cmp.systemInstructions}\n\n${cmp.userDynamicInput}`);
          showToast('📋 已复制完整指令包');
        }
      } else if (act === 'open-aistudio-url') {
        const url = btn.dataset.url;
        if (mcpApp && hostCaps?.openLinks) await mcpApp.openLink({ url });
        else window.open(url, '_blank');
      } else if (act === 'send-console-chat') {
        const inp = document.getElementById('console-chat-input');
        const msg = inp?.value?.trim() || '';
        if (!msg) return;
        state.consoleSending = true;
        state.consoleInput = '';
        renderApp();
        try {
          const res = await callRpc('sendBranchConsoleMessage', {
            bookId: state.book.id,
            branchId: state.book.outlineTree.currentConsoleBranchId,
            userMessage: msg,
          });
          state.book = res.book;
          showToast('已派发分支独立总控会话推演，回复完成后将自动回推气泡…');
        } finally {
          state.consoleSending = false;
          renderApp();
        }
      } else if (act === 'create-new-pool') {
        state.modal = { type: 'new_pool' };
        renderApp();
      } else if (act === 'submit-new-pool') {
        const name = document.getElementById('modal-pool-name')?.value?.trim();
        if (!name) return;
        const tags = document.getElementById('modal-pool-tags')?.value?.trim() || '';
        const res = await callRpc('upsertPool', { name, sceneTags: tags, slices: [] });
        state.modal = null;
        state.pools = res.pools;
        state.selectedPoolId = state.pools[state.pools.length - 1].id;
        renderApp();
        showToast(`🎵 已创建节奏样本池「${name}」`);
      } else if (act === 'launch-plannotator-slice') {
        const title = document.getElementById('slice-title-inp')?.value?.trim() || '2000字局部场景切片';
        const rawText = document.getElementById('slice-raw-inp')?.value?.trim() || '';
        if (rawText.length < 50) throw new Error('请先在文本框粘贴至少一段场景原文再唤起 Plannotator');
        state.sliceExtractorTitle = title;
        state.sliceExtractorText = rawText;
        const res = await callRpc('launchPlannotatorWorkshop', {
          mode: 'sample_slice',
          poolId: state.selectedPoolId,
          sliceTitle: title,
          initialText: rawText,
        });
        showToast(`🖊️ 已打开 Plannotator 样板合成窗口 (${res.proxyUrl})，点「通过」即自动入池！`, 5000);
      } else if (act === 'direct-save-slice') {
        const title = document.getElementById('slice-title-inp')?.value?.trim() || '局部场景切片';
        const rawText = document.getElementById('slice-raw-inp')?.value?.trim() || '';
        if (!rawText) throw new Error('切片内容不能为空');
        const pool = state.pools.find((p) => p.id === state.selectedPoolId);
        if (!pool) return;
        const nextSlices = [...(pool.slices || []).slice(0, 2), { title, content: rawText }];
        const res = await callRpc('upsertPool', { ...pool, slices: nextSlices });
        state.pools = res.pools;
        state.sliceExtractorText = '';
        renderApp();
        showToast('📥 局部切片已存入节奏池！');
      } else if (act === 'delete-slice') {
        const pool = state.pools.find((p) => p.id === state.selectedPoolId);
        if (!pool) return;
        const nextSlices = (pool.slices || []).filter((_, i) => i !== Number(btn.dataset.idx));
        const res = await callRpc('upsertPool', { ...pool, slices: nextSlices });
        state.pools = res.pools;
        renderApp();
      } else if (act === 'submit-new-book') {
        const snap = await callRpc('createBook', {
          bookId: document.getElementById('nb-id')?.value,
          title: document.getElementById('nb-title')?.value,
          boundSkillId: document.getElementById('nb-skill')?.value,
          targetWords: Number(document.getElementById('nb-words')?.value || 2500),
          genreTone: document.getElementById('nb-tone')?.value,
        });
        state.modal = null;
        ingestSnapshot(snap);
        renderApp();
        showToast('🎉 新书仓库初始化完成！');
      } else if (act === 'save-global-settings') {
        const snap = await callRpc('saveSettings', {
          aiStudioFreeProjectKeyword: document.getElementById('cfg-free-proj')?.value || '',
          aiStudioPaidProjectKeyword: document.getElementById('cfg-paid-proj')?.value || '',
          staggerLaunchMs: Number(document.getElementById('cfg-stagger')?.value || 2500),
          directLlmBaseUrl: document.getElementById('cfg-api-url')?.value || '',
          directLlmModel: document.getElementById('cfg-api-model')?.value || '',
          directLlmApiKey: document.getElementById('cfg-api-key')?.value || '',
        });
        state.modal = null;
        ingestSnapshot(snap);
        renderApp();
        showToast('已保存全局与轨道护栏配置');
      } else if (act === 'focus-canvas-chap') {
        const targetChap = btn.dataset.chap;
        if (state.canvasFocusedChapId !== targetChap) {
          state.canvasFocusedChapId = targetChap;
          // If user clicked directly inside an input/textarea/select, update focus styling IN-PLACE without destroying DOM focus!
          if (ev.target.closest('input, textarea, select')) {
            document.querySelectorAll('.chapter-sheet.is-focused').forEach((el) => el.classList.remove('is-focused'));
            btn.classList.add('is-focused');
            const badge = document.getElementById('crystal-target-badge');
            if (badge) badge.textContent = `装入 ➔ ${targetChap}`;
          } else {
            renderApp();
          }
        }
      } else if (act === 'set-crystal-filter') {
        state.crystalFilter = btn.dataset.filter || 'all';
        renderApp();
      } else if (act === 'toggle-equip-crystal') {
        const chap = state.book?.trunkChapters?.find((c) => c.chapterId === state.canvasFocusedChapId);
        if (!chap) return;
        const cid = btn.dataset.cid;
        const cur = new Set(chap.manualCardIds || []);
        if (cur.has(cid)) cur.delete(cid);
        else cur.add(cid);
        const res = await callRpc('mutateOutlineTree', {
          bookId: state.book.id,
          treeAction: 'updateNode',
          payload: { nodeId: chap.id, manualCardIds: [...cur], compileToDisk: false },
        });
        state.book = res.book;
        renderApp();
      } else if (act === 'canvas-add-custom-chip') {
        state.modal = { type: 'new_chip' };
        renderApp();
      } else if (act === 'submit-new-chip') {
        const name = document.getElementById('modal-chip-name')?.value?.trim();
        const snippet = document.getElementById('modal-chip-snippet')?.value?.trim();
        if (!name || !snippet) return;
        const curChips = [...(state.book.state?.canvasLayout?.customChips || [])];
        curChips.push({ id: `chip_${Date.now().toString(36)}`, name, snippet });
        const res = await callRpc('saveCanvasLayout', {
          bookId: state.book.id,
          patch: { customChips: curChips },
        });
        state.modal = null;
        state.book.state.canvasLayout = res.canvasLayout;
        renderApp();
        showToast('🏷️ 已凝结新环境便签签条（点击即可装入章节卡）');
      } else if (act === 'delete-custom-chip') {
        const cid = btn.dataset.cid;
        const curChips = (state.book.state?.canvasLayout?.customChips || []).filter((x) => x.id !== cid);
        const res = await callRpc('saveCanvasLayout', {
          bookId: state.book.id,
          patch: { customChips: curChips },
        });
        state.book.state.canvasLayout = res.canvasLayout;
        renderApp();
      } else if (act === 'canvas-reset-view') {
        const res = await callRpc('saveCanvasLayout', {
          bookId: state.book.id,
          patch: { panX: 12, panY: 64, zoom: 0.71 },
        });
        state.book.state.canvasLayout = res.canvasLayout;
        renderApp();
      } else if (act === 'canvas-auto-layout') {
        const freshPos = computeEditorialV3Positions(state.book);
        const res = await callRpc('saveCanvasLayout', {
          bookId: state.book.id,
          patch: { panX: 12, panY: 64, zoom: 0.71, resetPositions: true, positions: freshPos },
        });
        state.book.state.canvasLayout = res.canvasLayout;
        renderApp();
        showToast('✨ 已按案头画卷拓扑整理桌面');
      } else if (act === 'canvas-restore-wires') {
        const res = await callRpc('saveCanvasLayout', {
          bookId: state.book.id,
          patch: { severedWires: [] },
        });
        state.book.state.canvasLayout = res.canvasLayout;
        renderApp();
        showToast('🔗 已恢复默认拓扑连线');
      } else if (act === 'sever-canvas-wire') {
        ev.stopPropagation();
        const from = btn.dataset.from;
        const to = btn.dataset.to;
        const wireId = `${from}->${to}`;
        const curLayout = state.book.state?.canvasLayout || {};
        const nextSevered = [...new Set([...(curLayout.severedWires || []), wireId])];
        const nextCustom = (curLayout.customWires || []).filter((w) => `${w.from}->${w.to}` !== wireId);

        if (from.startsWith('chap_') && to === 'writer_pod') {
          const cid = from.replace(/^chap_/, '');
          const chapNode = state.book.trunkChapters.find((c) => c.chapterId === cid);
          if (chapNode?.queued) {
            const qRes = await callRpc('mutateOutlineTree', {
              bookId: state.book.id,
              treeAction: 'toggleQueue',
              payload: { nodeId: chapNode.id, queued: false },
            });
            state.book = qRes.book;
            state.books = qRes.books;
          }
        }

        const res = await callRpc('saveCanvasLayout', {
          bookId: state.book.id,
          patch: { severedWires: nextSevered, customWires: nextCustom },
        });
        state.book.state.canvasLayout = res.canvasLayout;
        renderApp();
        showToast('✂️ 已断开连接线（拖卡片右侧端口可重连）');
      } else if (act === 'set-vault-filter') {
        state.vaultFilter = btn.dataset.filter || 'all';
        renderApp();
      } else if (act === 'archive-chap-card' || act === 'canvas-unpin-chap') {
        ev.stopPropagation();
        const cid = btn.dataset.chap;
        const chapNode = state.book.trunkChapters.find((c) => c.chapterId === cid);
        if (chapNode?.queued) {
          const qRes = await callRpc('mutateOutlineTree', {
            bookId: state.book.id,
            treeAction: 'toggleQueue',
            payload: { nodeId: chapNode.id, queued: false },
          });
          state.book = qRes.book;
          state.books = qRes.books;
        }
        const curLayout = state.book.state?.canvasLayout || {};
        const pinned = (curLayout.pinnedChapterIds || []).filter((x) => x !== cid);
        const hidden = [...new Set([...(curLayout.hiddenChapterIds || []), cid])];
        const archived = [...new Set([cid, ...(curLayout.archivedChapterIds || [])])];
        if (state.canvasFocusedChapId === cid) state.canvasFocusedChapId = '';
        if (state.canvasChatCard?.chapterId === cid) state.canvasChatCard = null;
        state.vaultFilter = 'archived';
        const res = await callRpc('saveCanvasLayout', {
          bookId: state.book.id,
          patch: { pinnedChapterIds: pinned, hiddenChapterIds: hidden, archivedChapterIds: archived },
        });
        state.book.state.canvasLayout = res.canvasLayout;
        renderApp();
        showToast(`📦 已将 ${cid} 收入左侧章节收纳匣`);
      } else if (act === 'unarchive-chap-card' || act === 'canvas-pin-chap') {
        const cid = btn.dataset.chap || document.getElementById('canvas-pin-chap-sel')?.value;
        if (!cid) return;
        const curLayout = state.book.state?.canvasLayout || {};
        const pinned = [...new Set([...(curLayout.pinnedChapterIds || []), cid])];
        const hidden = (curLayout.hiddenChapterIds || []).filter((x) => x !== cid);
        const archived = (curLayout.archivedChapterIds || []).filter((x) => x !== cid);
        const res = await callRpc('saveCanvasLayout', {
          bookId: state.book.id,
          patch: { pinnedChapterIds: pinned, hiddenChapterIds: hidden, archivedChapterIds: archived },
        });
        state.book.state.canvasLayout = res.canvasLayout;
        state.canvasFocusedChapId = cid;
        state.mainView = 'canvas';
        renderApp();
        showToast(`🗺️ 已将 ${cid} 调回画布`);
      } else if (act === 'canvas-new-next-chap') {
        const arcs = collectActiveCanvasArcs(state.book.outlineTree);
        const targetArc =
          arcs.filter((e) => !String(e.arc.id).startsWith('arc_unindexed_disk')).pop()?.arc ||
          arcs[arcs.length - 1]?.arc ||
          state.book.outlineTree.root;
        const res = await callRpc('mutateOutlineTree', {
          bookId: state.book.id,
          treeAction: 'addChildNode',
          payload: { parentId: targetArc.id, kind: 'chapter' },
        });
        state.book = res.book;
        state.books = res.books;
        const newest = state.book.trunkChapters[state.book.trunkChapters.length - 1];
        if (newest) state.canvasFocusedChapId = newest.chapterId;
        // Recompute clean layout if chapter hasn't been positioned yet
        const freshPos = computeEditorialV3Positions(state.book);
        if (newest && !state.book.state?.canvasLayout?.positions?.[`chap_${newest.chapterId}`]) {
          const lRes = await callRpc('saveCanvasLayout', {
            bookId: state.book.id,
            patch: { positions: { ...freshPos, ...(state.book.state?.canvasLayout?.positions || {}), [`chap_${newest.chapterId}`]: freshPos[`chap_${newest.chapterId}`] } },
          });
          state.book.state.canvasLayout = lRes.canvasLayout;
        }
        renderApp();
        showToast(`📋 已在画布生成新章节稿纸 ${newest?.chapterId || ''}`);
      } else if (act === 'open-card-chat') {
        ev.stopPropagation();
        state.canvasChatCard = {
          sessionKey: btn.dataset.session,
          title: btn.dataset.title || btn.dataset.session,
          kind: btn.dataset.kind || 'branch',
          chapterId: btn.dataset.chap || '',
          nodeId: btn.dataset.node || '',
        };
        if (btn.dataset.chap) state.canvasFocusedChapId = btn.dataset.chap;
        renderApp();
      } else if (act === 'close-card-chat') {
        state.canvasChatCard = null;
        renderApp();
      } else if (act === 'fill-quick-card-prompt') {
        const inp = document.getElementById('canvas-card-chat-input');
        if (inp) {
          inp.value = btn.dataset.prompt || '';
          inp.focus();
        }
      } else if (act === 'send-card-chat') {
        const card = state.canvasChatCard;
        const inp = document.getElementById('canvas-card-chat-input');
        const modelSel = document.getElementById('canvas-chat-model-sel');
        const msg = inp?.value?.trim() || '';
        if (!card || !msg) return;
        if (modelSel?.value) state.canvasChatModelSlug = modelSel.value;
        state.consoleSending = true;
        state.consoleInput = '';
        renderApp();
        try {
          const res = await callRpc('sendBranchConsoleMessage', {
            bookId: state.book.id,
            branchId: card.sessionKey,
            cardMeta: { title: card.title, kind: card.kind, chapterId: card.chapterId },
            userMessage: msg,
            modelSlug: state.canvasChatModelSlug,
          });
          state.book = res.book;
          showToast('💬 已向卡片伴随会话发送推演请求，回复将自动推回本卡抽屉…');
        } finally {
          state.consoleSending = false;
          renderApp();
        }
      } else if (act === 'apply-reply-steps-to-card') {
        const card = state.canvasChatCard;
        const sess = state.book?.outlineTree?.activeBranchSessions?.[card?.sessionKey];
        const msg = sess?.messages?.[Number(btn.dataset.msgIdx)];
        if (!msg) return;
        const steps = parseFourStepsFromReplyText(msg.content);
        const chapNode =
          state.book.trunkChapters.find((c) => c.id === btn.dataset.node) ||
          state.book.trunkChapters.find((c) => c.chapterId === btn.dataset.chap);
        if (!chapNode) throw new Error('未找到对应章节节点');
        const patch = { nodeId: chapNode.id };
        for (const k of ['qi', 'cheng', 'zhuan', 'he']) {
          if (steps[k]) patch[k] = steps[k];
        }
        const res = await callRpc('mutateOutlineTree', {
          bookId: state.book.id,
          treeAction: 'updateNode',
          payload: patch,
        });
        state.book = res.book;
        state.books = res.books;
        renderApp();
        showToast(`⚡ 已将四步细纲写入 ${chapNode.chapterId} 稿纸并同步卷纲！`);
      }
    } catch (err) {
      showToast(`⚠️ ${err.message}`);
    }
  });

  root.addEventListener('change', async (ev) => {
    const el = ev.target;
    const act = el.dataset?.act;
    if (!act) return;

    try {
      if (act === 'change-book-cfg') {
        const snap = await callRpc('patchBookConfig', {
          bookId: state.book.id,
          patch: { [el.dataset.field]: el.value },
        });
        ingestSnapshot(snap);
        renderApp();
        showToast('已更新书籍配置');
      } else if (act === 'select-manuscript-chap') {
        await loadSelectedChapter(el.value);
      } else if (act === 'select-pool') {
        state.selectedPoolId = el.value;
        renderApp();
      } else if (act === 'edit-node-field') {
        const res = await callRpc('mutateOutlineTree', {
          bookId: state.book.id,
          treeAction: 'updateNode',
          payload: {
            nodeId: el.dataset.node,
            [el.dataset.field]: el.type === 'number' ? Number(el.value) : el.value,
          },
        });
        state.book = res.book;
        state.books = res.books;
      }
    } catch (err) {
      showToast(`⚠️ ${err.message}`);
    }
  });

  root.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (state.modal) {
        state.modal = null;
        renderApp();
        return;
      }
      if (state.canvasChatCard) {
        state.canvasChatCard = null;
        renderApp();
        return;
      }
    }
    if (ev.key === 'Enter' && state.modal && ev.target.tagName !== 'TEXTAREA') {
      const submitBtn = document.querySelector(
        '.modal-box [data-act="submit-fork-branch"], .modal-box [data-act="submit-new-pool"], .modal-box [data-act="submit-new-chip"], .modal-box [data-act="submit-temp-slot"]:not([data-clear])'
      );
      if (submitBtn) {
        ev.preventDefault();
        submitBtn.click();
        return;
      }
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
      if (ev.target?.id === 'canvas-card-chat-input') {
        ev.preventDefault();
        document.querySelector('[data-act="send-card-chat"]')?.click();
      } else if (ev.target?.id === 'console-chat-input') {
        ev.preventDefault();
        document.querySelector('[data-act="send-console-chat"]')?.click();
      }
    }
  });

  // Infinite Canvas Pan, Wheel Zoom & Card Dragging
  let dragCtx = null;
  let layoutSaveTimer = null;

  function queueSaveCanvasLayout(patch) {
    if (!state.book) return;
    const bookId = state.book.id;
    state.book.state.canvasLayout = state.book.state.canvasLayout || {
      panX: 28,
      panY: 24,
      zoom: 0.92,
      positions: {},
      pinnedChapterIds: [],
      customChips: [],
    };
    const cur = state.book.state.canvasLayout;
    if (typeof patch.panX === 'number') cur.panX = patch.panX;
    if (typeof patch.panY === 'number') cur.panY = patch.panY;
    if (typeof patch.zoom === 'number') cur.zoom = patch.zoom;
    if (patch.positions) cur.positions = { ...(cur.positions || {}), ...patch.positions };

    if (layoutSaveTimer) clearTimeout(layoutSaveTimer);
    layoutSaveTimer = setTimeout(() => {
      void callRpc('saveCanvasLayout', { bookId, patch: cur }).catch(() => {});
    }, 420);
  }

  root.addEventListener('input', (ev) => {
    if (ev.target?.id === 'vault-search-inp') {
      state.vaultSearch = ev.target.value || '';
      const listEl = document.getElementById('vault-chip-list');
      if (listEl && state.book) {
        listEl.innerHTML = renderVaultChipsInnerHtml(state.book);
      }
    }
  });

  root.addEventListener('dragstart', (ev) => {
    const chip = ev.target.closest('[data-drag-chap]');
    if (!chip) return;
    ev.dataTransfer.setData('text/inkloom-chap', chip.dataset.dragChap);
    ev.dataTransfer.effectAllowed = 'move';
  });

  root.addEventListener('dragover', (ev) => {
    const viewport = ev.target.closest('#inkloom-canvas-viewport');
    if (!viewport) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'move';
    viewport.classList.add('is-drop-hover');
  });

  root.addEventListener('dragleave', (ev) => {
    const viewport = ev.target.closest('#inkloom-canvas-viewport');
    if (viewport && !viewport.contains(ev.relatedTarget)) {
      viewport.classList.remove('is-drop-hover');
    }
  });

  root.addEventListener('drop', async (ev) => {
    const viewport = ev.target.closest('#inkloom-canvas-viewport');
    if (!viewport || !state.book) return;
    viewport.classList.remove('is-drop-hover');
    const cid = ev.dataTransfer?.getData('text/inkloom-chap');
    if (!cid) return;
    ev.preventDefault();

    const layout = state.book.state?.canvasLayout || { panX: 28, panY: 24, zoom: 0.92, positions: {} };
    const zoom = layout.zoom || 0.92;
    const rect = viewport.getBoundingClientRect();
    const worldX = Math.round((ev.clientX - rect.left - (layout.panX ?? 28)) / zoom - 150);
    const worldY = Math.round((ev.clientY - rect.top - (layout.panY ?? 24)) / zoom - 35);

    const pinned = [...new Set([...(layout.pinnedChapterIds || []), cid])];
    const hidden = (layout.hiddenChapterIds || []).filter((x) => x !== cid);
    const archived = (layout.archivedChapterIds || []).filter((x) => x !== cid);
    const positions = { ...(layout.positions || {}), [`chap_${cid}`]: { x: worldX, y: worldY } };

    const res = await callRpc('saveCanvasLayout', {
      bookId: state.book.id,
      patch: { pinnedChapterIds: pinned, hiddenChapterIds: hidden, archivedChapterIds: archived, positions },
    });
    state.book.state.canvasLayout = res.canvasLayout;
    state.canvasFocusedChapId = cid;
    renderApp();
    showToast(`🗺️ 已将 ${cid} 拖回画布落位`);
  });

  root.addEventListener('pointerdown', (ev) => {
    const viewport = ev.target.closest('#inkloom-canvas-viewport');
    if (!viewport || !state.book) return;

    const rightPort = ev.target.closest('.cnode-port.right');
    if (rightPort && ev.button === 0) {
      const fromCard = rightPort.closest('.canvas-node[data-node-key]');
      const svg = document.getElementById('inkloom-canvas-svg');
      if (fromCard && svg) {
        ev.preventDefault();
        ev.stopPropagation();
        const layout = state.book.state?.canvasLayout || { panX: 28, panY: 24, zoom: 0.92 };
        const x1 = (parseFloat(fromCard.style.left) || 0) + (fromCard.offsetWidth || 248);
        const y1 = (parseFloat(fromCard.style.top) || 0) + (rightPort.offsetTop + 5);
        const draftPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        draftPath.setAttribute('class', 'cwire-draft');
        draftPath.setAttribute('d', cubicWirePath(x1, y1, x1 + 10, y1));
        svg.appendChild(draftPath);
        dragCtx = {
          mode: 'wire',
          pointerId: ev.pointerId,
          viewport,
          fromKey: fromCard.dataset.nodeKey,
          x1,
          y1,
          draftPath,
          panX: layout.panX ?? 28,
          panY: layout.panY ?? 24,
          zoom: layout.zoom || 0.92,
        };
        return;
      }
    }

    const interactiveEl = ev.target.closest(
      'button, input, textarea, select, .canvas-chat-drawer, .canvas-hud-top, .crystal-chip, .state-chip-tag, .todo-note-item, .foreshadow-label, [data-act]'
    );
    if (interactiveEl && interactiveEl.dataset?.act !== 'focus-canvas-chap') {
      return;
    }

    const header = ev.target.closest('.chap-sheet-head, .plinth-head, .crystal-strip-head, .todo-note-head');
    const cardEl = header ? header.closest('.canvas-node[data-node-key]') : null;
    const layout = state.book.state?.canvasLayout || { panX: 28, panY: 24, zoom: 0.92, positions: {} };

    if (cardEl && ev.button === 0) {
      ev.preventDefault();
      cardEl.setPointerCapture?.(ev.pointerId);
      dragCtx = {
        mode: 'node',
        pointerId: ev.pointerId,
        cardEl,
        nodeKey: cardEl.dataset.nodeKey,
        startClientX: ev.clientX,
        startClientY: ev.clientY,
        origX: parseFloat(cardEl.style.left) || 0,
        origY: parseFloat(cardEl.style.top) || 0,
        zoom: layout.zoom || 0.92,
      };
      return;
    }

    if (ev.button === 0 || ev.button === 1) {
      if (ev.target.closest('.canvas-node') && ev.button === 0) return;
      ev.preventDefault();
      viewport.classList.add('is-panning');
      viewport.setPointerCapture?.(ev.pointerId);
      dragCtx = {
        mode: 'pan',
        pointerId: ev.pointerId,
        viewport,
        startClientX: ev.clientX,
        startClientY: ev.clientY,
        origPanX: layout.panX ?? 28,
        origPanY: layout.panY ?? 24,
        zoom: layout.zoom || 0.92,
      };
    }
  });

  root.addEventListener('pointermove', (ev) => {
    if (!dragCtx || ev.pointerId !== dragCtx.pointerId) return;
    if (dragCtx.mode === 'wire') {
      const rect = dragCtx.viewport.getBoundingClientRect();
      const wx = Math.round((ev.clientX - rect.left - dragCtx.panX) / dragCtx.zoom);
      const wy = Math.round((ev.clientY - rect.top - dragCtx.panY) / dragCtx.zoom);
      dragCtx.draftPath?.setAttribute('d', cubicWirePath(dragCtx.x1, dragCtx.y1, wx, wy));
      return;
    }
    if (dragCtx.mode === 'node') {
      const nx = Math.round(dragCtx.origX + (ev.clientX - dragCtx.startClientX) / dragCtx.zoom);
      const ny = Math.round(dragCtx.origY + (ev.clientY - dragCtx.startClientY) / dragCtx.zoom);
      dragCtx.cardEl.style.left = `${nx}px`;
      dragCtx.cardEl.style.top = `${ny}px`;
      dragCtx.lastX = nx;
      dragCtx.lastY = ny;
      refreshCanvasWiresInDom();

      if (dragCtx.nodeKey.startsWith('chap_')) {
        const vaultEl = document.getElementById('sidebar-card-vault');
        const railRect = document.querySelector('.left-rail')?.getBoundingClientRect();
        const overSidebar = Boolean(railRect && ev.clientX <= railRect.right);
        dragCtx.overArchiveVault = overSidebar;
        if (vaultEl) vaultEl.classList.toggle('is-archive-drop-target', overSidebar);
      }
    } else if (dragCtx.mode === 'pan') {
      const px = Math.round(dragCtx.origPanX + (ev.clientX - dragCtx.startClientX));
      const py = Math.round(dragCtx.origPanY + (ev.clientY - dragCtx.startClientY));
      const world = document.getElementById('inkloom-canvas-world');
      if (world) {
        world.style.transform = `translate3d(${px}px, ${py}px, 0) scale(${dragCtx.zoom})`;
      }
      syncViewportGrid(dragCtx.viewport, px, py, dragCtx.zoom);
      dragCtx.lastPanX = px;
      dragCtx.lastPanY = py;
    }
  });

  const finishDrag = async (ev) => {
    if (!dragCtx || (ev && ev.pointerId !== undefined && ev.pointerId !== dragCtx.pointerId)) return;
    const ctx = dragCtx;
    dragCtx = null;
    document.getElementById('sidebar-card-vault')?.classList.remove('is-archive-drop-target');

    if (ctx.mode === 'wire') {
      ctx.draftPath?.remove();
      const targetEl = ev ? document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.canvas-node[data-node-key]') : null;
      const toKey = targetEl?.dataset?.nodeKey;
      if (toKey && toKey !== ctx.fromKey && state.book) {
        const wireId = `${ctx.fromKey}->${toKey}`;
        const curLayout = state.book.state?.canvasLayout || {};
        const nextSevered = (curLayout.severedWires || []).filter((x) => x !== wireId);
        const nextCustom = [...(curLayout.customWires || []), { from: ctx.fromKey, to: toKey }];

        if (ctx.fromKey.startsWith('chap_') && toKey === 'writer_pod') {
          const cid = ctx.fromKey.replace(/^chap_/, '');
          const chapNode = state.book.trunkChapters.find((c) => c.chapterId === cid);
          if (chapNode && chapNode.status !== 'completed' && !chapNode.queued) {
            const qRes = await callRpc('mutateOutlineTree', {
              bookId: state.book.id,
              treeAction: 'toggleQueue',
              payload: { nodeId: chapNode.id, queued: true },
            });
            state.book = qRes.book;
            state.books = qRes.books;
          }
        }

        const res = await callRpc('saveCanvasLayout', {
          bookId: state.book.id,
          patch: { severedWires: nextSevered, customWires: nextCustom },
        });
        state.book.state.canvasLayout = res.canvasLayout;
        renderApp();
        showToast('🔗 已建立连接线');
      }
      return;
    }

    if (ctx.mode === 'node' && ctx.overArchiveVault && ctx.nodeKey.startsWith('chap_') && state.book) {
      const cid = ctx.nodeKey.replace(/^chap_/, '');
      const chapNode = state.book.trunkChapters.find((c) => c.chapterId === cid);
      if (chapNode?.queued) {
        const qRes = await callRpc('mutateOutlineTree', {
          bookId: state.book.id,
          treeAction: 'toggleQueue',
          payload: { nodeId: chapNode.id, queued: false },
        });
        state.book = qRes.book;
        state.books = qRes.books;
      }
      const curLayout = state.book.state?.canvasLayout || {};
      const pinned = (curLayout.pinnedChapterIds || []).filter((x) => x !== cid);
      const hidden = [...new Set([...(curLayout.hiddenChapterIds || []), cid])];
      const archived = [...new Set([cid, ...(curLayout.archivedChapterIds || [])])];
      state.vaultFilter = 'archived';
      const res = await callRpc('saveCanvasLayout', {
        bookId: state.book.id,
        patch: { pinnedChapterIds: pinned, hiddenChapterIds: hidden, archivedChapterIds: archived },
      });
      state.book.state.canvasLayout = res.canvasLayout;
      renderApp();
      showToast(`📦 已将 ${cid} 拖入章节收纳匣`);
      return;
    }

    if (ctx.mode === 'node' && typeof ctx.lastX === 'number') {
      queueSaveCanvasLayout({ positions: { [ctx.nodeKey]: { x: ctx.lastX, y: ctx.lastY } } });
    } else if (ctx.mode === 'pan' && typeof ctx.lastPanX === 'number') {
      ctx.viewport?.classList.remove('is-panning');
      queueSaveCanvasLayout({ panX: ctx.lastPanX, panY: ctx.lastPanY });
    } else {
      ctx.viewport?.classList.remove('is-panning');
    }
  };
  root.addEventListener('pointerup', finishDrag);
  root.addEventListener('pointercancel', finishDrag);

  root.addEventListener(
    'wheel',
    (ev) => {
      const viewport = ev.target.closest('#inkloom-canvas-viewport');
      if (!viewport || !state.book) return;
      if (ev.target.closest('textarea, select, .chat-stream, .canvas-chat-drawer')) {
        return;
      }
      ev.preventDefault();
      const layout = state.book.state?.canvasLayout || { panX: 28, panY: 24, zoom: 0.92 };
      const oldZoom = layout.zoom || 0.92;
      const factor = ev.deltaY < 0 ? 1.08 : 0.925;
      const newZoom = Math.max(0.42, Math.min(1.65, Number((oldZoom * factor).toFixed(3))));
      if (newZoom === oldZoom) return;

      const rect = viewport.getBoundingClientRect();
      const cx = ev.clientX - rect.left;
      const cy = ev.clientY - rect.top;
      const worldX = (cx - (layout.panX ?? 28)) / oldZoom;
      const worldY = (cy - (layout.panY ?? 24)) / oldZoom;
      const newPanX = Math.round(cx - worldX * newZoom);
      const newPanY = Math.round(cy - worldY * newZoom);

      const world = document.getElementById('inkloom-canvas-world');
      if (world) {
        world.style.transform = `translate3d(${newPanX}px, ${newPanY}px, 0) scale(${newZoom})`;
      }
      syncViewportGrid(viewport, newPanX, newPanY, newZoom);
      const badge = document.getElementById('canvas-zoom-badge');
      if (badge) badge.textContent = `🔍 ${Math.round(newZoom * 100)}%`;
      queueSaveCanvasLayout({ panX: newPanX, panY: newPanY, zoom: newZoom });
    },
    { passive: false }
  );
}

/* ==================== BOOTSTRAP ==================== */

async function bootstrapApp() {
  const params = new URLSearchParams(window.location.search);
  const urlTheme = params.get('theme');
  if (VALID_THEMES.has(urlTheme)) {
    state.themeExplicitlySet = true;
    applyThemeToDom(urlTheme);
  } else {
    applyThemeToDom('xuan');
  }

  attachGlobalListeners();

  if (!BOOT.isHttpServed && !BOOT.apiBase) {
    try {
      const app = new App({ name: 'InkLoom Studio', version: '2.2.0' }, {});
      app.ontoolresult = (res) => {
        if (res?.structuredContent) {
          ingestSnapshot(res.structuredContent);
          renderApp();
        }
      };
      app.onhostcontextchanged = (ctx) => {
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
      };
      await Promise.race([
        app.connect(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('standalone')), 900)),
      ]);
      mcpApp = app;
      hostCaps = app.getHostCapabilities() || {};
      const ctx = app.getHostContext();
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    } catch {
      mcpApp = null;
    }
  }

  try {
    const initialBook = params.get('book') || BOOT.activeBookId || '';
    const viewParam = params.get('view') || BOOT.viewMode || '';
    if (viewParam === 'canvas' || viewParam === 'outlines' || viewParam === 'cockpit') state.mainView = viewParam;

    const snap = await callRpc('bootstrap', { bookId: initialBook });
    ingestSnapshot(snap);
    renderApp();
    if (state.selectedChapterId) {
      await loadSelectedChapter(state.selectedChapterId);
    }
    startRealtimeSync();
  } catch (err) {
    const root = document.getElementById('app');
    if (root) {
      root.innerHTML = `<div class="boot-loading"><div class="text-danger" style="font-weight:700;">连接墨枢守护进程失败：${esc(
        err.message
      )}</div></div>`;
    }
  }
}

void bootstrapApp();
