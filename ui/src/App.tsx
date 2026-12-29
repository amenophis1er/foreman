import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, findConnectionRow, providerHome, type ProjectSummary, useConnectionList, useConnectionModels, useConnections, useFleet, useRoute, useNotify, useRunSearch } from './state';
import { SearchBox } from './ds/shell/SearchBox';
import { StatusBar } from './ds/shell/StatusBar';
import { FleetView } from './views/FleetView';
import { SetupView } from './views/SetupView';
import { ProjectView } from './views/ProjectView';
import { SettingsModal, type Settings, type SettingsSectionId } from './ds/settings/SettingsModal';
import type { ModelInfo } from './ds/forms/ModelSelect';
import type { ConnectionRow } from './ds/settings/ConnectionsPanel';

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
        });
      })
      .catch(() => live && setState({ models: null, loading: false }));
    return () => { live = false; };
  }, [projectId]);
  return state;
}

/**
 * What every picker offers: each connection's models under its name, plus any
 * the project reaches through an older setting that is not a connection, so
 * nothing choosable disappears. A server that has no connections list answers
 * with the project's own.
 */
function usePickerModels(project: ModelList, p?: ProjectSummary | null): { models: ModelInfo[] | null; loading: boolean; connections: ConnectionRow[] | null } {
  const connections = useConnectionList(true, p?.id);
  const byConnection = useConnectionModels(connections);
  const models = useMemo(() => {
    if (!connections) return project.models;
    if (!byConnection) return null;
    const older = (project.models ?? []).filter((m) => m.providerId && !findConnectionRow(m.providerId, connections));
    // A project still on a Claude login or key of its own from before
    // connections: those models come first and say so, because "Claude Code"
    // is somebody else's bill there. '' is how the server is told "its own".
    const ownClaude = p?.provider && !p.connectionId && (p.provider.kind === 'claude-code' || p.provider.kind === 'anthropic-api');
    // Without those rows "opus" would read as this machine's login: wait for them.
    if (ownClaude && project.loading) return null;
    const own = ownClaude
      ? (project.models ?? []).filter((m) => !m.providerId).map((m) => ({ ...m, providerId: '', providerLabel: `This project’s own (${providerHome(p.provider) ?? 'Claude'})` }))
      : [];
    // A model that names no connection runs on the project's older default where
    // that serves it, so its rows lead: the first row offering a model is where it runs.
    const first = findConnectionRow(p?.connectionId, connections)?.id;
    const placed = first ? [...byConnection.filter((m) => m.providerId === first), ...byConnection.filter((m) => m.providerId !== first)] : byConnection;
    return [...own, ...placed, ...older];
  }, [connections, byConnection, project.models, project.loading, p?.provider, p?.connectionId]);
  return { models, loading: models === null && (connections !== null || project.loading), connections };
}

type SettingsFile = { global: Settings; projects: Record<string, Settings> };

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
  // The connections list, read when Settings opens: Global → Connections
  // shows it, and every connection picker in the modal offers it.
  const connections = useConnections(settingsOpen);
  // The one list every model picker offers: each connection's models.
  const picker = usePickerModels(models, projectId ? projects.find((x) => x.id === projectId) : null);

  useEffect(() => {
    void fetch('/settings')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setSettings(d))
      .catch(() => {});
  }, []);

  /**
   * The planner's model, picked in its own chat bar: this project's, or the
   * front desk's when there is none. Read before it is written, because another
   * tab may have saved since this one loaded. Resolves the refusal, if any.
   */
  const pickPlanner = async (forProject: string | null, id: string, m?: ModelInfo): Promise<string | null> => {
    const role = forProject ? 'planner' : 'fleetPlanner';
    const named = Boolean(m?.providerId) && (picker.connections ?? []).some((c) => c.id === m!.providerId);
    try {
      const cur = await fetch('/settings').then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<SettingsFile>; });
      const level: Record<string, unknown> = { ...(forProject ? cur.projects[forProject] : cur.global) };
      delete level[`${role}ConnectionId`]; delete level[`${role}ProviderId`];
      level[`${role}Model`] = id;
      if (m?.providerId) level[`${role}${named ? 'ConnectionId' : 'ProviderId'}`] = m.providerId;
      const res = await fetch('/settings', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(forProject ? { projectId: forProject, project: level } : { global: level }),
      });
      if (!res.ok) return ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`;
      setSettings(forProject
        ? { ...cur, projects: { ...cur.projects, [forProject]: level as Settings } }
        : { ...cur, global: level as Settings });
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : 'could not reach the server';
    }
  };

  const project = projectId ? projects.find((p) => p.id === projectId) : null;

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
    global: Settings; project: Settings; connectionId?: string | null;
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
    // Clearing a project's older default connection. It is a property of the
    // project, not of the settings overlay, so it goes to its own endpoint, and
    // takes a legacy provider blob with it: left there it would be in charge.
    if (project && v.connectionId !== undefined) {
      const r = await api.updateProject(project.id, {
        connectionId: v.connectionId,
        ...(v.connectionId === null && project.provider ? { provider: null } : {}),
      }).catch(() => null);
      if (!r || !r.ok) {
        const said = r ? ((await r.json().catch(() => ({}))) as { error?: string }).error : undefined;
        setSettingsError(`Other settings were saved, but the older default was not cleared: ${said || (r ? `HTTP ${r.status}` : 'could not reach the server')}`);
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
    // Also handed straight to onClick, which passes the event.
    onSettings: (section?: SettingsSectionId) => openSettings(typeof section === 'string' ? section : undefined),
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
        <ProjectView p={project} models={picker.models} modelsLoading={picker.loading} connections={picker.connections}
          onPickPlanner={(id, m) => pickPlanner(project.id, id, m)} routeRunId={runId}
          onSelectRun={(id) => goRun(project.id, id)}
          routeTab={tab} onSelectTab={(t) => runId && goRun(project.id, runId, t)}
          onBack={() => go(null)} refreshFleet={refresh}
          settings={{ global: settings.global, project: settings.projects[project.id] }} {...shared} />
      ) : (
        <FleetView projects={projects} connected={connected} activity={activity}
          onOpen={(id) => go(id)} onOpenRun={(pid, rid) => goRun(pid, rid)} refresh={refresh}
          models={picker.models} modelsLoading={picker.loading} connections={picker.connections}
          onPickPlanner={(id, m) => pickPlanner(null, id, m)}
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
          models={picker.models} modelsLoading={picker.loading}
          projectConnectionId={project?.connectionId}
          provider={project?.provider ?? null}
          connections={connections.connections}
          connectionsLoading={connections.loading}
          connectionsError={connections.error}
          connectionActions={connections}
          notify={notify}
          onSave={(v) => void saveSettings(v)}
          onClose={() => { setSettingsError(''); setSettingsOpen(false); }} />
      )}
    </div>
  );
}
