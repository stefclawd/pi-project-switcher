# Design: add-chats-json5-discovery

## Context

- `.chats.json5` (JSON5, schema v3 at https://stefkoch.de/chats.schema.json)
  binds a repo to its chats. Telegram shape:
  `telegram: { groupId (int, required), groupName?, botUsername?, topics? }`,
  `topics` present (array, may be empty) = forum/supergroup; absent = plain
  group. Existing users: floop (supergroup with topics), stefkoch.de
  (plain group).
- The switcher already owns: dynamic base-dir discovery
  (`discoverProjects`), a machine-local session map
  (`~/.pi/agent/project-switcher-sessions.json`), surface-adaptive status
  output, Telegram-origin detection flags, and the re-arm confirmation
  flow. Bot identity lives in `~/.pi/agent/telegram.json`
  (`profiles.<profile>.botUsername`, `.allowedUserId`).
- jiti loads the extension directly; JSON5 parsing needs a dependency.
  Decision: implement a **minimal internal JSON5 subset parser fallback**
  only if a suitable dependency is unavailable; prefer `json5` as a
  dependency if the package layout allows it (single-file TS, node_modules
  resolution works — the extension already imports nothing beyond node
  builtins and the pi types). If `json5` cannot be reliably resolved from
  an installed path-package, fall back to a tolerant regex-based
  extraction of the `telegram.groupId` (the only field this change acts
  on) with the whole file treated as best-effort metadata.

## Ownership model (user decision 2026-12-01)

`.chats.json5` is **input, not source of truth**:

- The extension owns the project list (base-dir discovery + session map).
- An existing valid `.chats.json5` enriches that list (chat binding).
- A switcher-managed project (active project, or project with a session
  map entry) without `.chats.json5` is a **write candidate**: the
  extension writes a minimal Telegram-only file to express membership.
- Write safety: never overwrite an existing file, never write when bot
  config is absent, write only the minimal shape, announce the write once
  per project (local UI; no Telegram echo).

## Data flow

1. `discoverProjects(baseDir)` gains a companion
   `readChatBindings(baseDir, projects)` producing
   `Map<project, { telegram?: { groupId, groupName?, botUsername?,
   topics? }, raw: object }>`:
   - Per-project `.chats.json5`: missing → no entry (no binding);
     unparseable/no telegram block → no binding + local UI warning (once
     per session per project); telegram.groupId missing → no binding +
     warning.
   - Centralized input: when the designated home project (companion
     change `2026-12-01-add-home-project`) contains `.chats-parent.json5`
     (schema v4 `kind: "parent"`), its `projects[]` entries merge into
     the map as gap-filling input — own-file bindings always win; a
     malformed parent file is ignored with a once-per-session warning.
2. Status output (`/project` no args): projects with bindings get a `💬`
   marker; Telegram surface additionally shows `→ <groupName or id>`
   (and topic count when topics exist) next to the marker.
3. Switch (`/project <name>`): when the invocation is Telegram-originated
   (existing origin flag), compare the flag's source chat id against the
   target project's `telegram.groupId`; mismatch → soft warning appended
   to the switch announcement (switch proceeds regardless).
4. Membership writer: after discovery (status) and after a successful
   switch, for the active/managed project without a binding file, write:
   ```json5
   {
     $schema: "https://stefkoch.de/chats.schema.json",
     project: "<name>",
     telegram: {
       botUsername: "<bot from config>",
       groupId: <allowedUserId from config>,
       groupName: "pi-agent (project: <name>)"
     }
   }
   ```
   (Telegram block only, minimal, membership marker; the owning private
   chat id doubles as the identity anchor for single-chat mode. No
   `topics` key: plain group semantics.)

## Risks and mitigations

- **Schema drift**: writer emits only schema-v3-valid keys; the `$schema`
  URL keeps external validation possible. Reader is tolerant (unknown
  keys allowed by schema).
- **Centralized file is input only**: `.chats-parent.json5` (owned by
  the home-project change) merges as gap-filling input; the switcher
  never writes it, and per-project files always take precedence.
- **Writing into user repos**: mitigated by (a) write only when the file
  is absent, (b) only for managed projects, (c) local-UI announcement,
  (d) Telegram-only minimal block. A future `writeChats: false` opt-out
  config key is noted but not implemented in this change.
- **JSON5 without dependency**: groupId-only regex fallback keeps the
  read path alive even if the dependency is unresolvable; the write path
  emits plain JSON5-compatible syntax (no trailing commas, quoted keys)
  so the output is also valid JSON.

## Test seam

All filesystem and Telegram-config access goes through the existing
injectable-path pattern (`telegramPaths`-style); new seam:
`chatsBindings` module-level map + `setChatsBindingReader` override for
tests, mirroring `setBotApiWarningSender`.
