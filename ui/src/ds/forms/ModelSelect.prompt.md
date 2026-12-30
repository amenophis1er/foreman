The one way to choose a model, wherever one is chosen: the planner's chat bar, the plan card, New mission, resume, schedules, Settings. A row is a model on a connection; choosing it chooses both.

```jsx
const { models, loading } = ModelSelect.useModels('/models'); // once, in the screen
<ModelSelect value={directorModel} onChange={(id, m) => setDirectorModel(id)} models={models} loading={loading} />
```

- The list is server-provided (`GET /models` → `{models:[{id,label,model,providerId?,providerLabel,cost,note,costBasis}], groups:[...]}`), never hard-coded in a screen. `FALLBACK_MODELS` covers the gap before the endpoint answers — a flat, single-provider (Anthropic) list.
- Trigger: cpu icon · label · connection · chevron (`Opus 5.6 · Claude Code`). Where it runs is always said. While loading it reads "Fetching models…" and is disabled. `quiet` is the small borderless form for a footer.
- Names carry the version: `Opus 5.6`, never `Opus`. The server asks Claude Code what each alias stands for. The exact id is the row's tooltip.
- Rows: check (selected, gold) · name · what it is good for, its record here · four-bar cost mark. In Recent and in search results a row is one line: name and connection. A "Default" row comes first only with `allowDefault`; name it with `inheritLabel` ("Same as the planner").
- **Recent first, the rest folded.** The current model and the last ones used (four in all) are one click away. Below, each connection is a folded heading with its count; click to unfold. With eight models or fewer nothing is folded and there is no Recent; one connection has no heading.
- **Scrolls, and opens towards the room there is.** The list caps at 360px, or what its container leaves, and opens upwards at the bottom of a page.
- Closes on outside click and Escape.
- `note` (the `note` prop, not a row's `.note`) heads the open listbox when the list needs explaining — `Cannot reach http://box:11434`. An empty picker with no reason makes an unreachable endpoint look identical to one with nothing installed.
- `inheritNote` replaces the Default row's `inherits your Claude Code default`, which is only true on a Claude Code provider. On anything else the caller says what Default actually inherits.
- `onChange(id, model)` — `model` is the full clicked row (or the inherit row), so a caller that needs to persist `providerId` alongside the model id can. The second argument is additive: a caller that only reads the first (`(v) => setX(v)`) keeps working unchanged.
- A row's `note` is exactly what the server wrote and is rendered verbatim — never re-derived from `cost`/`costBasis` here. That is what keeps a row Foreman cannot price (`costBasis` other than `priced`) from ever growing a dollar figure it doesn't have; the wording lives entirely on the server, one place, in `describeModel()`. Note that `free` and `unpriced` are different rows to a reader — one is your own hardware, the other is somebody's bill — so never write copy that treats "not priced" as one state.

With more than six models the menu opens with a focused search box. Every word has to match, in the model's name or its connection's, so "opus work" finds Opus on the Work key; matches by name come first. Enter picks the first, the arrow keys walk the list, and an empty result says so.

`block` makes the picker fill its container — trigger and menu edge to edge — for stacked forms and panels; the default inline size is for rows and tables.

**By connection.** Pass every connection's list concatenated (each row's `providerId` the connection id, `providerLabel` its name) and `connections` from `GET /connections`. Headings wear the connection's `HealthDot`; so does the trigger when the chosen one is unhealthy. Pass `providerId` with `value`: the selection is the pair. Ids from before connections (`ollama-local`, `codex-local`) are understood. A value with no `providerId` shows the first row offering that model.
