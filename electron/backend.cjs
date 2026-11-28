// Mail backend that runs inside the app (Electron main process).
//
// The app used to call a backend on a server of ours, which
// logged in to the mailboxes on its behalf. That server is gone: this file does
// the same job on the user's own PC, talking IMAP/SMTP straight to the mail
// provider. The renderer reaches it over IPC (see main.cjs / preload.cjs) with
// the same paths the old HTTP API had.
//
// Each account keeps one IMAP connection open. Every request reuses it, it
// connects again when the server drops it, and between requests it waits on
// the inbox, where the server reports new mail as it arrives (onEvent).
//
// The message list carries headers and a short preview only. A message's body
// is downloaded when it is opened.
//
// Storage lives in the app's userData folder:
//   accounts.json          account settings; passwords encrypted by the OS
//                          (Electron safeStorage = Windows DPAPI)
//   cache/<id>/<folder>.json
//                          every message header fetched from that folder, by
//                          UID under the folder's UIDVALIDITY. Shown as soon
//                          as the folder opens, and when offline.
//   cache/<id>/bodies/<folder>/<uidvalidity>-<uid>.json
//                          bodies of messages that were opened
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const dns = require('dns').promises
const { ImapFlow } = require('imapflow')
const nodemailer = require('nodemailer')

const PRESETS = {
  'gmail.com': ['imap.gmail.com', 'smtp.gmail.com'],
  'googlemail.com': ['imap.gmail.com', 'smtp.gmail.com'],
  'outlook.com': ['outlook.office365.com', 'smtp.office365.com'],
  'hotmail.com': ['outlook.office365.com', 'smtp.office365.com'],
  'hotmail.co.uk': ['outlook.office365.com', 'smtp.office365.com'],
  'live.com': ['outlook.office365.com', 'smtp.office365.com'],
  'msn.com': ['outlook.office365.com', 'smtp.office365.com'],
  'yahoo.com': ['imap.mail.yahoo.com', 'smtp.mail.yahoo.com'],
  'ymail.com': ['imap.mail.yahoo.com', 'smtp.mail.yahoo.com'],
  'icloud.com': ['imap.mail.me.com', 'smtp.mail.me.com'],
  'me.com': ['imap.mail.me.com', 'smtp.mail.me.com'],
  'mac.com': ['imap.mail.me.com', 'smtp.mail.me.com'],
}

// Own domains hosted by a known provider: work out the servers from the MX
// record, e.g. mx00.ionos.co.uk → imap.ionos.co.uk / smtp.ionos.co.uk.
async function hostsFromMx(domain) {
  try {
    const mx = (await dns.resolveMx(domain)).sort((a, b) => a.priority - b.priority)
    for (const { exchange } of mx) {
      const host = exchange.toLowerCase().replace(/\.$/, '')
      const ionos = host.match(/(?:^|\.)ionos\.(co\.uk|de|com|fr|es|it|mx|ca)$/)
      if (ionos) return [`imap.ionos.${ionos[1]}`, `smtp.ionos.${ionos[1]}`]
      if (host.endsWith('.google.com') || host.endsWith('.googlemail.com')) return ['imap.gmail.com', 'smtp.gmail.com']
      if (host.endsWith('.protection.outlook.com')) return ['outlook.office365.com', 'smtp.office365.com']
    }
  } catch {}
  return null
}

const TRASH = ['Trash', 'INBOX.Trash', '[Gmail]/Trash', 'Deleted Items', 'Deleted Messages']
const ARCHIVE = ['Archive', 'INBOX.Archive', '[Gmail]/All Mail', 'Archived']
const JUNK = ['Junk', 'Spam', 'INBOX.Junk', '[Gmail]/Spam', 'Junk Email']

// ── MIME parser (from the old server; bodies now decoded in their charset,
//    so "£" no longer shows up as "Â£"). Used for messages whose structure
//    has no text part to download on its own. ──────────────────────────────────
function charsetOf(contentType) {
  const m = (contentType || '').match(/charset=["']?([^"';\s]+)/i)
  return m ? m[1].toLowerCase() : 'utf-8'
}
function bytesToText(buf, charset) {
  try { return new TextDecoder(charset).decode(buf) } catch { return buf.toString('utf8') }
}
function decodeBody(raw, encoding, charset) {
  const enc = (encoding || '').toLowerCase().trim()
  if (enc === 'quoted-printable') {
    const bin = raw.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    return bytesToText(Buffer.from(bin, 'latin1'), charset)
  }
  if (enc === 'base64') {
    try { return bytesToText(Buffer.from(raw.replace(/\s/g, ''), 'base64'), charset) } catch { return raw }
  }
  return raw
}
function getHeader(headers, name) {
  const match = headers.match(new RegExp(`^${name}:\\s*(.+?)(?=\\n[^\\s]|$)`, 'im'))
  return match ? match[1].replace(/\n\s+/g, ' ').trim() : null
}
function extractBoundary(contentType) {
  const m = contentType.match(/boundary=["']?([^"';\s\r\n]+)["']?/i)
  return m ? m[1] : null
}
function escapeRegex(str) { return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
function parseMultipart(body, boundary, depth = 0) {
  if (depth > 5) return { body: '', isHtml: false }
  const parts = body.split(new RegExp(`\\n?--${escapeRegex(boundary)}(?:--)?\\n?`))
  let htmlPart = null, plainPart = null
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed || trimmed === '--') continue
    const blankLine = trimmed.indexOf('\n\n')
    if (blankLine === -1) continue
    const partHeaders = trimmed.substring(0, blankLine)
    const partBody = trimmed.substring(blankLine + 2)
    const ct = getHeader(partHeaders, 'content-type') || ''
    const enc = getHeader(partHeaders, 'content-transfer-encoding') || ''
    if (ct.toLowerCase().includes('multipart')) {
      const sub = extractBoundary(ct)
      if (sub) {
        const r = parseMultipart(partBody, sub, depth + 1)
        if (r.isHtml && !htmlPart) htmlPart = r.body
        else if (!r.isHtml && r.body && !plainPart) plainPart = r.body
      }
    } else if (ct.toLowerCase().includes('text/html')) {
      const d = decodeBody(partBody, enc, charsetOf(ct))
      if (d && d.trim()) htmlPart = d
    } else if (ct.toLowerCase().includes('text/plain')) {
      const d = decodeBody(partBody, enc, charsetOf(ct))
      if (d && d.trim()) plainPart = d
    }
  }
  if (htmlPart) return { body: htmlPart, isHtml: true }
  if (plainPart) return { body: plainPart, isHtml: false }
  return { body: '', isHtml: false }
}
function parseRawEmail(raw) {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const blankLine = normalized.indexOf('\n\n')
  if (blankLine === -1) return { body: raw, isHtml: false }
  const headerSection = normalized.substring(0, blankLine)
  const bodySection = normalized.substring(blankLine + 2)
  const contentType = getHeader(headerSection, 'content-type') || 'text/plain'
  const encoding = getHeader(headerSection, 'content-transfer-encoding') || ''
  if (contentType.toLowerCase().includes('multipart')) {
    const boundary = extractBoundary(contentType)
    if (boundary) {
      const result = parseMultipart(bodySection, boundary)
      if (result.body) return result
    }
  }
  const isHtml = contentType.toLowerCase().includes('text/html')
  const decoded = decodeBody(bodySection, encoding, charsetOf(contentType))
  if (!isHtml && decoded.match(/^--[^\s]+\s*\n/m)) {
    const bm = decoded.match(/^--([^\s\r\n]+)/m)
    if (bm) {
      const result = parseMultipart(decoded, bm[1])
      if (result.body) return result
    }
  }
  return { body: decoded, isHtml }
}

// ── List previews ─────────────────────────────────────────────────────────────
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
function htmlToText(html) {
  return html
    .replace(/<(style|script|head|title)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/<[^>]*(?:>|$)/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
      if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? match
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      try { return String.fromCodePoint(code) } catch { return ' ' }
    })
}
const SNIPPET_CHARS = 200
function toSnippet(text) {
  return String(text || '')
    .replace(/[­͏​-‏⁠﻿]/g, '') // invisible filler newsletters pad previews with
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SNIPPET_CHARS)
}

// A part fetched only up to a byte limit: decode what arrived whole and drop
// a character cut in half at the end.
function decodePartial(buf, encoding, charset) {
  const enc = (encoding || '').toLowerCase()
  let bytes = buf
  if (enc === 'base64') {
    const clean = buf.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, '')
    bytes = Buffer.from(clean.slice(0, clean.length - (clean.length % 4)), 'base64')
  } else if (enc === 'quoted-printable') {
    const raw = buf.toString('latin1').replace(/=\r?\n/g, '').replace(/=[0-9A-Fa-f]?$/, '')
    bytes = Buffer.from(raw.replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1')
  }
  return bytesToText(bytes, charset || 'utf-8').replace(/�+$/, '')
}

// The parts a message is read from: its first HTML and plain-text parts that
// are not attachments, outside any message attached to it.
function textParts(node, found = { html: null, plain: null }) {
  if (!node || node.type === 'message/rfc822') return found
  if (Array.isArray(node.childNodes) && String(node.type || '').startsWith('multipart/')) {
    for (const child of node.childNodes) textParts(child, found)
    return found
  }
  if (node.disposition === 'attachment') return found
  const part = { part: node.part || '1', encoding: node.encoding || '', charset: node.parameters?.charset || '' }
  if (node.type === 'text/html' && !found.html) found.html = part
  if (node.type === 'text/plain' && !found.plain) found.plain = part
  return found
}

// "1,2,3,7,9,10" → "1:3,7,9:10"
function packUids(uids) {
  const sorted = [...new Set(uids)].sort((a, b) => a - b)
  const out = []
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i]
    while (i + 1 < sorted.length && sorted[i + 1] === sorted[i] + 1) i++
    out.push(start === sorted[i] ? String(start) : `${start}:${sorted[i]}`)
  }
  return out.join(',')
}

// Unified inbox: each account's list is newest first in its own order. Taking
// the newest head each time keeps every account's share a prefix of its list,
// so the renderer can page on with per-account offsets and never skip a mail.
function mergeNewest(lists, limit) {
  const next = lists.map(() => 0)
  const out = []
  while (out.length < limit) {
    let best = -1
    for (let i = 0; i < lists.length; i++) {
      if (next[i] >= lists[i].length) continue
      if (best === -1 || lists[i][next[i]].date > lists[best][next[best]].date) best = i
    }
    if (best === -1) break
    out.push(lists[best][next[best]++])
  }
  return out
}

function parseOffsets(value) {
  if (!value) return null
  const offsets = new Map()
  for (const item of String(value).split(',')) {
    const [id, n] = item.split(':')
    if (id) offsets.set(id, Math.max(parseInt(n) || 0, 0))
  }
  return offsets
}

const PLAIN_PREVIEW_BYTES = 2048
const HTML_PREVIEW_BYTES = 16 * 1024
const BODY_MAX_BYTES = 4 * 1024 * 1024

// ── Backend ───────────────────────────────────────────────────────────────────
// encrypt/decrypt may be async (Electron's safeStorage async API is).
// onEvent({ type: 'mailbox', accountId, folder }) reports a folder that changed
// on the server: new mail, or mail deleted or flagged from another device.
function createBackend({ dataDir, encrypt, decrypt, onEvent = () => {}, ImapClient = ImapFlow, timing = {} }) {
  // Back to the inbox before ImapFlow's own 15 s auto-IDLE delay runs out, so
  // IDLE starts there rather than in the folder last opened.
  const WATCH_DELAY = timing.watchDelay ?? 10 * 1000
  const RETRY_BASE = timing.retryBase ?? 5 * 1000
  const RETRY_MAX = 5 * 60 * 1000
  const EVENT_DELAY = timing.eventDelay ?? 300

  const accountsFile = path.join(dataDir, 'accounts.json')
  const cacheRoot = path.join(dataDir, 'cache')
  fs.mkdirSync(cacheRoot, { recursive: true })

  function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(value))
    fs.renameSync(tmp, file)
  }
  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
  }
  const loadAccounts = () => readJson(accountsFile, [])
  const saveAccounts = (list) => writeJson(accountsFile, list)
  const findAccount = (id) => loadAccounts().find(a => a.id === id) || null
  const publicAccount = (a) => ({ id: a.id, label: a.label, email: a.email, type: a.type })

  // ── Cache ───────────────────────────────────────────────────────────────────
  const folderKey = (accountId, folder) => `${accountId}\n${folder}`
  const cacheFile = (accountId, folder) => path.join(cacheRoot, accountId, `${encodeURIComponent(folder)}.json`)
  const bodyDir = (accountId, folder) => path.join(cacheRoot, accountId, 'bodies', encodeURIComponent(folder))
  const bodyFile = (accountId, folder, uidValidity, uid) => path.join(bodyDir(accountId, folder), `${uidValidity}-${uid}.json`)
  const folderCaches = new Map() // accountId\nfolder → { uidValidity, messages: { uid → row } }

  // Up to 1.2.0 the cache was the first page only, as an array with full bodies.
  function upgradeCache(list) {
    const messages = {}
    for (const m of list) {
      if (!m || !m.uid) continue
      const { body, ...row } = m
      messages[m.uid] = { ...row, snippet: toSnippet(m.is_html ? htmlToText(body || '') : body) }
    }
    return { uidValidity: null, messages }
  }
  function folderCache(accountId, folder) {
    const key = folderKey(accountId, folder)
    let cache = folderCaches.get(key)
    if (!cache) {
      const stored = readJson(cacheFile(accountId, folder), null)
      if (Array.isArray(stored)) cache = upgradeCache(stored)
      else if (stored && stored.messages) cache = stored
      else cache = { uidValidity: null, messages: {} }
      folderCaches.set(key, cache)
    }
    return cache
  }
  function saveFolderCache(accountId, folder) {
    try { writeJson(cacheFile(accountId, folder), folderCache(accountId, folder)) } catch {}
  }
  // A new UIDVALIDITY means the server renumbered the folder, so nothing cached
  // for it can be matched to a message any more.
  function cacheForMailbox(accountId, folder, uidValidity) {
    const cache = folderCache(accountId, folder)
    if (cache.uidValidity !== uidValidity) {
      cache.uidValidity = uidValidity
      cache.messages = {}
      fs.rmSync(bodyDir(accountId, folder), { recursive: true, force: true })
      saveFolderCache(accountId, folder)
    }
    return cache
  }
  function cachedRows(accountId, folder, limit, offset) {
    return Object.values(folderCache(accountId, folder).messages)
      .sort((a, b) => b.uid - a.uid)
      .slice(offset, offset + limit)
  }
  function forgetMessage(accountId, folder, uid) {
    const cache = folderCache(accountId, folder)
    if (!cache.messages[uid]) return
    delete cache.messages[uid]
    saveFolderCache(accountId, folder)
    if (cache.uidValidity) fs.rmSync(bodyFile(accountId, folder, cache.uidValidity, uid), { force: true })
  }

  // ── One IMAP connection per account ─────────────────────────────────────────
  function imapOptions(account, password) {
    const port = account.imap_port || 993
    return {
      host: account.imap_host,
      port,
      secure: port === 993,
      auth: { user: account.username || account.email, pass: password },
      logger: false,
      // Renew IDLE now and then so routers don't drop a quiet connection.
      maxIdleTime: 5 * 60 * 1000,
    }
  }

  const connections = new Map() // accountId → connection
  const aliases = new Map() // accountId\nmailbox path → folder name the app asked for

  function connectionFor(account) {
    let conn = connections.get(account.id)
    if (!conn) {
      conn = createConnection(account)
      connections.set(account.id, conn)
    }
    return conn
  }

  function createConnection(account) {
    let client = null
    let connecting = null
    let closed = false
    let authFailed = false
    let retries = 0
    let retryTimer = null
    let watchTimer = null
    const eventTimers = new Map()

    // ImapFlow reports changes one message at a time; tell the app once.
    function changed(mailboxPath) {
      clearTimeout(eventTimers.get(mailboxPath))
      const timer = setTimeout(() => {
        eventTimers.delete(mailboxPath)
        const folder = aliases.get(folderKey(account.id, mailboxPath)) || mailboxPath
        try { onEvent({ type: 'mailbox', accountId: account.id, folder }) } catch {}
      }, EVENT_DELAY)
      timer.unref?.()
      eventTimers.set(mailboxPath, timer)
    }

    async function open() {
      const c = new ImapClient(imapOptions(account, await decrypt(account.password_enc)))
      // Failures also reach the command that hit them; without a listener an
      // 'error' event would take the whole app down.
      c.on('error', () => {})
      c.on('close', () => {
        if (client === c) client = null
        scheduleRetry()
      })
      c.on('exists', (e) => { if (e.count > e.prevCount) changed(e.path) })
      // Our own moves and flag changes come back as these too, while a command
      // runs. Changes made elsewhere arrive while the connection idles.
      c.on('expunge', (e) => { if (c.idling) changed(e.path) })
      c.on('flags', (e) => { if (c.idling) changed(e.path) })
      await c.connect()
      if (closed) {
        c.logout().catch(() => {})
        throw new Error('This account was removed')
      }
      client = c
      retries = 0
      // The password works again, so reconnect in the background again.
      authFailed = false
      return c
    }

    function get() {
      if (closed) return Promise.reject(new Error('This account was removed'))
      if (client && client.usable) return Promise.resolve(client)
      if (!connecting) {
        connecting = open()
          .catch((err) => {
            if (err && err.authenticationFailed) authFailed = true
            scheduleRetry()
            throw err
          })
          .finally(() => { connecting = null })
      }
      return connecting
    }

    // Keep a connection up (with growing pauses while offline) so new mail
    // keeps being reported. A refused password is not retried.
    function scheduleRetry() {
      if (closed || authFailed || retryTimer) return
      const delay = Math.min(RETRY_BASE * 2 ** retries, RETRY_MAX)
      retries++
      retryTimer = setTimeout(() => {
        retryTimer = null
        if (closed || authFailed) return
        get().then(watchInbox, () => {})
      }, delay)
      retryTimer.unref?.()
    }

    // Between requests the connection sits on the inbox; ImapFlow starts IDLE
    // there by itself once the connection has been quiet for a moment.
    async function watchInbox() {
      const c = client
      if (closed || !c || !c.usable) return
      if (c.mailbox && c.mailbox.path === 'INBOX') return
      try { (await c.getMailboxLock('INBOX')).release() } catch {}
    }
    function scheduleWatch() {
      clearTimeout(watchTimer)
      watchTimer = setTimeout(watchInbox, WATCH_DELAY)
      watchTimer.unref?.()
    }

    async function run(fn) {
      clearTimeout(watchTimer)
      try {
        let c = await get()
        try {
          return await fn(c)
        } catch (err) {
          // The connection died under the request (sleep, network change):
          // connect again and try once more.
          if (closed || c.usable) throw err
          c = await get()
          return await fn(c)
        }
      } finally {
        if (!closed) scheduleWatch()
      }
    }

    function close() {
      closed = true
      clearTimeout(retryTimer)
      clearTimeout(watchTimer)
      for (const timer of eventTimers.values()) clearTimeout(timer)
      const c = client
      client = null
      if (!c) return Promise.resolve()
      return c.logout().catch(() => { try { c.close() } catch {} })
    }

    return { run, close }
  }

  function closeAll() {
    const all = [...connections.values()].map(conn => conn.close())
    connections.clear()
    return Promise.all(all)
  }

  // The app asks for "Sent", "Junk", "Trash"…; providers name them differently
  // (e.g. "Sent Items", "Spam"). Use the folder's IMAP special-use role first.
  const SPECIAL = { Sent: '\\Sent', Drafts: '\\Drafts', Junk: '\\Junk', Trash: '\\Trash', Archive: '\\Archive' }
  const folderLists = new Map() // accountId → { at, boxes }
  async function mailboxes(client, account) {
    const hit = folderLists.get(account.id)
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.boxes
    const boxes = await client.list()
    folderLists.set(account.id, { at: Date.now(), boxes })
    return boxes
  }
  async function resolveFolder(client, account, folder) {
    let resolved = folder
    if (folder.toUpperCase() === 'INBOX') resolved = 'INBOX'
    else {
      const boxes = await mailboxes(client, account)
      if (!boxes.some(b => b.path === folder)) {
        const role = SPECIAL[folder]
        const special = role && boxes.find(b => b.specialUse === role)
        if (special) resolved = special.path
      }
    }
    aliases.set(folderKey(account.id, resolved), folder)
    return resolved
  }
  async function lockFolder(client, account, folder) {
    return client.getMailboxLock(await resolveFolder(client, account, folder))
  }

  function toRow(account, folder, msg, preview) {
    const env = msg.envelope || {}
    const from = env.from?.[0] || {}
    let date = env.date ? new Date(env.date).getTime() : NaN
    if (!Number.isFinite(date) && msg.internalDate) date = new Date(msg.internalDate).getTime()
    return {
      id: `${account.id}-${folder}-${msg.uid}`,
      account_id: account.id,
      folder,
      uid: msg.uid,
      subject: env.subject || '(no subject)',
      from_name: from.name || from.address || '',
      from_email: from.address || '',
      to_email: (env.to || []).map(t => t.address).filter(Boolean).join(', '),
      date: Number.isFinite(date) ? date : 0,
      message_id: env.messageId || '',
      snippet: preview.snippet,
      is_html: preview.isHtml ? 1 : 0,
      read: 0,
      flagged: 0,
    }
  }

  // Previews come from the first couple of KB of each message's text part,
  // fetched for all messages that share a part number in one command.
  async function fetchPreviews(client, msgs) {
    const previews = new Map()
    const groups = new Map()
    for (const msg of msgs) {
      const { html, plain } = textParts(msg.bodyStructure)
      previews.set(msg.uid, { snippet: '', isHtml: !!html })
      const part = plain || html
      if (!part) continue
      const maxLength = part === plain ? PLAIN_PREVIEW_BYTES : HTML_PREVIEW_BYTES
      const key = `${part.part}|${maxLength}`
      if (!groups.has(key)) groups.set(key, { part: part.part, maxLength, items: new Map() })
      groups.get(key).items.set(msg.uid, { part, isHtml: part === html })
    }
    for (const group of groups.values()) {
      try {
        const query = { uid: true, bodyParts: [{ key: group.part, maxLength: group.maxLength }] }
        for await (const res of client.fetch(packUids([...group.items.keys()]), query, { uid: true })) {
          const item = group.items.get(res.uid)
          const buf = item && res.bodyParts?.get(group.part.toLowerCase())
          if (!buf) continue
          const text = decodePartial(buf, item.part.encoding, item.part.charset)
          previews.get(res.uid).snippet = toSnippet(item.isHtml ? htmlToText(text) : text)
        }
      } catch {} // a missing preview is no reason to fail the list
    }
    return previews
  }

  // One page of a folder, newest first. Headers of messages seen before come
  // from the cache; only their flags are asked again.
  async function fetchPage(account, folder, limit, offset) {
    return connectionFor(account).run(async (client) => {
      const lock = await lockFolder(client, account, folder)
      try {
        const box = client.mailbox
        const cache = cacheForMailbox(account.id, folder, String(box.uidValidity))
        const total = box.exists || 0
        if (total === 0 || offset >= total) {
          if (total === 0 && Object.keys(cache.messages).length) {
            cache.messages = {}
            saveFolderCache(account.id, folder)
            fs.rmSync(bodyDir(account.id, folder), { recursive: true, force: true })
          }
          return []
        }
        const seqEnd = total - offset
        const seqStart = Math.max(1, seqEnd - limit + 1)
        const present = []
        for await (const msg of client.fetch(`${seqStart}:${seqEnd}`, { uid: true, flags: true })) present.push(msg)
        if (!present.length) return []

        const missing = present.filter(m => !cache.messages[m.uid]).map(m => m.uid)
        if (missing.length) {
          const fresh = []
          const query = { uid: true, envelope: true, bodyStructure: true, internalDate: true }
          for await (const msg of client.fetch(packUids(missing), query, { uid: true })) fresh.push(msg)
          const previews = await fetchPreviews(client, fresh)
          for (const msg of fresh) cache.messages[msg.uid] = toRow(account, folder, msg, previews.get(msg.uid))
        }

        const seen = new Set()
        for (const m of present) {
          seen.add(m.uid)
          const row = cache.messages[m.uid]
          if (!row) continue
          row.read = m.flags?.has('\\Seen') ? 1 : 0
          row.flagged = m.flags?.has('\\Flagged') ? 1 : 0
        }
        // Cached messages inside this range that the server no longer lists
        // were deleted or moved from another device.
        const low = Math.min(...seen)
        const high = offset === 0 ? Infinity : Math.max(...seen)
        for (const key of Object.keys(cache.messages)) {
          const uid = Number(key)
          if (uid < low || uid > high || seen.has(uid)) continue
          delete cache.messages[key]
          fs.rmSync(bodyFile(account.id, folder, cache.uidValidity, uid), { force: true })
        }
        saveFolderCache(account.id, folder)
        return present
          .sort((a, b) => b.seq - a.seq)
          .map(m => cache.messages[m.uid])
          .filter(Boolean)
      } finally { lock.release() }
    })
  }

  async function listMessages(account, folder, limit, offset, cacheOnly) {
    if (cacheOnly) return cachedRows(account.id, folder, limit, offset)
    try {
      return await fetchPage(account, folder, limit, offset)
    } catch {
      return cachedRows(account.id, folder, limit, offset)
    }
  }

  async function readText(stream, maxBytes) {
    const chunks = []
    let size = 0
    for await (const chunk of stream) {
      chunks.push(chunk)
      size += chunk.length
      if (size >= maxBytes) break
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  // The body of one message, from the cache or downloaded. ImapFlow's
  // download() decodes the part and converts it to UTF-8.
  async function fetchBody(account, folder, uid) {
    const known = folderCache(account.id, folder).uidValidity
    const hit = known && readJson(bodyFile(account.id, folder, known, uid), null)
    if (hit) return hit
    return connectionFor(account).run(async (client) => {
      const lock = await lockFolder(client, account, folder)
      try {
        const uidValidity = String(client.mailbox.uidValidity)
        const file = bodyFile(account.id, folder, uidValidity, uid)
        const cached = readJson(file, null)
        if (cached) return cached
        const msg = await client.fetchOne(String(uid), { uid: true, bodyStructure: true }, { uid: true })
        if (!msg) return null
        const { html, plain } = textParts(msg.bodyStructure)
        const part = html || plain
        let result = null
        if (part) {
          try {
            const download = await client.download(String(uid), part.part, { uid: true })
            if (download && download.content) {
              result = { body: await readText(download.content, BODY_MAX_BYTES), is_html: part === html ? 1 : 0 }
            }
          } catch (err) {
            if (!client.usable) throw err
          }
        }
        if (!result || !result.body.trim()) {
          // No text part to download on its own: parse the message as before.
          const full = await client.fetchOne(String(uid), { uid: true, source: { start: 0, maxLength: BODY_MAX_BYTES } }, { uid: true })
          const parsed = full && full.source ? parseRawEmail(full.source.toString()) : { body: '', isHtml: false }
          result = { body: parsed.body, is_html: parsed.isHtml ? 1 : 0 }
        }
        if (result.body.trim()) {
          try { writeJson(file, result) } catch {}
        }
        return result
      } finally { lock.release() }
    })
  }

  // Only Trash falls back to deleting when no folder is found; Archive/Junk
  // fail instead (the old server deleted the mail in that case too).
  async function moveMessage(account, uid, folder, target) {
    await connectionFor(account).run(async (client) => {
      const boxes = await mailboxes(client, account)
      const special = boxes.find(b => b.specialUse === SPECIAL[target])
      const names = { Trash: TRASH, Archive: ARCHIVE, Junk: JUNK }[target]
      const candidates = [...new Set([special?.path, ...names].filter(Boolean))]
        .filter(p => p === special?.path || boxes.some(b => b.path === p))
      const lock = await lockFolder(client, account, folder)
      try {
        let moved = false
        for (const dest of candidates) {
          try { if (await client.messageMove({ uid }, dest, { uid: true })) { moved = true; break } } catch {}
        }
        if (!moved) {
          if (target !== 'Trash') throw new Error(`No ${target} folder on this account`)
          await client.messageDelete({ uid }, { uid: true })
        }
      } finally { lock.release() }
    })
    forgetMessage(account.id, folder, uid)
  }

  async function addAccount(body) {
    const { label, email, type, imap_host, imap_port, smtp_host, smtp_port, username, password } = body || {}
    if (!email || !type) return [400, { error: 'email and type required' }]
    const address = String(email).trim()
    const domain = address.split('@')[1]?.toLowerCase()
    if (!domain) return [400, { error: 'Enter a full email address' }]
    if (loadAccounts().some(a => a.email.toLowerCase() === address.toLowerCase())) {
      return [400, { error: `${address} is already added` }]
    }

    let imapHost = (imap_host || '').trim(), smtpHost = (smtp_host || '').trim()
    if (!imapHost) {
      const found = PRESETS[domain] || await hostsFromMx(domain) || [`imap.${domain}`, `smtp.${domain}`]
      imapHost = found[0]
      if (!smtpHost) smtpHost = found[1]
    }
    if (!smtpHost) smtpHost = imapHost.replace(/^imap\./, 'smtp.')

    const account = {
      id: crypto.randomUUID(),
      label: (label || '').trim() || address,
      email: address,
      type,
      imap_host: imapHost,
      imap_port: parseInt(imap_port) || 993,
      smtp_host: smtpHost,
      smtp_port: parseInt(smtp_port) || 587,
      username: (username || '').trim() || address,
      created_at: Date.now(),
    }

    try {
      const client = new ImapClient(imapOptions(account, password || ''))
      client.on('error', () => {})
      await client.connect()
      await client.logout()
    } catch (err) {
      return [400, { error: `Connection failed (${imapHost}): ${err.responseText || err.message}` }]
    }

    account.password_enc = password ? await encrypt(password) : ''
    saveAccounts([...loadAccounts(), account])
    return [200, publicAccount(account)]
  }

  function removeAccount(account) {
    saveAccounts(loadAccounts().filter(a => a.id !== account.id))
    const conn = connections.get(account.id)
    connections.delete(account.id)
    if (conn) conn.close()
    folderLists.delete(account.id)
    for (const key of [...folderCaches.keys()]) if (key.startsWith(`${account.id}\n`)) folderCaches.delete(key)
    for (const key of [...aliases.keys()]) if (key.startsWith(`${account.id}\n`)) aliases.delete(key)
    fs.rmSync(path.join(cacheRoot, account.id), { recursive: true, force: true })
  }

  // Message ids are `${accountId}-${folder}-${uid}`; folders can contain '-'.
  function splitMessageId(account, msgId) {
    const prefix = `${account.id}-`
    if (!msgId.startsWith(prefix)) return null
    const m = msgId.slice(prefix.length).match(/^(.*)-(\d+)$/)
    return m ? { folder: m[1], uid: parseInt(m[2]) } : null
  }

  async function route(method, pathname, query, body) {
    const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent)
    const folder = query.get('folder') || 'INBOX'
    const limit = Math.min(parseInt(query.get('limit')) || 100, 500)
    const offset = Math.max(parseInt(query.get('offset')) || 0, 0)
    // cache=1: only what is stored on this PC, without asking the server
    const cacheOnly = query.get('cache') === '1'

    // offsets=<accountId>:<n>,… says how many of each account's messages the
    // app already shows; without it every account starts at `offset`.
    if (parts[0] === 'all-accounts' && parts[1] === 'messages' && method === 'GET') {
      const accounts = loadAccounts()
      if (accounts.length === 0) return [200, []]
      const offsets = parseOffsets(query.get('offsets'))
      const lists = await Promise.all(accounts.map(a =>
        listMessages(a, folder, limit, offsets ? (offsets.get(a.id) || 0) : offset, cacheOnly)))
      return [200, mergeNewest(lists, limit)]
    }

    if (parts[0] !== 'accounts') return [404, { error: 'Not found' }]
    if (parts.length === 1) {
      if (method === 'GET') return [200, loadAccounts().map(publicAccount)]
      if (method === 'POST') return addAccount(body)
      return [405, { error: 'Method not allowed' }]
    }

    const account = findAccount(parts[1])
    if (!account) return [404, { error: 'Not found' }]
    const action = parts[2]

    if (!action && method === 'DELETE') {
      removeAccount(account)
      return [200, { ok: true }]
    }

    if (action === 'status' && method === 'GET') {
      const st = await connectionFor(account).run(async c =>
        c.status(await resolveFolder(c, account, folder), { messages: true, unseen: true }))
      return [200, { total: st.messages || 0, unseen: st.unseen || 0 }]
    }

    if (action === 'folders' && method === 'GET') {
      const list = await connectionFor(account).run(c => c.list())
      folderLists.set(account.id, { at: Date.now(), boxes: list })
      return [200, list.map(f => ({ name: f.name, path: f.path }))]
    }

    if (action === 'send' && method === 'POST') {
      const { to, subject, text, html, replyTo } = body || {}
      const transporter = nodemailer.createTransport({
        host: account.smtp_host,
        port: account.smtp_port || 587,
        secure: account.smtp_port === 465,
        auth: { user: account.username || account.email, pass: await decrypt(account.password_enc) },
      })
      const opts = { from: `${account.label} <${account.email}>`, to, subject, text, html }
      // replyTo is the Message-ID of the mail being answered
      if (replyTo && String(replyTo).includes('@')) {
        opts.inReplyTo = replyTo
        opts.references = replyTo
      }
      await transporter.sendMail(opts)
      return [200, { ok: true }]
    }

    if (action === 'messages') {
      if (parts.length === 3 && method === 'GET') {
        return [200, await listMessages(account, folder, limit, offset, cacheOnly)]
      }

      if (parts.length === 5 && parts[4] === 'body' && method === 'GET') {
        const ref = splitMessageId(account, parts[3])
        if (!ref) return [404, { error: 'Not found' }]
        try {
          const result = await fetchBody(account, ref.folder, ref.uid)
          return result ? [200, result] : [404, { error: 'This message is no longer on the server' }]
        } catch (err) {
          return [503, { error: `Couldn't load this message: ${err.responseText || err.message}` }]
        }
      }

      if (parts.length === 5 && method === 'POST') {
        const target = { trash: 'Trash', archive: 'Archive', junk: 'Junk' }[parts[4]]
        const uid = parseInt(parts[3])
        if (!target || !uid) return [404, { error: 'Not found' }]
        await moveMessage(account, uid, (body && body.folder) || 'INBOX', target)
        return [200, { ok: true }]
      }

      // Read / flagged state goes to the mailbox itself, so it sticks.
      if (parts.length === 4 && method === 'PATCH') {
        const ref = splitMessageId(account, parts[3])
        if (!ref) return [404, { error: 'Not found' }]
        const { read, flagged } = body || {}
        await connectionFor(account).run(async (client) => {
          const lock = await lockFolder(client, account, ref.folder)
          try {
            if (read !== undefined) await (read ? client.messageFlagsAdd : client.messageFlagsRemove).call(client, { uid: ref.uid }, ['\\Seen'], { uid: true })
            if (flagged !== undefined) await (flagged ? client.messageFlagsAdd : client.messageFlagsRemove).call(client, { uid: ref.uid }, ['\\Flagged'], { uid: true })
          } finally { lock.release() }
        })
        const row = folderCache(account.id, ref.folder).messages[ref.uid]
        if (row) {
          if (read !== undefined) row.read = read ? 1 : 0
          if (flagged !== undefined) row.flagged = flagged ? 1 : 0
          saveFolderCache(account.id, ref.folder)
        }
        return [200, { ok: true }]
      }
    }

    return [404, { error: 'Not found' }]
  }

  // Entry point for IPC: { method, path, body } → { status, data }
  async function handle(req) {
    try {
      const method = String(req?.method || 'GET').toUpperCase()
      const url = new URL(String(req?.path || '/'), 'http://mail.local')
      const [status, data] = await route(method, url.pathname, url.searchParams, req?.body)
      return { status, data }
    } catch (err) {
      return { status: 500, data: { error: err.responseText || err.message || String(err) } }
    }
  }

  return { handle, closeAll }
}

module.exports = { createBackend, parseRawEmail, htmlToText, decodePartial, textParts, mergeNewest, packUids }
