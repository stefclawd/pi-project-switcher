# Proposal: add-chats-json5-discovery

## Why

pi-project-switcher discovers projects only as direct subdirectories of the
base directory. Projects also describe their chat bindings in a
`.chats.json5` file in the repo root (schema v3, served at
https://stefkoch.de/chats.schema.json — already in use in floop and
stefkoch.de). Today the switcher ignores that file entirely: there is no
decentralized input that marks a project as chat-bound, no visibility of
which project a Telegram group/topic belongs to, and nothing expresses
membership in the switcher's project set toward chat tooling.

The extension keeps owning its own project list (dynamic base-dir
discovery, session map). `.chats.json5` is **decentralized input read at
discovery time, not a source of truth the extension defers to**:

- A project with an existing, valid `.chats.json5` is enriched with its
  Telegram chat binding (display, guards, future routing).
- A project managed by the switcher (active now, or with a mapped session)
  that has **no** `.chats.json5` gets one **written by the extension**
  (Telegram block only, schema v3, `$schema` URL reference), expressing
  "this project is part of pi-project-switcher".

This change is the discovery phase only. It does not consume the bindings
for routing or enforce chat guards — those are follow-up changes. The
Telegram block is the only block acted upon (user decision 2026-12-01:
"yes telegram part only").

**Centralized variant (schema v4)**: the home repo may optionally carry a
`.chats-parent.json5` (schema v4 `kind: "parent"`) whose `projects[]`
array carries every child project's binding (see the companion change
`2026-12-01-add-home-project`, which owns that file). That file feeds
THIS change's discovery as an additional gap-filling input: a project
without its own `.chats.json5` gets the parent entry's Telegram binding;
a project with its own file always keeps it (child wins). The centralized
file is input only — never the project-list source of truth, never
written by the switcher.

## What Changes

1. **Discovery enrichment**: project discovery reads
   `<baseDir>/<name>/.chats.json5` (JSON5-parsed, schema-v3-compatible)
   and surfaces a per-project chat binding in the discovered project set.
2. **Surface-adaptive display**: `/project` (all surfaces) marks
   chat-bound projects (💬). On Telegram, chat-bound projects show their
   bound group/topic identity in the status output.
3. **Membership writer**: on discovery (and on switch to the project), a
   switcher-managed project without `.chats.json5` receives a
   minimal v3 file with a Telegram block populated from the bot
   configuration (`~/.pi/agent/telegram.json`: botUsername,
   allowedUserId as the owning private chat id). Never overwrites an
   existing file; never writes when the bot configuration is missing.
4. **Soft guard**: `/project <name>` invoked from a Telegram chat whose
   binding does not match the Telegram-originating chat id warns (soft
   warning, switch proceeds) that the chat is not bound to that project.
   No routing, no auto-switch — informational only in this change.

## Scope guardrails

- Read path: only the `telegram` block (groupId, groupName, botUsername,
  topics) is interpreted. Other blocks (matrix, slack, irc, discord,
  teams) are preserved verbatim on write and ignored on read.
- The writer creates only the minimal Telegram block; it never touches
  keys it did not write.
- Malformed/unparseable `.chats.json5` never breaks discovery, switching,
  or the Telegram flow: the project degrades to "no binding" with a local
  UI warning only.

## Out of scope (explicit)

- Consuming bindings for inbound routing (which project an inbound
  Telegram message should activate) — future change.
- Auto-switching based on chat origin — future change.
- Non-Telegram bindings (matrix, slack, discord, teams, irc) — read as
  opaque, never acted upon.
- Owning or writing `.chats-parent.json5` — the centralized form lives
  in the home repo and is owned by the companion change
  (`2026-12-01-add-home-project`); this change only consumes its
  `projects[]` entries as gap-filling discovery input.
