# Security Policy

## Supported Versions

Only the latest release is supported with security fixes. Older versions are not patched.

## Reporting a Vulnerability

Please do not report security vulnerabilities in public issues. General bugs and questions are welcome in the issue tracker.

Use GitHub's private vulnerability reporting on the Security tab:

https://github.com/82red2/mediawiki-mcp/security/advisories/new

Include as much of the following as you can:

- The affected version, tag, or commit.
- A description of the issue and its impact.
- Reproduction steps or a proof of concept.
- Any suggested fix or mitigation.

This is a personal project maintained on a best-effort basis. There is no guaranteed response time.

## Scope

Reports are welcome for issues in this project, including:

- Credential handling, CSRF token refresh, and login behaviour.
- Request handling: timeouts, retries, response caps, and error mapping.
- File upload and download source policy: path traversal, URL allowlisting, and session credential leakage.
- Guard bypasses on edit, delete, move, upload, and revert operations.

Out of scope:

- Vulnerabilities in MediaWiki itself or in third-party dependencies that already have an upstream advisory.
- Misconfiguration of environment variables, or exposing remote mode without TLS or access control.
- Issues that require a compromised host, a stolen bot password, or administrator access.

## Deployment Notes

The server is designed to run behind a trusted boundary. Before exposing remote mode:

- Set `READ_ONLY=true` if write tools are not needed.
- Keep `MEDIAWIKI_FILE_ROOTS` and `MEDIAWIKI_UPLOAD_URL_HOSTS` empty unless required.
- Put the `/mcp` endpoint behind HTTPS and authentication.
