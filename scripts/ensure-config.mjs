// Creates your private configuration on first run: copies each config/*.example.ts to
// config/*.ts when that file does not exist yet. Existing files are never overwritten.
//
// The *.example.ts files are the public, generic configuration. Your own config/*.ts files are
// git-ignored, so the patterns, prompt, canary and limits you actually run with stay private.

import { copyFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config');

for (const file of readdirSync(dir).filter((f) => f.endsWith('.example.ts'))) {
  const target = path.join(dir, file.replace('.example.ts', '.ts'));
  if (existsSync(target)) continue;
  copyFileSync(path.join(dir, file), target);
  console.log(`config: created ${path.relative(process.cwd(), target)} from ${file} (git-ignored; edit it for your own deployment)`);
}
