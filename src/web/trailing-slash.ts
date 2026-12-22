/**
 * Removes the slashes a path ends in; the home page stays "/".
 *
 * Counts back from the end, so the work depends only on how many slashes there
 * are to remove.
 */
export function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
}
