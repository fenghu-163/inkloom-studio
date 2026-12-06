import { randomUUID } from 'node:crypto';

/**
 * Free Multi-Level Lazy-Expansion Outline Tree & Multi-Version Branch Engine.
 *
 * Node kinds:
 * - 'root' (Book Root)
 * - 'volume' (分卷)
 * - 'major_arc' (大副本)
 * - 'minor_arc' (小副本)
 * - 'scene_group' (场景剧情组)
 * - 'chapter' (底层单章叶子: 起/承/转/合 + chapterId)
 *
 * Branching model:
 * - Sibling nodes sharing the same `branchGroupId` represent alternative branches of the same arc/subplot.
 * - Exactly one sibling in a `branchGroupId` has `isActiveBranch: true`; inactive siblings remain folded in `outline_tree.json`
 *   and are completely excluded from active trunk compilation and other branches' chat sessions!
 */

export function formatChapId(num) {
  return `ch_${String(Math.max(1, Number(num) || 1)).padStart(4, '0')}`;
}

export function parseChapNum(chapId) {
  return Number(String(chapId || '').replace(/\D+/g, '') || 1);
}

function cleanLegacyGarbageOutline(val) {
  const s = String(val || '').trim();
  if (s.startsWith('【窗口A排纲请求】')) return '';
  return s;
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

export function parseMasterMarkdown(mdText) {
  const text = String(mdText || '');
  const titleMatch = text.match(/^#\s+(.+?)(?:\s*\(`|$)/m);
  const bookTitle = titleMatch ? titleMatch[1].replace(/全书总纲/g, '').trim() : '未命名长篇';
  const sections = text.split(/^##\s+/m);
  const tones = [];
  const volumeSummaries = [];
  const secrets = [];

  for (const sec of sections) {
    const header = sec.split(/\r?\n/)[0] || '';
    const bullets = parseBulletEntries(sec);
    if (header.includes('核心定调')) {
      for (const b of bullets) tones.push({ key: b.title, value: b.mainDesc });
    } else if (header.includes('主线脉络') || header.includes('分卷')) {
      for (const b of bullets) volumeSummaries.push({ title: b.title, summary: b.mainDesc });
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
  return { bookTitle, tones, volumeSummaries, secrets };
}

export function parseVolumeMarkdownToArcs(volFileName, mdText) {
  const text = String(mdText || '');
  const volTitleMatch = text.match(/^#\s+(.+?)(?:\s*\(`|$)/m);
  const volTitle = volTitleMatch ? volTitleMatch[1].trim() : volFileName.replace(/\.md$/i, '');

  // Preserve header notes (like 原稿勘误备忘) so zero author notes are lost during compilation!
  const headerNotes = [];
  const beforeFirstHeading = text.split(/^##\s+|^###\s+/m)[0] || '';
  for (const ln of beforeFirstHeading.split(/\r?\n/)) {
    const trimmed = ln.trim();
    if (trimmed.startsWith('>')) headerNotes.push(trimmed);
  }

  const arcSections = text.split(/^##\s+/m);
  const arcs = [];

  const parseChapterBlocks = (chunk) => {
    const chBlocks = chunk.split(/^###\s+/m).slice(1);
    const chaps = [];
    for (const blk of chBlocks) {
      const lines = blk.split(/\r?\n/);
      const head = (lines[0] || '').trim();
      const hm = head.match(/^(ch_\d+)\s*[：:]?\s*(.*)$/i);
      const chapId = hm ? hm[1].toLowerCase() : '';
      if (!chapId) continue;
      let rawTitle = hm ? hm[2].trim() : head;
      let statusHint = '';
      const hintMatch = rawTitle.match(/\*\((.+?)\)\*\s*$/);
      if (hintMatch) {
        statusHint = hintMatch[1];
        rawTitle = rawTitle.slice(0, hintMatch.index).trim();
      }
      rawTitle = rawTitle.replace(/^《|》$/g, '').trim();

      const steps = { qi: '', cheng: '', zhuan: '', he: '', extraNotes: '' };
      for (const ln of lines.slice(1)) {
        const t = ln.trim();
        const sm = t.match(/^-\s+\*\*(起|承|转|合)\*\*\s*[：:]\s*(.+)$/);
        if (sm) {
          const k = sm[1] === '起' ? 'qi' : sm[1] === '承' ? 'cheng' : sm[1] === '转' ? 'zhuan' : 'he';
          const cleaned = cleanLegacyGarbageOutline(sm[2]);
          if (cleaned && !steps[k]) steps[k] = cleaned;
        } else if (t.startsWith('- *(') || t.startsWith('*(')) {
          steps.extraNotes = steps.extraNotes ? `${steps.extraNotes}\n${t}` : t;
        }
      }

      // Skip empty garbage stub chapters created by v1's broken regex if all steps were garbage
      const hasValidStep = Boolean(steps.qi || steps.cheng || steps.zhuan || steps.he);
      chaps.push({
        chapterId: chapId,
        title: rawTitle || `第 ${parseChapNum(chapId)} 章`,
        statusHint,
        ...steps,
        isPlaceholder: !hasValidStep,
      });
    }
    return chaps;
  };

  if (arcSections.length <= 1) {
    arcs.push({
      title: '主线推进幕',
      summary: '',
      chapters: parseChapterBlocks(text),
    });
  } else {
    // Check if any chapters exist before first ## arc
    const preChaps = parseChapterBlocks(arcSections[0]);
    if (preChaps.length) {
      arcs.push({ title: '序幕与起势', summary: '', chapters: preChaps });
    }
    for (const sec of arcSections.slice(1)) {
      const firstNl = sec.indexOf('\n');
      const arcTitle = (firstNl === -1 ? sec : sec.slice(0, firstNl)).trim();
      const body = firstNl === -1 ? '' : sec.slice(firstNl + 1);
      arcs.push({
        title: arcTitle || '未命名副本幕',
        summary: '',
        chapters: parseChapterBlocks(body),
      });
    }
  }

  return { volTitle, headerNotes, arcs };
}

/**
 * Builds an initial v2.2 Outline Tree seamlessly from existing `MASTER.md`, `vol_XX.md`, and `chapters/ch_*.md`.
 */
export function buildInitialOutlineTree({ bookId, masterRaw, volFilesMap, diskChapIds = [], targetWordsDefault = 4800 }) {
  const master = parseMasterMarkdown(masterRaw);
  const diskSet = new Set(diskChapIds);
  const seenChapIds = new Set();
  const rootBranchId = 'branch_main_trunk';

  const volumeNodes = [];
  const sortedVolNames = Object.keys(volFilesMap).sort();

  if (sortedVolNames.length === 0) {
    sortedVolNames.push('vol_01.md');
    volFilesMap['vol_01.md'] = `# 第 01 卷 · 开篇立基 (\`outlines/vol_01.md\`)\n`;
  }

  for (const volFile of sortedVolNames) {
    const parsedVol = parseVolumeMarkdownToArcs(volFile, volFilesMap[volFile]);
    const arcNodes = parsedVol.arcs.map((arc, idx) => {
      const branchGroupId = `bg_${volFile.replace(/\W+/g, '_')}_arc_${idx + 1}`;
      const branchId = `br_${randomUUID().slice(0, 8)}`;
      const chapNodes = arc.chapters.map((ch) => {
        seenChapIds.add(ch.chapterId);
        const isDone = diskSet.has(ch.chapterId);
        return {
          id: `node_${ch.chapterId}`,
          kind: 'chapter',
          chapterId: ch.chapterId,
          title: ch.title,
          summary: ch.statusHint || '',
          qi: ch.qi || '',
          cheng: ch.cheng || '',
          zhuan: ch.zhuan || '',
          he: ch.he || '',
          extraNotes: ch.extraNotes || '',
          targetWords: targetWordsDefault,
          rhythmPoolId: '', // empty = auto-selected by Producer
          status: isDone ? 'completed' : ch.isPlaceholder ? 'suspended' : 'expanded',
          queued: false,
          collapsed: false,
          children: [],
        };
      });

      return {
        id: `arc_${volFile.replace(/\W+/g, '_')}_${idx + 1}`,
        kind: 'major_arc',
        title: arc.title,
        summary: arc.summary || '',
        branchGroupId,
        branchId,
        branchLabel: '主线方案 A',
        isActiveBranch: true,
        status: chapNodes.length ? 'expanded' : 'suspended',
        collapsed: false,
        children: chapNodes,
      };
    });

    volumeNodes.push({
      id: `vol_${volFile.replace(/\.md$/i, '')}`,
      kind: 'volume',
      volFile,
      title: parsedVol.volTitle,
      headerNotes: parsedVol.headerNotes,
      summary: master.volumeSummaries.find((v) => v.title.includes(volFile.replace(/\.md$/i, '').slice(-2)))?.summary || '',
      status: 'expanded',
      collapsed: false,
      children: arcNodes,
    });
  }

  // Any chapters existing on disk (`ch_0057~ch_0085`) not yet recorded in vol_XX.md are mounted under an unindexed-disk arc
  // so predecessor lookup & gap health check have 100% visibility without losing chapters!
  const unindexedDiskChaps = diskChapIds.filter((cid) => !seenChapIds.has(cid));
  if (unindexedDiskChaps.length > 0 && volumeNodes.length > 0) {
    const lastVol = volumeNodes[volumeNodes.length - 1];
    lastVol.children.push({
      id: `arc_unindexed_disk_${Date.now().toString(36)}`,
      kind: 'major_arc',
      title: `待补录大纲章节段 (${unindexedDiskChaps[0]} ~ ${unindexedDiskChaps[unindexedDiskChaps.length - 1]})`,
      summary: '磁盘已存在成稿但旧卷细纲尚未同步的章节区间（不影响接力寻址）',
      branchGroupId: `bg_unindexed_disk`,
      branchId: `br_unindexed_disk`,
      branchLabel: '实存正文主线',
      isActiveBranch: true,
      status: 'expanded',
      collapsed: true,
      isDiskSyncedGroup: true,
      children: unindexedDiskChaps.map((cid) => ({
        id: `node_${cid}`,
        kind: 'chapter',
        chapterId: cid,
        title: `第 ${parseChapNum(cid)} 章`,
        summary: '磁盘实存成稿',
        qi: '',
        cheng: '',
        zhuan: '',
        he: '',
        targetWords: targetWordsDefault,
        rhythmPoolId: '',
        status: 'completed',
        queued: false,
        collapsed: false,
        children: [],
      })),
    });
  }

  // Add future lazy-suspended volume placeholders from MASTER.md if not yet expanded
  master.volumeSummaries.slice(sortedVolNames.length).forEach((vs, i) => {
    const nextVolNum = String(sortedVolNames.length + i + 1).padStart(2, '0');
    volumeNodes.push({
      id: `vol_lazy_${nextVolNum}`,
      kind: 'volume',
      volFile: `vol_${nextVolNum}.md`,
      title: vs.title,
      headerNotes: [],
      summary: vs.summary,
      status: 'suspended',
      collapsed: true,
      children: [],
    });
  });

  return {
    schemaVersion: 2,
    bookId,
    bookTitle: master.bookTitle,
    tones: master.tones.length
      ? master.tones
      : [
          { key: '故事味道', value: '注重真实细节算计与人物烟火气，拒绝空洞说教' },
          { key: '破局手感', value: '靠信息差与硬实力破局，每段爽点自然衔接下一道瓶颈' },
          { key: '当前主线', value: '稳步推进核心矛盾与阶段副本' },
        ],
    secrets: master.secrets,
    activeBranchSessions: {
      [rootBranchId]: {
        branchId: rootBranchId,
        label: '全书主干总控',
        conversationId: '',
        messages: [],
      },
    },
    currentConsoleBranchId: rootBranchId,
    root: {
      id: 'root',
      kind: 'root',
      title: master.bookTitle,
      branchId: rootBranchId,
      children: volumeNodes,
    },
  };
}

/**
 * Walks ONLY active branches (`isActiveBranch !== false`).
 */
export function walkActiveTrunk(node, visitor, ancestors = []) {
  if (!node) return;
  if (node.branchGroupId && node.isActiveBranch === false) return;
  visitor(node, ancestors);
  const nextAncestors = [...ancestors, node];
  for (const child of node.children || []) {
    walkActiveTrunk(child, visitor, nextAncestors);
  }
}

export function getActiveTrunkChapters(tree) {
  const list = [];
  walkActiveTrunk(tree?.root, (node, ancestors) => {
    if (node.kind === 'chapter' && node.chapterId) {
      const volNode = ancestors.find((a) => a.kind === 'volume');
      const arcNode = [...ancestors].reverse().find((a) => a.kind === 'major_arc' || a.kind === 'minor_arc');
      list.push({
        ...node,
        volFile: volNode?.volFile || 'vol_01.md',
        arcTitle: arcNode?.title || '',
        branchId: arcNode?.branchId || tree.currentConsoleBranchId || 'branch_main_trunk',
      });
    }
  });
  return list;
}

/**
 * Finds the exact predecessor completed chapter along the Active Trunk (NEVER `chapNum - 1`!).
 * Seamlessly handles skipped chapter numbers like `ch_0037 -> ch_0039`.
 */
export function findPredecessorCompletedChapter(tree, targetChapterId, diskChapSet = new Set()) {
  const trunkChaps = getActiveTrunkChapters(tree);
  const idx = trunkChaps.findIndex((c) => c.chapterId === targetChapterId);
  if (idx === -1) {
    // Fallback: latest completed chapter on active trunk whose number < targetChapterId
    const targetNum = parseChapNum(targetChapterId);
    const prior = trunkChaps.filter(
      (c) => parseChapNum(c.chapterId) < targetNum && (diskChapSet.has(c.chapterId) || c.status === 'completed')
    );
    return prior.length ? prior[prior.length - 1] : null;
  }
  for (let i = idx - 1; i >= 0; i--) {
    const cand = trunkChaps[i];
    if (diskChapSet.has(cand.chapterId) || cand.status === 'completed') {
      return cand;
    }
  }
  return null;
}

export function findNodeById(node, targetId, parent = null) {
  if (!node) return null;
  if (node.id === targetId) return { node, parent };
  for (const child of node.children || []) {
    const hit = findNodeById(child, targetId, node);
    if (hit) return hit;
  }
  return null;
}

export function findChapterNode(tree, chapterId) {
  let found = null;
  walkActiveTrunk(tree?.root, (n) => {
    if (n.kind === 'chapter' && n.chapterId === chapterId) found = n;
  });
  return found;
}

/**
 * Forks a mid-level arc/scene node into a new parallel branch, folding the old branch cleanly
 * and creating a dedicated clean `activeBranchSessions[newBranchId]` slot so conversation history NEVER bleeds across branches!
 */
export function forkArcBranch(tree, targetNodeId, newBranchLabel = '') {
  const found = findNodeById(tree.root, targetNodeId);
  if (!found || !found.parent || found.node.kind === 'root' || found.node.kind === 'chapter') {
    throw new Error('仅支持在分卷副本或场景剧情中层节点创建多版本分支');
  }
  const { node, parent } = found;
  const branchGroupId = node.branchGroupId || `bg_${node.id}`;
  node.branchGroupId = branchGroupId;
  if (!node.branchId) node.branchId = `br_${node.id}`;
  if (!node.branchLabel) node.branchLabel = '方案 A';

  // Deactivate all siblings in the same branchGroupId
  const siblingsInGroup = parent.children.filter((c) => c.branchGroupId === branchGroupId);
  for (const sib of siblingsInGroup) {
    sib.isActiveBranch = false;
  }

  const cloneWithFreshIds = (src) => ({
    ...structuredClone(src),
    id: `${src.kind}_${randomUUID().slice(0, 8)}`,
    children: (src.children || []).map(cloneWithFreshIds),
  });

  const forked = cloneWithFreshIds(node);
  const nextIndex = siblingsInGroup.length + 1;
  const newBranchId = `br_${randomUUID().slice(0, 8)}`;
  forked.branchGroupId = branchGroupId;
  forked.branchId = newBranchId;
  forked.branchLabel = newBranchLabel.trim() || `分支方案 ${String.fromCharCode(64 + Math.min(26, nextIndex))}`;
  forked.isActiveBranch = true;

  // Insert right after the last sibling of this group
  const lastIdx = parent.children.lastIndexOf(siblingsInGroup[siblingsInGroup.length - 1]);
  parent.children.splice(lastIdx + 1, 0, forked);

  tree.activeBranchSessions = tree.activeBranchSessions || {};
  tree.activeBranchSessions[newBranchId] = {
    branchId: newBranchId,
    label: `${forked.title} · ${forked.branchLabel}`,
    parentBranchId: node.branchId,
    conversationId: '', // Fresh isolated conversation on first message!
    messages: [],
  };
  tree.currentConsoleBranchId = newBranchId;
  return { tree, forkedNode: forked, newBranchId };
}

export function switchActiveBranch(tree, targetNodeId) {
  const found = findNodeById(tree.root, targetNodeId);
  if (!found || !found.parent || !found.node.branchGroupId) {
    throw new Error('目标节点不属于可切换的多版本分支组');
  }
  const { node, parent } = found;
  for (const child of parent.children) {
    if (child.branchGroupId === node.branchGroupId) {
      child.isActiveBranch = child.id === node.id;
    }
  }
  if (node.branchId) {
    tree.activeBranchSessions = tree.activeBranchSessions || {};
    if (!tree.activeBranchSessions[node.branchId]) {
      tree.activeBranchSessions[node.branchId] = {
        branchId: node.branchId,
        label: `${node.title} · ${node.branchLabel || '激活分支'}`,
        conversationId: '',
        messages: [],
      };
    }
    tree.currentConsoleBranchId = node.branchId;
  }
  return tree;
}

/**
 * Compiles ONLY the Active Trunk (`isActiveBranch !== false`) into clean, standard `MASTER.md` and `vol_XX.md` files.
 * Full-file AST generation completely eliminates v1.x's multiline `$` regex corruption bug!
 */
export function compileActiveTrunkToMarkdown(tree) {
  const masterLines = [
    `# 《${tree.bookTitle.replace(/^《|》$/g, '')}》全书总纲 (\`outlines/MASTER.md\`)`,
    '',
    '> 仅窗口 A 读取与维护，严禁发给窗口 B。',
    '',
    '## 一、 核心定调（3 句需求校准，仅供窗口 A 自检）',
  ];
  for (const t of tree.tones || []) {
    masterLines.push(`- **${t.key}**：${t.value}`);
  }

  masterLines.push('', '## 二、 主线脉络与分卷进度');
  const volumesMap = {};

  for (const vol of tree.root?.children || []) {
    if (vol.kind !== 'volume') continue;
    if (vol.branchGroupId && vol.isActiveBranch === false) continue;

    if (vol.status === 'suspended' && (!vol.children || vol.children.length === 0)) {
      masterLines.push(`- **${vol.title}**：${vol.summary || '（远期悬置概念占位，待推进至此卷时展开）'}`);
      continue;
    }

    const volFile = vol.volFile || 'vol_01.md';
    masterLines.push(`- **${vol.title}**：${vol.summary || `详见 \`outlines/${volFile}\``}`);

    const vLines = [`# ${vol.title}${vol.title.includes('outlines/') ? '' : ` (\`outlines/${volFile}\`)`}`, ''];
    if (Array.isArray(vol.headerNotes) && vol.headerNotes.length > 0) {
      for (const hn of vol.headerNotes) vLines.push(hn);
      vLines.push('', '---', '');
    } else {
      vLines.push('> 仅窗口 A 全读与维护（严禁发给窗口 B）。', '', '---', '');
    }

    const renderSubtree = (nodes, depth = 2) => {
      for (const n of nodes || []) {
        if (n.branchGroupId && n.isActiveBranch === false) continue;
        // Do not overwrite vol_XX.md with auto-discovered unindexed disk chapters unless user wrote outlines for them
        if (n.isDiskSyncedGroup) {
          const outlinedChildren = (n.children || []).filter((c) => c.qi || c.cheng || c.zhuan || c.he);
          if (!outlinedChildren.length) continue;
        }

        if (n.kind === 'chapter') {
          const hasSteps = Boolean(n.qi || n.cheng || n.zhuan || n.he);
          if (!hasSteps && n.status === 'suspended') continue;
          const cleanTitle = `《${String(n.title || n.chapterId).replace(/^《|》$/g, '')}》`;
          const suffix = n.summary && !['磁盘实存成稿'].includes(n.summary) ? `*(${n.summary})*` : '';
          vLines.push(`### ${n.chapterId}：${cleanTitle}${suffix}`);
          if (n.qi) vLines.push(`- **起**：${n.qi}`);
          if (n.cheng) vLines.push(`- **承**：${n.cheng}`);
          if (n.zhuan) vLines.push(`- **转**：${n.zhuan}`);
          if (n.he) vLines.push(`- **合**：${n.he}`);
          if (n.extraNotes) vLines.push(n.extraNotes);
          vLines.push('');
        } else {
          const hashes = '#'.repeat(Math.min(4, depth));
          const branchBadge = n.branchLabel && n.branchGroupId ? ` [${n.branchLabel}]` : '';
          vLines.push(`${hashes} ${n.title}${branchBadge}`);
          if (n.summary) vLines.push(`> ${n.summary}`);
          vLines.push('');
          renderSubtree(n.children || [], depth + 1);
        }
      }
    };

    renderSubtree(vol.children || [], 2);
    volumesMap[volFile] = `${vLines.join('\n').trimEnd()}\n`;
  }

  if (Array.isArray(tree.secrets) && tree.secrets.length > 0) {
    masterLines.push('', '## 三、 未爆暗线（防撞线清单 · 严禁漏底给窗口 B）');
    for (const sec of tree.secrets) {
      masterLines.push(`- **${sec.title}**：${sec.desc}${sec.note ? ` **${sec.note}**` : ''}`);
    }
  }

  return {
    masterMd: `${masterLines.join('\n').trimEnd()}\n`,
    volumesMap,
  };
}
