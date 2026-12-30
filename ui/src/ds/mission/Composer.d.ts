import type { CSSProperties } from 'react';
import type { ModelInfo } from '../forms/ModelSelect';
import type { ConnectionRow } from '../settings/ConnectionsPanel';

export interface MissionTemplate {
  id: string;
  label: string;
  /** Lucide name for the chip. */
  icon?: string;
  /** Brief skeleton with `<angle-bracket>` slots for the operator to fill. */
  brief: string;
  budget: number;
}

/**
 * A named role a mission can opt into, as Settings stores it. A reviewer is a
 * worker with a fixed brief, its own model and (usually) a read-only tool
 * policy; when `requiredForDone`, its PASS verdict on the final diff is a
 * condition of the run being recorded done.
 *
 * Structurally the `CrewPreset` Settings edits (`ds/settings/SettingsModal`),
 * declared here so the composer does not depend on the settings surface.
 */
export interface CrewPreset {
  id: string;
  name: string;
  kind: 'reviewer' | 'specialist';
  /** Model id; absent inherits the project's worker model. */
  model?: string;
  providerId?: string;
  /** The connection this preset runs on, when Settings pointed it at one. The crew row then reads "name · connection · model". */
  connectionId?: string;
  brief?: string;
  toolPolicy?: 'read-only' | 'default';
  requiredForDone?: boolean;
}

/**
 * One preset chosen for one mission: which it is, and whether its PASS holds
 * the run. `required` absent means the preset's own `requiredForDone`.
 */
export interface CrewChoice {
  id: string;
  required?: boolean;
}

/** The crew row shared by the Composer and the ProposalCard. Renders nothing when `presets` is empty. */
export interface CrewTogglesProps {
  presets?: CrewPreset[];
  /** The current selection. Bare ids are accepted — a selection stored before
   *  a choice could be required reads as "the preset's own setting". */
  value?: (string | CrewChoice)[];
  /** The new selection, in `presets` order. Always objects: whether a reviewer
   *  must sign off is this mission's answer, and the caller stores it. */
  onChange?: (crew: CrewChoice[]) => void;
  /** From `GET /connections`, to name a preset's `connectionId` and show its health. */
  connections?: ConnectionRow[] | null;
  /** The picker's list, to show a preset's model with its version. */
  models?: ModelInfo[] | null;
  style?: CSSProperties;
}

/** A model, and the connection that serves it. */
export interface ModelPick { model: string; providerId?: string }
export interface RoleDefaults { director: ModelPick; worker: ModelPick }

/** Where the two roles stand right now — what the caller needs to say where they run. */
export interface ComposerRoles {
  directorModel: string;
  workerModel: string;
  /** The provider (connection id, or a legacy provider id) the picked model came from. Absent: Settings decides. */
  directorProviderId?: string;
  workerProviderId?: string;
}

/** One action offered beside the error, e.g. "Start anyway" after a refusal the human can override. */
export interface ComposerErrorAction {
  label: string;
  onClick: () => void;
}

export interface ComposerResult {
  mission: string;
  budget: number;
  directorModel: string;
  workerModel: string;
  /** Provider serving each role, from the picked model's own row. Absent means
   *  the project's provider — which is every Anthropic pick. */
  directorProviderId?: string;
  workerProviderId?: string;
  browserTools?: boolean;
  /** The crew toggled on, in `crewPresets` order, each with its per-mission
   *  required flag. Empty means no crew. */
  crew: CrewChoice[];
  /** Files attached via the paperclip, drag-drop onto the editor, or pasting an image. Not persisted with the draft. */
  attachments: File[];
}

/**
 * The whole of mission setup: template chips, an editor frame (Write / Preview tabs, quote · code · code-block insertion,
 * attachments row), a parameter tray (budget cap, director, workers) and Start. ⌘/Ctrl+Enter starts.
 * Drafts autosave to localStorage per folder and are restored on return.
 */
export interface ComposerProps {
  /** Absolute folder path, shown in mono under the heading; also the draft key. */
  folder: string;
  defaultBudgetUsd?: number;
  /** Server error, shown inline (typically a 409: a mission is already running). */
  error?: string;
  /** Offered next to the error, when the refusal is one the human can override. */
  errorAction?: ComposerErrorAction;
  busy?: boolean;
  /** Override the built-in Bug fix / Add tests / Refactor / Audit set. */
  templates?: MissionTemplate[];
  /** From `ModelSelect.useModels('/models')`; both pickers share it. Omit for the built-in fallback list. */
  models?: ModelInfo[] | null;
  modelsLoading?: boolean;
  /** Passed to both pickers — why the list is short or empty. */
  modelsNote?: string;
  /** What each role shows until someone picks: last used here, else Settings. */
  defaults?: RoleDefaults;
  /**
   * From `GET /connections`. The pickers then wear health dots on their
   * connection group headings and on the chosen provider's tag, and crew
   * presets pointed at a connection are named by it. Pass `models` as every
   * connection's list concatenated (providerId = connection id) to group the
   * pickers by connection.
   */
  connections?: ConnectionRow[] | null;
  /** Every change to either role's model or provider, and once on mount — for a "runs on" line the caller owns. */
  onRolesChange?: (roles: ComposerRoles) => void;
  /** Shown above the Start row — e.g. a caution Banner when a chosen connection is unhealthy. Never disables Start. */
  notice?: import('react').ReactNode;
  /** Crew roles offered as toggles, from Settings. Empty hides the row entirely. */
  crewPresets?: CrewPreset[];
  /** Initial selection — the caller remembers it per project. Bare ids are
   *  accepted, for a selection stored before the required flag existed. */
  crew?: (string | CrewChoice)[];
  /** Every change to the selection, so the caller can remember it. */
  onCrewChange?: (crew: CrewChoice[]) => void;
  onStart?: (v: ComposerResult) => void;
  style?: CSSProperties;
}

export declare function Composer(props: ComposerProps): JSX.Element;
export declare function CrewToggles(props: CrewTogglesProps): JSX.Element | null;
export declare const MISSION_TEMPLATES: MissionTemplate[];
