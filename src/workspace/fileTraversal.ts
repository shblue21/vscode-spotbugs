import * as fs from 'fs';
import * as path from 'path';
import type { CancellationToken } from 'vscode';

/** Stop traversal on cancellation. Callers must check the token before using the result. */
export async function containsMatchingFile(
  targetPath: string,
  predicate: (filePath: string) => boolean | Promise<boolean>,
  token?: CancellationToken,
): Promise<boolean> {
  if (token?.isCancellationRequested) return false;
  try {
    const stat = await fs.promises.stat(targetPath);
    if (token?.isCancellationRequested) return false;
    if (stat.isFile()) {
      return predicate(targetPath);
    }
    if (!stat.isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }

  const queue: string[] = [targetPath];
  while (queue.length > 0) {
    if (token?.isCancellationRequested) return false;
    const current = queue.pop();
    if (!current) {
      continue;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (token?.isCancellationRequested) return false;
      const entryPath = path.join(current, entry.name);
      if (entry.isFile()) {
        if (await predicate(entryPath)) {
          return true;
        }
        continue;
      }
      if (entry.isDirectory()) {
        queue.push(entryPath);
      }
    }
  }
  return false;
}
