# Proposal: add-home-project

## Why

The [Home Repo Pattern](https://www.aihero.dev/the-home-repo-pattern)
designates one repo as the agent's home: it holds shared skills, the
steering files (AGENTS.md), shared docs, and an "Other Repos" section of
navigation pointers to every other repo. Sessions start there; cross-repo
planning happens there. pi-project-switcher currently treats every
base-directory subdirectory equally — there is no way to mark one project
as home, no visual distinction in `/project`, and the home repo's pointer
section is invisible to the switcher.

User decisions (2026-12-01):

- Home designation is **explicit configuration** (`homeProject` key in
  `~/.pi/agent/project-switcher.json`), not a folder-name convention.
- Navigation pointers in the home repo's "Other Repos" section are used
  for **informational purposes only** in this change: they are surfaced
  (read-only) in status output, but they do **not** create projects the
  switcher manages.
- The user proposes a `.chats-parent.json5` in the home repo as a
  **centralized, optional replacement** for the decentralized chat
  inputs: one file whose `projects[]` array carries every child
  project's binding. A schema v4 (published at
  https://stefkoch.de/chats.schema.json) formalizes both forms via a
  `kind` discriminator (`"parent"` = centralized, no key = the
  per-project form). Resolution (2026-12-01, user confirmation): the
  centralized file **is implemented in this change** as part of the home
  repo, but it serves **only as input for the discovery** owned by the
  companion change (`2026-12-01-add-chats-json5-discovery`) — it never
  becomes the switcher's source of truth for the project list itself.
  Precedence when both exist: a child's own `.chats.json5` wins over its
  parent-file entry; parent entries only fill gaps for projects without
  their own file.

## What Changes

1. **Explicit home designation**: new optional config key
   `homeProject` in `~/.pi/agent/project-switcher.json`. Validation: the
   named project must exist under the base directory; otherwise the key
   is ignored with a local UI warning.
2. **Home-aware status output**: `/project` marks the home project with
   `🏠` (all surfaces), lists it first on Telegram (after the active
   project marker if it is not itself active), and notes the designation
   in the plain list.
3. **Home context injection**: when the active project is the home
   project, the `before_agent_start` system-prompt injection gains a
   "Home Repo" section describing its role (shared skills, steering
   files, pointers) so the agent operates from there by default.
4. **Pointer surfacing (informational)**: when the home project contains
   an AGENTS.md (or equivalent steering file) with an "Other Repos"
   section, `/project` status on the Telegram surface appends a compact
   "Pointers (informational)" list naming the referenced projects and
   their paths — without creating or switching projects.
5. **Centralized chat bindings (optional)**: when the home project
   contains a `.chats-parent.json5` (schema v4 `kind: "parent"`), its
   `projects[]` array feeds the chat-binding discovery of
   `2026-12-01-add-chats-json5-discovery` as an additional input source:
   entries with a Telegram block enrich projects lacking their own
   `.chats.json5`. Purely optional — the decentralized per-project files
   remain valid, take precedence, and are the only thing the membership
   writer ever writes.
6. **Designation flow**: a new `/project-set-home` command establishes,
   replaces, or clears the designation. Without arguments it offers a
   surface-adaptive selection over the known projects; with a name it
   designates an existing project, or (with the existing create opt-in)
   creates the folder and optionally seeds it (starter AGENTS.md with
   auto-generated pointers + the Home Repo setup prompt as a file the
   agent can run on explicit request — never auto-run).
7. **Switch semantics unchanged**: switching to or from the home project
   uses the exact same flow (session restore, confirmation, re-arm) as
   any other project; the home flag only affects display and context
   injection.

## Scope guardrails

- One designated home at a time; re-designation is a config edit.
- Pointers are parsed read-only, never executed, never auto-cloned.
- The parent chats file is read-only input for discovery (per-project
  files take precedence); the switcher never writes it and never treats
  it as the project-list source of truth.
- The Home Repo setup workflow (aihero.dev inventory + grilling) is
  never started autonomously by the extension; seeding writes scaffold
  files only, on explicit confirmation.
