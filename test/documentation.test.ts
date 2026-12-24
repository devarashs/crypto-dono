/** Keeps the documented settings the same as the ones the service reads. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const matches = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((match) => match[1]!).sort();

describe('documentation', () => {
  const documented = matches(read('.env.example'), /^([A-Z][A-Z_]*)=/gm);

  it('.env.example lists exactly the settings that exist', () => {
    const fromConfig = matches(read('src/config.ts'), /^ {2}([A-Z][A-Z_]*): /gm);
    // Read by docker-compose.yml, for the Piper container.
    expect(read('docker-compose.yml')).toContain('${PIPER_VOICE:-');
    expect(documented).toEqual([...fromConfig, 'PIPER_VOICE'].sort());
  });

  it('README.md describes exactly the same ones', () => {
    const table = read('README.md').split('\n## Settings\n')[1]!.split('\n## ')[0]!;
    const names = table
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .flatMap((line) => matches(line.split('|')[1]!, /`([A-Z_]+)`/g));
    expect(names.sort()).toEqual(documented);
  });

  it.each(['README.md', 'deploy/README.md', 'custom/README.md'])('the links in %s lead somewhere', (file) => {
    // Without code blocks, whose comments look like headings.
    const withoutCode = (text: string) => text.replace(/^```[\s\S]*?^```/gm, '');
    const anchors = (path: string) =>
      matches(withoutCode(read(path)), /^#+ (.+)$/gm).map((heading) =>
        heading.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'),
      );
    for (const link of matches(withoutCode(read(file)), /\]\(([^)]+)\)/g).filter((target) => !/^https?:/.test(target))) {
      const [path = '', anchor] = link.split('#');
      const target = path === '' ? file : join(dirname(file), path);
      expect(existsSync(join(root, target)), link).toBe(true);
      if (anchor !== undefined) expect(anchors(target), link).toContain(anchor);
    }
  });
});
