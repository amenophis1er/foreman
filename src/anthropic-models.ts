/**
 * The Claude families, by the aliases Claude Code takes.
 *
 * No versions here: which Opus `opus` is depends on the installed Claude Code,
 * and claude-models.ts asks it. This is what a family costs and is good for,
 * and the list for when Claude Code cannot be asked.
 *
 * `cost` is a 1–4 relative rank for the picker's bars, not a price.
 */
export interface CatalogModel {
  /** Sent to the SDK as `options.model`. An alias, so it survives model updates. */
  id: string;
  label: string;
  /** The exact model behind the alias, once Claude Code has said. Display only. */
  model: string;
  cost: 1 | 2 | 3 | 4;
  note: string;
}

export const ANTHROPIC_MODELS: CatalogModel[] = [
  {
    id: 'fable', label: 'Fable', model: 'latest', cost: 4,
    note: 'Frontier. Long-horizon planning and verification.',
  },
  {
    id: 'opus', label: 'Opus', model: 'latest', cost: 3,
    note: 'Deep reasoning for hard refactors.',
  },
  {
    id: 'sonnet', label: 'Sonnet', model: 'latest', cost: 2,
    note: 'Balanced. The usual worker.',
  },
  {
    id: 'haiku', label: 'Haiku', model: 'latest', cost: 1,
    note: 'Fast and cheap for reads and mechanical edits.',
  },
];

/** Aliases, for the places that need to know a choice is an Anthropic one. */
export const ANTHROPIC_ALIASES: ReadonlySet<string> = new Set(
  ANTHROPIC_MODELS.map((m) => m.id),
);

/** A model only Claude serves, by alias or exact id. */
export const isClaudeModel = (id: string | undefined): boolean =>
  Boolean(id) && (ANTHROPIC_ALIASES.has(id!) || /^claude-/i.test(id!));
