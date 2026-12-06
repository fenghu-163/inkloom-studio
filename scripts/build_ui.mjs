import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLIENT_DIR = path.join(ROOT, 'client');
const DIST_DIR = path.join(ROOT, 'dist');

async function build() {
  await fs.mkdir(DIST_DIR, { recursive: true });

  const [htmlTemplate, cssRaw, jsBuild] = await Promise.all([
    fs.readFile(path.join(CLIENT_DIR, 'index.html'), 'utf-8'),
    fs.readFile(path.join(CLIENT_DIR, 'styles.css'), 'utf-8'),
    esbuild.build({
      entryPoints: [path.join(CLIENT_DIR, 'app.mjs')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      write: false,
    }),
  ]);

  const jsCode = jsBuild.outputFiles[0].text;
  const bundled = htmlTemplate
    .replace('/*__INLINE_CSS__*/', () => cssRaw)
    .replace('/*__INLINE_JS__*/', () => jsCode.replace(/<\/script>/gi, '<\\/script>'));

  const outPath = path.join(DIST_DIR, 'app.html');
  await fs.writeFile(outPath, bundled, 'utf-8');
  const stat = await fs.stat(outPath);
  console.log(`Built ${outPath} (${(stat.size / 1024).toFixed(1)} KB, pure-css-themes=true)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
