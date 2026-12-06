import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  assertSafeSubPath,
  atomicWriteFile,
  sha256Text,
} from './paths_and_locks.mjs';
import {
  analyzeChapterRhythm,
  evaluateTwoTierHardGate,
} from './gate_and_sanitizer.mjs';
import {
  findPredecessorCompletedChapter,
  getActiveTrunkChapters,
  parseChapNum,
} from './outline_tree.mjs';
import { compileStaticStyleHeader } from './plannotator_workshop.mjs';
import { resolveModelSpec } from './host_bridge.mjs';
import { runDirectLlmGeneration } from '../llm_runner.mjs';

export const MAX_TEMP_SLOT_CHARS_PER_ENTITY = 60;
export const MAX_TEMP_SLOTS_TOTAL_CHARS = 450;
export const MAX_PROPOSAL_CHARS = 40;
export const CARDS_HOT_COLD_CHAR_THRESHOLD = 12000;

export const HandoverOutputSchema = z.object({
  tempSlotPatches: z.record(z.string()).optional().default({}),
  cardProposals: z
    .array(
      z.object({
        targetFile: z.string().default('配角速查.md'),
        entityName: z.string(),
        proposalText: z.string(),
      })
    )
    .optional()
    .default([]),
  nextChapPrecheck: z
    .object({
      passed: z.boolean().default(true),
      estimatedSupportWords: z.number().optional().default(4800),
      issues: z.array(z.string()).optional().default([]),
    })
    .default({ passed: true, estimatedSupportWords: 4800, issues: [] }),
  selectedCardIds: z.array(z.string()).optional().default([]),
  rhythmPoolId: z.string().optional().default(''),
  producerNote: z.string().optional().default(''),
});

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

function parseProtagonistCard(fileName, mdText) {
  const lines = String(mdText || '').split(/\r?\n/);
  const baseName = path.basename(fileName, '.md');
  let name = baseName;
  const bioLines = [];
  let note = '';
  let diskTempState = '';

  for (const raw of lines) {
    const ln = raw.trim();
    if (!ln) continue;
    if (ln.startsWith('# ')) {
      name = ln.slice(2).trim() || baseName;
      continue;
    }
    if (/^-\s+\*\*【?临时动态/.test(ln)) {
      diskTempState = ln.replace(/^-\s+\*\*【?临时动态[^*]*\*\*\s*[：:]?\s*/, '').trim();
      continue;
    }
    if (/^-\s+\*\*注\*\*/.test(ln)) {
      note = ln.replace(/^-\s+\*\*注\*\*\s*[：:]?\s*/, '').trim();
      continue;
    }
    bioLines.push(ln);
  }
  return { fileName, name, bio: bioLines.join(' '), note, diskTempState };
}

/**
 * Loads structured `cards/` WITH `deceased_registry` (`已亡/伏诛备案`) preserved!
 * Fixes v1.x Bug #1 where dead characters were silently dropped!
 */
export async function loadBookCardsV2(bookDir) {
  const cardsDir = path.join(bookDir, 'cards');
  const protagDir = path.join(cardsDir, '主角团档案');
  const cards = [];
  const rawFilesText = [];

  const protagFiles = (await fs.readdir(protagDir).catch(() => []))
    .filter((f) => f.endsWith('.md') && !f.startsWith('.') && !f.startsWith('_') && !f.endsWith('.tmp'))
    .sort();

  for (const pf of protagFiles) {
    const full = path.join(protagDir, pf);
    const raw = await fs.readFile(full, 'utf8').catch(() => '');
    rawFilesText.push(`### [主角团档案/${pf}]\n${raw.trim()}`);
    const p = parseProtagonistCard(pf, raw);
    cards.push({
      id: `protag_${p.name}`,
      type: 'protagonist',
      hotAlways: true,
      sourceFile: `主角团档案/${pf}`,
      name: p.name,
      aliases: extractEntityAliases(p.name),
      desc: p.bio,
      note: p.note,
      diskTempState: p.diskTempState,
      fullText: `【主角团 · ${p.name}】${p.bio}${p.note ? ` 注：${p.note}` : ''}`,
    });
  }

  const cardSources = [
    { file: '机制设定.md', type: 'mechanism', prefix: 'mech', hotAlways: true },
    { file: '人物关系.md', type: 'relation', prefix: 'rel', hotAlways: true },
    { file: '势力速查.md', type: 'faction', prefix: 'fac', hotAlways: false },
    { file: '配角速查.md', type: 'supporting', prefix: 'sup', hotAlways: false },
  ];

  const deceasedNames = [];

  for (const src of cardSources) {
    const fp = path.join(cardsDir, src.file);
    if (!existsSync(fp)) continue;
    const raw = await fs.readFile(fp, 'utf8').catch(() => '');
    rawFilesText.push(`### [${src.file}]\n${raw.trim()}`);
    const bullets = parseBulletEntries(raw);
    bullets.forEach((b, i) => {
      const isDeceased = b.title.includes('已亡') || b.title.includes('伏诛');
      if (isDeceased) {
        // Extract bolded deceased names like **剥皮者**; **铜陵山铁甲领主**
        for (const m of b.fullText.matchAll(/\*\*([^*]+)\*\*/g)) {
          const dn = m[1].trim();
          if (!dn.includes('已亡') && !dn.includes('伏诛')) {
            deceasedNames.push(...extractEntityAliases(dn));
          }
        }
        cards.push({
          id: 'deceased_registry',
          type: 'deceased_registry',
          hotAlways: true,
          sourceFile: src.file,
          name: b.title,
          aliases: deceasedNames,
          desc: b.mainDesc,
          note: b.note,
          fullText: `【死人防复活红线 · ${b.title}】${b.mainDesc}`,
        });
        return;
      }

      cards.push({
        id: `${src.prefix}_${i + 1}`,
        type: src.type,
        hotAlways: src.hotAlways,
        sourceFile: src.file,
        name: b.title,
        aliases: extractEntityAliases(b.title),
        desc: b.mainDesc,
        note: b.note,
        fullText: `【${src.file.replace(/\.md$/i, '')} · ${b.title}】${b.mainDesc}${b.note ? ` ${b.note}` : ''}`,
      });
    });
  }

  const combinedRaw = rawFilesText.join('\n\n');
  return {
    cards,
    deceasedNames: [...new Set(deceasedNames.filter((n) => n.length >= 2))],
    totalRawChars: combinedRaw.length,
    combinedRaw,
  };
}

function extractEntityAliases(rawTitle) {
  const cleaned = String(rawTitle || '').replace(/（[^）]*）|\([^)]*\)/g, ' ');
  const parenInside = [...String(rawTitle || '').matchAll(/[（(]([^）)]+)[）)]/g)].map((m) => m[1]);
  const parts = [...cleaned.split(/[\/、&，,\s]+/), ...parenInside.flatMap((p) => p.split(/[\/、&，,\s]+/))]
    .map((s) => s.replace(/^@/, '').trim())
    .filter((s) => s.length >= 2 && !['未出场', '随皮卡返园中', '大学城取药三人组'].includes(s));
  return [...new Set(parts)];
}

/**
 * Enforces `<= 60` chars per entity slot and `<= 450` chars total per book!
 */
export function mergeAndBoundTempSlots(existingSlots = {}, patches = {}) {
  const next = { ...(existingSlots || {}) };
  for (const [rawEntity, rawVal] of Object.entries(patches || {})) {
    const entity = String(rawEntity || '').trim().slice(0, 24);
    if (!entity) continue;
    const val = String(rawVal ?? '').trim();
    if (!val || val === '无' || val === '已解除' || val === '正常') {
      delete next[entity];
    } else {
      next[entity] = val.slice(0, MAX_TEMP_SLOT_CHARS_PER_ENTITY);
    }
  }

  // Enforce book-wide <= 450 chars cap (keep newest entries first if overflow)
  const entries = Object.entries(next);
  let total = entries.reduce((acc, [k, v]) => acc + k.length + v.length + 2, 0);
  while (total > MAX_TEMP_SLOTS_TOTAL_CHARS && entries.length > 1) {
    const removed = entries.shift();
    total -= removed[0].length + removed[1].length + 2;
  }
  return Object.fromEntries(entries);
}

/**
 * Deduplicates & merges `<= 40` char permanent card proposals into `pendingStagingCards`
 * so consecutive overnight chapters (`N -> N+2 -> N+5`) NEVER forget new characters before author wakes up!
 */
export function upsertPendingStagingCards(existingList = [], newProposals = [], sourceChapterId = '') {
  const list = Array.isArray(existingList) ? [...existingList] : [];
  for (const prop of newProposals || []) {
    const entityName = String(prop?.entityName || '').trim().slice(0, 28);
    const proposalText = String(prop?.proposalText || '').trim().slice(0, MAX_PROPOSAL_CHARS);
    if (!entityName || !proposalText) continue;

    const targetFile = String(prop?.targetFile || '配角速查.md').trim();
    const existingIdx = list.findIndex(
      (item) => item.entityName.toLowerCase() === entityName.toLowerCase() && item.status === 'pending'
    );

    const record = {
      id: existingIdx >= 0 ? list[existingIdx].id : `stg_${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`,
      sourceChapterId,
      targetFile,
      entityName,
      aliases: extractEntityAliases(entityName),
      proposalText,
      status: 'pending',
      updatedAt: new Date().toISOString(),
    };

    if (existingIdx >= 0) list[existingIdx] = record;
    else list.push(record);
  }
  return list;
}

/**
 * Deterministic 0ms Precheck & Semantic Card Scorer (runs BEFORE/ALONGSIDE Flash Producer).
 * Guarantees dead-character resurrection & empty outlines are always caught deterministically!
 */
export function runDeterministicPrecheckAndSelect({
  chapterNode,
  cardsData,
  pendingStagingCards = [],
  pools = [],
}) {
  const outlineText = [chapterNode?.title, chapterNode?.qi, chapterNode?.cheng, chapterNode?.zhuan, chapterNode?.he]
    .filter(Boolean)
    .join('\n');
  const stepLen =
    String(chapterNode?.qi || '').trim().length +
    String(chapterNode?.cheng || '').trim().length +
    String(chapterNode?.zhuan || '').trim().length +
    String(chapterNode?.he || '').trim().length;

  const issues = [];
  if (stepLen < 55) {
    issues.push(`本章四步细纲总字数过薄 (${stepLen} 字 < 55 字)，无法自然撑起 ${chapterNode?.targetWords || 4800} 字大章，强写必灌水`);
  }

  // Check deceased_registry conflicts (unless outline explicitly mentions 尸体/回忆/遗物/旧事/斩杀后)
  const memoryContextRe = /尸体|遗骸|遗物|回忆|想起|前车之鉴|死后|斩杀的|伏诛的|挂在|标本/;
  for (const deadName of cardsData.deceasedNames || []) {
    if (deadName.length >= 2 && outlineText.includes(deadName) && !memoryContextRe.test(outlineText)) {
      issues.push(`防吃书红牌：细纲出现已亡/伏诛角色「${deadName}」活动迹象（请核查是否为回忆/遗物或设定冲突）`);
    }
  }

  // Score cards by alias match in chapter outline
  const scored = [];
  for (const card of cardsData.cards || []) {
    if (card.type === 'deceased_registry') continue;
    let score = 0;
    for (const al of card.aliases || []) {
      if (outlineText.includes(al)) score += 10;
    }
    if (card.type === 'protagonist' && score === 0) {
      score += 3; // Main protagonist baseline
    }
    if (card.type === 'mechanism' && outlineText.match(/核心|电力|炮塔|电网|矿|源石|合成|产线/)) {
      score += 4;
    }
    if (score > 0) scored.push({ id: card.id, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const selectedCardIds = scored.slice(0, 5).map((s) => s.id);
  if (selectedCardIds.length === 0 && cardsData.cards.length > 0) {
    selectedCardIds.push(cardsData.cards[0].id);
  }

  // Also match active `pendingStagingCards`
  const matchedStagingIds = (pendingStagingCards || [])
    .filter((sc) => sc.status === 'pending' && (sc.aliases || [sc.entityName]).some((al) => outlineText.includes(al)))
    .slice(0, 3)
    .map((sc) => sc.id);

  // Match rhythm pool by sceneTags
  let bestPoolId = chapterNode?.rhythmPoolId || '';
  if (!bestPoolId && pools.length > 0) {
    let bestScore = -1;
    for (const pool of pools) {
      let s = 0;
      for (const tag of pool.sceneTags || []) {
        if (outlineText.includes(tag)) s += 5;
      }
      if (/杀|斩|冲|炸|尸|战|突围|围剿|兽/.test(outlineText) && pool.id.includes('action')) s += 3;
      if (/会议|暖棚|食堂|产线|规划|整备|日常/.test(outlineText) && pool.id.includes('base')) s += 3;
      if (/谈判|交易|试探|同盟|博弈|条件/.test(outlineText) && pool.id.includes('intrigue')) s += 3;
      if (s > bestScore) {
        bestScore = s;
        bestPoolId = pool.id;
      }
    }
    bestPoolId = bestPoolId || pools[0].id;
  }

  return {
    passed: issues.length === 0,
    issues,
    selectedCardIds: [...selectedCardIds, ...matchedStagingIds],
    rhythmPoolId: bestPoolId,
  };
}

/**
 * Builds hot/cold tiered `cards/` prompt for Producer so even a 200-chapter novel with >12,000 chars of cards
 * never exceeds Win32 CLI limits!
 */
function buildProducerCardsContext(cardsData, pendingStagingCards = [], outlineText = '') {
  const activePending = (pendingStagingCards || []).filter((c) => c.status === 'pending');
  const pendingBlock = activePending.length
    ? `\n### [待审暂存新设定 pendingStagingCards]\n` +
      activePending.map((c) => `- [ID:${c.id}] **${c.entityName}** (${c.targetFile})：${c.proposalText}`).join('\n')
    : '';

  if (cardsData.totalRawChars <= CARDS_HOT_COLD_CHAR_THRESHOLD) {
    const idCatalog = cardsData.cards
      .map((c) => `- ID="${c.id}" | ${c.fullText}`)
      .join('\n');
    return `${idCatalog}${pendingBlock}`;
  }

  // Hot/cold tiering for huge books (>12,000 chars): keep hotAlways + alias-matched supporting cards in full, summarize cold ones
  const lines = [];
  for (const c of cardsData.cards) {
    const hit = (c.aliases || []).some((al) => outlineText.includes(al));
    if (c.hotAlways || hit) {
      lines.push(`- ID="${c.id}" | ${c.fullText}`);
    } else {
      lines.push(`- ID="${c.id}" [冷备简目] ${c.name}：${c.desc.slice(0, 28)}…`);
    }
  }
  return `${lines.join('\n')}${pendingBlock}`;
}

export function extractProducerJsonFromText(rawText) {
  const text = String(rawText || '').trim();
  const tagMatch = text.match(/<inkloom_handover_json>([\s\S]*?)<\/inkloom_handover_json>/i);
  const candidate = tagMatch
    ? tagMatch[1].trim()
    : text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) {
    throw new Error('制片官未返回有效 JSON 对象');
  }
  const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  return HandoverOutputSchema.parse(parsed);
}

/**
 * Scans a book repository for structural anomalies (e.g., 16B stub `ch_0042.md`, single-line brick `ch_0037.md`,
 * and 46-chapter outline/card lag `ch_0039` vs `ch_0085`).
 */
export async function scanBookLibraryHealth({ bookDir, outlineTree, cardsData }) {
  const chapDir = path.join(bookDir, 'chapters');
  const files = (await fs.readdir(chapDir).catch(() => []))
    .filter((f) => /^ch_\d+\.md$/i.test(f) && !f.startsWith('.'))
    .sort();

  const stubChapters = [];
  const brickChapters = [];
  let maxDiskChapNum = 0;
  let maxDiskChapId = '';

  for (const f of files) {
    const cid = f.replace(/\.md$/i, '');
    const num = parseChapNum(cid);
    const full = path.join(chapDir, f);
    const raw = await fs.readFile(full, 'utf8').catch(() => '');
    const rhythm = analyzeChapterRhythm(raw);

    if (rhythm.netChars < 200) {
      stubChapters.push({ chapterId: cid, fileName: f, netChars: rhythm.netChars, preview: raw.trim().slice(0, 50) });
    } else {
      if (num > maxDiskChapNum) {
        maxDiskChapNum = num;
        maxDiskChapId = cid;
      }
      if (rhythm.netChars >= 1500 && (rhythm.paraCount < 5 || rhythm.maxParaLen > 1200)) {
        brickChapters.push({
          chapterId: cid,
          fileName: f,
          netChars: rhythm.netChars,
          paraCount: rhythm.paraCount,
          maxParaLen: rhythm.maxParaLen,
        });
      }
    }
  }

  // Check highest outlined chapter with real 4-step content
  const trunkChaps = getActiveTrunkChapters(outlineTree);
  const outlinedChaps = trunkChaps.filter((c) => c.qi || c.cheng || c.zhuan || c.he);
  const maxOutlinedNum = outlinedChaps.reduce((m, c) => Math.max(m, parseChapNum(c.chapterId)), 0);
  const lagCount = maxDiskChapNum > maxOutlinedNum ? maxDiskChapNum - maxOutlinedNum : 0;

  return {
    scannedAt: new Date().toISOString(),
    totalChapterFiles: files.length,
    validChapterCount: files.length - stubChapters.length,
    maxDiskChapId,
    maxOutlinedChapId: maxOutlinedNum ? `ch_${String(maxOutlinedNum).padStart(4, '0')}` : '无',
    outlineCardLagChapters: lagCount,
    stubChapters,
    brickChapters,
    cardsCount: cardsData?.cards?.length || 0,
    hasDeceasedRegistry: Boolean(cardsData?.cards?.some((c) => c.type === 'deceased_registry')),
    healthy: stubChapters.length === 0 && brickChapters.length === 0 && lagCount <= 2,
  };
}

/**
 * Compiles the final Two-Segment Dynamic Context (`【静态头部】 + 【动态尾部】`) for the Writer!
 * - Inlines full predecessor chapter prose directly (0 `read_file` tool calls needed!).
 * - Injects ONLY the 2~6 Producer-selected cards + matched `pendingStagingCards` + `<= 450` char `tempSlots`.
 */
export function assembleWriterPromptPackage({
  bookTitle,
  chapterNode,
  skill,
  pool,
  prevChapterId = '',
  prevChapterProse = '',
  selectedCards = [],
  selectedStagingCards = [],
  tempSlots = {},
}) {
  const targetWords = Number(chapterNode.targetWords) || 4800;
  const staticHeader = compileStaticStyleHeader({ skill, pool, targetWords });

  const tempEntries = Object.entries(tempSlots || {});
  const tempBlock = tempEntries.length
    ? tempEntries.map(([k, v]) => `- 【${k}】：${v}`).join('\n')
    : '- （当前无特殊伤势或紧迫倒计时状态）';

  const cardsBlock = [
    ...selectedCards.map((c) => `- ${c.fullText}`),
    ...selectedStagingCards.map((sc) => `- 【待审暂存新设定 · ${sc.entityName}】(${sc.targetFile})：${sc.proposalText}`),
  ].join('\n');

  // Keep prevChapterProse within safe CLI budget if ultra-long (>7500 chars) while preserving full ending continuity
  const cleanPrev = String(prevChapterProse || '').trim();
  const boundedPrev = cleanPrev.length > 7200 ? `…（前略）\n\n${cleanPrev.slice(-7000)}` : cleanPrev;

  const dynamicTail = [
    '<本章创作动态任务包>',
    `【书名】《${String(bookTitle || '').replace(/^《|》$/g, '')}》`,
    `【目标章节】${chapterNode.chapterId} 《${String(chapterNode.title || chapterNode.chapterId).replace(/^《|》$/g, '')}》`,
    `【目标篇幅】约 ${targetWords} 字（硬门禁合格区间：${Math.round(targetWords * 0.72)} ~ ${Math.round(targetWords * 1.45)} 净字）`,
    '',
    '## 一、 本章【起 / 承 / 转 / 合】四步细纲（必须完整演透，严禁提前收束或灌水）',
    `- **起**：${chapterNode.qi || '（按主线自然起势）'}`,
    `- **承**：${chapterNode.cheng || '（推进中段博弈）'}`,
    `- **转**：${chapterNode.zhuan || '（爆发核心冲突转折）'}`,
    `- **合**：${chapterNode.he || '（稳落章末钩子）'}`,
    chapterNode.extraNotes ? `- **补充要求**：${chapterNode.extraNotes}` : '',
    '',
    '## 二、 制片官精选出场设定与「注：」硬边界（严禁违背）',
    cardsBlock || '- （按细纲自然侧写）',
    '',
    '## 三、 当前即时动态覆写槽（伤势 / 物资余量 / 位置）',
    tempBlock,
    '',
    prevChapterId && boundedPrev
      ? `## 四、 前驱已完成章（${prevChapterId}）完整原文（请严密衔接结尾画面、时间与语气，严禁重抄上章段落！）\n<上一章原文>\n${boundedPrev}\n</上一章原文>`
      : '## 四、 前驱章节\n本书开篇首章，直接切入第一幕画面。',
    '',
    `请现在直接以「# 第${parseChapNum(chapterNode.chapterId)}章 ${String(chapterNode.title || '').replace(/^《|》$|^第\s*\d+\s*章\s*/g, '')}」作为首行开始输出纯净小说正文：`,
    '</本章创作动态任务包>',
  ]
    .filter(Boolean)
    .join('\n');

  const fullPrompt = [
    '<inkloom_task>',
    '【零工具单轮直出铁律：严禁调用 read_file、grep、run_command 或加载任何 SKILL.md！所有创作素材均已完整内联于下方，请在第一轮直接输出纯章节正文（若细纲缺失无法动笔则输出 <inkloom_abort reason="..."/>），严禁任何寒暄或代码块围栏！】',
    staticHeader.text,
    '',
    dynamicTail,
    '</inkloom_task>',
  ].join('\n');
  return {
    systemInstructions: staticHeader.text,
    userDynamicInput: dynamicTail,
    combinedPrompt: fullPrompt,
    stats: {
      staticChars: staticHeader.charCount,
      dynamicChars: dynamicTail.length,
      totalChars: fullPrompt.length,
      selectedCardCount: selectedCards.length + selectedStagingCards.length,
    },
  };
}

/**
 * Manages connected Chrome MV3 Extension + Native Messaging Track B Bridge,
 * enforcing Dual-Project Anti-Billing Isolation & 0-Retry Freeze on 429/403!
 */
export class TrackBBridgeHub {
  constructor({ eventHub }) {
    this.eventHub = eventHub;
    this.frozen = false;
    this.freezeReason = '';
    this.frozenAt = null;
    this.lastHeartbeatAt = 0;
    this.extensionVersion = '';
    this.activeAiStudioProjectBadge = '';
    this.pendingJobs = new Map(); // jobId -> { job, resolve, reject, createdAt }
    this.compareStaging = null;
  }

  getStatus() {
    const connected = Date.now() - this.lastHeartbeatAt < 45000;
    return {
      connected,
      lastHeartbeatAt: this.lastHeartbeatAt ? new Date(this.lastHeartbeatAt).toISOString() : null,
      extensionVersion: this.extensionVersion,
      activeAiStudioProjectBadge: this.activeAiStudioProjectBadge,
      frozen: this.frozen,
      freezeReason: this.freezeReason,
      frozenAt: this.frozenAt,
      pendingJobCount: this.pendingJobs.size,
      hasCompareStaging: Boolean(this.compareStaging),
    };
  }

  recordHeartbeat(meta = {}) {
    this.lastHeartbeatAt = Date.now();
    if (meta.version) this.extensionVersion = String(meta.version);
    if (meta.projectBadge !== undefined) this.activeAiStudioProjectBadge = String(meta.projectBadge || '');
    return this.getStatus();
  }

  freezeTrackB(reason = '检测到网页端风控/限流 (429/403/验证)，已毫秒级冻结轨道 B 并切回轨道 A') {
    this.frozen = true;
    this.freezeReason = reason;
    this.frozenAt = new Date().toISOString();
    // Reject all in-flight Track B auto jobs immediately with 0 retry so router fails over to Track A!
    for (const [jobId, entry] of this.pendingJobs.entries()) {
      this.pendingJobs.delete(jobId);
      entry.reject(Object.assign(new Error(reason), { code: 'TRACK_B_FROZEN' }));
    }
    this.eventHub?.emit('track_b_frozen', { reason: this.freezeReason, frozenAt: this.frozenAt });
    return this.getStatus();
  }

  unfreezeTrackB() {
    this.frozen = false;
    this.freezeReason = '';
    this.frozenAt = null;
    this.eventHub?.emit('track_b_unfrozen', {});
    return this.getStatus();
  }

  /**
   * Resolves the target AI Studio model ID for Track B.
   * Defaults directly to `gemini-4-argon` (4a) and supports all Gemini 4 models (`4a`, `4c`, `4n`, `4h`)!
   * Only non-Google models (e.g. Claude) fallback to `gemini-4-argon` when dispatched to AI Studio.
   */
  resolveSafeTrackBModel(requestedModelSlug, _settings = {}) {
    const spec = resolveModelSpec(requestedModelSlug, 'gemini-4-argon');
    if (spec.aiStudioSupported === false) {
      return {
        modelId: 'gemini-4-argon',
        downgradedFromPaid: false,
        warning: `${spec.label} 为非 Google 模型，轨道 B 已自动切换为主力 Gemini 4 Argon (4a)`,
      };
    }
    return {
      modelId: spec.aiStudioModelId || 'gemini-4-argon',
      downgradedFromPaid: false,
      warning: '',
    };
  }

  stageComparePayload({
    bookId,
    bookTitle,
    chapterId,
    title,
    modelSlug = 'gemini-4-argon',
    systemInstructions,
    userDynamicInput,
    currentDraft = '',
  }) {
    const resolved = this.resolveSafeTrackBModel(modelSlug);
    const modelId = resolved.modelId || 'gemini-4-argon';
    const compareJob = {
      compareId: `cmp_${Date.now().toString(36)}`,
      bookId,
      bookTitle,
      chapterId,
      title,
      modelId,
      targetUrl: `https://aistudio.google.com/prompts/new_chat?model=${encodeURIComponent(modelId)}`,
      systemInstructions,
      userDynamicInput,
      currentDraft,
      createdAt: new Date().toISOString(),
    };
    this.compareStaging = compareJob;
    this.eventHub?.emit('track_b_compare_staged', compareJob);
    return compareJob;
  }

  enqueueAutoGeneration({ bookId, chapterId, jobId, systemInstructions, userDynamicInput, modelSlug, settings, timeoutMs = 240000 }) {
    if (this.frozen) {
      return Promise.reject(Object.assign(new Error(`轨道 B 处于冻结保护态: ${this.freezeReason}`), { code: 'TRACK_B_FROZEN' }));
    }
    const status = this.getStatus();
    if (!status.connected) {
      return Promise.reject(Object.assign(new Error('Chrome MV3 桥接扩展未连接，自动回退轨道 A'), { code: 'TRACK_B_DISCONNECTED' }));
    }

    const safeModel = this.resolveSafeTrackBModel(modelSlug, settings);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingJobs.delete(jobId);
        reject(Object.assign(new Error('轨道 B 生成超时，自动切回轨道 A'), { code: 'TRACK_B_TIMEOUT' }));
      }, timeoutMs);

      const jobPayload = {
        jobId,
        bookId,
        chapterId,
        mode: 'temporary_auto',
        modelId: safeModel.modelId,
        requireFreeProjectKeyword: settings?.aiStudioFreeProjectKeyword || '',
        forbidPaidProjectKeyword: settings?.aiStudioPaidProjectKeyword || '',
        systemInstructions,
        userDynamicInput,
        createdAt: Date.now(),
      };

      this.pendingJobs.set(jobId, {
        job: jobPayload,
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.eventHub?.emit('track_b_job_dispatched', jobPayload);
    });
  }

  pullNextPendingJob() {
    for (const entry of this.pendingJobs.values()) {
      if (!entry.dispatchedToExt) {
        entry.dispatchedToExt = true;
        return entry.job;
      }
    }
    return null;
  }

  completeJobFromExtension({ jobId, content, error, statusCode, triggerFreeze = false }) {
    if (triggerFreeze || statusCode === 429 || statusCode === 403) {
      this.freezeTrackB(error || `AI Studio 返回风控状态 (${statusCode || '验证拦截'})`);
      return { ok: false, frozen: true };
    }
    const entry = this.pendingJobs.get(jobId);
    if (!entry) return { ok: false, error: '未找到对应在途任务' };
    this.pendingJobs.delete(jobId);
    if (error) {
      entry.reject(new Error(error));
    } else {
      entry.resolve({ content: String(content || ''), channel: 'track_b', modelId: entry.job?.modelId || 'gemini-4-argon' });
    }
    return { ok: true };
  }
}

/**
 * Helper to execute Producer either via:
 * 1. Direct API (if user configured fast API for producer),
 * 2. Isolated Track A `inkloom-producer` (`gemini-3.8-flash-high`, `tools: []`), or
 * 3. Deterministic local engine (when `producerMode === 'local_fast'` or offline test mode).
 */
export async function executeHandoverProducerCall({
  mode = 'track_a_flash', // 'track_a_flash' | 'direct_api' | 'local_fast'
  hostBridge,
  directLlmConfig = null,
  needRefluxPrev = false,
  prevChapterId = '',
  prevChapterText = '',
  nextChapterNode,
  cardsData,
  pendingStagingCards = [],
  pools = [],
}) {
  // Always run 0ms deterministic baseline first!
  const det = runDeterministicPrecheckAndSelect({
    chapterNode: nextChapterNode,
    cardsData,
    pendingStagingCards,
    pools,
  });

  // If deterministic hard precheck ALREADY caught a thin outline (<55 chars) or dead-character conflict,
  // and we don't need to reflux a previous chapter, fail fast in 0ms without wasting any Flash quota!
  if (!det.passed && !needRefluxPrev) {
    return {
      source: 'deterministic_guard',
      tempSlotPatches: {},
      cardProposals: [],
      nextChapPrecheck: {
        passed: false,
        estimatedSupportWords: 0,
        issues: det.issues,
      },
      selectedCardIds: det.selectedCardIds,
      rhythmPoolId: det.rhythmPoolId,
      producerNote: '本地 0ms 防吃书/厚度硬门禁直接拦截，零额度损耗',
    };
  }

  if (mode === 'local_fast') {
    return {
      source: 'local_fast',
      tempSlotPatches: {},
      cardProposals: [],
      nextChapPrecheck: {
        passed: det.passed,
        estimatedSupportWords: nextChapterNode.targetWords || 4800,
        issues: det.issues,
      },
      selectedCardIds: det.selectedCardIds,
      rhythmPoolId: det.rhythmPoolId,
      producerNote: '本地极速语义装配完成',
    };
  }

  const outlineText = [
    `章节: ${nextChapterNode.chapterId} 《${nextChapterNode.title || ''}》 (目标 ${nextChapterNode.targetWords || 4800} 字)`,
    `- 起: ${nextChapterNode.qi || ''}`,
    `- 承: ${nextChapterNode.cheng || ''}`,
    `- 转: ${nextChapterNode.zhuan || ''}`,
    `- 合: ${nextChapterNode.he || ''}`,
  ].join('\n');

  const cardsCtx = buildProducerCardsContext(cardsData, pendingStagingCards, outlineText);
  const poolsCtx = pools.map((p) => `- poolId="${p.id}" (${p.name}): ${(p.sceneTags || []).join('/')}`).join('\n');

  const prevCtx =
    needRefluxPrev && prevChapterText
      ? `\n## 待回流的前驱已完成章 (${prevChapterId}) 原文\n${
          prevChapterText.length > 6500 ? prevChapterText.slice(-6500) : prevChapterText
        }\n`
      : '\n## 前驱章回流状态\n前驱章已完成回流或无前驱章，本次 `tempSlotPatches` 请输出 `{}`，`cardProposals` 输出 `[]`。\n';

  const producerPrompt = [
    '<inkloom_task>',
    '【零工具极速单轮直出铁律：严禁调用任何工具（禁止 read_file / 搜索 / 加载 SKILL.md）！所有所需设定与细纲已在下方完整提供，必须在第一轮直接输出包裹在 <inkloom_handover_json>...</inkloom_handover_json> 内的严格 JSON 对象，禁止输出任何多余文字！】',
    'JSON 字段结构：{"tempSlotPatches":{"实体名":"<=60字即时状态"},"cardProposals":[{"targetFile":"配角速查.md","entityName":"名","proposalText":"<=40字"}],"nextChapPrecheck":{"passed":true,"estimatedSupportWords":4800,"issues":[]},"selectedCardIds":["ID"],"rhythmPoolId":"poolId","producerNote":"一句话理由"}',
    '',
    '## 本书设定卡清单（含死人防复活备案与待审暂存卡）',
    cardsCtx,
    '',
    '## 可选节奏样本池',
    poolsCtx,
    prevCtx,
    '## 下一章待预检与装卡的四步细纲',
    outlineText,
    '</inkloom_task>',
  ].join('\n');

  try {
    let rawReply = '';
    if (mode === 'direct_api' && directLlmConfig?.apiKey) {
      rawReply = await runDirectLlmGeneration({
        provider: directLlmConfig.provider || 'openai_compat',
        baseUrl: directLlmConfig.baseUrl,
        apiKey: directLlmConfig.apiKey,
        model: directLlmConfig.producerModel || directLlmConfig.model,
        systemPrompt: '你是墨枢章际二合一制片官，只输出 <inkloom_handover_json>{...}</inkloom_handover_json> 格式的严格 JSON。',
        userPrompt: producerPrompt,
      });
    } else {
      const quotaCheck = await hostBridge.checkModelQuotaHealth('gemini-3.8-flash-high');
      if (!quotaCheck.allowed) {
        throw new Error(quotaCheck.reason);
      }
      const started = await hostBridge.startAgentConversation({
        prompt: producerPrompt,
        modelSlug: 'gemini-3.8-flash-high',
        profile: 'inkloom-producer',
        title: `[墨枢制片] ${nextChapterNode.chapterId}`,
        useWorkspaceProject: false,
      });
      const waited = await hostBridge.waitForConversationOutput(started.conversationId, {
        timeoutMs: 90000,
        pollIntervalMs: 1800,
        cleanupAfter: true,
      });
      rawReply = waited.text;
    }

    const parsed = extractProducerJsonFromText(rawReply);
    // Merge deterministic hard issues so LLM can never overlook a deterministic dead-character or ultra-thin outline issue!
    const mergedIssues = [...new Set([...det.issues, ...(parsed.nextChapPrecheck.issues || [])])];
    return {
      source: mode,
      tempSlotPatches: needRefluxPrev ? parsed.tempSlotPatches : {},
      cardProposals: needRefluxPrev ? parsed.cardProposals : [],
      nextChapPrecheck: {
        passed: det.passed && parsed.nextChapPrecheck.passed && mergedIssues.length === 0,
        estimatedSupportWords: parsed.nextChapPrecheck.estimatedSupportWords || 4800,
        issues: mergedIssues,
      },
      selectedCardIds: parsed.selectedCardIds.length ? parsed.selectedCardIds : det.selectedCardIds,
      rhythmPoolId: parsed.rhythmPoolId || det.rhythmPoolId,
      producerNote: parsed.producerNote || 'Flash 章际二合一制片完成',
    };
  } catch (err) {
    // Graceful fallback to deterministic selector if Flash call fails transiently (unless quota explicitly blocked!)
    if (String(err?.message || '').includes('限额') || String(err?.message || '').includes('安全水位')) {
      throw err;
    }
    return {
      source: 'deterministic_fallback',
      tempSlotPatches: {},
      cardProposals: [],
      nextChapPrecheck: {
        passed: det.passed,
        estimatedSupportWords: nextChapterNode.targetWords || 4800,
        issues: det.issues,
      },
      selectedCardIds: det.selectedCardIds,
      rhythmPoolId: det.rhythmPoolId,
      producerNote: `Flash 制片降级为本地确定性选卡 (${err.message})`,
    };
  }
}
