import { describe, expect, it } from 'vitest';
import { withoutTrailingSlashes } from '../src/web/trailing-slash.ts';

describe('withoutTrailingSlashes', () => {
  it.each([
    ['/admin/', '/admin'],
    ['/healthz//', '/healthz'],
    ['/a//b/', '/a//b'],
    ['/admin', '/admin'],
    ['/', '/'],
    ['///', '/'],
    ['', ''],
  ])('turns "%s" into "%s"', (path, expected) => {
    expect(withoutTrailingSlashes(path)).toBe(expected);
  });

  it('handles long paths in proportion to their length', () => {
    const path = `${'/'.repeat(200_000)}x`;
    const startedAt = performance.now();
    expect(withoutTrailingSlashes(`${path}/`)).toBe(path);
    // Well under a millisecond; the margin is for a busy CI machine.
    expect(performance.now() - startedAt).toBeLessThan(500);
  });
});
