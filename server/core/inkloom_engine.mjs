import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  AsyncMutex,
  EventHub,
  KeyedMutex,
  assertSafeSubPath,
  atomicWriteFile,
  atomicWriteJson,
  readJsonSafe,
  resolveDefaultWorkspaceRoot,
  resolveInkloomDataDir,
  sha256Text,
  sleep,
} from './paths_and_locks.mjs';
import {
  analyzeChapterRhythm,
  evaluateTwoTierHardGate,
  sanitizeGeneratedProse,
} from './gate_and_sanitizer.mjs';
import {
  buildInitialOutlineTree,
  compileActiveTrunkToMarkdown,
  findChapterNode,
  findNodeById,
  findPredecessorCompletedChapter,
  forkArcBranch,
  formatChapId,
  getActiveTrunkChapters,
  parseChapNum,
  switchActiveBranch,
} from './outline_tree.mjs';
import {
  BUILTIN_RHYTHM_POOLS,
  BUILTIN_WRITING_SKILLS,
  PlannotatorWorkshopManager,
} from './plannotator_workshop.mjs';
import {
  AntigravityHostBridge,
  MODEL_REGISTRY,
  extractAssistantReplyFromTranscript,
  resolveModelSpec,
} from './host_bridge.mjs';
import {
  TrackBBridgeHub,
  assembleWriterPromptPackage,
  executeHandoverProducerCall,
  loadBookCardsV2,
  mergeAndBoundTempSlots,
  scanBookLibraryHealth,
  upsertPendingStagingCards,
} from './producer_and_router.mjs';
import { runDirectLlmGeneration } from '../llm_runner.mjs';

function sanitizeFileTitle(str) {
  return String(str || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^《|》$/g, '')
    .trim()
    .slice(0, 48);
}

export class InkLoomEngine {
  constructor({
    pluginRoot,
    workspaceRoot = '',
    dataDir = '',
    skipHostGlobalWrite = false,
    mockWriterFn = null,
    mockProducerFn = null,
  }) {
    this.pluginRoot = path.resolve(pluginRoot);
    this.workspaceRoot = resolveDefaultWorkspaceRoot(workspaceRoot);
    this.novelsRoot = path.join(this.workspaceRoot, 'novels');
    this.dataDir = resolveInkloomDataDir(dataDir);
    this.booksDataDir = path.join(this.dataDir, 'books_v2');
    this.backupsDir = path.join(this.dataDir, 'backups');
    this.skipHostGlobalWrite = skipHostGlobalWrite;

    // Strict non-nested short-critical-section locks (globalMutex -> bookMutex)
    this.globalMutex = new AsyncMutex();
    this.bookMutex = new KeyedMutex();

    // Long-running per-book job leases (decoupled from bookMutex to prevent self-deadlocks!)
    this.activeJobs = new Map(); // bookId -> activeJob descriptor

    this.eventHub = new EventHub({ maxSize: 600 });
    this.workshop = new PlannotatorWorkshopManager({ dataDir: this.dataDir, eventHub: this.eventHub });
    this.hostBridge = new AntigravityHostBridge({
      pluginRoot: this.pluginRoot,
      workspaceRoot: this.workspaceRoot,
    });
    this.trackBHub = new TrackBBridgeHub({ eventHub: this.eventHub });

    // Optional hooks for deterministic automated test suites
    this.mockWriterFn = mockWriterFn;
    this.mockProducerFn = mockProducerFn;
    this.initialized = false;
  }

  async init() {
    if (this.initialized) return;
    await fs.mkdir(this.booksDataDir, { recursive: true });
    await fs.mkdir(this.backupsDir, { recursive: true });
    await fs.mkdir(this.novelsRoot, { recursive: true });
    await this.workshop.ensureSeeded();
    await this.hostBridge.init({ skipGlobalWrite: this.skipHostGlobalWrite }).catch(() => {});
    this.initialized = true;
  }

  /* ==================== GLOBAL SETTINGS ==================== */

  getSettingsPath() {
    return path.join(this.dataDir, 'settings_v2.json');
  }

  async getGlobalSettings() {
    await this.init();
    const defaults = {
      uiFocusBookId: '',
      uiTheme: 'xuan', // 'xuan' | 'lamp' | 'minimal' | 'journal'
      defaultProducerMode: 'track_a_flash', // 'track_a_flash' | 'local_fast' | 'direct_api'
      staggerLaunchMs: 2500,
      autoSilencePlannotatorOnBatch: true,
      aiStudioFreeProjectKeyword: '',
      aiStudioPaidProjectKeyword: '',
      allowPaidTrackBOverride: false,
      directLlmProvider: 'openai_compat',
      directLlmBaseUrl: 'https://api.deepseek.com',
      directLlmApiKey: '',
      directLlmModel: 'deepseek-chat',
      customTxtExportRoot: '',
    };
    const saved = await readJsonSafe(this.getSettingsPath(), null);
    if (!saved) {
      // Check legacy v1 settings.json once for seamless migration
      const legacy = await readJsonSafe(path.join(this.dataDir, 'settings.json'), {});
      return {
        ...defaults,
        uiFocusBookId: legacy?.activeBookId || '',
        directLlmProvider: legacy?.llmProvider || defaults.directLlmProvider,
        directLlmBaseUrl: legacy?.llmBaseUrl || defaults.directLlmBaseUrl,
        directLlmApiKey: legacy?.llmApiKey || '',
        directLlmModel: legacy?.llmModel || defaults.directLlmModel,
        customTxtExportRoot: legacy?.customTxtExportRoot || '',
      };
    }
    return { ...defaults, ...saved };
  }

  async saveGlobalSettings(patch = {}) {
    await this.init();
    return this.globalMutex.runExclusive(async () => {
      const cur = await this.getGlobalSettings();
      const next = { ...cur, ...patch };
      if (patch.directLlmApiKey === '••••••••') {
        next.directLlmApiKey = cur.directLlmApiKey;
      }
      await atomicWriteJson(this.getSettingsPath(), next);
      return this.sanitizeSettings(next);
    });
  }

  sanitizeSettings(s) {
    return {
      ...s,
      hasDirectApiKey: Boolean(s.directLlmApiKey),
      directLlmApiKey: undefined,
      directLlmApiKeyMasked: s.directLlmApiKey ? '••••••••' : '',
    };
  }

  /* ==================== BOOK DISCOVERY & STATE ==================== */

  getBookDir(bookId) {
    return assertSafeSubPath(this.novelsRoot, bookId);
  }

  getBookStateDir(bookId) {
    return assertSafeSubPath(this.booksDataDir, bookId);
  }

  getBookStatePath(bookId) {
    return path.join(this.getBookStateDir(bookId), 'state.json');
  }

  getBookTreePath(bookId) {
    return path.join(this.getBookStateDir(bookId), 'outline_tree.json');
  }

  getTxtExportDir(bookId, globalSettings = {}) {
    if (globalSettings.customTxtExportRoot && String(globalSettings.customTxtExportRoot).trim()) {
      return path.resolve(String(globalSettings.customTxtExportRoot).trim(), bookId);
    }
    return path.join(this.novelsRoot, `${bookId}_TXT导出`);
  }

  async listDiskChapterIds(bookId) {
    const chapDir = path.join(this.getBookDir(bookId), 'chapters');
    if (!existsSync(chapDir)) return [];
    const files = await fs.readdir(chapDir).catch(() => []);
    return files
      .filter((f) => /^ch_\d+\.md$/i.test(f) && !f.startsWith('.') && !f.endsWith('.tmp'))
      .sort()
      .map((f) => f.replace(/\.md$/i, '').toLowerCase());
  }

  async listBooks() {
    await this.init();
    const entries = await fs.readdir(this.novelsRoot, { withFileTypes: true }).catch(() => []);
    const books = [];

    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name.endsWith('_TXT导出')) continue;
      const bookId = ent.name;
      const bookDir = path.join(this.novelsRoot, bookId);
      const masterPath = path.join(bookDir, 'outlines', 'MASTER.md');
      const chapDir = path.join(bookDir, 'chapters');
      if (!existsSync(masterPath) && !existsSync(chapDir)) continue;

      const diskChapIds = await this.listDiskChapterIds(bookId);
      const state = await readJsonSafe(this.getBookStatePath(bookId), null);
      const tree = await readJsonSafe(this.getBookTreePath(bookId), null);

      let title = tree?.bookTitle || state?.bookTitle || bookId;
      if (title === bookId && existsSync(masterPath)) {
        const rawM = await fs.readFile(masterPath, 'utf8').catch(() => '');
        const m = rawM.match(/^#\s+(.+?)(?:\s*\(`|$)/m);
        if (m) title = m[1].replace(/全书总纲/g, '').trim();
      }

      const activeJob = this.activeJobs.get(bookId) || null;
      const queuedChaps = tree ? getActiveTrunkChapters(tree).filter((c) => c.queued && c.status !== 'completed') : [];
      const unresolvedInbox = (state?.inboxItems || []).filter((i) => !i.resolved).length;
      const pendingProposals = (state?.pendingStagingCards || []).filter((p) => p.status === 'pending').length;

      books.push({
        id: bookId,
        title,
        chapterCount: diskChapIds.length,
        latestChapter: diskChapIds[diskChapIds.length - 1] || '无',
        boundSkillId: state?.boundSkillId || BUILTIN_WRITING_SKILLS[0].id,
        preferredTrack: state?.preferredTrack || 'track_a',
        writerModelSlug: state?.writerModelSlug || 'gemini-4-argon',
        queueRunning: Boolean(activeJob),
        activeJob: activeJob
          ? {
              jobId: activeJob.jobId,
              chapterId: activeJob.chapterId,
              phase: activeJob.phase,
              track: activeJob.track,
              attempt: activeJob.attempt,
              startedAt: activeJob.startedAt,
            }
          : null,
        queuedCount: queuedChaps.length,
        unresolvedInboxCount: unresolvedInbox,
        pendingProposalCount: pendingProposals,
      });
    }
    return books;
  }

  /**
   * Creates a brand-new novel repository under `novels/<bookId>/` adhering strictly to the 3-folder Markdown rule,
   * and binds its one-time independent Writing Skill!
   */
  async createNewBook({ bookId, title, boundSkillId, genreTone, writerModelSlug = 'gemini-4-argon', targetWords = 4800 }) {
    await this.init();
    const cleanId = String(bookId || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_');
    if (!cleanId) throw new Error('书籍目录 ID 仅限小写字母、数字与下划线');

    return this.bookMutex.runExclusive(cleanId, async () => {
      const bookDir = this.getBookDir(cleanId);
      await fs.mkdir(path.join(bookDir, 'chapters'), { recursive: true });
      await fs.mkdir(path.join(bookDir, 'outlines'), { recursive: true });
      await fs.mkdir(path.join(bookDir, 'cards', '主角团档案'), { recursive: true });

      const cleanTitle = String(title || cleanId).replace(/^《|》$/g, '').trim();
      const masterPath = path.join(bookDir, 'outlines', 'MASTER.md');
      if (!existsSync(masterPath)) {
        await atomicWriteFile(
          masterPath,
          [
            `# 《${cleanTitle}》全书总纲 (\`outlines/MASTER.md\`)`,
            '',
            '> 仅窗口 A 读取与维护，严禁发给窗口 B。',
            '',
            '## 一、 核心定调（3 句需求校准，仅供窗口 A 自检）',
            `- **故事味道**：${genreTone || '强代入感高密度商业叙事，拒绝空洞说教与脸谱化工具人'}`,
            '- **破局手感**：靠信息差与硬实力推进，每轮高潮后自然带出下一阶段具体矛盾',
            '- **当前主线**：第 01 卷开篇立基与首轮破局',
            '',
            '## 二、 主线脉络与分卷进度',
            '- **第 01 卷 · 开篇起势**：详见 `outlines/vol_01.md`',
            '',
            '## 三、 未爆暗线（防撞线清单 · 严禁漏底给窗口 B）',
            '- **核心底牌伏笔**：暂未揭晓的世界观深层真相，未获大纲授权严禁提前点破。',
            '',
          ].join('\n')
        );
      }

      const volPath = path.join(bookDir, 'outlines', 'vol_01.md');
      if (!existsSync(volPath)) {
        await atomicWriteFile(
          volPath,
          [
            `# 第 01 卷 · 开篇起势 (\`outlines/vol_01.md\`)`,
            '',
            '> 仅窗口 A 全读与维护（严禁发给窗口 B）。',
            '',
            '---',
            '',
            '## 第一幕 · 破局立身',
            '',
            '### ch_0001：《开篇首章》',
            '- **起**：（待填入首章起势画面）',
            '- **承**：（待填入矛盾铺垫）',
            '- **转**：（待填入首轮冲突转折）',
            '- **合**：（待填入章末悬念钩子）',
            '',
          ].join('\n')
        );
      }

      for (const [cardName, header] of [
        ['机制设定.md', '# 核心机制与规则设定（`cards/机制设定.md`）\n\n'],
        ['势力速查.md', '# 势力与地图盘口速查（`cards/势力速查.md`）\n\n'],
        ['人物关系.md', '# 人物关系与信息差账本（`cards/人物关系.md`）\n\n'],
        ['配角速查.md', '# 配角与龙套速查（`cards/配角速查.md`）\n\n- **已亡/伏诛备案**：暂无。\n'],
      ]) {
        const cp = path.join(bookDir, 'cards', cardName);
        if (!existsSync(cp)) await atomicWriteFile(cp, header);
      }

      await fs.mkdir(this.getBookStateDir(cleanId), { recursive: true });
      await atomicWriteJson(this.getBookStatePath(cleanId), {
        schemaVersion: 2,
        bookId: cleanId,
        bookTitle: cleanTitle,
        boundSkillId: boundSkillId || BUILTIN_WRITING_SKILLS[0].id,
        preferredTrack: 'track_a',
        writerModelSlug: resolveModelSpec(writerModelSlug).slug,
        producerMode: 'track_a_flash',
        targetWordsDefault: Number(targetWords) || 4800,
        maxGateRerolls: 2,
        autoExportTxt: true,
        lastRefluxedChapterId: '',
        lastRefluxedSha256: '',
        tempSlots: {},
        pendingStagingCards: [],
        approvedWritingPlans: {},
        inboxItems: [],
        chapterHistoryMeta: {},
        lastProducerReport: null,
      });

      return cleanId;
    });
  }

  /**
   * Loads (or seamlessly initializes from disk) full v2.2 state & outline tree for `bookId`.
   */
  async loadBookBundle(bookIdInput) {
    await this.init();
    const books = await this.listBooks();
    const settings = await this.getGlobalSettings();
    const bookId =
      bookIdInput && books.some((b) => b.id === bookIdInput)
        ? bookIdInput
        : settings.uiFocusBookId && books.some((b) => b.id === settings.uiFocusBookId)
        ? settings.uiFocusBookId
        : books[0]?.id;

    if (!bookId) throw new Error('novels/ 目录下暂无书籍项目');

    return this.bookMutex.runExclusive(bookId, async () => {
      return this.#loadBookUnlocked(bookId, settings);
    });
  }

  async #loadBookUnlocked(bookId, globalSettings = null) {
    const settings = globalSettings || (await this.getGlobalSettings());
    const bookDir = this.getBookDir(bookId);
    await fs.mkdir(this.getBookStateDir(bookId), { recursive: true });

    const diskChapIds = await this.listDiskChapterIds(bookId);
    const diskSet = new Set(diskChapIds);
    const cardsData = await loadBookCardsV2(bookDir);

    let state = await readJsonSafe(this.getBookStatePath(bookId), null);
    if (!state) {
      // Seed initial tempSlots from protagonist cards' existing `diskTempState` on first v2 load!
      const seededTempSlots = {};
      for (const c of cardsData.cards) {
        if (c.type === 'protagonist' && c.diskTempState) {
          seededTempSlots[c.name] = c.diskTempState.slice(0, 60);
        }
      }
      state = {
        schemaVersion: 2,
        bookId,
        bookTitle: bookId,
        boundSkillId: BUILTIN_WRITING_SKILLS[0].id,
        preferredTrack: 'track_a',
        writerModelSlug: 'gemini-4-argon',
        producerMode: settings.defaultProducerMode || 'track_a_flash',
        targetWordsDefault: 4800,
        maxGateRerolls: 2,
        autoExportTxt: true,
        lastRefluxedChapterId: diskChapIds[diskChapIds.length - 1] || '',
        lastRefluxedSha256: '',
        tempSlots: mergeAndBoundTempSlots({}, seededTempSlots),
        pendingStagingCards: [],
        approvedWritingPlans: {},
        inboxItems: [],
        chapterHistoryMeta: {},
        lastProducerReport: null,
        canvasLayout: {
          panX: 36,
          panY: 32,
          zoom: 0.88,
          positions: {},
          pinnedChapterIds: [],
          customChips: [],
        },
      };
      // Compute initial lastRefluxedSha256 for the latest existing disk chapter so existing chapters aren't needlessly re-refluxed unless unrefluxed
      if (state.lastRefluxedChapterId) {
        const lastRaw = await fs
          .readFile(path.join(bookDir, 'chapters', `${state.lastRefluxedChapterId}.md`), 'utf8')
          .catch(() => '');
        state.lastRefluxedSha256 = lastRaw ? sha256Text(lastRaw) : '';
      }
      await atomicWriteJson(this.getBookStatePath(bookId), state);
    }

    // Ensure `canvasLayout` exists & seamlessly inherit customChips / cardChats from legacy v1 `books/<bookId>.inkloom.json` once!
    if (!state.canvasLayout || typeof state.canvasLayout !== 'object') {
      state.canvasLayout = {
        panX: 36,
        panY: 32,
        zoom: 0.88,
        positions: {},
        pinnedChapterIds: [],
        customChips: [],
      };
      const legacyV1Path = path.join(this.dataDir, 'books', `${bookId}.inkloom.json`);
      const legacyV1 = await readJsonSafe(legacyV1Path, null);
      if (legacyV1 && Array.isArray(legacyV1.customChips) && legacyV1.customChips.length) {
        state.canvasLayout.customChips = legacyV1.customChips.map((ch) => ({
          id: ch.id || `chip_${randomUUID().slice(0, 6)}`,
          name: ch.name || '随手凝晶便签',
          snippet: ch.snippet || ch.desc || '',
        }));
      }
      await atomicWriteJson(this.getBookStatePath(bookId), state);
    }

    let tree = await readJsonSafe(this.getBookTreePath(bookId), null);
    if (!tree || (tree.schemaVersion || 0) < 2) {
      const outlinesDir = path.join(bookDir, 'outlines');
      const masterRaw = await fs.readFile(path.join(outlinesDir, 'MASTER.md'), 'utf8').catch(() => '');
      const volFiles = (await fs.readdir(outlinesDir).catch(() => []))
        .filter((f) => /^vol_\d+\.md$/i.test(f))
        .sort();
      const volFilesMap = {};
      for (const vf of volFiles) {
        volFilesMap[vf] = await fs.readFile(path.join(outlinesDir, vf), 'utf8').catch(() => '');
      }
      tree = buildInitialOutlineTree({
        bookId,
        masterRaw,
        volFilesMap,
        diskChapIds,
        targetWordsDefault: state.targetWordsDefault || 4800,
      });
      state.bookTitle = tree.bookTitle || state.bookTitle;
      await atomicWriteJson(this.getBookTreePath(bookId), tree);
      await atomicWriteJson(this.getBookStatePath(bookId), state);
    } else {
      // Sync completion status with disk chapters
      let mutated = false;
      const syncNode = (n) => {
        if (n.kind === 'chapter' && n.chapterId) {
          if (diskSet.has(n.chapterId) && n.status !== 'completed') {
            n.status = 'completed';
            n.queued = false;
            mutated = true;
          } else if (!diskSet.has(n.chapterId) && n.status === 'completed') {
            n.status = n.qi || n.cheng || n.zhuan || n.he ? 'expanded' : 'suspended';
            mutated = true;
          }
        }
        for (const ch of n.children || []) syncNode(ch);
      };
      syncNode(tree.root);
      if (mutated) {
        await atomicWriteJson(this.getBookTreePath(bookId), tree);
      }
    }

    const trunkChapters = getActiveTrunkChapters(tree);
    const activeJob = this.activeJobs.get(bookId) || null;
    const health = await scanBookLibraryHealth({ bookDir, outlineTree: tree, cardsData });

    return {
      id: bookId,
      title: tree.bookTitle || state.bookTitle || bookId,
      txtExportDir: this.getTxtExportDir(bookId, settings),
      state,
      outlineTree: tree,
      trunkChapters,
      diskChapIds,
      cards: cardsData.cards,
      deceasedNames: cardsData.deceasedNames,
      activeJob,
      health,
    };
  }

  /* ==================== FINE-GRAINED PATCH RPCs (NO FULL SIDECAR OVERWRITE!) ==================== */

  async patchBookConfig(bookId, patch = {}) {
    await this.init();
    return this.bookMutex.runExclusive(bookId, async () => {
      const bundle = await this.#loadBookUnlocked(bookId);
      const allowed = [
        'boundSkillId',
        'preferredTrack',
        'writerModelSlug',
        'producerMode',
        'targetWordsDefault',
        'maxGateRerolls',
        'autoExportTxt',
      ];
      for (const k of allowed) {
        if (patch[k] !== undefined) {
          bundle.state[k] = k === 'writerModelSlug' ? resolveModelSpec(patch[k]).slug : patch[k];
        }
      }
      await atomicWriteJson(this.getBookStatePath(bookId), bundle.state);
      return await this.#loadBookUnlocked(bookId);
    });
  }

  async syncActiveTrunkToDiskMarkdown(bookId, tree) {
    const bookDir = this.getBookDir(bookId);
    const outlinesDir = path.join(bookDir, 'outlines');
    await fs.mkdir(outlinesDir, { recursive: true });
    const compiled = compileActiveTrunkToMarkdown(tree);
    await atomicWriteFile(path.join(outlinesDir, 'MASTER.md'), compiled.masterMd, 'utf8');
    for (const [volFile, volMd] of Object.entries(compiled.volumesMap)) {
      await atomicWriteFile(assertSafeSubPath(outlinesDir, volFile), volMd, 'utf8');
    }
  }

  async mutateOutlineTree(bookId, action, payload = {}) {
    await this.init();
    return this.bookMutex.runExclusive(bookId, async () => {
      const bundle = await this.#loadBookUnlocked(bookId);
      const tree = bundle.outlineTree;

      if (action === 'updateNode') {
        const found = findNodeById(tree.root, payload.nodeId);
        if (!found) throw new Error(`未找到大纲节点: ${payload.nodeId}`);
        const n = found.node;
        for (const k of ['title', 'summary', 'qi', 'cheng', 'zhuan', 'he', 'extraNotes', 'rhythmPoolId', 'collapsed', 'status']) {
          if (payload[k] !== undefined) n[k] = payload[k];
        }
        if (Array.isArray(payload.manualCardIds)) {
          n.manualCardIds = [...new Set(payload.manualCardIds.map((x) => String(x)))];
        }
        if (payload.targetWords !== undefined) n.targetWords = Math.max(1500, Number(payload.targetWords) || 4800);
        if (n.kind === 'chapter' && (n.qi || n.cheng || n.zhuan || n.he) && n.status === 'suspended') {
          n.status = 'expanded';
        }
      } else if (action === 'addChildNode') {
        const found = findNodeById(tree.root, payload.parentId || 'root');
        if (!found) throw new Error('未找到父级大纲节点');
        const parent = found.node;
        const kind = payload.kind || (parent.kind === 'root' ? 'volume' : parent.kind === 'volume' ? 'major_arc' : 'chapter');

        if (kind === 'chapter') {
          const allTrunk = getActiveTrunkChapters(tree);
          const maxNum = Math.max(
            bundle.diskChapIds.reduce((m, c) => Math.max(m, parseChapNum(c)), 0),
            allTrunk.reduce((m, c) => Math.max(m, parseChapNum(c.chapterId)), 0)
          );
          const cid = payload.chapterId || formatChapId(maxNum + 1);
          parent.children = parent.children || [];
          parent.children.push({
            id: `node_${cid}_${randomUUID().slice(0, 4)}`,
            kind: 'chapter',
            chapterId: cid,
            title: payload.title || `第 ${parseChapNum(cid)} 章`,
            summary: payload.summary || '',
            qi: payload.qi || '',
            cheng: payload.cheng || '',
            zhuan: payload.zhuan || '',
            he: payload.he || '',
            extraNotes: '',
            targetWords: Number(payload.targetWords || bundle.state.targetWordsDefault || 4800),
            rhythmPoolId: payload.rhythmPoolId || '',
            status: payload.qi ? 'expanded' : 'suspended',
            queued: Boolean(payload.queued),
            collapsed: false,
            children: [],
          });
        } else if (kind === 'volume') {
          const volCount = (tree.root.children || []).filter((c) => c.kind === 'volume').length + 1;
          const volFile = payload.volFile || `vol_${String(volCount).padStart(2, '0')}.md`;
          parent.children.push({
            id: `vol_${Date.now().toString(36)}`,
            kind: 'volume',
            volFile,
            title: payload.title || `第 ${String(volCount).padStart(2, '0')} 卷 · 待定卷名`,
            headerNotes: [],
            summary: payload.summary || '（远期悬置分卷概念占位）',
            status: payload.status || 'suspended',
            collapsed: false,
            children: [],
          });
        } else {
          const bgId = `bg_${Date.now().toString(36)}`;
          const brId = `br_${randomUUID().slice(0, 8)}`;
          parent.children = parent.children || [];
          parent.children.push({
            id: `${kind}_${Date.now().toString(36)}`,
            kind,
            title: payload.title || '新建剧情副本幕',
            summary: payload.summary || '（1~2句阶段目标占位，写到此处再展开单章）',
            branchGroupId: bgId,
            branchId: brId,
            branchLabel: '方案 A',
            isActiveBranch: true,
            status: payload.status || 'suspended',
            collapsed: false,
            children: [],
          });
        }
      } else if (action === 'deleteNode') {
        const found = findNodeById(tree.root, payload.nodeId);
        if (!found || !found.parent) throw new Error('根节点不可删除');
        found.parent.children = found.parent.children.filter((c) => c.id !== payload.nodeId);
      } else if (action === 'forkBranch') {
        forkArcBranch(tree, payload.nodeId, payload.branchLabel || '');
      } else if (action === 'switchBranch') {
        switchActiveBranch(tree, payload.nodeId);
      } else if (action === 'toggleQueue') {
        const found = payload.nodeId ? findNodeById(tree.root, payload.nodeId)?.node : findChapterNode(tree, payload.chapterId);
        if (!found || found.kind !== 'chapter') throw new Error('未找到目标章节节点');
        if (found.status === 'completed') throw new Error('该章已成稿归档，如需重写请先在异常收件箱或成稿舱解锁');
        found.queued = payload.queued !== undefined ? Boolean(payload.queued) : !found.queued;
      } else if (action === 'updateTonesAndSecrets') {
        if (Array.isArray(payload.tones)) tree.tones = payload.tones;
        if (Array.isArray(payload.secrets)) tree.secrets = payload.secrets;
      } else {
        throw new Error(`未知大纲树操作: ${action}`);
      }

      await atomicWriteJson(this.getBookTreePath(bookId), tree);
      if (payload.compileToDisk !== false) {
        await this.syncActiveTrunkToDiskMarkdown(bookId, tree);
      }
      this.eventHub.emit('book_updated', { bookId });
      return await this.#loadBookUnlocked(bookId);
    });
  }

  async saveCanvasLayout(bookId, patch = {}) {
    await this.init();
    return this.bookMutex.runExclusive(bookId, async () => {
      const bundle = await this.#loadBookUnlocked(bookId);
      const cur = bundle.state.canvasLayout || {
        panX: 36,
        panY: 32,
        zoom: 0.88,
        positions: {},
        pinnedChapterIds: [],
        customChips: [],
      };
      if (typeof patch.panX === 'number') cur.panX = Math.round(patch.panX);
      if (typeof patch.panY === 'number') cur.panY = Math.round(patch.panY);
      if (typeof patch.zoom === 'number') cur.zoom = Math.max(0.35, Math.min(1.8, Number(patch.zoom.toFixed(3))));
      if (patch.positions && typeof patch.positions === 'object') {
        cur.positions = { ...(cur.positions || {}), ...patch.positions };
      }
      if (patch.resetPositions) {
        cur.positions = {};
      }
      if (Array.isArray(patch.pinnedChapterIds)) {
        cur.pinnedChapterIds = [...new Set(patch.pinnedChapterIds.map((x) => String(x)))];
      }
      if (Array.isArray(patch.hiddenChapterIds)) {
        cur.hiddenChapterIds = [...new Set(patch.hiddenChapterIds.map((x) => String(x)))];
      }
      if (Array.isArray(patch.archivedChapterIds)) {
        cur.archivedChapterIds = [...new Set(patch.archivedChapterIds.map((x) => String(x)))];
      }
      if (Array.isArray(patch.severedWires)) {
        cur.severedWires = [...new Set(patch.severedWires.map((x) => String(x)))];
      }
      if (Array.isArray(patch.customWires)) {
        const seenW = new Set();
        cur.customWires = patch.customWires
          .filter((w) => w && w.from && w.to && w.from !== w.to)
          .filter((w) => {
            const k = `${w.from}->${w.to}`;
            if (seenW.has(k)) return false;
            seenW.add(k);
            return true;
          })
          .slice(0, 80);
      }
      if (Array.isArray(patch.customChips)) {
        cur.customChips = patch.customChips.slice(0, 30);
      }
      if (Array.isArray(patch.collapsedChapterIds)) {
        cur.collapsedChapterIds = [...new Set(patch.collapsedChapterIds.map((x) => String(x)))];
      }
      if (typeof patch.layoutVersion === 'number') {
        cur.layoutVersion = patch.layoutVersion;
      }
      bundle.state.canvasLayout = cur;
      await atomicWriteJson(this.getBookStatePath(bookId), bundle.state);
      return cur;
    });
  }

  /* ==================== TEMP SLOTS & STAGING CARD PROPOSALS ==================== */

  async updateTempSlots(bookId, patches = {}) {
    await this.init();
    return this.bookMutex.runExclusive(bookId, async () => {
      const bundle = await this.#loadBookUnlocked(bookId);
      bundle.state.tempSlots = mergeAndBoundTempSlots(bundle.state.tempSlots, patches);
      await atomicWriteJson(this.getBookStatePath(bookId), bundle.state);
      this.eventHub.emit('book_updated', { bookId });
      return await this.#loadBookUnlocked(bookId);
    });
  }

  async resolveCardProposal(bookId, { proposalId, decision = 'approve', editedText = '' }) {
    await this.init();
    return this.bookMutex.runExclusive(bookId, async () => {
      const bundle = await this.#loadBookUnlocked(bookId);
      const item = (bundle.state.pendingStagingCards || []).find((p) => p.id === proposalId);
      if (!item) throw new Error('未找到对应设定提案');

      if (decision === 'approve') {
        const finalText = String(editedText || item.proposalText || '').trim().slice(0, 80);
        const cardsDir = path.join(this.getBookDir(bookId), 'cards');
        await fs.mkdir(cardsDir, { recursive: true });

        if (item.targetFile.includes('已亡') || item.targetFile.includes('伏诛')) {
          const supPath = path.join(cardsDir, '配角速查.md');
          const raw = existsSync(supPath) ? await fs.readFile(supPath, 'utf8') : '# 配角与龙套速查（`cards/配角速查.md`）\n\n';
          if (raw.includes('**已亡/伏诛备案**')) {
            const updated = raw.replace(
              /(-\s+\*\*已亡\/伏诛备案\*\*\s*[：:]\s*[^\r\n]*)/,
              (m) => `${m.replace(/[。.\s]+$/, '')}；**${item.entityName}**（${finalText}）。`
            );
            await atomicWriteFile(supPath, updated, 'utf8');
          } else {
            await atomicWriteFile(supPath, `${raw.trimEnd()}\n- **已亡/伏诛备案**：**${item.entityName}**（${finalText}）。\n`, 'utf8');
          }
        } else {
          const safeFile = ['机制设定.md', '势力速查.md', '人物关系.md', '配角速查.md'].includes(item.targetFile)
            ? item.targetFile
            : '配角速查.md';
          const targetPath = assertSafeSubPath(cardsDir, safeFile);
          const raw = existsSync(targetPath) ? await fs.readFile(targetPath, 'utf8') : `# ${safeFile}\n\n`;
          await atomicWriteFile(targetPath, `${raw.trimEnd()}\n- **${item.entityName}**：${finalText}\n`, 'utf8');
        }
        item.status = 'merged';
      } else {
        item.status = 'rejected';
      }

      item.resolvedAt = new Date().toISOString();
      await atomicWriteJson(this.getBookStatePath(bookId), bundle.state);
      this.eventHub.emit('book_updated', { bookId });
      return await this.#loadBookUnlocked(bookId);
    });
  }

  /* ==================== BOOK HEALTH & STUB QUARANTINE ==================== */

  async quarantineStubChapters(bookId) {
    await this.init();
    return this.bookMutex.runExclusive(bookId, async () => {
      const bundle = await this.#loadBookUnlocked(bookId);
      const quarantined = [];
      const bkDir = path.join(this.backupsDir, bookId);
      await fs.mkdir(bkDir, { recursive: true });

      for (const stub of bundle.health.stubChapters || []) {
        const src = assertSafeSubPath(path.join(this.getBookDir(bookId), 'chapters'), stub.fileName);
        if (existsSync(src)) {
          const dst = path.join(bkDir, `${stub.fileName}.${Date.now()}.stub.bak`);
          // Use copyFile + unlink instead of rename because novels/ (D:\) and plugin_data/backups/ (C:\) span across drives!
          await fs.copyFile(src, dst);
          await fs.unlink(src);
          quarantined.push({ chapterId: stub.chapterId, backupPath: dst });
        }
      }

      // Re-sync outline tree & clean any v1 regex garbage in vol_XX.md
      await this.syncActiveTrunkToDiskMarkdown(bookId, bundle.outlineTree);
      const refreshed = await this.#loadBookUnlocked(bookId);
      return { quarantined, book: refreshed };
    });
  }

  /* ==================== CHAPTER READ / ARCHIVE / TXT EXPORT ==================== */

  async readChapterManuscript(bookId, chapterId) {
    await this.init();
    const cid = String(chapterId || '').toLowerCase();
    const mdPath = assertSafeSubPath(path.join(this.getBookDir(bookId), 'chapters'), `${cid}.md`);
    if (!existsSync(mdPath)) {
      return { exists: false, chapterId: cid, content: '', gate: null };
    }
    const raw = await fs.readFile(mdPath, 'utf8');
    const bundle = await this.loadBookBundle(bookId);
    const pred = findPredecessorCompletedChapter(bundle.outlineTree, cid, new Set(bundle.diskChapIds));
    const prevRaw = pred
      ? await fs.readFile(path.join(this.getBookDir(bookId), 'chapters', `${pred.chapterId}.md`), 'utf8').catch(() => '')
      : '';
    const chapNode = findChapterNode(bundle.outlineTree, cid);
    const gate = evaluateTwoTierHardGate(raw, {
      targetWords: chapNode?.targetWords || bundle.state.targetWordsDefault || 4800,
      prevChapterText: prevRaw,
      isFirstChapter: !pred,
    });
    return {
      exists: true,
      chapterId: cid,
      content: raw,
      predecessorChapterId: pred?.chapterId || '',
      gate,
    };
  }

  async saveAndArchiveChapter(
    bookId,
    {
      chapterId,
      title = '',
      content,
      trackUsed = 'manual',
      modelUsed = '',
      gateReport = null,
      exportTxt = true,
      resolveInbox = true,
    }
  ) {
    await this.init();
    const settings = await this.getGlobalSettings();

    return this.bookMutex.runExclusive(bookId, async () => {
      const bundle = await this.#loadBookUnlocked(bookId, settings);
      const cid = String(chapterId || '').toLowerCase();
      if (!/^ch_\d+$/i.test(cid)) throw new Error(`非法章节号: ${chapterId}`);

      const sanitized = sanitizeGeneratedProse(content);
      if (!sanitized.cleanText) throw new Error('正文内容为空，无法落盘归档');

      const chapNode = findChapterNode(bundle.outlineTree, cid);
      const cleanTitle = String(title || chapNode?.title || `第 ${parseChapNum(cid)} 章`)
        .replace(/^《|》$/g, '')
        .trim();

      const hasHeading = /^#\s+/.test(sanitized.cleanText);
      const finalMd = hasHeading
        ? `${sanitized.cleanText}\n`
        : `# 第${parseChapNum(cid)}章 ${cleanTitle.replace(/^第\s*\d+\s*章\s*/, '')}\n\n${sanitized.cleanText}\n`;

      const mdPath = assertSafeSubPath(path.join(this.getBookDir(bookId), 'chapters'), `${cid}.md`);
      await atomicWriteFile(mdPath, finalMd, 'utf8');

      let txtPath = '';
      if (exportTxt) {
        const txtDir = this.getTxtExportDir(bookId, settings);
        await fs.mkdir(txtDir, { recursive: true });
        const numPadded = String(parseChapNum(cid)).padStart(4, '0');
        const safeT = sanitizeFileTitle(cleanTitle);
        txtPath = path.join(txtDir, `第${numPadded}章_${safeT}.txt`);
        const bodyNoHead = sanitized.cleanText.replace(/^#\s+[^\r\n]+\r?\n+/, '').trim();
        const indentedTxt = bodyNoHead
          .split(/\r?\n+/)
          .map((p) => p.replace(/^[\u3000\s]+/, '').trim())
          .filter(Boolean)
          .map((p) => `　　${p}`)
          .join('\r\n\r\n');
        await atomicWriteFile(txtPath, `第${parseChapNum(cid)}章 ${cleanTitle.replace(/^第\s*\d+\s*章\s*/, '')}\r\n\r\n${indentedTxt}\r\n`, 'utf8');
      }

      if (chapNode) {
        chapNode.status = 'completed';
        chapNode.queued = false;
        if (title) chapNode.title = cleanTitle;
        await atomicWriteJson(this.getBookTreePath(bookId), bundle.outlineTree);
      }

      const gate = gateReport || evaluateTwoTierHardGate(finalMd, { targetWords: chapNode?.targetWords || 4800, isFirstChapter: true });
      bundle.state.chapterHistoryMeta = bundle.state.chapterHistoryMeta || {};
      bundle.state.chapterHistoryMeta[cid] = {
        words: gate.rhythm.netChars,
        iqr: gate.rhythm.iqr,
        tier: gate.tier,
        yellowWarnings: gate.yellowWarnings || [],
        trackUsed,
        modelUsed,
        txtPath,
        archivedAt: new Date().toISOString(),
      };

      if (resolveInbox && Array.isArray(bundle.state.inboxItems)) {
        for (const item of bundle.state.inboxItems) {
          if (item.chapterId === cid && !item.resolved) {
            item.resolved = true;
            item.resolvedAt = new Date().toISOString();
          }
        }
      }

      await atomicWriteJson(this.getBookStatePath(bookId), bundle.state);
      this.eventHub.emit('chapter_archived', {
        bookId,
        chapterId: cid,
        words: gate.rhythm.netChars,
        iqr: gate.rhythm.iqr,
        tier: gate.tier,
        txtPath,
      });

      return await this.#loadBookUnlocked(bookId, settings);
    });
  }

  /* ==================== EXTERNAL MCP / TRACK B CALLBACK HANDLERS ==================== */

  async handleExternalDraftCallback({ bookId, chapterId, jobId = '', title = '', content }) {
    if (!bookId || !chapterId) {
      throw new Error('安全拦截：多书并发模式下 bookId 与 chapterId 为必填参数，严禁省略！');
    }
    const active = this.activeJobs.get(bookId);
    if (active && active.chapterId === chapterId && (!jobId || active.jobId === jobId)) {
      active.externalDeliveredContent = String(content || '');
      active.externalDeliveredTitle = String(title || '');
      return { acceptedByActiveJob: true, jobId: active.jobId };
    }
    // Direct writeback (e.g. from Track B AI Studio Compare 1-click writeback or interactive chat!)
    const updatedBook = await this.saveAndArchiveChapter(bookId, {
      chapterId,
      title,
      content,
      trackUsed: 'callback_writeback',
    });
    return { acceptedByActiveJob: false, archivedDirectly: true, book: updatedBook };
  }

  async handleExternalAbortCallback({ bookId, chapterId, jobId = '', reason = '' }) {
    if (!bookId || !chapterId) {
      throw new Error('bookId 与 chapterId 为必填参数');
    }
    const active = this.activeJobs.get(bookId);
    if (active && active.chapterId === chapterId && (!jobId || active.jobId === jobId)) {
      active.externalAbortReason = String(reason || '写手调用报缺停笔');
      return { ok: true, jobId: active.jobId };
    }
    await this.#pushInboxItem(bookId, {
      chapterId,
      title: chapterId,
      reasonType: 'writer_aborted',
      issues: [String(reason || '写手主动报缺停笔')],
      draftContent: '',
    });
    return { ok: true, routedToInbox: true };
  }

  async #pushInboxItem(bookId, { chapterId, title, reasonType, issues = [], draftContent = '', gateReport = null }) {
    return this.bookMutex.runExclusive(bookId, async () => {
      const bundle = await this.#loadBookUnlocked(bookId);
      bundle.state.inboxItems = bundle.state.inboxItems || [];
      const item = {
        id: `inb_${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`,
        chapterId,
        title: title || chapterId,
        reasonType,
        issues,
        draftContent,
        gateSummary: gateReport
          ? {
              netChars: gateReport.rhythm.netChars,
              iqr: gateReport.rhythm.iqr,
              paraCount: gateReport.rhythm.paraCount,
              opening20GramOverlap: gateReport.opening20GramOverlap,
            }
          : null,
        resolved: false,
        createdAt: new Date().toISOString(),
      };
      bundle.state.inboxItems.unshift(item);
      await atomicWriteJson(this.getBookStatePath(bookId), bundle.state);
      this.eventHub.emit('inbox_item_added', { bookId, item });
      return item;
    });
  }

  /* ==================== MULTI-BOOK CONCURRENT QUEUE & SINGLE-BOOK SERIAL RELAY ==================== */

  async startBookQueue(bookId, { singleStep = false } = {}) {
    await this.init();
    if (this.activeJobs.has(bookId)) {
      return { alreadyRunning: true, activeJob: this.activeJobs.get(bookId) };
    }

    const settings = await this.getGlobalSettings();
    if (settings.autoSilencePlannotatorOnBatch) {
      await this.workshop.setNovelPlannotatorSilent(true).catch(() => {});
    }

    const lease = {
      jobId: `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
      bookId,
      chapterId: '',
      phase: 'starting',
      track: 'track_a',
      attempt: 1,
      stopRequested: false,
      singleStep: Boolean(singleStep),
      startedAt: new Date().toISOString(),
    };
    this.activeJobs.set(bookId, lease);
    this.eventHub.emit('queue_started', { bookId, jobId: lease.jobId });

    // Run serial relay loop asynchronously WITHOUT holding bookMutex!
    const loopPromise = this.#runBookSerialRelayLoop(bookId, lease).finally(() => {
      if (this.activeJobs.get(bookId) === lease) {
        this.activeJobs.delete(bookId);
      }
      this.eventHub.emit('queue_stopped', { bookId, jobId: lease.jobId });
    });
    lease.promise = loopPromise;

    return { started: true, jobId: lease.jobId };
  }

  pauseBookQueue(bookId) {
    const lease = this.activeJobs.get(bookId);
    if (!lease) return { paused: false, message: '当前书籍队列未在运行' };
    lease.stopRequested = true;
    this.eventHub.emit('queue_pause_requested', { bookId, jobId: lease.jobId });
    return { paused: true, jobId: lease.jobId };
  }

  /**
   * Starts all books that have queued chapters in staggered parallel (`staggerLaunchMs` between books)!
   */
  async startAllBooksConcurrent() {
    const books = await this.listBooks();
    const settings = await this.getGlobalSettings();
    const targetBooks = books.filter((b) => b.queuedCount > 0 && !b.queueRunning);
    const launched = [];

    for (let i = 0; i < targetBooks.length; i++) {
      if (i > 0 && settings.staggerLaunchMs > 0) {
        await sleep(Math.min(5000, settings.staggerLaunchMs));
      }
      const res = await this.startBookQueue(targetBooks[i].id);
      launched.push({ bookId: targetBooks[i].id, ...res });
    }
    return { launched };
  }

  async #runBookSerialRelayLoop(bookId, lease) {
    while (!lease.stopRequested) {
      // Step 1: Fast <15ms read snapshot to pick next queued chapter on Active Trunk
      const snapshot = await this.bookMutex.runExclusive(bookId, async () => {
        const settings = await this.getGlobalSettings();
        const bundle = await this.#loadBookUnlocked(bookId, settings);
        const nextChap = bundle.trunkChapters.find((c) => c.queued && c.status !== 'completed');
        if (!nextChap) return null;
        const pred = findPredecessorCompletedChapter(bundle.outlineTree, nextChap.chapterId, new Set(bundle.diskChapIds));
        return { settings, bundle, nextChap, pred };
      });

      if (!snapshot) break;
      const { settings, bundle, nextChap, pred } = snapshot;

      lease.chapterId = nextChap.chapterId;
      lease.jobId = `job_${nextChap.chapterId}_${randomUUID().slice(0, 6)}`;
      lease.phase = 'producing';
      lease.attempt = 1;
      lease.externalDeliveredContent = null;
      lease.externalAbortReason = null;
      this.eventHub.emit('job_phase', { bookId, chapterId: nextChap.chapterId, phase: 'producing', jobId: lease.jobId });

      // Read predecessor prose outside mutex
      const prevChapterProse = pred
        ? await fs.readFile(path.join(this.getBookDir(bookId), 'chapters', `${pred.chapterId}.md`), 'utf8').catch(() => '')
        : '';
      const prevSha = prevChapterProse ? sha256Text(prevChapterProse) : '';
      const needRefluxPrev = Boolean(
        pred &&
          prevChapterProse &&
          (bundle.state.lastRefluxedChapterId !== pred.chapterId || bundle.state.lastRefluxedSha256 !== prevSha)
      );

      const outlineSig = sha256Text(
        JSON.stringify([nextChap.title, nextChap.qi, nextChap.cheng, nextChap.zhuan, nextChap.he, nextChap.rhythmPoolId])
      );
      const cachedPlan = bundle.state.approvedWritingPlans?.[nextChap.chapterId];
      const skills = await this.workshop.listSkills();
      const pools = await this.workshop.listPools();
      const cardsData = await loadBookCardsV2(this.getBookDir(bookId));

      let activePlan = null;
      if (!needRefluxPrev && cachedPlan && cachedPlan.outlineSha256 === outlineSig) {
        activePlan = cachedPlan;
      } else {
        try {
          const producerResult = this.mockProducerFn
            ? await this.mockProducerFn({
                bookId,
                needRefluxPrev,
                prevChapterId: pred?.chapterId || '',
                prevChapterText: prevChapterProse,
                nextChapterNode: nextChap,
                cardsData,
                pendingStagingCards: bundle.state.pendingStagingCards,
                pools,
              })
            : await executeHandoverProducerCall({
                mode: bundle.state.producerMode || settings.defaultProducerMode || 'track_a_flash',
                hostBridge: this.hostBridge,
                directLlmConfig: {
                  provider: settings.directLlmProvider,
                  baseUrl: settings.directLlmBaseUrl,
                  apiKey: settings.directLlmApiKey,
                  model: settings.directLlmModel,
                },
                needRefluxPrev,
                prevChapterId: pred?.chapterId || '',
                prevChapterText: prevChapterProse,
                nextChapterNode: nextChap,
                cardsData,
                pendingStagingCards: bundle.state.pendingStagingCards,
                pools,
              });

          // TRANSACTION 1 (Immediate Idempotent Reflux Commit BEFORE checking nextChapPrecheck!)
          await this.bookMutex.runExclusive(bookId, async () => {
            const fresh = await this.#loadBookUnlocked(bookId, settings);
            if (needRefluxPrev && pred) {
              fresh.state.tempSlots = mergeAndBoundTempSlots(fresh.state.tempSlots, producerResult.tempSlotPatches);
              fresh.state.pendingStagingCards = upsertPendingStagingCards(
                fresh.state.pendingStagingCards,
                producerResult.cardProposals,
                pred.chapterId
              );
              fresh.state.lastRefluxedChapterId = pred.chapterId;
              fresh.state.lastRefluxedSha256 = prevSha;
            }
            fresh.state.lastProducerReport = {
              at: new Date().toISOString(),
              chapterId: nextChap.chapterId,
              refluxedPrevId: needRefluxPrev ? pred?.chapterId : null,
              source: producerResult.source,
              passed: producerResult.nextChapPrecheck.passed,
              issues: producerResult.nextChapPrecheck.issues,
              selectedCardIds: producerResult.selectedCardIds,
              rhythmPoolId: producerResult.rhythmPoolId,
              producerNote: producerResult.producerNote,
            };
            if (producerResult.nextChapPrecheck.passed) {
              fresh.state.approvedWritingPlans = fresh.state.approvedWritingPlans || {};
              fresh.state.approvedWritingPlans[nextChap.chapterId] = {
                outlineSha256: outlineSig,
                selectedCardIds: producerResult.selectedCardIds,
                rhythmPoolId: producerResult.rhythmPoolId,
                producerNote: producerResult.producerNote,
                createdAt: new Date().toISOString(),
              };
            }
            await atomicWriteJson(this.getBookStatePath(bookId), fresh.state);
          });

          if (!producerResult.nextChapPrecheck.passed) {
            await this.#pushInboxItem(bookId, {
              chapterId: nextChap.chapterId,
              title: nextChap.title,
              reasonType: 'precheck_failed',
              issues: producerResult.nextChapPrecheck.issues,
            });
            break; // Stop this book's queue safely on precheck failure!
          }

          activePlan = {
            outlineSha256: outlineSig,
            selectedCardIds: producerResult.selectedCardIds,
            rhythmPoolId: producerResult.rhythmPoolId,
            producerNote: producerResult.producerNote,
          };
        } catch (prodErr) {
          await this.#pushInboxItem(bookId, {
            chapterId: nextChap.chapterId,
            title: nextChap.title,
            reasonType: 'precheck_failed',
            issues: [`制片官调用终止: ${prodErr.message}`],
          });
          break;
        }
      }

      if (lease.stopRequested) break;

      // Reload latest tempSlots & pendingStagingCards committed by Transaction 1
      const latestBundle = await this.loadBookBundle(bookId);
      const skill = skills.find((s) => s.id === latestBundle.state.boundSkillId) || skills[0] || BUILTIN_WRITING_SKILLS[0];
      const pool = pools.find((p) => p.id === activePlan.rhythmPoolId) || pools[0] || BUILTIN_RHYTHM_POOLS[0];
      const manualIds = Array.isArray(nextChap.manualCardIds) ? nextChap.manualCardIds : [];
      const combinedCardIds = new Set([...(activePlan.selectedCardIds || []), ...manualIds]);
      const selectedCards = cardsData.cards.filter((c) => combinedCardIds.has(c.id));
      const customChips = (latestBundle.state.canvasLayout?.customChips || []).filter((ch) => combinedCardIds.has(ch.id));
      const selectedStagingCards = [
        ...(latestBundle.state.pendingStagingCards || []).filter(
          (sc) => sc.status === 'pending' && combinedCardIds.has(sc.id)
        ),
        ...customChips.map((ch) => ({
          id: ch.id,
          entityName: ch.name,
          targetFile: '画布随手凝晶',
          proposalText: ch.snippet,
        })),
      ];

      const basePkg = assembleWriterPromptPackage({
        bookTitle: latestBundle.title,
        chapterNode: nextChap,
        skill,
        pool,
        prevChapterId: pred?.chapterId || '',
        prevChapterProse,
        selectedCards,
        selectedStagingCards,
        tempSlots: latestBundle.state.tempSlots,
      });

      const maxRerolls = Math.max(0, Math.min(2, Number(latestBundle.state.maxGateRerolls ?? 2)));
      let chapterPassed = false;
      let lastGate = null;
      let lastDraft = '';
      let rerollHint = '';

      for (let attempt = 1; attempt <= 1 + maxRerolls; attempt++) {
        if (lease.stopRequested) break;
        lease.phase = 'writing';
        lease.attempt = attempt;
        lease.externalDeliveredContent = null;
        lease.externalAbortReason = null;

        const userDynamicWithRetry = rerollHint
          ? `${basePkg.userDynamicInput}\n\n【上轮门禁打回重写修正指令（第 ${attempt} 次生成）】\n${rerollHint}`
          : basePkg.userDynamicInput;
        const fullPromptForTrackA = `<inkloom_task>\n${basePkg.systemInstructions}\n\n${userDynamicWithRetry}\n</inkloom_task>`;

        this.eventHub.emit('job_phase', {
          bookId,
          chapterId: nextChap.chapterId,
          phase: 'writing',
          attempt,
          jobId: lease.jobId,
        });

        let genResult;
        try {
          genResult = await this.#dispatchWriter({
            bookId,
            chapterId: nextChap.chapterId,
            chapterTitle: nextChap.title,
            lease,
            preferredTrack: latestBundle.state.preferredTrack,
            writerModelSlug: latestBundle.state.writerModelSlug,
            systemInstructions: basePkg.systemInstructions,
            userDynamicInput: userDynamicWithRetry,
            fullPromptForTrackA,
            settings,
          });
        } catch (writeErr) {
          await this.#pushInboxItem(bookId, {
            chapterId: nextChap.chapterId,
            title: nextChap.title,
            reasonType: 'writer_aborted',
            issues: [`写手通道路由失败: ${writeErr.message}`],
            draftContent: '',
          });
          lease.stopRequested = true;
          break;
        }

        lastDraft = genResult.content;
        lease.phase = 'gating';
        lastGate = evaluateTwoTierHardGate(lastDraft, {
          targetWords: nextChap.targetWords || latestBundle.state.targetWordsDefault || 4800,
          prevChapterText: prevChapterProse,
          isFirstChapter: !pred,
        });

        this.eventHub.emit('gate_evaluated', {
          bookId,
          chapterId: nextChap.chapterId,
          attempt,
          tier: lastGate.tier,
          passed: lastGate.passed,
          netChars: lastGate.rhythm.netChars,
          iqr: lastGate.rhythm.iqr,
          redReasons: lastGate.redReasons,
          yellowWarnings: lastGate.yellowWarnings,
        });

        if (lastGate.passed) {
          await this.saveAndArchiveChapter(bookId, {
            chapterId: nextChap.chapterId,
            title: genResult.title || nextChap.title,
            content: lastGate.rhythm.cleanText,
            trackUsed: genResult.channel,
            modelUsed: genResult.modelUsed,
            gateReport: lastGate,
            exportTxt: latestBundle.state.autoExportTxt !== false,
          });
          chapterPassed = true;
          break;
        }

        if (lastGate.abortedByWriter) {
          break; // Writer explicitly reported missing outline logic — don't waste rerolls!
        }

        rerollHint = `上轮草稿触发一级硬门禁红牌被拒：${lastGate.redReasons.join('；')}。请严格修正上述结构缺陷重新创作完整正文！`;
      }

      if (!chapterPassed && !lease.stopRequested) {
        await this.#pushInboxItem(bookId, {
          chapterId: nextChap.chapterId,
          title: nextChap.title,
          reasonType: lastGate?.abortedByWriter ? 'writer_aborted' : 'gate_red_failed',
          issues: lastGate?.redReasons || ['连续返工仍未通过硬门禁'],
          draftContent: lastGate?.rhythm?.cleanText || lastDraft,
          gateReport: lastGate,
        });
        break; // Pause this book's queue and wait for human handling in Inbox!
      }

      if (lease.singleStep) break;
    }
  }

  async #dispatchWriter({
    bookId,
    chapterId,
    chapterTitle,
    lease,
    preferredTrack,
    writerModelSlug,
    systemInstructions,
    userDynamicInput,
    fullPromptForTrackA,
    settings,
  }) {
    if (this.mockWriterFn) {
      return await this.mockWriterFn({
        bookId,
        chapterId,
        chapterTitle,
        attempt: lease.attempt,
        preferredTrack,
        writerModelSlug,
        systemInstructions,
        userDynamicInput,
      });
    }

    // Track B -> instant 0-retry failover to Track A on freeze/disconnect/429/403
    if (preferredTrack === 'track_b') {
      lease.track = 'track_b';
      try {
        const resB = await this.trackBHub.enqueueAutoGeneration({
          bookId,
          chapterId,
          jobId: lease.jobId,
          systemInstructions,
          userDynamicInput,
          modelSlug: writerModelSlug,
          settings,
        });
        return {
          content: resB.content,
          channel: 'track_b',
          modelUsed: `${resB.modelId || writerModelSlug || 'gemini-4-argon'} (AI Studio)`,
        };
      } catch (errB) {
        this.eventHub.emit('track_failover', {
          bookId,
          chapterId,
          from: 'track_b',
          to: 'track_a',
          reason: errB.message,
        });
        // Fall through seamlessly to Track A!
      }
    }

    if (preferredTrack === 'direct_api' && settings.directLlmApiKey) {
      lease.track = 'direct_api';
      let lastEmit = 0;
      const text = await runDirectLlmGeneration({
        provider: settings.directLlmProvider,
        baseUrl: settings.directLlmBaseUrl,
        apiKey: settings.directLlmApiKey,
        model: settings.directLlmModel,
        systemPrompt: systemInstructions,
        userPrompt: userDynamicInput,
        onChunk: (_delta, soFar) => {
          const now = Date.now();
          if (now - lastEmit > 220) {
            lastEmit = now;
            this.eventHub.emit('draft_stream_chunk', { bookId, chapterId, chars: soFar.length, preview: soFar.slice(-180) });
          }
        },
      });
      return { content: text, channel: 'direct_api', modelUsed: settings.directLlmModel };
    }

    // Default Primary Unattended Engine: Track A (Isolated Sidecar empty-resource projectId + zero-tool `inkloom-writer`)
    lease.track = 'track_a';
    const modelSpec = resolveModelSpec(writerModelSlug, 'gemini-4-argon');
    const quota = await this.hostBridge.checkModelQuotaHealth(modelSpec.slug);
    if (!quota.allowed) {
      // If 3p (Claude) weekly is exhausted, check if fallback to Gemini 4 Argon is healthy!
      if (modelSpec.quotaGroup === '3p') {
        const argonQuota = await this.hostBridge.checkModelQuotaHealth('gemini-4-argon');
        if (argonQuota.allowed) {
          this.eventHub.emit('model_quota_fallback', {
            bookId,
            chapterId,
            from: modelSpec.slug,
            to: 'gemini-4-argon',
            reason: quota.reason,
          });
          return this.#runTrackAConversation({
            bookId,
            chapterId,
            chapterTitle,
            lease,
            modelSlug: 'gemini-4-argon',
            fullPromptForTrackA,
          });
        }
      }
      throw new Error(quota.reason);
    }

    return this.#runTrackAConversation({
      bookId,
      chapterId,
      chapterTitle,
      lease,
      modelSlug: modelSpec.slug,
      fullPromptForTrackA,
    });
  }

  async #runTrackAConversation({ bookId, chapterId, chapterTitle, lease, modelSlug, fullPromptForTrackA }) {
    const started = await this.hostBridge.startAgentConversation({
      prompt: fullPromptForTrackA,
      modelSlug,
      profile: 'inkloom-writer',
      title: `[墨枢写手] ${bookId} · ${chapterId}`,
      useWorkspaceProject: false, // STRICT empty-resource sidecar projectId!
    });
    lease.conversationId = started.conversationId;

    const waited = await this.hostBridge.waitForConversationOutput(started.conversationId, {
      timeoutMs: 300000,
      pollIntervalMs: 2500,
      cleanupAfter: true,
      checkExternalDeliver: () => {
        if (lease.externalAbortReason) {
          return { ok: true, text: `<inkloom_abort reason="${lease.externalAbortReason}"/>` };
        }
        if (lease.externalDeliveredContent) {
          return { ok: true, text: lease.externalDeliveredContent };
        }
        return null;
      },
    });

    if (!waited.text) {
      throw new Error(`轨道 A 会话结束 (${waited.status}) 但未提取到正文内容`);
    }
    return {
      content: waited.text,
      title: lease.externalDeliveredTitle || chapterTitle,
      channel: 'track_a',
      modelUsed: modelSlug,
    };
  }

  /* ==================== STAGE FOR AI STUDIO COMPARE ==================== */

  async prepareAiStudioCompare(bookId, chapterId) {
    const bundle = await this.loadBookBundle(bookId);
    const chapNode = findChapterNode(bundle.outlineTree, chapterId) || bundle.trunkChapters[0];
    if (!chapNode) throw new Error(`未找到章节细纲: ${chapterId}`);

    const pred = findPredecessorCompletedChapter(bundle.outlineTree, chapNode.chapterId, new Set(bundle.diskChapIds));
    const prevChapterProse = pred
      ? await fs.readFile(path.join(this.getBookDir(bookId), 'chapters', `${pred.chapterId}.md`), 'utf8').catch(() => '')
      : '';
    const existingManuscript = await this.readChapterManuscript(bookId, chapNode.chapterId);

    const skills = await this.workshop.listSkills();
    const pools = await this.workshop.listPools();
    const cardsData = await loadBookCardsV2(this.getBookDir(bookId));
    const cachedPlan = bundle.state.approvedWritingPlans?.[chapNode.chapterId];

    const skill = skills.find((s) => s.id === bundle.state.boundSkillId) || skills[0];
    const pool = pools.find((p) => p.id === (cachedPlan?.rhythmPoolId || chapNode.rhythmPoolId)) || pools[0];
    const selectedCards = cachedPlan?.selectedCardIds?.length
      ? cardsData.cards.filter((c) => cachedPlan.selectedCardIds.includes(c.id))
      : cardsData.cards.filter((c) => c.hotAlways).slice(0, 5);

    const pkg = assembleWriterPromptPackage({
      bookTitle: bundle.title,
      chapterNode: chapNode,
      skill,
      pool,
      prevChapterId: pred?.chapterId || '',
      prevChapterProse,
      selectedCards,
      selectedStagingCards: (bundle.state.pendingStagingCards || []).filter((s) => s.status === 'pending').slice(0, 3),
      tempSlots: bundle.state.tempSlots,
    });

    return this.trackBHub.stageComparePayload({
      bookId,
      bookTitle: bundle.title,
      chapterId: chapNode.chapterId,
      title: chapNode.title,
      modelSlug: bundle.state.writerModelSlug || 'gemini-4-argon',
      systemInstructions: pkg.systemInstructions,
      userDynamicInput: pkg.userDynamicInput,
      currentDraft: existingManuscript.content || '',
    });
  }

  /* ==================== WINDOW A: BRANCH-ISOLATED OUTLINE CONSOLE ==================== */

  async sendBranchConsoleMessage(
    bookId,
    { branchId = '', cardMeta = null, userMessage, modelSlug = 'gemini-4-neon' }
  ) {
    const cleanMsg = String(userMessage || '').trim();
    if (!cleanMsg) throw new Error('消息内容不能为空');

    const prep = await this.bookMutex.runExclusive(bookId, async () => {
      const bundle = await this.#loadBookUnlocked(bookId);
      const tree = bundle.outlineTree;
      const targetBranch = branchId || tree.currentConsoleBranchId || 'branch_main_trunk';
      tree.activeBranchSessions = tree.activeBranchSessions || {};
      if (!tree.activeBranchSessions[targetBranch]) {
        tree.activeBranchSessions[targetBranch] = {
          branchId: targetBranch,
          label: cardMeta?.title || `卡片会话 (${targetBranch})`,
          cardKind: cardMeta?.kind || 'branch',
          chapterId: cardMeta?.chapterId || '',
          conversationId: '',
          messages: [],
        };
      } else if (cardMeta?.title) {
        tree.activeBranchSessions[targetBranch].label = cardMeta.title;
        if (cardMeta.chapterId) tree.activeBranchSessions[targetBranch].chapterId = cardMeta.chapterId;
      }
      if (!targetBranch.startsWith('card_') && !targetBranch.startsWith('setting_') && targetBranch !== 'master_root') {
        tree.currentConsoleBranchId = targetBranch;
      }
      const session = tree.activeBranchSessions[targetBranch];
      session.messages.push({
        id: `msg_${Date.now().toString(36)}`,
        role: 'user',
        content: cleanMsg,
        ts: new Date().toISOString(),
      });
      await atomicWriteJson(this.getBookTreePath(bookId), tree);
      const compiledTrunk = compileActiveTrunkToMarkdown(tree);

      // Build optional card-specific focus context (Chapter card or Setting card)
      let cardFocusContext = '';
      const chapId = cardMeta?.chapterId || (targetBranch.startsWith('card_ch_') ? targetBranch.replace(/^card_/, '') : '');
      if (chapId) {
        const chapNode = findChapterNode(tree, chapId);
        if (chapNode) {
          cardFocusContext = [
            `## 当前画布聚焦单章卡片：${chapNode.chapterId} 《${chapNode.title || ''}》`,
            `- 当前【起】：${chapNode.qi || '（空）'}`,
            `- 当前【承】：${chapNode.cheng || '（空）'}`,
            `- 当前【转】：${chapNode.zhuan || '（空）'}`,
            `- 当前【合】：${chapNode.he || '（空）'}`,
            `（提示：若作者要求为本章排纲或修改细纲，请给出清晰的 - **起**：... / - **承**：... / - **转**：... / - **合**：... 四步结构，或直接调用 inkloom_reply_to_card 带 patchOutline 回填！）`,
          ].join('\n');
        }
      } else if (targetBranch.startsWith('setting_')) {
        const rawCardId = targetBranch.replace(/^setting_/, '');
        const hitCard = (bundle.cards || []).find((c) => c.id === rawCardId);
        if (hitCard) {
          cardFocusContext = `## 当前画布聚焦设定晶核卡\n- ${hitCard.fullText}\n（请围绕该角色/势力/机制设定协助作者推演与完善，严禁读 chapters/ 正文）`;
        }
      }

      return {
        branchId: targetBranch,
        chapId,
        cardFocusContext,
        cardTitle: cardMeta?.title || targetBranch,
        existingConvId: session.conversationId || '',
        compiledTrunk,
        bookTitle: bundle.title,
      };
    });

    // Build Window A / Card Companion prompt (Active Trunk + Card Focus ONLY, ZERO chapters/ prose!)
    const volSummary = Object.entries(prep.compiledTrunk.volumesMap)
      .map(([k, v]) => `### [${k}]\n${v.slice(-4500)}`)
      .join('\n\n');

    const prompt = prep.existingConvId
      ? [
          `【墨枢画布卡片伴随追问｜bookId="${bookId}"｜nodeId="${prep.branchId}"｜卡片="${prep.cardTitle}"】（严禁读取 chapters/ 正文！若生成单章细纲请按 - **起**：... - **承**：... - **转**：... - **合**：... 输出或调用 inkloom_reply_to_card）：`,
          prep.cardFocusContext || '',
          cleanMsg,
        ]
          .filter(Boolean)
          .join('\n\n')
      : [
          `【墨枢画布卡片专属伴随对话请求｜bookId="${bookId}"｜nodeId="${prep.branchId}"｜卡片="${prep.cardTitle}"】`,
          `你是《${prep.bookTitle}》窗口 A 画布卡片伴随架构师（当前绑定画布卡片：${prep.cardTitle}）。`,
          '铁律：严禁读取任何 chapters/ 正文文件！仅依据下方【当前激活主干定调】与【当前绑定卡片上下文】协助作者推演剧情、打磨设定或输出单章【起/承/转/合】四步细纲。',
          '',
          prep.cardFocusContext || '',
          '',
          '## 当前激活主干 MASTER 定调与暗线',
          prep.compiledTrunk.masterMd,
          '',
          '## 当前激活分支卷纲上下文',
          volSummary,
          '',
          `## 作者在卡片上的指令\n${cleanMsg}`,
        ]
          .filter(Boolean)
          .join('\n');

    const spec = resolveModelSpec(modelSlug, 'gemini-4-neon');
    let convId = prep.existingConvId;

    if (convId) {
      await this.hostBridge.sendAgentMessage({
        conversationId: convId,
        message: prompt,
        title: `[总控·${prep.branchId}] ${prep.bookTitle}`,
        useWorkspaceProject: true, // Window A explicitly binds workspace projectId for novel-studio!
      });
    } else {
      const started = await this.hostBridge.startAgentConversation({
        prompt,
        modelSlug: spec.slug,
        title: `[总控·${prep.branchId}] ${prep.bookTitle}`,
        useWorkspaceProject: true,
      });
      convId = started.conversationId;
      await this.bookMutex.runExclusive(bookId, async () => {
        const b = await this.#loadBookUnlocked(bookId);
        if (b.outlineTree.activeBranchSessions?.[prep.branchId]) {
          b.outlineTree.activeBranchSessions[prep.branchId].conversationId = convId;
          await atomicWriteJson(this.getBookTreePath(bookId), b.outlineTree);
        }
      });
    }

    // Watch asynchronously for reply (via either `inkloom_reply_to_card` or transcript settlement!)
    void (async () => {
      try {
        const waited = await this.hostBridge.waitForConversationOutput(convId, {
          timeoutMs: 180000,
          pollIntervalMs: 2200,
          cleanupAfter: false, // Keep branch console conversation alive for multi-turn continuity within this branch!
        });
        if (waited.text) {
          await this.deliverBranchConsoleReply(bookId, {
            branchId: prep.branchId,
            replyText: waited.text,
            conversationId: convId,
            skipIfDuplicate: true,
          });
        }
      } catch (err) {
        this.eventHub.emit('console_chat_error', { bookId, branchId: prep.branchId, error: err.message });
      }
    })();

    return {
      ok: true,
      branchId: prep.branchId,
      conversationId: convId,
      book: await this.loadBookBundle(bookId),
    };
  }

  async deliverBranchConsoleReply(bookId, { branchId, replyText, patchOutline = null, conversationId = '', skipIfDuplicate = false }) {
    if (!bookId || !branchId) throw new Error('bookId 与 branchId(nodeId) 为必填参数');
    return this.bookMutex.runExclusive(bookId, async () => {
      const bundle = await this.#loadBookUnlocked(bookId);
      const tree = bundle.outlineTree;
      tree.activeBranchSessions = tree.activeBranchSessions || {};
      const session =
        tree.activeBranchSessions[branchId] ||
        (tree.activeBranchSessions[branchId] = {
          branchId,
          label: branchId,
          conversationId: '',
          messages: [],
        });

      if (conversationId) session.conversationId = conversationId;
      const cleanReply = String(replyText || '').trim();
      const lastMsg = session.messages[session.messages.length - 1];
      if (skipIfDuplicate && lastMsg?.role === 'assistant' && lastMsg.content === cleanReply) {
        return bundle;
      }

      if (cleanReply) {
        session.messages.push({
          id: `msg_${Date.now().toString(36)}`,
          role: 'assistant',
          content: cleanReply,
          ts: new Date().toISOString(),
        });
      }

      if (patchOutline && patchOutline.id) {
        const chapNode = findChapterNode(tree, patchOutline.id);
        if (chapNode) {
          for (const k of ['title', 'qi', 'cheng', 'zhuan', 'he']) {
            if (patchOutline[k]) chapNode[k] = patchOutline[k];
          }
          chapNode.status = 'expanded';
        }
      }

      await atomicWriteJson(this.getBookTreePath(bookId), tree);
      if (patchOutline) {
        await this.syncActiveTrunkToDiskMarkdown(bookId, tree);
      }
      this.eventHub.emit('console_chat_reply', { bookId, branchId, conversationId: session.conversationId });
      return await this.#loadBookUnlocked(bookId);
    });
  }

  /* ==================== FULL DASHBOARD SNAPSHOT ==================== */

  async getFullDashboardSnapshot({ bookId = '', forceQuota = false } = {}) {
    await this.init();
    const [settings, books, skills, pools, plannotatorStatus, quota] = await Promise.all([
      this.getGlobalSettings(),
      this.listBooks(),
      this.workshop.listSkills(),
      this.workshop.listPools(),
      this.workshop.getNovelPlannotatorStatus(),
      this.hostBridge.getDualWindowQuota({ force: forceQuota }),
    ]);

    const activeBook = books.length ? await this.loadBookBundle(bookId || settings.uiFocusBookId || books[0].id) : null;
    if (activeBook && bookId && settings.uiFocusBookId !== activeBook.id) {
      await this.saveGlobalSettings({ uiFocusBookId: activeBook.id });
    }

    return {
      books,
      book: activeBook,
      skills,
      pools,
      models: MODEL_REGISTRY,
      quota,
      trackB: this.trackBHub.getStatus(),
      plannotator: plannotatorStatus,
      settings: this.sanitizeSettings(settings),
      latestSeq: this.eventHub.currentSeq,
    };
  }
}
