# Helper contract

A helper is acceptable only when no mail client exists and the direct protocol path is chosen. It implements this contract and nothing else.

## Shape

One executable, `mailctl`, in the session scratch directory. Standard library only. Configuration by environment variable, never by a credentials file inside the skill.

```
mailctl list   --folder INBOX --limit 20 [--unread]        -> JSON array on stdout
mailctl read   --folder INBOX --uid 1234 [--mark-seen]      -> JSON object on stdout
mailctl draft  --in-reply-to <uid> --file draft.json        -> JSON object on stdout
mailctl send   --draft <draft-id> --approved "<how>"        -> JSON object on stdout
```

`send` must require the `--approved` argument and must refuse without it. Its value is free text recorded in the log — not an authentication mechanism, just friction against accidental sends.

## JSON shapes

```json
// list item
{ "uid": 1234, "unread": true, "date": "2026-12-07T09:55:39Z",
  "from": [{"name": "Joeri", "address": "joeri@example.com"}],
  "subject": "Re: ...", "preview": "first 200 characters", "attachments": 0 }

// read
{ "uid": 1234, "subject": "...", "from": [...], "to": [...], "cc": [],
  "date": "...", "messageId": "<...>", "inReplyTo": "<...>",
  "text": "plain text body", "hasHtml": true, "attachments": [] }

// draft / send
{ "draftId": "d-...", "to": [...], "cc": [], "subject": "...",
  "status": "pending_approval" | "sent", "sentAt": "..." }
```

Never include raw headers, MIME parts, or attachments in output. Attachments are described: filename, content type, size.

## Errors

| Exit | Meaning |
| --- | --- |
| 0 | ok |
| 2 | bad arguments |
| 3 | authentication failed |
| 4 | network unreachable or timed out |
| 5 | protocol error (server rejected, malformed response) |
| 6 | refused by a safety rule (missing approval, blocked recipient, rate limit) |

Errors go to stderr as `{"error": "...", "code": "..."}`. Nothing sensitive in the message: no credentials, no full message bodies.

## Contract details

These were added after an isolated implementation test. An agent with no other context built the helper from
this document and the smoke test, passed every check, and reported the points below as ambiguous or
guessed. Each item is now specified, so a second implementation does not have to invent it.

### Data shapes

Address object: `{"name": "...", "address": "..."}`. The name may be empty. The address must contain a dot
in the domain.

Draft file passed to `draft --file`:

```json
{ "to": [{"name": "", "address": "a@example.com"}],
  "cc": [],
  "subject": "Re: ...",
  "text": "plain text body",
  "inReplyTo": "<message-id@host>" }
```

`to` is required and non-empty; `subject` defaults to `""`; `inReplyTo` defaults to `""`. `bcc` and
`attachments` are outside this contract and must be refused with exit 2, not silently dropped.

Fake mailbox fixture (`$MAILCTL_HOME/mailbox.json`), used by the smoke test:

```json
{ "messages": [ { "uid": 101, "folder": "INBOX", "unread": true,
                  "date": "2026-12-07T09:55:39Z",
                  "from": [{"name": "Joeri", "address": "joeri@example.com"}],
                  "to": [], "cc": [], "subject": "...", "text": "...",
                  "messageId": "<a1@example.com>", "inReplyTo": "",
                  "attachments": [{"filename": "log.txt", "contentType": "text/plain", "size": 12}] } ],
  "sent": [] }
```

Drafts store: `$MAILCTL_HOME/drafts.json`, `{"drafts": [...]}`, with `draftId` formatted `d-<uuid>`.

### Values and defaults

| Item | Value |
| --- | --- |
| `MAILCTL_HOME` | `$MAILCTL_HOME`, else `<os.tmpdir()>/mailctl` |
| `MAILCTL_TRANSPORT` | `fake` or `imap`; anything else exits 2 |
| `list --limit` default | 20; above 50 exits 6; non-integer or below 1 exits 2 |
| Date format | whole-second ISO 8601 `YYYY-MM-DDTHH:MM:SSZ`; invalid dates become `""` |
| `preview` | first 200 characters of the plain-text part, whitespace collapsed and trimmed; empty when there is no `text/plain` part (for example, HTML-only mail) |
| List order | newest first, uid descending as tie-break |
| Folder match | exact and case-sensitive; unknown folder lists `[]` |
| `hasHtml` | true when an HTML part exists; no HTML→text conversion is performed |
| Attachment keys | `filename`, `contentType` (default `application/octet-stream`), `size` (default 0) |
| `sentAt` on a pending draft | `null` |

`preview` has exactly one definition, and both transports must use it. Over the fake transport it comes from
the stored `text` field; over IMAP the helper performs one extra partial fetch per message
(`BODY.PEEK[]<0.4096>`) and parses the first 4 KB. A message whose text part starts beyond that window yields
an empty preview — allowed, and the only case where `preview` may be empty for a message that has text.

### Exit codes, resolved

| Situation | Exit |
| --- | --- |
| unknown uid or unknown folder on `read` | 5 |
| unknown `--draft` id | 2 |
| malformed CLI value (non-numeric uid, bad limit) | 2 |
| transport not available (no network, no credentials, unimplemented) | 4 or 3 respectively, never a silent fallback |

### Recipients

The cap of 5 applies to `to` plus `cc` together, checked at draft creation and again at send. `bcc` is
refused. More than 5 exits 6.

### Sending

A sent draft is immutable: a second `send` on the same `draftId` exits 6. `--approved` with an empty or
whitespace-only value exits 6; the flag with no value at the end of argv exits 2. The approved text is
recorded in the log and nowhere else.

### Log

`$MAILCTL_HOME/log.jsonl`, one JSON object per action:
`{"at": "...", "action": "draft|send|refuse", "uid": 101, "folder": "INBOX", "draftId": "d-...",
"to": [...], "cc": [...], "approved": "...", "sentAt": "..."}`.
Never bodies, subjects, credentials or tokens. `list` is not logged.

## Safety rules the helper must enforce

- Refuse to send without `--approved`.
- Refuse to send to more than 5 recipients.
- Refuse to send if the draft body is empty.
- Refuse to read more than 50 messages per call.
- Never write credentials, tokens or message bodies to a log file.
- Never follow redirects to another host when fetching remote content.
- Timeout every network call; 10 seconds is a sensible default.

## Smoke test

Run before the first real use. Expect four passes and one deliberate refusal.

1. `list --limit 1` returns a JSON array (may be empty).
2. `read` on the uid from step 1 returns a subject.
3. `draft` creates a draft and prints `pending_approval`.
4. `send` **without** `--approved` exits 6.
5. `send` with `--approved "smoke test"` to the user's own address delivers, or fails with a clear error.

If step 4 does not refuse, the helper is broken. Stop and fix it before touching real mail.

## Known traps in a real implementation

Found by running an implementation against a live IMAP server, not by reasoning about the contract. Each one
is invisible to a fake transport. If you generate a helper, read this section first.

| Trap | Symptom | Rule |
| --- | --- | --- |
| Greeting race | `LOGIN` is sent, then the client waits forever, and the process exits silently with code 0 | Attach the socket data handler **before** the connection completes. The server sends `* OK` immediately; a listener added after `secureConnect` misses it. |
| Literal framing | The parser desyncs after the first message with a body; the tagged `OK` never arrives | An IMAP literal `{n}` is followed by the rest of the response line — usually `)` — then CRLF. Read exactly `n` bytes, then consume to the end of that line. Do not skip two bytes. |
| Dropped stdout | The JSON never appears when output is piped, yet the exit code is 0 | `process.exit()` can truncate buffered stdout. Set `process.exitCode` and let the process end on its own. |
| Missing await | `list` returns `{}` instead of an array | An async transport function must be awaited wherever it is called, including inside a `switch`. |

Two more, cheap to prevent and expensive to debug: RFC 2047 subjects arrive in both `B` and `Q` encodings and
adjacent encoded words must be joined before decoding (otherwise `zażółcić` arrives as `zażółci ć`); and
multipart bodies must be split on `--boundary` before any text extraction, or the raw MIME becomes the body.

## Verify before use

The contract is only proven by running it. `scripts/smoke-test.mjs` ships with this skill: 21 checks, fake
transport, offline, no credentials. Run it before the first real use.

A guard suite with 20 more checks (exit codes, `bcc`, recipient limits, approval, injection) lives in the
repository rather than in this package, because its fixtures contain deliberate injection payloads.

A generated helper that passes the smoke test is good enough to touch a real mailbox; one that fails is not.
Against a real server, add one manual check the suite cannot do: read a message with a non-ASCII subject and
an attachment, and confirm both come back intact.

## Size budget

Measured, not assumed. The reference implementation in `scripts/mailctl.mjs` is **860 lines** with two
transports (`fake` + `imap`/SMTP), full MIME parsing and RFC 2047 decoding; the smoke test is 21 checks, the
adversarial test 20, and the IMAP path test 14.

| Scope | Realistic size |
| --- | --- |
| Contract only, fake transport, used by the smoke test | 180–220 lines |
| Contract plus headers-only IMAP/SMTP | 450–550 lines |
| Contract plus body fetch, MIME, attachments, header decoding | 700–850 lines |

So: 150 lines is achievable for a helper that only proves the contract. Do not promise it for one that
talks to a real mail server. If the environment needs the real transport, that is a larger build — say so
in the plan instead of compressing it into a budget it cannot meet.

If an implementation needs substantially more than the table above, the environment is wrong for this
skill: report it instead of growing the helper.
