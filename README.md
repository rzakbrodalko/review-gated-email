# review-gated-email

Portable review gate for AI agents that read and draft email — nothing sends without explicit human approval.

---

## The one rule

**Never send without explicit approval.** Not "obvious" approval, not approval from a previous session, not approval implied by "handle my email". Draft, show the draft, wait for the user to say send — for that specific message.

Everything in this repository serves that rule. If a step would break it, stop and tell the user instead.

## What this repository is

A contract for handling email in an agent that may or may not have a mail client, network access or credential storage — plus a reference implementation and the tests that hold both. It defines what capabilities are required, how to detect them, and what to do when one is missing, including when it is acceptable for the agent to write a small helper itself.

It is not a mail library, not a hosted service, and not an auto-responder. There is no mode in which the agent sends unattended.

## Quick start

```bash
node run-all.mjs
```

Three suites, all offline, no credentials, no network:

| Suite | Checks | What it holds |
| ----- | ------ | ------------- |
| contract | 21 | list, read, draft, send, refusal paths |
| guards | 20 | `bcc`, recipient limits, exit codes, approval, injection |
| transport | 14 | IMAP parser, literals, header decoding, preview, MIME |

The reference implementation is expected to pass all three. A generated helper that passes the contract suite is good enough to touch a real mailbox; one that fails is not.

## Using it

Copy this directory into your agent's skills folder, or point the agent at `SKILL.md`. The agent then reads the policy, detects the capabilities of its environment, and either uses an existing mail client, the bundled helper, or a helper generated from the contract — and it stops rather than improvising when a capability is missing.

## What is inside

| Path | Role |
| ---- | ---- |
| `SKILL.md` | policy and procedure: the rule, required capabilities, degradation behaviour, anti-patterns |
| `references/capabilities.md` | how to detect shell, network, credentials, an existing mail client |
| `references/client-spec.md` | the contract a helper must implement: commands, JSON shapes, exit codes, safety rules |
| `references/api.md` | the HTTP-only path for Gmail and Microsoft Graph when IMAP is blocked |
| `scripts/mailctl.mjs` | reference implementation, Node standard library only |
| `scripts/smoke-test.mjs` | 21 contract checks against a fake transport |
| `tests/adversarial.mjs` | 20 guard checks written from the contract, not the code |
| `tests/imap-path.mjs` | 14 checks of the IMAP path against an in-process server |

The helper is a reference, not a dependency. If it is missing, generate one from `references/client-spec.md` — the specification is the artifact, the implementation is a view of it.

## Why a contract instead of a binary

Some environments cannot carry an executable component: a skill delivered through an agent connection, a sandbox with no install step, a review process that accepts text only. The response is not to abandon the guarantee. It is to state the contract precisely enough that an implementation can be regenerated for the environment it meets, and to ship tests strong enough to judge the result.

That is a specific instance of a wider claim — that code is a projection of knowledge rather than its source, and that the oracle, not the generator, is the load-bearing part. The method behind the claim is [ANSELM](https://anselm.ing).

## Related

- **[dsh-mail-plugin](https://github.com/rzakbrodalko/dsh-mail-plugin)** — the original implementation of this gate inside DeepSeek Harness, with the same review-before-send discipline. This repository is the portable form of that pattern.
- **[ANSELM](https://anselm.ing)** — the methodology this pattern belongs to: knowledge first, artifacts disposable, verification deterministic.

## Limits

- The provider HTTP APIs (Gmail, Microsoft Graph) are described in `references/api.md` and **not implemented**.
- One real provider has been exercised end to end (IMAP 993, SMTP 465); one mailbox, one run. It is a data point, not a survey.
- No retry or backoff. A single timeout is reported as a failure.
- One IMAP connection at a time; a second client on the same mailbox can cause a provider to stall.
- No BCC, no bulk operations, no scheduling, no attachment sending.
- `--approved` is friction against accidental sends, not an authentication mechanism. The real guarantee is that the runtime refuses without it.

## License

MIT — see [LICENSE](LICENSE).
