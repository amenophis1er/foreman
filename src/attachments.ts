/**
 * Files a person hands to the planner or the director: a screenshot of the
 * bug, a spec, a CSV. They land in the project folder — `.foreman/attachments/`
 * — because that is the one place both the planner (read-only) and the crew
 * can reach without any new permission, and the message that carries them
 * names the paths. The folder self-ignores in git, so nothing leaks into the
 * user's history. Files, not blobs in a database: the deck lists them as
 * artifacts, and the human can find them with a file manager.
 */
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const ATTACHMENTS_DIR = path.join('.foreman', 'attachments');
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;

export interface IncomingAttachment { name: string; data: string /* base64 */; type?: string }
export interface SavedAttachment { path: string; size: number; name: string }

/** A file name the filesystem and a shell both accept, keeping the extension. */
export function safeName(name: string): string {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\-]+/g, '-').replace(/^-+|-+$/g, '');
  return base && base !== '.' && base !== '..' ? base.slice(0, 120) : 'file';
}

/** `20260905-194412-` — sortable, unique enough for a human's pace, readable. */
function stamp(d = new Date()): string {
  const p = (n: number, l = 2) => String(n).padStart(l, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Writes the files under the folder and returns their project-relative
 * paths. Throws with a plain message on anything a person can fix (too many,
 * too big, empty), so the route can hand it back as a 400.
 */
export async function saveAttachments(folder: string, files: IncomingAttachment[], now = new Date()): Promise<SavedAttachment[]> {
  if (!Array.isArray(files) || files.length === 0) return [];
  if (files.length > MAX_ATTACHMENTS) throw new Error(`at most ${MAX_ATTACHMENTS} files per message`);
  const dir = path.join(folder, ATTACHMENTS_DIR);
  await mkdir(dir, { recursive: true });
  const out: SavedAttachment[] = [];
  const prefix = stamp(now);
  for (const [i, f] of files.entries()) {
    if (!f || typeof f.data !== 'string') throw new Error('each file needs base64 data');
    const buf = Buffer.from(f.data, 'base64');
    if (buf.length === 0) throw new Error(`${f.name || 'a file'} is empty`);
    if (buf.length > MAX_ATTACHMENT_BYTES) throw new Error(`${f.name || 'a file'} is over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
    const name = `${prefix}${files.length > 1 ? `-${i + 1}` : ''}-${safeName(f.name)}`;
    await writeFile(path.join(dir, name), buf, { flag: 'wx' });
    out.push({ path: path.posix.join('.foreman', 'attachments', name), size: buf.length, name: safeName(f.name) });
  }
  return out;
}

/** The lines appended to a message so an agent knows what came with it. */
export function attachmentLines(saved: SavedAttachment[]): string {
  if (!saved.length) return '';
  return '\n\nAttached files (in the project folder — read them):\n' + saved.map((s) => `- ${s.path}`).join('\n');
}

/**
 * The attachment paths a brief actually names, as `saveAttachments` spelled
 * them: `.foreman/attachments/<file>`, project-relative.
 *
 * Needed because a mission in a worktree works somewhere the attachments are
 * not. They are saved into the PROJECT folder — that is where the planner and
 * a shared-checkout crew both reach them — and the brief tells the director to
 * read them at that relative path. In a worktree that path resolves to a fresh
 * checkout which has no `.foreman` at all, so the director was told to read
 * files that were not there. Reading them across from the project folder is not
 * an option either: one live mission per repository holds the parent, so the
 * second concurrent mission cannot see it.
 *
 * Only names `safeName` could have produced are returned. The text is a human's
 * mission brief, so it is not trusted to name a path: `..`, a separator or an
 * absolute path would otherwise aim the copy below wherever the writer liked.
 */
export function attachmentPathsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of String(text ?? '').matchAll(/\.foreman\/attachments\/([\w.\-]+)/g)) {
    const name = m[1];
    if (name && name !== '.' && name !== '..') out.add(path.posix.join('.foreman', 'attachments', name));
  }
  return [...out];
}

/**
 * Copies the named attachments from one folder to another, for a mission whose
 * workspace is not where its files were saved. Never throws: an attachment that
 * cannot be copied is reported, because the honest thing is to tell the crew
 * which of its files did not make it rather than to fail the dispatch.
 */
export async function copyAttachments(
  from: string, to: string, rels: readonly string[],
): Promise<{ copied: string[]; missing: string[] }> {
  const copied: string[] = [];
  const missing: string[] = [];
  if (rels.length) await mkdir(path.join(to, ATTACHMENTS_DIR), { recursive: true }).catch(() => {});
  for (const rel of rels) {
    try {
      await copyFile(path.join(from, rel), path.join(to, rel));
      copied.push(rel);
    } catch {
      missing.push(rel);
    }
  }
  return { copied, missing };
}
