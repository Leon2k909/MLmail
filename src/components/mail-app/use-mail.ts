import { create } from "zustand"

// The mail backend runs inside the app (electron/backend.cjs) and talks to
// IMAP/SMTP straight from this PC. Calls keep their old HTTP-style paths but go
// over IPC; nothing is sent to a server of ours.
export const API = "/api"

type ApiResult = { status: number; data: any }
type MailBridge = (req: { method: string; path: string; body?: unknown }) => Promise<ApiResult>
type MailEvent = { type: "mailbox"; accountId: string; folder: string }

const desktop = () => (window as any).electron as
  | { mailApi?: MailBridge; onMailEvent?: (cb: (event: MailEvent) => void) => () => void }
  | undefined

async function apiFetch(url: string, options: RequestInit = {}) {
  const bridge = desktop()?.mailApi
  if (!bridge) throw new Error("Mail only works inside the desktop app")
  const body = typeof options.body === "string" ? JSON.parse(options.body) : undefined
  const r = await bridge({ method: (options.method || "GET").toUpperCase(), path: url.slice(API.length), body })
  return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.data }
}

export type Message = {
  id: string
  account_id: string
  folder: string
  uid: number
  subject: string
  from_name: string
  from_email: string
  to_email: string
  date: number
  // Plain-text preview for the list. The body itself loads when the message
  // is opened (selectedBody).
  snippet: string
  // Message-ID header, used to thread replies
  message_id?: string
  is_html: number
  read: number
  flagged: number
}

export type MessageBody = {
  id: string
  status: "loading" | "ready" | "error"
  body: string
  is_html: number
  error?: string
}

export type Account = {
  id: string
  label: string
  email: string
  type: string
}

export type FolderStatus = {
  total: number
  unseen: number
}

export type AddAccountData = {
  label?: string
  email: string
  type: string
  imap_host?: string
  imap_port?: number
  smtp_host?: string
  smtp_port?: number
  username?: string
  password: string
}

const ALL_ID = "all"
export const ALL_ACCOUNT_ID = ALL_ID

const FOLDER_MAP: Record<string, string> = {
  Inbox: "INBOX", Drafts: "Drafts", Sent: "Sent", Junk: "Junk", Trash: "Trash", Archive: "Archive",
}

const PAGE_SIZE = 100

function listUrl(accountId: string, imapFolder: string, extra: string) {
  const query = `folder=${encodeURIComponent(imapFolder)}&limit=${PAGE_SIZE}${extra}`
  return accountId === ALL_ID
    ? `${API}/all-accounts/messages?${query}`
    : `${API}/accounts/${accountId}/messages?${query}`
}

function tagFolder(data: unknown, folder: string): Message[] {
  return Array.isArray(data) ? data.map((m: any) => ({ ...m, folder })) : []
}

// The unified inbox pages on from how many of each account's messages are
// already shown.
function accountOffsets(messages: Message[]) {
  const counts = new Map<string, number>()
  for (const m of messages) counts.set(m.account_id, (counts.get(m.account_id) || 0) + 1)
  return [...counts].map(([id, n]) => `${id}:${n}`).join(",")
}

// A fresh first page replaces what it covers. Older messages already loaded
// below it stay, so a refresh doesn't throw away what was scrolled to.
function mergeFirstPage(fresh: Message[], existing: Message[]) {
  const ids = new Set(fresh.map(m => m.id))
  const oldest = new Map<string, number>()
  for (const m of fresh) oldest.set(m.account_id, Math.min(oldest.get(m.account_id) ?? Infinity, m.uid))
  const full = fresh.length >= PAGE_SIZE
  const older = existing.filter(m => {
    if (ids.has(m.id)) return false
    const low = oldest.get(m.account_id)
    return low === undefined ? full : m.uid < low
  })
  return older.length ? [...fresh, ...older] : fresh
}

// Bodies opened recently, so going back to a message shows it at once.
const bodyMemo = new Map<string, MessageBody>()
const BODY_MEMO_SIZE = 40
function rememberBody(body: MessageBody) {
  bodyMemo.delete(body.id)
  bodyMemo.set(body.id, body)
  while (bodyMemo.size > BODY_MEMO_SIZE) bodyMemo.delete(bodyMemo.keys().next().value as string)
}

// Every new view (account or folder) gets a number; answers that arrive for
// an older view are dropped.
let viewToken = 0

type MailStore = {
  accounts: Account[]
  selectedAccountId: string
  folderStatus: Record<string, FolderStatus>  // key = "accountId:folder"
  messages: Message[]
  selectedMail: Message | null
  selectedBody: MessageBody | null
  activeFolder: string
  loading: boolean
  loadingMore: boolean
  hasMore: boolean
  error: string | null

  fetchAccounts: () => Promise<void>
  addAccount: (data: AddAccountData) => Promise<void>
  removeAccount: (id: string) => Promise<void>
  selectAccount: (id: string) => void
  fetchMessages: (accountId: string, folder?: string, reset?: boolean) => Promise<void>
  fetchMore: () => Promise<void>
  refresh: () => Promise<void>
  fetchFolderStatus: (accountId: string, folder?: string) => Promise<void>
  setSelectedMail: (mail: Message | null) => void
  loadBody: (mail: Message) => Promise<void>
  setActiveFolder: (folder: string) => void
  markRead: (msgId: string) => Promise<void>
  trashMessage: (msg: Message) => Promise<void>
  archiveMessage: (msg: Message) => Promise<void>
  junkMessage: (msg: Message) => Promise<void>
  sendMail: (accountId: string, to: string, subject: string, text: string, replyTo?: string) => Promise<void>
}

export const useMailStore = create<MailStore>((set, get) => ({
  accounts: [],
  selectedAccountId: ALL_ID,
  folderStatus: {},
  messages: [],
  selectedMail: null,
  selectedBody: null,
  activeFolder: "Inbox",
  loading: false,
  loadingMore: false,
  hasMore: true,
  error: null,

  fetchAccounts: async () => {
    try {
      const res = await apiFetch(`${API}/accounts`)
      const accounts = await res.json()
      set({ accounts })
      if (accounts.length > 0) {
        get().fetchMessages(ALL_ID, "Inbox", true)
        // Fetch status for all accounts
        for (const acc of accounts) {
          get().fetchFolderStatus(acc.id, "INBOX")
        }
      }
    } catch (e: any) {
      set({ error: e.message })
    }
  },

  fetchFolderStatus: async (accountId, folder = "INBOX") => {
    try {
      const res = await apiFetch(`${API}/accounts/${accountId}/status?folder=${encodeURIComponent(folder)}`)
      if (!res.ok) return
      const status: FolderStatus = await res.json()
      const key = `${accountId}:${folder}`
      set((s) => ({ folderStatus: { ...s.folderStatus, [key]: status } }))
    } catch {}
  },

  addAccount: async (data) => {
    set({ loading: true, error: null })
    const res = await apiFetch(`${API}/accounts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    })
    const json = await res.json()
    if (!res.ok) { set({ loading: false, error: json.error }); throw new Error(json.error) }
    set((s) => ({ accounts: [...s.accounts, json], loading: false }))
    get().fetchFolderStatus(json.id, "INBOX")
    get().fetchMessages(get().selectedAccountId, get().activeFolder, true)
  },

  removeAccount: async (id) => {
    await apiFetch(`${API}/accounts/${id}`, { method: "DELETE" })
    set((s) => ({ accounts: s.accounts.filter(a => a.id !== id) }))
    get().fetchMessages(ALL_ID, "Inbox", true)
    set({ selectedAccountId: ALL_ID })
  },

  selectAccount: (id) => {
    set({ selectedAccountId: id, messages: [], selectedMail: null, selectedBody: null })
    get().fetchMessages(id, get().activeFolder, true)
  },

  // reset: a new view. What this PC has cached shows straight away, then the
  // server's list replaces it. Without reset, only the server is asked and the
  // first page is refreshed in place.
  fetchMessages: async (accountId, folder = "Inbox", reset = true) => {
    const imapFolder = FOLDER_MAP[folder] || folder
    const token = reset ? ++viewToken : viewToken
    if (reset) {
      set({ loading: true, loadingMore: false, error: null, messages: [], hasMore: true })
      try {
        const res = await apiFetch(listUrl(accountId, imapFolder, "&offset=0&cache=1"))
        const cached = tagFolder(await res.json(), folder)
        if (token === viewToken && res.ok && cached.length) set({ messages: cached, loading: false })
      } catch {}
    }

    try {
      const res = await apiFetch(listUrl(accountId, imapFolder, "&offset=0"))
      const data = await res.json()
      if (token !== viewToken) return
      if (!res.ok) throw new Error(data.error)
      const fresh = tagFolder(data, folder)
      set((s) => ({
        messages: mergeFirstPage(fresh, s.messages),
        loading: false,
        error: null,
        hasMore: fresh.length >= PAGE_SIZE ? (reset || s.hasMore) : false,
      }))
    } catch (e: any) {
      if (token !== viewToken) return
      set((s) => ({ loading: false, error: s.messages.length ? null : e.message }))
    }
  },

  fetchMore: async () => {
    const { messages, selectedAccountId, activeFolder, loadingMore, hasMore } = get()
    if (loadingMore || !hasMore) return
    const token = viewToken
    set({ loadingMore: true })

    const imapFolder = FOLDER_MAP[activeFolder] || activeFolder
    const extra = selectedAccountId === ALL_ID
      ? `&offsets=${encodeURIComponent(accountOffsets(messages))}`
      : `&offset=${messages.length}`

    try {
      const res = await apiFetch(listUrl(selectedAccountId, imapFolder, extra))
      const data = await res.json()
      if (token !== viewToken) { set({ loadingMore: false }); return }
      if (!res.ok) throw new Error(data.error)
      const page = tagFolder(data, activeFolder)
      set((s) => {
        const ids = new Set(s.messages.map(m => m.id))
        const added = page.filter(m => !ids.has(m.id))
        return { messages: [...s.messages, ...added], loadingMore: false, hasMore: added.length > 0 }
      })
    } catch {
      set({ loadingMore: false })
    }
  },

  refresh: async () => {
    const { selectedAccountId, activeFolder } = get()
    await get().fetchMessages(selectedAccountId, activeFolder, false)
  },

  setSelectedMail: (mail) => {
    set({ selectedMail: mail })
    if (mail) get().loadBody(mail)
    else set({ selectedBody: null })
  },

  loadBody: async (mail) => {
    const memo = bodyMemo.get(mail.id)
    if (memo) { set({ selectedBody: memo }); return }
    set({ selectedBody: { id: mail.id, status: "loading", body: "", is_html: 0 } })
    let result: MessageBody
    try {
      const res = await apiFetch(`${API}/accounts/${mail.account_id}/messages/${encodeURIComponent(mail.id)}/body`)
      const data = await res.json()
      result = res.ok
        ? { id: mail.id, status: "ready", body: data.body || "", is_html: data.is_html ? 1 : 0 }
        : { id: mail.id, status: "error", body: "", is_html: 0, error: data.error || "Couldn't load this message" }
    } catch (e: any) {
      result = { id: mail.id, status: "error", body: "", is_html: 0, error: e.message }
    }
    if (result.status === "ready") rememberBody(result)
    if (get().selectedMail?.id === mail.id) set({ selectedBody: result })
  },

  setActiveFolder: (folder) => {
    set({ activeFolder: folder, messages: [], selectedMail: null, selectedBody: null })
    const { selectedAccountId, accounts } = get()
    const imapFolder = FOLDER_MAP[folder] || folder
    get().fetchMessages(selectedAccountId, folder, true)
    // Refresh status for this folder
    if (selectedAccountId === ALL_ID) {
      for (const acc of accounts) get().fetchFolderStatus(acc.id, imapFolder)
    } else {
      get().fetchFolderStatus(selectedAccountId, imapFolder)
    }
  },

  markRead: async (msgId) => {
    set((s) => ({
      messages: s.messages.map(m => m.id === msgId ? { ...m, read: 1 } : m),
      selectedMail: s.selectedMail?.id === msgId ? { ...s.selectedMail, read: 1 } : s.selectedMail,
    }))
    const msg = get().messages.find(m => m.id === msgId) || get().selectedMail
    if (!msg) return
    await apiFetch(`${API}/accounts/${msg.account_id}/messages/${encodeURIComponent(msgId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ read: true }),
    }).catch(() => {})
  },

  archiveMessage: async (msg) => {
    set((s) => ({
      messages: s.messages.filter(m => m.id !== msg.id),
      selectedMail: s.selectedMail?.id === msg.id ? null : s.selectedMail,
    }))
    const imapFolder = FOLDER_MAP[get().activeFolder] || get().activeFolder
    await apiFetch(`${API}/accounts/${msg.account_id}/messages/${msg.uid}/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder: imapFolder }),
    }).catch(() => {})
  },

  junkMessage: async (msg) => {
    set((s) => ({
      messages: s.messages.filter(m => m.id !== msg.id),
      selectedMail: s.selectedMail?.id === msg.id ? null : s.selectedMail,
    }))
    const imapFolder = FOLDER_MAP[get().activeFolder] || get().activeFolder
    await apiFetch(`${API}/accounts/${msg.account_id}/messages/${msg.uid}/junk`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder: imapFolder }),
    }).catch(() => {})
  },

  trashMessage: async (msg) => {
    set((s) => ({
      messages: s.messages.filter(m => m.id !== msg.id),
      selectedMail: s.selectedMail?.id === msg.id ? null : s.selectedMail,
    }))
    const imapFolder = FOLDER_MAP[get().activeFolder] || get().activeFolder
    await apiFetch(`${API}/accounts/${msg.account_id}/messages/${msg.uid}/trash`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder: imapFolder }),
    }).catch(() => {})
  },

  // replyTo: Message-ID of the mail being answered
  sendMail: async (accountId, to, subject, text, replyTo) => {
    const res = await apiFetch(`${API}/accounts/${accountId}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, subject, text, replyTo }),
    })
    const json = await res.json()
    if (!res.ok) throw new Error(json.error)
  },
}))

// The backend reports new mail, and mail changed from another device, for the
// folder each account's connection is watching (the inbox). Refresh the unread
// count, and the list when it shows that folder.
const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>()
function later(key: string, fn: () => void) {
  clearTimeout(refreshTimers.get(key))
  refreshTimers.set(key, setTimeout(() => { refreshTimers.delete(key); fn() }, 500))
}
const win = window as any
win.__mailEventsOff?.() // one listener, also across dev hot reloads
win.__mailEventsOff = desktop()?.onMailEvent?.((event) => {
  if (!event || event.type !== "mailbox") return
  later(`status:${event.accountId}:${event.folder}`, () =>
    useMailStore.getState().fetchFolderStatus(event.accountId, event.folder))
  const { selectedAccountId, activeFolder } = useMailStore.getState()
  if (selectedAccountId !== ALL_ID && selectedAccountId !== event.accountId) return
  const shown = FOLDER_MAP[activeFolder] || activeFolder
  if (String(event.folder).toUpperCase() !== shown.toUpperCase()) return
  later("list", () => useMailStore.getState().refresh())
})
