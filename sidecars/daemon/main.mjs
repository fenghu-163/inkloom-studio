import { startInkLoomDaemon } from '../../server/daemon_app.mjs';

function parseArgs(argv) {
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

const cli = parseArgs(process.argv.slice(2));

const daemon = await startInkLoomDaemon({
  dataDir: cli.data_dir || '',
  workspaceRoot: cli.workspace_root || '',
  mode: process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ? 'host-sidecar' : cli.mode || 'standalone-auto',
});

if (daemon.yielded) {
  process.exit(0);
}

console.error(`[inkloom-daemon] listening on http://127.0.0.1:${daemon.port} (pid=${process.pid})`);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    void daemon.close().finally(() => process.exit(0));
  });
}
