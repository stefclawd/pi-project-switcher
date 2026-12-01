# Tasks: add-home-project

## 1. Config

- [ ] 1.1 Extend `loadConfig` with optional `homeProject` (settings file
      precedence as for baseDir; env var `PI_PROJECT_SWITCHER_HOME`
      considered — decide during implementation).
- [ ] 1.2 Validate on load: unknown/missing home project → ignore with a
      once-per-session local UI warning.
- [ ] 1.3 Tests: valid, invalid, absent key; precedence.

## 2. Designation command (/project-set-home)

- [ ] 2.1 Register the command; argless surface-adaptive selection
      (TUI dialog / Telegram buttons queueing `/project-set-home
      <name>`, plus a "Create new home project" option).
- [ ] 2.2 Named designation: write `homeProject` atomically (failed
      write preserves previous); confirmation announces.
- [ ] 2.3 New-project path: creation per unknown-project safety rules;
      seed three scaffold files — minimal AGENTS.md, SETUP.md (aihero
      setup prompt), .chats-parent.json5 pre-populated from known chat
      setups (child files merged + managed projects gap-filled, schema
      v4); never overwrite existing scaffold files; never auto-run the
      setup workflow (offer button instead).
- [ ] 2.4 `/project-set-home none` clears; re-designation replaces
      atomically.
- [ ] 2.5 Tests: selection surfaces (incl. create option),
      designation, replacement, clear, failed-write rollback, seed
      rules (three files, skip existing, no auto-run).

## 3. Status output

- [ ] 3.1 Mark home project `🏠` on all surfaces; Telegram: list home
      first (after active marker when distinct); combined markers with
      chat binding (`💬`, from the chats change).
- [ ] 3.2 Tests: home listed/marked on TUI, RPC, Telegram; active +
      home combined marker.

## 4. Context injection

- [ ] 4.1 When active project is home, append the "Home Repo" section to
      the injected system prompt.
- [ ] 4.2 Tests: section present when active = home; absent otherwise.

## 5. Pointer surfacing (informational)

- [ ] 5.1 Implement `parseHomePointers(markdown)` (heading + list item
      parsing, cap 12, pure function).
- [ ] 5.2 On Telegram status: append compact "Pointers (informational)"
      block when the home project's AGENTS.md has an Other Repos
      section.
- [ ] 5.3 Tests: pointers parsed, capped, never creating projects;
      missing AGENTS.md → no block.

## 6. Centralized bindings input (.chats-parent.json5)

- [ ] 6.1 Reader: when the home project contains `.chats-parent.json5`
      (JSON5, schema v4 `kind: "parent"`), parse and expose its
      `projects[]` entries as parent-sourced bindings.
- [ ] 6.2 Merge into the chats-discovery binding map as gap-filling
      input (own `.chats.json5` wins; malformed parent file → warning,
      ignored).
- [ ] 6.3 Tests: parent-only binding applies to project without own
      file; own file wins; malformed parent ignored with warning; empty
      projects[] harmless.

## 7. OpenSpec housekeeping

- [ ] 7.1 Ensure chats-discovery change and this change compose cleanly
      (markers, guard, writer unaffected by home designation; parent
      bindings merge as gap-filling input only).
