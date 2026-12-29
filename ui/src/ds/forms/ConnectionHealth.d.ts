import type { CSSProperties } from 'react';
import type { ConnectionHealth } from '../settings/ConnectionsPanel';

/** Dot + word for one health verdict. `bare` drops the word (it moves to the tooltip); `missing` is a connection that no longer exists. */
export declare function HealthDot(props: { health?: ConnectionHealth | null; bare?: boolean; missing?: boolean; style?: CSSProperties }): JSX.Element;

/** Colour token and word per health state: ok is good; stale login / no key are warning; unreachable / no Codex are critical. */
export declare const HEALTH_META: Record<ConnectionHealth['state'], { color: string; label: string }>;

/** "Codex (stale login): <the server's detail>" for a connection that is not ok; null when ok or not checked yet. */
export declare function healthSentence(name: string, health?: ConnectionHealth | null): string | null;
