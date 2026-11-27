import type { DirEntry, Opened, Platform, SaveResult, ShellListener } from './types'
import type { VideoLoader } from '../renderer/utils/image-src'
import { setPlatform } from '../renderer/platform'

// What the adapter needs from Tauri, passed in so a test can hand in its own. The real one is @tauri-apps/api.
export type TauriApi = {
  invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>
  listen: <T>(event: string, handler: (event: { payload: T }) => void) => Promise<() => void>
  // a local path as an address of the asset protocol (@tauri-apps/api/core)
  convertFileSrc: (path: string) => string
}

// what the shell tells once at start, so the platform can answer the interface synchronously
export type TauriStart = { homeDir: string; cwd: string; pathKind: 'posix' | 'win32'; webKitGtk?: boolean }

// the shell answers a range with at most 1 024 000 bytes (tauri asset.rs, MAX_LEN) and reads only that part of the file
const RANGE = 1024000

// A local video read through its asset address by bounded range requests, one at a time, into a Blob (plan D-87, R3):
// the shell never holds the whole file (a full GET reads it into memory and copies it once more). Every answer must be
// 206 with a Content-Range inside what was asked and the size of the first, and a body of that length; the size goes
// to admit before any body is read. A file replaced by another of the same size while it is read is not seen.
export const loadVideoByRanges = (api: Pick<TauriApi, 'convertFileSrc'>): VideoLoader => async (
  fileUrl,
  { signal, admit },
) => {
  const address = api.convertFileSrc(fileUrl.slice('file://'.length))
  const parts: Blob[] = []
  let at = 0
  let total = -1
  let type = ''
  try {
    while (total < 0 || at < total) {
      const wanted = at + RANGE - 1
      const answer = await fetch(address, { headers: { Range: `bytes=${at}-${wanted}` }, signal })
      if (signal.aborted || answer.status !== 206) return null
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(answer.headers.get('content-range') ?? '')
      if (!range) return null
      const [start, end, size] = range.slice(1).map(Number)
      const inside = Number.isSafeInteger(size) && size > 0 && start <= end && end < size
      if (!inside || start !== at || end > wanted || (total >= 0 && size !== total)) return null
      if (total < 0) {
        if (!admit(size)) return null
        total = size
        type = answer.headers.get('content-type') ?? ''
      }
      const body = await answer.blob()
      if (signal.aborted || body.size !== end - start + 1) return null
      parts.push(body)
      at = end + 1
    }
  } catch {
    return null
  }
  const blob = new Blob(parts, { type })
  return blob.size === total ? blob : null
}

// The shell reads files and folders and watches them for the preview; writing, dialogs and export come later.
// Until then a call the shell cannot do gives a clear refusal and never an unhandled one: a promise is rejected
// or answered with cancel, a fire-and-forget call is a no-op that says so in the console.
const notYet = (what: string) => `${what}: not in the Tauri shell yet`

export const createTauriPlatform = (api: TauriApi, start: TauriStart): Platform => {
  // one subscription per channel and listener (a listener may hear several channels); off may come before listen
  // has answered
  // as with an event emitter, the same listener added twice is two subscriptions, and each off removes one
  type Entry = { unlisten?: () => void; dropped: boolean }
  const subscriptions = new Map<string, Map<ShellListener<any>, Entry[]>>()
  // subscriptions the shell has not confirmed yet, by channel: a watch waits for them, so the first change
  // it sends is heard
  const unconfirmed = new Map<string, Set<Promise<void>>>()
  // The documents the shell offers this window wait there until the window answers each (plan D-82): a take gives
  // them without taking them away, so a take whose answer is lost loses nothing; what comes goes to the listener
  // subscribed last, and the window passes over an offer it has already answered. Takes go one at a time: the first
  // once the page said it listens (pageReady), then when the shell says more came, and when the window asks again
  // (after it was frozen). A take that fails is tried again on its own, after 1, 2 and 4 seconds, then the window is
  // told; a take that succeeds starts the count anew.
  const files: unknown[] = []
  let asking = Promise.resolve()
  let failures = 0
  // one retry waits at a time; the message comes once, when the tries run out
  let retry: ReturnType<typeof setTimeout> | undefined
  // a subscription the shell refused: the page cannot say it listens (pageReady fails, the page stays frozen)
  const refused = new Set<string>()
  let wakeHeard = false
  const deliverFiles = () => {
    const listener = Array.from(subscriptions.get('file')?.keys() ?? []).pop()
    if (!listener) return
    while (files.length > 0) listener({}, files.shift())
  }
  const askForFiles = () => {
    asking = asking
      .then(() => api.invoke<unknown[]>('take_files'))
      .then(
        taken => {
          failures = 0
          clearTimeout(retry)
          retry = undefined
          files.push(...taken)
        },
        () => {
          failures += 1
          if (failures <= 3) {
            if (retry === undefined)
              retry = setTimeout(() => {
                retry = undefined
                askForFiles()
              }, 1000 * 2 ** (failures - 1))
            return
          }
          clearTimeout(retry)
          retry = undefined
          if (failures > 4) return
          console.error('take_files: the shell did not give the documents it holds for this window')
          api
            .invoke('show_message_box', {
              options: {
                type: 'error',
                message: 'Cannot open the document',
                detail: 'The window could not take the document the system asked it to open.',
              },
            })
            .catch(() => console.warn(notYet('showMessageBox')))
        },
      )
      .then(deliverFiles)
  }
  const refuse = (what: string) => (): Promise<never> => Promise.reject(new Error(notYet(what)))
  return {
    pathKind: start.pathKind,
    on<T>(channel: string, listener: ShellListener<T>) {
      const entry: Entry = { dropped: false }
      if (!subscriptions.has(channel)) subscriptions.set(channel, new Map())
      const byListener = subscriptions.get(channel)!
      byListener.set(listener, [...(byListener.get(listener) || []), entry])
      // the interface reads the first argument as an event object and the second as the payload
      const confirmed = api
        .listen<T>(channel, event => listener({}, event.payload))
        .then(unlisten => {
          if (entry.dropped) unlisten()
          else entry.unlisten = unlisten
        })
        .catch(() => {
          refused.add(channel)
          console.warn(notYet(`listen to ${channel}`))
        })
      if (!unconfirmed.has(channel)) unconfirmed.set(channel, new Set())
      unconfirmed.get(channel)!.add(confirmed)
      confirmed.then(() => unconfirmed.get(channel)!.delete(confirmed))
    },
    // after every subscription the page made is confirmed: the shell is told the page listens, then the first take
    // fails when a subscription or the shell's answer did not come: the page then stays frozen, as the shell would
    // let it close without asking
    pageReady: async () => {
      await Promise.all(Array.from(unconfirmed.values()).flatMap(set => Array.from(set)))
      if (refused.size > 0) throw new Error(`the shell refused to send ${Array.from(refused).join(', ')}`)
      // once, however often the page asks again after a failure
      if (!wakeHeard) {
        await api.listen('files-available', () => askForFiles())
        wakeHeard = true
      }
      await api.invoke('page_ready')
      askForFiles()
    },
    retakeFiles: () => askForFiles(),
    off: (channel, listener) => {
      const entries = subscriptions.get(channel)?.get(listener)
      if (!entries || entries.length === 0) return
      const entry = entries.pop()!
      if (entries.length === 0) subscriptions.get(channel)!.delete(listener)
      entry.dropped = true
      entry.unlisten?.()
    },
    saveFile: request => api.invoke<SaveResult>('save_file', request),
    documentDeclined: offerId => {
      api.invoke('document_declined', { offerId }).catch(() => console.warn(notYet('documentDeclined')))
    },
    menuCommand: id => {
      api.invoke('menu_command', { id }).catch(() => console.warn(notYet('menuCommand')))
    },
    keyCommands: () =>
      api
        .invoke<{ on: boolean; commands: { id: string; shift: boolean; key: string }[] }>('key_commands')
        .catch(() => ({ on: false, commands: [] })),
    closeReady: (request, ok) => {
      api.invoke('close_ready', { request, ok }).catch(() => console.warn(notYet('closeReady')))
    },
    quitReady: (attempt, ok, reason) => {
      api.invoke('quit_ready', { attempt, ok, reason }).catch(() => console.warn(notYet('quitReady')))
    },
    sessionState: snapshot => {
      api.invoke('session_state', snapshot).catch(() => console.warn(notYet('sessionState')))
    },
    // the shell starts watching the document now: the window must already hear what it sends
    documentOpened: async offerId => {
      await Promise.all(Array.from(unconfirmed.get('file-changed-on-disk') ?? []))
      return api.invoke<Opened>('document_opened', { offerId })
    },
    setWindowTitle: title => {
      api.invoke('set_title', { title }).catch(() => console.warn(notYet('setWindowTitle')))
    },
    openUrl: url => {
      api.invoke('open_url', { url }).catch(() => console.warn(notYet('openUrl')))
    },
    // a sheet of the window; a dialog the shell cannot show is answered as if cancelled
    showMessageBox: options =>
      api
        .invoke<{ response: number }>('show_message_box', { options })
        .catch(() => ({
          response:
            options.cancelId ?? (options.buttons && options.buttons.length > 0 ? options.buttons.length - 1 : 0),
        })),
    showSaveDialog: options =>
      api
        .invoke<{ canceled: boolean; filePath?: string }>('show_save_dialog', { options })
        .catch(() => ({ canceled: true })),
    exportPdf: (html, path) => api.invoke<void>('export_pdf', { html, path }),
    readMediaAsDataUrl: path =>
      api
        .invoke<string | null>('read_media_as_data_url', { path })
        .catch(() => null),
    // the internal file:// address carries the raw path: the prefix goes, nothing is URI-decoded (a literal % or %20 in
    // a name stays what it is), then the asset protocol; any other address is left as it is
    mediaUrl: fileUrl =>
      fileUrl.startsWith('file://') ? api.convertFileSrc(fileUrl.slice('file://'.length)) : fileUrl,
    // WebKitGTK (Linux): videos read into memory, and a picture pasted from the clipboard read by the shell (plan D-87)
    ...(start.webKitGtk
      ? {
          loadVideo: loadVideoByRanges(api),
          readClipboardImage: () => api.invoke<string | null>('read_clipboard_image').catch(() => null),
        }
      : {}),
    saveMedia: (dir, name, bytes) => api.invoke<string>('save_media', { dir, name, bytes: Array.from(bytes) }),
    findInMedia: (dir, name, bytes) =>
      api.invoke<string | null>('find_in_media', { dir, name, bytes: Array.from(bytes) }),
    homeDir: () => start.homeDir,
    cwd: () => start.cwd,
    driveCwd: () => undefined,
    pathForFile: () => undefined,
    readTextFile: path => api.invoke<string>('read_text', { path }),
    // the export HTML, written as a save is written (plan D-84)
    writeTextFile: (path, text) => api.invoke<void>('write_export', { path, text }),
    writeBinaryFile: refuse('writeBinaryFile'),
    exists: path => api.invoke<boolean>('exists', { path }),
    makeDir: refuse('makeDir'),
    listDir: path => api.invoke<DirEntry[]>('list_dir', { path }),
    watchIncludes: async (generation, roots) => {
      await Promise.all(Array.from(unconfirmed.get('include-target-changed') ?? []))
      await api.invoke('watch_includes', { generation, roots })
    },
  }
}

// the system the window runs on, from the user agent: the shell has not said it yet when the page starts
const pathKindOf = (userAgent: string): 'posix' | 'win32' => (/Windows/.test(userAgent) ? 'win32' : 'posix')
// WebKitGTK, the engine of the shell on Linux (agent «X11; Ubuntu; Linux aarch64», measured 26.11), plays no video from
// the asset protocol and gives a page an empty paste event for a picture (plan D-87, R3 and R4)
export const webKitGtkOf = (userAgent: string): boolean => /Linux/.test(userAgent)

// asks the shell what the platform answers synchronously, then sets the platform; the interface mounts after
export const startTauriPlatform = async (api?: TauriApi): Promise<void> => {
  const tauri: TauriApi =
    api ??
    (await (async () => {
      // events are heard by this window only: the shell sends each to the window it is for
      const [{ invoke, convertFileSrc }, { getCurrentWebviewWindow }] = await Promise.all([
        import('@tauri-apps/api/core'),
        import('@tauri-apps/api/webviewWindow'),
      ])
      const window = getCurrentWebviewWindow()
      return { invoke, convertFileSrc, listen: (event, handler) => window.listen(event, handler) } as TauriApi
    })())
  const [homeDir, cwd] = await Promise.all([tauri.invoke<string>('home_dir'), tauri.invoke<string>('cwd')])
  setPlatform(
    createTauriPlatform(tauri, {
      homeDir,
      cwd,
      pathKind: pathKindOf(navigator.userAgent),
      webKitGtk: webKitGtkOf(navigator.userAgent),
    }),
  )
}
