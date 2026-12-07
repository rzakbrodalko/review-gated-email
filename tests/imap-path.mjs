// Offline test of the IMAP transport path, including the preview fix.
//
// Runs a minimal in-process IMAP server over plain TCP and points mailctl at it
// through the test-only socket factory. No real network, no credentials, no TLS.
// It exercises the code the fake transport cannot reach: the response parser,
// literal framing, header decoding, the partial body fetch behind `preview`,
// and MIME parsing on `read`.

import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { run, __setSocketFactory } from '../scripts/mailctl.mjs'

const SUBJECT_101 = '=?UTF-8?B?WmFtw7N3aWVuaWU=?='
const PLAIN_102 = 'Base64 body preview works.'

function message101() {
  return [
    'From: Anna Nowak <anna@example.com>',
    'To: user@example.com',
    'Cc: ops@example.com',
    `Subject: ${SUBJECT_101}`,
    'Date: Mon, 7 Dec 2026 10:00:00 +0000',
    'Message-ID: <101@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Hello from the mock server. This is the first line and it is long enough =',
    'to be truncated by the preview. Second sentence follows here.',
    '--b1',
    'Content-Type: application/pdf; name="cv.pdf"',
    'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="cv.pdf"',
    '',
    'JVBERi0xLjQK',
    '--b1--',
    '',
  ].join('\r\n')
}

function message102() {
  return [
    'From: Bob <bob@example.com>',
    'To: user@example.com',
    'Subject: Plain base64',
    'Date: Mon, 7 Dec 2026 11:00:00 +0000',
    'Message-ID: <102@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(PLAIN_102, 'utf8').toString('base64'),
    '',
  ].join('\r\n')
}

function message103() {
  return [
    'From: Carol <carol@example.com>',
    'To: user@example.com',
    'Subject: HTML only',
    'Date: Mon, 7 Dec 2026 12:00:00 +0000',
    'Message-ID: <103@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>HTML only, no text/plain part</p>',
    '',
  ].join('\r\n')
}

const RAW = new Map([
  [101, message101()],
  [102, message102()],
  [103, message103()],
])

function headerBlock(uid) {
  const raw = RAW.get(uid)
  const split = raw.indexOf('\r\n\r\n')
  return `${raw.slice(0, split)}\r\n`
}

function literal(socket, prefix, payload) {
  const buffer = Buffer.from(payload, 'utf8')
  socket.write(`${prefix} {${buffer.length}}\r\n`)
  socket.write(buffer)
  socket.write(')\r\n')
}

function handleLine(socket, line) {
  const space = line.indexOf(' ')
  const tag = space === -1 ? line : line.slice(0, space)
  const command = space === -1 ? '' : line.slice(space + 1)

  if (/^LOGIN\b/i.test(command)) {
    socket.write(`${tag} OK LOGIN completed\r\n`)
    return
  }
  if (/^SELECT\b/i.test(command)) {
    socket.write('* 3 EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 1] UIDs valid\r\n')
    socket.write(`${tag} OK [READ-WRITE] SELECT completed\r\n`)
    return
  }
  if (/^UID SEARCH\b/i.test(command)) {
    socket.write('* SEARCH 101 102 103\r\n')
    socket.write(`${tag} OK SEARCH completed\r\n`)
    return
  }
  const headers = /^UID FETCH ([\d,]+) \(UID FLAGS BODY\.PEEK\[HEADER\.FIELDS/i.exec(command)
  if (headers !== null) {
    let sequence = 0
    for (const uid of headers[1].split(',').map(Number)) {
      sequence += 1
      literal(
        socket,
        `* ${sequence} FETCH (UID ${uid} FLAGS () BODY[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID)]`,
        headerBlock(uid),
      )
    }
    socket.write(`${tag} OK FETCH completed\r\n`)
    return
  }
  const full = /^UID FETCH (\d+) \(UID BODY\.PEEK\[\]\)/i.exec(command)
  if (full !== null) {
    const uid = Number(full[1])
    const raw = RAW.get(uid)
    if (raw === undefined) {
      socket.write(`${tag} OK FETCH completed\r\n`)
      return
    }
    literal(socket, `* 1 FETCH (UID ${uid} BODY[]`, raw)
    socket.write(`${tag} OK FETCH completed\r\n`)
    return
  }
  const body = /^UID FETCH (\d+) \(UID BODY\.PEEK\[\]<0\.4096>\)/i.exec(command)
  if (body !== null) {
    const uid = Number(body[1])
    const raw = RAW.get(uid) || ''
    const partial = Buffer.from(raw, 'utf8').subarray(0, 4096)
    literal(socket, `* 1 FETCH (UID ${uid} BODY[]<0.4096>`, partial.toString('utf8'))
    socket.write(`${tag} OK FETCH completed\r\n`)
    return
  }
  if (/^LOGOUT\b/i.test(command)) {
    socket.write(`* BYE\r\n${tag} OK LOGOUT completed\r\n`)
    socket.end()
    return
  }
  socket.write(`${tag} BAD unsupported\r\n`)
}

function startServer() {
  const server = net.createServer(socket => {
    socket.setEncoding('utf8')
    socket.write('* OK mock IMAP ready\r\n')
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk
      let index = buffer.indexOf('\r\n')
      while (index !== -1) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        handleLine(socket, line)
        index = buffer.indexOf('\r\n')
      }
    })
    socket.on('error', () => {})
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function capture() {
  const state = { out: '', err: '' }
  return {
    io: {
      out: text => { state.out += text },
      err: text => { state.err += text },
    },
    state,
  }
}

async function main() {
  const results = []
  const check = (name, condition, detail = '') => {
    results.push({ name, ok: Boolean(condition), detail })
    console.log(`  ${condition ? 'PASS' : 'FAIL'}  ${name}${condition ? '' : `  ${detail}`}`)
  }

  const server = await startServer()
  const port = server.address().port
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mailctl-imap-'))
  const saved = { ...process.env }
  Object.assign(process.env, {
    MAILCTL_HOME: home,
    MAILCTL_TRANSPORT: 'imap',
    MAIL_IMAP_HOST: '127.0.0.1',
    MAIL_IMAP_PORT: String(port),
    MAIL_USER: 'test@example.com',
    MAIL_PASS: 'test-only',
  })
  __setSocketFactory((host, target) => net.connect(target, host))

  console.log('imap path test (in-process server)')
  console.log(`  mock: 127.0.0.1:${port}  home: ${home}`)

  try {
    const list = capture()
    const listCode = await run(['list', '--folder', 'INBOX', '--limit', '5'], list.io)
    check('list exits 0', listCode === 0, `exit ${listCode} ${list.state.err}`)
    let items = []
    try {
      items = JSON.parse(list.state.out)
    } catch {
      check('list prints JSON', false, list.state.out.slice(0, 200))
    }
    check('list returns three messages', Array.isArray(items) && items.length === 3, `got ${items.length}`)
    check('list is ordered by uid descending', items.map(i => i.uid).join(',') === '103,102,101',
      items.map(i => i.uid).join(','))

    const byUid = new Map(items.map(item => [item.uid, item]))
    const p101 = byUid.get(101)?.preview ?? ''
    const p102 = byUid.get(102)?.preview ?? ''
    const p103 = byUid.get(103)?.preview ?? ''

    check('quoted-printable preview starts with the body', p101.startsWith('Hello from the mock server.'), JSON.stringify(p101))
    check('preview collapses the quoted-printable soft break', p101.includes('long enough to be truncated'), JSON.stringify(p101))
    check('preview has no newlines', !/[\r\n]/.test(p101), JSON.stringify(p101))
    check('preview is at most 200 characters', p101.length <= 200, String(p101.length))
    check('base64 preview is decoded', p102 === PLAIN_102, JSON.stringify(p102))
    check('html-only message has an empty preview', p103 === '', JSON.stringify(p103))

    const read = capture()
    const readCode = await run(['read', '--folder', 'INBOX', '--uid', '101'], read.io)
    check('read exits 0', readCode === 0, `exit ${readCode} ${read.state.err}`)
    const message = JSON.parse(read.state.out || '{}')
    check('read decodes an RFC 2047 subject', message.subject === 'Zamówienie', JSON.stringify(message.subject))
    check('read returns the plain-text body', String(message.text).includes('Hello from the mock server'))
    check('read returns to and cc', (message.to || []).length === 1 && (message.cc || []).length === 1)
    check('read describes the attachment without opening it',
      (message.attachments || []).length === 1 && message.attachments[0].filename === 'cv.pdf')
  } finally {
    __setSocketFactory((host, target) => net.connect(target, host))
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key]
    }
    Object.assign(process.env, saved)
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
  }

  const failed = results.filter(result => !result.ok).length
  console.log(`\n${results.length - failed} passed, ${failed} failed`)
  process.exitCode = failed === 0 ? 0 : 1
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
