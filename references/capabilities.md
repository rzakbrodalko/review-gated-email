# Capability detection

Run this before anything else and report the result. Detection is cheap; a wrong guess about the mailbox is expensive.

## 1. Shell and OS

```
uname -s; echo $SHELL          # POSIX
$PSVersionTable.PSVersion      # PowerShell
```

| Result | Use |
| --- | --- |
| POSIX shell | helper in Python 3 or Node, scratch dir under `/tmp` |
| PowerShell | helper in Node or PowerShell, scratch dir under `$env:TEMP` |
| no shell | stop — this skill needs one, unless the agent exposes a file tool and an HTTP tool only |

## 2. Network paths

Test the three paths separately. Success on one says nothing about the others.

```
# HTTPS egress (provider APIs)
curl -sS -m 10 -o /dev/null -w "%{http_code}\n" https://www.googleapis.com/discovery/v1/apis

# raw TCP 993 (IMAP)
(exec 3<>/dev/tcp/imap.example.com/993) 2>/dev/null && echo "993 open" || echo "993 blocked"

# raw TCP 465 (SMTP submission)
(exec 3<>/dev/tcp/smtp.example.com/465) 2>/dev/null && echo "465 open" || echo "465 blocked"
```

On PowerShell, `/dev/tcp` does not exist: use `Test-NetConnection -ComputerName imap.example.com -Port 993`.

| HTTPS | 993/465 | Path |
| --- | --- | --- |
| yes | yes | direct IMAP/SMTP — preferred |
| yes | no | provider HTTP API (`api.md`) |
| no | no | stop; tell the user which host and port to allow |

TLS interception is common in corporate proxies. If the provider API returns a certificate error, stop and report it — do not disable verification.

## 3. Existing mail tools

Check before proposing to build anything:

```
command -v mbsync offlineimap mutt notmuch himalaya 2>/dev/null
```

If one is configured, use it. A working local tool beats a generated helper in every respect.

## 4. Credential sources

Ask which source the user wants, then verify only that it exists — never print the value.

| Source | Check |
| --- | --- |
| environment variable | `[ -n "$VAR" ] && echo present` |
| OS keychain | `security find-generic-password -s <service>` (macOS), `secret-tool lookup` (Linux), `Get-StoredCredential` (Windows) |
| password manager CLI | `op item list`, `bw list items` |
| file with restricted permissions | `stat -c %a <file>` — must be 600 |

If the only source is a plaintext file with permissive mode, say so before using it.

## 5. Which result to report

One short block, for example:

```
Environment: PowerShell 7 / Windows 11
HTTPS: ok (googleapis 200)
IMAP 993: blocked
SMTP 465: blocked
Client: none
Credentials: env var MAIL_APP_PASSWORD (present)
Plan: Gmail API path, OAuth device flow
```

If the plan requires the user to do something (enable IMAP, create an app password, install a client), say it before proceeding, not after the first failure.

## 6. Provider connection limits

Measured on Aliyun (2026-12-07): while another client on the same mailbox was polling every 60 seconds, a second
IMAP client connected, logged in and selected the folder, then stalled and hit the 20-second timeout on the
next FETCH. Retries a few seconds apart failed the same way; the same code path had worked minutes earlier.

Treat this as a provider-level constraint, not a bug in the helper:

- do not run two IMAP clients against one mailbox at the same time,
- retry once after 30 seconds before reporting a failure,
- if a timeout repeats, say so and stop; do not raise the timeout and hammer the server.

This is why the degradation table separates "network unreachable" from "server accepted the connection but
stopped answering" — both surface as timeouts, and only one is fixed by waiting.
