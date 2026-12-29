One settings surface for the whole app. Opened from the gear in the header; from a project it also carries that project's overrides.

```jsx
<SettingsModal global={settings} project={proj.overrides} projectName="fleet-alpha"
  onSave={({ global, project }) => api.saveSettings(global, project)} onClose={close} onUnlink={unlink} />
```

- Header: title · `Global | <project>` scope switch · close. The scope switch is the only place scope changes; it is not repeated per row.
- Left sidebar, eight sections in fixed order: **Connections** · Models · Crew · Budget · Approvals · Appearance · Notifications · Projects. A gold dot on a section means the project overrides something in it.
- Rows are `label + hint | control`, hairline-separated. In project scope each row is tagged `global` (inherits) or `override` with a `reset to global` link. Never show a diff or the global value inline — the tag is enough.
- Tool policy is a per-tool `Allow | Ask | Deny` switch. Writes outside the project folder always ask regardless; the hint says so.
- Projects root and hidden-folder toggle are global only; Unlink is project only and the one `danger` button in the modal.
- Projects also holds **Isolation** (`Shared checkout` | `A worktree per mission`) and **Missions at once** (1–5). They read as one decision: a shared checkout is one folder, so it is always one mission; a worktree project gives each mission its own checkout under Foreman's home and can run several. Worktrees need the ROOT of a git repository — with `projectIsRepo={false}`, or with `projectGitRoot` naming a folder above `projectFolder`, the choice is shown greyed with the reason, not hidden, and the number row is greyed at 1 whenever isolation is `shared`. The server refuses both cases as well; this is the friendly half. The number row displays 1 for a shared checkout but keeps its own value, which defaults to 2 — the server's worktree default — so that switching a project to worktrees and saving does not silently pin it to one mission.
- **Connections is the same list in both scopes** (`ConnectionsPanel`): accounts and keys belong to the person, not to a project. A project has no default connection to choose.
- Save is `primary`, disabled until something changed; the footer says `Unsaved changes` in warning colour when it is enabled, and `Not saved — <reason>` in critical colour when the caller passes `saveError` because the server refused the last save; the modal stays open with the edits intact. Only Cancel, the header ×, or Save close the modal — backdrop clicks are ignored so a stray click cannot throw away edits.

- **Connections leads the sidebar** because everything a model picker offers comes from it. Its id is still `provider`, which is what every "open Settings at…" link passes.
- `ConnectionsPanel` lists device and added connections, with health, key hints, Test, and the Add / Edit / Remove flow. Keys live there and nowhere else.
- **Models: one picker per role.** Choosing a model chooses its connection, and both are saved together (`*Model` + `*ConnectionId`; `*ProviderId` only for an older provider that is not a connection). A role's model and connection are always read from the same scope. These are starting points, and what runs when nobody is there to choose. A project that still has an older default connection shows it here with `Clear`; clearing rides through `onSave`'s `connectionId: null`.

Crew is the `crewPresets` list: the named roles the composer can add to a mission. One `Presets` row holds all of it, so the whole list is one overridable value — a project's list replaces global's, it never merges. Each preset collapses to `name · kind · model · required`, expands in place to name, kind, model (one `ModelSelect`, `Same as the workers` first; the connection it names is stored as `connectionId` and as `providerId`, which is what a run reads), brief, tools and — reviewers only — a `required for done` switch. An expanded preset is taller than the modal body, so its collapsed-summary row sticks to the top of the section's scroll area while it is open: you never edit a brief with nothing on screen saying whose it is. The brief box does not show a resize grabber — it would be the one native-styled control in the modal. Ids are generated from the name with a random suffix and never shown as a field: they are what a mission stores. Until anything is saved the list is the two built-ins, `Reviewer` (required) and `Security review`; the first edit writes the whole list, so what was on screen is what is stored.

Models has a third row, **Planner**: the model of the planning conversation (default Sonnet), per project like the others.

Opened from a project screen the modal starts on the project scope and lists the project tab first, Global second: the project is what the person came to change, Global is the way up.
