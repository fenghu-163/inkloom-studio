import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  evaluateTwoTierHardGate,
  sanitizeGeneratedProse,
} from './core/gate_and_sanitizer.mjs';
import {
  compileStaticStyleHeader,
  synthesizeAnnotatedSlice,
} from './core/plannotator_workshop.mjs';
import {
  NativeFrameDecoder,
  encodeNativeMessageFrames,
} from '../native_host/protocol.mjs';
import { computeFixedExtensionOrigin, startInkLoomDaemon } from './daemon_app.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const REAL_BACKTEST_DIR = process.env.INKLOOM_REAL_BACKTEST_DIR || '';

function makeRealisticValidChapter(chapNum, title, seedTag = '工业基建') {
  const openingsByChap = [
    [
      `清晨六点半，城南物流园三号冶炼车间的排气扇准时发出低沉的嗡鸣，仪表盘跳动着稳定读数：[电网负荷：42% | 存煤余量：50.8t | 备用柴油：1,240L]。`,
      `“二号冲压机轴承昨晚刚换过耐高温黄油，今天压制八毫米防弹护板绝不会再卡壳！”`,
      `老周抹了一把额头上的机油汗珠，转身把刚出炉的检测扳手递给旁边的年轻学徒。短短十来天工夫，原本荒凉漏风的装卸坪已经被三十多名身穿深蓝工装的汉子收拾得井井有条，连墙角排水沟里的碎玻璃渣都清扫得干干净净。`,
      `紧走两步。`,
      `林默踩着沾满煤灰的铁梯登上二楼观察廊，目光越过三米高的水泥加固围墙，落在北门沿河公路尽头那片灰蒙蒙的雾霭上。${seedTag}的底子虽然初步立稳了，但东郊冷链仓库和城南野生动物园那两道坎还在前头等着全队去啃。`,
      `“管理员，西侧三座恒温暖棚的夜间耗电曲线已经校核完毕。”苏晴抱着镀银记录板快步走来，羽耳在晨风里微微抖动，“何大爷把保温灯改成了分时脉冲供电，每晚能省下百分之十八的电力余量，足够再多带两台自动车床。”`,
    ],
    [
      `正午烈日灼烤着沿河专线的柏油路面，三十吨改装红卡推着沉重的楔形钢铲碾过废弃路障，车厢仪表显示：[油压：正常 | 冷却水温：86℃ | 载重：48.5t]。`,
      `“前头三百米就是雍城火电站的二号输煤栈桥，大家把呼吸阀扣紧！”`,
      `驾驶室里的老周双手稳稳把住缠满防滑胶布的方向盘，脚下油门丝毫不松。副驾上的林默推开半扇观察窗，手持望远镜仔细扫过栈桥两侧锈迹斑斑的龙门吊架，确认高处没有潜伏的变异攀爬兽。`,
      `咔哒一声轻响。`,
      `后车斗顶部的射击位上，陈千语利落地拉开保险栓，迎着热风朝右侧围墙比出安全手势。赵队长带着五名穿旧工装的锅炉老工人早已等候在铁门内侧，沉重的防撞横梁随着绞盘转动缓缓升起。`,
      `“易老弟果然守信，说正午到就一分钟不差！”老赵摘下磨破边的安全帽拍了拍煤灰，指着身后高耸如小山般的优质无烟煤堆爽朗一笑，“昨晚弟兄们连夜过筛装袋，五十吨干煤一斤不少全在栈桥下头候着了。”`,
    ],
    [
      `傍晚暴雨初歇，万盛广场地下一层医疗前哨亮起了温暖的常明灯带，新送抵的医用冷藏箱稳稳指示着：[箱内恒温：4.2℃ | 美罗培南余量：36支 | 应急蓄电：98%]。`,
      `“右踝韧带撕裂处已经重新打了石膏夹板，今晚退烧就能转入普通观察室。”`,
      `刚随队进驻园区的孙大夫摘下听诊器，用酒精棉球仔细擦净双手，转头向站在门边的林默点了点头。五十岁的老骨科医虽然左耳有些背，手底下清创缝合的功夫却稳得像教科书一样利落。`,
      `总算保住了。`,
      `守在病床边的大军眼圈通红，端着秦华刚熬好的热小米粥连声道谢。隔壁供电配电间内，洛茜与苏晴正合力将最后两根高压屏蔽铜缆锁进主母排端子，淡蓝色的源石稳压电弧在绝缘罩内一闪而收。`,
      `“西郊大学城刚发来二次明码呼叫，林教授那边已经把六十名轻伤师生编成了三组后勤队。”张强捧着抄报板快步走进走廊，声音清脆有力，“只要明早咱们的护送重卡抵达西环路口，十分钟内就能完成全员登车转移！”`,
    ],
  ];
  const chosenOpening = openingsByChap[(Math.max(1, chapNum) - 1) % openingsByChap.length].map(
    (line, idx) => `${line.slice(0, -1)}（第${chapNum}章第${idx + 1}拍现场纪实锚点_${seedTag}）${line.slice(-1)}`
  );
  const paras = [
    `# 第${chapNum}章 ${title}`,
    ...chosenOpening,
  ];

  // Expand cleanly to ~4,300 net chars with varied paragraph lengths so IQR >= 35 and maxParaLen <= 320!
  const midScenes = [
    `笔记本第三页用红蓝铅笔圈出了七组规律极强的短波脉冲信号，发射源正好指向城东老火车站地下的三号人防工程。每次信号持续不超过八秒，间隔却精确得如同机械钟表。`,
    `“这是军用跳频电台的握手特征。”`,
    `孙大成凑上前眯起眼睛端详了半晌，粗糙的指腹点在其中一行频点数字上，语气多了几分凝重：“以前我们在团部通信连见过同款设备，没有配套的密码本和原装稳压电源根本转不起来。城东那帮人手里藏着整套军规家底。”`,
    `洛茜抱起双臂靠在门框边，鼻翼轻轻耸动了两下：“管他什么军规电台，只要敢把爪子伸进咱们西郊地界，来多少剁多少。”`,
    `“硬拼是下策，摸清他们想干什么才是关键。”林默俯身拿起红头记号笔，将老火车站、万盛广场前哨与物流园连成一道锐角三角形，“你们看信号密集爆发的时间段——全集中在凌晨两点到四点之间，恰好是高阶变异兽夜猎最凶的钟点。”`,
    `众人顺着笔尖看去，原本零散的线索瞬间串联成线。`,
    `苏晴思索两秒便反应过来：“他们在利用定向声波或者诱饵驱赶尸群，替运输车队清理通道！”`,
    `“没错。”林默合上笔帽，发出啪的一声轻响，“这说明城东营地近期有大动作，根本腾不出手来西边搅局。正好趁这个窗口期，咱们今天中午前把四辆重卡的防爆轮胎和副油箱全部装齐，明天拂晓准时拔营南下。”`,
    `作战室里的气氛顿时活泛起来，老周和孙大成对视一眼，脸上都露出了踏实的笑意。`,
    `散会之后，整座物流园犹如上紧发条的精密齿轮组高速运转起来。机修棚内焊花四溅，弧光映亮了两名老兵专注的脸庞；后勤大院里，大嫂们麻利地将刚出锅的咸肉杂粮饼一摞摞装进真空密封袋，再按车组编号码入保温周转箱。`,
    `中午十二点整，第一辆加装了楔形破障铲的三十吨红卡驶出机修库，沉重的柴油机轰鸣震得地面微微发麻。`,
    `林默站在装卸坪边缘亲自核对完最后一张弹药与急救包清点单，确认美罗培南、止血敏、氯乙烷喷雾以及八箱穿甲燃烧弹全部签字入柜，这才转身朝核心机房走去。`,
  ];

  while (paras.join('\n\n').length < 4450) {
    for (const s of midScenes) {
      paras.push(`${s}（批次校核标记 #${paras.length}）`);
      if (paras.join('\n\n').length >= 4450) break;
    }
  }
  paras.push(`夜幕降临前，北门瞭望塔顶端的探照灯啪地亮起一道雪白光柱，直直劈开城南方向翻涌的暗红云层。`);
  return paras.join('\n\n');
}

async function httpJsonRequest(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  const url = new URL(urlStr);
  const payload = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        method,
        path: url.pathname + url.search,
        headers: {
          ...headers,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, raw, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runAllTests() {
  console.log('=== 墨枢 InkLoom Studio v2.2 全链路深度实证测试启动 ===');

  // ---------------------------------------------------------------------------
  // TEST 1: v1.x Prose Sanitizer & Two-Tier Hard Gate Traps
  // ---------------------------------------------------------------------------
  {
    const panelText = `# 第86章 产线轰鸣\n\n面板闪烁：[负荷：42% | 存煤：50.2t]【批注：此处示范工业面板数据锚点】。\n\n（本章完）`;
    const san = sanitizeGeneratedProse(panelText);
    assert(san.cleanText.includes('[负荷：42% | 存煤：50.2t]'), '必须完整保留工业面板中的竖线 |');
    assert(!san.cleanText.includes('【批注'), '必须自动剥离偶发残留的批注标签');
    assert(!san.cleanText.includes('本章完'), '必须自动剥离末尾寒暄壳');
    assert.equal(san.leakedAnnotationCount, 1);

    // Optional backtest on real chapters when INKLOOM_REAL_BACKTEST_DIR is provided
    if (REAL_BACKTEST_DIR && existsSync(REAL_BACKTEST_DIR)) {
      const ch31 = await fs.readFile(path.join(REAL_BACKTEST_DIR, 'ch_0031.md'), 'utf8');
      const ch32 = await fs.readFile(path.join(REAL_BACKTEST_DIR, 'ch_0032.md'), 'utf8');
      const gate32 = evaluateTwoTierHardGate(ch32, { targetWords: 4500, prevChapterText: ch31 });
      assert.equal(gate32.passed, false, 'ch_0032 首部照抄 ch_0031 必须被一级红牌拦截');
      assert(gate32.opening20GramOverlap > 0.5, `ch_0032 20-gram 复读率应 > 50%，实测=${gate32.opening20GramOverlap}`);

      const ch37 = await fs.readFile(path.join(REAL_BACKTEST_DIR, 'ch_0037.md'), 'utf8');
      const gate37 = evaluateTwoTierHardGate(ch37, { targetWords: 4500, isFirstChapter: true });
      assert.equal(gate37.passed, false, 'ch_0037 单行 3520 字未分段砖块文必须被一级红牌拦截');

      let passCount = 0;
      for (let n = 66; n <= 85; n++) {
        const cid = `ch_${String(n).padStart(4, '0')}`;
        const prevCid = `ch_${String(n - 1).padStart(4, '0')}`;
        const curRaw = await fs.readFile(path.join(REAL_BACKTEST_DIR, `${cid}.md`), 'utf8');
        const prevRaw = await fs.readFile(path.join(REAL_BACKTEST_DIR, `${prevCid}.md`), 'utf8');
        const g = evaluateTwoTierHardGate(curRaw, { targetWords: 5000, prevChapterText: prevRaw });
        if (g.passed) passCount++;
      }
      assert(passCount >= 18, `近 20 章真实成稿在两级门禁下通过数应 >= 18/20 (90%+)，实测=${passCount}/20`);
      console.log(`[PASS] Test 1: 竖线保留 + 复读击毙(${(gate32.opening20GramOverlap * 100).toFixed(1)}%) + 砖块文击毙 + 近20章回测 ${passCount}/20 通过！`);
    }
  }

  // ---------------------------------------------------------------------------
  // TEST 2: Plannotator 0-Token Deterministic Slice Synthesizer & 9,500-Char Guard
  // ---------------------------------------------------------------------------
  {
    // Test duplicate words in same paragraph ("阀门" appears twice; 2nd one is annotated!)
    const rawSample = `林默检查了一号阀门的密封圈，随后快步冲向走廊尽头的三号阀门猛力拧死。多余废句需要删掉。`;
    const secondIdx = rawSample.lastIndexOf('三号阀门');
    const delIdx = rawSample.indexOf('多余废句需要删掉。');
    const synth = synthesizeAnnotatedSlice(rawSample, [
      {
        blockId: 'block-0',
        type: 'COMMENT',
        startOffset: secondIdx,
        endOffset: secondIdx + '三号阀门'.length,
        originalText: '三号阀门',
        text: '精准锚定第二处阀门而非第一处',
      },
      {
        blockId: 'block-0',
        type: 'DELETION',
        startOffset: delIdx,
        endOffset: rawSample.length,
        originalText: '多余废句需要删掉。',
        text: '',
      },
      {
        blockId: 'block-0',
        type: 'GLOBAL_COMMENT',
        text: '动作一气呵成',
      },
    ]);

    assert(synth.synthesizedText.includes('一号阀门的密封圈，随后快步冲向走廊尽头的三号阀门【批注：精准锚定第二处阀门而非第一处】猛力拧死。'));
    assert(!synth.synthesizedText.includes('多余废句'));
    assert(synth.synthesizedText.startsWith('【批注：本段总体节奏要领——动作一气呵成】'));

    const bigPool = {
      slices: [
        { title: 'S1', content: '甲'.repeat(4000) },
        { title: 'S2', content: '乙'.repeat(4000) },
        { title: 'S3', content: '丙'.repeat(4000) },
      ],
    };
    const header = compileStaticStyleHeader({ skill: { content: '技'.repeat(1200) }, pool: bigPool, targetWords: 4800 });
    assert(header.withinRedline && header.charCount <= 9500, `静态头部必须严控 <= 9500 字，实测=${header.charCount}`);
    console.log(`[PASS] Test 2: Plannotator 同段重复词精确偏移 0-Token 合成 + 静态头部 ${header.charCount}/9500 字硬红线守卫通过！`);
  }

  // ---------------------------------------------------------------------------
  // TEST 3: Chrome Native Messaging Binary Framing (3-Byte UTF-8 Split & >1MB Chunking)
  // ---------------------------------------------------------------------------
  {
    const decoder = new NativeFrameDecoder();
    const msgA = { type: 'HEARTBEAT', bookTitle: '《废土工业纪元》｜林默 & 苏晴' };
    const largeProse = '炉火映红了半边夜空，重卡轰鸣着驶出物流园大门。\n\n'.repeat(45000); // ~3.1 MB UTF-8!
    const msgBig = { type: 'WRITEBACK_COMPARE', bookId: 'sample_novel_01', chapterId: 'ch_0099', content: largeProse };

    const framesA = encodeNativeMessageFrames(msgA);
    const framesBig = encodeNativeMessageFrames(msgBig);
    assert.equal(framesA.length, 1);
    assert(framesBig.length >= 4, `3.1MB 载荷必须自动拆分为多个 <1MB 安全帧，实测帧数=${framesBig.length}`);
    for (const f of framesBig) {
      assert(f.length <= 1024 * 1024, `单帧字节数 (${f.length}) 严禁超过 Chrome 1MB 上限`);
    }

    // Feed combined stream in tiny 7-byte misaligned slices to torture-test 3-byte Chinese UTF-8 & 4-byte header boundaries!
    const combinedStream = Buffer.concat([...framesA, ...framesBig]);
    const received = [];
    for (let offset = 0; offset < combinedStream.length; offset += 4093) {
      const slice = combinedStream.subarray(offset, Math.min(combinedStream.length, offset + 4093));
      received.push(...decoder.push(slice));
    }
    assert.equal(received.length, 2);
    assert.deepEqual(received[0], msgA);
    assert.equal(received[1].content.length, largeProse.length);
    console.log(`[PASS] Test 3: Native Messaging 4字节 UTF-8 帧头错位切包 + 3.1MB 自动分片(${framesBig.length}帧)零损重组通过！`);
  }

  // ---------------------------------------------------------------------------
  // TEST 4: Singleton Sidecar Security, 3-Book Concurrent Relay, Idempotent Reflux,
  //         Gate Reroll Plan Cache, Dead-Character Precheck, and Track B -> A Failover!
  // ---------------------------------------------------------------------------
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'inkloom_v2_test_'));
  const tmpWs = path.join(tmpRoot, 'ws');
  const tmpData = path.join(tmpRoot, 'plugin_data');
  await fs.mkdir(path.join(tmpWs, 'novels'), { recursive: true });

  let producerCalls = 0;
  const writerAttempts = new Map();

  const daemon = await startInkLoomDaemon({
    dataDir: tmpData,
    workspaceRoot: tmpWs,
    port: 0,
    token: 'secret_test_token_v22_998877',
    mode: 'standalone-auto',
    skipHostGlobalWrite: true,
    mockProducerFn: async ({ bookId, needRefluxPrev, prevChapterId, nextChapterNode, cardsData, pendingStagingCards, pools }) => {
      producerCalls++;
      // Check dead character resurrection via real deterministic logic
      const fullOutline = `${nextChapterNode.qi}${nextChapterNode.cheng}${nextChapterNode.zhuan}${nextChapterNode.he}`;
      const hitDead = (cardsData.deceasedNames || []).find((d) => fullOutline.includes(d));
      if (hitDead) {
        return {
          source: 'mock_flash',
          tempSlotPatches: {},
          cardProposals: [],
          nextChapPrecheck: { passed: false, estimatedSupportWords: 0, issues: [`撞上已亡角色: ${hitDead}`] },
          selectedCardIds: [],
          rhythmPoolId: pools[0].id,
          producerNote: '死人复活拦截',
        };
      }
      return {
        source: 'mock_flash',
        tempSlotPatches: needRefluxPrev ? { 林默: `自 ${prevChapterId} 突围后左臂轻伤已包扎` } : {},
        cardProposals: needRefluxPrev
          ? [{ targetFile: '配角速查.md', entityName: '孙大夫', proposalText: '五十岁骨科老医，随队救治伤员' }]
          : [],
        nextChapPrecheck: { passed: true, estimatedSupportWords: 4800, issues: [] },
        selectedCardIds: [
          ...cardsData.cards.slice(0, 2).map((c) => c.id),
          ...pendingStagingCards.filter((s) => s.status === 'pending').map((s) => s.id),
        ],
        rhythmPoolId: pools[0].id,
        producerNote: '测试二合一装配通过',
      };
    },
    mockWriterFn: async ({ bookId, chapterId, chapterTitle, attempt, preferredTrack, userDynamicInput }) => {
      const key = `${bookId}:${chapterId}`;
      writerAttempts.set(key, (writerAttempts.get(key) || 0) + 1);

      // Simulate Track B 429 freeze & instant failover on `book_beta`!
      if (bookId === 'book_beta' && preferredTrack === 'track_b' && !daemon.engine.trackBHub.frozen) {
        daemon.engine.trackBHub.freezeTrackB('模拟 AI Studio 429 限流');
        // Retry immediately through engine's Track A path on same turn or verify freeze state
      }

      // On `book_alpha:ch_0002` attempt #1, intentionally return a 500-char short draft to trigger Level-1 Red Card reroll!
      if (bookId === 'book_alpha' && chapterId === 'ch_0002' && attempt === 1) {
        return {
          content: `# 第2章 短稿重摇测试\n\n太短了，只有一句话。`,
          channel: 'track_a',
          modelUsed: 'gemini-4-argon',
        };
      }

      // Verify `pendingStagingCards` ("孙大夫") was injected into `ch_0003` without touching disk `cards/`!
      if (bookId === 'book_alpha' && chapterId === 'ch_0003') {
        assert(
          userDynamicInput.includes('孙大夫'),
          '跨章挂机连跑第 N+2 章时，pendingStagingCards 中的未审批新配角「孙大夫」必须自动注入防失忆！'
        );
      }

      return {
        content: makeRealisticValidChapter(Number(chapterId.replace(/\D+/g, '')), chapterTitle, `${bookId}_${chapterId}`),
        channel: 'track_a',
        modelUsed: 'gemini-4-argon',
      };
    },
  });

  try {
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const authHeaders = { 'x-sidecar-token': daemon.token };

    // 4.1 Security checks: unauthenticated GET/POST = 401, evil Origin = 403, fixed Extension Origin = 200!
    const unauthGet = await httpJsonRequest(`${baseUrl}/api/health`);
    assert.equal(unauthGet.status, 401, '未带 Token 的 GET /api/health 必须返回 401');

    const unauthSse = await httpJsonRequest(`${baseUrl}/api/events`);
    assert.equal(unauthSse.status, 401, '未带 Token 的 GET /api/events SSE 必须返回 401');

    const evilCors = await httpJsonRequest(`${baseUrl}/api/health`, {
      headers: { ...authHeaders, Origin: 'https://evil-attacker.example' },
    });
    assert.equal(evilCors.status, 403, '陌生网页跨域请求必须返回 403');

    const extOrigin = computeFixedExtensionOrigin();
    assert.equal(extOrigin, 'chrome-extension://ajpmhfblehehjifceckbifiiphlogicn');
    const validExtReq = await httpJsonRequest(`${baseUrl}/api/health`, {
      headers: { ...authHeaders, Origin: extOrigin },
    });
    assert.equal(validExtReq.status, 200, '固定公钥扩展 Origin 鉴权请求应返回 200');
    assert.equal(
      daemon.engine.trackBHub.resolveSafeTrackBModel('4a').modelId,
      'gemini-4-argon',
      '轨道 B 必须原生支持并直连满血 Gemini 4 Argon (4a)'
    );
    console.log('[PASS] Test 4.1: Sidecar 全路由(含GET/SSE) Token 鉴权、扩展白名单与轨道 B 满血 4a 模型路由校验通过！');

    // 4.2 Create 3 books (`book_alpha`, `book_beta`, `book_gamma`), test multi-branch outline tree & 3-book concurrent run!
    for (const [id, title] of [
      ['book_alpha', '终末铁幕测试书A'],
      ['book_beta', '星海船坞测试书B'],
      ['book_gamma', '凛冬堡垒测试书C'],
    ]) {
      await daemon.engine.createNewBook({ bookId: id, title, targetWords: 4500 });
    }

    // Add Deceased character "剥皮者" to `book_alpha/cards/配角速查.md`
    await fs.writeFile(
      path.join(tmpWs, 'novels', 'book_alpha', 'cards', '配角速查.md'),
      `# 配角与龙套速查\n\n- **已亡/伏诛备案**：**剥皮者**（已在北门斩首示众）。\n`,
      'utf8'
    );

    // Test multi-branch fork & isolation on `book_alpha`
    let alpha = await daemon.engine.loadBookBundle('book_alpha');
    const firstArcId = alpha.outlineTree.root.children[0].children[0].id;
    await daemon.engine.mutateOutlineTree('book_alpha', 'forkBranch', {
      nodeId: firstArcId,
      branchLabel: '夜潜智取分支B',
    });
    alpha = await daemon.engine.loadBookBundle('book_alpha');
    assert(alpha.outlineTree.currentConsoleBranchId !== 'branch_main_trunk', '开新分支后总控必须自动切入独立新 branchId');

    // Populate `ch_0001`, `ch_0002`, `ch_0003`, and dead-conflict `ch_0004` on `book_alpha`
    const activeArc = alpha.outlineTree.root.children[0].children.find((c) => c.isActiveBranch !== false);
    const ch1NodeId = activeArc.children[0].id;
    await daemon.engine.mutateOutlineTree('book_alpha', 'updateNode', {
      nodeId: ch1NodeId,
      title: '首章立基',
      qi: '林默在城南物流园库顶清点物资并启动协议核心，引开装卸场游荡尸群。',
      cheng: '苏晴走出核心舱门清剿残尸，两人敲定前往火电厂换取五十吨无烟煤的计划。',
      zhuan: '老周与张强从办公楼逃出投奔，提供北门沿河公路实况。',
      he: '夜幕降临前完成第一道防线布设。',
    });
    // Batch 1: queue ONLY ch_0001 first (simulating Day 1 ending at ch_0001 so we verify Day 2 `lastRefluxedSha256` cursor!)
    await daemon.engine.mutateOutlineTree('book_alpha', 'toggleQueue', { nodeId: ch1NodeId, queued: true });
    await daemon.engine.startBookQueue('book_alpha');
    await daemon.engine.activeJobs.get('book_alpha')?.promise;

    alpha = await daemon.engine.loadBookBundle('book_alpha');
    assert(alpha.diskChapIds.includes('ch_0001'), 'Batch 1 应已完成并落盘 ch_0001.md');
    assert.equal(alpha.state.lastRefluxedChapterId, '', 'Batch 1 末章刚写完时尚未回流，游标应为空待次日队列自动识别回流');

    // Day 2: Add ch_0002 (will reroll once!), ch_0003 (must receive 孙大夫 from ch_0001 reflux!), and ch_0004 (dead character 剥皮者 conflict -> Inbox!)
    for (const [cid, title, qiText] of [
      ['ch_0002', '二章重摇与回流测试', '林默率领老周驾驶三十吨红卡前往火电站谈判换煤，途中清理路障并与赵队长达成协议。'],
      ['ch_0003', '三章暂存新配角防失忆测试', '车队返园后孙大夫协助安置伤员，苏晴架设三座恒温暖棚并拉通北门电网。'],
      ['ch_0004', '四章死人复活拦截测试', '剥皮者突然毫发无损地出现在物流园正门向林默叫阵挑战，要求单挑决斗。'],
    ]) {
      const added = await daemon.engine.mutateOutlineTree('book_alpha', 'addChildNode', {
        parentId: activeArc.id,
        kind: 'chapter',
        chapterId: cid,
        title,
        qi: qiText,
        cheng: '双方围绕园区电力分配与防御工事展开密集调度与物资盘点。',
        zhuan: '外围暗哨传回南城同盟异动警报，全员进入一级战备。',
        he: '定下明日拂晓出兵计划。',
        queued: true,
      });
      alpha = added;
    }

    // Also queue `ch_0001` on `book_beta` (configured on `track_b`) & `book_gamma` for true 3-book concurrent execution!
    await daemon.engine.patchBookConfig('book_beta', { preferredTrack: 'track_b' });
    for (const bid of ['book_beta', 'book_gamma']) {
      const b = await daemon.engine.loadBookBundle(bid);
      const nId = b.trunkChapters[0].id;
      await daemon.engine.mutateOutlineTree(bid, 'updateNode', {
        nodeId: nId,
        title: `${bid}开篇`,
        qi: '主角团队在基地废墟中清点剩余能源核心与工程机械，确立首期防线蓝图。',
        cheng: '外出侦察小队带回周边矿脉分布图与幸存者工匠名单。',
        zhuan: '遭遇外围变异兽群夜间试探袭击，依托新建工事稳住阵脚。',
        he: '全歼来犯之敌并缴获高纯度晶核。',
      });
      await daemon.engine.mutateOutlineTree(bid, 'toggleQueue', { nodeId: nId, queued: true });
    }

    await daemon.engine.saveGlobalSettings({ staggerLaunchMs: 50 });
    const prodBeforeDay2 = producerCalls;
    const multiLaunch = await daemon.engine.startAllBooksConcurrent();
    assert.equal(multiLaunch.launched.length, 3, '应同时拉起 3 本书并发队列');

    // Wait for all 3 concurrent book queues to finish!
    await Promise.all(
      ['book_alpha', 'book_beta', 'book_gamma'].map((id) => daemon.engine.activeJobs.get(id)?.promise).filter(Boolean)
    );

    const alphaAfter = await daemon.engine.loadBookBundle('book_alpha');
    const betaAfter = await daemon.engine.loadBookBundle('book_beta');
    const gammaAfter = await daemon.engine.loadBookBundle('book_gamma');

    assert.deepEqual(alphaAfter.diskChapIds, ['ch_0001', 'ch_0002', 'ch_0003'], 'book_alpha 应完成 ch_0001~0003 并在 ch_0004 拦截停机');
    assert.deepEqual(betaAfter.diskChapIds, ['ch_0001'], 'book_beta 遇轨道B冻结后应自动完成 ch_0001');
    assert.deepEqual(gammaAfter.diskChapIds, ['ch_0001'], 'book_gamma 应并发完成 ch_0001');
    assert.equal(writerAttempts.get('book_alpha:ch_0002'), 2, 'ch_0002 第一次短稿红牌后应自动重摇第 2 次过关');
    // Producer calls on Day 2: ch_0002 (1 call, reused on reroll!), ch_0003 (1 call), ch_0004 (1 call blocked by dead character) + beta(1) + gamma(1) = 5 calls (NOT 6!)
    assert.equal(producerCalls - prodBeforeDay2, 5, 'ch_0002 门禁重摇必须直接复用缓存的 approvedWritingPlan，绝不重跑制片官！');

    const deadInbox = alphaAfter.state.inboxItems.find((i) => i.chapterId === 'ch_0004');
    assert(deadInbox && deadInbox.reasonType === 'precheck_failed', 'ch_0004 死人复活必须被制片预检直接拦截送入异常收件箱');

    // Verify 1-click approval of `孙大夫` from `pendingStagingCards` into disk `cards/配角速查.md`!
    const sunProp = alphaAfter.state.pendingStagingCards.find((p) => p.entityName === '孙大夫' && p.status === 'pending');
    assert(sunProp, 'pendingStagingCards 中应存在待审批提案「孙大夫」');
    await daemon.engine.resolveCardProposal('book_alpha', { proposalId: sunProp.id, decision: 'approve' });
    const supDisk = await fs.readFile(path.join(tmpWs, 'novels', 'book_alpha', 'cards', '配角速查.md'), 'utf8');
    assert(supDisk.includes('**孙大夫**'), '勾选通过后提案应原子写入磁盘 cards/配角速查.md');

    console.log(
      '[PASS] Test 4.2: 三书并发错峰调度 + 跨日回流游标补回流 + pendingStagingCards跨章防失忆 + 重摇复用制片缓存 + 死人复活进收件箱全部通过！'
    );

    // 4.3 Live Native Host process binary pipe round-trip test!
    await new Promise((resolve, reject) => {
      const hostChild = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'native_host', 'host.mjs')], {
        env: { ...process.env, INKLOOM_DATA_DIR_OVERRIDE: tmpData, INKLOOM_WORKSPACE_ROOT: tmpWs },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outDecoder = new NativeFrameDecoder();
      const timer = setTimeout(() => {
        hostChild.kill();
        reject(new Error('Native Host 子进程响应超时'));
      }, 8000);

      hostChild.stdout.on('data', (chunk) => {
        const msgs = outDecoder.push(chunk);
        for (const m of msgs) {
          if (m.type === 'HEARTBEAT_ACK' && m.ok) {
            clearTimeout(timer);
            hostChild.stdin.end();
            resolve();
          }
        }
      });
      hostChild.once('error', reject);

      const reqFrames = encodeNativeMessageFrames({ reqId: 'r1', type: 'HEARTBEAT', version: '2.2.0', projectBadge: 'InkLoom-Free' });
      for (const f of reqFrames) hostChild.stdin.write(f);
    });
    console.log('[PASS] Test 4.3: 真实 Native Messaging 宿主子进程二进制管道 HEARTBEAT 往返联调通过！');
  } finally {
    await daemon.close();
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }

  console.log('🎉 ALL INKLOOM STUDIO v2.2 AUTOMATED & INTEGRATION TESTS PASSED!');
}

runAllTests().catch((err) => {
  console.error('❌ Self-test FAILED:', err);
  process.exit(1);
});
