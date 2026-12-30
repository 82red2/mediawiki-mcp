# mediawiki-mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server for [MediaWiki](https://www.mediawiki.org/). It exposes MediaWiki page search, retrieval, and maintenance (edit, delete, move) capabilities as MCP tools that any MCP-compatible AI client can invoke.

## AI Disclosure

This project was created for use with my personal stack. Most of the code is AI-generated. Review and test it before using it with your own wiki, especially before running any write operation.

## Features

- Full-text page search
- Single page retrieval by title
- Page edit or creation by title with dry-run/confirm safety flag
- Page delete with dry-run/confirm safety flag
- Page move/rename with dry-run/confirm safety flag
- Media management (v0.1.0):
  - File discovery: `list-files`, `list-page-files`, `find-duplicate-files`
  - File metadata: `get-file-info` (current metadata + version history + thumbnails), `get-file-usage`
  - File upload: `upload-file` from base64, configured local roots, or allowlisted HTTPS URLs; `complete-file-upload` for warned/stashed uploads
  - File editing: `revert-file` to archived versions; File-page descriptions via `edit-page`; renames via `move-page` with SHA-1 guards
  - File deletion: `delete-page` on `File:` titles with usage/version preview and `acknowledgeUsage`
  - File download: `download-file` (current or archived bytes, credential-safe)
- Two transport modes: stdio (local) and Streamable HTTP (remote)
- Request hardening: timeouts, bounded retries, byte caps, `maxlag`, CSRF auto-refresh, structured errors, and per-attempt conflict guards on every mutation

## Prerequisites

- Node.js >= 24.0.0
- A running MediaWiki instance
- A bot password or user account with edit, delete, and move permissions (write mode only)

For write operations, MediaWiki recommends a [bot password](https://www.mediawiki.org/wiki/Manual:Bot_passwords) generated from `Special:BotPasswords`. If your bot password has a separate name (e.g. `mybot@myapp`), pass the full `username` as `mybot@myapp` via `MEDIAWIKI_USERNAME` and the generated password via `MEDIAWIKI_PASSWORD`.

## Setup guide

For a step-by-step walkthrough of creating a MediaWiki bot password, granting permissions, filling in `.env`, and connecting an MCP client, see [`docs/setup.md`](docs/setup.md).

## Installation

### From GitHub Packages (private — recommended for other machines)

`mediawiki-mcp` is published as a private package to the GitHub Packages npm
registry. Installing requires a [classic PAT](https://github.com/settings/tokens)
with `read:packages` (fine-grained tokens are **not** supported).

1. Create `~/.npmrc` on the target machine (user-level, not committed):

   ```
   //npm.pkg.github.com/:_authToken=<your-read:packages-PAT>
   @82red2:registry=https://npm.pkg.github.com
   ```

2. Install globally or run one-off:

   ```bash
   # global install
   npm install -g @82red2/mediawiki-mcp
   mediawiki-mcp        # binary on PATH (shebang → dist/index.js)

   # one-off run (no global install)
   npx @82red2/mediawiki-mcp
   ```

The `package.json` name, version, and `publishConfig` are already wired for
this path; `bin` + the `#!/usr/bin/env node` shebang enable the `npx`/global flow.

### From source (development)

Clone the repository and build from source:

```bash
git clone https://github.com/82red2/mediawiki-mcp.git
cd mediawiki-mcp
npm install
npm run build
```

## Configuration

All configuration is provided through environment variables (or a `.env` file in the working directory). The server uses [Zod](https://zod.dev/) for validation and will fail fast with a clear error if any required value is missing or malformed.

| Variable              | Required | Default        | Description                                                       |
| --------------------- | -------- | -------------- | ----------------------------------------------------------------- |
| `MEDIAWIKI_URL`       | Yes      |                | Base URL of the MediaWiki instance (e.g. `https://wiki.example.com`) |
| `MEDIAWIKI_API_PATH`  | No       | `/w/api.php`   | MediaWiki Action API path (must start with `/`). Common alternatives: `/api.php` for custom short URLs. Verify with `https://YOUR_WIKI_DOMAIN/YOUR_PATH?action=query&meta=siteinfo&format=json`. |
| `MEDIAWIKI_USERNAME`  | Yes*     |                | Bot username or user account for authenticated edits               |
| `MEDIAWIKI_PASSWORD`  | Yes*     |                | Bot password or user account password                             |
| `HOST`                | No       | `0.0.0.0`      | Host to bind the HTTP server (remote mode only)                   |
| `PORT`                | No       | `3001`         | Port for the HTTP server (remote mode only)                       |
| `LOG_LEVEL`           | No       | `info`         | Log level: `fatal`, `error`, `warn`, `info`, `debug`, or `trace` |
| `READ_ONLY`           | No       | `false`        | When `true`, disables all write/mutation tools (see below)        |

\* Required when `READ_ONLY=false`. When `READ_ONLY=true`, credentials are not needed.

Example `.env` file:

```env
MEDIAWIKI_URL=https://wiki.example.com
MEDIAWIKI_USERNAME=MyBot@mediabot
MEDIAWIKI_PASSWORD=very-secret-bot-password
```

If your wiki uses a non-standard Action API path (for example, `https://wiki.example.com/api.php`), add:

```env
MEDIAWIKI_API_PATH=/api.php
```

## Usage

### Running from source

```bash
# stdio mode (default — for local MCP clients)
npm run dev          # development with tsx watch
npm run start:stdio  # production from compiled output

# remote mode (Streamable HTTP)
npm run dev:remote   # development
npm run start:remote # production
```

### Transport modes

**stdio (default)** — Designed for local MCP clients (e.g. Claude Desktop, VS Code Copilot). The server communicates over stdin/stdout. Logging is written to stderr so it never interferes with the MCP message channel.

**remote (`--remote` flag)** — Serves MCP traffic over Streamable HTTP at the `/mcp` endpoint, suitable for remote or networked clients. A health check endpoint is available at `/health` for container orchestration liveness probes.

### Read-only mode

Set `READ_ONLY=true` (or `1`) to run the server without any write/mutation tools. In this mode the following tools are **not** registered: `edit-page`, `delete-page`, and `move-page`. This is useful when exposing the server to untrusted AI clients or public endpoints. `search-pages` and `read-page` remain available.

Logging is written via [Pino](https://getpino.io/), and secrets such as the `MEDIAWIKI_PASSWORD` and `Authorization` header are automatically redacted from log output.

### Client configuration

#### Claude Desktop

Add the following to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mediawiki": {
      "command": "node",
      "args": ["/path/to/mediawiki-mcp/dist/index.js"],
      "env": {
        "MEDIAWIKI_URL": "https://wiki.example.com",
        "MEDIAWIKI_USERNAME": "MyBot@mediabot",
        "MEDIAWIKI_PASSWORD": "very-secret-bot-password"
      }
    }
  }
}
```

If your wiki uses a non-standard Action API path (for example, `https://wiki.example.com/api.php`), add `MEDIAWIKI_API_PATH` to the `env` block:

```json
"MEDIAWIKI_API_PATH": "/api.php"
```

If you installed globally via GitHub Packages (`npm i -g @82red2/mediawiki-mcp`),
use the binary directly instead — no `node` wrapper or absolute path needed:

```json
{
  "mcpServers": {
    "mediawiki": {
      "command": "mediawiki-mcp",
      "env": {
        "MEDIAWIKI_URL": "https://wiki.example.com",
        "MEDIAWIKI_USERNAME": "MyBot@mediabot",
        "MEDIAWIKI_PASSWORD": "very-secret-bot-password"
      }
    }
  }
}
```

#### Remote (Streamable HTTP)

Start the server in remote mode:

```bash
npm run start:remote
```

Then point your MCP client to `http://localhost:3001/mcp`.

### Docker

A multi-stage `Dockerfile` and `docker-compose.yml` are included for self-hosted deployment.

1. Copy `.env.example` to `.env` and fill in `MEDIAWIKI_URL`, `MEDIAWIKI_USERNAME`, and `MEDIAWIKI_PASSWORD`.
2. Build and start the container in remote (Streamable HTTP) mode:

   ```bash
   docker compose up -d --build
   ```

3. Point your MCP client to `http://localhost:3001/mcp`.

The compose file runs the server with `--remote`, exposes port `3001`, maps all documented environment variables from `.env`, and includes a health check against `/health`. Set `READ_ONLY=true` in `.env` to disable write tools in containerized deployments.

## Tools

The server registers the following MCP tools:

### search-pages

Full-text search across the wiki using the MediaWiki Action API (`list=search`). Returns matching pages with title, page ID, snippet, size, and word count. Results are fetched across pages via the API's `continue` mechanism, so the requested `limit` is honored even though MediaWiki clamps the per-request page size to 50 for non-bot users. The response includes a `pagination` field (`{ pagesFetched, exhausted, capped }`) describing how the traversal ended.

| Parameter | Type   | Required | Description                          |
| --------- | ------ | -------- | ------------------------------------ |
| `query`   | string | Yes      | The search query string (min length 1) |
| `limit`   | number | No       | Maximum number of results to return (1–100, default: 10); fetched across pages via API continuation |

### read-page

Read a single wiki page by title. Returns the page title, page ID, rendered HTML content, and the raw wikitext when available.

| Parameter | Type   | Required | Description           |
| --------- | ------ | -------- | --------------------- |
| `title`   | string | Yes      | The page title        |

### edit-page

Create or edit a wiki page by title. Destructive. By default runs in **dry-run** mode — previews the target page, size delta, and added/removed line counts without editing. Set `confirm=true` to actually edit or create the page. `summary` is required.

| Parameter | Type    | Required | Description                                                            |
| --------- | ------- | -------- | ---------------------------------------------------------------------- |
| `title`   | string  | Yes      | The page title                                                         |
| `content` | string  | Yes      | The new page content (wikitext)                                        |
| `summary` | string  | Yes      | Edit summary shown in the page history (required)                       |
| `minor`   | boolean | No       | Mark as a minor edit (default: false)                                  |
| `bot`     | boolean | No       | Mark as a bot edit (default: true)                                     |
| `confirm` | boolean | No       | `true` to edit/create; omit/`false` for a dry-run preview only (default) |

### delete-page

Delete a wiki page by title. Destructive. By default runs in **dry-run** mode — fetches the page and returns a preview without deleting. Set `confirm=true` to actually delete the page. `reason` is required. For `File:` titles the dry-run preview includes the file's version count and usage; deleting an in-use file requires `acknowledgeUsage=true`, and `expectedSha1` (from `get-file-info`) is re-checked before every attempt.

| Parameter   | Type    | Required | Description                                                            |
| ----------- | ------- | -------- | ---------------------------------------------------------------------- |
| `title`     | string  | Yes      | The title of the page to delete                                        |
| `reason`    | string  | Yes      | Reason for the deletion (required)                                     |
| `expectedSha1` | string | No     | For `File:` titles — current SHA-1 from `get-file-info`; must still match before the deletion is attempted |
| `acknowledgeUsage` | boolean | No | For `File:` titles — set `true` to confirm the usage preview was reviewed before deleting an in-use file |
| `confirm`   | boolean | No       | `true` to delete; omit/`false` for a dry-run preview only (default) |

### move-page

Move/rename a wiki page from one title to another. Destructive. By default runs in **dry-run** mode — previews the source page without moving. Set `confirm=true` to actually move the page. `reason` is required.

| Parameter   | Type    | Required | Description                                                            |
| ----------- | ------- | -------- | ---------------------------------------------------------------------- |
| `fromTitle` | string  | Yes      | The current page title                                                 |
| `toTitle`   | string  | Yes      | The new page title                                                     |
| `reason`    | string  | Yes      | Reason for the move (required)                                         |
| `expectedSha1` | string | No     | For `File:` titles — current SHA-1 from `get-file-info`; must still match before the move is attempted |
| `confirm`   | boolean | No       | `true` to move; omit/`false` for a dry-run preview only (default)   |

### Media tools

All media tools are documented in [`docs/setup.md`](docs/setup.md#media-management).

- **Reading** — `list-files`, `get-file-info`, `list-page-files`, `get-file-usage`, `find-duplicate-files`, `download-file` (all available, including in read-only mode)
- **Writing** — `upload-file`, `complete-file-upload`, `revert-file`, plus File-aware `delete-page` and `move-page` with `expectedSha1`/`acknowledgeUsage` guards

Every mutation re-checks its conflict guard (target absence for `create`;
current SHA-1 equality for `new-version`, `revert-file`, file `delete-page`
and file `move-page`) immediately before **each** network attempt, including
`maxlag` retries and the post-`badtoken` CSRF refresh. Mutation requests never
retry ambiguous HTTP 429/5xx/timeout/network failures.

## Error handling

Every tool returns failures in the same machine-actionable JSON shape with `isError: true`:

```json
{
  "error": {
    "code": "not-found",
    "action": "read-page",
    "message": "MediaWiki API error missingtitle: Page does not exist",
    "details": { "title": "Foo" }
  }
}
```

| Field     | Description                                                                 |
| --------- | --------------------------------------------------------------------------- |
| `code`    | Fixed vocabulary code, or a MediaWiki API error code passed through         |
| `action`  | Name of the tool that failed                                                |
| `message` | Human-readable error message                                                |
| `details` | Optional machine-actionable context (e.g. `{ title }`, `{ fullSize }`)       |

The fixed vocabulary: `not-found`, `permission-denied`, `badtoken`, `ratelimited`, `timeout`, `api-error`, `invalid-input`, `missing-required-field`, `conflict`, `upload-failed`, `url-unreachable`, `internal`. MediaWiki API error codes such as `missingtitle`, `protectedpage`, or `badtoken` are mapped onto the vocabulary where a match exists; `file-not-found`, `stash-not-found`, and `stashedfilenotfound` map to `not-found`, upload permission/disabled codes map to `permission-denied`, and unknown codes fall back to `api-error`. No raw exceptions escape the tool boundary.

Required parameters are enforced by the tool input schema. A call that omits a required field (e.g. `summary` on `edit-page`, or `reason` on `delete-page`/`move-page`) is rejected by the MCP protocol with an `Invalid params` error naming the missing field before the tool handler runs.

## Development

### Scripts

| Script                 | Description                                      |
| ---------------------- | ------------------------------------------------ |
| `npm run build`        | Compile TypeScript to `dist/`                    |
| `npm run typecheck`    | Type-check without emitting output               |
| `npm run dev`          | Run in stdio mode with tsx watch (auto-reload)   |
| `npm run dev:stdio`    | Run in stdio mode with tsx (no watch)            |
| `npm run dev:remote`   | Run in remote mode with tsx (no watch)           |
| `npm run start:stdio`  | Run compiled output in stdio mode              |
| `npm run start:remote` | Run compiled output in remote mode             |
| `npm test`             | Run tests once with Vitest (passes if no tests exist) |
| `npm run test:watch`   | Run tests in watch mode                          |
| `npm run test:coverage`| Run tests with coverage report                   |

### Project structure

```
mediawiki-mcp/
  src/
    config.ts      -- Environment configuration with Zod validation
    index.ts       -- Entry point; selects stdio or remote transport
    logger.ts      -- Pino logger (stderr-safe for stdio mode)
    server.ts      -- MCP server factory and tool registration
    mediawiki.ts   -- MediaWiki Action/REST API client
    types.ts       -- MediaWiki API type declarations
  docs/
    setup.md       -- Step-by-step setup guide (bot account, env vars, clients)
  package.json
  tsconfig.json
```

## Release notes

### v0.2.0 — 2026-12-30

Maintenance and packaging release.

- Relicensed the project from ISC to MIT.
- Renamed the package from `@82org2/mediawiki-mcp` to `@82red2/mediawiki-mcp`, following the repository move to the personal account.
- Moved CI and publish jobs from a self-hosted runner to GitHub-hosted Ubuntu runners.
- Updated dependencies to clear all known security advisories: 2 critical, 5 high, and 7 moderate. Notable updates include the MCP TypeScript SDK 2.6.0, Zod 4.6.7, and Vitest 4.1.12. `npm audit` now reports 0 vulnerabilities.
- Added an AI disclosure, a security policy, and a fork-only contribution policy.
- Replaced personal wiki domain examples with `wiki.example.com`.

Upgrade note: install `@82red2/mediawiki-mcp`. Version `0.1.0` is the last release under the `@82org2` scope.

### v0.1.0 — 2026-09-11

Media management implemented (task: [[Media Management]]). New tools:

- **Read** — `list-files`, `get-file-info`, `list-page-files`,
  `get-file-usage`, `find-duplicate-files`, `download-file` (credential-safe
  current/archived byte downloads; returns `structuredContent` plus the bytes
  as a base64 blob resource).
- **Write** — `upload-file` (base64 / configured-root paths / allowlisted
  HTTPS URLs, dry-run first, warnings never ignored, stash evidence
  returned), `complete-file-upload` (stateless stash completion with
  mandatory caller-supplied evidence — SHA-1, size, MIME, filename —
  validated against `prop=stashimageinfo`; the wiki's generated internal
  stash `canonicaltitle` is informational only and never binds the
  destination), `revert-file` (archived-version revert with
  re-checked SHA-1).
- File-aware `delete-page` (usage + version preview, `acknowledgeUsage`,
  `expectedSha1` — required for File titles, with the in-use check run
  inside the per-attempt guard) and `move-page` (`expectedSha1` required for
  File titles).

Safety:

- Mutation requests run under a dedicated retry policy: only known
  pre-mutation `maxlag` errors and a single `badtoken` refresh are retried;
  ambiguous HTTP 429/5xx/timeout/network failures are never retried so a
  committed write is never duplicated.
- Conflict guards (target-absence for `create`; current-SHA-1 equality for
  `new-version`, revert, and file delete/move; usage acknowledgement for
  file deletion) run inside the request loop immediately before **every**
  network attempt.
- Cross-origin file downloads never receive the bot session cookie;
  redirects are followed manually with per-hop cookie recalculation.
- Media reads log in first when credentials are configured (private wikis),
  mirroring `search-pages`/`read-page`; stash errors map `notloggedin` to
  `permission-denied`.
- The request timeout stays armed until the JSON body is fully read
  (previously it expired when headers arrived), and non-2xx bodies are
  cancelled so connections return to the pool.
- New error vocabulary: `conflict`, `upload-failed`, `url-unreachable`,
  `file-not-found`/`stash-not-found` (mapped to `not-found`),
  upload permission/disable codes map to `permission-denied`.
- Base64 sources are syntax-validated and size-capped mathematically before
  decode; rooted path sources are descriptor-verified with the handle closed
  on every path.
- Fixed a latent bug where any API error code containing "enotfound"
  (e.g. `stashedfilenotfound`) was misclassified as a network error and
  retried up to three times.

Configuration (locked down by default): `MEDIAWIKI_MAX_TRANSFER_BYTES`,
`MEDIAWIKI_FILE_ROOTS`, `MEDIAWIKI_UPLOAD_URL_HOSTS`; docker-compose now
forwards all three. See [`docs/setup.md`](docs/setup.md#media-management).

## Contributing

This is a personal project. Forks are welcome. Pull requests are not accepted.

## License

MIT
