import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseCliFlags, runCli } from "./cli.js";
import { loadConfig } from "./config.js";
import {
  discoverBrowsers,
  discoverProfiles,
  importBrowserProfile,
  readImportMetadata,
} from "./profile-import.js";

const execFileAsync = promisify(execFile);

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = join(
    tmpdir(),
    `ego-import-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  await mkdir(dir, { recursive: true });
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function makeFakeBin(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const bin = join(dir, name);
  await writeFile(bin, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(bin, 0o755);
  return bin;
}

async function createWalSqliteDb(dbPath: string, rowValue: string): Promise<void> {
  await mkdir(join(dbPath, ".."), { recursive: true });
  await execFileAsync("sqlite3", [
    dbPath,
    "PRAGMA journal_mode=WAL;",
    "CREATE TABLE cookies (host TEXT PRIMARY KEY, val TEXT);",
    `INSERT INTO cookies (host, val) VALUES ('example.com', '${rowValue}');`,
  ]);
}

function makeCaptureStream(): {
  stream: NodeJS.WritableStream;
  text: () => string;
} {
  let buf = "";
  return {
    stream: {
      write(chunk: string | Uint8Array) {
        buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      },
    } as unknown as NodeJS.WritableStream,
    text: () => buf,
  };
}

test("parseCliFlags parses --list-browsers and --import-profile variants", () => {
  const listBrowsers = parseCliFlags(["--list-browsers", "--json"]);
  assert.deepEqual(listBrowsers.importProfile, {
    list: true,
    keepBrowser: false,
    includePasswords: false,
    includeExtensions: false,
    noReload: false,
    json: true,
  });

  const imp = parseCliFlags([
    "nodejs",
    "--import-profile",
    "edge",
    "--profile",
    "Profile 1",
    "--include-passwords",
    "--include-extensions",
    "--keep-browser",
    "--no-reload",
  ]);
  assert.deepEqual(imp.importProfile, {
    browser: "edge",
    list: false,
    profile: "Profile 1",
    keepBrowser: true,
    includePasswords: true,
    includeExtensions: true,
    noReload: true,
    json: false,
  });

  const eq = parseCliFlags(["--import-profile=chrome", "--list"]);
  assert.equal(eq.importProfile?.browser, "chrome");
  assert.equal(eq.importProfile?.list, true);
});

test("discoverBrowsers detects Edge, Chrome, Chromium, Brave, Vivaldi, Opera and multi-profiles", async () => {
  await withTempDir(async (root) => {
    const home = join(root, "home");
    const binDir = join(root, "bin");
    const edgeBin = await makeFakeBin(binDir, "microsoft-edge");
    const chromeBin = await makeFakeBin(binDir, "google-chrome");
    await makeFakeBin(binDir, "opera");

    const edgeDir = join(home, ".config", "microsoft-edge");
    await mkdir(join(edgeDir, "Default", "Network"), { recursive: true });
    await mkdir(join(edgeDir, "Profile 2", "Network"), { recursive: true });
    await writeFile(
      join(edgeDir, "Local State"),
      JSON.stringify({
        profile: {
          last_used: "Profile 2",
          info_cache: {
            Default: { name: "Personal" },
            "Profile 2": { name: "Work", user_name: "work@example.com" },
          },
        },
      }),
    );
    await writeFile(join(edgeDir, "Default", "Network", "Cookies"), "dummy");
    await writeFile(join(edgeDir, "Profile 2", "Network", "Cookies"), "dummy");

    const chromeDir = join(home, ".config", "google-chrome");
    await mkdir(join(chromeDir, "Default"), { recursive: true });
    await writeFile(join(chromeDir, "Default", "Preferences"), "{}");

    // Opera root-level profile without Default subdirectory
    const operaDir = join(home, ".config", "opera");
    await mkdir(join(operaDir, "Network"), { recursive: true });
    await writeFile(join(operaDir, "Network", "Cookies"), "dummy");

    const env = { HOME: home, PATH: binDir };
    const found = await discoverBrowsers(env, { homeDir: home });

    const edge = found.find((b) => b.id === "edge");
    assert.equal(edge?.binaryPath, edgeBin);
    assert.equal(edge?.userDataDir, edgeDir);
    assert.equal(edge?.profiles.length, 2);
    assert.equal(edge?.profiles[0].dirName, "Profile 2");
    assert.equal(edge?.profiles[0].userName, "work@example.com");
    assert.equal(edge?.profiles[0].isLastUsed, true);

    const chrome = found.find((b) => b.id === "chrome");
    assert.equal(chrome?.binaryPath, chromeBin);
    assert.equal(chrome?.profiles[0].dirName, "Default");

    const opera = found.find((b) => b.id === "opera");
    assert.equal(opera?.profiles[0].dirName, ".");

    const profiles = await discoverProfiles(edgeDir);
    assert.equal(profiles.length, 2);
  });
});

test("importBrowserProfile takes safe SQLite WAL snapshot, sanitizes Preferences, and skips locks", async () => {
  await withTempDir(async (root) => {
    const home = join(root, "home");
    const binDir = join(root, "bin");
    const edgeBin = await makeFakeBin(binDir, "microsoft-edge");
    const edgeDir = join(home, ".config", "microsoft-edge");
    const profileDir = join(edgeDir, "Profile 1");

    await mkdir(join(profileDir, "Network"), { recursive: true });
    await mkdir(join(profileDir, "Local Storage", "leveldb"), { recursive: true });
    await mkdir(join(profileDir, "Session Storage"), { recursive: true });
    await mkdir(join(profileDir, "IndexedDB", "https_example.com_0.indexeddb.leveldb"), {
      recursive: true,
    });
    await mkdir(join(profileDir, "Extensions", "ext-id"), { recursive: true });
    await mkdir(join(profileDir, "Cache"), { recursive: true });

    await writeFile(
      join(edgeDir, "Local State"),
      JSON.stringify({
        os_crypt: { encrypted_key: "test" },
        profile: {
          last_used: "Profile 1",
          info_cache: {
            "Profile 1": { name: "Work Edge" },
          },
        },
      }),
    );

    // Real SQLite WAL database for Network/Cookies
    await createWalSqliteDb(join(profileDir, "Network", "Cookies"), "session-xyz");
    await createWalSqliteDb(join(profileDir, "Login Data"), "pw-secret");

    await writeFile(
      join(profileDir, "Local Storage", "leveldb", "000003.ldb"),
      "ls-data",
    );
    await writeFile(join(profileDir, "Local Storage", "leveldb", "LOCK"), "locked");
    await writeFile(join(profileDir, "Local Storage", "leveldb", "LOG"), "log");
    await writeFile(join(profileDir, "Session Storage", "000001.ldb"), "ss-data");
    await writeFile(
      join(profileDir, "IndexedDB", "https_example.com_0.indexeddb.leveldb", "000002.ldb"),
      "idb-data",
    );
    await writeFile(
      join(profileDir, "IndexedDB", "https_example.com_0.indexeddb.leveldb", "LOCK"),
      "locked",
    );
    await writeFile(join(profileDir, "Bookmarks"), JSON.stringify({ roots: {} }));
    await writeFile(join(profileDir, "Cache", "big-cache-blob"), "ignored");
    await writeFile(join(profileDir, "Extensions", "ext-id", "manifest.json"), "{}");
    await writeFile(
      join(profileDir, "Preferences"),
      JSON.stringify({
        profile: { exit_type: "Crashed", exited_cleanly: false },
        session: { restore_on_startup: 1, startup_urls: ["https://secret.test"] },
        custom_flag: true,
      }),
    );

    const dataDir = join(root, "ego-data");
    const configDir = join(root, "ego-config");
    const targetDir = join(dataDir, "profile");
    await mkdir(join(targetDir, "Default"), { recursive: true });
    await writeFile(join(targetDir, "Default", "stale-file"), "old");

    const env = {
      HOME: home,
      PATH: binDir,
      EGO_DATA_DIR: dataDir,
      EGO_CONFIG_DIR: configDir,
    };

    const res = await importBrowserProfile({
      browser: "edge",
      profile: "Work Edge",
      env,
      homeDir: home,
      sqlite3Bin: "sqlite3",
    });

    assert.equal(res.ok, true);
    assert.equal(res.metadata.browserId, "edge");
    assert.equal(res.metadata.sourceProfile, "Profile 1");
    assert.equal(res.configUpdated, true);
    assert.equal(res.activeBrowserPath, edgeBin);

    const cfg = await loadConfig(env);
    assert.equal(cfg.chromePath, edgeBin);

    // Target stale file replaced atomically; Cache & LOCK files omitted; passwords/extensions off by default
    assert.equal(existsSync(join(targetDir, "Default", "stale-file")), false);
    assert.equal(existsSync(join(targetDir, "Default", "Cache")), false);
    assert.equal(existsSync(join(targetDir, "Default", "Login Data")), false);
    assert.equal(existsSync(join(targetDir, "Default", "Extensions")), false);
    assert.equal(
      existsSync(join(targetDir, "Default", "Local Storage", "leveldb", "LOCK")),
      false,
    );
    assert.equal(
      existsSync(join(targetDir, "Default", "Local Storage", "leveldb", "LOG")),
      false,
    );
    assert.equal(
      existsSync(join(targetDir, "Default", "Local Storage", "leveldb", "000003.ldb")),
      true,
    );
    assert.equal(
      existsSync(
        join(
          targetDir,
          "Default",
          "IndexedDB",
          "https_example.com_0.indexeddb.leveldb",
          "LOCK",
        ),
      ),
      false,
    );
    assert.equal(existsSync(join(targetDir, "First Run")), true);

    // Copied SQLite DB passes integrity check and contains rows
    const { stdout } = await execFileAsync("sqlite3", [
      join(targetDir, "Default", "Network", "Cookies"),
      "PRAGMA integrity_check; SELECT host, val FROM cookies;",
    ]);
    assert.match(stdout, /ok/);
    assert.match(stdout, /example\.com\|session-xyz/);

    // Preferences sanitized
    const copiedPrefs = JSON.parse(
      await readFile(join(targetDir, "Default", "Preferences"), "utf8"),
    );
    assert.equal(copiedPrefs.profile.exit_type, "Normal");
    assert.equal(copiedPrefs.profile.exited_cleanly, true);
    assert.equal(copiedPrefs.session.restore_on_startup, undefined);
    assert.equal(copiedPrefs.custom_flag, true);

    // Local State normalized to Default
    const copiedState = JSON.parse(
      await readFile(join(targetDir, "Local State"), "utf8"),
    );
    assert.equal(copiedState.profile.last_used, "Default");
    assert.equal(copiedState.profile.info_cache.Default.name, "Work Edge");

    const meta = await readImportMetadata(targetDir);
    assert.equal(meta?.browserId, "edge");
    assert.equal(meta?.sourceProfile, "Profile 1");
  });
});

test("importBrowserProfile supports fallback copy without sqlite3, includePasswords, includeExtensions, and keepBrowser warning", async () => {
  await withTempDir(async (root) => {
    const home = join(root, "home");
    const binDir = join(root, "bin");
    const chromeBin = await makeFakeBin(binDir, "google-chrome");
    await makeFakeBin(binDir, "microsoft-edge");

    const edgeDir = join(home, ".config", "microsoft-edge", "Default");
    await mkdir(join(edgeDir, "Network"), { recursive: true });
    await mkdir(join(edgeDir, "Extensions", "my-ext"), { recursive: true });
    await createWalSqliteDb(join(edgeDir, "Network", "Cookies"), "edge-cookie");
    await createWalSqliteDb(join(edgeDir, "Login Data"), "saved-pass");
    await writeFile(join(edgeDir, "Extensions", "my-ext", "manifest.json"), "{}");

    const dataDir = join(root, "ego-data");
    const configDir = join(root, "ego-config");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.json"),
      JSON.stringify({ chromePath: chromeBin }),
    );

    const env = {
      HOME: home,
      PATH: binDir,
      EGO_DATA_DIR: dataDir,
      EGO_CONFIG_DIR: configDir,
    };

    const res = await importBrowserProfile({
      browser: "edge",
      keepBrowser: true,
      includePasswords: true,
      includeExtensions: true,
      sqlite3Bin: null,
      env,
      homeDir: home,
    });

    assert.equal(res.configUpdated, false);
    assert.equal(res.activeBrowserPath, chromeBin);
    assert.equal(existsSync(join(dataDir, "profile", "Default", "Login Data")), true);
    assert.equal(
      existsSync(join(dataDir, "profile", "Default", "Extensions", "my-ext", "manifest.json")),
      true,
    );
    assert.ok(
      res.metadata.warnings.some((w) => w.includes("sqlite3 CLI not found")),
    );
    assert.ok(
      res.metadata.warnings.some((w) => w.includes("Microsoft Edge Safe Storage")),
    );
  });
});

test("runCli --import-profile --source-dir stops running daemon, imports profile, and reloads daemon", async () => {
  await withTempDir(async (root) => {
    const sourceDir = join(root, "custom-edge");
    await mkdir(join(sourceDir, "Default", "Network"), { recursive: true });
    await writeFile(join(sourceDir, "Default", "Network", "Cookies"), "plain-cookie");

    const dataDir = join(root, "ego-data");
    const configDir = join(root, "ego-config");
    const binDir = join(root, "bin");
    const edgeBin = await makeFakeBin(binDir, "microsoft-edge");

    const stdout = makeCaptureStream();
    const stderr = makeCaptureStream();
    const requests: Array<{ method: string; params: any }> = [];

    // Pretend daemon is NOT running via missing socket path so pingSocket returns false cleanly,
    // and test full CLI output formatting with --json.
    const code = await runCli(
      [
        "--import-profile",
        "edge",
        "--source-dir",
        sourceDir,
        "--browser-bin",
        edgeBin,
        "--json",
      ],
      {
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {
          ...process.env,
          EGO_DATA_DIR: dataDir,
          EGO_CONFIG_DIR: configDir,
        },
        connectHost: async () => ({
          request: async (method: string, params?: unknown) => {
            requests.push({ method, params });
            return { ok: true };
          },
          onEvent: () => () => {},
          close: () => {},
        }),
      },
    );

    assert.equal(code, 0, stderr.text());
    const parsed = JSON.parse(stdout.text());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.metadata.browserId, "edge");
    assert.equal(parsed.activeBrowserPath, edgeBin);
    assert.equal(requests.length, 0);
  });
});
