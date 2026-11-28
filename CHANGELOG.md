# Changelog

## 0.9.2 - 2026-11-28

- **pi host version requirement**: pi-project-switcher now declares `peerDependencies: { "@earendil-works/pi-coding-agent": ">=0.74.0" }` and enforces it at runtime. On an older pi the extension refuses to register `/project` and reports the version conflict (extension version, required minimum, found host version) instead of crashing mid-switch on missing `withSession` semantics. When the host version cannot be determined the extension loads normally (fail-open). The minimum covers the `@earendil-works` package scope (pi 0.74.0), the `ctx.switchSession()` `withSession` replacement callback (pi 0.69.0), and `SessionManager.open(path).appendCustomEntry()` (pi 0.31.0).

## 0.9.1 - 2026-11-28

- **Telegram transport handoff fixed for pi-telegram >= 0.52.0**: the ownership and re-arm probes now read the current lock format — `~/.pi/agent/tmp/pi-telegram/state.json` under `profiles.<profile>.transport` (pid + cwd; the section exists only while connected, so presence is freshness; no heartbeat is written — liveness is proven over the bus) and `profiles.<profile>.runtime.pollingActive` — with the legacy `~/.pi/agent/tmp/telegram/` (`owners.json` + `state.json`) kept as a fallback. Previously the probes consulted only the legacy paths, which current pi-telegram no longer writes, so the transport handoff never ran: a Telegram `/project` switch silently dropped the confirmation reply (the transport stood down on session replacement and could not re-acquire across the restored session's cwd) and the bridge stayed down until the next pi restart.
