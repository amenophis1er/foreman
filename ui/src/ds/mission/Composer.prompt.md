The project view's idle state. Everything needed to launch a mission fits above the fold.

```jsx
const { models, loading } = ModelSelect.useModels('/models');
<Composer folder={p.folder} defaultBudgetUsd={p.defaultBudgetUsd} models={models} modelsLoading={loading} error={err} onStart={start} />
```

- `Start from` chips (Bug fix · Add tests · Refactor · Audit) fill the brief with a skeleton — Done when / Constraints / Ask me before — and pre-set budget and models. Slots are `<angle brackets>`; Preview shows them as dashed gold pills.
- The editor frame: Write / Preview tabs on the left; quote, inline code and code block insertion on the right (they wrap the selection). Write is a `RichEditor` — markup is coloured live in place (Notion-style): `code` pills, ``` bands, quotes, slots. Preview (`RichText`) is the fully rendered form with real mono and bold. The frame border turns gold while a file is dragged over it.
- Attachments: paperclip button, drop on the editor, or paste an image. Chips sit in the footer row; × removes. They travel with `onStart` as `attachments`, never with the saved draft.
- The parameter tray uses stacked fields: `Budget cap` (`$` prefix, hard stop), `Director`, `Workers`. Both pickers read the same `models` list from the endpoint.
- **Under the tray, the crew row** (`CrewToggles`, exported from here and reused by the `ProposalCard`): `Crew  [ ] Reviewer · opus  [ ] Security review · opus`, off by default, with the one line "A required reviewer must return PASS on the final diff before the run counts as done." A crew member costs money and time, so it is always something the human asked for. Pass `crewPresets` from Settings' `crewPresets`; with none configured the row renders nothing at all rather than an empty label. The selection travels with `onStart` as `crew` (preset ids, in `crewPresets` order) and is echoed on every change through `onCrewChange`, because the caller — not the draft — remembers it per project.
- The draft autosaves 400ms after typing, keyed by folder; "Draft restored" shows on return, `Clear` wipes text and attachments.
- Start is disabled until the brief has content; ⌘/Ctrl+Enter from the textarea also starts.
- The placeholder coaches the operator to say what done looks like and to flag decisions. Keep it verbatim.

**Connections.** Pass `connections` (from `GET /connections`) and `models` as every connection's `GET /models?connectionId=…` list concatenated: the Director and Workers pickers then read "connection · model" — grouped by connection, a health dot on each heading and on the chosen provider's tag when that connection is unhealthy. "Default" still means Settings. The picked row's `providerId` (a connection id) is kept beside the model, saved with the draft, sent with `onStart`, and echoed through `onRolesChange` so the caller can name where each role runs. A template resets both providers — it names models, not where they run. Crew presets carrying `connectionId` read `Reviewer · Codex · gpt-5-codex`. Health is advisory: the caller puts its warning in `notice` (a caution `Banner`, above the Start row) and Start stays enabled — dispatch refuses with its own sentence.
