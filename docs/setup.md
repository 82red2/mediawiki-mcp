# Setting up mediawiki-mcp with your MediaWiki instance

This guide walks you through connecting `mediawiki-mcp` to a real MediaWiki wiki, from creating a bot account to invoking tools from an MCP client.

---

## Table of contents

1. [What you need](#what-you-need)
2. [Create a bot password in MediaWiki](#create-a-bot-password-in-mediawiki)
3. [Grant the required permissions](#grant-the-required-permissions)
4. [Configure the MCP server](#configure-the-mcp-server)
5. [Run the server](#run-the-server)
6. [Connect an MCP client](#connect-an-mcp-client)
7. [Use the tools](#use-the-tools)
8. [Read-only mode](#read-only-mode)
9. [Troubleshooting](#troubleshooting)

---

## What you need

- A MediaWiki instance you can log into as an administrator or bureaucrat (only admins can create bot passwords).
- The base URL of that wiki, e.g. `https://wiki.example.com` or `https://example.com/wiki`.
- Node.js 24+ if running from source, or Docker if running containerized.

---

## Create a bot password in MediaWiki

MediaWiki distinguishes **user accounts** from **bot passwords**. A bot password is a long, random password tied to a specific user that can be revoked independently. It is the recommended way for automation.

### Step 1 — log in as an admin

Only users with the right `createaccount` / `botpasswords` can create bot passwords. Log in with an admin/bureaucrat account.

### Step 2 — open Special:BotPasswords

Navigate to:

```
https://YOUR_WIKI_DOMAIN/wiki/Special:BotPasswords
```

For example:

```
https://wiki.example.com/wiki/Special:BotPasswords
```

### Step 3 — create a new bot password

1. Enter a **bot name**. This is appended to your username with an `@` separator.  
   Example: if your username is `MyUser` and you name the bot `mediabot`, the full username becomes `MyUser@mediabot`.
2. Leave the password field empty — MediaWiki will generate one for you.
3. Check the permissions you want this bot to have:
   - **Basic rights** (always recommended)
   - **Edit existing pages**
   - **Create, edit, and move pages**
   - **Delete pages`
   - **Edit pages protected as "Allow only autoconfirmed users"` (if applicable)
4. Click **Create**.
5. Copy the generated password immediately. MediaWiki shows it only once.

> Store the generated password in a password manager. You will need it for `MEDIAWIKI_PASSWORD`.

---

## Grant the required permissions

The bot password alone does not grant rights; the underlying user account (or group) must have the matching permissions. Make sure the account that owns the bot password belongs to a group with these rights:

| Operation | MediaWiki permission |
|-----------|---------------------|
| Search pages | No special permission required |
| Read pages | `read` (default for everyone) |
| Edit/create pages | `edit`, `createpage` |
| Delete pages | `delete` |
| Move pages | `move` |
| Mark edits as bot | `bot` (optional, reduces recent-changes noise) |

If you created the bot password under an admin account, these rights are already present. For a dedicated bot account, a bureaucrat can add the account to the `bot` group via `Special:UserRights`.

---

## Configure the MCP server

Copy the example environment file and fill in your values:

```bash
cp .env.example .env
```

Edit `.env`:

```env
# Required — the base URL of your MediaWiki instance
MEDIAWIKI_URL=https://wiki.example.com

# Required for write mode — the username from Special:BotPasswords
# Format: <wiki-username>@<bot-name>
MEDIAWIKI_USERNAME=MyUser@mediabot

# Required for write mode — the generated bot password
MEDIAWIKI_PASSWORD=your-generated-bot-password-here

# Optional — defaults to /w/api.php. Some deployments use /api.php (e.g.
# wiki.example.com) or /wiki/api.php. Verify by opening the URL below in a browser.
MEDIAWIKI_API_PATH=/w/api.php

# Optional — remote mode network binding
HOST=0.0.0.0
PORT=3001

# Optional — logging verbosity
LOG_LEVEL=info

# Optional — disable write tools
READ_ONLY=false

# Optional — maximum transfer size in bytes for file uploads and downloads.
# Range 1 KiB to 500 MiB. Default: 52428800 (50 MiB).
MEDIAWIKI_MAX_TRANSFER_BYTES=52428800

# Optional — comma-separated absolute directory paths allowed as local file
# upload sources. Absent or empty disables path uploads entirely.
# Linux-only: path uploads require /proc/self/fd for descriptor verification
# and are rejected on macOS and Windows.
MEDIAWIKI_FILE_ROOTS=/srv/files,/data/shared

# Optional — comma-separated exact HTTPS hostnames allowed for upload-from-URL.
# Only https and only these hostnames; absent or empty disables URL uploads.
MEDIAWIKI_UPLOAD_URL_HOSTS=static.example.com
```

Upload and URL sources are locked down by default: without `MEDIAWIKI_FILE_ROOTS`
local paths cannot be uploaded, and without `MEDIAWIKI_UPLOAD_URL_HOSTS`
URL uploads refuse everything. Base64 uploads are always available. Path uploads
are Linux-only (the server verifies upload descriptors through
`/proc/self/fd`); attempts on macOS or Windows are rejected with
`source-not-allowed` before any filesystem access.

### How to determine `MEDIAWIKI_URL`

Use the public base URL of the wiki, **without a trailing slash** and **without `/api.php`**. Examples:

| Wiki URL | Correct `MEDIAWIKI_URL` |
|----------|------------------------|
| `https://wiki.example.com/wiki/Main_Page` | `https://wiki.example.com` |
| `https://example.com/mediawiki/wiki/Main_Page` | `https://example.com/mediawiki` |
| `https://www.example.org/w/index.php?title=Main_Page` | `https://www.example.org` |

### How to determine `MEDIAWIKI_API_PATH`

The Action API endpoint depends on how MediaWiki is installed. Common locations:

| Setup type | Typical API path | `MEDIAWIKI_API_PATH` |
|-----------|------------------|----------------------|
| Default short URLs | `https://YOUR_WIKI_DOMAIN/w/api.php` | `/w/api.php` |
| Custom short URLs / root install | `https://YOUR_WIKI_DOMAIN/api.php` | `/api.php` |
| Subdirectory install | `https://YOUR_WIKI_DOMAIN/wiki/api.php` | `/wiki/api.php` |

For example, `https://wiki.example.com` serves its Action API at `https://wiki.example.com/api.php`, so the correct value is:

```env
MEDIAWIKI_API_PATH=/api.php
```

Verify the endpoint by visiting this URL in a browser or running:

```bash
curl -s "https://YOUR_WIKI_DOMAIN/YOUR_API_PATH?action=query&meta=siteinfo&siprop=general&format=json"
```

A working endpoint returns a JSON object. If you get an HTML login page, the path is correct but the wiki requires authentication. If you get a 404, the path is wrong.

`MEDIAWIKI_API_PATH` must always start with `/`.

---

## Run the server

### From source

```bash
npm install
npm run build

# stdio mode — for local MCP clients
npm run start:stdio

# remote mode — for remote MCP clients over HTTP
npm run start:remote
```

### With Docker

```bash
docker compose up -d --build
```

Docker runs in remote mode on port `3001` by default.

---

## Connect an MCP client

### Claude Desktop (stdio)

Add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mediawiki": {
      "command": "node",
      "args": ["/path/to/mediawiki-mcp/dist/index.js"],
      "env": {
        "MEDIAWIKI_URL": "https://wiki.example.com",
        "MEDIAWIKI_USERNAME": "MyUser@mediabot",
        "MEDIAWIKI_PASSWORD": "your-generated-bot-password-here"
      }
    }
  }
}
```

If you installed the package globally, use the binary directly:

```json
{
  "mcpServers": {
    "mediawiki": {
      "command": "mediawiki-mcp",
      "env": {
        "MEDIAWIKI_URL": "https://wiki.example.com",
        "MEDIAWIKI_USERNAME": "MyUser@mediabot",
        "MEDIAWIKI_PASSWORD": "your-generated-bot-password-here"
      }
    }
  }
}
```

### Remote (Streamable HTTP)

Point your MCP client to:

```
http://localhost:3001/mcp
```

A health endpoint is available at:

```
http://localhost:3001/health
```

---

## Use the tools

Once connected, your MCP client can call these tools:

### Search pages

- **Tool**: `search-pages`
- **Parameters**:
  - `query` (string, required) — search terms
  - `limit` (number, optional) — max results to return, 1–100, default 10; fetched across pages via API continuation
- The response includes a `pagination` field (`{ pagesFetched, exhausted, capped }`) describing how the traversal ended.

Example prompt for an AI assistant:

> Search the wiki for "onboarding checklist" and return the top 5 results.

### Read a page

- **Tool**: `read-page`
- **Parameters**:
  - `title` (string, required) — exact page title

Example prompt:

> Read the page titled "Employee onboarding" and show me the rendered content.

### Edit or create a page

- **Tool**: `edit-page`
- **Parameters**:
  - `title` (string, required)
  - `content` (string, required) — wikitext
  - `summary` (string, required) — edit summary
  - `minor` (boolean, optional) — mark as minor edit, default false
  - `bot` (boolean, optional) — mark as bot edit, default true

Example prompt:

> Create a page titled "Project Aurora overview" with the content "'''Project Aurora''' is the next-generation search initiative." and the edit summary "Initial draft".

If the page already exists, the tool updates it.

### Delete a page

- **Tool**: `delete-page`
- **Parameters**:
  - `title` (string, required)
  - `reason` (string, required) — reason for the deletion
  - `confirm` (boolean, optional) — default false; set to true to actually delete

The tool always previews the page first when `confirm` is omitted or false.

Example prompt:

> Delete the page "Draft: old proposal" after confirming it exists.

### Move a page

- **Tool**: `move-page`
- **Parameters**:
  - `fromTitle` (string, required)
  - `toTitle` (string, required)
  - `reason` (string, required) — reason for the move
  - `confirm` (boolean, optional) — default false; set to true to actually move

Example prompt:

> Move "Project X" to "Project X (2026)" with reason "Disambiguate from the new project."

---

## Read-only mode

Set `READ_ONLY=true` to disable all write tools (`edit-page`, `delete-page`, `move-page`). Only `search-pages` and `read-page` remain available. This is useful for:

- Public or shared MCP endpoints
- Demo or evaluation environments
- Clients that should never mutate wiki content

```env
READ_ONLY=true
```

When read-only mode is active, `MEDIAWIKI_USERNAME` and `MEDIAWIKI_PASSWORD` are optional.

---

## Troubleshooting

### "Login failed" or "WrongPass"

- Double-check `MEDIAWIKI_USERNAME` uses the format `WikiUsername@BotName` exactly as shown by `Special:BotPasswords`.
- Ensure you copied the generated bot password, not your regular wiki password.
- Verify the bot password has not been disabled or regenerated in `Special:BotPasswords`.

### "You don't have permission to ..." when editing/deleting/moving

- The user account that owns the bot password lacks the required MediaWiki permission.
- Add the account to a group with `edit`, `delete`, and/or `move` rights via `Special:UserRights`.
- Regenerate the bot password and grant the matching rights again.

### Action API returns "No JSON" or HTML instead of JSON

- Check that `MEDIAWIKI_API_PATH` points to the live `api.php` endpoint. Verify with:
  ```bash
  curl -s "https://YOUR_WIKI_DOMAIN/YOUR_API_PATH?action=query&meta=siteinfo&format=json"
  ```
- If you get HTML (for example, a login page), the path is correct but the wiki may require authentication for API access.
- If you get a 404, try `/api.php`, `/w/api.php`, or the path that matches your `LocalSettings.php` / rewrite rules.
- Ensure the wiki is reachable from the host running the MCP server.

### CSRF token errors

- Usually means the session cookie was not accepted. Verify the wiki is not blocking the `User-Agent` header and that cookies can be set.
- The server uses a cookie jar, so this should work with default MediaWiki setups. If you use a reverse proxy or CDN, ensure cookies are forwarded.

---

## Security checklist

- [ ] Bot password is stored only in `.env` or the MCP client config, never committed to git.
- [ ] `.env` is listed in `.gitignore`.
- [ ] The bot account has only the minimum permissions needed.
- [ ] Read-only mode is used for public or untrusted clients.
- [ ] The remote endpoint is behind HTTPS or a private network.
