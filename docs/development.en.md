# Development, Testing & Automated Releases

**English** · [简体中文](./development.md) · [Quick Start](../examples/README.md) · [Architecture](./architecture.md) · [API Reference](./api.en.md)

**For contributors and offline/custom-overlay deployments: Node.js `>= 24.12` + pnpm, serial test gates, and passwordless OIDC releases.**

| Task                     | One-Line Command                                                           | Notes                                                                  |
| ------------------------ | -------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **Local dev workspace**  | `pnpm install --frozen-lockfile && pnpm build && pnpm start`               | Run `pnpm open` in a second terminal or open `/examples/`              |
| **Serial verification**  | `pnpm format:check && pnpm build && pnpm test`                             | Runner enforces `--test-concurrency=1`; run one test command at a time |
| **Pack & static portal** | `PIER_PACKAGE_VERSION=0.16.36 pnpm pack:distribution` / `pnpm build:pages` | Outputs all 17 `@ai-pier/*` tarballs or the static GitHub Pages portal |

## Local Development

Requires **Node.js `>= 24.12`** and the `pnpm` version specified in root `package.json` (`packageManager`).

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

In a second terminal, run `pnpm open` to open the authenticated workspace, or visit `http://127.0.0.1:4477/examples/` to develop and test the UI against the zero-dependency public fixture.

## Building Distribution Packages

```sh
# Pack all 17 @ai-pier/* distribution tarballs into dist/packages/ (release & public package gates)
PIER_PACKAGE_VERSION=0.11.0 pnpm pack:distribution

# Pack only cli + all 10 official plugins into dist/local-packages/ for local deploys (skips external libraries & .d.ts; blocked in CI)
PIER_PACKAGE_VERSION=0.11.0-local.1 pnpm pack:local

# Skip duplicate tsc when `pnpm build` already passed
PIER_PACKAGE_VERSION=0.11.0-local.1 PIER_PACK_SKIP_TYPECHECK=1 pnpm pack:local

# Build standalone portable Vue component package into packages/vue/dist/
pnpm --filter @ai-pier/vue pack:portable
```

`pnpm pack:distribution` packs all 17 `@ai-pier/*` distribution packages (`core`, `sdk`, `hub`, `react`, `vue`, `cli`, `setup`, `plugin-matters`, `plugin-terminal`, `plugin-preview`, `plugin-usage`, `plugin-files`, `plugin-git`, `plugin-screen`, `plugin-cron`, `plugin-notify`, `plugin-sync`) into `dist/packages/` with the `repository`, `homepage`, and `bugs` metadata required by npm Sigstore Provenance.

`pnpm pack:local` is strictly for local machine deploys: it always builds all plugin web assets first, then bundles `cli` (inlining `core/sdk/react/vue` sources and fresh Web assets) plus all 10 official plugins into an isolated `dist/local-packages/` directory (clearing stale `.tgz` archives before writing), while skipping external library packages (`core/sdk/hub/react/vue/setup`) and `.d.ts` declaration bundling. Because `--local` bypasses the React/Vue export and external dependency gates, it fails closed when `CI=true` or `GITHUB_ACTIONS=true`; run the full `pnpm pack:distribution` before releasing or changing public package exports.

The `matters` plugin includes Pilot Mode, dispatch presets and role prompts. Experimental features are off by default. In Pilot Mode, Pilot leads use Git worktree isolation by default when dispatching writable tasks on the local device.

## Automated OIDC Releases and Collaborator Publishing

Both the main repository (`ai-pier/pier`) and the runtime extensions repository (`ai-pier/runtime-extensions`) publish to npmjs via **GitHub Actions OIDC Trusted Publishing** (`id-token: write` with `npm publish --provenance` Sigstore attestations), completely decoupled from any personal npm account:

- **Self-service for collaborators**: **Any collaborator with repository `write` permission** can publish directly after merging into `main` by pushing a Git tag or running `workflow_dispatch` — **no `npm login`, no personal npm token, and no 2FA required**.
- **Automatic dist-tag routing**: Stable semver versions (e.g. `v0.10.1` / `0.10.1`) automatically publish to the `latest` dist-tag; prerelease versions containing `-` (e.g. `v0.10.1-rc.1` / `0.10.1-beta.1`) automatically publish to `next`.
- **Full CI gates & idempotent retries**: Each release workflow verifies `npm >= 11.5.1` and executes the complete verification pipeline before publishing (`format:check`, `build`, `build:pages`, Playwright Chromium install, `pnpm test`, and `pack:distribution` in `ai-pier/pier`; cloning latest `ai-pier/pier` `main`, full build, and `node scripts/verify.mjs` in `ai-pier/runtime-extensions`). Before publishing each tarball, CI checks `npm view` and automatically skips versions already present on npmjs, making retries idempotent.

### Published Packages & Versioning Model

| Repository                                                                    | Workflow File                   | Versioning Model                         | Published Packages                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------- | ------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`ai-pier/pier`](https://github.com/ai-pier/pier)                             | `.github/workflows/release.yml` | Unified semver across all 17 packages    | `@ai-pier/core`, `@ai-pier/sdk`, `@ai-pier/hub`, `@ai-pier/react`, `@ai-pier/vue`, `@ai-pier/cli`, `@ai-pier/setup`, `@ai-pier/plugin-matters`, `@ai-pier/plugin-terminal`, `@ai-pier/plugin-preview`, `@ai-pier/plugin-usage`, `@ai-pier/plugin-files`, `@ai-pier/plugin-git`, `@ai-pier/plugin-screen`, `@ai-pier/plugin-cron`, `@ai-pier/plugin-notify`, `@ai-pier/plugin-sync` |
| [`ai-pier/runtime-extensions`](https://github.com/ai-pier/runtime-extensions) | `.github/workflows/release.yml` | Independent semver across the 5 packages | `@ai-pier/runtime-codex`, `@ai-pier/runtime-claude`, `@ai-pier/runtime-agy`, `@ai-pier/runtime-agy-app`, `@ai-pier/runtime-acp`                                                                                                                                                                                                                                                    |

### Method 1: Push a Git Tag (Recommended)

#### Main repository `ai-pier/pier` (publishes all 17 packages at one unified version)

```sh
git checkout main
git pull --ff-only
git tag v<semver>
git push origin v<semver>
```

For example, push `v0.10.1` for a stable `latest` release or `v0.10.1-rc.1` for a `next` prerelease.

#### Extension repository `ai-pier/runtime-extensions` (per-package or unified tag)

Each of the 5 runtime adapter packages maintains its own version. Push a per-package tag when releasing individual adapters, or push `v<semver>` to publish all 5 at the same version:

| Git Tag Pattern     | Target Package(s)                            |
| ------------------- | -------------------------------------------- |
| `codex-v<semver>`   | `@ai-pier/runtime-codex`                     |
| `claude-v<semver>`  | `@ai-pier/runtime-claude`                    |
| `agy-v<semver>`     | `@ai-pier/runtime-agy`                       |
| `agy-app-v<semver>` | `@ai-pier/runtime-agy-app`                   |
| `acp-v<semver>`     | `@ai-pier/runtime-acp`                       |
| `v<semver>`         | All 5 runtime adapter packages at `<semver>` |

```sh
git checkout main
git pull --ff-only
git tag codex-v<semver>
git push origin codex-v<semver>
```

### Method 2: GitHub Actions UI / `gh workflow run` (Supports `dry_run`)

Trigger **Actions → Release Packages to npm** (or **Release Runtime Packages to npm** in `ai-pier/runtime-extensions`) from the GitHub UI or via `gh workflow run`. Pass `version` **without a leading `v`**. Setting `dry_run=true` runs the entire test, build, pack, and `npm publish --dry-run` pipeline without publishing to npmjs.

#### Main repository `ai-pier/pier`

```sh
# 1. Dry-run full verification, packing, and npm publish --dry-run
gh workflow run release.yml -R ai-pier/pier -f version=<semver> -f dry_run=true

# 2. Publish all 17 packages
gh workflow run release.yml -R ai-pier/pier -f version=<semver> -f dry_run=false
```

#### Extension repository `ai-pier/runtime-extensions`

`target` accepts `all`, `codex`, `claude`, `agy`, `agy-app`, or `acp`:

```sh
# 1. Dry-run a single adapter or all adapters
gh workflow run release.yml -R ai-pier/runtime-extensions -f target=codex -f version=<semver> -f dry_run=true

# 2. Publish the selected runtime package(s)
gh workflow run release.yml -R ai-pier/runtime-extensions -f target=<all|codex|claude|agy|agy-app|acp> -f version=<semver> -f dry_run=false
```

### Critical Release Caveats

#### 1. Cross-Repository Ordering (Release `ai-pier/pier` First)

Whenever a change touches `@ai-pier/core` contracts or shared protocol types, **merge and release `ai-pier/pier` first**, and only then trigger the `ai-pier/runtime-extensions` release. The extension repository's `release.yml` automatically clones the latest `main` of `ai-pier/pier` into `../pier` (`PIER_CORE_DIR=../pier`) to run TypeScript compilation and `node scripts/verify.mjs` integration checks before packing and publishing.

#### 2. GitHub Multi-Tag Push Limit (> 3 Tags) & Concurrency Queue

- GitHub suppresses `push` workflow triggers when **more than 3 tags are pushed in a single `git push`**.
- In addition, `release.yml` configures a serial `concurrency` group (`cancel-in-progress: false`), which keeps at most **1 running job + 1 pending queued job**. Queuing a 3rd run while one is running and one is waiting causes GitHub to automatically cancel the intermediate pending run.
- **Best practice**: When publishing multiple runtime packages with independent versions, trigger them **one at a time or at most 2 per batch**, and wait for the current batch to finish before starting the next (or push a single `v<semver>` / run `target=all` if all runtime adapter packages share the same version).

#### 3. Bootstrapping a Brand-New Package Name (One-Time Setup)

Only when a repository introduces a **brand-new package name that has never existed on npmjs before** does an npm organization admin need to perform a one-time bootstrap:

1. **Create the initial package**: Publish the first version on npmjs once (either manually or by temporarily setting an `NPM_TOKEN` repository secret and removing it afterward — `release.yml` uses `secrets.NPM_TOKEN` only when present and defaults to native OIDC otherwise).
2. **Bind the Trusted Publisher**: In npmjs under the package's **Settings → Publishing access / Trusted Publisher**, add a GitHub Actions Trusted Publisher with Organization `ai-pier`, Repository `pier` (or `runtime-extensions`), Workflow filename `release.yml`, Environment left **blank**, and both `Allow npm publish` and `Allow npm dist-tag` checked.
3. **Verify package metadata to avoid HTTP 422**: Confirm that the generated `package.json` (from `scripts/build-distributions.mjs` / `packages/vue/build-package.mjs` in `ai-pier/pier`, or `scripts/build-runtime.mjs` in `ai-pier/runtime-extensions`) contains matching `repository`, `homepage`, and `bugs` fields — otherwise `npm publish --provenance` fails with **HTTP 422**.

Once this one-time binding is done, all future releases of that package work permanently via passwordless OIDC for every collaborator with repository `write` access.

## Monorepo Layout

| Path             | Responsibility                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`  | Core domain contracts, `PierService`, timeline/live reducers, agent compact view, `RuntimeExtension` v1                   |
| `packages/sdk`   | Typed `PierClient`, local auth helper (`/local`), MCP server config builder, TanStack Query lifecycle (`/lifecycle`)      |
| `packages/hub`   | Embeddable multi-user Hub server (`createPierHub`) with pluggable auth policy, device enrollment, grants, and event hooks |
| `packages/react` | React 19 `MessageFlow`, `RunningBar`, `TurnImages`, `CardHost`, QuickJS `HtmlPreview`                                     |
| `packages/vue`   | Vue 3 (`>= 3.3.8`) wrappers, scoped slots, custom card registry, `HtmlPreview`                                            |
| `packages/setup` | Portable `install.sh` for macOS & Linux                                                                                   |
| `plugins/*`      | Official `PierPlugin` v1 capability packages (`@ai-pier/plugin-matters`, `plugin-terminal`, `plugin-preview`)             |
| `apps/daemon`    | Fastify HTTP/SSE/WSS server, SQLite journal & share auth, multi-device hub/node, CLI, stdio MCP server                    |
| `apps/web`       | Reference Web Showcase & Docs Portal (Console, Cross-Device `@session` Handoff, Mesh, Share Dialog, Guest Share Page)     |
| `examples/`      | Runnable TypeScript SDK examples (typechecked via `pnpm typecheck`)                                                       |
| `tests/`         | Serial integration, security isolation, multi-device, and Playwright end-to-end tests                                     |

## Testing & Verification

Run tests serially (only one test command at a time; `pnpm test` automatically passes `--test-concurrency=1`):

```sh
pnpm format:check
pnpm build
pnpm exec playwright install chromium

# Run a single test file
pnpm test tests/session-share.test.ts

# Run the full regression suite
pnpm test
```

If Chromium is pre-installed at a custom path, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

To recapture the three public showcase screenshots in `docs/images/` (using the isolated public fixture only):

```sh
node scripts/capture-example.ts
```

To build the standalone zero-dependency static showcase for GitHub Pages (automatically deployed by `.github/workflows/pages.yml` once the repository is Public and Pages is set to GitHub Actions):

```sh
pnpm build:pages
```

To overlay team-specific guides, quick-start tabs, site badge, and images onto the static docs portal without forking the repository, pass `--docs-overlay` pointing to a directory containing `overlay.json` (or a direct JSON file path):

```sh
node apps/web/build.mjs dist/team-docs --showcase --base / --no-sourcemaps --docs-overlay ./team-overlay
```

`overlay.json` supports `siteBadge`, `extraGroups` (`position: "start" | "end"`), `extraDocs` (relative Markdown files and optional `sourceUrl`), `extraQuickStartTabs`, `hiddenQuickStartTabIds` (hide specific built-in Quick Start tabs), `replaceQuickStartTabs` (when `true` with non-empty `extraQuickStartTabs`, show only overlay tabs), and `extraImagesDir`, merging them into `docs-bundle.json`, `docs-overlay.json`, and `images/` without exposing local filesystem paths.

## Debugging Commands

```sh
pnpm pier doctor
pnpm pier list
pnpm pier show '<SESSION_ID>'
printf '%s' 'Follow-up check' | pnpm pier send '<SESSION_ID>'
pnpm pier trace '<OPERATION_ID>'
```

Structured server logs correlate HTTP calls by `reqId` and delivery attempts by `operationId` without logging prompts, transcripts, or bearer tokens.
