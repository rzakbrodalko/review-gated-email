# HTTP-only path

Use when HTTPS egress works and raw TCP to 993/465 does not. This is the normal case in hosted agents and corporate networks.

## Which provider

Identify the mailbox from its domain and the user's answer. Do not guess from MX records alone.

| Mailbox | API | Auth |
| --- | --- | --- |
| Gmail / Google Workspace | Gmail API v1 | OAuth 2.0, scope `gmail.modify` |
| Microsoft 365 / Outlook | Microsoft Graph | OAuth 2.0, `Mail.ReadWrite`, `Mail.Send` |
| Fastmail | JMAP over HTTPS | API token |
| Aliyun, Yandex, most others | IMAP only | no HTTP path — see below |

## OAuth without a browser

The user must complete consent on a device that has one.

1. Create the OAuth client in the provider console (once, by the user).
2. Use the device authorisation flow: the helper prints a URL and a code, the user approves on any device.
3. Exchange the device code for an access token and a refresh token.
4. Store the refresh token through the user's credential source — not in a file inside the skill.

If the provider requires a client secret and the user cannot create one, stop. Do not ask for the account password.

## Gmail API, minimum operations

- list: `GET /gmail/v1/users/me/messages?q=in:inbox&maxResults=20`
- read: `GET /gmail/v1/users/me/messages/{id}?format=full` then decode the base64url body
- draft: `POST /gmail/v1/users/me/drafts`
- send: `POST /gmail/v1/users/me/messages/send` — only after approval

Threading matters: carry `threadId`, `In-Reply-To` and `References` from the message being answered. A reply without them starts a new thread and looks broken to the recipient.

## Microsoft Graph, minimum operations

- list: `GET /me/mailFolders/inbox/messages?$top=20&$select=id,subject,from,receivedDateTime,isRead`
- read: `GET /me/messages/{id}`
- draft: `POST /me/messages/{id}/createReply`
- send: `POST /me/messages/{id}/send` — only after approval

## IMAP-only providers

Some providers (Aliyun, Yandex, many regional hosts) expose IMAP and nothing else. If TCP 993 is blocked there is no supported path:

- do not reach for third-party scraping services,
- do not ask the user to forward mail to a webhook,
- stop and report: "this mailbox needs IMAP on port 993; the current environment allows HTTPS only".

## Rate limits and etiquette

- 20 messages per run, one request at a time.
- Back off on 429 with the delay the provider returns.
- No polling loops. This skill handles mail on request, not continuously.
- No attachment download. Describe attachments instead.

## What the skill still owns

The API path changes transport, not policy. The one rule stands: draft, show, approve, send. Provider APIs make sending one call away, which is exactly why the approval step must stay explicit and per-message.
