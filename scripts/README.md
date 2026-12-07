# scripts/

Reference implementation of `references/client-spec.md`. Node standard library only, no dependencies.

| File | Runs | What it checks |
| --- | --- | --- |
| `mailctl.mjs` | CLI or `import { run }` | the helper itself |
| `smoke-test.mjs` | `node scripts/smoke-test.mjs` | 21 contract checks, fake transport, offline |
| `../tests/adversarial.mjs` | `node tests/adversarial.mjs <impl>` | 20 guard checks: bcc, limits, exit codes, approval, injection |
| `../tests/imap-path.mjs` | `node tests/imap-path.mjs` | 14 checks of the IMAP path against an in-process server: parser, literals, preview, MIME |

## Environment

| Variable | Values | Default |
| --- | --- | --- |
| `MAILCTL_HOME` | writable directory for mailbox fixture, drafts and log | `<os.tmpdir()>/mailctl` |
| `MAILCTL_TRANSPORT` | `fake` or `imap` | `fake` |
| `MAIL_IMAP_HOST`, `MAIL_IMAP_PORT` | IMAP endpoint | — / 993 |
| `MAIL_SMTP_HOST`, `MAIL_SMTP_PORT` | SMTP submission endpoint | — / 465 |
| `MAIL_USER`, `MAIL_PASS` | credentials, from the user's own secret source | — |
| `MAILCTL_DEBUG` | `1` prints protocol lines to stderr, LOGIN redacted | off |

The transport name is historical: `imap` means "real mail server" and covers both IMAP reads and SMTP sends.

## Tested matrix

| Environment | Result |
| --- | --- |
| `fake` transport, offline | 21/21 contract, 20/20 guards |
| `imap` transport against an in-process server, offline | 14/14 path checks: literals, header decoding, partial-fetch preview, MIME |
| Aliyun IMAP `imap.sg.aliyun.com:993` + SMTP `:465` | login, SELECT, SEARCH, FETCH headers, FETCH body, MIME parse, attachment metadata, send with approval — verified 2026-12-07 |
| Gmail, Microsoft Graph, HTTP-only networks | **not tested** — `references/api.md` describes the path, no implementation exists |

## Known limits

- No retry or backoff. A single timeout is reported as code 4.
- One IMAP connection at a time; running it beside another client on the same mailbox caused timeouts on
  Aliyun (see `references/capabilities.md`, section 6).
- `list` over IMAP costs one extra partial fetch per message (first 4 KB) to build `preview`. A text part
  that starts beyond that window yields an empty preview.
- No `\Seen` handling in `list`; `read --mark-seen` sets it.
- No BCC sending, by design.

## License

MIT, same as the parent project. The helper is a reference, not a dependency: if it is missing, generate one
from the contract rather than treating this directory as required.
