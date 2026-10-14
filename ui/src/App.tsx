import { useCallback, useEffect, useState } from 'react';
import { api, useFleet, useRoute, useNotify, useRunSearch } from './state';
import { SearchBox } from './ds/shell/SearchBox';
import { StatusBar } from './ds/shell/StatusBar';
import { FleetView } from './views/FleetView';
import { SetupView } from './views/SetupView';
import { ProjectView } from './views/ProjectView';
import { SettingsModal, type Settings, type SettingsSectionId } from './ds/settings/SettingsModal';
import type {
  DiscoveredInstance, OllamaInfo, ProviderRef,
} from './ds/settings/ProviderPicker';
import type { ModelInfo } from './ds/forms/ModelSelect';

type Theme = 'dark' | 'light';

type TextSize = 'small' | 'default' | 'large' | 'larger';

/**
 * Multipliers behind Settings → Appearance → Text size. `default` is exactly 1
 * so the browser's own font-size preference passes through untouched; the
 * other steps are deliberately coarse, because a slider of near-identical
 * sizes is a decision nobody wants to make twice.
 */
const TEXT_SCALE: Record<TextSize, number> = {
  small: 0.88, default: 1, large: 1.15, larger: 1.3,
};

/**
 * Interface text size. Held in localStorage rather than read from /settings,
 * so it is applied on the first paint instead of jumping a moment later when
 * the settings fetch lands.
 */
function useTextSize(): (t: TextSize) => void {
  const apply = useCallback((t: TextSize) => {
    const scale = TEXT_SCALE[t] ?? 1;
    document.documentElement.style.setProperty('--ui-scale', String(scale));
    try { localStorage.setItem('foreman:textSize', t); } catch { /* optional */ }
  }, []);
  useEffect(() => {
    let saved: string | null = null;
    try { saved = localStorage.getItem('foreman:textSize'); } catch { /* optional */ }
    if (saved && saved in TEXT_SCALE) apply(saved as TextSize);
  }, [apply]);
  return apply;
}

function useTheme(): [Theme, () => void, (t: Theme | 'system') => void] {
  const [theme, setTheme] = useState<Theme>(() =>
    (localStorage.getItem('foreman:theme') as Theme) || 'light');
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('foreman:theme', theme);
  }, [theme]);
  const apply = useCallback((t: Theme | 'system') => {
    setTheme(t === 'system'
      ? (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
      : t);
  }, []);
  return [theme, () => setTheme((t) => (t === 'dark' ? 'light' : 'dark')), apply];
}

type ModelList = {
  models: ModelInfo[] | null;
  loading: boolean;
  /** Why the list is short or empty; passed to the pickers. */
  note?: string;
  /** What the pickers' "Default" row inherits from, for this provider. */
  inheritNote?: string;
};

/**
 * The model list for the open project.
 *
 * Scoped to a project rather than fetched once globally, because the answer
 * belongs to that project's provider: a project pinned to an Ollama on another
 * machine must be offered that machine's models, and a global list would offer
 * it models its runs cannot reach.
 */
function useModels(projectId: string | null): ModelList {
  const [state, setState] = useState<ModelList>({ models: null, loading: true });
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    const url = projectId ? `/models?projectId=${encodeURIComponent(projectId)}` : '/models';
    void fetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!live) return;
        if (!d) return setState({ models: null, loading: false });
        setState({
          models: d.models,
          loading: false,
          // An unreachable endpoint and an endpoint with nothing installed
          // both yield an empty picker; only one of them is the operator's
          // fault, so say which.
          note: d.reachable === false
            ? `Cannot reach ${d.endpoint ?? 'this project’s endpoint'}.`
            : d.models?.length === 0
              ? 'This endpoint has no models installed.'
              : undefined,
          inheritNote: d.provider && d.provider !== 'claude-code'
            ? 'inherits this project’s provider default'
            : undefined,
        });
      })
      .catch(() => live && setState({ models: null, loading: false }));
    return () => { live = false; };
  }, [projectId]);
  return state;
}

type SettingsFile = { global: Settings; projects: Record<string, Settings> };

/**
 * What Settings needs to offer providers as choices rather than free text: the
 * Claude Code installs on this machine and a running Ollama, if there is one.
 *
 * Fetched when the modal opens rather than at boot — an install can appear
 * (`claude login` in another terminal) or a daemon can start while Foreman is
 * running, and a stale list would quietly hide the thing the operator just
 * created.
 */
function useProviderChoices(open: boolean) {
  const [choices, setChoices] = useState<{
    instances: DiscoveredInstance[];
    ollama: OllamaInfo | null;
    codex: { home: string; signedIn: boolean } | null;
  }>({ instances: [], ollama: null, codex: null });

  useEffect(() => {
    if (!open) return;
    let live = true;
    void fetch('/instances')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (live && d) {
          setChoices({ instances: d.instances ?? [], ollama: d.ollama ?? null, codex: d.codex ?? null });
        }
      })
      .catch(() => {});
    return () => { live = false; };
  }, [open]);

  return choices;
}

export default function App() {
  const { projects, connected, auth, refresh, activity, update, version, firstRun } = useFleet();
  const { setup: setupRoute, projectId, runId, tab, go, goRun } = useRoute();
  const [theme, toggleTheme, applyTheme] = useTheme();
  const applyTextSize = useTextSize();
  // Settings can be opened over a project, so both surfaces want the same
  // provider-scoped list.
  const models = useModels(projectId);
  const [settings, setSettings] = useState<SettingsFile>({ global: {}, projects: {} });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('models');
  // Why the server refused the last save, kept until the next attempt or until
  // the modal is dismissed — it is the only report of a save that did not happen.
  const [settingsError, setSettingsError] = useState('');
  const openSettings = (section?: SettingsSectionId) => { if (section) setSettingsSection(section); setSettingsError(''); setSettingsOpen(true); };
  const providerChoices = useProviderChoices(settingsOpen);

  useEffect(() => {
    void fetch('/settings')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setSettings(d))
      .catch(() => {});
  }, []);

  const project = projectId ? projects.find((p) => p.id === projectId) : null;

  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState('');

  /**
   * A provider's key is written the moment it is submitted, to its own
   * endpoint — not folded into Settings' Save. It is a different resource with
   * different rules (write-only, 0600 on disk), and a credential that is
   * half-saved because someone hit Cancel is worse than one saved plainly.
   */
  const writeKey = async (providerId: string, key: string | null) => {
    setKeyError('');
    setKeyBusy(true);
    const r = await (key === null
      ? api.clearProviderKey(providerId)
      : api.setProviderKey(providerId, key)).finally(() => setKeyBusy(false));
    if (!r.ok) setKeyError((await r.json().catch(() => ({}))).error ?? 'could not save the key');
    else refresh(); // providerHasKey rides on the fleet poll
  };


  /**
   * Settings save. Optimistic, but only until the server answers: PUT
   * /settings refuses an isolation the folder cannot honour with a 400 and a
   * sentence, and it refuses the WHOLE save — so a swallowed failure would
   * close the modal on values nobody stored and quietly drop every other edit
   * in the same Save. On a refusal the previous settings go back, the modal
   * stays open with the edits still in it, and the server's sentence is shown
   * in its footer.
   */
  const saveSettings = async (v: {
    global: Settings; project: Settings; provider?: ProviderRef | null;
  }) => {
    const prev = settings;
    const next: SettingsFile = {
      global: v.global,
      projects: { ...settings.projects },
    };
    if (project) {
      if (Object.keys(v.project).length) next.projects[project.id] = v.project;
      else delete next.projects[project.id];
    }
    setSettingsError('');
    setSettings(next);
    if (v.global.theme) applyTheme(v.global.theme);
    if (v.global.textSize) applyTextSize(v.global.textSize);
    const res = await fetch('/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        global: v.global,
        projectId: project?.id,
        project: project ? next.projects[project.id] ?? {} : undefined,
      }),
    }).catch(() => null);
    if (!res || !res.ok) {
      const said = res
        ? ((await res.json().catch(() => ({}))) as { error?: string }).error
        : undefined;
      setSettings(prev);
      if (prev.global.theme) applyTheme(prev.global.theme);
      if (prev.global.textSize) applyTextSize(prev.global.textSize);
      setSettingsError(said || (res ? `the server refused the change (${res.status})` : 'could not reach the server'));
      setSettingsOpen(true);
      return;
    }
    // A provider is a property of the project, not of the settings overlay, so
    // it goes to its own endpoint. `undefined` means the pin was not touched;
    // `null` clears it back to the server default.
    if (project && v.provider !== undefined) {
      try {
        await api.updateProject(project.id, { provider: v.provider });
      } catch (err) {
        setSettingsError(`Model settings were saved, but the provider change failed: ${err instanceof Error ? err.message : String(err)}`);
        setSettingsOpen(true);
        return;
      }
      // The fleet poll carries billingMode and the provider itself, and both
      // just changed — refresh rather than wait up to three seconds to stop
      // showing the old payer.
      refresh();
    }
    window.dispatchEvent(new Event('foreman-settings-saved'));
    setSettingsOpen(false);
  };

  // The finder. One query, owned here so the box is the same on both screens
  // and the fleet board can narrow by it.
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const runSearch = useRunSearch(q);
  const when = (t: number) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const projectHits = q ? projects.filter((p) => [p.name, p.folder].some((f) => f.toLowerCase().includes(q))).slice(0, 8) : [];
  const actions = [
    { id: 'act-fleet', title: 'Fleet', detail: 'The board: what needs you, what is running, what finished', icon: 'back', keys: 'fleet home board', onPick: () => go(null) },
    { id: 'act-settings', title: 'Settings', detail: project ? `Global, and ${project.name}'s overrides` : 'Models, budget, approvals, notifications', icon: 'settings', keys: 'settings preferences models budget telegram', onPick: () => openSettings() },
    ...(project ? [{ id: 'act-plan', title: `Plan in ${project.name}`, detail: 'Back to the planning conversation', icon: 'steer', keys: 'plan planner mission new', onPick: () => go(project.id) }] : []),
  ].filter((a) => q && (a.title.toLowerCase().includes(q) || a.keys.includes(q)));
  const searchGroups = [
    { label: 'Projects', items: projectHits.map((p) => ({ id: `p-${p.id}`, title: p.name, detail: p.folder, icon: 'folder', onPick: () => go(p.id) })) },
    {
      label: 'Runs', count: runSearch.hits.length >= 30 ? 30 : undefined,
      items: runSearch.hits.map((h) => ({
        id: `r-${h.id}`, title: h.title || h.mission, detail: `${h.projectName}${h.title ? ` · ${h.mission}` : ''}`, icon: 'idle',
        status: h.status, meta: `${when(h.endedAt ?? h.createdAt)}${h.costBasis === 'priced' ? ` · $${h.costUsd.toFixed(2)}` : ''}`,
        onPick: () => { if (h.projectId) goRun(h.projectId, h.id); },
      })),
    },
    { label: 'Actions', items: actions },
  ];
  const search = <SearchBox value={query} onChange={setQuery} groups={searchGroups} busy={runSearch.busy} />;

  const shared = {
    theme, onToggleTheme: toggleTheme,
    search,
    onSettings: (section?: SettingsSectionId) => openSettings(section),
    // Which account pays. Cross-cutting, so it rides with the other shell props.
    auth,
  };

  const notify = useNotify();
  const phone = notify.status ? (notify.status.telegram.chatId ? (notify.status.telegram.chatLabel ?? 'linked') : null) : undefined;
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <div style={{ flex: 1, minHeight: 0 }}>
      {/* The first-run pages: on an install with nothing yet, and at #/setup on
          purpose. Ahead of the fleet, because that is the page a new person
          would otherwise be staring at with no idea what it wants. */}
      {(setupRoute || (firstRun === true && !project)) ? (
        <SetupView onDone={() => { void api.setupDone().then(() => refresh()); if (setupRoute) go(null); }}
          onSettings={(section) => openSettings(section)} />
      ) : project ? (
        <ProjectView p={project} models={models.models} modelsLoading={models.loading}
          modelsNote={models.note} modelsInheritNote={models.inheritNote} routeRunId={runId}
          onSelectRun={(id) => goRun(project.id, id)}
          routeTab={tab} onSelectTab={(t) => runId && goRun(project.id, runId, t)}
          onBack={() => go(null)} refreshFleet={refresh}
          settings={{ global: settings.global, project: settings.projects[project.id] }} {...shared} />
      ) : (
        <FleetView projects={projects} connected={connected} activity={activity}
          onOpen={(id) => go(id)} onOpenRun={(pid, rid) => goRun(pid, rid)} refresh={refresh}
          query={query} onQuery={setQuery} {...shared} />
      )}
      </div>
      <StatusBar connected={connected} localUrl={window.location.origin} publicUrl={notify.status?.publicUrl}
        phone={phone} auth={auth} version={version} update={update} onOpenSettings={openSettings} />
      {settingsOpen && (
        <SettingsModal
          scope={project ? 'project' : 'global'}
          section={settingsSection} onSection={setSettingsSection}
          global={settings.global}
          project={project ? settings.projects[project.id] : undefined}
          projectName={project?.name} projectIsRepo={project?.git?.repo}
          projectGitRoot={project?.git?.root} projectFolder={project?.folder}
          saveError={settingsError}
          models={models.models} modelsLoading={models.loading} modelsNote={models.note}
          provider={project?.provider ?? null}
          providerInstances={providerChoices.instances}
          providerOllama={providerChoices.ollama}
          providerCodex={providerChoices.codex}
          providerHasKey={project?.providerHasKey}
          providerKeyBusy={keyBusy} providerKeyError={keyError}
          onStoreProviderKey={(id, k) => void writeKey(id, k)}
          onClearProviderKey={(id) => void writeKey(id, null)}
          notify={notify}
          onSave={(v) => void saveSettings(v)}
          onClose={() => { setSettingsError(''); setSettingsOpen(false); }} />
      )}
    </div>
  );
}
