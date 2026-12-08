// Packs the extension for the Chrome Web Store (manifest without the dev "key" field).
// Usage: node brave-extension/scripts/pack-store.mjs [outDir]   (default: brave-extension/store-package/)
// The dev manifest.json is never modified.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EXT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXCLUDE = new Set(['test', 'scripts', 'store-package', 'node_modules', 'manifest.json']);

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

export function packStore(outDir = path.join(EXT_ROOT, 'store-package'), srcRoot = EXT_ROOT) {
  const out = path.resolve(outDir);
  if (out === srcRoot || srcRoot.startsWith(out + path.sep)) throw new Error('Refusing to use the extension folder as output');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  for (const e of fs.readdirSync(srcRoot, { withFileTypes: true })) {
    if (EXCLUDE.has(e.name) || e.name.startsWith('.')) continue;
    const s = path.join(srcRoot, e.name);
    const d = path.join(out, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(srcRoot, 'manifest.json'), 'utf8'));
  delete manifest.key;
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = packStore(process.argv[2] || undefined);
  console.log(`Store package written to ${out}`);
}
