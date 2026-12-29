The handoff from planning to work. Rendered under the planning transcript when the planner has proposed a mission.

```jsx
{chat.proposal && (
  <ProposalCard {...chat.proposal} busy={starting} error={err}
    models={models} modelsLoading={modelsLoading} connections={connections} defaults={roleDefaults}
    onStart={(v) => startMission(v)}   // same shape the Composer submits
    onDismiss={chat.dismissProposal} />
)}
```

- Brand border — the only card in Foreman that wears one. This is the point where reading becomes writing, and it should not look like another transcript row.
- Brief and budget are editable in place. To change the shape of the work, tell the planner and let it redraft.
- **Below the criteria sits the Composer's row, in the Composer's order: Budget cap · Director · Workers · Browser, then Crew.** The two ways of starting a mission must never disagree about what can be chosen. Both models are always filled in, each saying where it runs.
- **`browser` comes from the planner.** It sets `browser: true` on the proposal when a DONE WHEN criterion needs a page to load, render, be console-clean or be screenshotted, and the switch starts on with a hint saying why. A mission that needed a browser once started without one and failed its own criteria an hour later. The human can still flip it.
- **Models come pre-selected when the planner recommended them.** It sees the machine's model list on every turn and may set `director_model` / `worker_model` with a one-line `model_rationale`; the server drops any id not on the list, so what reaches the card is always runnable. The rationale renders above the pickers as `Suggested models — …`: a suggestion with a reason reads as advice, a picker that arrived already set reads as a setting nobody chose. Without one, a role shows `defaults`: what this project last ran on, else Settings.
- **The crew row is the Composer's, shared verbatim** (`CrewToggles`): the same toggles, under the same tray, hidden entirely when no presets are configured. A proposal may carry `crew` — preset ids the planner suggests — and that only sets where the toggles start; the human's toggles decide what is sent.
- `onStart` receives the full `ProposalStart` — brief, budget, both models with their provider ids, `browserTools` and `crew` — not just brief and budget.
- `Done when` renders as unticked boxes: it is what the director will be held to, not a list of things already true.
- Two actions only: `Not this one` (ghost, local dismiss) and `Start mission` (primary). Nothing on this card ever starts work by itself.
