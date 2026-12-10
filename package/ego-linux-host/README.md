# ego-linux-host

ego-shaped Linux host for ego lite: a long-lived Chromium supervisor plus CLI shim so agents can run `ego-browser` heredocs against a shared browser on Linux/WSL.

This is **not** the Citro/macOS ego app. It is an OSS-friendly host that approximates the ego product model (shared profile/logins, Task Spaces as tab sets + ownership, CDP-only) on stock Chromium.

**Design spec:** [`docs/superpowers/specs/2026-07-23-ego-linux-host-design.md`](../../docs/superpowers/specs/2026-07-23-ego-linux-host-design.md)

## Status

MVP host: daemon, CDP bridge, Task Spaces, CLI shim, doctor diagnostics, stale-socket recovery, and Chrome respawn on next ensure. Agent navigation reuses an existing same-origin tab before creating another one. Startup reconciliation drops persisted references to closed tabs and keeps user-owned tabs outside agent spaces.

**MVP acceptance (2026-07-23):** manual checklist PASS on Linux headed Chrome — `ego-browser` on PATH, `--doctor` healthy, example.com smoke (title + snapshot), user-tab isolation, two-space disjoint tabs, space reuse by name, handoff → `EGO_TASK_SPACE_USER_IN_CONTROL` → `takeOver` recovery, `package/ego-browser` and `package/ego-linux-host` unit tests green.

## Requirements

- Linux (or WSL with Linux-side Chrome/Chromium)
- Node.js ≥ 22
- ESM only
- Chrome/Chromium for a live browser (not required for unit tests)

## Install (recommended)

From the monorepo root, use the skill installer (builds harness + host, symlinks `ego-browser` into `~/.local/bin`, creates data dirs, detects Chrome, runs `--doctor`):

```bash
bash skills/ego-browser/scripts/install-linux.sh
```

Notes:

- This is the **ego-shaped Linux host**, not the Citro/macOS ego lite DMG. Do not run `skills/ego-browser/scripts/install.sh` on Linux.
- Ensure `~/.local/bin` is on your `PATH` (`export PATH="$HOME/.local/bin:$PATH"`).
- Headed: prefer WSLg / native display (`DISPLAY` set). Headless: `export EGO_HEADLESS=1`.
- Non-standard Chrome/Edge/Chromium: `export EGO_CHROME_PATH=/path/to/browser`.
- **Login-state migration (`--import-profile`)**: supports `edge`, `chrome`, `chromium`, `brave`, `vivaldi`, `opera` (plus `edge-beta` / `chrome-beta` / `--source-dir`). Uses `sqlite3 -readonly` online `.backup` when available and updates `config.json` `chromePath` so Linux keyring-encrypted cookies decrypt natively.

Details and troubleshooting: [`skills/ego-browser/references/install.md`](../../skills/ego-browser/references/install.md) (section **Install steps (Linux / WSL)**).

Manual alternative (same outcome as the installer steps):

```bash
cd package/ego-browser && npm ci && npm run build
cd ../ego-linux-host && npm ci && npm run build
mkdir -p ~/.local/bin ~/.local/share/ego-lite
ln -sfn "$(pwd)/bin/ego-browser.mjs" ~/.local/bin/ego-browser
export PATH="$HOME/.local/bin:$PATH"
ego-browser --doctor
```

## Build and test

```bash
npm install
npm run build     # esbuild: src/**/*.ts → dist/
npm run typecheck
npm test          # build + typecheck + node --test dist/**/*.test.js
```

Default `npm test` is Chrome-free. Opt-in E2E (example.com title + snapshot) is gated on `EGO_LINUX_E2E=1`.

### End-to-end smoke

Full smoke needs:

1. Built helper harness: `cd package/ego-browser && npm ci && npm run build` (produces `dist/src/run.js`)
2. Chrome/Chromium on `PATH`, or `EGO_CHROME_PATH`
3. A display (`DISPLAY` set) for headed mode, or `EGO_HEADLESS=1`

```bash
# from package/ego-linux-host
./scripts/smoke.sh
# or
EGO_LINUX_E2E=1 npm test
```

Without Chrome + display, skip the smoke script; unit/integration tests still pass.

## Path defaults

| Helper                | Env override        | Default                                                |
| --------------------- | ------------------- | ------------------------------------------------------ |
| `defaultDataDir()`    | `EGO_DATA_DIR`      | `$XDG_DATA_HOME/ego-lite` or `~/.local/share/ego-lite` |
| `defaultConfigDir()`  | `EGO_CONFIG_DIR`    | `$XDG_CONFIG_HOME/ego-lite` or `~/.config/ego-lite`    |
| `defaultProfileDir()` | `EGO_USER_DATA_DIR` | `<dataDir>/profile`                                    |
| `defaultSocketPath()` | `EGO_HOST_SOCK`     | `<dataDir>/host.sock`                                  |
| `defaultCdpPort()`    | `EGO_CDP_PORT`      | `9222`                                                 |

## Diagnostics (`ego-browser --doctor`)

Reports (among others): `chromePath`, `chromeRunning`, `chromeError`, `cdpPort`, `cdpUp`, `profileDir`, `socketPath`, `daemonPid`, `spaceCount`, `selectedSpace`, `headless`, `displayEnv`, `importedProfile`, `harnessPath`.

Hardening behavior:

- **No Chrome at all**: the daemon still starts, `--doctor` answers with `cdpUp: false` and `chromeError` naming the cause. Diagnostics must not depend on the thing they diagnose.
- **Stale socket**: if `host.sock` exists but ping fails, the CLI unlinks it and restarts the daemon.
- **Chrome death**: the next ego RPC that needs the browser re-runs `ensureChrome` (attach if CDP is back, otherwise respawn). Failures surface as `EGO_BROWSER_UNAVAILABLE` with clear text.

### Reloading configuration (`ego-browser --reload`)

The CLI resolves the current effective host configuration and sends it with `--reload`.

- Changes to `headless`, `chromePath`, `userDataDir`, or `cdpPort` restart Chromium while preserving task spaces.
- If those browser-launch fields are unchanged, reload only reconnects the CDP browser connection.
- If the restart fails, reload reports `EGO_BROWSER_UNAVAILABLE`.

### Migrating login state (`ego-browser --import-profile`)

```bash
ego-browser --list-browsers
ego-browser --import-profile edge
ego-browser --import-profile chrome --profile "Profile 1"
ego-browser --import-profile auto --include-passwords --include-extensions
```

- Copies `Network/Cookies`, `Cookies`, `Local Storage/leveldb`, `Session Storage`, `IndexedDB`, `SharedStorage`, `WebStorage`, `Bookmarks`, `Web Data`, sanitized `Preferences`, and `Local State` into `<dataDir>/profile` via an atomic staged swap.
- Snapshots SQLite files using `sqlite3 -readonly ... ".backup ..."` when `sqlite3` is installed (falling back to file + `-wal`/`-shm` copy).
- Updates `~/.config/ego-lite/config.json` (`chromePath`) to match the imported browser family unless `--keep-browser` is passed, preserving Linux OS keyring cookie decryption (`Microsoft Edge Safe Storage`, `Chrome Safe Storage`, etc.).
- If `ego-linux-hostd` is already running, stops the managed browser first, swaps the profile, and restarts it with `reload` (`forceRestart: true`) unless `--no-reload` is passed.

## Source layout

```text
package/ego-linux-host/
  package.json
  tsconfig.json
  scripts/build.mjs
  bin/
    ego-browser.mjs
    ego-linux-hostd.mjs
  src/
    *.ts
  dist/                 # build output (gitignored)
```

## Related

- Helper harness: [`package/ego-browser`](../ego-browser)
- Agent skill: [`skills/ego-browser`](../../skills/ego-browser)
