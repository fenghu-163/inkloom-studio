import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const HOST_NAME = 'com.inkloom.bridge';

export async function installNativeMessagingHost({ skipRegistry = false } = {}) {
  const extManifestPath = path.join(PLUGIN_ROOT, 'extension', 'manifest.json');
  const extManifest = JSON.parse(await fs.readFile(extManifestPath, 'utf8'));
  const der = Buffer.from(extManifest.key, 'base64');
  const hex = createHash('sha256').update(der).digest('hex').slice(0, 32);
  const extId = [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');

  // Pin exact absolute node.exe path inside host.cmd so Chrome never fails on missing PATH!
  const cmdPath = path.join(__dirname, 'host.cmd');
  const cmdContent = `@echo off\r\n"${process.execPath}" --no-warnings "%~dp0host.mjs" %*\r\n`;
  await fs.writeFile(cmdPath, cmdContent, 'utf8');

  const nativeManifestPath = path.join(__dirname, `${HOST_NAME}.json`);
  const nativeManifest = {
    name: HOST_NAME,
    description: 'InkLoom Studio v2.2 Native Messaging Bridge for Google AI Studio',
    path: cmdPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extId}/`],
  };
  await fs.writeFile(nativeManifestPath, `${JSON.stringify(nativeManifest, null, 2)}\n`, 'utf8');

  if (!skipRegistry && process.platform === 'win32') {
    const browserKeys = [
      `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
      `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
      `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`,
      `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`,
    ];
    for (const regKey of browserKeys) {
      await execFileAsync('reg.exe', ['add', regKey, '/ve', '/t', 'REG_SZ', '/d', nativeManifestPath, '/f'], {
        windowsHide: true,
      }).catch(() => {});
    }
  }

  return {
    hostName: HOST_NAME,
    extensionId: extId,
    nativeManifestPath,
    cmdPath,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  installNativeMessagingHost()
    .then((res) => console.log('[inkloom-native-host] Installed:', JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error('[inkloom-native-host] Install failed:', err);
      process.exit(1);
    });
}
