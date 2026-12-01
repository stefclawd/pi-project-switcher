# project-switching Specification (Delta)

## ADDED Requirements

### Requirement: Explicit Home Project Designation

The extension SHALL support one designated home project, configured via
the optional `homeProject` key in the extension settings file
(`~/.pi/agent/project-switcher.json`) and managed through a
`/project-set-home` command. The designated project MUST exist under the
base directory; an invalid or missing designation SHALL be ignored with
a local UI warning (once per session). Absence of the key SHALL leave
all behavior unchanged. Home designation SHALL NOT change switch
semantics: switching to or from the home project follows the identical
flow (session restore, confirmation, re-arm) as any other project.

#### Scenario: Valid designation

- **WHEN** the settings file sets `homeProject` to an existing project
- **THEN** that project is treated as home for display and context
  injection purposes

#### Scenario: Invalid designation

- **WHEN** `homeProject` names a project that does not exist under the
  base directory (or is not set to a string)
- **THEN** the designation is ignored
- **AND** a warning is reported to the local UI once per session
- **AND** all behavior matches the no-home case

### Requirement: Home Designation Command

A `/project-set-home` command SHALL establish, replace, or clear the
home designation by writing the `homeProject` key to the extension
settings file. Without arguments it SHALL offer a surface-adaptive
selection over the known projects (selection dialog on native TUI,
prompt buttons queuing `/project-set-home <name>` on Telegram),
including a "Create new home project" option. With a name that exists
under the base directory, the designation SHALL be written and
confirmed. With a name that does not exist, creation SHALL be offered
per the existing unknown-project safety rules (dialog on dialog-capable
surfaces, `!` opt-in otherwise); on confirmed creation the project SHALL
be seeded with exactly three scaffold files: a minimal `AGENTS.md`
skeleton (no pointer inventory), a `SETUP.md` carrying the Home Repo
setup prompt, and a `.chats-parent.json5` (schema v4 `kind: "parent"`)
pre-populated with the chat bindings known to the extension — entries
merged from child projects' own `.chats.json5` files, gap-filled from
the membership-writer shape for managed projects without their own
file. Existing scaffold files SHALL never be overwritten by the seed
(existing file → skipped, the remaining files are still written).
The setup workflow itself SHALL never be started autonomously by the
extension; running it is the user's choice after switching into the new
home project (the confirmation MAY offer a prompt button queuing "Read
SETUP.md and follow its instructions.").
`/project-set-home none` SHALL clear the designation. Re-designation to
a different project SHALL atomically replace the previous one; a failed
config write SHALL leave the previous designation intact.

#### Scenario: Selection when invoked without arguments

- **WHEN** `/project-set-home` is invoked with no arguments on a
  dialog-capable surface
- **THEN** a selection dialog lists the known projects
- **AND** confirming a choice executes the same designation flow as
  `/project-set-home <name>`
- **AND** dismissing the dialog changes nothing

#### Scenario: Telegram selection shows buttons

- **WHEN** `/project-set-home` is invoked without arguments from the
  Telegram bridge
- **THEN** a follow-up turn replies with one prompt button per known
  project, each queuing exactly `/project-set-home <name>`, plus one
  "Create new home project" button
- **AND** the current home project (when designated) is marked in the
  list

#### Scenario: Designate an existing project

- **WHEN** `/project-set-home beta` is invoked and beta exists under
  the base directory
- **THEN** `homeProject` is set to beta in the settings file
- **AND** the confirmation names beta as the new home project
- **AND** the 🏠 marker appears in subsequent status output

#### Scenario: Create and seed when missing

- **WHEN** `/project-set-home home` (or `home!`) names a project that
  does not exist and the user confirms creation
- **THEN** the folder is created and designated as home
- **AND** exactly three scaffold files are written: minimal
  `AGENTS.md`, `SETUP.md` (the setup prompt), and `.chats-parent.json5`
  pre-populated from the known chat setups (own child files merged,
  managed projects gap-filled)
- **AND** the setup prompt workflow is never run by the extension
  itself

#### Scenario: Never overwrite existing scaffold files

- **WHEN** seeding runs for a project that already has an `AGENTS.md`
  or a `.chats-parent.json5`
- **THEN** the existing files are left unchanged
- **AND** the remaining scaffold files are still written

#### Scenario: Clear the designation

- **WHEN** `/project-set-home none` is invoked and a home project is
  designated
- **THEN** the `homeProject` key is removed from the settings file
- **AND** no home marker or home context injection occurs afterwards

#### Scenario: Failed write preserves the previous designation

- **WHEN** writing the settings file fails during re-designation or
  clearing
- **THEN** the previous designation remains in effect
- **AND** the failure is reported via the local UI

### Requirement: Home-Aware Status Output

`/project` status output SHALL mark the designated home project with a
`🏠` marker on every surface, in addition to the chat-binding marker and
the active-project marker. On the Telegram surface, the home project
SHALL be listed first (immediately after the active project entry when
they differ). Markers SHALL compose: a project can be simultaneously
active, home, and chat-bound.

#### Scenario: Home marker on all surfaces

- **WHEN** a home project is designated and `/project` is invoked on any
  surface
- **THEN** the home project is marked with `🏠` in the output

#### Scenario: Home listed first on Telegram

- **WHEN** `/project` is dispatched from the Telegram bridge and the
  active project is not the home project
- **THEN** the home project appears immediately after the active
  project in the list

#### Scenario: Markers compose

- **WHEN** the home project is also the active project and carries a
  chat binding
- **THEN** its list entry shows active, home, and binding markers
  together

### Requirement: Home Context Injection

When the active project is the designated home project, the
`before_agent_start` system-prompt injection SHALL include a "Home Repo"
section stating the home role (shared skills, steering files, navigation
pointers to other projects) and that cross-repo work should be planned
from this session. When the active project is not home, no home section
SHALL be injected.

#### Scenario: Active project is home

- **WHEN** the active project equals the designated home project
- **THEN** the injected system prompt contains the "Home Repo" section

#### Scenario: Active project is not home

- **WHEN** a non-home project is active
- **THEN** no "Home Repo" section is injected

### Requirement: Home Pointers Surfaced Informationally

On the Telegram surface, when the home project contains an AGENTS.md
(or equivalent steering file) with an "Other Repos" section, `/project`
status output SHALL append a compact "Pointers (informational)" block
naming the referenced projects and their paths, capped at 12 entries.
Pointer content SHALL be display-only: pointers SHALL NOT create
projects, SHALL NOT trigger switches, and SHALL NOT execute any action.

#### Scenario: Pointers shown on Telegram

- **WHEN** `/project` is dispatched from the Telegram bridge and the
  home project's AGENTS.md has an "Other Repos" section with 3 pointers
- **THEN** the status reply ends with a "Pointers (informational)" block
  listing the 3 entries (name and path)
- **AND** no project creation or switching occurs

#### Scenario: No pointers section

- **WHEN** the home project has no AGENTS.md or the AGENTS.md lacks the
  section
- **THEN** no pointer block is appended

#### Scenario: Non-Telegram surfaces unchanged

- **WHEN** `/project` is invoked on a native TUI or other non-Telegram
  surface
- **THEN** the pointer block is not shown (display remains the plain
  list with home/binding/active markers)

### Requirement: Centralized Chat Bindings As Optional Input

When the home project contains a `.chats-parent.json5` file (JSON5,
https://stefkoch.de/chats.schema.json version 4, `kind: "parent"`), its
`projects[]` array SHALL feed the chat-binding discovery as an
additional, gap-filling input: a project with no own `.chats.json5`
SHALL be enriched with the parent entry's binding; a project with its
own `.chats.json5` SHALL keep it (child wins). The centralized file
SHALL serve only as input for the discovery owned by the chat-binding
change — it SHALL NOT be treated as the project-list source of truth,
SHALL NOT be written by the switcher, and its absence SHALL leave all
behavior unchanged. A malformed centralized file SHALL be ignored with
a local UI warning once per session.

#### Scenario: Parent entry fills a gap

- **WHEN** the home project's `.chats-parent.json5` carries an entry
  for project `beta` (Telegram block present) and beta has no own
  `.chats.json5`
- **THEN** beta is enriched with the parent entry's binding for display
  and guard purposes

#### Scenario: Child file wins over parent entry

- **WHEN** project `beta` has both its own `.chats.json5` and an entry
  in the home project's `.chats-parent.json5`
- **THEN** beta's binding comes from its own file
- **AND** the parent entry is ignored for beta

#### Scenario: Centralized file is malformed

- **WHEN** the home project's `.chats-parent.json5` exists but cannot
  be parsed or lacks the `kind: "parent"` discriminator
- **THEN** it is ignored entirely
- **AND** a warning is reported to the local UI once per session
- **AND** per-project `.chats.json5` bindings remain fully functional
