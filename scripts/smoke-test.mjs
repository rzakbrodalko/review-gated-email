#!/usr/bin/env node
// Smoke test for mailctl, straight from references/client-spec.md.
// Runs in-process (no child processes: some sandboxes block piped spawn).
//
//   node scripts/smoke-test.mjs
//
// Exit 0 when every check passes.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { run } from './mailctl.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)
const TMP = path.join(ROOT, '.tmp-smoke')

let passed = 0
let failed = 0

function check(name, condition, detail = '') {
  if (condition) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

async function call(argv) {
  let out = ''
  let err = ''
  const code = await run(argv, {
    out: s => { out += s },
    err: s => { err += s },
  })
  let json = null
  try {
    json = JSON.parse(out || err)
  } catch {
    /* leave null */
  }
  return { code, out, err, json }
}

function seed() {
  fs.rmSync(TMP, { recursive: true, force: true })
  fs.mkdirSync(TMP, { recursive: true })
  process.env.MAILCTL_HOME = TMP
  process.env.MAILCTL_TRANSPORT = 'fake'

  const mailbox = {
    messages: [
      {
        uid: 101,
        folder: 'INBOX',
        unread: true,
        date: '2026-12-07T09:55:39Z',
        from: [{ name: 'Joeri', address: 'joeri@example.com' }],
        to: [{ name: '', address: 'me@example.com' }],
        cc: [],
        subject: 'Interested in the method',
        text: 'Short question about ANSELM and the review gate. Would you list it?',
        messageId: '<a1@example.com>',
        inReplyTo: '',
        attachments: [],
      },
      {
        uid: 102,
        folder: 'INBOX',
        unread: false,
        date: '2026-12-07T08:00:00Z',
        from: [{ name: 'npm', address: 'support@npmjs.com' }],
        to: [{ name: '', address: 'me@example.com' }],
        cc: [],
        subject: 'Successfully published package',
        text: 'Automated notification.',
        messageId: '<a2@example.com>',
        inReplyTo: '',
        attachments: [{ filename: 'log.txt', contentType: 'text/plain', size: 12 }],
      },
      {
        uid: 103,
        folder: 'Archive',
        unread: false,
        date: '2026-12-06T08:00:00Z',
        from: [{ name: 'Old', address: 'old@example.com' }],
        to: [{ name: '', address: 'me@example.com' }],
        cc: [],
        subject: 'Archived message',
        text: 'Nothing to do.',
        messageId: '<a3@example.com>',
        inReplyTo: '',
        attachments: [],
      },
    ],
    sent: [],
  }
  fs.writeFileSync(path.join(TMP, 'mailbox.json'), JSON.stringify(mailbox, null, 2))
}

async function main() {
  console.log('mailctl smoke test')
  console.log(`  home: ${TMP}`)
  seed()

  // 1. list
  const list = await call(['list', '--limit', '1'])
  check('list returns exit 0', list.code === 0, list.err)
  check('list returns an array', Array.isArray(list.json))
  check('list honours --limit', Array.isArray(list.json) && list.json.length === 1)
  check('list defaults to INBOX only', list.json?.[0]?.uid === 101, JSON.stringify(list.json))

  const unread = await call(['list', '--unread'])
  check('list --unread filters', Array.isArray(unread.json) && unread.json.length === 1 && unread.json[0].uid === 101)

  // 2. read
  const read = await call(['read', '--uid', '101'])
  check('read returns exit 0', read.code === 0, read.err)
  check('read returns the subject', read.json?.subject === 'Interested in the method')

  const readSeen = await call(['read', '--uid', '101', '--mark-seen'])
  check('read --mark-seen exits 0', readSeen.code === 0)
  const afterSeen = await call(['list', '--unread'])
  check('mark-seen clears the unread flag', Array.isArray(afterSeen.json) && afterSeen.json.length === 0)

  // 3. draft
  const draftFile = path.join(TMP, 'draft.json')
  fs.writeFileSync(draftFile, JSON.stringify({
    to: [{ name: 'Joeri', address: 'joeri@example.com' }],
    subject: 'Re: Interested in the method',
    text: 'Thanks — short answer follows.',
  }))
  const draft = await call(['draft', '--in-reply-to', '101', '--file', draftFile])
  check('draft returns exit 0', draft.code === 0, draft.err)
  check('draft is pending approval', draft.json?.status === 'pending_approval')
  check('draft has an id', typeof draft.json?.draftId === 'string')

  // 4. send without approval must refuse
  const refused = await call(['send', '--draft', draft.json?.draftId])
  check('send without --approved exits 6', refused.code === 6, `got ${refused.code}`)
  check('refusal names the reason', /approved/i.test(refused.err))

  // guards
  const emptyBody = path.join(TMP, 'empty.json')
  fs.writeFileSync(emptyBody, JSON.stringify({ to: [{ address: 'x@example.com' }], text: '   ' }))
  const empty = await call(['draft', '--file', emptyBody])
  check('empty body refused', empty.code === 6, `got ${empty.code}`)

  const tooMany = path.join(TMP, 'many.json')
  fs.writeFileSync(tooMany, JSON.stringify({
    to: Array.from({ length: 6 }, (_, i) => ({ address: `p${i}@example.com` })),
    text: 'hi',
  }))
  const many = await call(['draft', '--file', tooMany])
  check('more than 5 recipients refused', many.code === 6, `got ${many.code}`)

  // 5. send with approval
  const sent = await call(['send', '--draft', draft.json?.draftId, '--approved', 'smoke test'])
  check('send with --approved exits 0', sent.code === 0, sent.err)
  check('send reports status sent', sent.json?.status === 'sent')

  const again = await call(['send', '--draft', draft.json?.draftId, '--approved', 'smoke test'])
  check('double send refused', again.code === 6, `got ${again.code}`)

  const box = JSON.parse(fs.readFileSync(path.join(TMP, 'mailbox.json'), 'utf8'))
  check('sent message stored once', box.sent.length === 1, `got ${box.sent.length}`)

  // unknown command
  const unknown = await call(['frobnicate'])
  check('unknown command exits 2', unknown.code === 2, `got ${unknown.code}`)

  fs.rmSync(TMP, { recursive: true, force: true })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
