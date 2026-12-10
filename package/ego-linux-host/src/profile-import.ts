import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveChromePath } from "./chrome-supervisor.js";
import { loadConfig, updateFileConfig } from "./config.js";
import { makeEgoError } from "./errors.js";

const execFileAsync = promisify(execFile);

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const LEVELDB_SKIP_NAMES = new Set(["LOCK", "LOG", "LOG.old"]);

export type BrowserFamily =
  | "chrome"
  | "edge"
  | "chromium"
  | "brave"
  | "vivaldi"
  | "opera"
  | "custom";

export type BrowserId =
  | "chrome"
  | "chrome-beta"
  | "edge"
  | "edge-beta"
  | "chromium"
  | "brave"
  | "vivaldi"
  | "opera";

export type BrowserSpec = {
  id: BrowserId;
  name: string;
  family: BrowserFamily;
  binaryCandidates: readonly string[];
  configSubdirs: (home: string, xdgConfig: string) => readonly string[];
};

export const BROWSER_SPECS: readonly BrowserSpec[] = [
  {
    id: "edge",
    name: "Microsoft Edge",
    family: "edge",
    binaryCandidates: [
      "microsoft-edge-stable",
      "microsoft-edge",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/opt/microsoft/msedge/microsoft-edge",
    ],
    configSubdirs: (home, xdgConfig) => [
      join(xdgConfig, "microsoft-edge"),
      join(home, ".config", "microsoft-edge"),
      join(home, ".var", "app", "com.microsoft.Edge", "config", "microsoft-edge"),
    ],
  },
  {
    id: "edge-beta",
    name: "Microsoft Edge Beta",
    family: "edge",
    binaryCandidates: [
      "microsoft-edge-beta",
      "/usr/bin/microsoft-edge-beta",
      "/opt/microsoft/msedge-beta/microsoft-edge",
    ],
    configSubdirs: (home, xdgConfig) => [
      join(xdgConfig, "microsoft-edge-beta"),
      join(home, ".config", "microsoft-edge-beta"),
    ],
  },
  {
    id: "chrome",
    name: "Google Chrome",
    family: "chrome",
    binaryCandidates: [
      "google-chrome-stable",
      "google-chrome",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/opt/google/chrome/chrome",
    ],
    configSubdirs: (home, xdgConfig) => [
      join(xdgConfig, "google-chrome"),
      join(home, ".config", "google-chrome"),
      join(home, ".var", "app", "com.google.Chrome", "config", "google-chrome"),
    ],
  },
  {
    id: "chrome-beta",
    name: "Google Chrome Beta",
    family: "chrome",
    binaryCandidates: [
      "google-chrome-beta",
      "/usr/bin/google-chrome-beta",
      "/opt/google/chrome-beta/chrome",
    ],
    configSubdirs: (home, xdgConfig) => [
      join(xdgConfig, "google-chrome-beta"),
      join(home, ".config", "google-chrome-beta"),
    ],
  },
  {
    id: "chromium",
    name: "Chromium",
    family: "chromium",
    binaryCandidates: [
      "chromium",
      "chromium-browser",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
    ],
    configSubdirs: (home, xdgConfig) => [
      join(xdgConfig, "chromium"),
      join(home, ".config", "chromium"),
      join(home, ".var", "app", "org.chromium.Chromium", "config", "chromium"),
      join(home, "snap", "chromium", "common", "chromium"),
    ],
  },
  {
    id: "brave",
    name: "Brave Browser",
    family: "brave",
    binaryCandidates: [
      "brave-browser",
      "brave-browser-stable",
      "brave",
      "/usr/bin/brave-browser",
      "/opt/brave.com/brave/brave-browser",
    ],
    configSubdirs: (home, xdgConfig) => [
      join(xdgConfig, "BraveSoftware", "Brave-Browser"),
      join(home, ".config", "BraveSoftware", "Brave-Browser"),
      join(
        home,
        ".var",
        "app",
        "com.brave.Browser",
        "config",
        "BraveSoftware",
        "Brave-Browser",
      ),
    ],
  },
  {
    id: "vivaldi",
    name: "Vivaldi",
    family: "vivaldi",
    binaryCandidates: [
      "vivaldi-stable",
      "vivaldi",
      "/usr/bin/vivaldi",
      "/opt/vivaldi/vivaldi",
    ],
    configSubdirs: (home, xdgConfig) => [
      join(xdgConfig, "vivaldi"),
      join(home, ".config", "vivaldi"),
    ],
  },
  {
    id: "opera",
    name: "Opera",
    family: "opera",
    binaryCandidates: ["opera", "/usr/bin/opera", "/usr/lib/opera/opera"],
    configSubdirs: (home, xdgConfig) => [
      join(xdgConfig, "opera"),
      join(home, ".config", "opera"),
    ],
  },
] as const;

export const SUPPORTED_BROWSER_IDS: readonly BrowserId[] = BROWSER_SPECS.map(
  (s) => s.id,
);

export type DiscoveredProfile = {
  dirName: string;
  profilePath: string;
  displayName: string;
  userName: string | null;
  isLastUsed: boolean;
  hasCookies: boolean;
  cookiesMtimeMs: number;
  hasLoginData: boolean;
  hasLocalStorage: boolean;
};

export type DiscoveredBrowser = {
  id: BrowserId;
  name: string;
  family: BrowserFamily;
  binaryPath: string | null;
  userDataDir: string | null;
  profiles: DiscoveredProfile[];
};

export type ImportMetadata = {
  version: 1;
  browserId: BrowserId | "custom";
  browserName: string;
  browserFamily: BrowserFamily;
  sourceDir: string;
  sourceProfile: string;
  binaryPath: string | null;
  includePasswords: boolean;
  includeExtensions: boolean;
  importedAt: string;
  copiedItems: string[];
  warnings: string[];
};

export type DiscoverOptions = {
  homeDir?: string;
  specs?: readonly BrowserSpec[];
};

export type ImportProfileOptions = {
  browser?: string;
  profile?: string;
  sourceDir?: string;
  browserBin?: string;
  targetDir?: string;
  keepBrowser?: boolean;
  includePasswords?: boolean;
  includeExtensions?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  sqlite3Bin?: string | null;
};

export type ImportProfileResult = {
  ok: true;
  metadata: ImportMetadata;
  targetDir: string;
  configUpdated: boolean;
  configPath: string | null;
  activeBrowserPath: string | null;
};

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(cmd: string, env: NodeJS.ProcessEnv): string | null {
  if (cmd.includes("/") || cmd.startsWith(".")) {
    return isExecutable(cmd) ? cmd : null;
  }
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const candidate = join(dir, cmd);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export function inferBrowserFamily(binaryOrName: string | null): BrowserFamily {
  if (!binaryOrName) return "custom";
  const name = basename(binaryOrName).toLowerCase();
  if (name.includes("edge")) return "edge";
  if (name.includes("brave")) return "brave";
  if (name.includes("vivaldi")) return "vivaldi";
  if (name.includes("opera")) return "opera";
  if (name.includes("chromium")) return "chromium";
  if (name.includes("chrome")) return "chrome";
  return "custom";
}

async function safeReadJson(filePath: string): Promise<Record<string, any> | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, any>;
    }
    return null;
  } catch {
    return null;
  }
}

async function safeMtimeMs(filePath: string): Promise<number> {
  try {
    const st = await stat(filePath);
    return st.mtimeMs;
  } catch {
    return 0;
  }
}

async function inspectProfileDir(
  dirName: string,
  profilePath: string,
  cacheEntry: Record<string, any> | undefined,
  lastUsed: string | null,
): Promise<DiscoveredProfile | null> {
  const networkCookies = join(profilePath, "Network", "Cookies");
  const legacyCookies = join(profilePath, "Cookies");
  const preferencesPath = join(profilePath, "Preferences");
  const localStorageDir = join(profilePath, "Local Storage", "leveldb");
  const loginDataPath = join(profilePath, "Login Data");

  const hasNetworkCookies = existsSync(networkCookies);
  const hasLegacyCookies = existsSync(legacyCookies);
  const hasPrefs = existsSync(preferencesPath);
  const hasLocalStorage = existsSync(localStorageDir);
  const hasLoginData =
    existsSync(loginDataPath) ||
    existsSync(join(profilePath, "Login Data For Account"));

  if (!hasNetworkCookies && !hasLegacyCookies && !hasPrefs && !hasLocalStorage) {
    return null;
  }

  const cookiesMtimeMs = Math.max(
    hasNetworkCookies ? await safeMtimeMs(networkCookies) : 0,
    hasLegacyCookies ? await safeMtimeMs(legacyCookies) : 0,
  );

  const displayName =
    typeof cacheEntry?.name === "string" && cacheEntry.name.trim()
      ? cacheEntry.name.trim()
      : dirName === "."
        ? "Default"
        : dirName;
  const userName =
    typeof cacheEntry?.user_name === "string" && cacheEntry.user_name.trim()
      ? cacheEntry.user_name.trim()
      : typeof cacheEntry?.gaia_name === "string" && cacheEntry.gaia_name.trim()
        ? cacheEntry.gaia_name.trim()
        : null;

  return {
    dirName,
    profilePath,
    displayName,
    userName,
    isLastUsed: lastUsed === dirName,
    hasCookies: hasNetworkCookies || hasLegacyCookies,
    cookiesMtimeMs,
    hasLoginData,
    hasLocalStorage,
  };
}

/**
 * Discover Chromium-style sub-profiles (`Default`, `Profile 1`, or Opera root)
 * inside a browser user-data directory.
 */
export async function discoverProfiles(
  userDataDir: string,
): Promise<DiscoveredProfile[]> {
  if (!existsSync(userDataDir)) return [];

  const localState = await safeReadJson(join(userDataDir, "Local State"));
  const infoCache: Record<string, any> =
    localState?.profile?.info_cache &&
    typeof localState.profile.info_cache === "object"
      ? localState.profile.info_cache
      : {};
  const lastUsed =
    typeof localState?.profile?.last_used === "string"
      ? localState.profile.last_used
      : null;

  const candidateNames = new Set<string>(Object.keys(infoCache));
  try {
    const entries = await readdir(userDataDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name === "Default" || /^Profile \d+$/.test(ent.name)) {
        candidateNames.add(ent.name);
      }
    }
  } catch {
    return [];
  }

  const profiles: DiscoveredProfile[] = [];
  for (const dirName of candidateNames) {
    const full = join(userDataDir, dirName);
    if (!existsSync(full)) continue;
    const inspected = await inspectProfileDir(
      dirName,
      full,
      infoCache[dirName],
      lastUsed,
    );
    if (inspected) profiles.push(inspected);
  }

  // Opera (and some custom Chromium builds) store profile files directly under userDataDir.
  if (profiles.length === 0) {
    const rootProfile = await inspectProfileDir(
      ".",
      userDataDir,
      undefined,
      ".",
    );
    if (rootProfile) profiles.push(rootProfile);
  }

  profiles.sort((a, b) => {
    if (a.isLastUsed !== b.isLastUsed) return a.isLastUsed ? -1 : 1;
    if (a.dirName === "Default") return -1;
    if (b.dirName === "Default") return 1;
    return a.dirName.localeCompare(b.dirName, undefined, { numeric: true });
  });

  return profiles;
}

async function resolveFirstExistingDir(
  candidates: readonly string[],
): Promise<string | null> {
  const seen = new Set<string>();
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    let canonical = dir;
    try {
      canonical = await realpath(dir);
    } catch {
      // keep raw path
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    return dir;
  }
  return null;
}

/**
 * Discover installed Chromium-family browsers and their user-data profiles on Linux.
 */
export async function discoverBrowsers(
  env: NodeJS.ProcessEnv = process.env,
  options: DiscoverOptions = {},
): Promise<DiscoveredBrowser[]> {
  const home = options.homeDir ?? env.HOME ?? homedir();
  const xdgConfig = env.XDG_CONFIG_HOME || join(home, ".config");
  const specs = options.specs ?? BROWSER_SPECS;

  const out: DiscoveredBrowser[] = [];
  for (const spec of specs) {
    const binaryPath = resolveChromePath(env, null, {
      candidates: spec.binaryCandidates,
    });
    const userDataDir = await resolveFirstExistingDir(
      spec.configSubdirs(home, xdgConfig),
    );
    const profiles = userDataDir ? await discoverProfiles(userDataDir) : [];
    out.push({
      id: spec.id,
      name: spec.name,
      family: spec.family,
      binaryPath,
      userDataDir,
      profiles,
    });
  }
  return out;
}

function bestProfileMtime(browser: DiscoveredBrowser): number {
  let max = 0;
  for (const p of browser.profiles) {
    if (p.cookiesMtimeMs > max) max = p.cookiesMtimeMs;
  }
  return max;
}

function pickAutoBrowser(browsers: readonly DiscoveredBrowser[]): DiscoveredBrowser | null {
  const withBinaryAndProfile = browsers.filter(
    (b) => b.binaryPath && b.profiles.length > 0,
  );
  const withCookies = withBinaryAndProfile.filter((b) =>
    b.profiles.some((p) => p.hasCookies),
  );
  const pool =
    withCookies.length > 0
      ? withCookies
      : withBinaryAndProfile.length > 0
        ? withBinaryAndProfile
        : browsers.filter((b) => b.profiles.length > 0);

  if (pool.length === 0) return null;

  const sorted = [...pool].sort((a, b) => {
    const diff = bestProfileMtime(b) - bestProfileMtime(a);
    if (Math.abs(diff) > 1000) return diff;
    return 0;
  });
  return sorted[0];
}

function selectProfile(
  profiles: readonly DiscoveredProfile[],
  requestedProfile?: string,
): DiscoveredProfile {
  if (profiles.length === 0) {
    throw makeEgoError(
      "EGO_INVALID_ARGUMENT",
      "no browser profile found in source user-data directory",
    );
  }
  if (!requestedProfile) {
    return profiles.find((p) => p.isLastUsed) ?? profiles[0];
  }
  const needle = requestedProfile.trim().toLowerCase();
  const exactDir = profiles.find((p) => p.dirName.toLowerCase() === needle);
  if (exactDir) return exactDir;
  const byDisplay = profiles.find((p) => p.displayName.toLowerCase() === needle);
  if (byDisplay) return byDisplay;
  const available = profiles
    .map((p) =>
      p.displayName !== p.dirName
        ? `${p.dirName} (${p.displayName})`
        : p.dirName,
    )
    .join(", ");
  throw makeEgoError(
    "EGO_INVALID_ARGUMENT",
    `profile "${requestedProfile}" not found. Available profiles: ${available}`,
  );
}

async function isSqliteFile(filePath: string): Promise<boolean> {
  try {
    const { open } = await import("node:fs/promises");
    const fh = await open(filePath, "r");
    try {
      const buf = Buffer.alloc(16);
      const { bytesRead } = await fh.read(buf, 0, 16, 0);
      if (bytesRead < 16) return false;
      return buf.equals(SQLITE_MAGIC);
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

async function copyFileOrSqliteSafe(
  srcPath: string,
  destPath: string,
  sqlite3Cmd: string | null,
  warnings: string[],
  label: string,
): Promise<boolean> {
  if (!existsSync(srcPath)) return false;
  await mkdir(dirname(destPath), { recursive: true });

  const sqlite = await isSqliteFile(srcPath);
  if (sqlite && sqlite3Cmd) {
    const escapedDest = destPath.replace(/'/g, "''");
    try {
      await execFileAsync(
        sqlite3Cmd,
        ["-readonly", srcPath, ".timeout 2000", `.backup '${escapedDest}'`],
        { timeout: 15_000 },
      );
      return true;
    } catch (err) {
      warnings.push(
        `sqlite3 backup fallback for ${label}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  } else if (sqlite && !sqlite3Cmd) {
    warnings.push(
      `sqlite3 CLI not found; copied ${label} with raw file copy (close source browser if cookies look incomplete)`,
    );
  }

  await copyFile(srcPath, destPath);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = `${srcPath}${suffix}`;
    if (existsSync(sidecar)) {
      await copyFile(sidecar, `${destPath}${suffix}`);
    }
  }
  return true;
}

async function copyDirFiltered(
  srcDir: string,
  destDir: string,
  sqlite3Cmd: string | null,
  warnings: string[],
  labelPrefix: string,
): Promise<boolean> {
  if (!existsSync(srcDir)) return false;
  await mkdir(destDir, { recursive: true });

  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const ent of entries) {
    if (LEVELDB_SKIP_NAMES.has(ent.name)) continue;
    const srcChild = join(srcDir, ent.name);
    const destChild = join(destDir, ent.name);
    if (ent.isDirectory()) {
      await copyDirFiltered(
        srcChild,
        destChild,
        sqlite3Cmd,
        warnings,
        `${labelPrefix}/${ent.name}`,
      );
    } else if (ent.isFile()) {
      await copyFileOrSqliteSafe(
        srcChild,
        destChild,
        sqlite3Cmd,
        warnings,
        `${labelPrefix}/${ent.name}`,
      );
    }
  }
  return true;
}

async function copySanitizedPreferences(
  srcPath: string,
  destPath: string,
): Promise<boolean> {
  if (!existsSync(srcPath)) return false;
  await mkdir(dirname(destPath), { recursive: true });
  try {
    const raw = await readFile(srcPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const prefs = parsed as Record<string, any>;
      prefs.profile = {
        ...(prefs.profile && typeof prefs.profile === "object"
          ? prefs.profile
          : {}),
        exit_type: "Normal",
        exited_cleanly: true,
      };
      if (prefs.session && typeof prefs.session === "object") {
        delete prefs.session.restore_on_startup;
        delete prefs.session.startup_urls;
      }
      await writeFile(destPath, JSON.stringify(prefs), "utf8");
      return true;
    }
  } catch {
    // Fall back to verbatim copy if Preferences is non-JSON or malformed.
  }
  await copyFile(srcPath, destPath);
  return true;
}

async function copyNormalizedLocalState(
  srcPath: string,
  destPath: string,
  sourceProfileDirName: string,
): Promise<boolean> {
  if (!existsSync(srcPath)) return false;
  await mkdir(dirname(destPath), { recursive: true });
  try {
    const raw = await readFile(srcPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const state = parsed as Record<string, any>;
      if (state.profile && typeof state.profile === "object") {
        const infoCache =
          state.profile.info_cache && typeof state.profile.info_cache === "object"
            ? (state.profile.info_cache as Record<string, any>)
            : {};
        if (
          sourceProfileDirName !== "Default" &&
          infoCache[sourceProfileDirName] &&
          !infoCache.Default
        ) {
          infoCache.Default = infoCache[sourceProfileDirName];
        }
        state.profile.info_cache = infoCache;
        state.profile.last_used = "Default";
        state.profile.last_active_profiles = ["Default"];
      }
      await writeFile(destPath, JSON.stringify(state), "utf8");
      return true;
    }
  } catch {
    // Fall back to verbatim copy
  }
  await copyFile(srcPath, destPath);
  return true;
}

async function atomicSwapDir(stagedDir: string, targetDir: string): Promise<void> {
  const cleanTarget = resolve(targetDir);
  await mkdir(dirname(cleanTarget), { recursive: true });

  const backupDir = `${cleanTarget}.import-bak-${process.pid}-${Date.now()}`;
  const hadExisting = existsSync(cleanTarget);

  if (hadExisting) {
    await rename(cleanTarget, backupDir);
  }

  try {
    await rename(stagedDir, cleanTarget);
  } catch (err) {
    if (hadExisting && existsSync(backupDir) && !existsSync(cleanTarget)) {
      await rename(backupDir, cleanTarget).catch(() => {});
    }
    throw err;
  }

  if (hadExisting && existsSync(backupDir)) {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function readImportMetadata(
  userDataDir: string,
): Promise<ImportMetadata | null> {
  const metaPath = join(userDataDir, ".ego-import.json");
  try {
    const raw = await readFile(metaPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.version === 1) {
      return parsed as ImportMetadata;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Import cookies, web storage, and optional passwords/extensions from a Linux
 * Chromium-family browser (Edge, Chrome, Chromium, Brave, Vivaldi, Opera) into
 * ego-lite's isolated user-data directory using live-safe SQLite backups.
 */
export async function importBrowserProfile(
  options: ImportProfileOptions = {},
): Promise<ImportProfileResult> {
  const env = options.env ?? process.env;
  const hostConfig = await loadConfig(env);
  const targetDir = resolve(options.targetDir ?? hostConfig.userDataDir);
  const requestedBrowser = (options.browser ?? "auto").trim().toLowerCase();

  let browserId: BrowserId | "custom";
  let browserName: string;
  let browserFamily: BrowserFamily;
  let sourceUserDataDir: string;
  let sourceBinaryPath: string | null = null;
  let explicitProfileHint = options.profile;

  if (options.sourceDir) {
    let resolvedSource = resolve(options.sourceDir);
    if (!existsSync(resolvedSource)) {
      throw makeEgoError(
        "EGO_INVALID_ARGUMENT",
        `source directory does not exist: ${resolvedSource}`,
      );
    }

    // If user pointed directly at .../Default or .../Profile 1, lift to parent userDataDir.
    if (
      !existsSync(join(resolvedSource, "Local State")) &&
      (basename(resolvedSource) === "Default" ||
        /^Profile \d+$/.test(basename(resolvedSource))) &&
      existsSync(join(dirname(resolvedSource), "Local State"))
    ) {
      explicitProfileHint ??= basename(resolvedSource);
      resolvedSource = dirname(resolvedSource);
    }

    const matchedSpec = BROWSER_SPECS.find((s) => s.id === requestedBrowser);
    browserId = matchedSpec ? matchedSpec.id : "custom";
    browserName = matchedSpec ? matchedSpec.name : basename(resolvedSource);
    browserFamily = matchedSpec
      ? matchedSpec.family
      : options.browserBin
        ? inferBrowserFamily(options.browserBin)
        : inferBrowserFamily(resolvedSource);
    sourceUserDataDir = resolvedSource;
    if (options.browserBin) {
      sourceBinaryPath = resolveChromePath(env, options.browserBin, {
        candidates: [],
      });
    } else if (matchedSpec) {
      sourceBinaryPath = resolveChromePath(env, null, {
        candidates: matchedSpec.binaryCandidates,
      });
    }
  } else {
    const discovered = await discoverBrowsers(env, {
      homeDir: options.homeDir,
    });
    let chosen: DiscoveredBrowser | null = null;

    if (requestedBrowser === "auto") {
      chosen = pickAutoBrowser(discovered);
      if (!chosen) {
        throw makeEgoError(
          "EGO_BROWSER_UNAVAILABLE",
          "no Chromium-family browser profile (Edge, Chrome, Chromium, Brave, Vivaldi, Opera) found to import",
        );
      }
    } else {
      const specHit = discovered.find((b) => b.id === requestedBrowser);
      if (!specHit) {
        throw makeEgoError(
          "EGO_INVALID_ARGUMENT",
          `unsupported browser "${requestedBrowser}". Supported: auto, ${SUPPORTED_BROWSER_IDS.join(", ")}`,
        );
      }
      if (!specHit.userDataDir || specHit.profiles.length === 0) {
        throw makeEgoError(
          "EGO_INVALID_ARGUMENT",
          `no existing profile found for ${specHit.name}. Specify --source-dir if your profile is in a custom location.`,
        );
      }
      chosen = specHit;
    }

    browserId = chosen.id;
    browserName = chosen.name;
    browserFamily = chosen.family;
    sourceUserDataDir = chosen.userDataDir!;
    sourceBinaryPath = options.browserBin
      ? resolveChromePath(env, options.browserBin, { candidates: [] })
      : chosen.binaryPath;
  }

  if (options.browserBin && !sourceBinaryPath) {
    throw makeEgoError(
      "EGO_INVALID_ARGUMENT",
      `browser binary not executable: ${options.browserBin}`,
    );
  }

  const profiles = await discoverProfiles(sourceUserDataDir);
  const selectedProfile = selectProfile(profiles, explicitProfileHint);

  const sqlite3Cmd =
    options.sqlite3Bin === undefined
      ? findOnPath("sqlite3", env)
      : options.sqlite3Bin;

  const stagedDir = `${targetDir}.import-tmp-${process.pid}-${Date.now()}`;
  const targetDefaultDir = join(stagedDir, "Default");
  const warnings: string[] = [];
  const copiedItems: string[] = [];

  try {
    await mkdir(targetDefaultDir, { recursive: true });

    if (
      await copyNormalizedLocalState(
        join(sourceUserDataDir, "Local State"),
        join(stagedDir, "Local State"),
        selectedProfile.dirName,
      )
    ) {
      copiedItems.push("Local State");
    }

    // Prevent Chromium first-run dialog on imported profiles.
    await writeFile(join(stagedDir, "First Run"), "", "utf8");

    const fileItems: Array<{ rel: string; optional?: boolean }> = [
      { rel: join("Network", "Cookies") },
      { rel: join("Network", "TransportSecurity") },
      { rel: join("Network", "Trust Tokens") },
      { rel: "Cookies" },
      { rel: "Bookmarks" },
      { rel: "Web Data" },
      { rel: "Secure Preferences" },
    ];

    if (options.includePasswords) {
      fileItems.push({ rel: "Login Data" }, { rel: "Login Data For Account" });
    }

    for (const item of fileItems) {
      const srcFile = join(selectedProfile.profilePath, item.rel);
      const destFile = join(targetDefaultDir, item.rel);
      const copied = await copyFileOrSqliteSafe(
        srcFile,
        destFile,
        sqlite3Cmd,
        warnings,
        item.rel,
      );
      if (copied) copiedItems.push(item.rel);
    }

    if (
      await copySanitizedPreferences(
        join(selectedProfile.profilePath, "Preferences"),
        join(targetDefaultDir, "Preferences"),
      )
    ) {
      copiedItems.push("Preferences");
    }

    const dirItems: string[] = [
      join("Local Storage", "leveldb"),
      "Session Storage",
      "IndexedDB",
      "SharedStorage",
      "WebStorage",
    ];

    if (options.includeExtensions) {
      dirItems.push(
        "Extensions",
        "Local Extension Settings",
        "Sync Extension Settings",
      );
    }

    for (const rel of dirItems) {
      const copied = await copyDirFiltered(
        join(selectedProfile.profilePath, rel),
        join(targetDefaultDir, rel),
        sqlite3Cmd,
        warnings,
        rel,
      );
      if (copied) copiedItems.push(rel);
    }

    let configUpdated = false;
    let configPath: string | null = null;
    let activeBrowserPath = hostConfig.chromePath ?? resolveChromePath(env);

    if (!options.keepBrowser && sourceBinaryPath) {
      configPath = await updateFileConfig({ chromePath: sourceBinaryPath }, env);
      configUpdated = true;
      activeBrowserPath = sourceBinaryPath;
    } else {
      const activeFamily = inferBrowserFamily(activeBrowserPath);
      if (
        browserFamily !== "custom" &&
        activeFamily !== "custom" &&
        activeFamily !== browserFamily
      ) {
        warnings.push(
          `Imported ${browserName} cookies while ego is configured for "${activeFamily}" (${activeBrowserPath}). On Linux, Chromium encrypts v11 cookies per browser keyring ("${browserName} Safe Storage"); switch chromePath or omit --keep-browser if cookies appear logged out.`,
        );
      } else if (!sourceBinaryPath && !options.keepBrowser) {
        warnings.push(
          `Could not locate an executable binary for ${browserName}; kept existing browser configuration (${activeBrowserPath ?? "auto-detect"}).`,
        );
      }
    }

    const metadata: ImportMetadata = {
      version: 1,
      browserId,
      browserName,
      browserFamily,
      sourceDir: sourceUserDataDir,
      sourceProfile: selectedProfile.dirName,
      binaryPath: sourceBinaryPath,
      includePasswords: Boolean(options.includePasswords),
      includeExtensions: Boolean(options.includeExtensions),
      importedAt: new Date().toISOString(),
      copiedItems,
      warnings,
    };

    await writeFile(
      join(stagedDir, ".ego-import.json"),
      JSON.stringify(metadata, null, 2) + "\n",
      "utf8",
    );

    await atomicSwapDir(stagedDir, targetDir);

    return {
      ok: true,
      metadata,
      targetDir,
      configUpdated,
      configPath,
      activeBrowserPath,
    };
  } catch (err) {
    await rm(stagedDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

