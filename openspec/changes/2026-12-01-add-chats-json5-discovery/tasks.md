# Tasks: add-chats-json5-discovery

## 1. Binding reader

- [ ] 1.1 Add `readChatBindings(baseDir, projects)` returning
      `Map<project, { telegram?, raw }>`; missing file → no entry;
      unparseable → warning once per session; telegram.groupId missing →
      no binding + warning.
- [ ] 1.2 Add JSON5 parsing (dependency or tolerant fallback that
      extracts the telegram block and groupId robustly).
- [ ] 1.3 Test seam: module-level reader override (mirroring
      `setBotApiWarningSender`); injectable paths.
- [ ] 1.4 Centralized input: parse the home project's
      `.chats-parent.json5` (schema v4 `kind: "parent"`) when present
      and merge its `projects[]` entries as gap-filling input (own file
      wins; malformed parent → once-per-session warning, ignored).
- [ ] 1.5 Tests: parent entry applies to project without own file; own
      file wins; malformed parent ignored; empty projects[] harmless.

## 2. Discovery + display

- [ ] 2.1 Enrich discovery result with bindings; expose to status and
      switch paths.
- [ ] 2.2 Status output: `💬` marker for chat-bound projects on all
      surfaces; Telegram surface additionally shows the bound group
      identity and topic count.
- [ ] 2.3 Tests: binding present, absent, malformed; marker rendering on
      TUI/RPC and Telegram surfaces.

## 3. Membership writer

- [ ] 3.1 Implement `ensureChatsFile(project)`: write minimal
      Telegram-only v3 file (botUsername, groupId = allowedUserId,
      groupName "pi-agent (project: <name>)", $schema URL, project key)
      when the project is switcher-managed and the file is absent.
- [ ] 3.2 Trigger on discovery (active project) and after a successful
      switch; announce writes via local UI once per project per session.
- [ ] 3.3 Tests: writes only when absent; never overwrites; skips when
      bot config missing; output validates against schema v3 (parse +
      ajv-style structural check); announced.

## 4. Soft guard

- [ ] 4.1 On Telegram-originated `/project <name>`: compare source chat
      id with target's telegram.groupId; mismatch → append soft warning
      to the switch/confirmation announcement (switch proceeds).
- [ ] 4.2 Tests: matching chat no warning; foreign chat warns; binding
      absent → no guard.
