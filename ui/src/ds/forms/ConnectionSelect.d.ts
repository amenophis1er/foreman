import type { CSSProperties } from 'react';
import type { ConnectionRow, ConnectionHealth } from '../settings/ConnectionsPanel';

/**
 * Picks a connection for a role or a project. `''` is Default — whatever the
 * level above decides. Rows are the server's list in its order (device first,
 * then added), each with a health dot; the word and the server's detail are
 * the dot's tooltip and the row's note.
 */
export interface ConnectionSelectProps {
  /** A connection id, or `''` for Default. An id not in `connections` shows as itself, marked missing. */
  value?: string;
  /** `row` is the picked connection, `undefined` for Default. Not called when the pick equals `value`. */
  onChange?: (id: string, row?: ConnectionRow) => void;
  /** From `GET /connections`. `null` while loading: the trigger says so and is disabled. */
  connections?: ConnectionRow[] | null;
  /** The Default row's label — `Default`, or `Server default` for a project's own connection. */
  defaultLabel?: string;
  /** One line under the Default row saying what it falls back to. */
  defaultNote?: string;
  /** Include the Default row. Default true. */
  allowDefault?: boolean;
  /**
   * A current value that is not a connection and cannot be re-picked — a
   * project's legacy provider blob. Shown in the trigger while `value` equals
   * `extra.value`, and as a greyed first row in the list.
   */
  extra?: { value: string; label: string; note?: string };
  align?: 'left' | 'right';
  /** Fill the parent's width. */
  block?: boolean;
  disabled?: boolean;
  style?: CSSProperties;
}

export declare function ConnectionSelect(props: ConnectionSelectProps): JSX.Element;

/** Dot + word for one health verdict. `bare` drops the word (it moves to the tooltip); `missing` is a connection that no longer exists. */
export declare function HealthDot(props: { health?: ConnectionHealth | null; bare?: boolean; missing?: boolean; style?: CSSProperties }): JSX.Element;

/** Colour token and word per health state: ok is good; stale login / no key are warning; unreachable / gateway down are critical. */
export declare const HEALTH_META: Record<ConnectionHealth['state'], { color: string; label: string }>;

/** "Codex (stale login): <the server's detail>" for a connection that is not ok; null when ok or not checked yet. */
export declare function healthSentence(name: string, health?: ConnectionHealth | null): string | null;
