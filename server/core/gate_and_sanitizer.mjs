/**
 * Two-Tier Local Hard Gate & Prose Sanitizer (0 AI Token Cost, < 2ms per chapter).
 * Calibrated against 60+ real web-fiction chapters (avg recent length ~4,980 chars, 100% IQR >= 45)
 * + edge-case traps (`ch_0037.md` single-line brick prose, `ch_0032.md` 94-line cross-chapter opening copy,
 * panel pipe `|` preservation, and `[负荷: 42%]` bracket endings).
 */

export const AI_BLACKLIST_WORDS = [
  '不由得',
  '不由自主',
  '悄然',
  '眼底闪过一丝',
  '眼中闪过一丝',
  '嘴角勾起',
  '嘴角泛起',
  '一抹弧度',
  '空气仿佛凝固',
  '空气中弥漫着',
  '一丝不易察觉',
  '呼吸一滞',
  '喉结滚动',
  '久久不能平静',
  '百感交集',
  '目光深邃',
  '唇角微扬',
];

export const HABIT_RADAR_WORDS = ['顿时', '直接', '一下子', '看样子', '说道', '沉声道', '淡淡道'];

const REFUSAL_PATTERNS = [
  /作为(?:一名|一个)?(?:AI|人工智能|语言模型)/i,
  /抱歉，我无法(?:为您|继续)?(?:创作|生成|编写)/,
  /I cannot fulfill this request/i,
  /As an AI language model/i,
];

const CHATTER_HEAD_RE = /^(?:好的[，,。！!]?|没问题[，,。！!]?|为您(?:呈上|创作|奉上)[^：\n]*[：:]|以下是(?:本章|第[^章\n]+章)?(?:正文|内容)[^：\n]*[：:])\s*\r?\n+/i;
const CHATTER_TAIL_RE = /\r?\n+\s*(?:（?本章完）?|【?本章完】?|——\s*完\s*——|希望这章内容符合您的要求[^\n]*)\s*$/i;
const INLINE_ANNOTATION_RE = /【批注[：:][\s\S]*?】|\[批注[：:][^\]]*?\]/g;
const ABORT_SENTINEL_RE = /<inkloom_abort\b[^>]*?(?:reason=["']([^"']*)["'])?[^>]*\/?>/i;
const VALID_ENDING_CHAR_RE = /[。！？!?…”"」』）】\]>》~～—]$/;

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

/**
 * Strips legacy XML skeleton tags WITHOUT deleting pipe `|` characters!
 * Also strips outer markdown ``` fences if an LLM accidentally wrapped prose in a code block,
 * strips polite AI chatter shells, and detects/strips any leaked `【批注：...】` tags.
 */
export function sanitizeGeneratedProse(rawText) {
  let text = String(rawText || '').replace(/\r\n/g, '\n').trim();

  // Check abort sentinel first
  const abortMatch = text.match(ABORT_SENTINEL_RE);
  if (abortMatch) {
    return {
      aborted: true,
      abortReason: (abortMatch[1] || text.replace(ABORT_SENTINEL_RE, '').trim() || '写手判定本章细纲异常停笔').slice(0, 240),
      cleanText: '',
      leakedAnnotationCount: 0,
      leakedSamples: [],
      strippedChatter: false,
    };
  }

  // Unwrap accidental outer markdown fence
  if (/^```(?:markdown|md|txt|text)?\n[\s\S]+\n```$/.test(text)) {
    text = text.replace(/^```(?:markdown|md|txt|text)?\n/, '').replace(/\n```$/, '').trim();
  }

  let strippedChatter = false;
  if (CHATTER_HEAD_RE.test(text)) {
    text = text.replace(CHATTER_HEAD_RE, '').trim();
    strippedChatter = true;
  }
  if (CHATTER_TAIL_RE.test(text)) {
    text = text.replace(CHATTER_TAIL_RE, '').trim();
    strippedChatter = true;
  }

  // Detect & cleanly strip leaked 【批注：...】
  const leakedSamples = [];
  let leakedAnnotationCount = 0;
  text = text.replace(INLINE_ANNOTATION_RE, (m) => {
    leakedAnnotationCount++;
    if (leakedSamples.length < 5) leakedSamples.push(m.slice(0, 60));
    return '';
  });

  // Strip v1 XML skeleton tags while STRICTLY PRESERVING `|` pipes for industrial/system panels!
  text = text
    .replace(/<\/?(?:ST\d+|CT\d+|G\d+|CHAIN|MERGE\d*|FREE|R\d+|D\d+|T\d+|N\d+|inkloom_task)(?:\s+[^>]*)?>/gi, '')
    .replace(/⏎/g, '\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    aborted: false,
    abortReason: '',
    cleanText: text,
    leakedAnnotationCount,
    leakedSamples,
    strippedChatter,
  };
}

export function stripXmlSkeletonTags(text) {
  return sanitizeGeneratedProse(text).cleanText;
}

function isChapterHeadingLine(trimmedLine, idx) {
  if (trimmedLine.startsWith('#')) return true;
  if (idx === 0 && /^第\s*[0-9零一二三四五六七八九十百千]+\s*[章节幕回]\b/.test(trimmedLine) && trimmedLine.length <= 42) {
    return true;
  }
  return false;
}

function normalizeForNgram(str) {
  return String(str || '').replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * Computes 20-gram overlap ratio of current chapter's opening 500 net chars
 * against the ENTIRE previous chapter (catches both opening-copy like ch_0032 and tail-repeat!).
 */
export function computeOpening20GramOverlap(currentProse, prevChapterProse, n = 20, windowChars = 500) {
  const prevNorm = normalizeForNgram(prevChapterProse);
  const curNorm = normalizeForNgram(currentProse).slice(0, windowChars);
  if (prevNorm.length < n || curNorm.length < n) return 0;

  const prevGrams = new Set();
  for (let i = 0; i <= prevNorm.length - n; i++) {
    prevGrams.add(prevNorm.slice(i, i + n));
  }

  let total = 0;
  let hits = 0;
  for (let i = 0; i <= curNorm.length - n; i++) {
    total++;
    if (prevGrams.has(curNorm.slice(i, i + n))) hits++;
  }
  return total > 0 ? +(hits / total).toFixed(4) : 0;
}

export function analyzeChapterRhythm(mdText) {
  const sanitized = sanitizeGeneratedProse(mdText);
  const clean = sanitized.cleanText;
  const rawLines = clean.split(/\r?\n/);
  const paragraphs = [];

  rawLines.forEach((raw, idx) => {
    const t = raw.replace(/^[\u3000\s]+/, '').trim();
    if (!t || isChapterHeadingLine(t, idx)) return;
    paragraphs.push(t);
  });

  const lengths = paragraphs.map((p) => p.length);
  const sorted = [...lengths].sort((a, b) => a - b);
  const p10 = +percentile(sorted, 0.1).toFixed(1);
  const p25 = percentile(sorted, 0.25);
  const p50 = +percentile(sorted, 0.5).toFixed(1);
  const p75 = percentile(sorted, 0.75);
  const p90 = +percentile(sorted, 0.9).toFixed(1);
  const iqr = +(p75 - p25).toFixed(1);
  const maxParaLen = sorted.length ? sorted[sorted.length - 1] : 0;

  let singleSentCount = 0;
  let shortBurstCount = 0;
  let longMergeCount = 0;
  let explanatoryDashCount = 0;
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
      let pos = 0;
      while ((pos = text.indexOf(w, pos)) !== -1) {
        paraHits.push(w);
        blacklistHits.push({ paraIdx: idx + 1, word: w });
        pos += w.length;
      }
    }

    const dashMatches = (text.match(/——/g) || []).length;
    if (dashMatches > 0) {
      if (!isDialogue) explanatoryDashCount += dashMatches;
      paraHits.push(`破折号×${dashMatches}`);
    }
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
      isYellowHighlight: paraHits.length > 0,
      text,
    };
  });

  const netChars = paragraphs.reduce((acc, p) => acc + p.replace(/\s+/g, '').length, 0);
  const totalChars = lengths.reduce((a, b) => a + b, 0);
  const singleSentRatio = paragraphs.length ? +((singleSentCount / paragraphs.length) * 100).toFixed(1) : 0;
  const lastPara = paragraphs[paragraphs.length - 1] || '';
  const tailCharValid = lastPara.length > 0 && VALID_ENDING_CHAR_RE.test(lastPara.trim());
  const refusalDetected = REFUSAL_PATTERNS.some((re) => re.test(clean.slice(0, 400)));

  return {
    aborted: sanitized.aborted,
    abortReason: sanitized.abortReason,
    cleanText: clean,
    leakedAnnotationCount: sanitized.leakedAnnotationCount,
    leakedSamples: sanitized.leakedSamples,
    strippedChatter: sanitized.strippedChatter,
    netChars,
    totalChars,
    paraCount: paragraphs.length,
    maxParaLen,
    iqr,
    p10,
    p50,
    p90,
    singleSentRatio,
    shortBurstCount,
    longMergeCount,
    blacklistHitCount: blacklistHits.length,
    blacklistHits: blacklistHits.slice(0, 30),
    explanatoryDashCount,
    tailCharValid,
    refusalDetected,
    habitCounts,
    waveform: lengths,
    paragraphs: analyzedParas,
  };
}

/**
 * Evaluates the v2.2 Two-Tier Hard Gate:
 * - `red_reject`: structural breakdown -> reroll (up to maxRerolls) or route to Inbox.
 * - `yellow_pass`: minor isolated tic -> pass & archive immediately, highlight paragraphs in UI.
 * - `green_pass`: clean pass!
 */
export function evaluateTwoTierHardGate(rawText, options = {}) {
  const targetWords = Math.max(1500, Number(options.targetWords) || 4800);
  const minWords = Math.round(targetWords * (options.minFactor || 0.72));
  const maxWords = Math.round(targetWords * (options.maxFactor || 1.45));
  const prevChapterText = String(options.prevChapterText || '');
  const isFirstChapter = Boolean(options.isFirstChapter || !prevChapterText.trim());

  const rhythm = analyzeChapterRhythm(rawText);
  const redReasons = [];
  const yellowWarnings = [];

  if (rhythm.aborted) {
    return {
      passed: false,
      tier: 'red_reject',
      abortedByWriter: true,
      redReasons: [`写手主动报缺停笔: ${rhythm.abortReason}`],
      yellowWarnings: [],
      opening20GramOverlap: 0,
      bounds: { targetWords, minWords, maxWords },
      rhythm,
    };
  }

  if (rhythm.refusalDetected) {
    redReasons.push('检测到模型拒答或道歉套话');
  }
  if (rhythm.leakedAnnotationCount > 2) {
    redReasons.push(`批注符号严重泄漏 (${rhythm.leakedAnnotationCount} 处 > 2): ${rhythm.leakedSamples.join(' / ')}`);
  } else if (rhythm.leakedAnnotationCount > 0) {
    yellowWarnings.push(`已自动无损剥离偶发残留批注标签 ${rhythm.leakedAnnotationCount} 处`);
  }

  if (rhythm.netChars < minWords || rhythm.netChars > maxWords) {
    redReasons.push(`净正文字数 (${rhythm.netChars} 字) 越出弹性门禁区间 [${minWords}, ${maxWords}]`);
  }

  const minParas = Math.max(18, Math.floor(rhythm.netChars / 145));
  if (rhythm.paraCount < minParas) {
    redReasons.push(`自然段数量过少 (${rhythm.paraCount} 段 < ${minParas} 段)，疑似未分段砖块文`);
  }
  if (rhythm.maxParaLen > 480) {
    redReasons.push(`存在超长粘连自然段 (最长段 ${rhythm.maxParaLen} 字 > 480 字上限)`);
  }
  if (rhythm.iqr < 22) {
    redReasons.push(`段落呼吸节拍板结电报化 (IQR=${rhythm.iqr} < 22)`);
  }
  if (!rhythm.tailCharValid) {
    redReasons.push('章末句子未以合法终结标点收束，疑似输出截断');
  }

  const opening20GramOverlap = isFirstChapter
    ? 0
    : computeOpening20GramOverlap(rhythm.cleanText, prevChapterText, 20, 500);
  if (opening20GramOverlap > 0.25) {
    redReasons.push(`跨章首部复读告警 (前500字与上章 20-gram 重合率 ${(opening20GramOverlap * 100).toFixed(1)}% > 25%)`);
  }

  if (rhythm.blacklistHitCount >= 5) {
    redReasons.push(`AI 腔黑名单词高密爆发 (${rhythm.blacklistHitCount} 处 ≥ 5)`);
  } else if (rhythm.blacklistHitCount > 0) {
    yellowWarnings.push(
      `零星 AI 口癖 ${rhythm.blacklistHitCount} 处 (${rhythm.blacklistHits.map((h) => `P${h.paraIdx}:${h.word}`).join('、')})，已标黄放行`
    );
  }

  if (rhythm.explanatoryDashCount > 12) {
    redReasons.push(`非对白说明性破折号泛滥 (${rhythm.explanatoryDashCount} 处 > 12)`);
  } else if (rhythm.explanatoryDashCount > 5) {
    yellowWarnings.push(`非对白破折号偏多 (${rhythm.explanatoryDashCount} 处)，建议巡检顺手精简`);
  }

  const passed = redReasons.length === 0;
  const tier = !passed ? 'red_reject' : yellowWarnings.length > 0 ? 'yellow_pass' : 'green_pass';

  return {
    passed,
    tier,
    abortedByWriter: false,
    redReasons,
    yellowWarnings,
    opening20GramOverlap,
    bounds: { targetWords, minWords, maxWords },
    rhythm,
  };
}
