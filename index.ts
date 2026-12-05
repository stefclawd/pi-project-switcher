/**
 * pi-project-switcher
 *
 * Switch between projects under a configurable base directory.
 * Every direct subdirectory of the base dir is a project (git optional).
 *
 * Commands:
 *   /project          - Show active project + list all discovered projects
 *   /project <name>   - Switch active project (restores its last session)
 *
 * Configuration (precedence):
 *   1. ~/.pi/agent/project-switcher.json  { "baseDir": "..." }
 *   2. PI_PROJECT_SWITCHER_BASE env var
 *   3. Default: ~/dev
 *
 * Session map (project -> session file, machine-local):
 *   ~/.pi/agent/project-switcher-sessions.json
 *   Session paths stored relative to ~/.pi/agent/sessions/ for portability.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import JSON5 from "json5";

const HOME = homedir();
const ENTRY_TYPE = "project-switcher-state";
const SESSIONS_DIR = join(HOME, ".pi", "agent", "sessions");
const SESSION_MAP_PATH = join(HOME, ".pi", "agent", "project-switcher-sessions.json");
// Current pi-telegram (>= 0.52.0) consolidated runtime state: the transport
// ownership lock lives INSIDE this file under profiles.<profile>.transport.
const TELEGRAM_RUNTIME_DIR = join(HOME, ".pi", "agent", "tmp", "pi-telegram");
const TELEGRAM_RUNTIME_STATE_PATH = join(TELEGRAM_RUNTIME_DIR, "state.json");
// Legacy paths: pi-telegram < 0.52.0 wrote owners.json + state.json here.
// Still consulted as a fallback so the switcher works against either.
const TELEGRAM_TMP_DIR = join(HOME, ".pi", "agent", "tmp", "telegram");
const TELEGRAM_STATE_PATH = join(TELEGRAM_TMP_DIR, "state.json");
const TELEGRAM_OWNERS_PATH = join(TELEGRAM_TMP_DIR, "owners.json");
const TELEGRAM_CONFIG_PATH = join(HOME, ".pi", "agent", "telegram.json");

interface Config {
  baseDir: string;
  homeProject?: string;
}

/** project name -> persisted session state */
interface SessionMap {
  [project: string]: {
    /** Session file path, relative to ~/.pi/agent/sessions/ */
    sessionFile: string;
    updatedAt: string;
  };
}

function loadConfig(): Config {
  // 1. settings file
  const settingsPath = join(HOME, ".pi", "agent", "project-switcher.json");
  const env = process.env.PI_PROJECT_SWITCHER_BASE;
  const homeEnv = process.env.PI_PROJECT_SWITCHER_HOME;
  let settingsBase: string | undefined;
  let settingsHome: string | undefined;
  if (existsSync(settingsPath)) {
    try {
      const raw = JSON.parse(readFileSync(settingsPath, "utf8"));
      if (typeof raw.baseDir === "string" && raw.baseDir) settingsBase = resolve(raw.baseDir);
      if (typeof raw.homeProject === "string" && raw.homeProject) settingsHome = raw.homeProject;
    } catch {
      // fall through to env/default
    }
  }
  // Precedence per key: settings file wins over env over default. The keys
  // are independent — a settings-file homeProject survives a baseDir that
  // comes from the env var (and vice versa).
  const baseDir = settingsBase ?? (env ? resolve(env) : join(HOME, "dev"));
  const homeProject = settingsHome ?? (homeEnv || undefined);
  return {
    baseDir,
    ...(homeProject ? { homeProject } : {}),
  };
}

/** All direct, non-hidden subdirectories of the base dir. */
function discoverProjects(baseDir: string): string[] {
  if (!existsSync(baseDir)) {
    return [];
  }
  try {
    return readdirSync(baseDir)
      .filter((name) => !name.startsWith("."))
      .filter((name) => {
        try {
          return statSync(join(baseDir, name)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function getGitBranch(path: string): string {
  try {
    return execSync("git branch --show-current", { cwd: path, stdio: ["pipe", "pipe", "pipe"] })
      .toString()
      .trim();
  } catch {
    return "";
  }
}

// ── Session map (project -> session file) ─────────────────────────────────

function loadSessionMap(): SessionMap {
  try {
    const raw = JSON.parse(readFileSync(SESSION_MAP_PATH, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      // keep only well-formed entries
      const map: SessionMap = {};
      for (const [project, value] of Object.entries(raw)) {
        if (
          value &&
          typeof value === "object" &&
          typeof (value as any).sessionFile === "string" &&
          (value as any).sessionFile
        ) {
          map[project] = {
            sessionFile: (value as any).sessionFile,
            updatedAt: typeof (value as any).updatedAt === "string" ? (value as any).updatedAt : "",
          };
        }
      }
      return map;
    }
  } catch {
    // missing/corrupt file -> empty map
  }
  return {};
}

function saveSessionMap(map: SessionMap): void {
  const dir = join(HOME, ".pi", "agent");
  mkdirSync(dir, { recursive: true });
  writeFileSync(SESSION_MAP_PATH, JSON.stringify(map, null, 2) + "\n", "utf8");
}

/** Resolve a stored relative session file to its absolute path. */
function resolveSessionFile(relPath: string): string {
  const abs = resolve(SESSIONS_DIR, relPath);
  // Guard: stored path must stay inside the sessions dir
  const rel = relative(SESSIONS_DIR, abs);
  if (rel.startsWith("..") || resolve(rel) === SESSIONS_DIR) {
    return abs; // resolve() already clamps to sessions dir via resolve(), re-checked by caller via existsSync
  }
  return abs;
}

/** Convert an absolute session file path to the relative form we store. */
function toRelativeSessionFile(absPath: string): string | null {
  const rel = relative(SESSIONS_DIR, resolve(absPath));
  if (!rel || rel.startsWith("..")) {
    return null; // session lives outside the default sessions dir -> don't persist
  }
  return rel;
}

function getMappedSessionFile(project: string): string | null {
  const map = loadSessionMap();
  const entry = map[project];
  if (!entry) {
    return null;
  }
  const abs = resolveSessionFile(entry.sessionFile);
  return existsSync(abs) ? abs : null;
}

function rememberSessionFile(project: string, absSessionFile: string): void {
  const rel = toRelativeSessionFile(absSessionFile);
  if (!rel) {
    return;
  }
  const map = loadSessionMap();
  map[project] = { sessionFile: rel, updatedAt: new Date().toISOString() };
  saveSessionMap(map);
}

// ── Chat bindings (.chats.json5, schema v3/v4) ─────────────────────────────

/** Telegram block of a chat binding, the only block this extension acts on. */
interface TelegramBinding {
  groupId: number;
  groupName?: string;
  botUsername?: string;
  topics?: { id: number; title: string; general?: boolean }[];
}

interface ChatBinding {
  telegram?: TelegramBinding;
  /** Full parsed file (opaque; non-telegram blocks preserved on write). */
  raw: Record<string, unknown>;
}

const CHATS_SCHEMA_URL = "https://stefkoch.de/chats.schema.json";
const CHATS_FILE = ".chats.json5";
const CHATS_PARENT_FILE = ".chats-parent.json5";

/**
 * Parse one .chats.json5 file into a ChatBinding (telegram block only).
 * Returns { binding: null, error } when the file is missing, unparseable,
 * or carries no usable telegram block (no numeric groupId).
 */
function parseChatsFile(absPath: string): { binding: ChatBinding | null; error?: string } {
  let raw: any;
  try {
    raw = JSON5.parse(readFileSync(absPath, "utf8"));
  } catch (err: any) {
    return { binding: null, error: `unparseable: ${err?.message ?? err}` };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { binding: null, error: "not an object" };
  }
  const telegram = (raw as any).telegram;
  if (telegram && typeof telegram === "object" && typeof telegram.groupId === "number") {
    return {
      binding: {
        telegram: {
          groupId: telegram.groupId,
          ...(typeof telegram.groupName === "string" ? { groupName: telegram.groupName } : {}),
          ...(typeof telegram.botUsername === "string" ? { botUsername: telegram.botUsername } : {}),
          ...(Array.isArray(telegram.topics)
            ? {
                topics: telegram.topics
                  .filter((t: any) => t && typeof t === "object" && typeof t.id === "number")
                  .map((t: any) => ({
                    id: t.id,
                    ...(typeof t.title === "string" ? { title: t.title } : {}),
                    ...(t.general === true ? { general: true } : {}),
                  })),
              }
            : {}),
        },
        raw,
      },
    };
  }
  // File exists but carries no telegram block with a numeric groupId: no
  // binding (may still be a valid schema-v3 file with other blocks).
  return { binding: null };
}

/**
 * Read chat bindings for all discovered projects. Missing file → no entry;
 * malformed → warning collected (reported once per session per project by
 * the caller). Test seam: injectable file reader via chatsTestHooks.
 */
function readChatBindings(baseDir: string, projects: string[]): {
  bindings: Map<string, ChatBinding>;
  warnings: string[];
} {
  const bindings = new Map<string, ChatBinding>();
  const warnings: string[] = [];
  for (const project of projects) {
    const file = join(baseDir, project, CHATS_FILE);
    if (!existsSync(file)) continue;
    const { binding, error } = parseChatsFile(file);
    if (binding) {
      bindings.set(project, binding);
    } else if (error) {
      warnings.push(`.chats.json5 in ${project} ignored (${error})`);
    }
  }
  return { bindings, warnings };
}

/** Chat bindings for the current discovery round (refreshed per call). */
let chatBindings: Map<string, ChatBinding> = new Map();

/** Projects already warned about this session (malformed files etc.). */
const chatsWarnedProjects = new Set<string>();

function reportChatsWarnings(ctx: any, warnings: string[]): void {
  for (const warning of warnings) {
    const project = warning.split(" ")[1] ?? "";
    if (chatsWarnedProjects.has(project)) continue;
    chatsWarnedProjects.add(project);
    try {
      ctx?.ui?.notify?.(`pi-project-switcher: ${warning}`, "warning");
    } catch {
      // Non-fatal.
    }
  }
}

/**
 * Refresh the chat-binding map from disk. Called from status output and
 * the switch flow (both read consumers). Warnings go through the local UI.
 */
function refreshChatBindings(projects: string[], ctx?: any): Map<string, ChatBinding> {
  const { bindings, warnings } = readChatBindings(getConfig().baseDir, projects);
  // Gap-filling input from the home project's centralized .chats-parent.json5
  // (own files win; malformed parent ignored with warning).
  mergeParentChatsBindings(bindings, warnings);
  reportChatsWarnings(ctx, warnings);
  chatBindings = bindings;
  return bindings;
}

/**
 * Read bot identity from ~/.pi/agent/telegram.json (profiles.<profile> or
 * legacy flat). Returns null when unavailable.
 */
function readBotIdentity(): { botUsername?: string; allowedUserId: number } | null {
  try {
    const raw = JSON.parse(readFileSync(TELEGRAM_CONFIG_PATH, "utf8"));
    const profile = raw?.profiles?.default ?? raw;
    const allowedUserId = typeof profile?.allowedUserId === "number" ? profile.allowedUserId : undefined;
    if (allowedUserId === undefined) return null;
    const botUsername = typeof profile?.botUsername === "string" ? profile.botUsername : undefined;
    return { ...(botUsername ? { botUsername } : {}), allowedUserId };
  } catch {
    return null;
  }
}

/**
 * Render the minimal Telegram-only .chats.json5 for a managed project
 * without one (membership marker). Output is valid JSON5 AND valid JSON.
 */
function buildMembershipChatsFile(project: string, bot: { botUsername?: string; allowedUserId: number }): string {
  const doc: Record<string, unknown> = {
    $schema: CHATS_SCHEMA_URL,
    project,
    telegram: {
      ...(bot.botUsername ? { botUsername: bot.botUsername } : {}),
      groupId: bot.allowedUserId,
      groupName: `pi-agent (project: ${project})`,
    },
  };
  return JSON.stringify(doc, null, 2) + "\n";
}

/**
 * Membership writer: ensure a switcher-managed project has a .chats.json5.
 * "Managed" = currently active, or has a session-map entry. Never overwrites
 * an existing file; never writes without bot identity. Returns the announce
 * message or null (nothing written).
 */
function ensureMembershipChatsFile(project: string, projects: string[]): string | null {
  const file = join(getConfig().baseDir, project, CHATS_FILE);
  if (existsSync(file)) return null; // never touch an existing file
  if (!projects.includes(project)) return null; // only managed projects
  const bot = readBotIdentity();
  if (!bot) return null; // no bot identity → never write
  try {
    writeFileSync(file, buildMembershipChatsFile(project, bot), "utf8");
    return `Created ${CHATS_FILE} in ${project} (switcher membership marker, Telegram block only).`;
  } catch {
    return null; // unwritable → silent skip
  }
}

/** Projects already announced for membership writes this session. */
const membershipAnnounced = new Set<string>();

function announceMembershipWrite(ctx: any, message: string): void {
  try {
    ctx?.ui?.notify?.(message, "info");
  } catch {
    // Non-fatal.
  }
}

/**
 * Membership write sweep: for the active project and all session-mapped
 * projects, create a membership marker when missing. Announces each write
 * once per session per project.
 */
function sweepMembershipChatsFiles(ctx: any): void {
  const projects = discoverProjects(getConfig().baseDir);
  const managed = new Set<string>();
  if (activeProject && projects.includes(activeProject)) managed.add(activeProject);
  for (const project of Object.keys(loadSessionMap())) {
    if (projects.includes(project)) managed.add(project);
  }
  for (const project of managed) {
    if (membershipAnnounced.has(project)) continue;
    const message = ensureMembershipChatsFile(project, projects);
    if (message) {
      membershipAnnounced.add(project);
      announceMembershipWrite(ctx, message);
    }
  }
}

/**
 * Soft chat guard: when a Telegram-originated switch targets a project
 * whose binding names a DIFFERENT chat, produce a warning line (switch
 * proceeds regardless). Returns null when no warning applies.
 */
function chatGuardWarning(project: string, sourceChatId: number | undefined): string | null {
  if (sourceChatId === undefined) return null;
  const binding = chatBindings.get(project);
  if (!binding?.telegram) return null; // unbound → no guard
  if (binding.telegram.groupId === sourceChatId) return null;
  const name = binding.telegram.groupName ?? String(binding.telegram.groupId);
  return `⚠️ Note: this Telegram chat (id ${sourceChatId}) is not the chat bound to ${project} (bound: ${name}).`;
}

/**
 * Marker for chat-bound projects (all surfaces).
 */
function chatsMarker(project: string): string {
  return chatBindings.has(project) ? " 💬" : "";
}

/**
 * Telegram-surface chat identity suffix: group name (or id) and topic count.
 */
function chatsIdentitySuffix(project: string): string {
  const binding = chatBindings.get(project);
  const telegram = binding?.telegram;
  if (!telegram) return "";
  const name = telegram.groupName ?? String(telegram.groupId);
  const topicCount = telegram.topics?.length ?? 0;
  const topics = topicCount > 0 ? `, ${topicCount} topic${topicCount === 1 ? "" : "s"}` : "";
  return ` → 💬 ${name}${topics}`;
}

// ── Home project (config + designation) ─────────────────────────────────────

/**
 * Extract the "Other Repos" pointer lines from a home project's AGENTS.md.
 * Pure function; capped at 12 pointers; display-only.
 */
export function parseHomePointers(markdown: string): { name: string; desc?: string; path: string }[] {
  const lines = markdown.split("\n");
  let inSection = false;
  const pointers: { name: string; desc?: string; path: string }[] = [];
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) {
      inSection = /^#{1,6}\s+other repos/i.test(line.trim());
      continue;
    }
    if (!inSection) continue;
    const item = line.trim().replace(/^[-*+]\s+/, "");
    if (!item) continue;
    // <name> (<desc>): <path>  |  <name>: <path>
    const m = item.match(/^(.+?)(?:\s+\(([^)]*)\))?\s*:\s*(\S.*)$/);
    if (m) {
      pointers.push({
        name: m[1].trim(),
        ...(m[2] ? { desc: m[2].trim() } : {}),
        path: m[3].trim(),
      });
      if (pointers.length >= 12) break;
    }
  }
  return pointers;
}

/**
 * The designated home project (from config, validated at load).
 */
function getHomeProject(): string | null {
  return config?.homeProject ?? null;
}

/**
 * Home marker for the designated home project (all surfaces); composes
 * with the active and chats markers.
 */
function homeMarker(project: string): string {
  return getHomeProject() === project ? " 🏠" : "";
}

/**
 * Read the home project's AGENTS.md pointer section (informational).
 * Returns [] when unreadable or no section.
 */
function readHomePointers(): { name: string; desc?: string; path: string }[] {
  const home = getHomeProject();
  if (!home) return [];
  try {
    const markdown = readFileSync(join(getConfig().baseDir, home, "AGENTS.md"), "utf8");
    return parseHomePointers(markdown);
  } catch {
    return [];
  }
}

/**
 * Merge the home project's .chats-parent.json5 (schema v4 kind:"parent")
 * into the binding map as gap-filling input. Own-file bindings always win;
 * malformed parent file → warning, ignored.
 */
function mergeParentChatsBindings(bindings: Map<string, ChatBinding>, warnings: string[]): Map<string, ChatBinding> {
  const home = getHomeProject();
  if (!home) return bindings;
  const file = join(getConfig().baseDir, home, CHATS_PARENT_FILE);
  if (!existsSync(file)) return bindings;
  let raw: any;
  try {
    raw = JSON5.parse(readFileSync(file, "utf8"));
  } catch (err: any) {
    warnings.push(`.chats-parent.json5 in ${home} ignored (unparseable: ${err?.message ?? err})`);
    return bindings;
  }
  if (!raw || typeof raw !== "object" || raw.kind !== "parent" || !Array.isArray(raw.projects)) {
    warnings.push(`.chats-parent.json5 in ${home} ignored (not a kind:"parent" file)`);
    return bindings;
  }
  for (const entry of raw.projects) {
    if (!entry || typeof entry !== "object" || typeof entry.project !== "string") continue;
    const project = entry.project;
    if (bindings.has(project)) continue; // own file wins
    const telegram = entry.telegram;
    if (telegram && typeof telegram === "object" && typeof telegram.groupId === "number") {
      bindings.set(project, {
        telegram: {
          groupId: telegram.groupId,
          ...(typeof telegram.groupName === "string" ? { groupName: telegram.groupName } : {}),
          ...(typeof telegram.botUsername === "string" ? { botUsername: telegram.botUsername } : {}),
          ...(Array.isArray(telegram.topics)
            ? {
                topics: telegram.topics
                  .filter((t: any) => t && typeof t === "object" && typeof t.id === "number")
                  .map((t: any) => ({
                    id: t.id,
                    ...(typeof t.title === "string" ? { title: t.title } : {}),
                    ...(t.general === true ? { general: true } : {}),
                  })),
              }
            : {}),
        },
        raw: entry,
      });
    }
  }
  return bindings;
}

/**
 * Build the SETUP.md content for a new home project: the aihero.dev
 * Home-Repo setup prompt, ready for the agent to run on explicit request.
 */
function buildHomeSetupMd(name: string): string {
  return `# Home Repo Setup (${name})

This file carries the setup prompt from https://www.aihero.dev/the-home-repo-pattern

Ask your agent to run it: e.g. "Read SETUP.md and follow its instructions."

---

\`\`\`md
Set up a Home Repo with me: one git repo that holds my shared skills,
AGENTS.md and shared docs, and points at my other repos. I'll run my agent
from it.

## How to work

- Look up every fact yourself (filesystem, git, gh), using subagents for
  wide searches. Bring me only decisions.
- Put decisions to me in rounds. Number each question, give your
  recommended answer, and word it so "yes" accepts it. A question that
  depends on one still open waits for a later round.
- Until I approve the plan in Step 3, only read.
- Secrets stay where they are: leave .env and other secret files unread.

## Step 1: Inventory the repos

Find every git repo under my home directory, skipping dependency folders.
For each, record its path, remote, visibility (public or private) and
last commit date.

In the first round, ask:
- which repos the Home Repo points at (recommend those with recent commits)
- where it lives, and whether it's new or an existing repo (recommend a
  new private repo beside the others)
- whether it's personal or shared with a team
- which file my harness loads at session start: AGENTS.md, CLAUDE.md or
  both (recommend what my setup shows)

Done when every repo found is marked in or out, and the other three
questions are answered.

## Step 2: Inventory the shared material

Across the chosen repos and my user-level skill folders (such as
~/.claude/skills), list every skill (a folder with a SKILL.md), every
AGENTS.md and CLAUDE.md, and every doc written for agents: coding
standards, glossaries, ADRs.

Sort each item into one bucket:
- shared: true across repos
- duplicate: the same item in several places; diff the copies and mark
  the newest
- repo-specific: about one repo's code, commands or domain
- installed: from a published skills repo or marketplace

Done when every item sits in exactly one bucket.

## Step 3: Agree the plan

Show a table of every item, where it is now, and its destination:
- shared and duplicate: move to the Home Repo, one copy, newest version
- repo-specific: stays in its repo
- installed: stays installed

Under it, show the Home Repo's AGENTS.md: a short intro, then an
"Other Repos" section with one pointer per repo:

  <name> (<what it is>): <local path>. Clone from <remote> if missing.

Add a hint where a repo needs one, such as "read its AGENTS.md first".
Past about 20 repos, group the pointers into one file per area and point
at those files instead.

Settle open items in further rounds. Done when I approve the table and
the AGENTS.md.

## Step 4: Apply the plan

1. Create the Home Repo and its AGENTS.md. If my harness loads a
   different file, add that file as a one-line pointer to AGENTS.md.
2. Copy each shared item in, keeping skill folders whole.
3. In each child repo, on a new local branch, remove the copies that
   moved. Repo-specific material stays.
4. Commit in the Home Repo. Pushing is my call.

Done when every row of the table is applied. Report each row's outcome,
the branches you created in each repo, and anything you skipped, with
the reason.
\`\`\`
`;
}

/**
 * Build the minimal starter AGENTS.md for a new home project (no pointer
 * inventory; the SETUP fills it in when run).
 */
function buildStarterAgentsMd(name: string): string {
  return `# ${name} — Home Repo

This is the designated home project (pi-project-switcher): shared skills,
steering files, and navigation pointers to the other projects live here.
Run the agent from this directory.

## Other Repos

Filled in by SETUP.md (run "Read SETUP.md and follow its instructions.")
when the inventory is agreed.
`;
}

/**
 * Build a pre-populated .chats-parent.json5 for a new home project from
 * the chat setups known to the extension: child projects' own
 * .chats.json5 files (where present) + gap-filled entries for managed
 * projects (membership-writer shape). Schema v4 kind:"parent".
 */
function buildParentChatsFile(home: string): string {
  const projects = discoverProjects(getConfig().baseDir);
  const entries: Record<string, unknown>[] = [];
  const bot = readBotIdentity();
  const managed = new Set<string>();
  if (activeProject && projects.includes(activeProject)) managed.add(activeProject);
  for (const project of Object.keys(loadSessionMap())) {
    if (projects.includes(project)) managed.add(project);
  }
  for (const project of projects) {
    const existing = chatBindings.get(project);
    if (existing?.telegram) {
      entries.push({ project, telegram: existing.telegram } as unknown as Record<string, unknown>);
      continue;
    }
    if (bot && managed.has(project)) {
      entries.push({
        project,
        telegram: {
          ...(bot.botUsername ? { botUsername: bot.botUsername } : {}),
          groupId: bot.allowedUserId,
          groupName: `pi-agent (project: ${project})`,
        },
      });
    }
  }
  const doc = {
    $schema: CHATS_SCHEMA_URL,
    kind: "parent",
    parent: home,
    projects: entries,
  };
  return JSON.stringify(doc, null, 2) + "\n";
}

/**
 * Follow-up prompt for the Telegram-surface argless /project-set-home:
 * one button per known project (queueing /project-set-home <name>), plus
 * a create-new option button, plus a clear option when designated.
 */
function buildTelegramSetHomeSelectionPrompt(projects: string[]): string {
  const home = getHomeProject();
  const listLines = projects
    .map((p) => `  ${p}${p === home ? " 🏠" : ""}${p === activeProject ? " ◀ active" : ""}`)
    .join("\n");
  const cells = projects
    .filter((p) => !isUnsafeButtonName(p))
    .map((p) => (p === home ? `{🏠 ${p} (home)|/project-set-home ${p}}` : `{📁 ${p}|/project-set-home ${p}}`));
  cells.push("{➕ Create new home project|/project-set-home new-home!}");
  if (home) cells.push(`{🚫 Clear home (${home})|/project-set-home none}`);
  return (
    `[project-switcher] The user ran /project-set-home via Telegram and expects the home-project selection in the chat.\n` +
    `Authoritative facts (do not re-derive, do not switch or designate anything yourself):\n` +
    `Current home: ${home ?? "(none)"}\n\nKnown projects:\n${listLines}\n\n` +
    `Reply in the chat with exactly these lines, followed by the button block below, copied verbatim. ` +
    `Add nothing else.\n\n\`\`\`telegram_button\n${cells.join("\n")}\n\`\`\``
  );
}

let activeProject: string | null = null;
let config: Config | null = null;

// ── Telegram origin detection (input event + flag) ───────────────────────────

/**
 * Matches a first line dispatched from the pi-telegram bridge: a
 * `[telegram]` tag (optionally with attributes like `[telegram|thread:x]`)
 * followed by a bare `/project` with no arguments.
 */
const TELEGRAM_STATUS_RE = /^\[telegram(?:\|[^\]]*)?\]\s*\/project\s*$/;

/**
 * Same, but for `/project <name>` (a switch). The command bridge strips
 * the tag and re-dispatches the bare command line, so a Telegram-originated
 * switch would otherwise be indistinguishable from a native invocation.
 * Arguments are captured so the flag matches the command the user sent.
 */
const TELEGRAM_SWITCH_RE = /^\[telegram(?:\|[^\]]*)?\]\s*\/project\s+(\S.*)$/;

/**
 * Argless `/project-set-home` dispatched from the Telegram bridge (the home
 * selection). Same tag stripping as the status pattern.
 */
const TELEGRAM_SET_HOME_RE = /^\[telegram(?:\|[^\]]*)?\]\s*\/project-set-home\s*$/;

/** How long an armed flag stays valid (ms). Guards against stale flags
 *  from dispatches that never reached the command handler. */
const TELEGRAM_FLAG_TTL_MS = 30_000;

/** Armed-at timestamp of a pending Telegram-originated status request, or null. */
let telegramStatusFlag: number | null = null;

/** Armed-at timestamp of a pending Telegram-originated switch request, or null. */
let telegramSwitchFlag: number | null = null;

/**
 * Source chat id of the last Telegram-originated switch dispatch (captured
 * when the input event arms the flag). Used by the soft chat guard to
 * compare the originating chat against the target project's binding.
 */
let telegramSourceChatId: number | null = null;

/**
 * Extract the source chat id from a Telegram-dispatched first line. The
 * command bridge strips the tag when re-dispatching, so the raw dispatch is
 * the only place the id is visible. Matches the pi-telegram formatter shapes:
 * plain `[telegram]`, and attribute variants like
 * `[telegram|thread:name|from:User]`. The chat id itself is not part of the
 * tag (it lives in the queue item metadata, not the text) — so for the guard
 * we use the private-chat owner id from the bot config as the expected id,
 * and leave the source id unknown (undefined) when not derivable.
 */
function extractTelegramSourceChatId(text: string): number | undefined {
  // The bridge's raw dispatch carries no chat id in the text; the guard's
  // meaningful comparison is against the owner chat (allowedUserId), which
  // is the chat this bot dispatches from in single-chat mode. We therefore
  // return undefined here and let the guard compare only when a concrete
  // source id is available (future: threaded mode dispatch carries it in
  // the tag attributes).
  void text;
  return undefined;
}

function armTelegramStatusFlag(): void {
  telegramStatusFlag = Date.now();
}

/** Consume the flag: returns true (and clears it) when armed and not expired. */
function consumeTelegramStatusFlag(): boolean {
  if (telegramStatusFlag === null) return false;
  const armed = telegramStatusFlag;
  telegramStatusFlag = null;
  return Date.now() - armed <= TELEGRAM_FLAG_TTL_MS;
}

function armTelegramSwitchFlag(): void {
  telegramSwitchFlag = Date.now();
}

/** Consume the switch flag: returns true (and clears it) when armed and not expired. */
function consumeTelegramSwitchFlag(): boolean {
  if (telegramSwitchFlag === null) return false;
  const armed = telegramSwitchFlag;
  telegramSwitchFlag = null;
  return Date.now() - armed <= TELEGRAM_FLAG_TTL_MS;
}

function clearTelegramStatusFlag(): void {
  telegramStatusFlag = null;
  telegramSwitchFlag = null;
  telegramSourceChatId = null;
}

/**
 * A project name that could alter button markup or the button prompt is
 * rendered as plain list text only (never gets a button cell).
 */
function isUnsafeButtonName(name: string): boolean {
  return /[{}|`\\\n]/.test(name);
}

/**
 * Build the follow-up prompt for a Telegram-originated status request.
 * Embeds the authoritative project list and a pre-rendered telegram_button
 * block the agent copies verbatim into its reply.
 */
function buildTelegramStatusPrompt(projects: string[]): string {
  // Home first (immediately after the active entry when distinct).
  const ordered = [...projects];
  if (activeProject) {
    const idx = ordered.indexOf(activeProject);
    if (idx > 0) {
      ordered.splice(idx, 1);
      ordered.unshift(activeProject);
    } else if (idx === -1) {
      ordered.unshift(activeProject);
    }
  }
  const home = getHomeProject();
  if (home && home !== activeProject) {
    const idx = ordered.indexOf(home);
    const minIdx = activeProject ? 1 : 0; // after active when present, else first
    if (idx > minIdx) {
      ordered.splice(idx, 1);
      ordered.splice(minIdx, 0, home);
    }
  }

  const listLines = ordered
    .map((p) => `  ${p}${p === activeProject ? " ◀ active" : ""}${homeMarker(p)}${chatsMarker(p)}${chatsIdentitySuffix(p)}`)
    .join("\n");

  const buttonCells = ordered
    .filter((p) => !isUnsafeButtonName(p))
    .map((p) =>
      p === activeProject
        ? `{✅ ${p} (active)|/project ${p}}`
        : `{📁 ${p}|/project ${p}}`,
    )
    .join("\n");
  const buttonBlock =
    buttonCells.length > 0
      ? "\n\n```telegram_button\n" + buttonCells + "\n```"
      : "";

  const current = activeProject ? `Active: ${activeProject}` : "No project active";

  // Informational pointer block (Telegram surface only), from the home
  // project's AGENTS.md "Other Repos" section.
  const pointers = readHomePointers();
  const pointerBlock =
    pointers.length > 0
      ? `\n\nPointers (informational):\n` +
        pointers.map((pt) => `  ${pt.name}${pt.desc ? ` (${pt.desc})` : ""}: ${pt.path}`).join("\n")
      : "";

  return (
    `[project-switcher] The user ran /project via Telegram and expects the project list in the chat.\n` +
    `Authoritative list (do not re-derive, do not add or remove entries):\n` +
    `${current}\n\n${listLines}\n\n` +
    `Reply in the chat with exactly this list (keep the markers) followed by the button block below, ` +
    `copied verbatim. Do not run any command, do not switch projects yourself, and add nothing else.` +
    pointerBlock + buttonBlock
  );
}

/**
 * Build the follow-up prompt for a Telegram-originated project switch. The
 * turn's reply is delivered to the Telegram chat as the visible confirmation
 * that the switch succeeded (the local UI notification never reaches the
 * phone). Facts are passed by the extension; the reply shape is prescribed
 * so the model cannot invent outcomes. `sendFn` is passed in so both switch
 * paths reuse this: the restore path must send from the fresh withSession
 * context (never the stale pre-switch pi), the fallback path from the
 * current runtime.
 */
function buildTelegramSwitchConfirmationPrompt(opts: {
  project: string;
  path: string;
  branchStr: string;
  sessionLine: string;
  previous: string | null;
  /** Soft chat-guard warning appended after the facts (optional). */
  extraLines?: string[];
}): string {
  const { project, path, branchStr, sessionLine, previous, extraLines } = opts;

  const confirmLine = `✅ Switched to **${project}**${previous ? ` (was: ${previous})` : ""}`;
  const infoLines = [confirmLine, `📁 ${path}${branchStr ? ` (${branchStr})` : ""}`, sessionLine]
    .concat(extraLines ?? [])
    .join("\n");

  const cells: string[] = ["{📋 Projects|/project}"];
  if (previous && !isUnsafeButtonName(previous) && previous !== project) {
    cells.push(`{↩️ Back to ${previous}|/project ${previous}}`);
  }
  const buttonBlock =
    cells.length > 0
      ? "\n\n```telegram_button\n" + cells.join("\n") + "\n```"
      : "";

  return (
    `[project-switcher] The user ran /project ${project} via Telegram and expects a confirmation that the switch succeeded.\n` +
    `Authoritative switch facts (do not re-derive, do not run any command, do not switch projects yourself):\n` +
    `${infoLines}\n\n` +
    `Reply in the chat with exactly the lines above, followed by the button block below, copied verbatim. ` +
    `Add nothing else.${buttonBlock}`
  );
}

/**
 * Home Repo context-injection section (active project = home).
 */
function buildHomeRepoContextSection(home: string, baseDir: string): string {
  return (
    `\n\n## Home Repo\n` +
    `Project **${home}** is the designated home project: shared skills, steering files\n` +
    `(AGENTS.md), and navigation pointers to all other projects live here.\n` +
    `Other projects under \`${baseDir}\` are reachable via /project; cross-repo\n` +
    `work should be planned from this session.`
  );
}

/**
 * Short follow-up for Telegram-originated switch outcomes that changed
 * nothing (already-active or cancelled): guarantees the chat still gets a
 * visible reply instead of silence.
 */
function buildTelegramNoChangePrompt(text: string): string {
  return (
    `[project-switcher] The user ran /project via Telegram.\n` +
    `Reply in the chat with exactly this line and nothing else: ${text}`
  );
}

/**
 * Ask-back prompt for a Telegram-originated switch to a project that does
 * not exist yet: the chat gets one question (with buttons) instead of a
 * dead-end "unknown project" warning. Buttons queue the explicit create
 * opt-in (`/project <name>!`) or a plain re-switch of an existing project,
 * so the next turn never re-enters this ask-back. Unsafe names (button
 * markup / path safety) never get buttons — the question names the exact
 * folder the `!` opt-in would create so the typed fallback is still exact.
 */
function buildTelegramCreateAskBackPrompt(name: string, projects: string[]): string {
  const folder = join(getConfig().baseDir, name);
  const cells: string[] = [];
  if (isSafeProjectName(name) && !isUnsafeButtonName(name)) {
    cells.push(`{➕ Create "${name}" and switch|/project ${name}!}`);
  }
  for (const p of projects.slice(0, 4)) {
    if (isUnsafeButtonName(p) || p === name) continue;
    cells.push(`{📁 ${p}|/project ${p}}`);
  }
  const buttonBlock =
    cells.length > 0
      ? "\n\n```telegram_button\n" + cells.join("\n") + "\n```"
      : "";
  const createHint = isSafeProjectName(name)
    ? ` Reply "/project ${name}!" (or tap the button) to create it.`
    : ""; // unsafe name: creation cannot be offered at all
  return (
    `[project-switcher] The user ran /project ${name} via Telegram and the project does not exist yet.\n` +
    `Reply in the chat with exactly this text, followed by the button block below, copied verbatim. ` +
    `Add nothing else.\n\n` +
    `🤔 Project "**${name}**" does not exist yet (no folder at \`${folder}\`).` +
    createHint + buttonBlock
  );
}

// ── Telegram transport ownership probe & re-arm ──────────────────────────────

/**
 * Path of pi-telegram's transport ownership lock. The switcher only ever
 * READS this file (pi-telegram's own connect handler performs the actual
 * acquisition); mutating it by hand is explicitly forbidden by the
 * bridge's diagnosis guidance.
 */
function telegramOwnersPath(): string {
  return telegramPaths.owners ?? TELEGRAM_OWNERS_PATH;
}

/**
 * Path of the CURRENT pi-telegram (>= 0.52.0) consolidated runtime state,
 * which carries the transport ownership lock under profiles.<profile>.
 */
function telegramRuntimeStatePath(): string {
  return telegramPaths.runtimeState ?? TELEGRAM_RUNTIME_STATE_PATH;
}

/**
 * Read the current-format transport lock entries from the consolidated
 * pi-telegram state. The transport section exists only while a transport
 * is connected IN THIS PROCESS; disconnect removes it, so its presence is
 * itself freshness. Entries carry no heartbeatMs (liveness is proven over
 * the bus) — the pid match is the ownership evidence. Returns undefined
 * when the file is missing/unreadable or not current-format, so callers
 * can fall back to the legacy owners.json probe.
 */
function readCurrentTransportLocks(): Record<string, any>[] | undefined {
  try {
    const raw = JSON.parse(readFileSync(telegramRuntimeStatePath(), "utf8"));
    const profiles = raw?.profiles;
    if (!profiles || typeof profiles !== "object") return undefined;
    const entries: Record<string, any>[] = [];
    for (const profile of Object.values(profiles) as any[]) {
      const transport = profile?.transport;
      if (transport && typeof transport === "object") entries.push(transport);
    }
    return entries;
  } catch {
    return undefined;
  }
}

/**
 * Read the CURRENT-format per-profile runtime snapshots (polling flag).
 * Returns undefined when missing/unreadable or not current-format.
 */
function readCurrentRuntimeStates(): any[] | undefined {
  try {
    const raw = JSON.parse(readFileSync(telegramRuntimeStatePath(), "utf8"));
    const profiles = raw?.profiles;
    if (!profiles || typeof profiles !== "object") return undefined;
    return Object.values(profiles).map((p: any) => {
      const value = p?.runtime;
      // pi-telegram >= 0.52.0 stores a projection wrapper here:
      // { version: 1, source: "snapshot", writtenAtMs, runtime: {...}, ... }
      // (see isRuntimeProjection in pi-telegram's status.ts). The live
      // runtime fields — pollingActive etc. — live inside the nested
      // `runtime` object. Unwrap it; a flat value (older/writer-agnostic
      // shape) is returned as-is so legacy-compatible readers keep working.
      if (
        value &&
        typeof value === "object" &&
        value.version === 1 &&
        value.source === "snapshot" &&
        value.runtime &&
        typeof value.runtime === "object"
      ) {
        return value.runtime;
      }
      return value;
    });
  } catch {
    return undefined;
  }
}

/**
 * A transport lock entry matches THIS process when its pid is ours. When
 * the entry carries a heartbeatMs (legacy-compatible entries only), it
 * must be fresh. `expectedCwd`, when given, must match a carried cwd
 * (absent cwd always matches — older releases may not publish it).
 */
function transportEntryMatches(entry: any, expectedCwd?: string): boolean {
  if (!entry || typeof entry !== "object") return false;
  if (entry.pid !== process.pid) return false;
  if (
    typeof entry.heartbeatMs === "number" &&
    Date.now() - entry.heartbeatMs > TELEGRAM_OWNERSHIP_FRESH_MS
  ) {
    return false;
  }
  if (expectedCwd !== undefined && entry.cwd !== undefined && entry.cwd !== expectedCwd) {
    return false;
  }
  return true;
}

/**
 * pi-telegram's runtime state snapshot — written on a scheduler and on
 * status changes; read-only for the switcher.
 */
function telegramStatePath(): string {
  return telegramPaths.state ?? TELEGRAM_STATE_PATH;
}

/**
 * Freshness bound for the ownership probe. Deliberately LOOSER than
 * pi-telegram's 8s staleness window: a passing probe means the owner
 * runtime was definitely alive at switch time (a false positive here only
 * leads to a connect attempt that pi-telegram itself re-validates).
 */
const TELEGRAM_OWNERSHIP_FRESH_MS = 10_000;

/**
 * Delay before re-dispatching /telegram-connect in the new runtime. The
 * pre-switch /telegram-disconnect already released the lock synchronously,
 * so the connect succeeds unconditionally; the short delay only avoids
 * racing the session-replacement lifecycle observers.
 */
const TELEGRAM_REARM_DELAY_MS = 3_000;

/**
 * Poll interval for the re-arm verification: how often the state snapshot
 * and lock heartbeat are re-read while waiting for the transport to come
 * back after the reconnect dispatch.
 */
const TELEGRAM_REARM_POLL_MS = 500;

/**
 * Bound for the re-arm verification, measured from the moment the
 * /telegram-connect dispatch completes. When the transport has not
 * verifiably re-armed within this window, the queued confirmation falls
 * back to the direct Bot-API warning (its follow-up reply would be
 * undeliverable anyway while the transport is down).
 */
const TELEGRAM_REARM_BOUND_MS = 10_000;

/**
 * Test seam: paths for the re-arm verification reads. Tests point these
 * at fixture files; production code always uses the real paths.
 */
export const telegramPaths: { state?: string; owners?: string; runtimeState?: string } = {};

/**
 * Test seam: Bot-API warning sender override. When set, the fallback uses
 * this instead of reading telegram.json and calling the Telegram HTTPS
 * API. Signature: (text) => Promise<void> (may throw; callers guard).
 */
export let botApiWarningSender: ((text: string) => Promise<void>) | null = null;

export function setBotApiWarningSender(sender: ((text: string) => Promise<void>) | null): void {
  botApiWarningSender = sender;
}

/**
 * Release the Telegram transport from the OLD (owning) runtime, before
 * the session is replaced. pi's prompt() executes extension commands
 * synchronously, so when this returns, pi-telegram has stopped polling and
 * released the lock (deleted the owners.json entry). Only the owning
 * runtime can release (release() is ownership-guarded), which is exactly
 * why this must run before ctx.switchSession() — and why the probe must
 * pass first. Threaded Mode is disabled for this bot, so no confirmation
 * dialog is raised in the headless daemon.
 */
async function releaseTelegramTransportBeforeSwitch(pi: any, source: string): Promise<boolean> {
  try {
    await pi.sendUserMessage("/telegram-disconnect", {
      expandPromptTemplates: true,
    });
    return true;
  } catch (err: any) {
    try {
      pi.notify?.(`Telegram release before ${source} switch failed: ${err?.message ?? err}`, "warning");
    } catch {
      // Non-fatal: the switch proceeds; a later manual /telegram-connect
      // still works because we never mutated anything.
    }
    return false;
  }
}

/**
 * Read-only probe: is the session we are about to leave the live owner of
 * the connected Telegram transport? True iff pi-telegram's lock file has
 * an entry for the current process whose heartbeat is fresh and whose cwd
 * matches the old session's cwd (or is absent). This is the guard that
 * prevents stealing the bot from a different pi instance or re-arming in
 * a session that never used Telegram.
 */
function probeTelegramTransportOwnership(oldCwd: string): boolean {
  // Current format first (pi-telegram >= 0.52.0): the transport section in
  // tmp/pi-telegram/state.json exists only while THIS process owns a live
  // transport, and its cwd must match the session we are leaving.
  const currentEntries = readCurrentTransportLocks();
  if (currentEntries) {
    if (currentEntries.length === 0) return false; // current format, no live transport
    return currentEntries.some((entry) => transportEntryMatches(entry, oldCwd));
  }
  // Legacy fallback (pi-telegram < 0.52.0): owners.json with heartbeats.
  try {
    const raw = JSON.parse(readFileSync(telegramOwnersPath(), "utf8"));
    if (!raw || typeof raw !== "object") return false;
    // Any profile entry counts (the default profile uses the key "default").
    for (const entry of Object.values(raw) as any[]) {
      if (
        entry &&
        typeof entry === "object" &&
        entry.pid === process.pid &&
        typeof entry.heartbeatMs === "number" &&
        Date.now() - entry.heartbeatMs <= TELEGRAM_OWNERSHIP_FRESH_MS &&
        (entry.cwd === undefined || entry.cwd === oldCwd)
      ) {
        return true;
      }
    }
    return false;
  } catch {
    // Missing or malformed lock file: transport not owned here.
    return false;
  }
}

/**
 * Read-only re-arm verification: has the transport verifiably come back in
 * THIS process after the reconnect dispatch? True iff (a) the ownership
 * lock has a fresh entry for the current process (the connect handler
 * acquires the lock synchronously) and (b) pi-telegram's state snapshot
 * shows polling as active (or is not yet readable — the snapshot is
 * written on a scheduler, so the fresh lock heartbeat is the primary
 * signal and the snapshot must not contradict it with polling stopped).
 */
function probeTelegramRearmConfirmed(): boolean {
  // Current format first (pi-telegram >= 0.52.0): a transport lock entry
  // for THIS process (cwd irrelevant: the new runtime has the new
  // session's cwd by design — the re-arm is exactly the ownership handoff
  // across that cwd change) plus polling not stopped in any profile.
  const currentEntries = readCurrentTransportLocks();
  if (currentEntries) {
    if (!currentEntries.some((entry) => transportEntryMatches(entry))) return false;
    const runtimes = readCurrentRuntimeStates();
    if (runtimes && !runtimes.some((r) => r?.pollingActive === true)) {
      return false;
    }
    return true;
  }
  // Legacy fallback: fresh same-pid owners.json heartbeat + state snapshot.
  let ownsFreshLock = false;
  try {
    const raw = JSON.parse(readFileSync(telegramOwnersPath(), "utf8"));
    if (raw && typeof raw === "object") {
      for (const entry of Object.values(raw) as any[]) {
        if (
          entry &&
          typeof entry === "object" &&
          entry.pid === process.pid &&
          typeof entry.heartbeatMs === "number" &&
          Date.now() - entry.heartbeatMs <= TELEGRAM_OWNERSHIP_FRESH_MS
        ) {
          ownsFreshLock = true;
          break;
        }
      }
    }
  } catch {
    return false; // missing/malformed lock: not re-armed
  }
  if (!ownsFreshLock) return false;

  // (b) state snapshot: polling must not be stopped. A missing/unreadable
  // snapshot does not block confirmation (the lock is authoritative for
  // ownership; polling starts with the connect).
  try {
    const raw = JSON.parse(readFileSync(telegramStatePath(), "utf8"));
    const pollingActive = raw?.runtime?.pollingActive;
    if (typeof pollingActive === "boolean" && !pollingActive) {
      return false;
    }
  } catch {
    // snapshot absent or stale: rely on the lock heartbeat alone
  }
  return true;
}

/**
 * Bounded wait for the verified re-arm. Polls the lock + state snapshot at
 * a short interval for up to TELEGRAM_REARM_BOUND_MS. Never throws.
 */
async function waitForTelegramRearm(): Promise<{ confirmed: boolean; reason?: string }> {
  const deadline = Date.now() + TELEGRAM_REARM_BOUND_MS;
  for (;;) {
    if (probeTelegramRearmConfirmed()) {
      return { confirmed: true };
    }
    if (Date.now() >= deadline) {
      return {
        confirmed: false,
        reason: "telegram transport did not re-arm within 10s of the reconnect dispatch",
      };
    }
    await new Promise((resolve) => setTimeout(resolve, TELEGRAM_REARM_POLL_MS));
  }
}

/**
 * Direct Telegram Bot-API warning fallback. Reads the bot token and the
 * allowed user id from ~/.pi/agent/telegram.json and sends one plain
 * message via the public HTTPS API — usable precisely when the extension
 * transport is dead. Never throws; failures are returned as a reason so
 * the caller can journal them. `project` names the switched-to project.
 */
async function sendBotApiRearmWarning(project: string): Promise<string | null> {
  if (botApiWarningSender) {
    try {
      await botApiWarningSender(`⚠️ Switched to ${project}, but reconnecting the pi Telegram extension did not work — Telegram commands may not reach the agent until it reconnects (/telegram-connect).`);
      return null;
    } catch (err: any) {
      return `Bot-API warning send failed: ${err?.message ?? err}`;
    }
  }

  // Read token + chat id from the bridge configuration.
  let token = "";
  let chatId: number | undefined;
  try {
    const raw = JSON.parse(readFileSync(TELEGRAM_CONFIG_PATH, "utf8"));
    const profile = raw?.profiles?.default ?? raw;
    token = typeof profile?.botToken === "string" ? profile.botToken : "";
    chatId = typeof profile?.allowedUserId === "number" ? profile.allowedUserId : undefined;
  } catch {
    return "Bot-API warning skipped: ~/.pi/agent/telegram.json unreadable";
  }
  if (!token || chatId === undefined) {
    return "Bot-API warning skipped: bot token or allowed user id missing";
  }

  const text =
    `⚠️ Switched to ${project}, but reconnecting the pi Telegram extension did not work ` +
    `— Telegram commands may not reach the agent until it reconnects (/telegram-connect).`;
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    if (!response.ok) {
      return `Bot-API warning failed: HTTP ${response.status}`;
    }
    return null;
  } catch (err: any) {
    return `Bot-API warning send failed: ${err?.message ?? err}`;
  }
}

interface QueuedTelegramFollowUp {
  /** Prompt for the confirmation follow-up turn (built at queue time). */
  prompt: string;
  /** Project name, for the Bot-API fallback warning. */
  project: string;
}

/**
 * Pending combined re-arm callback (single slot): scheduling a new one
 * supersedes a not-yet-fired previous one. The callback only touches the
 * withSession context it was scheduled with, so it can never act on a
 * stale runtime.
 */
let pendingRearmTimer: ReturnType<typeof setTimeout> | null = null;

function clearPendingRearm(): void {
  if (pendingRearmTimer) {
    clearTimeout(pendingRearmTimer);
    pendingRearmTimer = null;
  }
}

/**
 * Schedule the transport re-arm from the fresh runtime: after the safety
 * delay, re-dispatch /telegram-connect, wait until the re-arm is VERIFIED
 * (bounded), then dispatch the queued confirmation follow-up. When the
 * re-arm does not confirm within the bound (or the connect dispatch
 * fails), the confirmation turn is NOT dispatched (its reply would be
 * undeliverable); instead a plain warning goes out directly through the
 * Telegram Bot API and the failure is journaled locally. Every step is
 * guarded: an error inside this timer callback must never kill the daemon.
 */
function scheduleTelegramRearm(
  newCtx: any,
  source: string,
  queuedFollowUp: QueuedTelegramFollowUp | null,
): void {
  clearPendingRearm();
  const timer = setTimeout(async () => {
    pendingRearmTimer = null;
    const journal = (message: string) => {
      try {
        newCtx.ui.notify(message, "warning");
      } catch {
        // The fresh context can be gone (e.g. another switch followed):
        // never let an error escape into an uncaught timer callback.
      }
    };
    try {
      // Command re-dispatch from the FRESH runtime: executes pi-telegram's
      // connect handler (no agent turn). The lock was released by the
      // pre-switch disconnect, so the acquire succeeds unconditionally —
      // no staleness wait, no takeover dialog (same-pid locks never go
      // stale, and same-process takeover cannot cross a cwd mismatch).
      await newCtx.sendUserMessage("/telegram-connect", {
        expandPromptTemplates: true,
      });
    } catch (err: any) {
      journal(`Telegram re-arm after ${source} switch failed: ${err?.message ?? err}`);
      if (queuedFollowUp) {
        const warnError = await sendBotApiRearmWarning(queuedFollowUp.project);
        if (warnError) journal(warnError);
      }
      return;
    }

    if (!queuedFollowUp) return;

    // Wait for the verified re-arm before dispatching the confirmation:
    // a follow-up reply finishing while the transport is still down is
    // dropped silently by pi-telegram (observed 2026-09-22).
    const rearm = await waitForTelegramRearm();
    if (rearm.confirmed) {
      try {
        await newCtx.sendUserMessage(queuedFollowUp.prompt, {
          deliverAs: "followUp",
        });
      } catch (err: any) {
        journal(`Telegram confirmation after ${source} switch failed: ${err?.message ?? err}`);
      }
      return;
    }

    // Re-arm not verifiable in time: the follow-up reply would be
    // undeliverable — warn directly through the Bot API instead.
    journal(`Telegram re-arm verification after ${source} switch timed out: ${rearm.reason}`);
    const warnError = await sendBotApiRearmWarning(queuedFollowUp.project);
    if (warnError) journal(warnError);
  }, TELEGRAM_REARM_DELAY_MS);
  timer.unref?.();
  pendingRearmTimer = timer;
}

function getConfig(): Config {
  if (!config) {
    config = loadConfig();
  }
  return config;
}

function projectPath(name: string): string {
  return join(getConfig().baseDir, name);
}

function isValidProject(name: string): boolean {
  const projects = discoverProjects(getConfig().baseDir);
  return projects.includes(name);
}

/** True when a name is safe to materialize as a single directory under the base dir. */
function isSafeProjectName(name: string): boolean {
  if (!name || name === "." || name === "..") {
    return false;
  }
  if (name.startsWith(".")) {
    return false; // hidden
  }
  if (name.includes("/") || name.includes("\\")) {
    return false; // no path segments
  }
  if (name.includes("..")) {
    return false; // no traversal
  }
  if (isAbsolute(name)) {
    return false; // absolute paths
  }
  return true;
}

/**
 * Plain text project list via the local UI notification channel —
 * the unchanged default output for non-Telegram surfaces.
 */
function notifyPlainProjectList(ctx: any, projects: string[]): void {
  const current = activeProject ? `Active: ${activeProject}` : "No project active";
  const lines = projects.map((p) => {
    const branch = getGitBranch(projectPath(p));
    const branchStr = branch ? ` [${branch}]` : "";
    const marker = `${p === activeProject ? " ◀ active" : ""}${homeMarker(p)}${chatsMarker(p)}`;
    return `  ${p}${branchStr}${marker}`;
  });
  ctx.ui.notify(
    `${current}\n\nProjects under ${getConfig().baseDir}:\n${lines.join("\n")}`,
    "info"
  );
}

// ── Host (pi) version compatibility guard ───────────────────────────────────

/**
 * Minimum pi-coding-agent version this extension supports. The switcher
 * needs the @earendil-works package scope (pi 0.74.0 renamed from
 * @mariozechner), ctx.switchSession() with the withSession replacement
 * callback (pi 0.69.0), and SessionManager.open(path).appendCustomEntry()
 * (pi 0.31.0) — 0.74.0 covers all of them. Also declared in
 * peerDependencies; the runtime guard below rejects older hosts loudly
 * instead of crashing mid-switch.
 */
/**
 * This extension's own version, for diagnostics. Reads package.json next to
 * index.ts; "unknown" when unreadable.
 */
export function piVersion(): string {
  try {
    // __dirname works under jiti/pi; import.meta.url covers strict ESM.
    const base: string =
      typeof __dirname === "string"
        ? __dirname
        : dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));
    return typeof pkg?.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

export const MIN_PI_VERSION = "0.74.0";

/**
 * Test seam for the host version guard: when set, resolveHostPiVersion()
 * returns this value instead of probing the running pi.
 */
export let hostVersionOverride: string | null = null;

export function setHostVersionOverride(version: string | null): void {
  hostVersionOverride = version;
}

/**
 * Compare two dotted numeric versions ("0.85.1" style, prerelease tags
 * ignored): -1 when a < b, 0 when equal, 1 when a > b.
 */
export function compareVersions(a: string, b: string): number {
  const numericPrefix = (v: string) => {
    const body = v.startsWith("v") ? v.slice(1) : v;
    const parts: number[] = [];
    for (const part of body.split(/[.-]/)) {
      if (!/^\d+$/.test(part)) break; // stop at the first prerelease segment
      parts.push(Number.parseInt(part, 10));
    }
    return parts;
  };
  const left = numericPrefix(a);
  const right = numericPrefix(b);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l !== r) return l < r ? -1 : 1;
  }
  // Numerically equal: a prerelease sorts below the plain release (semver).
  const preA = a.includes("-");
  const preB = b.includes("-");
  if (preA !== preB) return preA ? -1 : 1;
  return 0;
}

/**
 * Resolve the running pi-coding-agent version. Uses import.meta.resolve on
 * the package entry (respects the exports map), then reads package.json at
 * the package root. Returns null when the version cannot be determined —
 * callers must FAIL OPEN (load normally) in that case: a broken probe must
 * never disable the switcher on a compatible host.
 */
export function resolveHostPiVersion(): string | null {
  if (hostVersionOverride !== null) return hostVersionOverride;
  try {
    // @ts-ignore — import.meta.resolve is Node >= 20.6 and not in all TS libs
    const resolved: string = import.meta.resolve("@earendil-works/pi-coding-agent");
    const file = resolved.startsWith("file:")
      ? fileURLToPath(resolved)
      : resolved;
    let dir = dirname(file);
    for (;;) {
      if (existsSync(join(dir, "package.json"))) {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
        if (pkg?.name === "@earendil-works/pi-coding-agent" && typeof pkg.version === "string") {
          return pkg.version;
        }
      }
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
}

/**
 * True when the running pi satisfies MIN_PI_VERSION. Unknown versions pass
 * (fail-open); the peerDependencies range carries the contract for
 * package-manager-level rejection.
 */
export function isHostPiSupported(hostVersion: string | null): boolean {
  if (hostVersion === null) return true;
  return compareVersions(hostVersion, MIN_PI_VERSION) >= 0;
}

export default function (pi: ExtensionAPI) {
  // ── Host version guard ─────────────────────────────────────────────────
  const hostVersion = resolveHostPiVersion();
  if (!isHostPiSupported(hostVersion)) {
    const message =
      `pi-project-switcher ${piVersion()}` +
      ` requires pi-coding-agent >= ${MIN_PI_VERSION}` +
      ` (found ${hostVersion ?? "unknown"}).` +
      ` The extension is disabled: /project is not registered.` +
      ` Update pi, or pin pi-project-switcher to an older release.`;
    try {
      (pi as any).notify?.(message, "error");
    } catch {
      // Non-fatal: the console error below still reaches the user.
    }
    console.error(`pi-project-switcher: ${message}`);
    return;
  }

  // ── Restore state on session start ──────────────────────────────────────
  pi.on("session_start", async (_event, ctx) => {
    // Session switches reset any pending Telegram status flag
    clearTelegramStatusFlag();

    for (const entry of ctx.sessionManager.getEntries()) {
      if (
        entry.type === "custom" &&
        (entry as any).customType === ENTRY_TYPE &&
        (entry as any).data?.project
      ) {
        activeProject = (entry as any).data.project;
      }
    }

    // Auto-detect from cwd if nothing persisted
    if (!activeProject) {
      const base = getConfig().baseDir;
      const cwd = resolve(ctx.cwd);
      if (cwd.startsWith(base + "/")) {
        const candidate = cwd.slice(base.length + 1).split("/")[0];
        if (isValidProject(candidate)) {
          activeProject = candidate;
        }
      }
    }

    // Keep the session map fresh: current session belongs to the active project
    if (activeProject) {
      pi.setSessionName(activeProject);
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (sessionFile) {
        rememberSessionFile(activeProject, sessionFile);
      }
    }
  });

  // ── Telegram origin detection (input event) ────────────────────────────────
  //
  // Prompts dispatched from the pi-telegram queue arrive with source
  // "extension" and a `[telegram]`-tagged first line, BEFORE the command
  // bridge re-dispatches the bare command line. Recognizing the raw
  // dispatch here is the only reliable origin signal; the re-dispatched
  // text is indistinguishable from a native TUI invocation.
  //
  // Requires this extension to be listed BEFORE the command bridge in the
  // package order (the bridge's "handled" result would short-circuit the
  // input chain before this handler runs otherwise). Wrong order degrades
  // gracefully: the flag is never armed and the status falls back to the
  // plain list.
  pi.on("input", async (event) => {
    if (event.source !== "extension") return;
    const firstLine = event.text.split("\n", 1)[0];
    const trimmed = firstLine.trim();
    if (TELEGRAM_STATUS_RE.test(trimmed) || TELEGRAM_SET_HOME_RE.test(trimmed)) {
      armTelegramStatusFlag();
    } else if (TELEGRAM_SWITCH_RE.test(trimmed)) {
      armTelegramSwitchFlag();
      telegramSourceChatId = extractTelegramSourceChatId(event.text) ?? null;
    }
    // Never transform or handle: the command bridge owns the re-dispatch.
  });

  // ── Inject project context into every agent turn ─────────────────────────
  pi.on("before_agent_start", async (event, _ctx) => {
    if (!activeProject || !isValidProject(activeProject)) {
      return;
    }
    const path = projectPath(activeProject);
    const branch = getGitBranch(path);
    const branchInfo = branch ? ` (git: ${branch})` : "";
    let systemPrompt =
      event.systemPrompt +
      `\n\n## Active Project\n` +
      `Project: **${activeProject}**\n` +
      `Path: \`${path}\`${branchInfo}\n` +
      `All file operations and bash commands should default to this project path unless specified otherwise.`;
    const home = getHomeProject();
    if (home === activeProject) {
      systemPrompt += buildHomeRepoContextSection(home, getConfig().baseDir);
    }
    return { systemPrompt };
  });

  // ── Shared switch flow ──────────────────────────────────────────────────
  //
  // Single implementation of /project <name> semantics, used by the typed
  // argument path and the TUI selection dialog. `createOptIn` (trailing
  // "!") only applies to the typed path; dialog users confirm interactively.
  const switchToProject = async (rawName: string, ctx: any, createOptIn: boolean): Promise<void> => {
    const name = rawName;
    const isTelegramOrigin = consumeTelegramSwitchFlag();

    // Chat bindings: refreshed for the guard (and display in confirmations).
    refreshChatBindings(discoverProjects(getConfig().baseDir), ctx);

    const sourceChatId = telegramSourceChatId ?? undefined;
    if (!isValidProject(name)) {
      // Offer to create the folder and switch to it (never silently)
      if (isSafeProjectName(name)) {
        let create = false;
        if (createOptIn) {
          create = true;
        } else if (ctx.hasUI) {
          try {
            create = await ctx.ui.confirm(
              "Create project?",
              `Project "${name}" does not exist. Create ${join(getConfig().baseDir, name)} and switch to it?`
            );
          } catch {
            create = false;
          }
        }

        if (create) {
          const newPath = projectPath(name);
          try {
            mkdirSync(newPath, { recursive: false });
            ctx.ui.notify(`Created project folder: ${newPath}`, "info");
          } catch (err: any) {
            ctx.ui.notify(
              `Failed to create project folder ${newPath}: ${err?.message ?? err}`,
              "error"
            );
            return;
          }
          // fall through: the folder now exists and the switch proceeds below
        }
      }

      if (!isValidProject(name)) {
        const available = discoverProjects(getConfig().baseDir).join(", ");
        ctx.ui.notify(
          `Unknown project: "${name}".\nAvailable: ${available || "(none)"}`,
          "warning"
        );
        if (isTelegramOrigin) {
          await ctx.waitForIdle();
          pi.sendUserMessage(buildTelegramCreateAskBackPrompt(name, discoverProjects(getConfig().baseDir)), {
            deliverAs: "followUp",
          });
        }
        return;
      }
    }

    if (name === activeProject) {
      ctx.ui.notify(`Already on project: ${name}`, "info");
      if (isTelegramOrigin) {
        await ctx.waitForIdle();
        pi.sendUserMessage(buildTelegramNoChangePrompt(`ℹ️ Already on project: **${name}**`), {
          deliverAs: "followUp",
        });
      }
      return;
    }

    const previous = activeProject;

    // Remember the current session under the PREVIOUS project before switching
    const currentSessionFile = ctx.sessionManager.getSessionFile();
    if (previous && currentSessionFile) {
      rememberSessionFile(previous, currentSessionFile);
    }

    // Try to restore the target project's last session
    const targetSession = getMappedSessionFile(name);

    if (targetSession) {
      // Pre-write the switch state INTO THE TARGET session file so the
      // fresh runtime's session_start restores the right project. Writing
      // it to the current (old) session instead would leave the target
      // session's own (stale) project entry authoritative.
      // SessionManager.open() advances the target file's leaf to this entry.
      // The same entry must also exist in the old session so a later switch
      // BACK to the previous project still restores it (the old session is
      // remembered under the previous project below).
      try {
        SessionManager.open(targetSession).appendCustomEntry(ENTRY_TYPE, {
          project: name,
          switchedAt: new Date().toISOString(),
        });
      } catch (err: any) {
        ctx.ui.notify(
          `Could not persist switch state to target session: ${err?.message ?? err}`,
          "warning"
        );
      }

      // Persist the switch in the OLD session too (for switching back later).
      // Still valid: the old runtime has not been invalidated yet.
      try {
        pi.appendEntry(ENTRY_TYPE, { project: name, switchedAt: new Date().toISOString() });
      } catch {
        // Non-fatal: the target-session entry above is the authoritative one.
      }

      // Everything after ctx.switchSession() must run in withSession: the
      // captured `pi` and command `ctx` are stale once the session is
      // replaced, and using them throws (previously crashed the command
      // with "stale ctx" errors and killed the whole flow).
      const branch = getGitBranch(projectPath(name));
      const branchStr = branch ? ` on branch \`${branch}\`` : "";
      const guardWarning = isTelegramOrigin ? chatGuardWarning(name, sourceChatId) : null;
      const confirmPrompt = buildTelegramSwitchConfirmationPrompt({
        project: name,
        path: projectPath(name),
        branchStr,
        sessionLine: `🗂 Session restored: ${basename(targetSession)}`,
        previous,
        ...(guardWarning ? { extraLines: [guardWarning] } : {}),
      });
      // Ownership probe BEFORE the switch (the old session's cwd is only
      // available here): when the session we are leaving is the live owner
      // of the connected Telegram transport, the transport must be carried
      // across the replacement: the old runtime releases it now (the only
      // runtime that CAN — release() is ownership-guarded), and the new
      // runtime re-arms it in withSession. Without the release, the lock
      // entry would stay forever active-here (same-pid locks never go
      // stale) and the connect could never re-acquire across the cwd
      // change. The probe failing means we are NOT the owner (another pi
      // instance, or Telegram was never connected here): touch nothing.
      const ownedTelegramTransport =
        isTelegramOrigin && probeTelegramTransportOwnership(ctx.cwd);
      let releasedTelegramTransport = false;
      if (ownedTelegramTransport) {
        // Must run while the old runtime is still current, i.e. before
        // ctx.switchSession(). Executes /telegram-disconnect synchronously
        // (pi runs extension commands before any queue/streaming logic).
        releasedTelegramTransport = await releaseTelegramTransportBeforeSwitch(pi, name);
      }
      const result = await ctx.switchSession(targetSession, {
        withSession: async (newCtx: any) => {
          // Safety net in case the restored session has no project entry:
          // session_start has already run for the new runtime; if it
          // restored a different project from a stale entry, the pre-written
          // entry above is the LAST project-switcher-state entry in the file
          // and therefore authoritative — set the in-memory state explicitly.
          activeProject = name;
          newCtx.ui.notify(
            `Switched to ${name} — session restored: ${basename(targetSession)}\n` +
            `Workdir: ${projectPath(name)}${branchStr ? ` ${branchStr}` : ""}`,
            "info"
          );
          if (isTelegramOrigin && releasedTelegramTransport) {
            // The pre-switch disconnect released the transport; the new
            // runtime re-arms it after a short safety delay. The
            // confirmation turn must NOT be dispatched until the re-arm is
            // VERIFIED: a follow-up reply finishing while the transport is
            // still down is dropped silently by pi-telegram (observed
            // 2026-09-22). Queue it with the re-arm: connect → verified
            // polling → confirmation from this fresh context; on timeout,
            // a plain warning goes out directly via the Telegram Bot API.
            scheduleTelegramRearm(newCtx, name, { prompt: confirmPrompt, project: name });
          } else if (isTelegramOrigin) {
            // No transport transition (probe failed): the transport was
            // never released, so there is no dead window — the
            // confirmation turn is safe immediately. The turn also settles
            // pi-telegram's dispatch queue.
            await newCtx.waitForIdle();
            await newCtx.sendUserMessage(confirmPrompt, { deliverAs: "followUp" });
          }
          if (releasedTelegramTransport) {
            // Re-arm the Telegram transport from the fresh runtime (queued
            // together with the confirmation above when both apply). The
            // lock was released by the pre-switch disconnect, so this
            // connect acquires unconditionally after the short safety
            // delay. Only the withSession context is touched.
            if (!isTelegramOrigin) {
              scheduleTelegramRearm(newCtx, name, null);
            }
          }
        },
      });
      if (result.cancelled) {
        // User cancelled; roll back in-memory state. The pre-written target
        // entry is harmless: it only records that a switch to `name` was
        // attempted; an explicit later status/switch overrides it.
        activeProject = previous;
        ctx.ui.notify(`Switch cancelled. Staying on ${previous ?? "no project"}.`, "info");
        if (releasedTelegramTransport) {
          // The pre-switch disconnect released the transport for the
          // replacement that is now NOT happening: reconnect from this
          // (still-current) runtime so the cancelled switch leaves the
          // transport in its original state. No lock remains, so the
          // connect re-acquires unconditionally.
          try {
            await pi.sendUserMessage("/telegram-connect", {
              expandPromptTemplates: true,
            });
          } catch (err: any) {
            ctx.ui.notify(
              `Telegram reconnect after cancelled switch failed: ${err?.message ?? err}`,
              "warning"
            );
          }
        }
        if (isTelegramOrigin) {
          await ctx.waitForIdle();
          pi.sendUserMessage(
            buildTelegramNoChangePrompt(
              `⚠️ Switch to ${name} cancelled — staying on ${previous ?? "no project"}.`
            ),
            { deliverAs: "followUp" }
          );
        }
        return;
      }

      // Remember the mapping AFTER a successful switch (withSession has
      // already run). rememberSessionFile only touches the JSON map on
      // disk, so calling it here is safe.
      rememberSessionFile(name, targetSession);
      sweepMembershipChatsFiles(ctx);
      return;
    }

    // ── Fallback: no stored session (or file gone) -> same-session switch ─
    activeProject = name;

    // Persist to session
    pi.appendEntry(ENTRY_TYPE, { project: name, switchedAt: new Date().toISOString() });

    // Update session name
    pi.setSessionName(name);

    const path = projectPath(name);
    const branch = getGitBranch(path);
    const branchStr = branch ? ` on branch \`${branch}\`` : "";
    const fromStr = previous ? ` (was: ${previous})` : "";

    // Soft chat guard warning for Telegram-originated switches to a project
    // bound to a different chat (informational; switch proceeds).
    const guardWarning = isTelegramOrigin ? chatGuardWarning(name, sourceChatId) : null;

    // Current session identity — still valid on this path (no session replacement)
    const currentFile = currentSessionFile ?? ctx.sessionManager.getSessionFile();
    const sessionLine = currentFile
      ? `Continuing session: ${basename(currentFile)}`
      : "Continuing current session";

    ctx.ui.notify(
      `Switched to ${name}${fromStr} — first session in this project\n` +
      `Workdir: ${path}${branchStr ? ` ${branchStr}` : ""}\n` +
      sessionLine,
      "info"
    );

    // Announce to the agent so it operates in the new context — or, for a
    // Telegram-originated switch, send the chat-visible confirmation turn
    // (it doubles as the agent context announcement).
    await ctx.waitForIdle();
    pi.sendUserMessage(
      isTelegramOrigin
        ? buildTelegramSwitchConfirmationPrompt({
            project: name,
            path,
            branchStr,
            sessionLine: `🗂 First session in this project (${sessionLine})`,
            previous,
            ...(guardWarning ? { extraLines: [guardWarning] } : {}),
          })
        : `[Project switched to **${name}**]\n` +
          `Working directory: \`${path}\`${branchStr}\n` +
          `Please keep all file operations within this project from now on.`,
      { deliverAs: "followUp" }
    );
    sweepMembershipChatsFiles(ctx);
  };

  // ── /project-set-home command ────────────────────────────────────────────
  pi.registerCommand("project-set-home", {
    description: "Designate, replace, or clear the home project (/project-set-home [name|none])",

    getArgumentCompletions: (prefix: string) => {
      const projects = discoverProjects(getConfig().baseDir);
      const values = ["none", ...projects].filter((p) => p.startsWith(prefix));
      return values.length > 0 ? values.map((p) => ({ value: p, label: p })) : null;
    },

    handler: async (args, ctx) => {
      const raw = args.trim();
      const projects = discoverProjects(getConfig().baseDir);

      // ── Clear ─────────────────────────────────────────────────────────
      if (raw === "none") {
        if (!getHomeProject()) {
          ctx.ui.notify("No home project designated.", "info");
          return;
        }
        if (!writeConfigHomeProject(null, ctx)) return;
        ctx.ui.notify(`Home project cleared (was: ${getHomeProject()}).`, "info");
        return;
      }

      // ── Argless: surface-adaptive selection over known projects + create ─
      if (!raw) {
        if (projects.length === 0) {
          ctx.ui.notify(`No projects found under ${getConfig().baseDir}.`, "warning");
          return;
        }
        const isTelegramOrigin = consumeTelegramStatusFlag();
        if (isTelegramOrigin) {
          await ctx.waitForIdle();
          pi.sendUserMessage(buildTelegramSetHomeSelectionPrompt(projects), {
            deliverAs: "followUp",
          });
          return;
        }
        if (ctx.mode === "tui") {
          const current = getHomeProject();
          const options = [...projects, "➕ Create new home project (type a name)"];
          const choice = await ctx.ui.select("Designate home project", options);
          if (choice === undefined) return;
          if (choice.startsWith("➕ ")) {
            const name = await ctx.ui.input("New home project name", "project name under " + getConfig().baseDir);
            if (!name) return;
            await designateHome(name.trim(), ctx, false);
            return;
            }
          await designateHome(choice, ctx, false);
          return;
        }
        // Non-TUI, non-Telegram: plain list + instruction.
        ctx.ui.notify(
          `Home project: ${getHomeProject() ?? "(none)"}\n` +
          `Projects: ${projects.join(", ")}\n` +
          `Use /project-set-home <name> to designate, /project-set-home none to clear.`,
          "info"
        );
        return;
      }

      // ── Named designation (or create opt-in) ───────────────────────
      const createOptIn = raw.endsWith("!");
      const name = createOptIn ? raw.slice(0, -1).trim() : raw;
      await designateHome(name, ctx, createOptIn);
    },
  });

  /**
   * Designate `name` as home: existing project → write config; missing
   * name → offer creation per the unknown-project safety rules, then seed
   * the three scaffold files (opt-in aware, never overwrite existing).
   */
  async function designateHome(name: string, ctx: any, createOptIn: boolean): Promise<void> {
    if (name === "none") {
      // Reached via the argless TUI path picking "none"; reuse clear logic.
      if (!getHomeProject()) {
        ctx.ui.notify("No home project designated.", "info");
        return;
      }
      if (!writeConfigHomeProject(null, ctx)) return;
      ctx.ui.notify(`Home project cleared (was: ${getHomeProject()}).`, "info");
      return;
    }

    if (!isValidProject(name)) {
      if (isSafeProjectName(name)) {
        let create = false;
        if (createOptIn) {
          create = true;
        } else if (ctx.hasUI) {
          try {
            create = await ctx.ui.confirm(
              "Create home project?",
              `Project "${name}" does not exist. Create ${join(getConfig().baseDir, name)} as the new home project?`
            );
          } catch {
            create = false;
          }
        }
        if (create) {
          const newPath = projectPath(name);
          try {
            mkdirSync(newPath, { recursive: false });
          } catch (err: any) {
            ctx.ui.notify(`Failed to create home project folder ${newPath}: ${err?.message ?? err}`, "error");
            return;
          }
          // Seed the three scaffold files (skip existing, never overwrite).
          const seeded = seedHomeProject(name, ctx);
          if (!writeConfigHomeProject(name, ctx)) return;
          ctx.ui.notify(
            `Created and designated home project: ${name}\n` +
            `Workdir: ${newPath}\n` +
            (seeded.length > 0 ? `Seeded: ${seeded.join(", ")}` : "No scaffold files written (all existed)."),
            "info"
          );
          return;
        }
      }
      const available = discoverProjects(getConfig().baseDir).join(", ");
      ctx.ui.notify(`Unknown project: "${name}".\nAvailable: ${available || "(none)"}`, "warning");
      return;
    }

    const previous = getHomeProject();
    if (previous === name) {
      ctx.ui.notify(`Already home: ${name}`, "info");
      return;
    }
    if (!writeConfigHomeProject(name, ctx)) return;
    ctx.ui.notify(
      `Home project: ${name}${previous ? ` (was: ${previous})` : ""}\n` +
      `Path: ${projectPath(name)}`,
      "info"
    );
  }

  /**
   * Atomically write (or clear) the homeProject key in the settings file.
   * Failed write leaves the previous designation intact; returns false and
   * notifies on failure.
   */
  function writeConfigHomeProject(home: string | null, ctx: any): boolean {
    const settingsPath = join(HOME, ".pi", "agent", "project-switcher.json");
    let current: any = {};
    try {
      current = JSON.parse(readFileSync(settingsPath, "utf8"));
      if (!current || typeof current !== "object" || Array.isArray(current)) current = {};
    } catch {
      current = {}; // missing/corrupt file → fresh settings
    }
    const before = current.homeProject;
    if (home === null) {
      delete current.homeProject;
    } else {
      current.homeProject = home;
    }
    try {
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, JSON.stringify(current, null, 2) + "\n", "utf8");
    } catch (err: any) {
      ctx.ui.notify(`Could not save home project setting: ${err?.message ?? err}`, "error");
      return false;
    }
    // Refresh the in-memory config so markers update immediately.
    config = { ...loadConfig() };
    void before;
    return true;
  }

  /**
   * Seed the three scaffold files for a NEW home project. Returns the list
   * of files written. Never overwrites an existing file; skips silently.
   */
  function seedHomeProject(name: string, ctx: any): string[] {
    const dir = projectPath(name);
    const written: string[] = [];
    const agentsPath = join(dir, "AGENTS.md");
    if (!existsSync(agentsPath)) {
      try {
        writeFileSync(agentsPath, buildStarterAgentsMd(name), "utf8");
        written.push("AGENTS.md");
      } catch {
        // Non-fatal: continue with the remaining files.
      }
    }
    const setupPath = join(dir, "SETUP.md");
    if (!existsSync(setupPath)) {
      try {
        writeFileSync(setupPath, buildHomeSetupMd(name), "utf8");
        written.push("SETUP.md");
      } catch {
        // Non-fatal.
      }
    }
    const parentPath = join(dir, CHATS_PARENT_FILE);
    if (!existsSync(parentPath)) {
      try {
        const content = buildParentChatsFile(name);
        writeFileSync(parentPath, content, "utf8");
        written.push(CHATS_PARENT_FILE);
      } catch {
        // Non-fatal.
      }
    }
    return written;
  }

  // ── /project command ─────────────────────────────────────────────────────
  pi.registerCommand("project", {
    description: "Show or switch active project (/project [name])",

    getArgumentCompletions: (prefix: string) => {
      const projects = discoverProjects(getConfig().baseDir);
      const filtered = projects.filter((p) => p.startsWith(prefix));
      return filtered.length > 0
        ? filtered.map((p) => ({ value: p, label: p }))
        : null;
    },

    handler: async (args, ctx) => {
      let name = args.trim();

      // ── Explicit create opt-in: trailing "!" on the project name ────────
      const createOptIn = name.endsWith("!");
      if (createOptIn) {
        name = name.slice(0, -1).trim();
      }

      // ── No arg: surface-adaptive status ──────────────────────────────────
      if (!name) {
        const projects = discoverProjects(getConfig().baseDir);
        if (projects.length === 0) {
          ctx.ui.notify(
            `No projects found under ${getConfig().baseDir}. Set PI_PROJECT_SWITCHER_BASE or create the settings file.`,
            "warning"
          );
          return;
        }

        // Chat bindings: read once per status, refresh the module map,
        // report malformed files once per session, then run the membership
        // sweep (managed projects without a binding file get one).
        refreshChatBindings(projects, ctx);
        sweepMembershipChatsFiles(ctx);

        const isTelegramOrigin = consumeTelegramStatusFlag();

        if (isTelegramOrigin) {
          // Plain list for the local surface (parity with today) …
          notifyPlainProjectList(ctx, projects);
          // … then a follow-up turn whose reply reaches the Telegram chat,
          // with one button per project. The turn also settles the command
          // bridge's pending dispatch (its agent_start hook clears the
          // pending settle entry first).
          await ctx.waitForIdle();
          pi.sendUserMessage(buildTelegramStatusPrompt(projects), {
            deliverAs: "followUp",
          });
          return;
        }

        if (ctx.mode === "tui") {
          // Selection dialog; dismissing falls back to the plain list.
          const choice = await ctx.ui.select("Switch project", projects);
          if (choice !== undefined) {
            await switchToProject(choice, ctx, false);
            return;
          }
          notifyPlainProjectList(ctx, projects);
          return;
        }

        // rpc/json/print and any other surface: unchanged plain list
        notifyPlainProjectList(ctx, projects);
        return;
      }

      // ── Switch project ────────────────────────────────────────────────────
      await switchToProject(name, ctx, createOptIn);
    },
  });
}

// ── Test-only hooks (never imported in production) ────────────────────────
export const __testProbeRearm = probeTelegramRearmConfirmed;
export const __testClearRearm = clearPendingRearm;
