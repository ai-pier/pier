# Development, Testing & Packaging

**English** · [简体中文](./development.md) · [Home](../README.md) · [Architecture](./architecture.md)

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
# Build CLI (@ai-pier/cli), SDK (@ai-pier/sdk), and Core (@ai-pier/core) tarballs
PIER_PACKAGE_VERSION=0.3.0 pnpm pack:distribution

# Build portable Vue component package (@ai-pier/vue)
pnpm --filter @ai-pier/vue pack:portable
```

Artifacts are written to `dist/packages/` (and `packages/vue/dist/` for Vue).

## Monorepo Layout

| Path             | Responsibility                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`  | Core domain contracts, `PierService`, timeline/live reducers, agent compact view, `RuntimeExtension` v1                   |
| `packages/sdk`   | Typed `PierClient`, local auth helper (`/local`), MCP server config builder, TanStack Query lifecycle (`/lifecycle`)      |
| `packages/react` | React 19 `MessageFlow`, `RunningBar`, `TurnImages`, `CardHost`, QuickJS `HtmlPreview`                                     |
| `packages/vue`   | Vue 3 (`>= 3.3.8`) wrappers, scoped slots, custom card registry, `HtmlPreview`                                            |
| `packages/setup` | Portable `install.sh` for macOS & Linux                                                                                   |
| `apps/daemon`    | Fastify HTTP/SSE/WSS server, SQLite journal & share auth, multi-device hub/node, CLI, stdio MCP server                    |
| `apps/web`       | Reference Web Showcase (Console + Cross-Device `@session` Context Handoff, Mesh, Share Dialog, Isolated Guest Share Page) |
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

## Debugging Commands

```sh
pnpm pier doctor
pnpm pier list
pnpm pier show '<SESSION_ID>'
printf '%s' 'Follow-up check' | pnpm pier send '<SESSION_ID>'
pnpm pier trace '<OPERATION_ID>'
```

Structured server logs correlate HTTP calls by `reqId` and delivery attempts by `operationId` without logging prompts, transcripts, or bearer tokens.
