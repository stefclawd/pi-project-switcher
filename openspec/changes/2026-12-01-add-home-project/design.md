# Design: add-home-project

## Context

- Config currently holds a single key (`baseDir`) in
  `~/.pi/agent/project-switcher.json` with env/defaults fallback
  (`loadConfig`). Adding `homeProject` (optional string) extends the
  settings file without breaking existing installs (absent key = no
  home).
- The Home Repo Pattern (aihero.dev): one repo with shared skills,
  AGENTS.md steering, and an "Other Repos" pointer section; agents run
  from it. The pattern's pointers are for agent navigation, not a
  registry — matching the user's decision to keep them informational.
- The switcher already injects an "Active Project" section into the
  system prompt (`before_agent_start`); the home flag adds a distinct
  section only when the active project IS home.
- The switcher owns the project list; per-project chat bindings come
  from the companion change (`2026-12-01-add-chats-json5-discovery`).
  The user's centralized-variant idea is now **accepted into this
  change**: the home repo may carry `.chats-parent.json5` (schema v4,
  `kind: "parent"`), whose `projects[]` array holds every child's chat
  binding. It is **optional input** for the discovery the companion
  change owns — not a replacement for the switcher's project list and
  not a source the switcher writes to. When a project has both its own
  `.chats.json5` and a parent entry, the child file wins (single place
  to override centrally-managed defaults). Schema v4 was created and
  validated in this change (see "Schema v4" below).

## Config shape

```jsonc
// ~/.pi/agent/project-switcher.json
{
  "baseDir": "~/dev",          // existing
  "homeProject": "home"        // NEW, optional; must exist under baseDir
}
```

Validation on load: if set and not a discovered project → ignore with a
local UI warning (once per session). If set and valid → available as
`getConfig().homeProject`.

## Home-aware behavior

1. **Status output**
   - All surfaces: home project marked `🏠` in addition to `💬` (chat
     binding) and the active marker.
   - Telegram: home listed first (immediately after the active project
     entry when the active project is not home itself).
2. **Context injection** (active = home):
   ```
   ## Home Repo
   This is the designated home project: shared skills, steering files
   (AGENTS.md), and navigation pointers to all other projects live here.
   Other projects under <baseDir> are reachable via /project; cross-repo
   work should be planned from this session.
   ```
3. **Pointer surfacing**: on the Telegram surface only, when the home
   project's AGENTS.md contains an "Other Repos" heading, list each
   bullet line under it (trimmed to name + path) in a compact
   "Pointers (informational)" block appended to the status reply. Parse
   rules: heading matched case-insensitively; list items parsed as
   `<name> (<desc>): <path>` or `<name>: <path>`; cap at 12 pointers;
   never executed, never used to create projects.
4. **Centralized bindings input** (composes with the chats-discovery
   change): when the home project contains `.chats-parent.json5` (v4
   `kind: "parent"`), the binding reader of the chats-discovery change
   merges its `projects[]` entries into the binding map as
   **gap-filling input**: a project without its own `.chats.json5` gets
   the parent entry's Telegram binding; a project with its own file is
   never touched. The merged map is what display and the soft guard
   consume; the membership writer is unaffected (it only ever writes
   per-project files).

## Schema v4

`~/dev/stefkoch.de/chats.schema.json` (served at
https://stefkoch.de/chats.schema.json) gains a top-level `oneOf` over
`$defs.projectBinding` (the v1–v3 per-project form, unchanged) and
`$defs.parentBinding` (new): `{ kind: "parent", parent?, projects:
projectBinding[] }` with chat blocks factored into `$defs` and shared
between both forms. Each `projects[]` entry must carry `project` (same
required key as the per-project form); `kind` is the `"parent"
discriminator; topic/block validation is identical. Validated with ajv
(draft 2020-12): legacy v3 files still validate, malformed parent forms
(missing `kind`, child without `project`, topic without `title`, wrong
`kind`) are rejected.

## Designation flow

Authority stays in config (`homeProject` key) — machine-local, one source
of truth; markers are derived at display time, never written into project
repos (that would duplicate the chats membership mechanism and risk
circularity).

`/project-set-home` (extension command; auto-forwarded by
pi-telegram-command-bridge like `/project`):

- **No arguments — selection**: surface-adaptive choice over the known
  projects (TUI select dialog; Telegram prompt buttons queueing
  `/project-set-home <name>`). Mirrors `/project` surface adaptation.
- **With a name, project exists**: designation is written to config and
  confirmed; the 🏠 marker appears everywhere immediately.
- **With a name, project missing**: creation offered per the existing
  unknown-project safety rules (`!` opt-in / dialog on TUI). On creation,
  an optional **seed** is offered (never auto-applied):
  - `AGENTS.md` with a "Other Repos" section auto-generated from current
    discovery (one pointer per project: name + path; repos outside
    baseDir are not invented),
  - `SETUP_HOME_REPO.md` carrying the aihero.dev Home-Repo setup prompt,
    for the agent to run on explicit request (e.g. a confirmation-button
    prompt queuing "Read SETUP_HOME_REPO.md and follow its
    instructions.").
- **`/project-set-home none`**: clears the designation.
- **Re-designation**: naming a different project replaces the previous
  one atomically (config rewrite).
- Guard: a failed write leaves the previous designation intact.

## Risks and mitigations

- **Pointers to repos outside baseDir**: surfacing is display-only, so
  paths pointing anywhere are harmless; the guard text in the status
  reply states informational purpose.
- **Config drift**: invalid `homeProject` never breaks the extension —
  ignored with warning, behavior identical to unset.
- **AGENTS.md parsing drift**: pointer extraction is best-effort and
  bounded; failure degrades to no pointer block.
- **Seed files in user repos**: seeding is opt-in (explicit confirm /
  `!` flow), writes only the two scaffold files, never overwrites an
  existing AGENTS.md (existing file → skip AGENTS.md, still write the
  setup prompt), announced via local UI.

## Test seam

- `loadConfig` already reads the settings file per session; tests inject
  a fake settings path. Pointer parsing gets a pure-function seam
  (`parseHomePointers(markdown)`) unit-testable without fixtures.
