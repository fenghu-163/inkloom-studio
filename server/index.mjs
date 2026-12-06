import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { callDaemonRpc, ensureLiveDaemonEndpoint } from './core/daemon_client.mjs';
import { renderStandaloneOrEmbeddedHtml } from './daemon_app.mjs';

const APP_URI = 'ui://inkloom-studio/app.html';

function parseCliArgs(argv) {
  const out = {};
  for (const a of argv) {
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) out[a.slice(2, eq)] = a.slice(eq + 1);
      else out[a.slice(2)] = 'true';
    }
  }
  return out;
}

const cli = parseCliArgs(process.argv.slice(2));
const clientOpts = {
  dataDir: cli.data_dir || '',
  workspaceRoot: cli.workspace_root || '',
};

async function main() {
  await ensureLiveDaemonEndpoint(clientOpts).catch(() => {});

  const mcp = new McpServer(
    { name: 'inkloom-studio', version: '2.2.0' },
    { capabilities: { resources: {}, tools: {} } }
  );

  const uiResourceMeta = { prefersBorder: false };

  registerAppResource(
    mcp,
    '墨枢 InkLoom v2.2 · 多书并发小说生产线',
    APP_URI,
    {
      description: '墨枢 v2.2 双切主视图：多书并发队列驾驶舱 ⇄ 自由多级多分支大纲树 & 样本工坊',
      _meta: { ui: uiResourceMeta },
    },
    async () => {
      const ep = await ensureLiveDaemonEndpoint(clientOpts);
      const html = await renderStandaloneOrEmbeddedHtml({
        port: 0,
        token: '',
        bootExtras: { standaloneHintUrl: `http://127.0.0.1:${ep.port}/?token=${encodeURIComponent(ep.token)}` },
      });
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: uiResourceMeta },
          },
        ],
      };
    }
  );

  const openSchema = {
    bookId: z.string().optional().describe('可选：目标书籍 ID，如 my_novel_01'),
    chapterId: z.string().optional().describe('可选：聚焦章节号，如 ch_0086'),
    view: z.string().optional().describe('可选：初始主视图 canvas | cockpit | outlines'),
  };

  function normalizeViewMode(v) {
    if (v === 'cockpit' || v === 'workbench') return 'cockpit';
    if (v === 'outlines' || v === 'forge') return 'outlines';
    return 'canvas';
  }

  async function buildOpenResponse(inputArgs = {}) {
    const viewMode = normalizeViewMode(inputArgs.view);
    const ep = await ensureLiveDaemonEndpoint(clientOpts);
    const snap = await callDaemonRpc('bootstrap', { bookId: inputArgs.bookId || '' }, clientOpts);
    const book = snap.book;
    const standaloneUrl = `http://127.0.0.1:${ep.port}/?token=${encodeURIComponent(ep.token)}${
      book ? `&book=${encodeURIComponent(book.id)}` : ''
    }&view=${encodeURIComponent(viewMode)}`;

    const summary = {
      activeBookId: book?.id || '',
      bookTitle: book?.title || '',
      focusChapterId: inputArgs.chapterId || '',
      viewMode,
      standaloneUrl,
      booksCount: snap.books?.length || 0,
    };

    return {
      content: [
        {
          type: 'text',
          text: `已连接墨枢 InkLoom v2.2 常驻调度中枢（共纳管 ${summary.booksCount} 本长篇小说${
            book ? `，当前聚焦《${book.title}》` : ''
          }）。独立全屏工作台地址：${standaloneUrl}`,
        },
      ],
      structuredContent: { ...snap, ...summary },
    };
  }

  registerAppTool(
    mcp,
    'open_inkloom_studio',
    {
      title: '墨枢 · 多书并发小说生产线 (v2.2)',
      description: '打开墨枢 v2.2 工作台（多书并发队列驾驶舱 ⇄ 自由多级分支大纲树 & 样本工坊）。',
      inputSchema: openSchema,
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: '墨枢 · 小说工作台' },
            { type: 'global', title: '墨枢 · 小说生产线' },
          ],
        },
      },
    },
    async (inputArgs) => buildOpenResponse(inputArgs)
  );

  registerAppTool(
    mcp,
    'embed_inkloom_inline',
    {
      title: '在对话流内嵌墨枢 v2.2 控制台',
      description: '在当前对话消息流中直接内嵌展示可交互的墨枢 v2.2 多书队列驾驶舱或大纲树。',
      inputSchema: openSchema,
      _meta: { ui: { resourceUri: APP_URI } },
    },
    async (inputArgs) => buildOpenResponse(inputArgs)
  );

  registerAppTool(
    mcp,
    'app_rpc',
    {
      title: 'InkLoom v2.2 App-Only RPC Bridge',
      description: 'Internal authenticated bridge forwarding UI actions & pollEvents to Singleton Sidecar Daemon.',
      inputSchema: {
        action: z.string(),
        params: z.record(z.unknown()).optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ action, params }) => {
      const result = await callDaemonRpc(action, params || {}, clientOpts);
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: result };
    }
  );

  mcp.registerTool(
    'inkloom_deliver_draft',
    {
      title: '向墨枢提交指定书目与章节的正文成稿',
      description: '将创作或精修完成的章节正文精准回填至指定书籍与章节（多书安全隔离，bookId 与 chapterId 必填）。',
      inputSchema: {
        bookId: z.string().describe('必填：目标书目目录 ID，如 my_novel_01'),
        chapterId: z.string().describe('必填：目标章节号，如 ch_0086'),
        jobId: z.string().optional().describe('可选：调度作业租约 ID'),
        title: z.string().optional().describe('可选：章节标题'),
        content: z.string().describe('必填：完整章节纯正文内容'),
      },
    },
    async ({ bookId, chapterId, jobId, title, content }) => {
      const res = await callDaemonRpc('mcpDeliverDraft', { bookId, chapterId, jobId, title, content }, clientOpts);
      return {
        content: [
          {
            type: 'text',
            text: res.acceptedByActiveJob
              ? `已将《${bookId} · ${chapterId}》成稿交接给在途调度作业 (${res.jobId}) 进入两级硬门禁核验！`
              : `已将《${bookId} · ${chapterId}》成稿原子落盘归档并同步导出排版 TXT！`,
          },
        ],
      };
    }
  );

  mcp.registerTool(
    'inkloom_abort_chapter',
    {
      title: '写手发现细纲缺失或设定硬冲突时主动报缺停笔',
      description: '当评估本章细纲存在无法调和的硬逻辑冲突或空壳时，调用此工具中止本章并送入异常收件箱（禁止半截停笔挂起）。',
      inputSchema: {
        bookId: z.string().describe('必填：目标书目 ID'),
        chapterId: z.string().describe('必填：目标章节号'),
        jobId: z.string().optional(),
        reason: z.string().describe('必填：具体缺失或冲突点说明'),
      },
    },
    async ({ bookId, chapterId, jobId, reason }) => {
      await callDaemonRpc('mcpAbortChapter', { bookId, chapterId, jobId, reason }, clientOpts);
      return {
        content: [{ type: 'text', text: `已记录《${bookId} · ${chapterId}》停笔报缺并转入异常收件箱：${reason}` }],
      };
    }
  );

  mcp.registerTool(
    'inkloom_reply_to_card',
    {
      title: '向指定分支的大纲总控对话面板回传回复气泡',
      description: '窗口 A 大纲总控回复时调用（bookId 与 nodeId/branchId 必填），可选同步更新指定章节四步细纲。',
      inputSchema: {
        bookId: z.string().describe('必填：书目 ID'),
        nodeId: z.string().describe('必填：目标分支 ID (branchId)'),
        replyText: z.string().describe('完整回复内容'),
        patchOutline: z
          .object({
            id: z.string(),
            title: z.string().optional(),
            qi: z.string().optional(),
            cheng: z.string().optional(),
            zhuan: z.string().optional(),
            he: z.string().optional(),
          })
          .optional(),
      },
    },
    async ({ bookId, nodeId, replyText, patchOutline }) => {
      await callDaemonRpc(
        'deliverBranchConsoleReply',
        { bookId, branchId: nodeId, replyText, patchOutline: patchOutline || null },
        clientOpts
      );
      return {
        content: [{ type: 'text', text: `已将总控回复精准送达《${bookId}》分支「${nodeId}」！` }],
      };
    }
  );

  mcp.registerTool(
    'inkloom_get_book_overview',
    {
      title: '读取书目多级大纲树、队列进度、健康体检与暂存设定概览',
      description: '读取指定书目的激活主干章节进度、健康扫描结果、待审设定提案与临时槽（<10KB 轻量概览）。',
      inputSchema: {
        bookId: z.string().describe('必填：书目 ID，如 my_novel_01'),
      },
    },
    async ({ bookId }) => {
      const snap = await callDaemonRpc('bootstrap', { bookId }, clientOpts);
      const b = snap.book;
      const compact = {
        id: b.id,
        title: b.title,
        boundSkillId: b.state.boundSkillId,
        preferredTrack: b.state.preferredTrack,
        writerModelSlug: b.state.writerModelSlug,
        lastRefluxedChapterId: b.state.lastRefluxedChapterId,
        tempSlots: b.state.tempSlots,
        pendingProposals: (b.state.pendingStagingCards || []).filter((p) => p.status === 'pending'),
        unresolvedInboxCount: (b.state.inboxItems || []).filter((i) => !i.resolved).length,
        health: b.health,
        recentTrunkChapters: b.trunkChapters.slice(-15).map((c) => ({
          chapterId: c.chapterId,
          title: c.title,
          status: c.status,
          queued: c.queued,
        })),
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(compact, null, 2) }],
      };
    }
  );

  const transport = new StdioServerTransport();
  await mcp.connect(transport);
}

main().catch((err) => {
  console.error('[inkloom-mcp] Fatal error:', err);
  process.exit(1);
});
