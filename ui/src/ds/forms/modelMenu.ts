/** What a model menu shows: the recent ones, the folded groups, and what a search finds. */
export interface MenuModel {
  id: string; label: string; model?: string; providerId?: string; providerLabel?: string;
  note?: string; record?: string;
}
export interface ModelGroup<M> { key: string; providerId?: string; label: string; items: M[] }
export interface RecentPick { id: string; providerId: string }

/** How many recent models stay one click away. */
export const RECENT_LIMIT = 4;
/** Up to this many models in all, nothing is folded and Recent would only repeat the list. */
export const SHORT_LIST = 8;

/** A row's identity: the same model id can be offered by two connections. */
export const rowKey = (m: { id: string; providerId?: string }): string => `${m.providerId ?? ''}\u0000${m.id}`;

/** Rows by connection, in the order the connections first appear. */
export function groupByProvider<M extends MenuModel>(rows: M[]): ModelGroup<M>[] {
  const groups: ModelGroup<M>[] = [];
  for (const m of rows) {
    const label = m.providerLabel || 'Anthropic';
    // By id where there is one: two connections may share a name.
    const key = m.providerId ?? label;
    let g = groups.find((x) => x.key === key);
    if (!g) { g = { key, providerId: m.providerId, label, items: [] }; groups.push(g); }
    g.items.push(m);
  }
  return groups;
}

/** The current model, then the ones used last. One whose connection no longer lists it is left out. */
export function recentRows<M extends MenuModel>(rows: M[], current: M | undefined, used: RecentPick[], limit = RECENT_LIMIT): M[] {
  const out: M[] = current ? [current] : [];
  for (const u of used) {
    if (out.length >= limit) break;
    const row = rows.find((m) => m.id === u.id && m.providerId === u.providerId);
    if (row && !out.some((m) => rowKey(m) === rowKey(row))) out.push(row);
  }
  return out;
}

/**
 * Rows matching every word, in the model's own name or its connection's: those
 * matching by their own name first, then by connection, then by description.
 */
export function searchModels<M extends MenuModel>(rows: M[], query: string): M[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const all = (text: string) => words.every((w) => text.includes(w));
  const ranked: Array<{ m: M; rank: number }> = [];
  for (const m of rows) {
    const name = `${m.label} ${m.id} ${m.model ?? ''}`.toLowerCase();
    const placed = `${name} ${m.providerLabel ?? ''}`.toLowerCase();
    const rank = all(name) ? 0 : all(placed) ? 1 : all(`${placed} ${m.note ?? ''} ${m.record ?? ''}`.toLowerCase()) ? 2 : -1;
    if (rank >= 0) ranked.push({ m, rank });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map((r) => r.m);
}

const RECENT_KEY = 'foreman:recentModels';

export function readRecent(): RecentPick[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x?.id === 'string' && typeof x?.providerId === 'string') : [];
  } catch { return []; }
}

/**
 * Puts a model at the head of the recent ones. One that names no connection
 * (a project's own login) means something else in the next project: not kept.
 */
export function rememberModel(id: string | undefined, providerId: string | undefined): void {
  if (!id || !providerId) return;
  try {
    const rest = readRecent().filter((x) => x.id !== id || x.providerId !== providerId);
    localStorage.setItem(RECENT_KEY, JSON.stringify([{ id, providerId }, ...rest].slice(0, 12)));
  } catch { /* optional */ }
}
