import type { DirEntry, Opened, Platform, SaveResult, ShellListener } from './types'
import { setPlatform } from '../renderer/platform'

// What the adapter needs from Tauri, passed in so a test can hand in its own. The real one is @tauri-apps/api.
export type TauriApi = {
  invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>
  listen: <T>(event: string, handler: (event: { payload: T }) => void) => Promise<() => void>
}

// what the shell tells once at start, so the platform can answer the interface synchronously
export type TauriStart = { homeDir: string; cwd: string; pathKind: 'posix' | 'win32' }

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
  // A document the shell holds for this window (the one named at launch) waits there until the interface listens
  // for it: each subscription to 'file' asks for it, one ask at a time, and what comes is kept here and goes to the
  // listener subscribed last, once. The window subscribes again when its state changes, so an answer that comes
  // between two subscriptions is not lost.
  const files: unknown[] = []
  let asking = Promise.resolve()
  const deliverFiles = () => {
    const listener = Array.from(subscriptions.get('file')?.keys() ?? []).pop()
    if (!listener) return
    while (files.length > 0) listener({}, files.shift())
  }
  const askForFiles = () => {
    asking = asking
      .then(() => api.invoke<unknown[]>('take_files'))
      .then(
        taken => files.push(...taken),
        () => console.warn(notYet('take_files')),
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
        .catch(() => console.warn(notYet(`listen to ${channel}`)))
      if (!unconfirmed.has(channel)) unconfirmed.set(channel, new Set())
      unconfirmed.get(channel)!.add(confirmed)
      confirmed.then(() => unconfirmed.get(channel)!.delete(confirmed))
      if (channel === 'file') askForFiles()
    },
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
    htmlToPdf: () => Promise.reject(new Error(notYet('htmlToPdf'))),
    readMediaAsDataUrl: path =>
      api
        .invoke<string | null>('read_media_as_data_url', { path })
        .catch(() => null),
    homeDir: () => start.homeDir,
    cwd: () => start.cwd,
    driveCwd: () => undefined,
    pathForFile: () => undefined,
    readTextFile: path => api.invoke<string>('read_text', { path }),
    writeTextFile: refuse('writeTextFile'),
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

// asks the shell what the platform answers synchronously, then sets the platform; the interface mounts after
export const startTauriPlatform = async (api?: TauriApi): Promise<void> => {
  const tauri: TauriApi =
    api ??
    (await (async () => {
      // events are heard by this window only: the shell sends each to the window it is for
      const [{ invoke }, { getCurrentWebviewWindow }] = await Promise.all([
        import('@tauri-apps/api/core'),
        import('@tauri-apps/api/webviewWindow'),
      ])
      const window = getCurrentWebviewWindow()
      return { invoke, listen: (event, handler) => window.listen(event, handler) } as TauriApi
    })())
  const [homeDir, cwd] = await Promise.all([tauri.invoke<string>('home_dir'), tauri.invoke<string>('cwd')])
  setPlatform(createTauriPlatform(tauri, { homeDir, cwd, pathKind: pathKindOf(navigator.userAgent) }))
}
