import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * The package is published as native ESM ("type": "module") and compiled by tsc,
 * which emits import specifiers verbatim. Node's ESM loader requires explicit file
 * extensions on relative specifiers, so every relative import in src/ must end in ".js".
 */
function listSources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listSources(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('ESM output is loadable by Node', () => {
  it('every relative import/export specifier in src/ has an explicit .js extension', () => {
    const root = join(__dirname, '..', 'src');
    const specifier = /(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']*)["']/g;
    const offenders: string[] = [];
    const files = listSources(root);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(specifier)) {
        if (!match[1].endsWith('.js')) offenders.push(`${relative(root, file)}: ${match[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
