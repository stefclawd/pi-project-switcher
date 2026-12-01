# project-switching Specification (Delta)

## ADDED Requirements

### Requirement: Chat Binding Discovery

The extension SHALL read each discovered project's `.chats.json5` (repo
root under the base directory, JSON5 format, schema
https://stefkoch.de/chats.schema.json) and interpret only its `telegram`
block (`groupId` required; `groupName`, `botUsername`, `topics` optional;
`topics` present = forum/supergroup, absent = plain group). Chat bindings
SHALL be treated as decentralized input enriching the extension's own
project set — never as a source of truth that replaces discovery. Other
binding blocks (matrix, slack, discord, teams, irc) SHALL be ignored and
preserved verbatim on any write.

#### Scenario: Project with a valid telegram binding

- **WHEN** a project under the base directory has a `.chats.json5` whose
  `telegram.groupId` parses
- **THEN** the project is enriched with that binding for status display
  and guard evaluation
- **AND** other blocks in the file are ignored

#### Scenario: Project without a binding file

- **WHEN** a project under the base directory has no `.chats.json5`
- **THEN** the project is listed and switchable exactly as before
- **AND** no binding is associated with it until the membership writer
  creates one (per the Membership Binding Writer requirement)

#### Scenario: Malformed binding file

- **WHEN** a project's `.chats.json5` exists but cannot be parsed, or
  lacks a usable `telegram` block
- **THEN** discovery, switching, and the Telegram flow are unaffected
  (the project behaves as unbound)
- **AND** a warning is reported to the local UI once per session per
  project

#### Scenario: Centralized parent file fills a gap

- **WHEN** the home project's `.chats-parent.json5` (schema v4
  `kind: "parent"`) carries an entry for project `beta` with a Telegram
  block, and beta has no own `.chats.json5`
- **THEN** beta is enriched with the parent entry's binding

#### Scenario: Own file wins over the centralized parent entry

- **WHEN** project `beta` has both its own `.chats.json5` and an entry
  in `.chats-parent.json5`
- **THEN** beta's binding comes from its own file
- **AND** the parent entry is ignored for beta

### Requirement: Chat Binding Display

`/project` status output SHALL mark projects that carry a Telegram chat
binding with a `💬` marker on every surface. On the Telegram surface the
status output SHALL additionally show the bound chat identity (group
name when present, otherwise the numeric group id) and, for forum
groups, the number of declared topics next to the marker.

#### Scenario: Telegram surface shows chat identity

- **WHEN** `/project` is dispatched from the Telegram bridge and a
  project carries a Telegram binding with `groupName` "floop" and 2
  topics
- **THEN** the status reply marks that project with `💬` and shows
  `floop` (or the groupId when groupName is absent) and `2 topics`

#### Scenario: Non-Telegram surfaces show the marker only

- **WHEN** `/project` is invoked on a native TUI or other non-Telegram
  surface and a project carries a Telegram binding
- **THEN** the project is marked with `💬` without chat identity details

### Requirement: Membership Binding Writer

The extension SHALL write a minimal `.chats.json5` (Telegram block only)
into a switcher-managed project that has no such file, expressing
membership in the switcher's project set. "Switcher-managed" means the
project is currently active or has an entry in the session map. The
written file SHALL reference the schema (`$schema:
https://stefkoch.de/chats.schema.json`), carry the `project` name, and a
`telegram` block populated from the bot configuration
(`~/.pi/agent/telegram.json`: `botUsername`, `allowedUserId` as groupId,
group name `pi-agent (project: <name>)`). The writer SHALL never
overwrite an existing `.chats.json5` and SHALL never write when the bot
configuration is unavailable. Writes SHALL be announced once per project
per session via the local UI.

#### Scenario: Managed project without a binding file

- **WHEN** the active project (or a project with a session map entry)
  has no `.chats.json5` and the bot configuration is available
- **THEN** a minimal Telegram-only `.chats.json5` is created in the
  project root
- **AND** the write is announced once via the local UI

#### Scenario: Existing binding file is never touched

- **WHEN** a managed project already has a `.chats.json5` (any content)
- **THEN** the file is left unchanged

#### Scenario: Bot configuration unavailable

- **WHEN** `~/.pi/agent/telegram.json` is missing or carries no usable
  bot identity
- **THEN** no binding file is written for any project

### Requirement: Chat Guard For Switch (Soft)

When `/project <name>` is dispatched from the Telegram bridge and the
target project carries a Telegram binding whose `groupId` differs from
the originating Telegram chat, the switch SHALL proceed but the switch
confirmation SHALL include a soft warning that the requesting chat is
not the chat bound to that project. When the target project has no
binding, or the ids match, no warning is produced.

#### Scenario: Switch from an unbound chat

- **WHEN** `/project beta` is dispatched from Telegram chat A and beta's
  binding declares chat B
- **THEN** the switch executes normally
- **AND** the confirmation includes a warning that chat A is not beta's
  bound chat

#### Scenario: Switch from the bound chat

- **WHEN** `/project beta` is dispatched from the chat bound to beta
- **THEN** no chat-mismatch warning is produced
