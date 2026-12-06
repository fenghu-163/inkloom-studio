import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile, atomicWriteJson, readJsonSafe } from './paths_and_locks.mjs';

export const HARD_SAMPLE_PACKAGE_CHAR_LIMIT = 9500;

export const BUILTIN_WRITING_SKILLS = [
  {
    id: 'skill_wasteland_industrial',
    name: '废土工业烟火气长篇铁律 v2',
    genre: '末世基建 / 工业经营',
    builtIn: true,
    content: [
      '【核心叙事笔法：底层实干派废土工业文】',
      '1. 算账与物理锚点：凡涉基建、行军、守城，必落到真实电力负荷、煤炭柴油吨位、弹药口径、抗生素保质期与工时损耗；绝不凭空变物资，每打赢一仗立即自然引出下一道具体后勤瓶颈。',
      '2. 烟火活人感：工友与幸存者按切身温饱安危反应（热白粥、厚工装、暖棚菜芽），拒绝脸谱化跪拜喊口号；对白短促带生活毛边，字面“说道/沉声道/淡淡道”全章严控 <= 1 次，非主视角配角只写动作、神态与半截话，严禁抢主视角心理独白。',
      '3. 有机呼吸节拍：单句成段与三句长推演段交替起伏（IQR >= 26），杜绝单段超 450 字粘连墙，也拒绝全篇 15 字电报体。',
      '4. 去 AI 腔死线：封杀“不由得/悄然/眼底闪过一丝/嘴角勾起弧度/空气仿佛凝固/呼吸一滞”及非对白破折号解释句。',
    ].join('\n'),
  },
  {
    id: 'skill_general_serial_prose',
    name: '高留存商业连载去AI腔通用引擎 v2',
    genre: '通用长篇连载',
    builtIn: true,
    content: [
      '【核心叙事笔法：高信息密度商业连载】',
      '1. 镜头克制与信息差推进：以具体动作细节、环境触感与利益博弈推着剧情走，严禁站在上帝视角替读者总结情绪或升华主题。',
      '2. 节奏张弛：每幕保持清晰的小钩子与预期违背，段长高低错落（IQR >= 26），章末稳落画面钩子或决策悬念。',
      '3. 严禁 AI 套话：禁止“不由得、悄然、眼底闪过一丝、空气仿佛凝固、久久不能平静”，禁止使用破折号做旁白注解。',
    ].join('\n'),
  },
];

export const BUILTIN_RHYTHM_POOLS = [
  {
    id: 'pool_action_breakout',
    name: '高燃战术突围与硬核交火',
    sceneTags: ['战斗', '突围', '清剿', 'Boss战', '遭遇战', '危机'],
    description: '短促动作切镜 + 战术协同算计 + 零废话高压突围节奏',
    slices: [
      {
        id: 'slice_builtin_breakout_1',
        title: '地下走廊毒雾截杀与拉闸封门（局部切片）',
        chars: 468,
        content: [
          '手电筒刺破昏暗走廊的瞬间，右侧太平间双开铁门猛地往外鼓凸，发出一声令人牙酸的金属呻吟。【批注：先写门板形变与声音先兆，不直接写“怪物冲出来了”，压迫感立刻立住】',
          '',
          '“屏息，退三步！”',
          '',
          '林默左手一把扣住后背上周铭的衣领往后急撤，右手消防斧顺势横架胸前。几乎在同一秒，刺鼻的高浓度福尔马林白雾混着医用笑气从门缝里喷涌而出，视野眨眼间只剩白茫茫一片。【批注：口令极短，动作连贯不拖泥带水，危机落到具体“福尔马林+笑气致盲”物理机制】',
          '',
          '铁靴踏碎积水的啪嗒声从四面八方围拢过来。陈千语和洛茜一言不发，两人背脊精准贴合，全凭荒原练出的听风辨位本能挥剑横扫，沉闷的骨肉分离声接连炸响，冲在最前头的三具白大褂傀儡连惨叫都没发出便栽倒在地。',
          '',
          '“左前方墙角两米二，红色应急铁盒！”周铭死死咬着舌尖忍住眼眶剧痛，嘶声报点。【批注：受伤配角发挥专属感知价值，全员无废人看戏】',
          '',
          '林默脚下发力踏裂地砖，迎着腥风一斧劈飞挂锁，五指攥住冰冷的铁闸总阀狠命往下一拽——轰隆一声巨响，千斤重的防火卷帘铁闸擦着火星砸进地面，硬生生将十几根紧追不舍的暗红肉索齐根夹断！',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'pool_base_industrial',
    name: '基地烟火日常与战前统筹',
    sceneTags: ['基建', '日常', '会议', '统筹', '整备', '后勤', '发展'],
    description: '产线爬坡实感 + 工友烟火气 + 条理清晰的战前算账',
    slices: [
      {
        id: 'slice_builtin_base_1',
        title: '物流园暖棚新芽与作战交底会（局部切片）',
        chars: 492,
        content: [
          '仓库装卸坪上，几十名换上统一深蓝工装的青壮汉子正喊着号子，将冶炼车间新压制出来的厚钢板和弹药箱码放得整整齐齐；西侧后院空地上，老电工何大爷站在梯子上拉设保温灯线，三座通了常明电的塑料暖棚里，刚播下去的水萝卜籽已经冒出了一层嫩绿的小芽尖。【批注：用厚钢板、常明电与水萝卜嫩芽三组实景并置，两句话把基建成果和末世希望感写透，绝不空喊“基地欣欣向荣”】',
          '',
          '不远处职工大食堂的烟囱飘出带着油香的白烟，几个帮厨大嫂坐在水池边一边择干菜一边说笑。家底越厚，往外伸拳头的时候腰杆子也就越硬。',
          '',
          '吃过晚饭，综合办公楼二层会议室的灯光准时亮起。',
          '',
          '林默拿记号笔在墙上那幅雍城南部详图上重重画了一个红圈，开门见山：“明天一早的目标定下来了，南三环外八公里，城南野生动物园。”【批注：开会直奔地图红圈与公里数，零寒暄铺垫】',
          '',
          '“那地方占地几千亩，树冠里盘旋着翅膀比轿车还宽的二阶猛禽，一旦队形脱节被天上地下合围，普通枪手撑不过三秒。”林默手指点向北侧密集仓库区，“而且必经之路紧挨着南城同盟老巢建材城，直线距离不到四公里——所有人今晚把枪擦亮，弹匣压满。”',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'pool_intrigue_negotiation',
    name: '势力交锋与信息差博弈',
    sceneTags: ['谈判', '试探', '交易', '潜入', '博弈', '信息差'],
    description: '话留三分 + 筹码底牌试探 + 微表情与利益拉锯',
    slices: [
      {
        id: 'slice_builtin_intrigue_1',
        title: '电站门前以货易煤的底线试探（局部切片）',
        chars: 425,
        content: [
          '三米高的加固围墙后头，两根黑洞洞的猎枪管顺着射击孔探了出来，看守汉子盯着完好无损开过尸群路段的改装皮卡，喉头明显动了动。【批注：用守卫对“活着穿过死路”的本能忌惮侧面烘托主角一行实力】',
          '',
          '林默没下车，只是降下半截防弹车窗，随手把一罐还没拆封的午餐肉抛在引擎盖上，金属罐底磕出清脆的一声响。',
          '',
          '“城南基地，找你们管事的谈笔买卖。”',
          '',
          '片刻后，腰别五四手枪、兜里揣着半根干烟的老赵沉着脸走出铁门，目光先在皮卡染血的防撞梁上扫了一圈，才抬眼看向驾驶座：“昨天东边两支车队在这条路上折了一半人。说吧，想要什么？”',
          '',
          '“五十吨无烟煤。”林默指尖敲了敲方向盘，语气平淡得像在菜市场问价，“拿抗生素和现成的密封熟食换，一手交钱一手交货，谁也不欠谁人情。”【批注：不画空头大饼，直接亮硬通货并划清边界，符合老江湖沟通逻辑】',
        ].join('\n'),
      },
    ],
  },
];

export function resolvePlannotatorExe() {
  const candidates = [
    process.env.PLANNOTATOR_EXE || '',
    path.join( process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'plannotator', 'plannotator.exe'),
    path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'plannotator.exe' : 'plannotator'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function resolveZhI18nScriptPath() {
  const p = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'novel-plannotator', 'assets', 'zh-cn-i18n.js');
  return existsSync(p) ? p : null;
}

/**
 * Deterministic 0-Token Slice Synthesizer for Plannotator `.txt` (`XEe` 1:1 DOM Range mode) + fallback anchor locator.
 *
 * Rules verified against `plannotator.exe` v0.29.3 binary:
 * - In `.txt` single-block mode (`block-0`), `startOffset` and `endOffset` are exact UTF-16 code unit indices in `\n`-normalized text!
 * - Resolves overlapping spans safely, removes `DELETION` ranges, inserts `【批注：${text}】` right after `COMMENT` spans in reverse offset order,
 *   and prepends `GLOBAL_COMMENT` notes into the slice guidance header.
 */
export function synthesizeAnnotatedSlice(rawBaseText, annotations = []) {
  const text = String(rawBaseText || '').replace(/\r\n/g, '\n');
  if (!Array.isArray(annotations) || annotations.length === 0) {
    return {
      synthesizedText: text.trim(),
      appliedCount: 0,
      globalNotes: [],
    };
  }

  const globalNotes = [];
  const operations = [];

  for (const ann of annotations) {
    if (!ann || typeof ann !== 'object') continue;
    const type = String(ann.type || '').toUpperCase();
    const noteText = String(ann.text || '')
      .replace(/【|】/g, (m) => (m === '【' ? '[' : ']'))
      .replace(/\r?\n+/g, ' ')
      .trim();
    const orig = String(ann.originalText || '').replace(/\r\n/g, '\n');

    if (type === 'GLOBAL_COMMENT') {
      if (noteText) globalNotes.push(noteText);
      continue;
    }

    if (type !== 'COMMENT' && type !== 'DELETION') continue;
    if (type === 'COMMENT' && !noteText) continue;

    let start = Number.isFinite(ann.startOffset) ? Number(ann.startOffset) : -1;
    let end = Number.isFinite(ann.endOffset) ? Number(ann.endOffset) : -1;

    // Verify 1:1 exact slice match first; if user edited document after creating an annotation or minor whitespace shifted, locate exact anchor
    const exactHit = start >= 0 && end >= start && end <= text.length && (!orig || text.slice(start, end) === orig);
    if (!exactHit) {
      if (orig) {
        // Search nearest occurrence to reported `start`
        let bestIdx = -1;
        let bestDist = Infinity;
        let searchFrom = 0;
        while (searchFrom <= text.length) {
          const idx = text.indexOf(orig, searchFrom);
          if (idx === -1) break;
          const dist = start >= 0 ? Math.abs(idx - start) : idx;
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = idx;
          }
          searchFrom = idx + 1;
        }
        if (bestIdx !== -1) {
          start = bestIdx;
          end = bestIdx + orig.length;
        } else {
          continue;
        }
      } else {
        continue;
      }
    }

    operations.push({
      type,
      start,
      end,
      noteText,
    });
  }

  // Sort by start ascending to filter overlaps cleanly, then apply in reverse order!
  operations.sort((a, b) => a.start - b.start || a.end - b.end);
  const nonOverlapping = [];
  for (const op of operations) {
    const prev = nonOverlapping[nonOverlapping.length - 1];
    if (!prev || op.start >= prev.end) {
      nonOverlapping.push(op);
    } else if (prev.type === 'COMMENT' && op.type === 'COMMENT') {
      // Merge overlapping comments at the later end boundary
      prev.end = Math.max(prev.end, op.end);
      prev.noteText = `${prev.noteText}；${op.noteText}`;
    }
    // If a DELETION overlaps a COMMENT, DELETION takes precedence if it came first, or skip conflicting inner span
  }

  let out = text;
  for (let i = nonOverlapping.length - 1; i >= 0; i--) {
    const op = nonOverlapping[i];
    if (op.type === 'DELETION') {
      out = out.slice(0, op.start) + out.slice(op.end);
    } else if (op.type === 'COMMENT') {
      out = `${out.slice(0, op.end)}【批注：${op.noteText}】${out.slice(op.end)}`;
    }
  }

  out = out.replace(/\n{3,}/g, '\n\n').trim();
  if (globalNotes.length > 0) {
    out = `【批注：本段总体节奏要领——${globalNotes.join('；')}】\n\n${out}`;
  }

  return {
    synthesizedText: out,
    appliedCount: nonOverlapping.length + globalNotes.length,
    globalNotes,
  };
}

/**
 * Compiles `<静态头部>` (Writing Skill + Rhythm Sample Pool) while strictly enforcing `<= 9,500` chars hard cap
 * and injecting the partial-slice anti-anchoring declaration!
 */
export function compileStaticStyleHeader({ skill, pool, targetWords = 4800 }) {
  const skillBody = String(skill?.content || BUILTIN_WRITING_SKILLS[0].content).trim();
  const slices = Array.isArray(pool?.slices) ? pool.slices.slice(0, 3) : [];

  const headerLines = [
    '【本书绑定独立写作 Skill】',
    skillBody,
    '',
    '<范文与技法批注学习区>',
    `⚠️ 篇幅与批注防跑偏铁律：以下 ${slices.length} 段仅为长章内的 ~2,000 字局部单幕连续切片，只用于示范句法颗粒度、动作衔接与活人对话，绝非整章起承转合篇幅！行内【批注：...】仅供你领悟技法，严禁在正文中输出任何批注符号；正式连载请严格按本章四步细纲舒展铺陈至约 ${targetWords} 字大章体量！`,
  ];

  let currentLen = headerLines.join('\n').length + 32;
  for (let i = 0; i < slices.length; i++) {
    const sl = slices[i];
    const block = `\n--- 局部节奏切片示范 #${i + 1}：《${sl.title || `样板${i + 1}`}》 ---\n${String(sl.content || '').trim()}\n`;
    if (currentLen + block.length > HARD_SAMPLE_PACKAGE_CHAR_LIMIT) {
      const remaining = HARD_SAMPLE_PACKAGE_CHAR_LIMIT - currentLen - 80;
      if (remaining > 300) {
        headerLines.push(`${block.slice(0, remaining)}…`);
      }
      break;
    }
    headerLines.push(block);
    currentLen += block.length;
  }
  headerLines.push('</范文与技法批注学习区>');

  const compiled = headerLines.join('\n');
  return {
    text: compiled,
    charCount: compiled.length,
    withinRedline: compiled.length <= HARD_SAMPLE_PACKAGE_CHAR_LIMIT,
  };
}

export class PlannotatorWorkshopManager {
  constructor({ dataDir, eventHub }) {
    this.dataDir = dataDir;
    this.eventHub = eventHub;
    this.skillsPath = path.join(this.dataDir, 'writing_skills.json');
    this.poolsPath = path.join(this.dataDir, 'rhythm_pools.json');
    this.stagingDir = path.join(this.dataDir, 'samples', 'staging');
    this.activeSessions = new Map();
  }

  async ensureSeeded() {
    await fs.mkdir(this.stagingDir, { recursive: true });
    if (!existsSync(this.skillsPath)) {
      await atomicWriteJson(this.skillsPath, { skills: BUILTIN_WRITING_SKILLS });
    }
    if (!existsSync(this.poolsPath)) {
      await atomicWriteJson(this.poolsPath, { pools: BUILTIN_RHYTHM_POOLS });
    }
  }

  async listSkills() {
    await this.ensureSeeded();
    const data = await readJsonSafe(this.skillsPath, { skills: BUILTIN_WRITING_SKILLS });
    return Array.isArray(data?.skills) && data.skills.length ? data.skills : BUILTIN_WRITING_SKILLS;
  }

  async upsertSkill(skillInput) {
    const skills = await this.listSkills();
    const id = skillInput.id || `skill_${Date.now().toString(36)}`;
    const entry = {
      id,
      name: String(skillInput.name || '未命名写作 Skill').trim(),
      genre: String(skillInput.genre || '自定义题材').trim(),
      builtIn: Boolean(skillInput.builtIn),
      content: String(skillInput.content || '').trim().slice(0, 4500),
      updatedAt: new Date().toISOString(),
    };
    const idx = skills.findIndex((s) => s.id === id);
    if (idx >= 0) skills[idx] = { ...skills[idx], ...entry };
    else skills.push(entry);
    await atomicWriteJson(this.skillsPath, { skills });
    return skills;
  }

  async deleteSkill(skillId) {
    const skills = (await this.listSkills()).filter((s) => s.id !== skillId || s.builtIn);
    await atomicWriteJson(this.skillsPath, { skills });
    return skills;
  }

  async listPools() {
    await this.ensureSeeded();
    const data = await readJsonSafe(this.poolsPath, { pools: BUILTIN_RHYTHM_POOLS });
    return Array.isArray(data?.pools) && data.pools.length ? data.pools : BUILTIN_RHYTHM_POOLS;
  }

  async upsertPool(poolInput) {
    const pools = await this.listPools();
    const id = poolInput.id || `pool_${Date.now().toString(36)}`;
    const slices = (Array.isArray(poolInput.slices) ? poolInput.slices : []).slice(0, 3).map((sl, i) => {
      const content = String(sl.content || '').replace(/\r\n/g, '\n').trim();
      return {
        id: sl.id || `slice_${Date.now().toString(36)}_${i + 1}`,
        title: String(sl.title || `局部切片 #${i + 1}`).trim(),
        chars: content.length,
        content,
      };
    });

    const totalSliceChars = slices.reduce((acc, s) => acc + s.chars, 0);
    if (totalSliceChars > HARD_SAMPLE_PACKAGE_CHAR_LIMIT) {
      throw new Error(`样本池切片总字数 (${totalSliceChars} 字) 超过 ${HARD_SAMPLE_PACKAGE_CHAR_LIMIT} 字硬红线，请精简为 ≤3 段 2,000 字局部切片！`);
    }

    const entry = {
      id,
      name: String(poolInput.name || '自定义节奏池').trim(),
      sceneTags: Array.isArray(poolInput.sceneTags)
        ? poolInput.sceneTags.map((t) => String(t).trim()).filter(Boolean)
        : String(poolInput.sceneTags || '')
            .split(/[,，、\s]+/)
            .map((t) => t.trim())
            .filter(Boolean),
      description: String(poolInput.description || '').trim(),
      slices,
      updatedAt: new Date().toISOString(),
    };
    const idx = pools.findIndex((p) => p.id === id);
    if (idx >= 0) pools[idx] = entry;
    else pools.push(entry);
    await atomicWriteJson(this.poolsPath, { pools });
    return pools;
  }

  async deletePool(poolId) {
    const pools = (await this.listPools()).filter((p) => p.id !== poolId);
    await atomicWriteJson(this.poolsPath, { pools: pools.length ? pools : BUILTIN_RHYTHM_POOLS });
    return await this.listPools();
  }

  /**
   * Toggle `novel-plannotator` hook mode ('manual' during mass production vs 'annotate' during manual review).
   */
  async setNovelPlannotatorSilent(silent = true) {
    const npDataDir = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'novel-plannotator');
    const cfgPath = path.join(npDataDir, 'config.json');
    const cur = (await readJsonSafe(cfgPath, {})) || {};
    const next = {
      mode: silent ? 'manual' : 'annotate',
      scope: cur.scope || 'novel',
      locale: cur.locale || 'zh-CN',
      extensions: cur.extensions || ['.md', '.txt'],
      maxRoundsPerTurn: cur.maxRoundsPerTurn || 5,
    };
    await atomicWriteJson(cfgPath, next);
    return next;
  }

  async getNovelPlannotatorStatus() {
    const cfgPath = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'novel-plannotator', 'config.json');
    const cur = (await readJsonSafe(cfgPath, { mode: 'annotate' })) || { mode: 'annotate' };
    return {
      installed: Boolean(resolvePlannotatorExe()),
      exePath: resolvePlannotatorExe() || '',
      mode: cur.mode || 'annotate',
      isSilentForBatch: cur.mode === 'manual',
    };
  }

  /**
   * Launches a real `plannotator.exe annotate <staging.txt> --gate --json --browser none` session
   * fronted by a local transparent Node reverse proxy that:
   * 1. Injects Chinese localization (`zh-cn-i18n.js`);
   * 2. Captures `/api/source/save` atomic plain-text edits;
   * 3. Captures `/api/approve` or `/api/feedback` exact UTF-16 range `annotations[]` and deterministically synthesizes
   *    either a Rhythm Pool slice (`mode: 'sample_slice'`) or an Inbox revised chapter (`mode: 'inbox_chapter'`).
   */
  async launchPlannotatorSession({
    mode = 'sample_slice', // 'sample_slice' | 'inbox_chapter'
    title = '墨枢样本精修与批注合成',
    initialText = '',
    poolId = '',
    sliceTitle = '精修局部切片',
    bookId = '',
    chapterId = '',
    openBrowser = true,
    onCompleted = null,
  }) {
    const exe = resolvePlannotatorExe();
    if (!exe) {
      throw new Error('未检测到本机 plannotator.exe，请确认已安装 Plannotator');
    }
    await this.ensureSeeded();

    const sessionId = `pln_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    // ALWAYS use `.txt` staging copy so plannotator activates XEe 1:1 DOM Range offsets AND never overwrites `chapters/*.md` directly!
    const stagingFile = path.join(this.stagingDir, `${sessionId}.txt`);
    const resultFile = path.join(this.stagingDir, `${sessionId}.result.json`);
    const normalizedInit = String(initialText || '').replace(/\r\n/g, '\n').trim() + '\n';
    await atomicWriteFile(stagingFile, normalizedInit, 'utf8');

    const zhScriptPath = resolveZhI18nScriptPath();
    const zhScriptBuf = zhScriptPath ? await fs.readFile(zhScriptPath).catch(() => Buffer.from('')) : Buffer.from('');

    let capturedAnnotations = [];
    let latestSavedText = normalizedInit;

    const proc = spawn(
      exe,
      ['annotate', stagingFile, '--title', title, '--gate', '--json', '--result-file', resultFile, '--browser', 'none'],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );

    const upstreamUrl = await new Promise((resolve, reject) => {
      const urlRe = /https?:\/\/(?:localhost|127\.0\.0\.1):\d+[^\s]*/i;
      const timer = setTimeout(() => reject(new Error('等待 plannotator 本地服务启动超时 (12s)')), 12000);
      const onChunk = (chunk) => {
        const m = String(chunk).match(urlRe);
        if (m) {
          clearTimeout(timer);
          resolve(m[0].replace(/\/+$/, ''));
        }
      };
      proc.stdout.on('data', onChunk);
      proc.stderr.on('data', onChunk);
      proc.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`plannotator 提前退出 (code=${code})`));
      });
    });

    const parsedUpstream = new URL(upstreamUrl);
    const upstreamHost = parsedUpstream.hostname || '127.0.0.1';
    const upstreamPort = Number(parsedUpstream.port);

    let proxyPort = 0;
    const proxyServer = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      if (reqPath === '/__plannotator_zh__.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': zhScriptBuf.length,
          'Cache-Control': 'no-store',
        });
        res.end(zhScriptBuf);
        return;
      }

      const bodyChunks = [];
      req.on('data', (c) => bodyChunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(bodyChunks);
        if (req.method === 'POST' && rawBody.length > 0) {
          try {
            const parsed = JSON.parse(rawBody.toString('utf8'));
            if (reqPath === '/api/source/save' && typeof parsed?.text === 'string') {
              latestSavedText = parsed.text.replace(/\r\n/g, '\n');
            } else if ((reqPath === '/api/approve' || reqPath === '/api/feedback') && Array.isArray(parsed?.annotations)) {
              capturedAnnotations = parsed.annotations;
            }
          } catch {}
        }

        const fwdHeaders = {};
        for (const [k, v] of Object.entries(req.headers)) {
          const kl = k.toLowerCase();
          if (['connection', 'keep-alive', 'transfer-encoding', 'accept-encoding', 'content-length'].includes(kl)) continue;
          if (kl === 'host') fwdHeaders[k] = `${upstreamHost}:${upstreamPort}`;
          else if ((kl === 'origin' || kl === 'referer') && typeof v === 'string') {
            fwdHeaders[k] = v.replace(new RegExp(`(127\\.0\\.0\\.1|localhost):${proxyPort}`, 'gi'), `${upstreamHost}:${upstreamPort}`);
          } else {
            fwdHeaders[k] = v;
          }
        }
        fwdHeaders.Host = `${upstreamHost}:${upstreamPort}`;
        fwdHeaders['Accept-Encoding'] = 'identity';
        if (rawBody.length > 0) fwdHeaders['Content-Length'] = rawBody.length;

        const upReq = http.request(
          {
            hostname: upstreamHost,
            port: upstreamPort,
            method: req.method,
            path: req.url,
            headers: fwdHeaders,
          },
          (upRes) => {
            const ct = String(upRes.headers['content-type'] || '').toLowerCase();
            if (ct.includes('text/event-stream')) {
              res.writeHead(upRes.statusCode || 200, {
                'Content-Type': upRes.headers['content-type'] || 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive',
              });
              upRes.pipe(res);
              return;
            }

            const respChunks = [];
            upRes.on('data', (c) => respChunks.push(c));
            upRes.on('end', () => {
              let outBuf = Buffer.concat(respChunks);
              if (ct.includes('text/html') && req.method !== 'HEAD' && zhScriptBuf.length > 0) {
                let html = outBuf.toString('utf8');
                html = html.replace(/<html\b([^>]*?)\blang="[^"]*"/i, '<html$1lang="zh-CN"');
                if (!html.includes('/__plannotator_zh__.js')) {
                  const tag = '<script src="/__plannotator_zh__.js"></script>';
                  html = html.includes('</head>') ? html.replace('</head>', `  ${tag}\n</head>`) : `${html}\n${tag}`;
                }
                outBuf = Buffer.from(html, 'utf8');
              }
              const outHeaders = {};
              for (const [hk, hv] of Object.entries(upRes.headers)) {
                const hkl = hk.toLowerCase();
                if (['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding'].includes(hkl)) continue;
                outHeaders[hk] = hv;
              }
              outHeaders['Content-Length'] = outBuf.length;
              res.writeHead(upRes.statusCode || 200, outHeaders);
              res.end(outBuf);
            });
          }
        );
        upReq.on('error', () => {
          if (!res.headersSent) res.writeHead(502);
          res.end('Upstream Plannotator closed');
        });
        if (rawBody.length > 0) upReq.write(rawBody);
        upReq.end();
      });
    });

    await new Promise((resolve) => {
      proxyServer.listen(0, '127.0.0.1', () => {
        proxyPort = proxyServer.address().port;
        resolve();
      });
    });

    const proxyUrl = `http://127.0.0.1:${proxyPort}`;
    if (openBrowser && process.env.PLANNOTATOR_NO_BROWSER !== '1') {
      if (process.platform === 'win32') {
        spawn('cmd.exe', ['/c', 'start', '', proxyUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      }
    }

    const sessionRecord = {
      sessionId,
      mode,
      proxyUrl,
      stagingFile,
      startedAt: Date.now(),
    };
    this.activeSessions.set(sessionId, sessionRecord);

    proc.once('exit', async () => {
      this.activeSessions.delete(sessionId);
      try {
        proxyServer.close();
      } catch {}

      try {
        const diskText = await fs.readFile(stagingFile, 'utf8').catch(() => latestSavedText);
        const decisionObj = (await readJsonSafe(resultFile, {})) || {};
        if (decisionObj.decision === 'dismissed') {
          this.eventHub?.emit('plannotator_dismissed', { sessionId, mode, bookId, chapterId, poolId });
          return;
        }

        if (mode === 'sample_slice' && poolId) {
          const synth = synthesizeAnnotatedSlice(diskText, capturedAnnotations);
          const pools = await this.listPools();
          const targetPool = pools.find((p) => p.id === poolId);
          if (targetPool) {
            const nextSlices = [...(targetPool.slices || [])];
            const newSlice = {
              id: `slice_${Date.now().toString(36)}`,
              title: sliceTitle || 'Plannotator 精修切片',
              chars: synth.synthesizedText.length,
              content: synth.synthesizedText,
            };
            if (nextSlices.length >= 3) nextSlices[nextSlices.length - 1] = newSlice;
            else nextSlices.push(newSlice);
            await this.upsertPool({ ...targetPool, slices: nextSlices });
          }
          await onCompleted?.({
            sessionId,
            mode,
            poolId,
            synthesizedText: synth.synthesizedText,
            appliedCount: synth.appliedCount,
          });
          this.eventHub?.emit('plannotator_synthesized', {
            sessionId,
            mode,
            poolId,
            appliedCount: synth.appliedCount,
            chars: synth.synthesizedText.length,
          });
        } else if (mode === 'inbox_chapter') {
          // For Inbox chapter repair: apply DELETION edits cleanly, strip COMMENT notes (or pass feedback), save clean manuscript!
          const deletionsOnly = capturedAnnotations.filter((a) => String(a?.type || '').toUpperCase() === 'DELETION');
          const cleanFixed = synthesizeAnnotatedSlice(diskText, deletionsOnly).synthesizedText;
          await onCompleted?.({
            sessionId,
            mode,
            bookId,
            chapterId,
            revisedProse: cleanFixed,
            feedback: decisionObj.feedback || '',
            annotationsCount: capturedAnnotations.length,
          });
          this.eventHub?.emit('plannotator_inbox_resolved', {
            sessionId,
            bookId,
            chapterId,
            chars: cleanFixed.length,
          });
        }
      } catch (err) {
        this.eventHub?.emit('plannotator_error', { sessionId, error: err.message });
      } finally {
        await fs.unlink(stagingFile).catch(() => {});
        await fs.unlink(resultFile).catch(() => {});
      }
    });

    return {
      sessionId,
      proxyUrl,
      stagingFile,
    };
  }
}
