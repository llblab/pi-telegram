/** Verify the vendored offline Skill against an explicitly supplied canonical checkout. */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const bundled = fileURLToPath(new URL('../vendor/semantic-atlas/', import.meta.url));
if (process.argv.length !== 3) throw new Error('Usage: npm run atlas:check -- <canonical semantic-atlas directory>');
const source = resolve(process.argv[2]);
function files(root, dir = '') {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    if (!dir && ['.git', 'node_modules', 'package-lock.json'].includes(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(root, path);
    if (!entry.isFile()) throw new Error(`Not a regular Atlas file: ${path}`);
    return [path];
  }).sort();
}
const inventory = files(bundled);
assert.deepEqual(inventory, files(source), 'Atlas inventory drift');
for (const path of inventory) {
  const read = root => readFileSync(join(root, path), 'utf8').replaceAll('\r\n', '\n');
  if (read(bundled) !== read(source)) throw new Error(`Atlas content drift: ${path}`);
}
console.log(`Semantic Atlas: ${inventory.length} files match the canonical checkout.`);
