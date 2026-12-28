Picks a connection — which named provider a role, a crew preset or a project runs on. Sits beside a `ModelSelect` in Settings → Models and Crew, and alone in Settings → Provider for the project's default.

```jsx
<ConnectionSelect value={get('directorConnectionId') || ''} connections={connections}
  defaultNote="The project's default connection"
  onChange={(id) => pointRole('director', id)} />
```

- **Default first, then the list.** `''` is Default and means "whatever the level above decides" — the project's connection for a role, the server default for a project (`defaultLabel="Server default"`). Then every connection in the server's order: device rows (Claude Code, Codex, a local Ollama), then the added ones.
- **Health is a dot and a word, never colour alone.** `HealthDot` draws the dot; the word (`ok`, `stale login`, `no key`, `unreachable`, `gateway down`, `cannot be used`, or `checking` for a row nobody has probed yet) is beside it in lists and in the tooltip in the compact trigger. Green, warning and critical come from `--status-good`, `--status-warning`, `--status-critical`, as everywhere else. The server's one-line detail is the row's note.
- **A value that is gone stays visible.** An id not in the list — a connection removed after it was picked — shows as its raw id with a critical `missing` dot. It is never read as Default: a run pointed at it will be refused, and the picker must not hide that.
- **`extra` is a current value that is not a connection** — a project's legacy provider blob from before connections existed. It shows in the trigger and as a greyed, unpickable first row, so the person sees what the project runs on today and chooses its replacement deliberately. Nothing is converted for them.
- `onChange` is not called when the pick equals the value: callers clear the role's model on a connection change, and re-picking the same row must not reset anything.
- Compact by default (130–220px trigger); `block` fills a form column.
- **`healthSentence(name, health)`** is the one wording for a warning about a connection — `Codex (stale login): the login could not be refreshed — run \`codex login\`` — used by the composer's caution banner, the planning chat's banner and anywhere else trouble is said before a choice is committed. The detail is the server's; never paraphrase it. `HealthDot` stays the only visual for a health state.
