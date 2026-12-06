import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  getDaemonEndpointPath,
  isProcessAlive,
  readJsonSafe,
  resolveDefaultWorkspaceRoot,
  resolveInkloomDataDir,
  sleep,
} from './paths_and_locks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const DAEMON_MAIN_PATH = path.join(PLUGIN_ROOT, 'sidecars', 'daemon', 'main.mjs');

async function probeDaemonHealth(endpoint) {
  if (!endpoint?.port || !endpoint?.token || !isProcessAlive(endpoint.pid)) return false;
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: endpoint.port,
        method: 'GET',
        path: '/api/health',
        headers: { 'x-sidecar-token': endpoint.token },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('error', () => resolve(false));
    req.setTimeout(1200, () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

let spawningPromise = null;

export async function ensureLiveDaemonEndpoint({ dataDir = '', workspaceRoot = '' } = {}) {
  const resolvedDataDir = resolveInkloomDataDir(dataDir);
  const resolvedWs = resolveDefaultWorkspaceRoot(workspaceRoot);
  const endpointFile = getDaemonEndpointPath(resolvedDataDir);

  const cur = await readJsonSafe(endpointFile, null);
  if (await probeDaemonHealth(cur)) return cur;

  if (!spawningPromise) {
    spawningPromise = (async () => {
      const childArgs = [
        DAEMON_MAIN_PATH,
        `--data_dir=${resolvedDataDir}`,
        `--workspace_root=${resolvedWs}`,
        '--mode=standalone-auto',
      ];
      const child = spawn(process.execPath, childArgs, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();

      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        await sleep(180);
        const next = await readJsonSafe(endpointFile, null);
        if (await probeDaemonHealth(next)) return next;
      }
      throw new Error('启动墨枢常驻 Sidecar 守护进程超时');
    })().finally(() => {
      spawningPromise = null;
    });
  }
  return spawningPromise;
}

export async function callDaemonRpc(action, params = {}, options = {}) {
  const ep = await ensureLiveDaemonEndpoint(options);
  const payload = JSON.stringify({ action, params });

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: ep.port,
        method: 'POST',
        path: '/api/rpc',
        headers: {
          'Content-Type': 'application/json',
          'x-sidecar-token': ep.token,
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (res.statusCode !== 200 || !parsed?.ok) {
              reject(new Error(parsed?.error || `Daemon HTTP ${res.statusCode}`));
              return;
            }
            resolve(parsed.result);
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error(`转发 RPC ${action} 超时`)));
    req.end(payload);
  });
}
