import fs from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import {
  INKLOOM_SIDECAR_ID,
  atomicWriteFile,
  atomicWriteJson,
  isProcessAlive,
  readJsonSafe,
} from './paths_and_locks.mjs';

const execFileAsync = promisify(execFile);
const LS_SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService/';
const MAX_WIN32_CMDLINE_UTF16 = 26000;

export const MODEL_REGISTRY = [
  {
    slug: 'gemini-4-argon',
    label: 'Gemini 4 Argon (4a · 主力文学)',
    rpcEnum: 'MODEL_PLACEHOLDER_M417',
    tier: 'pro',
    quotaGroup: 'gemini',
    aiStudioSupported: true,
    aiStudioFree: true,
    aiStudioModelId: 'gemini-4-argon',
    aliases: ['gemini 4 argon', 'argon', '4a', '主力文学'],
  },
  {
    slug: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon (4c · 严密推演)',
    rpcEnum: 'MODEL_PLACEHOLDER_M427',
    tier: 'pro',
    quotaGroup: 'gemini',
    aiStudioSupported: true,
    aiStudioFree: true,
    aiStudioModelId: 'gemini-4-carbon',
    aliases: ['gemini 4 carbon', 'carbon', '4c'],
  },
  {
    slug: 'gemini-4-neon',
    label: 'Gemini 4 Neon (4n · 大纲总控)',
    rpcEnum: 'MODEL_PLACEHOLDER_M532',
    tier: 'pro',
    quotaGroup: 'gemini',
    aiStudioSupported: true,
    aiStudioFree: true,
    aiStudioModelId: 'gemini-4-neon',
    aliases: ['gemini 4 neon', 'neon', '4n'],
  },
  {
    slug: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen (4h · 轻快备选)',
    rpcEnum: 'MODEL_PLACEHOLDER_M525',
    tier: 'pro',
    quotaGroup: 'gemini',
    aiStudioSupported: true,
    aiStudioFree: true,
    aiStudioModelId: 'gemini-4-hydrogen',
    aliases: ['gemini 4 hydrogen', 'hydrogen', '4h'],
  },
  {
    slug: 'gemini-3.8-flash-high',
    label: 'Gemini 3.8 Flash (High · 极速制片)',
    rpcEnum: 'MODEL_PLACEHOLDER_M318',
    tier: 'flash',
    quotaGroup: 'gemini',
    aiStudioSupported: true,
    aiStudioFree: true,
    aiStudioModelId: 'gemini-3.8-flash',
    aliases: ['gemini 3.8 flash', 'flash', 'gemini-3.8-flash'],
  },
  {
    slug: 'claude-opus-5-5',
    label: 'Claude Opus 5.5 (High · 异构文学/终审)',
    rpcEnum: 'MODEL_PLACEHOLDER_M402',
    tier: 'pro',
    quotaGroup: '3p',
    aiStudioSupported: false,
    aiStudioFree: false,
    billingWarning: '非 Google 模型，仅走轨道 A 订阅池（需注意 3p-weekly 周限额）',
    aliases: ['claude opus 5.5', 'opus 5.5', 'claude opus'],
  },
  {
    slug: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5 (High · 轻快文学)',
    rpcEnum: 'MODEL_PLACEHOLDER_M405',
    tier: 'pro',
    quotaGroup: '3p',
    aiStudioSupported: false,
    aiStudioFree: false,
    billingWarning: '非 Google 模型，仅走轨道 A 订阅池',
    aliases: ['claude sonnet 5.5', 'claude sonnet 4.5', 'sonnet'],
  },
];

/**
 * Resolves any user/legacy display string to an exact verified CLI model slug,
 * preventing `agentapi`'s silent downgrade to `flash`!
 */
export function resolveModelSpec(rawModel, fallbackSlug = 'gemini-4-argon') {
  const s = String(rawModel || '').trim().toLowerCase();
  if (!s) return MODEL_REGISTRY.find((m) => m.slug === fallbackSlug) || MODEL_REGISTRY[0];

  const exact = MODEL_REGISTRY.find((m) => m.slug === s || m.label.toLowerCase() === s);
  if (exact) return exact;

  for (const m of MODEL_REGISTRY) {
    if (m.aliases.some((al) => s.includes(al))) return m;
  }
  return MODEL_REGISTRY.find((m) => m.slug === fallbackSlug) || MODEL_REGISTRY[0];
}

export function locateLanguageServerExe() {
  if (process.env.ANTIGRAVITY_AGENTAPI_EXE && existsSync(process.env.ANTIGRAVITY_AGENTAPI_EXE)) {
    return process.env.ANTIGRAVITY_AGENTAPI_EXE;
  }
  const home = os.homedir();
  const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates = [
    path.join(localApp, 'Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe'),
    path.join(localApp, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe'),
    'C:\\Program Files\\Antigravity\\resources\\bin\\language_server.exe',
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export function estimateWindowsCmdLineChars(exePath, args = []) {
  const quoteArg = (a) => {
    const str = String(a ?? '');
    if (!str.length) return '""';
    if (!/[\s"]/.test(str)) return str;
    // Windows CRT escaping adds backslashes before quotes and trailing backslashes
    const escaped = str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
    return `"${escaped}"`;
  };
  return [quoteArg(exePath), ...args.map(quoteArg)].join(' ').length;
}

/**
 * Ensures:
 * 1. `inkloom-writer.md` & `inkloom-producer.md` exist in `~/.gemini/config/agents/` so `--profile` always resolves globally.
 * 2. Dedicated empty-resource Sidecar project `<uuid>.json` exists in `~/.gemini/config/projects/`.
 * 3. `~/.gemini/config/config.json` has `"inkloom-studio/daemon": { enabled: true, projectId: <uuid>, schemaVersion: 1 }`.
 */
export async function ensureHostIntegrationConfigured(pluginRoot, { skipGlobalWrite = false } = {}) {
  const home = os.homedir();
  const configRoot = path.join(home, '.gemini', 'config');
  const projectsDir = path.join(configRoot, 'projects');
  const globalAgentsDir = path.join(configRoot, 'agents');
  const configJsonPath = path.join(configRoot, 'config.json');

  if (skipGlobalWrite) {
    return { sidecarProjectId: '', workspaceProjectId: '' };
  }

  await fs.mkdir(projectsDir, { recursive: true });
  await fs.mkdir(globalAgentsDir, { recursive: true });

  // 1. Sync zero-tool custom agents to global `~/.gemini/config/agents/`
  for (const agentFile of ['inkloom-writer.md', 'inkloom-producer.md']) {
    const src = path.join(pluginRoot, 'agents', agentFile);
    const dst = path.join(globalAgentsDir, agentFile);
    if (existsSync(src)) {
      const content = await fs.readFile(src, 'utf8');
      const existing = existsSync(dst) ? await fs.readFile(dst, 'utf8').catch(() => '') : '';
      if (existing !== content) {
        await atomicWriteFile(dst, content, 'utf8');
      }
    }
  }

  // 2. Scan `~/.gemini/config/projects/*.json` to find or create empty-resource Sidecar project + find workspace projectId
  let sidecarProjectId = '';
  let fallbackEmptyProjectId = '';
  let workspaceProjectId = '';
  const projectFiles = await fs.readdir(projectsDir).catch(() => []);
  for (const f of projectFiles) {
    if (!f.endsWith('.json')) continue;
    const pJson = await readJsonSafe(path.join(projectsDir, f), null);
    if (!pJson?.id) continue;
    if (pJson.sidecar?.sidecarId === INKLOOM_SIDECAR_ID) {
      sidecarProjectId = pJson.id;
    } else if (
      !fallbackEmptyProjectId &&
      pJson.sidecar?.sidecarId &&
      (!pJson.projectResources?.resources || pJson.projectResources.resources.length === 0)
    ) {
      fallbackEmptyProjectId = pJson.id;
    }
    const uris = (pJson.projectResources?.resources || []).map((r) => decodeURIComponent(String(r?.folderUri || '')).toLowerCase());
    const defaultWsName = path.basename(resolveDefaultWorkspaceRoot()).toLowerCase();
    if (defaultWsName && uris.some((u) => u.includes(defaultWsName))) {
      workspaceProjectId = pJson.id;
    }
  }

  const hostCfg = (await readJsonSafe(configJsonPath, {})) || {};
  const existingSidecarEntry = hostCfg.sidecars?.[INKLOOM_SIDECAR_ID];
  if (!sidecarProjectId && existingSidecarEntry?.projectId) {
    sidecarProjectId = existingSidecarEntry.projectId;
  }
  if (!sidecarProjectId) {
    sidecarProjectId = randomUUID();
  }

  const sidecarProjPath = path.join(projectsDir, `${sidecarProjectId}.json`);
  if (!existsSync(sidecarProjPath)) {
    await atomicWriteJson(sidecarProjPath, {
      id: sidecarProjectId,
      name: INKLOOM_SIDECAR_ID,
      projectResources: {},
      permissionGrants: {
        permissionGrants: {},
        v2Migrated: true,
      },
      settings: {
        artifactReviewMode: 'ARTIFACT_REVIEW_MODE_TURBO',
      },
      sidecar: {
        sidecarId: INKLOOM_SIDECAR_ID,
      },
    });
  }

  // 3. Ensure `sidecars["inkloom-studio/daemon"]` is enabled in `~/.gemini/config/config.json`
  if (
    !existingSidecarEntry ||
    existingSidecarEntry.enabled !== true ||
    existingSidecarEntry.projectId !== sidecarProjectId
  ) {
    hostCfg.sidecars = hostCfg.sidecars || {};
    hostCfg.sidecars[INKLOOM_SIDECAR_ID] = {
      ...(existingSidecarEntry || {}),
      enabled: true,
      projectId: sidecarProjectId,
      schemaVersion: 1,
    };
    await atomicWriteJson(configJsonPath, hostCfg);
  }

  return {
    sidecarProjectId,
    fallbackEmptyProjectId,
    workspaceProjectId,
  };
}

export function parseQuotaSummaryResponse(response, now = Date.now()) {
  const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const root = isObj(response?.response) ? response.response : isObj(response) ? response : {};
  const bucketFamily = (b) => String(b?.bucketId || '').replace(/-(5h|weekly)$/, '');
  const cadence = (b) => {
    if (Object.hasOwn(b, 'window')) return ['5h', 'weekly'].includes(b.window) ? b.window : null;
    return String(b?.bucketId || '').match(/-(5h|weekly)$/)?.[1] || null;
  };
  const readFraction = (b) => {
    const raw = Object.hasOwn(b, 'remainingFraction')
      ? b.remainingFraction
      : isObj(b.remaining)
      ? b.remaining.remainingFraction
      : undefined;
    if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, Math.min(1, raw));
    if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) {
      return Math.max(0, Math.min(1, Number(raw)));
    }
    return null;
  };

  let groups = Array.isArray(root.groups) ? root.groups.filter(isObj) : [];
  if (!groups.length && Array.isArray(root.buckets)) {
    const map = new Map();
    for (const b of root.buckets.filter(isObj)) {
      const fam = bucketFamily(b) || 'default';
      if (!map.has(fam)) map.set(fam, { displayName: b.displayName || fam, buckets: [] });
      map.get(fam).buckets.push(b);
    }
    groups = [...map.values()];
  }

  const parsedGroups = {};
  for (const [idx, g] of groups.entries()) {
    const buckets = Array.isArray(g.buckets) ? g.buckets.filter(isObj) : [];
    const id = buckets.map(bucketFamily).find(Boolean) || `group_${idx}`;
    const windows = {};
    for (const win of ['5h', 'weekly']) {
      const b = buckets.find((item) => cadence(item) === win);
      if (!b) {
        windows[win] = { available: false, remaining: null, disabled: false, resetAt: null };
      } else {
        const ts = typeof b.resetTime === 'string' ? Date.parse(b.resetTime) : NaN;
        windows[win] = {
          available: true,
          bucketId: String(b.bucketId || ''),
          remaining: readFraction(b),
          disabled: b.disabled === true,
          resetAt: Number.isFinite(ts) ? new Date(ts).toISOString() : null,
          expired: Number.isFinite(ts) && ts <= now,
          description: String(b.description || ''),
        };
      }
    }
    parsedGroups[id] = {
      id,
      name: String(g.displayName || id),
      description: String(g.description || ''),
      windows,
    };
  }

  return parsedGroups;
}

/**
 * Extracts the final assistant message text from `~/.gemini/antigravity/brain/<convId>/.system_generated/logs/transcript.jsonl`
 * (automatically resolving truncated turns from `transcript_full.jsonl`).
 */
export async function extractAssistantReplyFromTranscript(conversationId) {
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain', conversationId, '.system_generated', 'logs');
  const compactPath = path.join(brainDir, 'transcript.jsonl');
  const fullPath = path.join(brainDir, 'transcript_full.jsonl');
  if (!existsSync(compactPath)) return '';

  const rawCompact = await fs.readFile(compactPath, 'utf8').catch(() => '');
  const lines = rawCompact.split(/\r?\n/).filter((l) => l.trim());
  let targetLineIdx = -1;
  let bestContent = '';

  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const entry = JSON.parse(lines[i]);
      if (entry?.source === 'MODEL' && typeof entry.content === 'string' && entry.content.trim()) {
        const isTruncated = Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content');
        if (isTruncated && existsSync(fullPath)) {
          targetLineIdx = i;
        } else {
          bestContent = entry.content;
        }
        break;
      }
    } catch {}
  }

  if (targetLineIdx >= 0 && existsSync(fullPath)) {
    const rawFull = await fs.readFile(fullPath, 'utf8').catch(() => '');
    const fullLines = rawFull.split(/\r?\n/).filter((l) => l.trim());
    if (fullLines[targetLineIdx]) {
      try {
        const fullEntry = JSON.parse(fullLines[targetLineIdx]);
        if (typeof fullEntry?.content === 'string' && fullEntry.content.trim()) {
          bestContent = fullEntry.content;
        }
      } catch {}
    }
  }

  return bestContent.trim();
}

export class AntigravityHostBridge {
  constructor({ pluginRoot, workspaceRoot }) {
    this.pluginRoot = pluginRoot;
    this.workspaceRoot = workspaceRoot;
    this.cachedServer = null;
    this.discoveredAt = 0;
    this.quotaCache = null;
    this.quotaAt = 0;
    this.sidecarProjectId = process.env.ANTIGRAVITY_PROJECT_ID || '';
    this.workspaceProjectId = '';
  }

  async init({ skipGlobalWrite = false } = {}) {
    const ids = await ensureHostIntegrationConfigured(this.pluginRoot, { skipGlobalWrite });
    if (ids.sidecarProjectId) this.sidecarProjectId = ids.sidecarProjectId;
    if (ids.fallbackEmptyProjectId) this.fallbackEmptyProjectId = ids.fallbackEmptyProjectId;
    if (ids.workspaceProjectId) this.workspaceProjectId = ids.workspaceProjectId;
    return ids;
  }

  /**
   * Discovers the live `language_server` HTTP port & full-privilege `csrfToken` via `~/.gemini/antigravity/daemon/{ls,hub}_*.json`,
   * upgrading past restricted `sidecar-env` tokens so `RetrieveUserQuotaSummary` & `GetAllCascadeTrajectories` never hit 403!
   */
  async discoverServer(force = false) {
    const probeTcp = (port, timeoutMs = 280) =>
      new Promise((resolve) => {
        const sock = net.createConnection({ host: '127.0.0.1', port });
        const done = (ok) => {
          sock.removeAllListeners();
          sock.destroy();
          resolve(ok);
        };
        sock.setTimeout(timeoutMs);
        sock.once('connect', () => done(true));
        sock.once('timeout', () => done(false));
        sock.once('error', () => done(false));
      });

    if (
      !force &&
      this.cachedServer &&
      Date.now() - this.discoveredAt < 15000 &&
      isProcessAlive(this.cachedServer.pid) &&
      (await probeTcp(this.cachedServer.port))
    ) {
      return this.cachedServer;
    }

    const daemonDir = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
    if (existsSync(daemonDir)) {
      const files = readdirSync(daemonDir).filter((f) => /^(?:ls|hub)_[^/\\]+\.json$/i.test(f));
      const candidates = [];
      for (const f of files) {
        try {
          const full = path.join(daemonDir, f);
          const st = statSync(full);
          const rec = JSON.parse(readFileSync(full, 'utf8'));
          if (
            rec &&
            isProcessAlive(rec.pid) &&
            Number.isInteger(rec.httpPort) &&
            rec.httpPort > 0 &&
            typeof rec.csrfToken === 'string' &&
            rec.csrfToken.trim()
          ) {
            candidates.push({ ...rec, mtimeMs: st.mtimeMs || 0 });
          }
        } catch {}
      }
      // Sort newest daemon file first (prevents Windows PID recycling from hitting weeks-old hub_*.json!)
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const cand of candidates.slice(0, 8)) {
        if (await probeTcp(cand.httpPort)) {
          this.cachedServer = {
            port: cand.httpPort,
            csrf: cand.csrfToken.trim(),
            pid: cand.pid,
            source: 'daemon-file',
          };
          this.discoveredAt = Date.now();
          return this.cachedServer;
        }
      }
    }

    // Fallback to environment variables if inside Sidecar
    const envAddr = process.env.ANTIGRAVITY_LS_ADDRESS || '';
    const envCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
    const portMatch = envAddr.match(/:(\d+)/);
    if (portMatch && envCsrf) {
      this.cachedServer = {
        port: Number(portMatch[1]),
        csrf: envCsrf.trim(),
        pid: process.ppid || process.pid,
        source: 'sidecar-env',
      };
      this.discoveredAt = Date.now();
      return this.cachedServer;
    }

    throw new Error('未检测到运行中的 Antigravity Language Server 守护接口');
  }

  async callLsRpc(method, body = {}, retry = true) {
    const srv = await this.discoverServer();
    const payload = JSON.stringify(body || {});
    try {
      return await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: srv.port,
            method: 'POST',
            path: `${LS_SERVICE_PREFIX}${method}`,
            headers: {
              'Content-Type': 'application/json',
              'Connect-Protocol-Version': '1',
              'x-codeium-csrf-token': srv.csrf,
              'Content-Length': Buffer.byteLength(payload),
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const raw = Buffer.concat(chunks).toString('utf8');
              if (res.statusCode !== 200) {
                const err = new Error(`LanguageServer ${method} HTTP ${res.statusCode}`);
                err.status = res.statusCode;
                reject(err);
                return;
              }
              try {
                resolve(raw ? JSON.parse(raw) : {});
              } catch {
                reject(new Error(`LanguageServer ${method} 返回非 JSON 响应`));
              }
            });
          }
        );
        req.on('error', reject);
        req.setTimeout(10000, () => req.destroy(new Error(`LanguageServer ${method} 超时`)));
        req.end(payload);
      });
    } catch (err) {
      if (retry && ([401, 403].includes(err?.status) || ['ECONNREFUSED', 'ECONNRESET'].includes(err?.code))) {
        this.cachedServer = null;
        await this.discoverServer(true);
        return this.callLsRpc(method, body, false);
      }
      throw err;
    }
  }

  async getDualWindowQuota({ force = false } = {}) {
    if (!force && this.quotaCache && Date.now() - this.quotaAt < 30000) {
      return this.quotaCache;
    }
    try {
      const resp = await this.callLsRpc('RetrieveUserQuotaSummary', force ? { forceRefresh: true } : {});
      const groups = parseQuotaSummaryResponse(resp);
      this.quotaCache = {
        ok: true,
        fetchedAt: new Date().toISOString(),
        groups,
      };
      this.quotaAt = Date.now();
      return this.quotaCache;
    } catch (err) {
      return {
        ok: false,
        error: err.message,
        fetchedAt: new Date().toISOString(),
        groups: this.quotaCache?.groups || {},
      };
    }
  }

  /**
   * Dual-Window Quota Guard (`5h` + `weekly` + `!disabled`).
   * Catches the exact trap where `3p-5h = 100%` while `3p-weekly = 0% (disabled: true)`!
   */
  async checkModelQuotaHealth(modelInput, { min5h = 0.04, minWeekly = 0.02, forceRefresh = false } = {}) {
    const spec = resolveModelSpec(modelInput);
    const quota = await this.getDualWindowQuota({ force: forceRefresh });
    if (!quota.ok || !quota.groups?.[spec.quotaGroup]) {
      // Do not hard-block offline unit tests if LS telemetry is unreachable, but mark unverified
      return {
        allowed: true,
        unverified: true,
        modelSpec: spec,
        reason: quota.error || '额度遥测暂不可用，按放行处理',
      };
    }

    const grp = quota.groups[spec.quotaGroup];
    const w5h = grp.windows?.['5h'];
    const wWeekly = grp.windows?.weekly;

    if (wWeekly?.available) {
      if (wWeekly.disabled || (wWeekly.remaining !== null && wWeekly.remaining <= minWeekly)) {
        return {
          allowed: false,
          modelSpec: spec,
          windowBlocked: 'weekly',
          remaining5h: w5h?.remaining ?? null,
          remainingWeekly: wWeekly.remaining ?? 0,
          resetAt: wWeekly.resetAt,
          reason: `${grp.name} 周限额已触底锁死 (weekly=${Math.round((wWeekly.remaining ?? 0) * 100)}%, disabled=${wWeekly.disabled})，为防撞墙或误扣付费 AI Credits 已拦截！`,
        };
      }
    }

    if (w5h?.available) {
      if (w5h.disabled || (w5h.remaining !== null && w5h.remaining <= min5h)) {
        return {
          allowed: false,
          modelSpec: spec,
          windowBlocked: '5h',
          remaining5h: w5h.remaining ?? 0,
          remainingWeekly: wWeekly?.remaining ?? null,
          resetAt: w5h.resetAt,
          reason: `${grp.name} 5小时滚动池低于安全水位 (5h=${Math.round((w5h.remaining ?? 0) * 100)}%)，进入冷却保护`,
        };
      }
    }

    return {
      allowed: true,
      modelSpec: spec,
      remaining5h: w5h?.remaining ?? null,
      remainingWeekly: wWeekly?.remaining ?? null,
      reason: '双窗口额度健康',
    };
  }

  /**
   * Spawns a new Antigravity conversation asynchronously via `language_server.exe agentapi new-conversation`.
   * - Uses empty-resource `this.sidecarProjectId` for Track A Writer & Producer (0 workspace leak, 0 sidebar spam).
   * - Uses `this.workspaceProjectId` ONLY when `useWorkspaceProject: true` (Window A Outline Console).
   */
  async startAgentConversation({
    prompt,
    modelSlug = 'gemini-4-argon',
    profile = '',
    title = '',
    useWorkspaceProject = false,
  }) {
    const exe = locateLanguageServerExe();
    if (!exe) throw new Error('未找到本机 language_server.exe，无法拉起轨道 A 会话');

    const safePrompt = String(prompt || '').trim();
    // Never allow leading `-` which CLI flag parser misinterprets as an unknown option!
    const guardedPrompt = safePrompt.startsWith('<inkloom_task>')
      ? safePrompt
      : `<inkloom_task>\n${safePrompt}\n</inkloom_task>`;

    const args = ['agentapi', 'new-conversation', `--model=${modelSlug}`];
    if (title) args.push(`--title=${title}`);
    if (profile) args.push(`--profile=${profile}`);
    args.push(guardedPrompt);

    const cmdChars = estimateWindowsCmdLineChars(exe, args);
    if (cmdChars > MAX_WIN32_CMDLINE_UTF16) {
      throw new Error(
        `单次指令命令行转义总长 (${cmdChars} 字符) 超过 Win32 安全水位 (${MAX_WIN32_CMDLINE_UTF16})，请精简样本池或上一章长度`
      );
    }

    const targetProjectId = useWorkspaceProject
      ? this.workspaceProjectId || this.sidecarProjectId
      : this.sidecarProjectId;

    const srv = await this.discoverServer().catch(() => null);
    const env = { ...process.env };
    // Strip ALL caller session/trajectory/credential-scope env vars so `agentapi` uses pure Hub token without `source project_id` mismatch!
    for (const k of [
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_TRAJECTORY_ID',
      'ANTIGRAVITY_SOURCE_METADATA',
      'ANTIGRAVITY_CREDENTIAL_SCOPE',
      'ANTIGRAVITY_AGENT',
    ]) {
      delete env[k];
    }
    if (targetProjectId) env.ANTIGRAVITY_PROJECT_ID = targetProjectId;
    if (srv) {
      env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${srv.port}`;
      env.ANTIGRAVITY_CSRF_TOKEN = srv.csrf;
    }

    let stdout = '';
    try {
      const res = await execFileAsync(exe, args, {
        encoding: 'utf8',
        env,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        timeout: 30000,
      });
      stdout = res.stdout;
    } catch (execErr) {
      // If `inkloom-studio/daemon`'s brand-new projectId hasn't been hot-reloaded by language_server yet (before next app restart),
      // fall back FIRST to an already-loaded empty-resource Sidecar project (`projectResources: {}`) so it STILL stays 100% isolated from workspace!
      const errOut = String(execErr?.stdout || execErr?.message || '');
      const fallbackIsolatedId = !useWorkspaceProject
        ? this.fallbackEmptyProjectId || this.workspaceProjectId
        : this.workspaceProjectId;
      if ((errOut.includes('not found') || errOut.includes('project_id') || errOut.includes('PermissionDenied')) && fallbackIsolatedId) {
        env.ANTIGRAVITY_PROJECT_ID = fallbackIsolatedId;
        const retryRes = await execFileAsync(exe, args, {
          encoding: 'utf8',
          env,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
          timeout: 30000,
        });
        stdout = retryRes.stdout;
      } else {
        throw new Error(`agentapi 启动失败: ${errOut.slice(0, 260)}`);
      }
    }

    const parsed = stdout.trim() ? JSON.parse(stdout.trim()) : {};
    const nc = parsed?.response?.newConversation || parsed?.newConversation || parsed?.response || parsed;
    const conversationId =
      nc?.conversationId || nc?.cascadeId || nc?.id || parsed?.conversationId || parsed?.id || '';
    if (!conversationId) {
      throw new Error(`agentapi new-conversation 未返回有效 conversationId: ${stdout.slice(0, 600)}`);
    }
    return { conversationId, modelSlug, projectId: env.ANTIGRAVITY_PROJECT_ID || targetProjectId };
  }

  async sendAgentMessage({ conversationId, message, title = '', useWorkspaceProject = false }) {
    const exe = locateLanguageServerExe();
    if (!exe) throw new Error('未找到本机 language_server.exe');

    const safeMsg = String(message || '').trim();
    const guardedMsg = safeMsg.startsWith('-') ? `<inkloom_msg>\n${safeMsg}\n</inkloom_msg>` : safeMsg;
    const args = ['agentapi', 'send-message'];
    if (title) args.push('--title', title);
    args.push(conversationId, guardedMsg);

    const targetProjectId = useWorkspaceProject
      ? this.workspaceProjectId || this.sidecarProjectId
      : this.sidecarProjectId;
    const srv = await this.discoverServer().catch(() => null);
    const env = { ...process.env };
    // Strip ALL caller session/trajectory/credential-scope env vars so `agentapi` uses pure Hub token without `source project_id` mismatch!
    for (const k of [
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_TRAJECTORY_ID',
      'ANTIGRAVITY_SOURCE_METADATA',
      'ANTIGRAVITY_CREDENTIAL_SCOPE',
      'ANTIGRAVITY_AGENT',
    ]) {
      delete env[k];
    }
    if (targetProjectId) env.ANTIGRAVITY_PROJECT_ID = targetProjectId;
    if (srv) {
      env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${srv.port}`;
      env.ANTIGRAVITY_CSRF_TOKEN = srv.csrf;
    }

    let stdout = '';
    try {
      const res = await execFileAsync(exe, args, {
        encoding: 'utf8',
        env,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        timeout: 30000,
      });
      stdout = res.stdout;
    } catch (execErr) {
      // If `inkloom-studio/daemon`'s brand-new projectId hasn't been hot-reloaded by language_server yet (before next app restart),
      // fall back FIRST to an already-loaded empty-resource Sidecar project (`projectResources: {}`) so it STILL stays 100% isolated from workspace!
      const errOut = String(execErr?.stdout || execErr?.message || '');
      const fallbackIsolatedId = !useWorkspaceProject
        ? this.fallbackEmptyProjectId || this.workspaceProjectId
        : this.workspaceProjectId;
      if ((errOut.includes('not found') || errOut.includes('project_id') || errOut.includes('PermissionDenied')) && fallbackIsolatedId) {
        env.ANTIGRAVITY_PROJECT_ID = fallbackIsolatedId;
        const retryRes = await execFileAsync(exe, args, {
          encoding: 'utf8',
          env,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
          timeout: 30000,
        });
        stdout = retryRes.stdout;
      } else {
        throw new Error(`agentapi 启动失败: ${errOut.slice(0, 260)}`);
      }
    }
    return stdout.trim() ? JSON.parse(stdout.trim()) : { ok: true };
  }

  /**
   * Monitors `GetAllCascadeTrajectories` until `conversationId` settles (`IDLE|DONE|COMPLETED|FAILED|ERROR`),
   * extracts its zero-tool assistant reply from `transcript.jsonl`, and optionally deletes the trajectory!
   */
  async waitForConversationOutput(
    conversationId,
    {
      timeoutMs = 240000,
      pollIntervalMs = 2200,
      cleanupAfter = true,
      checkExternalDeliver = null,
    } = {}
  ) {
    const started = Date.now();
    let seenRunning = false;

    while (Date.now() - started < timeoutMs) {
      if (checkExternalDeliver) {
        const ext = checkExternalDeliver();
        if (ext) return ext;
      }

      await new Promise((r) => setTimeout(r, pollIntervalMs));

      try {
        const resp = await this.callLsRpc('GetAllCascadeTrajectories', { excludeSubtrajectories: true });
        const summary = resp?.trajectorySummaries?.[conversationId];
        const status = String(summary?.status || '');
        if (/RUNNING|PROCESSING|ACTIVE/i.test(status)) {
          seenRunning = true;
          continue;
        }
        const isSettled = /IDLE|DONE|COMPLETED|STOPPED|FAILED|ERROR|CANCEL/i.test(status);
        if (isSettled && (seenRunning || Date.now() - started > 4500)) {
          const text = await extractAssistantReplyFromTranscript(conversationId);
          if (text || /FAILED|ERROR|CANCEL/i.test(status) || Date.now() - started > 12000) {
            if (cleanupAfter) {
              await this.deleteConversationQuietly(conversationId);
            }
            return {
              ok: Boolean(text),
              status,
              text,
              elapsedMs: Date.now() - started,
            };
          }
        }
      } catch {
        // Also check transcript directly if RPC had a transient hiccup
        const text = await extractAssistantReplyFromTranscript(conversationId);
        if (text && Date.now() - started > 8000) {
          return { ok: true, status: 'TRANSCRIPT_FALLBACK', text, elapsedMs: Date.now() - started };
        }
      }
    }

    throw new Error(`等待轨道 A 会话 (${conversationId.slice(0, 8)}) 输出超时 (${Math.round(timeoutMs / 1000)}s)`);
  }

  async deleteConversationQuietly(conversationId) {
    if (!conversationId) return;
    try {
      await this.callLsRpc('DeleteCascadeTrajectory', { cascadeId: conversationId });
    } catch {}
  }
}
