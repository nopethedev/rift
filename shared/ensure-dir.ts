/**
 * Create folders under the media mount, with one clear error that says what to check when the folder cannot be
 * created. Used by the web app's on-demand cache and by the worker's compression output: both write under /media.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/** One sentence the owner can act on, chosen from the system error code. */
export function dirFailureHint(code: string | undefined): string {
  switch (code) {
    case "EROFS":
      return 'The media folder is read-only. Mount /media read-write in docker-compose.yml (remove ":ro") and recreate the service.';
    case "EACCES":
    case "EPERM":
      return "The app user (uid 1000) cannot write to the media folder. Fix its owner on the host (chown -R 1000:1000 <folder>) and check MEDIA_PATH in .env.";
    case "ENOENT":
    case "ENOTDIR":
      return "A parent folder is missing or is not a folder. Check that MEDIA_PATH in .env is a real folder on the host and that /media is mounted in both the web and worker services.";
    default:
      return "Check that the media folder is mounted and writable by the app user (uid 1000).";
  }
}

function dirError(prefix: string, dir: string, e: unknown): Error {
  const code = (e as NodeJS.ErrnoException)?.code;
  const detail = e instanceof Error ? e.message : String(e);
  return new Error(`${prefix} "${dir}": ${detail}${code ? ` (${code})` : ""}. ${dirFailureHint(code)}`);
}

/** Create `dir` and every missing parent recursively. */
export async function ensureDir(dir: string, prefix = "Cannot create folder"): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
  } catch (e) {
    throw dirError(prefix, dir, e);
  }
}

/** Create `dir` recursively and prove it is writable with a tiny probe file (removed at once). */
export async function ensureWritableDir(dir: string, prefix = "Cannot create folder"): Promise<void> {
  await ensureDir(dir, prefix);
  try {
    const probe = path.join(dir, `.rift-write-check-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    await writeFile(probe, "");
    await rm(probe, { force: true });
  } catch (e) {
    throw dirError(prefix, dir, e);
  }
}

/** True only when `dir` is a direct child of `root`: guards against deleting a shared folder or a parent of it. */
export function isChildDir(root: string, dir: string): boolean {
  const r = path.resolve(root);
  const d = path.resolve(dir);
  return d !== r && path.dirname(d) === r;
}
