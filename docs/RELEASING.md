# Releasing VibeOps

## Updater keys: where each half goes

`npx tauri signer generate` produces a keypair. The two halves have very different handling:

- **Private key + its password: never enter this repository.** Not in `.env`, not in `.env.example`, not in `tauri.conf.json`, not in any committed file. Keep them in your password manager, and add them to GitHub Actions secrets as `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` for CI builds. For local release builds, set the same two names as environment variables in the shell that runs `tauri build` — the Tauri CLI reads them automatically. Losing this key means shipped apps can never verify another update; treat it like a code-signing cert.
- **Public key: committed to the repo.** It goes in `app/src-tauri/tauri.conf.json` under `plugins.updater.pubkey`, next to the update-manifest `endpoints` URL, once an update-hosting location exists (GitHub Releases works: point the endpoint at a `latest.json` asset). Until an endpoint exists, leave the updater unconfigured — a pubkey without an endpoint does nothing.

Enable order when ready: add `tauri-plugin-updater` (Cargo + builder + capability, same pattern as the dialog plugin), set `pubkey` + `endpoints`, export the two env vars, build. The build output then includes `.sig` files that shipped apps verify against the committed pubkey.

## Releasing on macOS

## Triggering a Build
The macOS build pipeline can be triggered in two ways:
1. Manually via **workflow_dispatch** in the GitHub Actions tab.
2. Automatically by pushing a tag starting with `v` (e.g., `v1.0.0`).

## Tagged builds (Windows + macOS)
Pushing a tag matching `v*` — or running the **Release build** workflow manually via workflow_dispatch — triggers `.github/workflows/release-build.yml`. It builds the app on `windows-latest` and `macos-latest`, uploads the installers as workflow artifacts, and for tag pushes attaches them (NSIS `.exe` on Windows, `.dmg` on macOS) to a GitHub Release for that tag. When the `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secrets are set the build also emits signed updater artifacts (`.sig`); without them it still succeeds with `createUpdaterArtifacts` disabled, producing unsigned installers. Before any platform builds, the workflow runs the full CI workflow (`ci.yml`: typecheck plus the backend, sidecar and app test suites) on the tagged commit. If it fails, nothing is built or published.

## Before the tag: the automatic tests
A tag publishes nothing while the tests of the same commit are red on GitHub. Push the branch first and look: `gh run list --workflow ci.yml --limit 3`. They run on Linux against Postgres, so a green run on Windows says little about them.

## Before the tag: a trial
`gh workflow run release-build.yml --ref master` tests, builds the packages of all three systems, installs them on real machines (`e2e/installer.mjs`: on Windows the public version and then the update, a crash of the server and of the whole program, a sign-out, removing and installing again) and makes the update file, but publishes nothing. It takes about 25 minutes. The window's code for macOS and Linux is compiled only there, and what the Windows installer does shows only there: the task that starts a crashed program again was never registered from v0.2.0 to v0.3.0.

GitHub's Windows machines bring Visual Studio and all of Microsoft's runtimes, a new computer has none of them. That hid until v0.3.1 that the search model did not load on such a computer, and that the watchdog did nothing where VBScript is missing. Windows Sandbox is one: put `node.exe`, `e2e/installer.mjs` and the new `-setup.exe` into a folder, share it, and run `set GITHUB_ACTIONS=true` and `node installer.mjs <folder with the setup>` in the Sandbox. The installer gets WebView2 from Microsoft there. Like GitHub's machines the Sandbox runs everything as administrator; most people do not: set `EnableLUA` in `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System` to 1, restart the Sandbox from inside and test again. If the Sandbox loses each sign-in, the graphics card of the computer is busy: `Get-PnpDevice -Class Display | Disable-PnpDevice` in the Sandbox helps.

Sometimes GitHub has no Mac free: it gives the macOS test up after 15 minutes ("not acquired by Runner"), and nothing is published. **Re-run failed jobs** then repeats only that test and publishes; the packages of the run are kept.

The update out of the running program has a test of its own, `.github/workflows/update-test.yml`: on all three systems the newest release is installed, a window program of the commit takes the place of its own one and asks the test for updates, "Yes" is pressed, and the release has to run afterwards with all its data. Start it after a change of `app/src/lib/updater.ts`, of `restart` in `lib.rs` or of the update library.

## Before the tag: the update test
People update from an older version with their data. Try that with two server packages, the last public one and the new one:

```
git worktree add --detach ../vibeops-old v0.2.2        # the last public tag; run npm ci there
(cd ../vibeops-old && node scripts/build-server.mjs --out ../old-package)
node scripts/build-server.mjs --out ../new-package
node e2e/upgrade.mjs ../old-package ../new-package
```

It fills a home with the old version, opens it with the new one, goes back to the old one and forward again, and does it once more after the old server was killed while it wrote. It takes about 20 seconds, works in a temporary folder and ends with PASS or FAIL. Last run on 2026-12-27: from v0.1.9, v0.2.0, v0.2.1 and v0.2.2 to `d2cc6a20`, all PASS (the first three run from their source, because their packages need the libraries of their own lockfile).

## The text of the release
It stands in `docs/releases/<tag>.md` and goes public with the packages. A tag without that file publishes nothing. The release becomes public in one step, after the packages of all three systems are built.

## Running the Unsigned App
The current CI pipeline builds an unsigned `.app` bundle for macOS. When you download the artifact and attempt to run it, macOS Gatekeeper may block it.
To open the unsigned app:
1. Right-click the `.app` file and select **Open**.
2. Or, run `xattr -cr /path/to/VibeOps.app` in the terminal to remove the quarantine attribute.

## Future Signing Steps (Owner TODOs)
To distribute a signed and notarized app with auto-update support, the owner needs to perform the following steps:
1. **Cert Import**: Add Apple Developer certificates and credentials to GitHub Secrets (`APPLE_CERTIFICATE`, `APPLE_ID`, `TAURI_SIGNING_PRIVATE_KEY`).
2. **Notarytool**: Ensure the Apple credentials are correct so `tauri` can automatically notarize the app.
3. **Updater Keygen**: Generate Tauri signing keys using `npx tauri signer generate`.
4. **Tauri Config**: Add the updater endpoint and the generated public key to `app/src-tauri/tauri.conf.json`.

## Windows Installer Notes
The NSIS installer automatically closes any running `VibeOps.exe` and `vibeops-server.exe` sidecar from the install directory before installing over an existing install — no manual close needed.

Updating over a running install first calls `POST /system/shutdown` (admin), which checkpoints the embedded database and exits the sidecar cleanly before the installer overwrites `vibeops-server.exe` — avoiding both the file-in-use error and a mid-write force-kill. **This interrupts any in-flight forge run.** On next launch those runs are marked interrupted (not auto-resumed); resume them manually from the Forge screen.

