// Bundles scripts/eval/vault-retrieval.ts with esbuild (same setup as build-main) and runs it with node.
// Usage: node scripts/eval/run-vault-retrieval.mjs --vault <dir> --queries <json> --profile gemma|qwen
//        --model <gguf> --exe <llama-server.exe> --cache <dir> --out <json> [--threads 6] [--port 8091]
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const outfile = path.join(os.tmpdir(), `cuck-vault-retrieval-${process.pid}.cjs`);
await build({
  entryPoints: [path.join(here, 'vault-retrieval.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['electron'],
  logLevel: 'warning',
});
const r = spawnSync(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(r.status ?? 1);
