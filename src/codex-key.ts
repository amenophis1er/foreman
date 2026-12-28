/**
 * An OpenAI API key, used by the installed Codex.
 *
 * Codex keeps its sign-in in its home. A key gets a home of its own under
 * Foreman's data root, so the person's own `codex login` is not touched, and
 * Codex's own command signs it in there. Foreman does not read what that
 * command writes: a mark beside it says which key it was done with.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Variables that would have Codex use another server or another sign-in than
 * its home's: a key must reach only the server it belongs to.
 */
export const CODEX_REROUTING: Readonly<Record<string, undefined>> = { OPENAI_BASE_URL: undefined, CODEX_API_KEY: undefined, CODEX_ACCESS_TOKEN: undefined };

const MARK = 'signed-in-by-foreman';
const markOf = (key: string) => createHash('sha256').update(key).digest('hex');

/** One sign-in at a time per home: two roles of one run ask together. */
const busy = new Map<string, Promise<string | null>>();

/** Signs `home` in with `key` unless it already is. Returns why it could not, never with the key in it. */
export function signInCodex(codexPath: string, home: string, key: string): Promise<string | null> {
  const next = (busy.get(home) ?? Promise.resolve(null)).then(() => signIn(codexPath, home, key));
  busy.set(home, next);
  return next;
}

async function signIn(codexPath: string, home: string, key: string): Promise<string | null> {
  try {
    const mark = path.join(home, MARK);
    if (await readFile(mark, 'utf8').catch(() => '') === markOf(key)) return null;
    await rm(mark, { force: true });
    await mkdir(home, { recursive: true });
    await chmod(home, 0o700);
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(codexPath, ['login', '--with-api-key'], {
        env: { ...process.env, ...CODEX_REROUTING, CODEX_HOME: home }, stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000,
      });
      child.on('error', reject);
      child.on('close', resolve);
      child.stdin.on('error', () => {}); // it left before reading: the exit code says so
      child.stdin.end(key);
    });
    if (code !== 0) return `Codex did not take the OpenAI key (\`codex login --with-api-key\` ended with ${code ?? 'a timeout'})`;
    await writeFile(mark, markOf(key), { mode: 0o600 });
    return null;
  } catch (err) {
    return `Codex could not be signed in with the OpenAI key: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Forgets the sign-in, as when the key is removed. The sessions stay, for missions that go on with a new key. */
export async function signOutCodex(home: string): Promise<void> {
  await Promise.all(['auth.json', MARK].map((name) => rm(path.join(home, name), { force: true })));
}
