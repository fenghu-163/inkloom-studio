import fs from 'node:fs/promises';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  statSync,
  watch as watchDirectory,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

export const INKLOOM_PLUGIN_ID = 'inkloom-studio';
export const INKLOOM_SIDECAR_ID = 'inkloom-studio/daemon';

/**
 * Canonical data directory shared across Sidecar, stdio MCP wrapper, and Chrome Native Host.
 * Never rely on ANTIGRAVITY_EXECUTABLE_DATA_DIR alone because it points to sidecar_data/ instead of plugin_data/.
 */
export function resolveInkloomDataDir(overrideDir = '') {
  const explicit = String(overrideDir || process.env.INKLOOM_DATA_DIR_OVERRIDE || '').trim();
  if (explicit) return path.resolve(explicit);
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', INKLOOM_PLUGIN_ID);
}

export function resolveDefaultWorkspaceRoot(overrideRoot = '') {
  const explicit = String(overrideRoot || process.env.INKLOOM_WORKSPACE_ROOT || '').trim();
  if (explicit) return path.resolve(explicit);
  return process.cwd();
}

export function getDaemonEndpointPath(dataDir) {
  return path.join(resolveInkloomDataDir(dataDir), 'daemon-endpoint.json');
}

export function sha256Text(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Same-directory hidden temp file + retry rename.
 * Prevents EXDEV cross-drive errors (C:\ vs D:\) and handles transient Windows Defender/handle locks.
 */
export async function atomicWriteFile(targetPath, content, encoding = 'utf8') {
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  await fs.mkdir(dir, { recursive: true });

  const tmpPath = path.join(dir, `.${base}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    await fs.writeFile(tmpPath, content, encoding);
    const maxAttempts = 6;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await fs.rename(tmpPath, resolved);
        return resolved;
      } catch (err) {
        const retryable = ['EPERM', 'EACCES', 'EBUSY'].includes(err?.code);
        if (!retryable || attempt === maxAttempts) throw err;
        await sleep(25 * attempt);
      }
    }
  } finally {
    if (existsSync(tmpPath)) {
      await fs.unlink(tmpPath).catch(() => {});
    }
  }
  return resolved;
}

export async function atomicWriteJson(targetPath, data) {
  return atomicWriteFile(targetPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export async function readJsonSafe(targetPath, fallback = null) {
  if (!existsSync(targetPath)) return fallback;
  try {
    const raw = await fs.readFile(targetPath, 'utf8');
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

export function assertSafeSubPath(baseDir, relPath) {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, String(relPath || ''));
  const normBase = process.platform === 'win32' ? base.toLowerCase() : base;
  const normRes = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  if (normRes !== normBase && !normRes.startsWith(normBase + path.sep)) {
    throw new Error(`非法越界路径访问: ${relPath}`);
  }
  const slashNorm = normRes.replace(/\\/g, '/');
  if (slashNorm.includes('heldout') || slashNorm.includes('/controls/')) {
    throw new Error('安全拦截：严禁访问封存测试集 (heldout/controls) 路径');
  }
  return resolved;
}

/**
 * Non-reentrant short-critical-section AsyncMutex.
 * IRON RULE: Never await LLM/process/network calls inside runExclusive()!
 */
export class AsyncMutex {
  #queue = [];
  #locked = false;

  get isLocked() {
    return this.#locked;
  }

  async runExclusive(fn) {
    await new Promise((resolve) => {
      if (!this.#locked) {
        this.#locked = true;
        resolve();
      } else {
        this.#queue.push(resolve);
      }
    });
    try {
      return await fn();
    } finally {
      const next = this.#queue.shift();
      if (next) {
        next();
      } else {
        this.#locked = false;
      }
    }
  }
}

export class KeyedMutex {
  #map = new Map();

  getMutex(key) {
    const k = String(key || '__default__');
    let m = this.#map.get(k);
    if (!m) {
      m = new AsyncMutex();
      this.#map.set(k, m);
    }
    return m;
  }

  async runExclusive(key, fn) {
    return this.getMutex(key).runExclusive(fn);
  }
}

/**
 * Monotonic Event Ring Buffer + SSE Broadcaster.
 * Supports both live SSE streams (standalone browser / Native Host) and `pollEvents(sinceSeq)` for CSP-isolated MCP App iframes.
 */
export class EventHub {
  #seq = 0;
  #ring = [];
  #maxSize;
  #sseClients = new Set();

  constructor({ maxSize = 500 } = {}) {
    this.#maxSize = maxSize;
  }

  get currentSeq() {
    return this.#seq;
  }

  emit(type, payload = {}) {
    const entry = {
      seq: ++this.#seq,
      ts: Date.now(),
      type,
      payload,
    };
    this.#ring.push(entry);
    if (this.#ring.length > this.#maxSize) {
      this.#ring.splice(0, this.#ring.length - this.#maxSize);
    }
    const frame = `id: ${entry.seq}\nevent: ${type}\ndata: ${JSON.stringify(entry)}\n\n`;
    for (const res of this.#sseClients) {
      try {
        res.write(frame);
      } catch {
        this.#sseClients.delete(res);
      }
    }
    return entry;
  }

  pollSince(sinceSeq = 0, limit = 120) {
    const minSeq = Number(sinceSeq) || 0;
    const events = this.#ring.filter((e) => e.seq > minSeq).slice(-limit);
    return {
      latestSeq: this.#seq,
      events,
    };
  }

  attachSse(req, res) {
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, seq: this.#seq })}\n\n`);
    this.#sseClients.add(res);
    req.on('close', () => this.#sseClients.delete(res));
  }

  closeAll() {
    for (const res of this.#sseClients) {
      try {
        res.end();
      } catch {}
    }
    this.#sseClients.clear();
  }
}

function isValidEndpointRecord(rec) {
  return Boolean(
    rec &&
      Number.isSafeInteger(rec.pid) &&
      rec.pid > 0 &&
      Number.isInteger(rec.port) &&
      rec.port >= 1 &&
      rec.port <= 65535 &&
      Number.isFinite(rec.startedAt) &&
      typeof rec.token === 'string' &&
      rec.token.length >= 12
  );
}

function isNewerRecord(a, b) {
  return a.startedAt > b.startedAt || (a.startedAt === b.startedAt && a.token > b.token);
}

/**
 * Takeover-based singleton owner for `daemon-endpoint.json`.
 * Newer instance atomically supersedes older instance; older instance detects loss of ownership,
 * drains short file writes, closes server, and exits cleanly — preventing `restart_policy: "always"` respawn storms!
 */
export class SidecarOwner {
  constructor(dataDir, { pid = process.pid, startedAt = Date.now(), token = randomUUID(), intervalMs = 2000 } = {}) {
    this.dataDir = resolveInkloomDataDir(dataDir);
    this.file = getDaemonEndpointPath(this.dataDir);
    this.pid = pid;
    this.startedAt = startedAt;
    this.token = token;
    this.intervalMs = intervalMs;
    this.running = false;
    this.owned = false;
    this.generation = 0;
    this.watcher = null;
    this.timer = null;
  }

  owns() {
    return this.running === true && this.owned === true;
  }

  invalidate() {
    this.generation++;
    this.owned = false;
  }

  async isOwner() {
    if (!this.running) return false;
    try {
      const rec = JSON.parse(await fs.readFile(this.file, 'utf8'));
      const ok = Boolean(isValidEndpointRecord(rec) && rec.pid === this.pid && rec.token === this.token);
      this.owned = ok;
      return ok;
    } catch {
      this.owned = false;
      return false;
    }
  }

  async claim({ port, mode = 'sidecar' }) {
    this.stop();
    mkdirSync(this.dataDir, { recursive: true });
    const lockFile = `${this.file}.lock`;
    const deadline = Date.now() + 5000;

    for (;;) {
      try {
        writeFileSync(lockFile, JSON.stringify({ pid: this.pid, token: this.token }), { flag: 'wx', mode: 0o600 });
        break;
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        try {
          let holder = null;
          try {
            holder = JSON.parse(readFileSync(lockFile, 'utf8'));
          } catch {}
          const stale = holder?.pid ? !isProcessAlive(holder.pid) : Date.now() - statSync(lockFile).mtimeMs > 8000;
          if (stale) {
            unlinkSync(lockFile);
            continue;
          }
        } catch (inner) {
          if (inner?.code === 'ENOENT') continue;
        }
        if (Date.now() > deadline) throw new Error('抢占 InkLoom Sidecar 单例锁超时');
        await sleep(25);
      }
    }

    const tmpFile = `${this.file}.${this.token.slice(0, 8)}.tmp`;
    try {
      const record = {
        pid: this.pid,
        port: Number(port),
        token: this.token,
        startedAt: this.startedAt,
        mode,
        updatedAt: new Date().toISOString(),
      };
      try {
        const prior = JSON.parse(readFileSync(this.file, 'utf8'));
        // Never allow an older startup to overwrite a newer live Sidecar owner
        if (isValidEndpointRecord(prior) && isNewerRecord(prior, record) && isProcessAlive(prior.pid)) {
          return false;
        }
        // Also if a host-managed sidecar is already alive and we are only a fallback standalone spawn, yield to host sidecar
        if (
          mode === 'standalone-auto' &&
          isValidEndpointRecord(prior) &&
          prior.mode === 'host-sidecar' &&
          isProcessAlive(prior.pid)
        ) {
          return false;
        }
      } catch (err) {
        if (err?.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
      }

      writeFileSync(tmpFile, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      const renameDeadline = Date.now() + 1200;
      for (;;) {
        try {
          renameSync(tmpFile, this.file);
          break;
        } catch (err) {
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(err?.code) || Date.now() >= renameDeadline) throw err;
          await sleep(25);
        }
      }
    } finally {
      try {
        if (existsSync(tmpFile)) unlinkSync(tmpFile);
      } catch {}
      try {
        const curLock = JSON.parse(readFileSync(lockFile, 'utf8'));
        if (curLock?.token === this.token) unlinkSync(lockFile);
      } catch {}
    }

    this.running = true;
    return this.isOwner();
  }

  watch(onLostOwnership) {
    this.stopWatcherOnly();
    let checking = false;
    const verify = async () => {
      if (checking || !this.running) return;
      checking = true;
      try {
        const owned = await this.isOwner();
        if (!this.running) return;
        if (!owned) {
          this.stop();
          await onLostOwnership?.();
        }
      } finally {
        checking = false;
      }
    };

    try {
      this.watcher = watchDirectory(this.dataDir, (_event, filename) => {
        if (!filename || String(filename) === path.basename(this.file)) {
          this.invalidate();
          void verify();
        }
      });
      this.watcher.unref?.();
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = null;
      });
    } catch {}

    this.timer = setInterval(() => void verify(), this.intervalMs);
    this.timer.unref?.();
  }

  stopWatcherOnly() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {}
      this.watcher = null;
    }
  }

  stop() {
    this.running = false;
    this.invalidate();
    this.stopWatcherOnly();
  }
}
