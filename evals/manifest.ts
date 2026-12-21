import { writeFileSync } from 'node:fs';
import { corpusHashes, MANIFEST_FILE, manifestDifferences, readManifest } from './corpus.ts';

// Writes the corpus manifest again when a case changed, at the next version, and says what
// changed. A test fails while the manifest differs from the cases.
//
//   bun evals/manifest.ts

const hashes = corpusHashes();
let current: ReturnType<typeof readManifest> | undefined;
try {
  current = readManifest();
} catch {
  current = undefined;
}
const differences = current === undefined ? ['no manifest'] : manifestDifferences(current, hashes);
if (current !== undefined && differences.length === 0) {
  console.log(`the manifest is current: corpus version ${current.corpusVersion}`);
  process.exit(0);
}
const corpusVersion = (current?.corpusVersion ?? 0) + 1;
const sorted = Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => (a < b ? -1 : 1)));
writeFileSync(MANIFEST_FILE, `${JSON.stringify({ corpusVersion, cases: sorted }, null, 2)}\n`);
for (const difference of differences) console.log(difference);
console.log(`corpus version ${corpusVersion} written to ${MANIFEST_FILE}`);
