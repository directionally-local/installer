import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative } from "node:path";
import assert from "node:assert/strict";

/**
 * Every file under `root`, by its path relative to `root`, with its exact bytes. Symlinks are
 * recorded by their target, so a link added, removed or repointed is a change too. Directories
 * are not entries: an empty directory a command leaves behind is caught by an explicit
 * existsSync check where it matters.
 */
export type TreeSnapshot = Map<string, Buffer>;

export function snapshotTree(root: string): TreeSnapshot {
  const snapshot: TreeSnapshot = new Map();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const key = relative(root, path);
      if (entry.isDirectory()) walk(path);
      else if (entry.isSymbolicLink()) snapshot.set(key, Buffer.from(`symlink:${readlinkSync(path)}`));
      else if (entry.isFile()) snapshot.set(key, readFileSync(path));
    }
  };
  walk(root);
  return snapshot;
}

/** Asserts `after` has the same files, with the same bytes, as `before`; names the first difference. */
export function assertTreeUnchanged(before: TreeSnapshot, after: TreeSnapshot, label = "tree"): void {
  const added = [...after.keys()].filter((path) => !before.has(path)).sort();
  const removed = [...before.keys()].filter((path) => !after.has(path)).sort();
  assert.deepEqual(added, [], `${label}: files added`);
  assert.deepEqual(removed, [], `${label}: files removed`);
  for (const [path, bytes] of before) {
    assert.ok(after.get(path)!.equals(bytes), `${label}: ${path} changed`);
  }
}
