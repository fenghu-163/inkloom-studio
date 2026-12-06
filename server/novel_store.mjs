import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const AI_BLACKLIST_WORDS = [
  '不由得', '不由自主', '悄然', '眼底闪过一丝', '眼中闪过一丝',
  '嘴角勾起', '嘴角泛起', '一抹弧度', '空气仿佛凝固', '空气中弥漫着',
  '一丝不易察觉', '呼吸一滞', '喉结滚动', '久久不能平静', '百感交集',
  '目光深邃', '唇角微扬'
];

const HABIT_RADAR_WORDS = ['顿时', '直接', '一下子', '看样子', '说道', '沉声道', '淡淡道'];

export function assertNoSealedPath(targetPath) {
  const norm = String(targetPath || '').replace(/\\/g, '/').toLowerCase();
  if (norm.includes('heldout') || norm.includes('/controls/')) {
    throw new Error('安全拦截：严禁读取封存测试集 (heldout/controls) 路径');
  }
}

export function resolveSafeSubPath(baseDir, relPath) {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, relPath);
  if (!resolved.startsWith(base + path.sep) && resolved !== base) {
    throw new Error('非法越界路径访问');
  }
  assertNoSealedPath(resolved);
  return resolved;
}

export function stripXmlSkeletonTags(text) {
  return String(text || '')
    .replace(/<\/?(?:ST\d+|CT\d+|G\d+|CHAIN|MERGE\d*|FREE|R\d+|D\d+|T\d+|N\d+)(?:\s+[^>]*)?>/gi, '')
    .replace(/⏎/g, '\n\n')
    .replace(/\|/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function estimateTokens(str) {
  const s = String(str || '');
  return Math.max(25, s.replace(/\s+/g, '').length);
}

export function formatChapId(num) {
  return `ch_${String(Math.max(1, Number(num) || 1)).padStart(4, '0')}`;
}

export function parseChapNum(chapId) {
  return Number(String(chapId || '').replace(/\D+/g, '') || 1);
}

function sanitizeFileTitle(str) {
  return String(str || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^《|》$/g, '')
    .trim()
    .slice(0, 48);
}

function parseBulletEntries(mdText) {
  const lines = String(mdText || '').split(/\r?\n/);
  const items = [];
  for (const raw of lines) {
    const line = raw.trim();
    const m = line.match(/^-\s+\*\*(.+?)\*\*\s*[：:]\s*(.+)$/);
    if (!m) continue;
    const title = m[1].trim();
    const body = m[2].trim();
    let mainDesc = body;
    let note = '';
    const noteMatch = body.match(/(?:\*\*|`|\s)*(注\s*[：:].+?)(?:\*\*|`)?$/);
    if (noteMatch) {
      note = noteMatch[1].replace(/\*\*|`/g, '').trim();
      mainDesc = body.slice(0, noteMatch.index).replace(/[\s*`]+$/, '').trim();
    }
    items.push({ title, mainDesc: mainDesc || body, note, fullText: `${title}：${body}` });
  }
  return items;
}

function parseMasterMd(mdText) {
  const text = String(mdText || '');
  const titleMatch = text.match(/^#\s+(.+?)(?:\s*\(`|$)/m);
  const bookTitle = titleMatch ? titleMatch[1].replace(/全书总纲/g, '').trim() : '未命名长篇';

  const sections = text.split(/^##\s+/m);
  const tones = [];
  const volumes = [];
  const secrets = [];

  for (const sec of sections) {
    const header = sec.split(/\r?\n/)[0] || '';
    const bullets = parseBulletEntries(sec);
    if (header.includes('核心定调')) {
      for (const b of bullets) tones.push(`${b.title}：${b.mainDesc}`);
    } else if (header.includes('主线脉络') || header.includes('分卷')) {
      for (const b of bullets) volumes.push(`${b.title}：${b.mainDesc}`);
    } else if (header.includes('暗线')) {
      bullets.forEach((b, idx) => {
        secrets.push({
          id: `sec_${idx + 1}`,
          title: b.title,
          desc: b.mainDesc,
          note: b.note,
          fullText: b.fullText,
        });
      });
    }
  }
  return { bookTitle, tones, volumes, secrets };
}

function parseVolumeOutlines(mdText) {
  const text = String(mdText || '');
  const blocks = text.split(/^###\s+/m).slice(1);
  const chapters = [];

  for (const blk of blocks) {
    const lines = blk.split(/\r?\n/);
    const head = lines[0]?.trim() || '';
    const hm = head.match(/^(ch_\d+)\s*[：:]?\s*(.*)$/i);
    const id = hm ? hm[1] : formatChapId(chapters.length + 1);
    const rawTitle = hm ? hm[2].replace(/^《|》$/g, '').trim() : head;
    const stepMap = { qi: '', cheng: '', zhuan: '', he: '' };

    for (const ln of lines.slice(1)) {
      const sm = ln.trim().match(/^-\s+\*\*(起|承|转|合)\*\*\s*[：:]\s*(.+)$/);
      if (sm) {
        const key = sm[1] === '起' ? 'qi' : sm[1] === '承' ? 'cheng' : sm[1] === '转' ? 'zhuan' : 'he';
        stepMap[key] = sm[2].trim();
      }
    }
    chapters.push({
      id,
      title: rawTitle || id,
      ...stepMap,
      outlineChars: (stepMap.qi + stepMap.cheng + stepMap.zhuan + stepMap.he).length,
    });
  }
  return chapters;
}

function parseProtagonistCard(fileName, mdText) {
  const lines = String(mdText || '').split(/\r?\n/);
  const baseName = path.basename(fileName, '.md');
  let name = baseName;
  const bioLines = [];
  let note = '';
  let tempState = '';

  for (const raw of lines) {
    const ln = raw.trim();
    if (!ln) continue;
    if (ln.startsWith('# ')) {
      name = ln.slice(2).trim() || baseName;
      continue;
    }
    if (/^-\s+\*\*【?临时动态/.test(ln)) {
      tempState = ln.replace(/^-\s+\*\*【?临时动态[^*]*\*\*\s*[：:]?\s*/, '').trim();
      continue;
    }
    if (/^-\s+\*\*注\*\*/.test(ln)) {
      note = ln.replace(/^-\s+\*\*注\*\*\s*[：:]?\s*/, '').trim();
      continue;
    }
    bioLines.push(ln);
  }
  return { fileName, name, bio: bioLines.join(' '), note, tempState };
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return 0;
  const pos = (sortedNums.length - 1) * p;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sortedNums[base + 1] !== undefined) {
    return sortedNums[base] + rest * (sortedNums[base + 1] - sortedNums[base]);
  }
  return sortedNums[base];
}

export function analyzeChapterRhythm(mdText) {
  const clean = stripXmlSkeletonTags(mdText);
  const rawLines = clean.split(/\r?\n/);
  const paragraphs = [];
  for (const raw of rawLines) {
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    paragraphs.push(t);
  }

  const lengths = paragraphs.map((p) => p.length);
  const sorted = [...lengths].sort((a, b) => a - b);
  const p10 = +(percentile(sorted, 0.1)).toFixed(1);
  const p25 = percentile(sorted, 0.25);
  const p50 = +(percentile(sorted, 0.5)).toFixed(1);
  const p75 = percentile(sorted, 0.75);
  const p90 = +(percentile(sorted, 0.9)).toFixed(1);
  const iqr = +(p75 - p25).toFixed(1);

  let singleSentCount = 0;
  let shortBurstCount = 0;
  let longMergeCount = 0;
  const blacklistHits = [];
  const habitCounts = {};

  const analyzedParas = paragraphs.map((text, idx) => {
    const sentEndings = (text.match(/[。！？!?]+/g) || []).length;
    const isSingleSent = sentEndings <= 1;
    if (isSingleSent) singleSentCount++;
    if (text.length <= 15) shortBurstCount++;
    if (text.length >= 70) longMergeCount++;

    const isDialogue = /^[“"「『]/.test(text);
    const paraHits = [];
    for (const w of AI_BLACKLIST_WORDS) {
      if (text.includes(w)) {
        paraHits.push(w);
        blacklistHits.push({ paraIdx: idx + 1, word: w });
      }
    }
    if (text.includes('——')) paraHits.push('破折号(——)');
    if (text.includes('；') && text.length < 65) paraHits.push('短段分号(；)');

    for (const hw of HABIT_RADAR_WORDS) {
      const c = text.split(hw).length - 1;
      if (c > 0) habitCounts[hw] = (habitCounts[hw] || 0) + c;
    }

    let structTag = 'ST 单句叙事';
    if (isDialogue && text.length <= 42) structTag = 'DIAL 纯口语短句';
    else if (text.length <= 15) structTag = 'BURST ≤15字极短爆点';
    else if (text.length >= 70) structTag = 'MERGE3 长推演合并段';
    else if (!isSingleSent) structTag = 'CHAIN 分句链衔接';

    return {
      id: `p_${idx + 1}`,
      idx: idx + 1,
      chars: text.length,
      isDialogue,
      isSingleSent,
      structTag,
      warnings: paraHits,
      text,
    };
  });

  const totalChars = lengths.reduce((a, b) => a + b, 0);
  const singleSentRatio = paragraphs.length
    ? +((singleSentCount / paragraphs.length) * 100).toFixed(1)
    : 0;

  return {
    totalChars,
    paraCount: paragraphs.length,
    iqr,
    p10,
    p50,
    p90,
    singleSentRatio,
    shortBurstCount,
    longMergeCount,
    blacklistHitCount: blacklistHits.length,
    blacklistHits: blacklistHits.slice(0, 20),
    habitCounts,
    waveform: lengths,
    paragraphs: analyzedParas,
  };
}

// Clean, non-overlapping 5-column layout coordinates!
export function buildCleanCanvasCoords(chapCardIds = []) {
  const coords = {
    masterPos: { x: 20, y: 20 },
    agentA: { x: 20, y: 274 },
    chapCards: {},
    agentB: { x: 782, y: 20 },
    agentC: { x: 782, y: 462 },
    outputPod: { x: 1162, y: 20 },
    vaultPod: { x: 1544, y: 20 },
  };
  chapCardIds.forEach((id, idx) => {
    coords.chapCards[id] = { x: 396, y: 20 + idx * 442 };
  });
  return coords;
}

export class NovelStore {
  constructor({ workspaceRoot, dataDir }) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.novelsRoot = path.join(this.workspaceRoot, 'novels');
    this.dataDir = path.resolve(dataDir);
    this.stateDir = path.join(this.dataDir, 'books');
  }

  async ensureDirs() {
    await fs.mkdir(this.stateDir, { recursive: true });
    await fs.mkdir(this.novelsRoot, { recursive: true });
  }

  async getGlobalSettings() {
    await this.ensureDirs();
    const p = path.join(this.dataDir, 'settings.json');
    const defaults = {
      activeBookId: '',
      writerMode: 'antigravity_chat',
      antigravityTarget: 'new', // 'new' (isolated background session per card) | 'main' (current chat)
      llmProvider: 'openai_compat',
      llmBaseUrl: 'https://api.deepseek.com',
      llmApiKey: '',
      llmModel: 'deepseek-chat',
      customTxtExportRoot: '',
      cardLlmConfigs: {},
    };
    if (!existsSync(p)) return defaults;
    try {
      const loaded = JSON.parse(await fs.readFile(p, 'utf-8'));
      return { ...defaults, ...loaded, cardLlmConfigs: loaded.cardLlmConfigs || {} };
    } catch {
      return defaults;
    }
  }

  async saveGlobalSettings(patch) {
    const cur = await this.getGlobalSettings();
    const next = { ...cur, ...patch };
    if (patch.llmApiKey === '••••••••') next.llmApiKey = cur.llmApiKey;
    if (patch.cardLlmConfigs) {
      const mergedCards = { ...(cur.cardLlmConfigs || {}) };
      for (const [nid, cfg] of Object.entries(patch.cardLlmConfigs)) {
        const prevCfg = mergedCards[nid] || {};
        mergedCards[nid] = {
          ...prevCfg,
          ...cfg,
          apiKey: cfg.apiKey === '••••••••' ? (prevCfg.apiKey || '') : (cfg.apiKey ?? prevCfg.apiKey ?? ''),
        };
      }
      next.cardLlmConfigs = mergedCards;
    }
    await fs.writeFile(path.join(this.dataDir, 'settings.json'), JSON.stringify(next, null, 2), 'utf-8');
    return next;
  }

  resolveLlmConfigForNode(nodeId, globalSettings = {}) {
    const ov = globalSettings.cardLlmConfigs?.[nodeId] || {};
    const channel = ov.channel && ov.channel !== 'inherit'
      ? ov.channel
      : (globalSettings.writerMode || 'antigravity_chat');
    return {
      channel,
      antigravityTarget: ov.antigravityTarget || globalSettings.antigravityTarget || 'new',
      provider: ov.provider || globalSettings.llmProvider || 'openai_compat',
      baseUrl: ov.baseUrl || globalSettings.llmBaseUrl || 'https://api.deepseek.com',
      model: ov.model || globalSettings.llmModel || 'deepseek-chat',
      apiKey: ov.apiKey || globalSettings.llmApiKey || '',
    };
  }

  getTxtExportDir(bookId, globalSettings = {}) {
    if (globalSettings.customTxtExportRoot && String(globalSettings.customTxtExportRoot).trim()) {
      return path.resolve(String(globalSettings.customTxtExportRoot).trim());
    }
    return path.join(this.novelsRoot, `${bookId}_TXT导出`);
  }

  async listBooks() {
    await this.ensureDirs();
    const entries = await fs.readdir(this.novelsRoot, { withFileTypes: true }).catch(() => []);
    const books = [];

    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name.endsWith('_TXT导出')) continue;
      const bookDir = path.join(this.novelsRoot, ent.name);
      const masterPath = path.join(bookDir, 'outlines', 'MASTER.md');
      const chapDir = path.join(bookDir, 'chapters');
      if (!existsSync(masterPath) && !existsSync(chapDir)) continue;

      let title = ent.name;
      if (existsSync(masterPath)) {
        const head = await fs.readFile(masterPath, 'utf-8').catch(() => '');
        const parsed = parseMasterMd(head);
        if (parsed.bookTitle) title = parsed.bookTitle;
      }
      const chapFiles = existsSync(chapDir)
        ? (await fs.readdir(chapDir).catch(() => [])).filter((f) => /^ch_\d+\.md$/i.test(f)).sort()
        : [];

      books.push({
        id: ent.name,
        title,
        chapterCount: chapFiles.length,
        latestChapter: chapFiles[chapFiles.length - 1]?.replace(/\.md$/i, '') || 'ch_0001',
      });
    }
    return books;
  }

  async scanSkillCatalog() {
    const skills = [];
    const skillsDir = path.join(this.workspaceRoot, '.gemini', 'skills');
    const skillDirs = await fs.readdir(skillsDir, { withFileTypes: true }).catch(() => []);

    for (const d of skillDirs) {
      if (!d.isDirectory()) continue;
      const mdPath = path.join(skillsDir, d.name, 'SKILL.md');
      if (!existsSync(mdPath)) continue;
      const raw = await fs.readFile(mdPath, 'utf-8').catch(() => '');
      const descMatch = raw.match(/description:\s*>?-?\s*\r?\n?\s*(.+)/);
      const desc = descMatch ? descMatch[1].trim().slice(0, 90) : d.name;
      const isStudioControl = d.name === 'novel-studio';

      skills.push({
        id: `skill_${d.name}`,
        kind: 'skill',
        sub: isStudioControl ? '总控铁律' : '文风Skill',
        icon: isStudioControl ? '🧭' : '🧬',
        name: d.name,
        tokens: isStudioControl ? 480 : 1120,
        windowAOnly: isStudioControl,
        secret: false,
        desc,
        snippet: isStudioControl
          ? `[Skill: ${d.name}] 窗口A极简总控：严禁读取 chapters/ 正文，仅认 outlines/ 与 cards/ 为真值输出四步细纲。`
          : `[Skill: ${d.name}] 启用句式骨架拼装约束（<ST>+<CHAIN>+<G>+<FREE>），遵守三层滑动账本与25句词汇冷却。`,
      });
    }

    const assemblerCandidates = [
      ['style_assembler', '末世基地车黄金卷库 v1.7'],
      ['style_assembler_urban', '都市日常句式拼装库'],
      ['urban_gaowu_assembler', '都市高武节奏拼装库'],
      ['western_fantasy_style_assembler', '西幻叙事句式拼装库'],
      ['xianxia_style_assembler', '古典仙侠句式拼装库'],
      ['light_novel_assembler', '轻小说灵动句式库'],
      ['传统修仙写作库', '传统修仙慢热句式库'],
    ];

    const styleLibraries = [];
    for (const [folder, label] of assemblerCandidates) {
      const full = path.join(this.workspaceRoot, folder);
      if (!existsSync(full)) continue;
      const hasMatrix = existsSync(path.join(full, 'dataset_v1', 'coverage_matrix.json'));
      const hasLib = existsSync(path.join(full, 'library_v1'));
      styleLibraries.push({ id: folder, label, hasMatrix, hasLib });

      if (!skills.some((s) => s.id === `lib_${folder}`)) {
        skills.push({
          id: `lib_${folder}`,
          kind: 'skill',
          sub: '句式库',
          icon: '📚',
          name: label,
          tokens: 960,
          windowAOnly: false,
          secret: false,
          desc: `本地句式库目录 ${folder}/${hasLib ? 'library_v1' : ''}（纯形式骨架 + 情境映射）`,
          snippet: `[挂载句式库: ${label}] 严格从 (${folder}) 候选池选取形式骨架，单章 <FREE> 破格率控制在 <=20%。`,
        });
      }
    }

    skills.push(
      {
        id: 'micro_antiai',
        kind: 'skill',
        sub: '词法红线',
        icon: '🚫',
        name: '去 AI 腔词法黑名单 v2',
        tokens: 260,
        windowAOnly: false,
        secret: false,
        desc: '封杀“不由得/悄然/眼底闪过一丝/空气仿佛凝固/嘴角勾起”及破折号说教',
        snippet: '[词法红线] 严禁出现：不由得、悄然、眼底闪过一丝、嘴角勾起弧度、空气仿佛凝固、破折号(——)与欧化长定语。',
      },
      {
        id: 'micro_rhythm',
        kind: 'skill',
        sub: '呼吸节拍',
        icon: '🌊',
        name: 'M4a-v5 有机呼吸节拍锁',
        tokens: 310,
        windowAOnly: false,
        secret: false,
        desc: '强制全章写出 3~4 处 70~105字长推演段与 >=10 处 <=15字短爆点，IQR>=26',
        snippet: '[呼吸节拍锁] 拒绝等长电报句！全章须含 3~4 处三句合并推演段(70~105字)与 >=10 处 <=15字短促爆点，单句成段率83%~87.5%。',
      },
      {
        id: 'micro_vernacular',
        kind: 'skill',
        sub: '对白增强',
        icon: '💬',
        name: '市井活人感与零“说道”锁',
        tokens: 290,
        windowAOnly: false,
        secret: false,
        desc: '字面“说道/…道”<=1次/章；人物按切身物资利益算账，配角禁插心理独白',
        snippet: '[对白与镜头克制] 全章“说道/…道”<=1次；非主视角配角仅用动作、神态与半截话侧写，严禁抢主视角心理戏。',
      },
      {
        id: 'micro_auditor',
        kind: 'skill',
        sub: '终审裁判',
        icon: '⚖️',
        name: '异构终审与「注：」违约核查',
        tokens: 340,
        windowAOnly: false,
        secret: false,
        desc: '逐段核查是否违背机制「注：」、是否现编未授权道具、是否水字数',
        snippet: '[终审裁判协议] 严格对照已挂载机制后缀的「注：」与角色临时伤势边界，生成可审阅 Diff 块与三路回流建议。',
      }
    );

    return { skills, styleLibraries };
  }

  getSidecarStatePath(bookId) {
    return path.join(this.stateDir, `${bookId}.inkloom.json`);
  }

  async loadBook(bookIdInput) {
    await this.ensureDirs();
    const globalSettings = await this.getGlobalSettings();
    const books = await this.listBooks();
    const targetId = bookIdInput && books.some((b) => b.id === bookIdInput)
      ? bookIdInput
      : books[0]?.id;

    if (!targetId) throw new Error('novels/ 目录下暂无书籍项目');

    const bookDir = resolveSafeSubPath(this.novelsRoot, targetId);
    const masterRaw = await fs.readFile(path.join(bookDir, 'outlines', 'MASTER.md'), 'utf-8').catch(() => '');
    const master = parseMasterMd(masterRaw);

    const outlinesDir = path.join(bookDir, 'outlines');
    const volFiles = (await fs.readdir(outlinesDir).catch(() => []))
      .filter((f) => /^vol_\d+\.md$/i.test(f))
      .sort();
    const activeVolFile = volFiles[volFiles.length - 1] || 'vol_01.md';
    const volRaw = await fs.readFile(path.join(outlinesDir, activeVolFile), 'utf-8').catch(() => '');
    const outlineChapters = parseVolumeOutlines(volRaw);

    const chapDir = path.join(bookDir, 'chapters');
    const diskChapFiles = (await fs.readdir(chapDir).catch(() => []))
      .filter((f) => /^ch_\d+\.md$/i.test(f))
      .sort();

    const diskChapMeta = new Map();
    for (const f of diskChapFiles) {
      const st = await fs.stat(path.join(chapDir, f)).catch(() => null);
      const id = f.replace(/\.md$/i, '');
      const approxWords = st ? Math.max(100, Math.round(st.size / 3.05)) : 0;
      diskChapMeta.set(id, { fileName: f, approxWords });
    }

    const txtDir = this.getTxtExportDir(targetId, globalSettings);
    const exportedTxtFiles = existsSync(txtDir)
      ? await fs.readdir(txtDir).catch(() => [])
      : [];

    const cardsDir = path.join(bookDir, 'cards');
    const protagDir = path.join(cardsDir, '主角团档案');
    const protagFiles = (await fs.readdir(protagDir).catch(() => []))
      .filter((f) => f.endsWith('.md') && !f.startsWith('_'));

    const settingChips = [];
    for (const pf of protagFiles) {
      const raw = await fs.readFile(path.join(protagDir, pf), 'utf-8').catch(() => '');
      const p = parseProtagonistCard(pf, raw);
      settingChips.push({
        id: `protag_${p.name}`,
        kind: 'setting',
        sub: '主角团',
        icon: '👤',
        name: `@${p.name}`,
        fileName: pf,
        tokens: estimateTokens(raw),
        secret: false,
        desc: p.bio.slice(0, 95) + (p.bio.length > 95 ? '…' : ''),
        note: p.note,
        tempState: p.tempState,
        snippet: `【在场主力 @${p.name}】${p.bio}${p.note ? ` 注：${p.note}` : ''}${p.tempState ? ` 【当前临时动态边界】：${p.tempState}` : ''}`,
      });
    }

    const cardSources = [
      { file: '机制设定.md', sub: '机制+注', icon: '⚙️', prefix: 'mech' },
      { file: '人物关系.md', sub: '信息差', icon: '⚡', prefix: 'rel' },
      { file: '势力速查.md', sub: '势力盘口', icon: '🗺️', prefix: 'fac' },
      { file: '配角速查.md', sub: '配角卡', icon: '👥', prefix: 'sup' },
    ];

    for (const src of cardSources) {
      const fp = path.join(cardsDir, src.file);
      if (!existsSync(fp)) continue;
      const raw = await fs.readFile(fp, 'utf-8').catch(() => '');
      const bullets = parseBulletEntries(raw);
      bullets.forEach((b, i) => {
        if (b.title.includes('已亡') || b.title.includes('伏诛')) return;
        settingChips.push({
          id: `${src.prefix}_${i + 1}`,
          kind: 'setting',
          sub: src.sub,
          icon: src.icon,
          name: b.title,
          sourceFile: src.file,
          tokens: estimateTokens(b.fullText),
          secret: false,
          desc: b.mainDesc.slice(0, 92) + (b.mainDesc.length > 92 ? '…' : ''),
          note: b.note,
          snippet: `【${src.sub} · ${b.title}】${b.mainDesc}${b.note ? ` ${b.note}` : ''}`,
        });
      });
    }

    for (const sec of master.secrets) {
      settingChips.push({
        id: sec.id,
        kind: 'setting',
        sub: '绝密暗线',
        icon: '🔒',
        name: `暗线：${sec.title}`,
        tokens: estimateTokens(sec.fullText),
        secret: true,
        desc: sec.desc.slice(0, 92) + (sec.desc.length > 92 ? '…' : ''),
        note: sec.note,
        snippet: `【绝密防撞线暗线 · 严禁外泄窗口B】${sec.fullText}`,
      });
    }

    const { skills, styleLibraries } = await this.scanSkillCatalog();

    const lastWrittenId = diskChapFiles.length
      ? diskChapFiles[diskChapFiles.length - 1].replace(/\.md$/i, '')
      : '';
    const nextNewId = lastWrittenId
      ? formatChapId(parseChapNum(lastWrittenId) + 1)
      : 'ch_0001';
    const secondPlanId = formatChapId(parseChapNum(nextNewId) + 1);

    const statePath = this.getSidecarStatePath(targetId);
    let sidecar = null;
    if (existsSync(statePath)) {
      try {
        sidecar = JSON.parse(await fs.readFile(statePath, 'utf-8'));
      } catch {
        sidecar = null;
      }
    }

    const firstProtags = settingChips.filter((c) => c.sub === '主角团').slice(0, 2).map((c) => c.id);
    const firstMechs = settingChips.filter((c) => c.sub === '机制+注').slice(0, 2).map((c) => c.id);
    const allSecrets = settingChips.filter((c) => c.secret).map((c) => c.id);
    const firstFacs = settingChips.filter((c) => c.sub === '势力盘口').slice(0, 2).map((c) => c.id);
    const defaultAssembler = skills.find((s) => s.id.includes('apocalypse'))?.id || skills[0]?.id;
    const studioSkill = skills.find((s) => s.windowAOnly)?.id;

    // Initialize or upgrade to Schema v3 (Full 5-Column Symmetrical Multi-Chapter Layout!)
    if (!sidecar || (sidecar.schemaVersion || 0) < 3) {
      const card1Id = `card_${nextNewId}`;
      const card2Id = `card_${secondPlanId}`;
      const cleanCoords = buildCleanCanvasCoords([card1Id, card2Id]);

      const prevDrafts = sidecar?.outlineDrafts || {};
      // Clean up accidental prompt paste in outlineDrafts if present
      for (const k of Object.keys(prevDrafts)) {
        if (String(prevDrafts[k]?.qi || '').startsWith('【窗口A排纲请求】')) {
          prevDrafts[k].qi = '';
        }
      }

      sidecar = {
        schemaVersion: 3,
        activeChapterId: nextNewId,
        wiredChapCardId: card1Id,
        prevChapterAnchor: lastWrittenId || '',
        outlineDrafts: prevDrafts,
        plannedQueue: Array.from(new Set([...(sidecar?.plannedQueue || []), nextNewId, secondPlanId])),
        stagingDraft: sidecar?.stagingDraft || {
          chapterId: nextNewId,
          title: '',
          content: '',
          status: 'idle',
          txtExported: false,
          txtPath: '',
        },
        archivedVault: sidecar?.archivedVault || {},
        masterNodePos: cleanCoords.masterPos,
        outputPodPos: cleanCoords.outputPod,
        vaultNodePos: cleanCoords.vaultPod,
        customChips: sidecar?.customChips || [],
        floatingChips: [], // Do NOT overlap any station card by default!
        stations: {
          agent_a: {
            id: 'agent_a',
            type: 'model',
            roleBadge: '窗口 A · 极简总控台',
            title: '🧠 总控架构师工位',
            model: 'Gemini 4 Neon (High)',
            models: ['Gemini 4 Neon (High)', 'Claude Opus 5.5', 'Gemini 4 Carbon (High)', 'DeepSeek R1'],
            blindBoxProtected: false,
            maxTokens: 14000,
            baseTokens: estimateTokens(masterRaw) + 420,
            baseDesc: `常驻底盘：MASTER 三句定调 + ${activeVolFile} (默认禁读正文)`,
            x: cleanCoords.agentA.x,
            y: cleanCoords.agentA.y,
            skills: studioSkill ? [studioSkill] : [],
            settings: [...allSecrets.slice(0, 3), ...firstFacs],
          },
          [card1Id]: {
            id: card1Id,
            type: 'card',
            chapterId: nextNewId,
            roleBadge: '主战细纲注入舱 (已连线写手B)',
            title: `📋 ${nextNewId} 细纲与晶核舱`,
            blindBoxProtected: true,
            maxTokens: 4500,
            baseTokens: 360,
            baseDesc: '填入本章细纲 + 装载当章晶核',
            x: cleanCoords.chapCards[card1Id].x,
            y: cleanCoords.chapCards[card1Id].y,
            skills: [],
            settings: [...firstProtags, ...firstMechs],
          },
          [card2Id]: {
            id: card2Id,
            type: 'card',
            chapterId: secondPlanId,
            roleBadge: '后续预排章节卡 (点 ● 端口可切入)',
            title: `📋 ${secondPlanId} 预排细纲舱`,
            blindBoxProtected: true,
            maxTokens: 4500,
            baseTokens: 360,
            baseDesc: '支持多章同画布并列排纲与配装晶核',
            x: cleanCoords.chapCards[card2Id].x,
            y: cleanCoords.chapCards[card2Id].y,
            skills: [],
            settings: [...firstProtags.slice(0, 1)],
          },
          agent_b: {
            id: 'agent_b',
            type: 'model',
            roleBadge: '窗口 B · 零缓存开写引擎',
            title: '✍️ 正文拼装写手工位',
            model: 'Gemini 4 Argon (主力文学)',
            models: ['Gemini 4 Argon (主力文学)', 'DeepSeek V3.2 (市井味)', 'Claude Sonnet 4.5', 'Gemini 4 Carbon (High)'],
            blindBoxProtected: true,
            inheritsCard: card1Id,
            maxTokens: 8000,
            baseTokens: 3600,
            baseDesc: '自动衔接上一章成文晶 + 当前连线章节卡',
            x: cleanCoords.agentB.x,
            y: cleanCoords.agentB.y,
            skills: [defaultAssembler, 'micro_antiai', 'micro_rhythm', 'micro_vernacular'].filter(Boolean),
            settings: [],
          },
          agent_c: {
            id: 'agent_c',
            type: 'model',
            roleBadge: '独立终审与规则回流',
            title: '⚖️ 异构盲评与核验工位',
            model: 'Claude Opus 5.5 (异构裁判)',
            models: ['Claude Opus 5.5 (异构裁判)', 'Gemini 4 Neon (工程审计)', 'DeepSeek R1'],
            blindBoxProtected: false,
            maxTokens: 10000,
            baseTokens: 800,
            baseDesc: '核验呼吸节拍 IQR、AI黑名单与「注：」违约',
            x: cleanCoords.agentC.x,
            y: cleanCoords.agentC.y,
            skills: ['micro_auditor', 'micro_antiai'],
            settings: firstMechs.slice(0, 1),
          },
        },
      };

      await fs.writeFile(statePath, JSON.stringify(sidecar, null, 2), 'utf-8');
    }

    if (!sidecar.cardChats) sidecar.cardChats = {};

    // Build Unified Multi-Chapter Constellation (`allChapters`)
    const cardChapIds = Object.values(sidecar.stations || {})
      .filter((s) => s.type === 'card' && s.chapterId)
      .map((s) => s.chapterId);

    const allIds = new Set([
      ...diskChapFiles.map((f) => f.replace(/\.md$/i, '')),
      ...outlineChapters.map((c) => c.id),
      ...(sidecar.plannedQueue || []),
      ...cardChapIds,
      sidecar.activeChapterId,
    ].filter(Boolean));

    const sortedIds = Array.from(allIds).sort((a, b) => parseChapNum(a) - parseChapNum(b));
    const outlineById = new Map(outlineChapters.map((c) => [c.id, c]));

    const allChapters = sortedIds.map((cid) => {
      const volOut = outlineById.get(cid);
      const draftOut = sidecar.outlineDrafts?.[cid] || {};
      const diskInfo = diskChapMeta.get(cid);
      const vaultInfo = sidecar.archivedVault?.[cid] || {};
      const numStr = String(parseChapNum(cid)).padStart(4, '0');
      const hasExportedTxt = Boolean(
        vaultInfo.txtExported ||
        exportedTxtFiles.some((f) => f.includes(numStr) || f.includes(cid))
      );

      return {
        id: cid,
        num: parseChapNum(cid),
        title: draftOut.title || volOut?.title || `第 ${parseChapNum(cid)} 章`,
        targetWords: draftOut.targetWords || 4500,
        outlineMode: draftOut.outlineMode || ((volOut?.qi || draftOut.qi) ? 'steps' : 'steps'),
        qi: draftOut.qi ?? volOut?.qi ?? '',
        cheng: draftOut.cheng ?? volOut?.cheng ?? '',
        zhuan: draftOut.zhuan ?? volOut?.zhuan ?? '',
        he: draftOut.he ?? volOut?.he ?? '',
        freeOutline: draftOut.freeOutline ?? '',
        hasMd: Boolean(diskInfo),
        words: vaultInfo.words || diskInfo?.approxWords || 0,
        txtExported: hasExportedTxt,
        txtPath: vaultInfo.txtPath || '',
        isArchived: Boolean(diskInfo || vaultInfo.archivedAt),
      };
    });

    return {
      id: targetId,
      title: master.bookTitle,
      activeVolFile,
      txtExportDir: txtDir,
      master,
      outlineChapters,
      diskChapFiles,
      allChapters,
      catalog: [...skills, ...settingChips, ...(sidecar.customChips || [])],
      styleLibraries,
      sidecar,
    };
  }

  async saveSidecarState(bookId, sidecar) {
    await this.ensureDirs();
    const statePath = this.getSidecarStatePath(bookId);
    await fs.writeFile(statePath, JSON.stringify(sidecar, null, 2), 'utf-8');
    return sidecar;
  }

  async resetCleanAutoLayout(bookId) {
    const book = await this.loadBook(bookId);
    const sc = book.sidecar;
    const chapCards = Object.values(sc.stations || {}).filter((s) => s.type === 'card');
    const coords = buildCleanCanvasCoords(chapCards.map((c) => c.id));

    sc.masterNodePos = coords.masterPos;
    sc.outputPodPos = coords.outputPod;
    sc.vaultNodePos = coords.vaultPod;
    if (sc.stations.agent_a) Object.assign(sc.stations.agent_a, coords.agentA);
    if (sc.stations.agent_b) Object.assign(sc.stations.agent_b, coords.agentB);
    if (sc.stations.agent_c) Object.assign(sc.stations.agent_c, coords.agentC);
    chapCards.forEach((c) => {
      if (coords.chapCards[c.id]) Object.assign(c, coords.chapCards[c.id]);
    });

      // Place any custom model stations neatly below outputPod in Col 4
    const extraModels = Object.values(sc.stations || {}).filter(
      (s) => s.type === 'model' && !['agent_a', 'agent_b', 'agent_c'].includes(s.id)
    );
    extraModels.forEach((m, idx) => {
      m.x = 1162;
      m.y = 462 + idx * 360;
    });

    await this.saveSidecarState(book.id, sc);
    return await this.loadBook(book.id);
  }

  async spawnChapterCardOnCanvas(bookId, targetChapterId = '') {
    const book = await this.loadBook(bookId);
    const sc = book.sidecar;

    let cid = targetChapterId;
    if (!cid) {
      const maxNum = book.allChapters.reduce((m, c) => Math.max(m, c.num), 0);
      cid = formatChapId(maxNum + 1);
    }

    const cardKey = `card_${cid}`;
    if (!sc.stations[cardKey]) {
      const existingCards = Object.values(sc.stations).filter((s) => s.type === 'card');
      const firstProtag = book.catalog.find((c) => c.sub === '主角团')?.id;
      sc.stations[cardKey] = {
        id: cardKey,
        type: 'card',
        chapterId: cid,
        roleBadge: '画布并列细纲卡 (点 ● 端口连线写手B)',
        title: `📋 ${cid} 细纲与晶核舱`,
        blindBoxProtected: true,
        maxTokens: 4500,
        baseTokens: 360,
        baseDesc: '独立排纲与挂载晶核',
        x: 396,
        y: 20 + existingCards.length * 442,
        skills: [],
        settings: firstProtag ? [firstProtag] : [],
      };
    }

    if (!(sc.plannedQueue || []).includes(cid)) {
      sc.plannedQueue = [...(sc.plannedQueue || []), cid];
    }
    sc.activeChapterId = cid;
    sc.wiredChapCardId = cardKey;
    if (sc.stations.agent_b) sc.stations.agent_b.inheritsCard = cardKey;

    await this.saveSidecarState(book.id, sc);
    return await this.loadBook(book.id);
  }

  async spawnCustomModelStation(bookId, { title, model } = {}) {
    const book = await this.loadBook(bookId);
    const sc = book.sidecar;
    const id = `model_${Date.now().toString().slice(-5)}`;
    const extraCount = Object.values(sc.stations).filter((s) => s.type === 'model').length;
    sc.stations[id] = {
      id,
      type: 'model',
      roleBadge: '自定义扩展模型工位',
      title: title || `🤖 扩展模型工位 #${Math.max(1, extraCount - 2)}`,
      model: model || 'DeepSeek V3.2 (市井味)',
      models: ['Gemini 4 Argon (主力文学)', 'Gemini 4 Neon (High)', 'Claude Opus 5.5', 'DeepSeek V3.2 (市井味)', 'DeepSeek R1'],
      blindBoxProtected: false,
      maxTokens: 10000,
      baseTokens: 400,
      baseDesc: '自由拖入 Skill 与设定晶核组合专用智能体',
      x: 1162,
      y: 462 + Math.max(0, extraCount - 3) * 350,
      skills: ['micro_antiai'],
      settings: [],
    };
    await this.saveSidecarState(book.id, sc);
    return await this.loadBook(book.id);
  }

  async removeCanvasStation(bookId, stationId) {
    if (['agent_a', 'agent_b', 'agent_c'].includes(stationId)) {
      throw new Error('核心三工位不可移除');
    }
    const book = await this.loadBook(bookId);
    const sc = book.sidecar;
    const target = sc.stations?.[stationId];
    if (!target) return book;

    if (target.type === 'card') {
      const allCards = Object.values(sc.stations).filter((s) => s.type === 'card');
      if (allCards.length <= 1) throw new Error('画布至少需保留 1 张章节细纲卡');
    }
    delete sc.stations[stationId];

    if (sc.wiredChapCardId === stationId) {
      const fallbackCard = Object.values(sc.stations).find((s) => s.type === 'card');
      if (fallbackCard) {
        sc.wiredChapCardId = fallbackCard.id;
        sc.activeChapterId = fallbackCard.chapterId;
        if (sc.stations.agent_b) sc.stations.agent_b.inheritsCard = fallbackCard.id;
      }
    }
    await this.saveSidecarState(book.id, sc);
    return await this.loadBook(book.id);
  }

  async wireChapterCardToWriter(bookId, cardStationId) {
    const book = await this.loadBook(bookId);
    const sc = book.sidecar;
    const card = sc.stations?.[cardStationId];
    if (!card || card.type !== 'card') throw new Error('无效章节卡');
    sc.wiredChapCardId = cardStationId;
    sc.activeChapterId = card.chapterId;
    if (sc.stations.agent_b) sc.stations.agent_b.inheritsCard = cardStationId;
    await this.saveSidecarState(book.id, sc);
    return await this.loadBook(book.id);
  }

  async upsertChapterOutline(bookId, outlinePatch) {
    const book = await this.loadBook(bookId);
    const cid = outlinePatch.id || book.sidecar.activeChapterId;
    const prev = book.sidecar.outlineDrafts?.[cid] || {};
    const merged = {
      ...prev,
      id: cid,
      title: outlinePatch.title ?? prev.title ?? '',
      targetWords: Number(outlinePatch.targetWords || prev.targetWords || 4500),
      outlineMode: outlinePatch.outlineMode || prev.outlineMode || 'steps',
      qi: outlinePatch.qi ?? prev.qi ?? '',
      cheng: outlinePatch.cheng ?? prev.cheng ?? '',
      zhuan: outlinePatch.zhuan ?? prev.zhuan ?? '',
      he: outlinePatch.he ?? prev.he ?? '',
      freeOutline: outlinePatch.freeOutline ?? prev.freeOutline ?? '',
    };

    book.sidecar.outlineDrafts = { ...(book.sidecar.outlineDrafts || {}), [cid]: merged };
    if (!(book.sidecar.plannedQueue || []).includes(cid)) {
      book.sidecar.plannedQueue = [...(book.sidecar.plannedQueue || []), cid];
    }
    await this.saveSidecarState(book.id, book.sidecar);

    const hasContent = Boolean(merged.qi || merged.cheng || merged.zhuan || merged.he || merged.freeOutline);
    if (hasContent) {
      const bookDir = resolveSafeSubPath(this.novelsRoot, book.id);
      const volPath = resolveSafeSubPath(path.join(bookDir, 'outlines'), book.activeVolFile);
      const volRaw = existsSync(volPath) ? await fs.readFile(volPath, 'utf-8') : `# 当前卷细纲\n\n`;
      const cleanTitle = merged.title ? `《${merged.title.replace(/^《|》$/g, '')}》` : `《${cid}》`;
      const blockLines = [`### ${cid}：${cleanTitle}`];
      if (merged.outlineMode === 'free' && merged.freeOutline && !merged.qi) {
        blockLines.push(`- **起**：${merged.freeOutline.replace(/\r?\n/g, ' ')}`);
      } else {
        if (merged.qi) blockLines.push(`- **起**：${merged.qi}`);
        if (merged.cheng) blockLines.push(`- **承**：${merged.cheng}`);
        if (merged.zhuan) blockLines.push(`- **转**：${merged.zhuan}`);
        if (merged.he) blockLines.push(`- **合**：${merged.he}`);
      }
      const newBlock = blockLines.join('\n');

      const re = new RegExp(`^###\\s+${cid}\\b[\\s\\S]*?(?=^###\\s+|^##\\s+|$)`, 'm');
      const nextVol = re.test(volRaw)
        ? volRaw.replace(re, `${newBlock}\n\n`)
        : `${volRaw.trimEnd()}\n\n${newBlock}\n`;
      await fs.writeFile(volPath, nextVol, 'utf-8');
    }

    return await this.loadBook(book.id);
  }

  async exportChapterTxt(bookId, { chapterId, title, content }) {
    const globalSettings = await this.getGlobalSettings();
    const book = await this.loadBook(bookId);
    const cid = chapterId || book.sidecar.activeChapterId;
    const chapObj = book.allChapters.find((c) => c.id === cid);

    let rawProse = content;
    if (!rawProse && cid === book.sidecar.stagingDraft?.chapterId && book.sidecar.stagingDraft?.content) {
      rawProse = book.sidecar.stagingDraft.content;
    }
    if (!rawProse) {
      const loaded = await this.loadChapterOnDemand(book.id, cid);
      rawProse = loaded.rawText;
    }
    const cleanBody = stripXmlSkeletonTags(rawProse || '')
      .replace(/^#\s+.+\r?\n+/, '')
      .trim();

    if (!cleanBody) {
      throw new Error('当前成稿内容为空，请先点击「▶ 启动开写」或在成稿舱输入正文后再导出 TXT');
    }

    const finalTitle = sanitizeFileTitle(title || chapObj?.title || `第${parseChapNum(cid)}章`);
    const numPadded = String(parseChapNum(cid)).padStart(4, '0');

    const bookDir = resolveSafeSubPath(this.novelsRoot, book.id);
    const mdPath = resolveSafeSubPath(path.join(bookDir, 'chapters'), `${cid}.md`);
    await fs.writeFile(mdPath, `# ${finalTitle}\n\n${cleanBody}\n`, 'utf-8');

    const txtDir = this.getTxtExportDir(book.id, globalSettings);
    await fs.mkdir(txtDir, { recursive: true });
    const txtFileName = `第${numPadded}章_${finalTitle}.txt`;
    const txtPath = path.join(txtDir, txtFileName);
    const txtFormatted = `第${parseChapNum(cid)}章 ${finalTitle}\r\n\r\n` +
      cleanBody
        .split(/\r?\n/)
        .map((ln) => ln.trim())
        .filter(Boolean)
        .map((ln) => `　　${ln}`)
        .join('\r\n\r\n') +
      '\r\n';
    await fs.writeFile(txtPath, txtFormatted, 'utf-8');

    const wordCount = cleanBody.replace(/\s+/g, '').length;
    book.sidecar.stagingDraft = {
      ...(book.sidecar.stagingDraft || {}),
      chapterId: cid,
      title: finalTitle,
      content: cleanBody,
      status: 'ready',
      txtExported: true,
      txtPath,
    };
    book.sidecar.archivedVault = {
      ...(book.sidecar.archivedVault || {}),
      [cid]: {
        ...(book.sidecar.archivedVault?.[cid] || {}),
        words: wordCount,
        txtExported: true,
        txtPath,
      },
    };
    await this.saveSidecarState(book.id, book.sidecar);

    return { txtPath, txtFileName, mdPath, words: wordCount, book: await this.loadBook(book.id) };
  }

  async archiveAndAdvanceChapter(bookId, { chapterId, title, content, autoCleanTemp = true } = {}) {
    let book = await this.loadBook(bookId);
    const cid = chapterId || book.sidecar.activeChapterId;
    const prose = String(content ?? book.sidecar.stagingDraft?.content ?? '').trim();

    let exportedInfo = null;
    if (prose) {
      exportedInfo = await this.exportChapterTxt(book.id, { chapterId: cid, title, content: prose });
      book = exportedInfo.book;
    }

    const cleanWords = prose
      ? stripXmlSkeletonTags(prose).replace(/\s+/g, '').length
      : (book.allChapters.find((c) => c.id === cid)?.words || 0);

    // 1. Seal into Vault
    book.sidecar.archivedVault = {
      ...(book.sidecar.archivedVault || {}),
      [cid]: {
        archivedAt: new Date().toISOString(),
        words: cleanWords,
        txtExported: true,
        txtPath: exportedInfo?.txtPath || book.sidecar.archivedVault?.[cid]?.txtPath || '',
      },
    };

    // 2. Advance prev-chapter anchor
    book.sidecar.prevChapterAnchor = cid;

    // 3. Find or advance next chapter card on canvas!
    const nextId = formatChapId(parseChapNum(cid) + 1);
    const activeCardId = book.sidecar.wiredChapCardId;
    const existingNextCard = Object.values(book.sidecar.stations || {}).find(
      (s) => s.type === 'card' && s.chapterId === nextId
    );

    if (existingNextCard) {
      // Automatically switch wire to the already-laid-out next chapter card on canvas!
      if (activeCardId && book.sidecar.stations[activeCardId] && activeCardId !== existingNextCard.id) {
        delete book.sidecar.stations[activeCardId]; // Tidy archived card off active column
      }
      book.sidecar.wiredChapCardId = existingNextCard.id;
      if (book.sidecar.stations.agent_b) book.sidecar.stations.agent_b.inheritsCard = existingNextCard.id;
      // Also spawn one more lookahead card (`ch_(N+2)`) so multi-chapter pipeline keeps flowing!
      const lookaheadId = formatChapId(parseChapNum(nextId) + 1);
      const lookKey = `card_${lookaheadId}`;
      if (!book.sidecar.stations[lookKey]) {
        existingNextCard.y = 20;
        book.sidecar.stations[lookKey] = {
          id: lookKey,
          type: 'card',
          chapterId: lookaheadId,
          roleBadge: '后续预排章节卡 (点 ● 端口可切入)',
          title: `📋 ${lookaheadId} 预排细纲舱`,
          blindBoxProtected: true,
          maxTokens: 4500,
          baseTokens: 360,
          baseDesc: '支持多章同画布并列排纲',
          x: existingNextCard.x,
          y: 462,
          skills: [],
          settings: [...(existingNextCard.settings || []).slice(0, 2)],
        };
      }
    } else if (activeCardId && book.sidecar.stations[activeCardId]) {
      const card = book.sidecar.stations[activeCardId];
      card.chapterId = nextId;
      card.title = `📋 ${nextId} 细纲与晶核舱`;
      if (autoCleanTemp) {
        const customSet = new Set((book.sidecar.customChips || []).map((c) => c.id));
        card.settings = (card.settings || []).filter((id) => !customSet.has(id));
      }
    }

    if (!(book.sidecar.plannedQueue || []).includes(nextId)) {
      book.sidecar.plannedQueue = [...(book.sidecar.plannedQueue || []), nextId];
    }
    book.sidecar.activeChapterId = nextId;
    book.sidecar.stagingDraft = {
      chapterId: nextId,
      title: '',
      content: '',
      status: 'idle',
      txtExported: false,
      txtPath: '',
    };
    if (autoCleanTemp && book.sidecar.cardChats) {
      // Zero residual memory for Window B Writer when entering a new chapter!
      book.sidecar.cardChats.agent_b = { linkedConvId: '', messages: [] };
    }

    await this.saveSidecarState(book.id, book.sidecar);
    return { archivedChapterId: cid, nextChapterId: nextId, words: cleanWords, book: await this.loadBook(book.id) };
  }

  async deliverGeneratedDraft(bookId, { chapterId, title, content }) {
    const book = await this.loadBook(bookId);
    const cid = chapterId || book.sidecar.activeChapterId;
    const clean = stripXmlSkeletonTags(content || '');
    book.sidecar.stagingDraft = {
      chapterId: cid,
      title: title || book.allChapters.find((c) => c.id === cid)?.title || cid,
      content: clean,
      status: 'ready',
      txtExported: false,
      txtPath: '',
    };
    await this.saveSidecarState(book.id, book.sidecar);
    return { rhythm: analyzeChapterRhythm(clean), book: await this.loadBook(book.id) };
  }

  async loadChapterOnDemand(bookId, chapterFileOrId) {
    const bookDir = resolveSafeSubPath(this.novelsRoot, bookId);
    const fname = chapterFileOrId.endsWith('.md') ? chapterFileOrId : `${chapterFileOrId}.md`;
    const chapPath = resolveSafeSubPath(path.join(bookDir, 'chapters'), fname);
    if (!existsSync(chapPath)) {
      return { exists: false, fileName: fname, rawText: '', rhythm: analyzeChapterRhythm('') };
    }
    const rawText = await fs.readFile(chapPath, 'utf-8');
    return { exists: true, fileName: fname, rawText, rhythm: analyzeChapterRhythm(rawText) };
  }

  async saveChapterManuscript(bookId, chapterFileOrId, content) {
    const bookDir = resolveSafeSubPath(this.novelsRoot, bookId);
    const fname = chapterFileOrId.endsWith('.md') ? chapterFileOrId : `${chapterFileOrId}.md`;
    const chapPath = resolveSafeSubPath(path.join(bookDir, 'chapters'), fname);
    await fs.writeFile(chapPath, String(content ?? ''), 'utf-8');
    return await this.loadChapterOnDemand(bookId, fname);
  }

  async clearProtagonistTempState(bookId, fileName) {
    const bookDir = resolveSafeSubPath(this.novelsRoot, bookId);
    const target = resolveSafeSubPath(path.join(bookDir, 'cards', '主角团档案'), fileName);
    if (!existsSync(target)) throw new Error(`角色卡不存在: ${fileName}`);
    const raw = await fs.readFile(target, 'utf-8');
    const filtered = raw
      .split(/\r?\n/)
      .filter((ln) => !/^-\s+\*\*【?临时动态/.test(ln.trim()))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n');
    await fs.writeFile(target, filtered, 'utf-8');
    return await this.loadBook(bookId);
  }

  async appendRuleReflowNote(bookId, { targetSub, targetName, noteText }) {
    const cleanNote = String(noteText || '').trim().replace(/^注\s*[：:]\s*/, '');
    if (!cleanNote) throw new Error('注记内容不能为空');
    const bookDir = resolveSafeSubPath(this.novelsRoot, bookId);

    if (targetSub === '主角团') {
      const protagDir = path.join(bookDir, 'cards', '主角团档案');
      const cleanName = targetName.replace(/^@/, '').trim();
      const target = resolveSafeSubPath(protagDir, `${cleanName}.md`);
      if (existsSync(target)) {
        const raw = await fs.readFile(target, 'utf-8');
        await fs.writeFile(target, `${raw.trimEnd()}\n- **注**：${cleanNote}\n`, 'utf-8');
        return await this.loadBook(bookId);
      }
    }

    const mechPath = resolveSafeSubPath(path.join(bookDir, 'cards'), '机制设定.md');
    const raw = existsSync(mechPath) ? await fs.readFile(mechPath, 'utf-8') : '# 核心机制与硬规则（`cards/机制设定.md`）\n\n';
    await fs.writeFile(mechPath, `${raw.trimEnd()}\n- **${targetName || '补充边界'}**：按既有设定执行。**注：${cleanNote}**\n`, 'utf-8');
    return await this.loadBook(bookId);
  }

  async loadStyleForgeData(libId = 'style_assembler') {
    const safeLib = path.basename(libId);
    const libDir = resolveSafeSubPath(this.workspaceRoot, safeLib);
    const matrixPath = path.join(libDir, 'dataset_v1', 'coverage_matrix.json');
    const groupsPath = path.join(libDir, 'library_v1', 'sentence_groups.yaml');

    let matrixData = null;
    if (existsSync(matrixPath)) {
      try {
        matrixData = JSON.parse(await fs.readFile(matrixPath, 'utf-8'));
      } catch {
        matrixData = null;
      }
    }

    const sampleGroups = [];
    if (existsSync(groupsPath)) {
      const rawG = await fs.readFile(groupsPath, 'utf-8').catch(() => '');
      const blocks = rawG.split(/^- id:\s*/m).slice(1, 9);
      for (const b of blocks) {
        const id = (b.split(/\r?\n/)[0] || '').trim();
        const pat = (b.match(/pattern:\s*(.+)/)?.[1] || '').trim();
        const skel = (b.match(/layout_skeleton:\s*(.+)/)?.[1] || '').replace(/^'|'$/g, '').trim();
        const freq = Number(b.match(/train_freq:\s*(\d+)/)?.[1] || 0);
        const spread = Number(b.match(/situation_count:\s*(\d+)/)?.[1] || 0);
        sampleGroups.push({ id, pattern: pat, skeleton: skel, freq, spread });
      }
    }

    return {
      libId: safeLib,
      hasRealMatrix: Boolean(matrixData),
      version: matrixData?.version || 'v1.0',
      scope: matrixData?.applicable_scope || '通用长篇语料',
      totalSamples: matrixData?.sft_summary?.total_samples || 0,
      dpoPairs: matrixData?.dpo_summary?.chosen_verify_pass_count || 200,
      allGatesPassed: matrixData?.hard_security_and_quality_gates?.all_gates_passed ?? true,
      matrixCounts: matrixData?.matrix_5x10_audit?.matrix_counts_all || null,
      sampleGroups,
    };
  }

  async compileStationPrompt(bookId, stationId = 'agent_b', { includePrevProseForDirectApi = false } = {}) {
    const book = await this.loadBook(bookId);
    const st = book.sidecar.stations?.[stationId];
    if (!st) throw new Error(`未知工位: ${stationId}`);

    const map = new Map(book.catalog.map((c) => [c.id, c]));
    const wiredCard = st.inheritsCard ? book.sidecar.stations?.[st.inheritsCard] : null;
    const activeChapId = wiredCard?.chapterId || st.chapterId || book.sidecar.activeChapterId || 'ch_0001';
    const chapObj = book.allChapters.find((c) => c.id === activeChapId) || {};

    const chapNum = parseChapNum(activeChapId);
    const prevAnchor = book.sidecar.prevChapterAnchor || (chapNum > 1 ? formatChapId(chapNum - 1) : '');
    const prevFile = prevAnchor ? `chapters/${prevAnchor}.md` : '无（本书开篇首章）';

    const mountedSkills = (st.skills || []).map((id) => map.get(id)).filter(Boolean);
    const directSettings = (st.settings || []).map((id) => map.get(id)).filter(Boolean);
    const cardSettings = wiredCard
      ? (wiredCard.settings || []).map((id) => map.get(id)).filter(Boolean)
      : [];

    if (st.blindBoxProtected) {
      for (const item of [...mountedSkills, ...directSettings, ...cardSettings]) {
        if (item.secret || item.windowAOnly) {
          throw new Error(`盲盒防火墙拦截：${item.name} 严禁进入窗口 B 编译结果！`);
        }
      }
    }

    if (stationId === 'agent_b') {
      const allSettings = [...cardSettings, ...directSettings];
      const chars = allSettings.filter((x) => x.sub === '主角团' || x.sub === '配角卡');
      const mechs = allSettings.filter((x) => x.sub !== '主角团' && x.sub !== '配角卡');
      const targetWords = chapObj.targetWords || 4500;

      const outlineLines = chapObj.outlineMode === 'free' && chapObj.freeOutline
        ? [`- 本章核心细纲：${chapObj.freeOutline}`]
        : [
            `- 起：${chapObj.qi || '（请先在细纲舱填入起部）'}`,
            `- 承：${chapObj.cheng || '（请先在细纲舱填入承部）'}`,
            `- 转：${chapObj.zhuan || '（请先在细纲舱填入转部）'}`,
            `- 合：${chapObj.he || '（请先在细纲舱填入合部）'}`,
          ];

      const lines = [
        `【${activeChapId}${chapObj.title ? ` 《${chapObj.title}》` : ''} 写作指令】（请先全读上一章正文 ${prevFile} 衔接画面与节奏，严禁读取 outlines/ 或无关设定；写完后请调用 inkloom_deliver_draft 工具将成稿回填至墨枢产出舱）`,
        `- 指定写手参考引擎：${st.model || '主力文学模型'}`,
        `- 字数与厚度确认：本章要求 ${targetWords} 字；若评估细纲内容厚度不足以支撑该篇幅，严禁心理独白注水，请先停笔报缺。`,
        ...outlineLines,
        `- 角色表现分寸（按插槽顺序）：${chars.length ? chars.map((c) => c.snippet).join('；') : '按细纲出场角色侧写'}`,
      ];
      if (mechs.length) {
        lines.push(`- 涉及机制与临时凝晶（按插槽顺序）：${mechs.map((m) => m.snippet).join('；')}`);
      }
      if (mountedSkills.length) {
        lines.push('', '【激活文风与词法插槽约束】');
        mountedSkills.forEach((sk, i) => lines.push(`${i + 1}. ${sk.snippet}`));
      }

      if (includePrevProseForDirectApi && prevAnchor) {
        const prevLoaded = await this.loadChapterOnDemand(book.id, prevAnchor).catch(() => null);
        if (prevLoaded?.exists && prevLoaded.rawText) {
          lines.push('', `【上一章 (${prevAnchor}) 收尾衔接原文节选】`, prevLoaded.rawText.slice(-3800));
        }
      }
      return lines.join('\n');
    }

    return [
      `# 工位编译快照：${st.title} (${st.model || ''})`,
      '## 已插载技能棱镜',
      ...(mountedSkills.length ? mountedSkills.map((s) => `- ${s.snippet}`) : ['- （无外置技能）']),
      '## 已插载设定晶核',
      `- [底盘] ${st.baseDesc}`,
      ...directSettings.map((c) => `- ${c.snippet}`),
    ].join('\n');
  }

  /* ==================== PER-CARD ISOLATED COMPANION CHAT ENGINE ==================== */
  ensureCardChatSlot(sidecar, nodeId) {
    if (!sidecar.cardChats) sidecar.cardChats = {};
    if (!sidecar.cardChats[nodeId]) {
      sidecar.cardChats[nodeId] = { linkedConvId: '', messages: [] };
    }
    return sidecar.cardChats[nodeId];
  }

  async compileCardChatContext(bookId, nodeId) {
    const book = await this.loadBook(bookId);
    const st = book.sidecar.stations?.[nodeId];
    if (!st) throw new Error(`未知画布卡片工位: ${nodeId}`);

    const map = new Map(book.catalog.map((c) => [c.id, c]));
    const wiredCard = book.sidecar.wiredChapCardId
      ? book.sidecar.stations?.[book.sidecar.wiredChapCardId]
      : null;

    const mountedSkills = (st.skills || []).map((id) => map.get(id)).filter(Boolean);
    const directSettings = (st.settings || []).map((id) => map.get(id)).filter(Boolean);

    // Enforce blind-box physical firewall!
    if (st.blindBoxProtected) {
      for (const item of [...mountedSkills, ...directSettings]) {
        if (item.secret || item.windowAOnly) {
          throw new Error(`盲盒防火墙拦截：「${item.name}」严禁进入受保护工位对话！`);
        }
      }
    }

    // 1. Window A Architect (`agent_a`) — Full MASTER + Outlines + Secrets, ZERO chapters/ prose!
    if (nodeId === 'agent_a') {
      const targetChapId = wiredCard?.chapterId || book.sidecar.activeChapterId;
      const curChap = book.allChapters.find((c) => c.id === targetChapId) || {};
      const recentOutlines = book.outlineChapters.slice(-4).map(
        (c) => `### ${c.id} 《${c.title}》\n- 起：${c.qi}\n- 承：${c.cheng}\n- 转：${c.zhuan}\n- 合：${c.he}`
      );
      const sysLines = [
        `你是《${book.title}》的【窗口 A · 总控架构师】（${st.model || ''}）。`,
        '【核心铁律】：严禁读取或臆测 chapters/ 具体正文字句，仅以总纲 MASTER、分卷大纲与已挂载的暗线/盘口晶核为唯一真值，与作者讨论剧情走向、人物关系或构思单章细纲。',
        '当你给出或修改单章细纲时，请清晰使用如下四步格式输出（方便作者一键填入章节卡）：',
        '- 起：...',
        '- 承：...',
        '- 转：...',
        '- 合：...',
        '',
        '【全书三句核心定调】',
        ...(book.master.tones || []).map((t) => `- ${t}`),
        '',
        '【分卷主线脉络】',
        ...(book.master.volumes || []).map((v) => `- ${v}`),
        '',
        '【当前本卡已插载晶核（暗线/势力/技能）】',
        ...mountedSkills.map((s) => `- ${s.snippet}`),
        ...directSettings.map((c) => `- ${c.snippet}`),
        '',
        `【近期章节细纲参考（${book.activeVolFile}）】`,
        ...(recentOutlines.length ? recentOutlines : ['（暂无近期细纲）']),
        '',
        `【当前连线待排章节：${targetChapId} 《${curChap.title || ''}》】`,
        `当前草稿 -> 起：${curChap.qi || '空'} ｜ 承：${curChap.cheng || '空'} ｜ 转：${curChap.zhuan || '空'} ｜ 合：${curChap.he || '空'}`,
      ];
      return {
        nodeTitle: st.title,
        isolationLabel: '🛡️ 窗口A总控域（含暗线 · 禁读正文）',
        targetChapterId: targetChapId,
        systemPrompt: sysLines.join('\n'),
      };
    }

    // 2. Parallel Chapter Card (`card_ch_XXXX`) — Dedicated Single-Chapter Outline & Crystal Co-Planner
    if (st.type === 'card') {
      const cid = st.chapterId || book.sidecar.activeChapterId;
      const curChap = book.allChapters.find((c) => c.id === cid) || {};
      const sysLines = [
        `你是《${book.title}》第 ${parseChapNum(cid)} 章（${cid}）的【单章细纲与战术推演助手】。`,
        '职责：协助作者打磨本章的【起/承/转/合】四步细纲、冲突节奏、信息差兑现与章末钩子，或评估当前细纲能否撑起目标字数（拒绝注水）。',
        '若输出修改后的四步细纲，请务必使用标准行首格式：',
        '- 起：...',
        '- 承：...',
        '- 转：...',
        '- 合：...',
        '',
        '【全书核心基调】',
        ...(book.master.tones || []).map((t) => `- ${t}`),
        '',
        `【本卡 (${cid} 《${curChap.title || ''}》) 当前细纲状态（目标 ${curChap.targetWords || 4500} 字）】`,
        `- 起：${curChap.qi || '（待填）'}`,
        `- 承：${curChap.cheng || '（待填）'}`,
        `- 转：${curChap.zhuan || '（待填）'}`,
        `- 合：${curChap.he || '（待填）'}`,
        ...(curChap.freeOutline ? [`- 自由构想：${curChap.freeOutline}`] : []),
        '',
        '【本章卡槽已装载的出场角色与机制晶核】',
        ...(directSettings.length ? directSettings.map((c) => `- ${c.snippet}`) : ['- （暂未挂载晶核）']),
      ];
      return {
        nodeTitle: st.title,
        isolationLabel: `📋 ${cid} 专属排纲域（零未爆暗线）`,
        targetChapterId: cid,
        systemPrompt: sysLines.join('\n'),
      };
    }

    // 3. Window B Blind-Box Writer (`agent_b`) — Strict Blind-Box Prose Writer & Rewriter!
    if (nodeId === 'agent_b') {
      const basePack = await this.compileStationPrompt(book.id, 'agent_b', {
        includePrevProseForDirectApi: true,
      });
      const targetChapId = wiredCard?.chapterId || book.sidecar.activeChapterId;
      const draftProse = book.sidecar.stagingDraft?.chapterId === targetChapId
        ? String(book.sidecar.stagingDraft?.content || '').trim()
        : '';
      const cleanDraft = draftProse && !draftProse.startsWith('🤖 ') && !draftProse.startsWith('⚡ ')
        ? draftProse
        : '';

      const sysLines = [
        `你是《${book.title}》的【窗口 B · 零缓存盲盒主笔写手】（${st.model || ''}）。`,
        '职责：严格按照下方已连线章节的细纲与挂载的文风/角色/机制晶核进行正文创作，或按作者要求对局部段落进行精修重写。直接给出高质量正文或干脆利落的改稿方案，绝不说教、绝不使用 AI 陈词滥调。',
        '',
        basePack,
      ];
      if (cleanDraft) {
        sysLines.push('', `【当前成稿产出舱已有正文草稿（共 ${cleanDraft.length} 字，可在此基础上精修/续写）】`, cleanDraft.slice(0, 9000));
      }
      return {
        nodeTitle: st.title,
        isolationLabel: `🔒 窗口B零剧透盲盒（已连 ${targetChapId}）`,
        targetChapterId: targetChapId,
        systemPrompt: sysLines.join('\n'),
      };
    }

    // 4. Auditor C (`agent_c`) or Custom Model Station (`model_*`)
    const targetChapId = wiredCard?.chapterId || book.sidecar.activeChapterId;
    let draftForAudit = String(book.sidecar.stagingDraft?.content || '').trim();
    if (!draftForAudit || draftForAudit.startsWith('🤖 ') || draftForAudit.startsWith('⚡ ')) {
      const prevId = book.sidecar.prevChapterAnchor;
      if (prevId) {
        const loaded = await this.loadChapterOnDemand(book.id, prevId).catch(() => null);
        if (loaded?.rawText) draftForAudit = `（抽检最近归档章 ${prevId}）\n` + loaded.rawText.slice(0, 7000);
      } else {
        draftForAudit = '';
      }
    }

    const sysLines = [
      `你是《${book.title}》画布上的独立智能体工位：【${st.title}】（${st.model || ''} · ${st.roleBadge || ''}）。`,
      '请严格依据本工位插槽中挂载的技能棱镜与设定晶核边界，对成稿或作者提出的问题进行审校、挑刺、润色或提炼新「注：」规则。',
      '',
      '【本卡已挂载技能棱镜】',
      ...(mountedSkills.length ? mountedSkills.map((s) => `- ${s.snippet}`) : ['- （无）']),
      '【本卡已挂载设定与「注：」边界晶核】',
      ...(directSettings.length ? directSettings.map((c) => `- ${c.snippet}`) : ['- （无）']),
    ];
    if (draftForAudit) {
      sysLines.push('', '【供审阅的当前章节成稿内容】', draftForAudit.slice(0, 8500));
    }
    return {
      nodeTitle: st.title,
      isolationLabel: nodeId === 'agent_c' ? '⚖️ 异构独立终审域' : '🤖 扩展专精工位域',
      targetChapterId: targetChapId,
      systemPrompt: sysLines.join('\n'),
    };
  }

  async appendCardUserMessage(bookId, nodeId, userMessage, { addThinkingPlaceholder = false, channel = 'direct_api' } = {}) {
    const book = await this.loadBook(bookId);
    const slot = this.ensureCardChatSlot(book.sidecar, nodeId);
    const now = new Date().toISOString();
    const userMsg = {
      id: `m_${Date.now()}_u`,
      role: 'user',
      content: String(userMessage || '').trim(),
      ts: now,
      status: 'done',
      channel,
    };
    // Remove any stale 'thinking' placeholder first
    slot.messages = (slot.messages || []).filter((m) => m.status !== 'thinking');
    slot.messages.push(userMsg);

    let placeholderId = '';
    if (addThinkingPlaceholder) {
      placeholderId = `m_${Date.now() + 1}_a`;
      slot.messages.push({
        id: placeholderId,
        role: 'assistant',
        content: '🤖 正在结合本卡晶核思考中…',
        ts: now,
        status: 'thinking',
        channel,
      });
    }
    await this.saveSidecarState(book.id, book.sidecar);
    return { book: await this.loadBook(book.id), userMsg, placeholderId };
  }

  async setCardLinkedConversation(bookId, nodeId, convId) {
    const book = await this.loadBook(bookId);
    const slot = this.ensureCardChatSlot(book.sidecar, nodeId);
    slot.linkedConvId = String(convId || '');
    await this.saveSidecarState(book.id, book.sidecar);
    return await this.loadBook(book.id);
  }

  async clearCardChat(bookId, nodeId) {
    const book = await this.loadBook(bookId);
    if (!book.sidecar.cardChats) book.sidecar.cardChats = {};
    book.sidecar.cardChats[nodeId] = { linkedConvId: '', messages: [] };
    await this.saveSidecarState(book.id, book.sidecar);
    return await this.loadBook(book.id);
  }

  async deliverCardReply(bookId, { nodeId, replyText, patchOutline = null, patchDraft = '', convId = '' }) {
    let book = await this.loadBook(bookId);
    const slot = this.ensureCardChatSlot(book.sidecar, nodeId);
    if (convId) slot.linkedConvId = convId;

    const cleanReply = String(replyText || '').trim();
    const thinkingIdx = (slot.messages || []).findIndex((m) => m.status === 'thinking' || m.status === 'streaming');
    const finalMsg = {
      id: thinkingIdx !== -1 ? slot.messages[thinkingIdx].id : `m_${Date.now()}_a`,
      role: 'assistant',
      content: cleanReply,
      ts: new Date().toISOString(),
      status: 'done',
    };
    if (thinkingIdx !== -1) slot.messages[thinkingIdx] = finalMsg;
    else slot.messages.push(finalMsg);

    await this.saveSidecarState(book.id, book.sidecar);

    if (patchOutline && typeof patchOutline === 'object') {
      book = await this.upsertChapterOutline(book.id, patchOutline);
    }
    if (patchDraft && String(patchDraft).trim()) {
      const delivered = await this.deliverGeneratedDraft(book.id, { content: String(patchDraft).trim() });
      book = delivered.book;
    } else {
      book = await this.loadBook(book.id);
    }

    return { book, message: finalMsg };
  }

  async buildAntigravityCardBridgePrompt(bookId, nodeId, userMessage) {
    const book = await this.loadBook(bookId);
    const ctx = await this.compileCardChatContext(book.id, nodeId);
    const slot = this.ensureCardChatSlot(book.sidecar, nodeId);
    const history = (slot.messages || [])
      .filter((m) => m.status === 'done' && m.content)
      .slice(-8)
      .map((m) => `${m.role === 'user' ? '【作者】' : '【本卡AI】'}：${m.content}`);

    return [
      `【墨枢卡片专属伴随对话请求｜bookId="${book.id}"｜nodeId="${nodeId}"｜工位="${ctx.nodeTitle}"】`,
      '请你严格扮演下方卡片工位身份回答作者的问题。',
      `⚠️【回传铁律】：思考完成后，请务必调用 \`inkloom_reply_to_card\` 工具（传入 \`bookId: "${book.id}"\`, \`nodeId: "${nodeId}"\`, \`replyText: 你的完整回复\`；若作者让你直接改好细纲或正文，可一并传入 \`patchOutline\` 或 \`patchDraft\`），将回复气泡直接推送回画布上这张卡片的专属聊天浮窗！`,
      '',
      '================ 本卡物理隔离上下文 ================',
      ctx.systemPrompt,
      '',
      ...(history.length ? ['================ 本卡近期对话记忆 ================', ...history, ''] : []),
      '================ 作者本轮最新指令 ================',
      String(userMessage || '').trim(),
    ].join('\n');
  }
}
