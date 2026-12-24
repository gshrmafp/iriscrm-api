#!/usr/bin/env node
// Fails when the copies of the shared field rules drift apart.
//  - patterns.ts: backend (source of truth) → web, mobile. See its header.
//  - fields.ts (zod v4 form checks): web (source) → mobile. The backend has its
//    own zod v3 fields.ts, so it isn't part of this pair.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const groups = [
  {
    source: resolve(root, 'Irisbackend/src/core/validation/patterns.ts'),
    copies: [
      resolve(root, 'IrisFrontend/src/lib/validation/patterns.ts'),
      resolve(root, 'mobileapp/AppIris/src/utils/validation/patterns.ts'),
    ],
  },
  {
    source: resolve(root, 'IrisFrontend/src/lib/validation/fields.ts'),
    copies: [resolve(root, 'mobileapp/AppIris/src/utils/validation/fields.ts')],
  },
];

let failed = false;
for (const { source, copies } of groups) {
  if (!existsSync(source)) {
    // Backend-only checkouts (e.g. the server) don't have the other projects.
    console.warn(`validation-sync: skipped, not found: ${source}`);
    continue;
  }
  const expected = readFileSync(source, 'utf8');
  for (const copy of copies) {
    if (!existsSync(copy)) {
      console.warn(`validation-sync: skipped, not found: ${copy}`);
      continue;
    }
    if (readFileSync(copy, 'utf8') !== expected) {
      console.error(`validation-sync: ${copy} differs from ${source}. Copy the source file over it.`);
      failed = true;
    }
  }
}
if (failed) process.exit(1);
console.log('validation-sync: field rules are identical in all projects');
