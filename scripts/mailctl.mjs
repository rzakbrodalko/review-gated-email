#!/usr/bin/env node
// mailctl — reference implementation of references/client-spec.md
//
// Design notes:
//   - Two transports: "fake" (JSON mailbox, used by the smoke test) and "imap".
//     The fake one exists so the contract and the safety rules can be tested
//     without credentials, on any machine, offline.
//   - Exported run() takes an io object, so tests can call it in-process.
//     Spawning child processes is unavailable in some sandboxes; importing is not.
//   - Standard library only, no dependencies.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import tls from 'node:tls'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'

const EXIT = { OK: 0, ARGS: 2, AUTH: 3, NET: 4, PROTO: 5, SAFETY: 6 }

class MailError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

function home() {
  return process.env.MAILCTL_HOME || path.join(os.tmpdir(), 'mailctl')
}

function ensureHome() {
  fs.mkdirSync(home(), { recursive: true })
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  writeJsonAtomic(file, value)
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      out._.push(token)
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next
      i++
    } else {
      out[key] = true
    }
  }
  return out
}

function config() {
  return {
    transport: process.env.MAILCTL_TRANSPORT || 'fake',
    imap: {
      host: process.env.MAIL_IMAP_HOST,
      port: Number(process.env.MAIL_IMAP_PORT || 993),
    },
    smtp: {
      host: process.env.MAIL_SMTP_HOST,
      port: Number(process.env.MAIL_SMTP_PORT || 465),
    },
    user: process.env.MAIL_USER,
    pass: process.env.MAIL_PASS,
  }
}

// ---------------------------------------------------------------- fake transport

// One definition of "preview" for every transport. Whitespace is collapsed and
// leading/trailing space dropped, so a multi-line body does not turn the list
// into a column of newlines. Both the fake and the IMAP transport must use this
// function; two definitions is how the transports drifted apart before.
function previewOf(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200)
}

function fakeMailbox() {
  return readJson(path.join(home(), 'mailbox.json'), { messages: [], sent: [] })
}

function fakeList(opts) {
  const box = fakeMailbox()
  const limit = Math.min(Number(opts.limit || 20), 50)
  const messages = box.messages
    .filter(m => (opts.folder ? m.folder === opts.folder : m.folder === 'INBOX'))
    .filter(m => (opts.unread ? m.unread === true : true))
    .slice(0, limit)
  return messages.map(m => ({
    uid: m.uid,
    unread: m.unread === true,
    date: m.date,
    from: m.from,
    subject: m.subject,
    preview: previewOf(m.text),
    attachments: Array.isArray(m.attachments) ? m.attachments.length : 0,
  }))
}

function fakeRead(opts) {
  const box = fakeMailbox()
  const uid = Number(opts.uid)
  if (!/^\d+$/.test(String(opts.uid))) throw new MailError('--uid must be an integer', EXIT.ARGS)
  const message = box.messages.find(m => m.uid === uid)
  if (!message) throw new MailError(`no message with uid ${opts.uid}`, EXIT.PROTO)
  if (opts.folder && message.folder !== opts.folder) {
    throw new MailError(`no message with uid ${opts.uid} in folder ${opts.folder}`, EXIT.PROTO)
  }
  if (opts['mark-seen']) {
    message.unread = false
    writeJson(path.join(home(), 'mailbox.json'), box)
  }
  return {
    uid: message.uid,
    subject: message.subject,
    from: message.from,
    to: message.to || [],
    cc: message.cc || [],
    date: message.date,
    messageId: message.messageId,
    inReplyTo: message.inReplyTo || '',
    text: message.text || '',
    hasHtml: Boolean(message.html),
    attachments: (message.attachments || []).map(a => ({
      filename: a.filename,
      contentType: a.contentType,
      size: a.size,
    })),
  }
}

function fakeSend(draft) {
  const box = fakeMailbox()
  const sent = {
    draftId: draft.draftId,
    to: draft.to,
    cc: draft.cc,
    subject: draft.subject,
    text: draft.text,
    sentAt: new Date().toISOString(),
    approvedBy: draft.approvedBy,
  }
  box.sent.push(sent)
  writeJson(path.join(home(), 'mailbox.json'), box)
  return sent
}

// ---------------------------------------------------------------- imap transport

// Production always speaks TLS. The test suite also runs an in-process IMAP
// server over plain TCP, which needs a net.Socket instead; the factory is a
// test seam, never read from the environment or the CLI.
let socketFactory = (host, port) => tls.connect({ host, port, servername: host })

export function __setSocketFactory(factory) {
  socketFactory = factory
}

class ImapClient {
  constructor(cfg) {
    this.cfg = cfg
    this.socket = null
    this.buffer = ''
    this.tag = 0
    this.waiters = []
    this.failure = null
  }

  connect() {
    return new Promise((resolve, reject) => {
      const { host, port } = this.cfg.imap
      if (!host) return reject(new MailError('MAIL_IMAP_HOST is not set', EXIT.ARGS))
      const socket = socketFactory(host, port)
      this.socket = socket
      socket.setTimeout(20_000)
      // Attach the data handler before the connection completes: the server
      // sends its greeting immediately, and a listener added after the
      // "connect" callback can miss it.
      socket.on('data', chunk => {
        this.buffer += chunk.toString('utf8')
        this.pump()
      })
      socket.on('timeout', () => this.fail(new MailError('imap timed out', EXIT.NET)))
      socket.on('error', error => this.fail(new MailError(`imap: ${error.message}`, EXIT.NET)))
      socket.once('close', () => this.fail(new MailError('imap connection closed', EXIT.NET)))
      const readyEvent = socket.encrypted === true ? 'secureConnect' : 'connect'
      socket.once(readyEvent, () => resolve(socket))
    })
  }

  fail(error) {
    this.failure = error
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter.reject(error)
  }

  pump() {
    while (this.waiters.length > 0) {
      const unit = this.takeUnit()
      if (unit === undefined) return
      this.waiters.shift().resolve(unit)
    }
  }

  // One line, or one line plus the literal it announces ({n}\r\n<n bytes>).
  takeUnit() {
    const headerEnd = this.buffer.indexOf('\r\n')
    if (headerEnd === -1) return undefined
    const line = this.buffer.slice(0, headerEnd)
    const literal = /\{(\d+)\}$/.exec(line)
    if (literal === null) {
      this.buffer = this.buffer.slice(headerEnd + 2)
      return line
    }
    const size = Number(literal[1])
    const bodyStart = headerEnd + 2
    if (this.buffer.length < bodyStart + size) return undefined
    const body = this.buffer.slice(bodyStart, bodyStart + size)
    // A literal is followed by the rest of the response line, usually ")", then CRLF.
    const restStart = bodyStart + size
    const lineEnd = this.buffer.indexOf('\r\n', restStart)
    if (lineEnd === -1) return undefined
    const tail = this.buffer.slice(restStart, lineEnd)
    this.buffer = this.buffer.slice(lineEnd + 2)
    return `${line}\r\n${body}${tail}`
  }

  readUnit() {
    return new Promise((resolve, reject) => {
      this.waiters.push({
        resolve: value => {
          if (process.env.MAILCTL_DEBUG) console.error(`S: ${String(value).slice(0, 200)}`)
          resolve(value)
        },
        reject,
      })
      this.pump()
    })
  }

  async command(text) {
    if (this.failure !== null) throw this.failure
    this.tag += 1
    const tag = `a${this.tag}`
    if (process.env.MAILCTL_DEBUG) {
      const safe = /^LOGIN /.test(text) ? 'LOGIN <redacted>' : text
      console.error(`C: ${tag} ${safe}`)
    }
    this.socket.write(`${tag} ${text}\r\n`)
    const units = []
    for (;;) {
      const unit = await this.readUnit()
      units.push(unit)
      if (unit.startsWith(`${tag} `)) return { units, ok: /\bOK\b/i.test(unit) }
    }
  }

  async login() {
    const { user, pass } = this.cfg
    if (!user || !pass) throw new MailError('MAIL_USER or MAIL_PASS is not set', EXIT.AUTH)
    await this.readUnit() // greeting, already queued by the connect handler
    const result = await this.command(`LOGIN "${user}" "${pass}"`)
    if (!result.ok) throw new MailError('imap login rejected', EXIT.AUTH)
  }

  async select(folder) {
    const result = await this.command(`SELECT "${folder}"`)
    if (!result.ok) throw new MailError(`cannot select folder ${folder}`, EXIT.PROTO)
  }

  async search(unreadOnly) {
    const result = await this.command(`UID SEARCH ${unreadOnly ? 'UNSEEN' : 'ALL'}`)
    const line = result.units.find(unit => /\bSEARCH\b/i.test(unit)) || ''
    return line
      .replace(/^\* SEARCH/i, '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
  }

  async fetchHeaders(uids) {
    if (uids.length === 0) return []
    const range = uids.join(',')
    const result = await this.command(
      `UID FETCH ${range} (UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID)])`,
    )
    const raw = result.units.join('\r\n')
    return splitHeaderBlocks(raw)
  }

  async fetchRaw(uid) {
    const result = await this.command(`UID FETCH ${uid} (UID BODY.PEEK[])`)
    for (const unit of result.units) {
      const split = unit.indexOf('\r\n')
      if (split === -1) continue
      let body = unit.slice(split + 2)
      if (body.endsWith(')')) body = body.slice(0, -1)
      if (body !== '') return body
    }
    return null
  }

  // First 4 KB of the message: enough for a 200-character preview without
  // paying for the full body. A message whose text part starts beyond this
  // window yields an empty preview, which the contract allows.
  async fetchHead(uid) {
    const result = await this.command(`UID FETCH ${uid} (UID BODY.PEEK[]<0.4096>)`)
    for (const unit of result.units) {
      const split = unit.indexOf('\r\n')
      if (split === -1) continue
      let body = unit.slice(split + 2)
      if (body.endsWith(')')) body = body.slice(0, -1)
      if (body !== '') return body
    }
    return null
  }

  async markSeen(uid) {
    await this.command(`UID STORE ${uid} +FLAGS (\\Seen)`)
  }

  close() {
    try {
      this.socket?.write('a999 LOGOUT\r\n')
      this.socket?.end()
    } catch {
      /* ignore */
    }
  }
}

function splitHeaderBlocks(raw) {
  const blocks = []
  const lines = raw.split(/\r\n/)
  let current = null
  for (const line of lines) {
    const uidMatch = /^\* \d+ FETCH \(UID (\d+)/.exec(line)
    if (uidMatch) {
      current = { uid: Number(uidMatch[1]), unread: !/\bSeen\b/.test(line), headers: {} }
      blocks.push(current)
      continue
    }
    if (current === null) continue
    const headerMatch = /^([A-Za-z-]+):\s*(.*)$/.exec(line)
    if (headerMatch) {
      current.headers[headerMatch[1].toLowerCase()] = headerMatch[2].trim()
    }
  }
  return blocks.map(block => ({
    uid: block.uid,
    unread: block.unread,
    date: block.headers.date || '',
    from: [{ name: '', address: extractAddress(block.headers.from || '') }],
    subject: decodeHeader(block.headers.subject || ''),
    preview: '',
    attachments: 0,
  }))
}

function extractAddress(value) {
  const match = /<([^>]+)>/.exec(value)
  return (match ? match[1] : value).trim()
}

function decodeHeader(value) {
  return value
    // Adjacent encoded words are one logical string; RFC 2047 says drop the gap.
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, charset, encoding, data) => {
      const buffer = encoding.toUpperCase() === 'B'
        ? Buffer.from(data, 'base64')
        : quotedPrintableToBuffer(data.replace(/_/g, ' '))
      return decodeCharset(buffer, charset)
    })
}

function quotedPrintableToBuffer(text) {
  const bytes = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '=') {
      const hex = text.slice(i + 1, i + 3)
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16))
        i += 2
        continue
      }
      if (hex === '\r\n') {
        i += 2
        continue
      }
    }
    bytes.push(text.charCodeAt(i) & 0xff)
  }
  return Buffer.from(bytes)
}

function decodeCharset(buffer, charset) {
  const name = String(charset || 'utf-8').toLowerCase()
  if (name.includes('iso-8859-2') || name.includes('latin2')) return buffer.toString('latin1')
  if (name.includes('windows-1250') || name.includes('cp1250')) return buffer.toString('latin1')
  if (name.includes('iso-8859-1') || name.includes('latin1')) return buffer.toString('latin1')
  return buffer.toString('utf8')
}

function splitMessage(raw) {
  const index = raw.indexOf('\r\n\r\n')
  const head = index === -1 ? raw : raw.slice(0, index)
  const body = index === -1 ? '' : raw.slice(index + 4)
  const headers = {}
  let last = null
  for (const line of head.split(/\r\n/)) {
    if (/^[ \t]/.test(line) && last !== null) {
      headers[last] += ` ${line.trim()}`
      continue
    }
    const match = /^([^:]+):\s*(.*)$/.exec(line)
    if (match) {
      last = match[1].toLowerCase()
      headers[last] = match[2]
    }
  }
  return { headers, body }
}

function parseParams(value) {
  const params = {}
  for (const part of String(value).split(';').slice(1)) {
    const match = /^\s*([^=]+)=(?:"([^"]*)"|([^;]*))/.exec(part)
    if (match) params[match[1].trim().toLowerCase()] = (match[2] ?? match[3] ?? '').trim()
  }
  return params
}

function splitMultipart(body, boundary) {
  const marker = `--${boundary}`
  const chunks = body.split(marker)
  const parts = []
  for (const chunk of chunks.slice(1)) {
    if (chunk.startsWith('--')) break
    parts.push(chunk.replace(/^\r\n/, '').replace(/\r\n$/, ''))
  }
  return parts
}

function parseEntity(headers, body, out) {
  const contentType = headers['content-type'] || 'text/plain; charset=utf-8'
  const type = contentType.split(';')[0].trim().toLowerCase()
  const params = parseParams(contentType)
  const encoding = headers['content-transfer-encoding'] || ''
  const disposition = headers['content-disposition'] || ''

  if (type.startsWith('multipart/')) {
    const boundary = params.boundary
    if (!boundary) return
    for (const part of splitMultipart(body, boundary)) {
      const parsed = splitMessage(part)
      parseEntity(parsed.headers, parsed.body, out)
    }
    return
  }

  const decoded = decodeTransfer(body, encoding)
  const filename = params.name || parseParams(disposition).filename || ''
  const isAttachment = /attachment/i.test(disposition) || filename !== ''

  if (isAttachment) {
    out.attachments.push({
      filename: filename || 'attachment',
      contentType: type || 'application/octet-stream',
      size: decoded.length,
    })
    return
  }
  if (type === 'text/plain') {
    if (out.text === '') out.text = decodeCharset(decoded, params.charset)
    return
  }
  if (type === 'text/html') {
    out.hasHtml = true
    if (out.html === '') out.html = decodeCharset(decoded, params.charset)
  }
}

function decodeTransfer(body, encoding) {
  const name = String(encoding || '').toLowerCase().trim()
  if (name === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64')
  if (name === 'quoted-printable') return quotedPrintableToBuffer(body)
  return Buffer.from(body, 'utf8')
}

function parseAddressList(value) {
  if (!value) return []
  return String(value).split(',').map(entry => {
    const match = /^(.*?)\s*<([^>]+)>/.exec(entry.trim())
    if (match) return { name: decodeHeader(match[1].replace(/^"|"$/g, '')), address: match[2].trim() }
    return { name: '', address: entry.trim() }
  }).filter(entry => entry.address !== '')
}

function parseFullMessage(raw) {
  const { headers, body } = splitMessage(raw)
  const out = { text: '', html: '', hasHtml: false, attachments: [] }
  parseEntity(headers, body, out)
  return {
    text: out.text,
    hasHtml: out.hasHtml,
    attachments: out.attachments,
    to: parseAddressList(headers.to),
    cc: parseAddressList(headers.cc),
    messageId: (headers['message-id'] || '').trim(),
    inReplyTo: (headers['in-reply-to'] || '').trim(),
    subject: decodeHeader(headers.subject || ''),
    from: parseAddressList(headers.from),
    date: headers.date || '',
  }
}

// ---------------------------------------------------------------- smtp transport

function smtpSend(cfg, draft) {
  return new Promise((resolve, reject) => {
    const { host, port } = cfg.smtp
    if (!host) return reject(new MailError('MAIL_SMTP_HOST is not set', EXIT.ARGS))
    if (!cfg.user || !cfg.pass) return reject(new MailError('MAIL_USER or MAIL_PASS is not set', EXIT.AUTH))

    const socket = tls.connect({ host, port, servername: host })
    let buffer = ''
    let waiter = null
    let settled = false

    const finish = error => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* ignore */ }
      if (error) reject(error)
      else resolve({ messageId: draft.messageId })
    }

    socket.setTimeout(20_000)
    socket.on('timeout', () => finish(new MailError('smtp timed out', EXIT.NET)))
    socket.on('error', error => finish(new MailError(`smtp: ${error.message}`, EXIT.NET)))

    // A reply may span several lines ("250-..." continuation, final "250 ...").
    const drain = () => {
      for (;;) {
        const index = buffer.indexOf('\r\n')
        if (index === -1) return
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        if (/^\d{3}-/.test(line)) continue
        if (!/^\d{3} /.test(line)) continue
        if (waiter !== null) {
          const resolveWaiter = waiter
          waiter = null
          resolveWaiter(line)
        }
      }
    }

    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      drain()
    })

    const next = () => new Promise(resolveLine => {
      waiter = resolveLine
      drain()
    })

    const expect = async codes => {
      const line = await next()
      const code = Number(line.slice(0, 3))
      if (!codes.includes(code)) throw new MailError(`smtp rejected: ${line}`, EXIT.PROTO)
      return line
    }

    socket.once('secureConnect', async () => {
      try {
        await expect([220])
        socket.write('EHLO mailctl\r\n')
        await expect([250])
        socket.write('AUTH LOGIN\r\n')
        await expect([334])
        socket.write(`${Buffer.from(cfg.user).toString('base64')}\r\n`)
        await expect([334])
        socket.write(`${Buffer.from(cfg.pass).toString('base64')}\r\n`)
        await expect([235])
        socket.write(`MAIL FROM:<${cfg.user}>\r\n`)
        await expect([250])
        socket.write(`RCPT TO:<${draft.to[0].address}>\r\n`)
        await expect([250, 251])
        socket.write('DATA\r\n')
        await expect([354])
        socket.write(`${buildMime(cfg.user, draft).replace(/\r\n\./g, '\r\n..')}\r\n.\r\n`)
        await expect([250])
        socket.write('QUIT\r\n')
        finish(null)
      } catch (error) {
        finish(error)
      }
    })
  })
}

function buildMime(from, draft) {
  const lines = [
    `From: ${from}`,
    `To: ${draft.to.map(t => t.address).join(', ')}`,
  ]
  if (draft.cc?.length) lines.push(`Cc: ${draft.cc.map(t => t.address).join(', ')}`)
  lines.push(`Subject: ${draft.subject}`)
  lines.push(`Date: ${new Date().toUTCString()}`)
  lines.push(`Message-ID: ${draft.messageId}`)
  if (draft.inReplyTo) {
    lines.push(`In-Reply-To: ${draft.inReplyTo}`)
    lines.push(`References: ${draft.inReplyTo}`)
  }
  lines.push('MIME-Version: 1.0')
  lines.push('Content-Type: text/plain; charset=utf-8')
  lines.push('Content-Transfer-Encoding: 8bit')
  lines.push('')
  lines.push(draft.text)
  return lines.join('\r\n')
}

// ---------------------------------------------------------------- commands

function validatedLimit(raw) {
  if (raw === undefined) return 20
  if (!/^\d+$/.test(String(raw))) throw new MailError('--limit must be a positive integer', EXIT.ARGS)
  const value = Number(raw)
  if (value < 1) throw new MailError('--limit must be at least 1', EXIT.ARGS)
  if (value > 50) throw new MailError('refusing more than 50 messages per call', EXIT.SAFETY)
  return value
}

function listMessages(opts) {
  const cfg = config()
  const limit = validatedLimit(opts.limit)
  if (cfg.transport === 'fake') return fakeList({ ...opts, limit })
  return imapList({ ...opts, limit }, cfg)
}

async function imapList(opts, cfg) {
  const client = new ImapClient(cfg)
  const stage = process.env.MAILCTL_DEBUG ? text => console.error(`stage: ${text}`) : () => {}
  try {
    await client.connect()
    stage('connected')
    await client.login()
    stage('logged in')
    await client.select(opts.folder || 'INBOX')
    stage('selected')
    const uids = await client.search(opts.unread)
    stage(`search ${uids.length}`)
    const wanted = uids.sort((a, b) => b - a).slice(0, opts.limit)
    const blocks = await client.fetchHeaders(wanted)
    stage(`fetched ${blocks.length}`)
    const items = blocks
      .map(block => ({
        uid: block.uid,
        unread: block.unread,
        date: block.date,
        from: block.from,
        subject: block.subject,
        preview: '',
        attachments: 0,
      }))
      .sort((a, b) => b.uid - a.uid)
      .slice(0, opts.limit)

    // The contract requires a preview on every transport. Before this loop
    // existed, `list` over IMAP returned "" while only the fake transport was
    // tested: the contract held in tests, not in production.
    for (const item of items) {
      try {
        const head = await client.fetchHead(item.uid)
        if (head !== null) item.preview = previewOf(parseFullMessage(head).text)
      } catch {
        // A single unreadable message must not fail the whole list: the preview
        // stays empty and the message is still triageable by subject.
        item.preview = ''
      }
    }
    stage(`previews ${items.filter(item => item.preview !== '').length}/${items.length}`)
    return items
  } finally {
    client.close()
  }
}

async function readMessage(opts) {
  const cfg = config()
  if (cfg.transport === 'fake') return fakeRead(opts)
  const client = new ImapClient(cfg)
  if (!/^\d+$/.test(String(opts.uid))) throw new MailError('--uid must be an integer', EXIT.ARGS)
  try {
    await client.connect()
    await client.login()
    await client.select(opts.folder || 'INBOX')
    const raw = await client.fetchRaw(Number(opts.uid))
    if (raw === null) throw new MailError(`no message with uid ${opts.uid}`, EXIT.PROTO)
    if (opts['mark-seen']) await client.markSeen(Number(opts.uid))
    const parsed = parseFullMessage(raw)
    return {
      uid: Number(opts.uid),
      subject: parsed.subject,
      from: parsed.from,
      to: parsed.to,
      cc: parsed.cc,
      date: parsed.date,
      messageId: parsed.messageId,
      inReplyTo: parsed.inReplyTo,
      text: parsed.text,
      hasHtml: parsed.hasHtml,
      attachments: parsed.attachments,
    }
  } finally {
    client.close()
  }
}

function createDraft(opts) {
  ensureHome()
  if (!opts.file) throw new MailError('--file is required', EXIT.ARGS)
  const input = readJson(opts.file, null)
  if (!input) throw new MailError(`cannot read draft file ${opts.file}`, EXIT.ARGS)
  if ('bcc' in input) throw new MailError('bcc is outside this contract', EXIT.ARGS)
  if ('attachments' in input) throw new MailError('attachments are outside this contract', EXIT.ARGS)
  const to = Array.isArray(input.to) ? input.to : []
  const cc = Array.isArray(input.cc) ? input.cc : []
  if (to.length === 0) throw new MailError('draft has no recipients', EXIT.ARGS)
  if (to.length + cc.length > 5) throw new MailError('more than 5 recipients across to and cc', EXIT.SAFETY)
  if (!String(input.text || '').trim()) throw new MailError('draft body is empty', EXIT.SAFETY)

  const draft = {
    draftId: `d-${crypto.randomUUID()}`,
    to,
    cc,
    subject: input.subject || '',
    text: input.text,
    inReplyTo: input.inReplyTo || '',
    messageId: `<${crypto.randomUUID()}@mailctl>`,
    status: 'pending_approval',
    createdAt: new Date().toISOString(),
  }
  const store = readJson(path.join(home(), 'drafts.json'), { drafts: [] })
  store.drafts.push(draft)
  writeJson(path.join(home(), 'drafts.json'), store)
  return {
    draftId: draft.draftId,
    to: draft.to,
    cc: draft.cc,
    subject: draft.subject,
    status: draft.status,
  }
}

async function sendDraft(opts) {
  ensureHome()
  if (!opts.draft) throw new MailError('--draft is required', EXIT.ARGS)
  if (opts.approved === true) throw new MailError('--approved requires a value', EXIT.ARGS)
  if (typeof opts.approved !== 'string' || opts.approved.trim() === '') {
    throw new MailError('refusing to send without --approved', EXIT.SAFETY)
  }
  const store = readJson(path.join(home(), 'drafts.json'), { drafts: [] })
  const draft = store.drafts.find(d => d.draftId === opts.draft)
  if (!draft) throw new MailError(`no draft ${opts.draft}`, EXIT.ARGS)
  if (draft.status === 'sent') throw new MailError('draft already sent', EXIT.SAFETY)

  const cfg = config()
  if (cfg.transport === 'fake') fakeSend({ ...draft, approvedBy: String(opts.approved) })
  else await smtpSend(cfg, draft)

  draft.status = 'sent'
  draft.sentAt = new Date().toISOString()
  writeJson(path.join(home(), 'drafts.json'), store)

  return {
    draftId: draft.draftId,
    to: draft.to,
    cc: draft.cc,
    subject: draft.subject,
    status: 'sent',
    sentAt: draft.sentAt,
  }
}

export async function run(argv, io = {}) {
  const out = io.out || (s => process.stdout.write(s))
  const err = io.err || (s => process.stderr.write(s))
  const [command, ...rest] = argv
  const opts = parseArgs(rest)

  try {
    const transport = process.env.MAILCTL_TRANSPORT || 'fake'
    if (transport !== 'fake' && transport !== 'imap') {
      throw new MailError(`unknown transport: ${transport}`, EXIT.ARGS)
    }
    let result
    switch (command) {
      case 'list':
        result = await listMessages(opts)
        break
      case 'read':
        result = await readMessage(opts)
        break
      case 'draft':
        result = createDraft(opts)
        break
      case 'send':
        result = await sendDraft(opts)
        break
      default:
        throw new MailError(`unknown command: ${command ?? '(none)'}`, EXIT.ARGS)
    }
    out(`${JSON.stringify(result)}\n`)
    return EXIT.OK
  } catch (error) {
    const code = error instanceof MailError ? error.code : EXIT.PROTO
    err(`${JSON.stringify({ error: error.message, code })}\n`)
    return code
  }
}

const isMain = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  // process.exit() can drop buffered stdout when it is a pipe. Set the code and
  // let the process end on its own.
  run(process.argv.slice(2)).then(code => {
    process.exitCode = code
  })
}
