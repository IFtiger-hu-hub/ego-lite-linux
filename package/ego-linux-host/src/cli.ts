/**
 * ego-browser CLI shim for Linux host.
 *
 * Ensures host daemon is up, installs globalThis.ego, runs ego-browser harness.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { open, mkdir, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import { loadConfig, type HostConfig } from "./config.js";
import {
  connectHost,
  installEgoClient,
  pingSocket,
  type HostConnection,
} from "./ego-client.js";
import { makeEgoError } from "./errors.js";
import {
  discoverBrowsers,
  importBrowserProfile,
  type DiscoveredBrowser,
  type ImportProfileResult,
} from "./profile-import.js";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const CLI_HELP = `ego-browser (Linux host)

Read the ego-browser skill for the default workflow and examples.

Typical usage:
  ego-browser <<'JS'
  await page.waitForLoadState()
  console.log(await page.info())
  JS

  ego-browser nodejs <<'JS'
  // same helpers; optional "nodejs" subcommand is stripped
  JS

Commands:
  ego-browser --help                   show this help
  ego-browser --doctor                 ensure host and print diagnostics
  ego-browser --reload                 apply current effective host configuration
                                       (restart Chromium if launch fields change; otherwise reconnect CDP)
  ego-browser --list-browsers          list detected browsers & profiles (Edge, Chrome, Chromium, Brave, Vivaldi, Opera)
  ego-browser --import-profile [name]  migrate login state (cookies/storage/bookmarks) from an existing browser
                                       (name: auto | edge | chrome | chromium | brave | vivaldi | opera | edge-beta | chrome-beta)

Import options:
  --list                    list detected browsers & profiles without modifying files
  --profile <name>          source profile directory or display name (default: last used / Default)
  --source-dir <path>       custom source user-data directory
  --browser-bin <path>      override browser executable persisted to config.json
  --keep-browser            do not switch ego's configured browser to match the imported profile
  --include-passwords       also copy Login Data / saved passwords
  --include-extensions      also copy Extensions and extension storage
  --no-reload               do not restart running browser after import
  --json                    output JSON
`;

export type RunCliOptions = {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  harnessPath?: string;
  /** Override host ensure (tests). */
  ensureHost?: (
    config: HostConfig,
    options?: {
      env?: NodeJS.ProcessEnv;
      packageRoot?: string;
      onSpawn?: () => void;
    },
  ) => Promise<void>;
  /** Override host connection (tests). */
  connectHost?: (socketPath: string) => Promise<HostConnection>;
  packageRoot?: string;
};

export type ImportFlags = {
  browser?: string;
  list: boolean;
  profile?: string;
  sourceDir?: string;
  browserBin?: string;
  keepBrowser: boolean;
  includePasswords: boolean;
  includeExtensions: boolean;
  noReload: boolean;
  json: boolean;
};

export type CliFlags = {
  help: boolean;
  doctor: boolean;
  reload: boolean;
  importProfile?: ImportFlags;
  remaining: string[];
};

/** Strip optional leading "nodejs" subcommand used by skill docs. */
export function stripNodejsSubcommand(argv: string[]): string[] {
  if (argv[0] === "nodejs") return argv.slice(1);
  return argv.slice();
}

function readOptionValue(
  args: string[],
  index: number,
  flagName: string,
): { value: string; nextIndex: number } {
  const token = args[index];
  const eqIdx = token.indexOf("=");
  if (eqIdx !== -1) {
    const val = token.slice(eqIdx + 1);
    if (!val) {
      throw makeEgoError("EGO_INVALID_ARGUMENT", `${flagName} requires a value`);
    }
    return { value: val, nextIndex: index };
  }
  const next = args[index + 1];
  if (!next || next.startsWith("-")) {
    throw makeEgoError("EGO_INVALID_ARGUMENT", `${flagName} requires a value`);
  }
  return { value: next, nextIndex: index + 1 };
}

function parseImportArgs(
  args: string[],
  startIndex: number,
  listPreset: boolean,
): ImportFlags {
  const flags: ImportFlags = {
    list: listPreset,
    keepBrowser: false,
    includePasswords: false,
    includeExtensions: false,
    noReload: false,
    json: false,
  };

  for (let i = startIndex; i < args.length; i++) {
    const tok = args[i];
    if (tok === "--list") {
      flags.list = true;
    } else if (tok === "--keep-browser") {
      flags.keepBrowser = true;
    } else if (tok === "--include-passwords") {
      flags.includePasswords = true;
    } else if (tok === "--include-extensions") {
      flags.includeExtensions = true;
    } else if (tok === "--no-reload") {
      flags.noReload = true;
    } else if (tok === "--json") {
      flags.json = true;
    } else if (tok === "--profile" || tok.startsWith("--profile=")) {
      const res = readOptionValue(args, i, "--profile");
      flags.profile = res.value;
      i = res.nextIndex;
    } else if (tok === "--source-dir" || tok.startsWith("--source-dir=")) {
      const res = readOptionValue(args, i, "--source-dir");
      flags.sourceDir = res.value;
      i = res.nextIndex;
    } else if (tok === "--browser-bin" || tok.startsWith("--browser-bin=")) {
      const res = readOptionValue(args, i, "--browser-bin");
      flags.browserBin = res.value;
      i = res.nextIndex;
    } else if (tok === "--browser" || tok.startsWith("--browser=")) {
      const res = readOptionValue(args, i, "--browser");
      flags.browser = res.value;
      i = res.nextIndex;
    } else if (!tok.startsWith("-") && flags.browser === undefined) {
      flags.browser = tok;
    } else {
      throw makeEgoError(
        "EGO_INVALID_ARGUMENT",
        `unknown --import-profile option: ${tok}`,
      );
    }
  }

  return flags;
}

/**
 * Parse argv: strip nodejs, detect --help / --doctor / --reload / --import-profile / --list-browsers.
 */
export function parseCliFlags(argv: string[]): CliFlags {
  const stripped = stripNodejsSubcommand(argv);
  const head = stripped[0];
  if (head === "--help" || head === "-h") {
    return {
      help: true,
      doctor: false,
      reload: false,
      remaining: [],
    };
  }
  if (head === "--doctor") {
    return {
      help: false,
      doctor: true,
      reload: false,
      remaining: [],
    };
  }
  if (head === "--reload") {
    return {
      help: false,
      doctor: false,
      reload: true,
      remaining: [],
    };
  }
  if (head === "--list-browsers") {
    return {
      help: false,
      doctor: false,
      reload: false,
      importProfile: parseImportArgs(stripped, 1, true),
      remaining: [],
    };
  }
  if (head === "--import-profile" || head?.startsWith("--import-profile=")) {
    const initialBrowser = head.startsWith("--import-profile=")
      ? head.slice("--import-profile=".length) || undefined
      : undefined;
    const importFlags = parseImportArgs(stripped, 1, false);
    if (initialBrowser && importFlags.browser === undefined) {
      importFlags.browser = initialBrowser;
    }
    return {
      help: false,
      doctor: false,
      reload: false,
      importProfile: importFlags,
      remaining: [],
    };
  }
  return {
    help: false,
    doctor: false,
    reload: false,
    remaining: stripped,
  };
}

/**
 * Resolve harness module path that exports runMain.
 *
 * Order:
 * 1. explicit harnessPath / EGO_HARNESS_PATH
 * 2. ../ego-browser/dist/src/run.js (preferred)
 * 3. ../ego-browser/dist/out/index.js
 * 4. ../ego-browser/deps/ego-browser/index.js
 */
export function resolveHarnessPath(
  env: NodeJS.ProcessEnv = process.env,
  packageRoot: string = PACKAGE_ROOT,
  explicit?: string,
): string {
  if (explicit) return resolve(explicit);
  if (env.EGO_HARNESS_PATH) return resolve(env.EGO_HARNESS_PATH);

  const sibling = join(packageRoot, "..", "ego-browser");
  const candidates = [
    join(sibling, "dist", "src", "run.js"),
    join(sibling, "dist", "out", "index.js"),
    join(sibling, "deps", "ego-browser", "index.js"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(
    [
      "ego-browser harness not found. Build it first:",
      "  cd package/ego-browser && npm ci && npm run build",
      `Looked under: ${sibling}`,
    ].join("\n"),
  );
}

/** Default skills workspace relative to monorepo root. */
export function defaultAgentWorkspace(
  packageRoot: string = PACKAGE_ROOT,
): string {
  return join(packageRoot, "..", "..", "skills", "ego-browser");
}

/**
 * Unlink a leftover host socket file when the daemon is not answering.
 * Safe if the path is already gone (ENOENT).
 */
export async function unlinkStaleSocket(socketPath: string): Promise<boolean> {
  if (!existsSync(socketPath)) return false;
  try {
    await unlink(socketPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return false;
    // Best-effort: daemon start also unlinks before listen.
    return false;
  }
}

/**
 * Ensure host daemon is listening on config.hostSocket.
 * If the socket file exists but ping fails, unlinks the stale sock and restarts.
 * Spawns bin/ego-linux-hostd.mjs detached if needed; polls ping up to 15s.
 */
export async function ensureHost(
  config: HostConfig,
  options: {
    env?: NodeJS.ProcessEnv;
    packageRoot?: string;
    timeoutMs?: number;
    pollMs?: number;
    /** Called right after the daemon is spawned, before polling starts. */
    onSpawn?: () => void;
  } = {},
): Promise<void> {
  const env = options.env ?? process.env;
  if (await pingSocket(config.hostSocket)) return;

  // Fan-out is the normal case for an agent: 20 clients finding no daemon used
  // to spawn 20 of them, 19 of which start Node, lose the bind and exit. The
  // first to create the lock file spawns; the rest just wait for the socket.
  const lockPath = `${config.hostSocket}.lock`;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollMs = options.pollMs ?? 10;
  if (!(await acquireStartLock(lockPath))) {
    const deadline = Date.now() + Math.min(timeoutMs, 10_000);
    while (Date.now() < deadline) {
      if (await pingSocket(config.hostSocket)) return;
      await sleep(pollMs);
    }
    // The lock holder never delivered (crashed before listening): clear the
    // lock so this client can take over instead of waiting forever.
    await unlink(lockPath).catch(() => {});
  }

  try {
    // Stale socket recovery: file exists but daemon is not answering → unlink + restart.
    await unlinkStaleSocket(config.hostSocket);
    await spawnDaemon(config, env, options, timeoutMs, pollMs);
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}

/**
 * Create the lock file exclusively. A lock older than 30s is treated as
 * abandoned (the holder died) and taken over.
 */
async function acquireStartLock(lockPath: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await open(lockPath, "wx");
      await fh.close();
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return false;
      let age = 0;
      try {
        age = Date.now() - (await stat(lockPath)).mtimeMs;
      } catch {
        continue; // vanished between open and stat: try to claim it again
      }
      if (age < 30_000) return false;
      await unlink(lockPath).catch(() => {});
    }
  }
  return false;
}

async function spawnDaemon(
  config: HostConfig,
  env: NodeJS.ProcessEnv,
  options: { packageRoot?: string; onSpawn?: () => void },
  timeoutMs: number,
  pollMs: number,
): Promise<void> {
  const packageRoot = options.packageRoot ?? PACKAGE_ROOT;
  const daemonScript = join(packageRoot, "bin", "ego-linux-hostd.mjs");
  if (!existsSync(daemonScript)) {
    throw new Error(`daemon entry not found: ${daemonScript}`);
  }

  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const logPath = join(config.dataDir, "host.log");
  const logFh = await open(logPath, "a");

  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    EGO_HOST_SOCK: config.hostSocket,
    EGO_DATA_DIR: config.dataDir,
    EGO_USER_DATA_DIR: config.userDataDir,
    EGO_CDP_PORT: String(config.cdpPort),
  };
  if (config.chromePath) childEnv.EGO_CHROME_PATH = config.chromePath;
  if (config.headless) childEnv.EGO_HEADLESS = "1";

  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: ["ignore", logFh.fd, logFh.fd],
    env: childEnv,
  });
  child.unref();
  options.onSpawn?.();
  // Parent no longer needs the fd; child has inherited it.
  await logFh.close().catch(() => {});

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pingSocket(config.hostSocket)) return;
    await sleep(pollMs);
  }
  throw new Error(
    `ego-linux-hostd did not become ready within ${timeoutMs}ms (socket ${config.hostSocket}; log ${logPath})`,
  );
}

function writeStream(
  stream: NodeJS.WritableStream | undefined,
  text: string,
): void {
  if (!stream) return;
  stream.write(text);
}

/**
 * Connect to the host, retrying while the socket is missing or refusing.
 * A daemon that lost the startup race unlinks nothing, but the winner can
 * still be a moment from listening — and a raw ENOENT here used to reach the
 * user as a Node stack trace instead of an ego-browser message.
 */
export async function connectWithRetry(
  connect: (socketPath: string) => Promise<HostConnection>,
  socketPath: string,
  timeoutMs = 3000,
): Promise<HostConnection> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await connect(socketPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable =
        code === "ENOENT" || code === "ECONNREFUSED" || code === "EAGAIN";
      if (!retryable || Date.now() >= deadline) {
        throw makeEgoError(
          "EGO_TASK_HOST_DISCONNECTED",
          `cannot reach ego-linux-hostd on ${socketPath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      await sleep(20);
    }
  }
}

/**
 * CLI entry: flags, ensure host, install ego, run harness runMain.
 */
export async function runCli(
  argv: string[],
  opts: RunCliOptions = {},
): Promise<number> {
  try {
    return await runCliInner(argv, opts);
  } catch (err) {
    // The bin awaits this at top level: an escaping error would reach the user
    // as a Node stack trace instead of the "ego-browser: ..." contract.
    writeStream(
      opts.stderr ?? process.stderr,
      `ego-browser: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
}

function formatDiscoveredBrowsers(browsers: readonly DiscoveredBrowser[]): string {
  const lines: string[] = ["Detected Chromium-family browsers:"];
  for (const b of browsers) {
    if (!b.binaryPath && !b.userDataDir) continue;
    lines.push("");
    lines.push(`${b.id} (${b.name})`);
    lines.push(`  binary:   ${b.binaryPath ?? "(not found)"}`);
    lines.push(`  dataDir:  ${b.userDataDir ?? "(not found)"}`);
    if (b.profiles.length === 0) {
      lines.push("  profiles: (none)");
    } else {
      lines.push("  profiles:");
      for (const p of b.profiles) {
        const badges = [
          p.isLastUsed ? "last-used" : null,
          p.hasCookies ? "cookies" : null,
          p.hasLocalStorage ? "storage" : null,
          p.hasLoginData ? "passwords" : null,
        ]
          .filter(Boolean)
          .join(", ");
        const account = p.userName ? ` <${p.userName}>` : "";
        const label =
          p.displayName !== p.dirName ? ` "${p.displayName}"` : "";
        lines.push(`    - ${p.dirName}${label}${account} [${badges || "empty"}]`);
      }
    }
  }
  if (lines.length === 1) {
    lines.push("  (no installed Chromium browsers or profiles detected)");
  }
  lines.push("");
  lines.push(
    "Usage: ego-browser --import-profile <edge|chrome|chromium|brave|vivaldi|opera|auto>",
  );
  return lines.join("\n") + "\n";
}

function formatImportResult(
  res: ImportProfileResult,
  reloadedDaemon: boolean,
): string {
  const m = res.metadata;
  const lines = [
    `Imported login state from ${m.browserName} (${m.sourceProfile})`,
    `  sourceDir:      ${m.sourceDir}`,
    `  targetDir:      ${res.targetDir}`,
    `  activeBrowser:  ${res.activeBrowserPath ?? "(auto-detect)"}`,
    `  copiedItems:    ${m.copiedItems.join(", ") || "(none)"}`,
  ];
  if (res.configUpdated && res.configPath) {
    lines.push(`  configUpdated:  ${res.configPath}`);
  }
  if (reloadedDaemon) {
    lines.push("  daemonReloaded: yes (restarted browser with imported profile)");
  }
  for (const w of m.warnings) {
    lines.push(`  warning:        ${w}`);
  }
  return lines.join("\n") + "\n";
}

async function runCliInner(
  argv: string[],
  opts: RunCliOptions = {},
): Promise<number> {
  const env = { ...(opts.env ?? process.env) };
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const stdin = opts.stdin ?? process.stdin;
  const packageRoot = opts.packageRoot ?? PACKAGE_ROOT;

  const flags = parseCliFlags(argv);

  if (flags.help) {
    writeStream(stdout, CLI_HELP);
    if (!CLI_HELP.endsWith("\n")) writeStream(stdout, "\n");
    return 0;
  }

  if (!env.EGO_BROWSER_AGENT_WORKSPACE) {
    const ws = defaultAgentWorkspace(packageRoot);
    if (existsSync(ws)) {
      env.EGO_BROWSER_AGENT_WORKSPACE = ws;
      process.env.EGO_BROWSER_AGENT_WORKSPACE = ws;
    }
  }

  const config = await loadConfig(env);
  const ensure = opts.ensureHost ?? ensureHost;
  const connect = opts.connectHost ?? connectHost;

  if (flags.doctor) {
    await ensure(config, { env, packageRoot });
    let harnessPath: string | null = null;
    try {
      harnessPath = resolveHarnessPath(env, packageRoot, opts.harnessPath);
    } catch {
      harnessPath = null;
    }
    const conn = await connectWithRetry(connect, config.hostSocket);
    try {
      const doctor = (await conn.request("doctor")) as Record<string, unknown>;
      writeStream(
        stdout,
        JSON.stringify({ ...doctor, harnessPath }, null, 2) + "\n",
      );
      return 0;
    } finally {
      conn.close();
    }
  }

  if (flags.reload) {
    await ensure(config, { env, packageRoot });
    const conn = await connectWithRetry(connect, config.hostSocket);
    try {
      await conn.request("reload", { config });
      writeStream(stdout, "browser connection reset on next call\n");
      return 0;
    } finally {
      conn.close();
    }
  }

  if (flags.importProfile) {
    const imp = flags.importProfile;
    if (imp.list) {
      const browsers = await discoverBrowsers(env);
      if (imp.json) {
        writeStream(stdout, JSON.stringify({ browsers }, null, 2) + "\n");
      } else {
        writeStream(stdout, formatDiscoveredBrowsers(browsers));
      }
      return 0;
    }

    const daemonRunning = await pingSocket(config.hostSocket);
    if (daemonRunning) {
      const conn = await connectWithRetry(connect, config.hostSocket);
      try {
        await conn.request("stop-browser");
      } finally {
        conn.close();
      }
    }

    const result = await importBrowserProfile({
      browser: imp.browser,
      profile: imp.profile,
      sourceDir: imp.sourceDir,
      browserBin: imp.browserBin,
      targetDir: config.userDataDir,
      keepBrowser: imp.keepBrowser,
      includePasswords: imp.includePasswords,
      includeExtensions: imp.includeExtensions,
      env,
    });

    let reloadedDaemon = false;
    if (daemonRunning && !imp.noReload) {
      const updatedConfig = await loadConfig(env);
      const conn = await connectWithRetry(connect, updatedConfig.hostSocket);
      try {
        await conn.request("reload", {
          config: updatedConfig,
          forceRestart: true,
        });
        reloadedDaemon = true;
      } finally {
        conn.close();
      }
    }

    if (imp.json) {
      writeStream(
        stdout,
        JSON.stringify({ ...result, reloadedDaemon }, null, 2) + "\n",
      );
    } else {
      writeStream(stdout, formatImportResult(result, reloadedDaemon));
    }
    return 0;
  }

  let harnessPath: string;
  try {
    harnessPath = resolveHarnessPath(env, packageRoot, opts.harnessPath);
  } catch (err) {
    writeStream(
      stderr,
      (err instanceof Error ? err.message : String(err)) + "\n",
    );
    return 1;
  }

  // Import the harness while the daemon (and Chrome) come up. The import's
  // synchronous linking (~20ms) is deferred until after the spawn so it does
  // not delay the daemon; the module does not touch globalThis.ego on import.
  const harnessUrl = pathToFileURL(harnessPath).href;
  let harness: Promise<any> | undefined;
  const loadHarness = () => {
    harness ??= import(harnessUrl);
    harness.catch(() => {});
    return harness;
  };

  await ensure(config, { env, packageRoot, onSpawn: loadHarness });
  const conn = await connectWithRetry(connect, config.hostSocket);
  installEgoClient(conn);

  try {
    const mod = await loadHarness();
    const runMain = mod.runMain;
    if (typeof runMain !== "function") {
      writeStream(
        stderr,
        `harness at ${harnessPath} does not export runMain\n`,
      );
      return 1;
    }
    const code = await runMain({
      argv: flags.remaining,
      stdin,
      stdout,
      stderr,
      env,
    });
    return typeof code === "number" ? code : 0;
  } finally {
    conn.close();
  }
}
