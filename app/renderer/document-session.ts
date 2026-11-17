import { DiskChange, Opened, Platform, SaveResult } from '../platform/types'

// What the session needs of the window: its text, how far it has been edited, and the ways to change them
export type SessionEditor = {
  text(): string
  // grows with every edit the user makes, not with text the window puts in itself
  revision(): number
  isDirty(): boolean
  filePath(): string
  // the save went through: the path to show, and whether the text is still the one saved
  saved(filePath: string, unchanged: boolean): void
  // puts text in the window as the file's own (not an edit); from disk, the cursor stays where it was
  apply(content: string, fromDisk: boolean): void
}

const OUTSIDE_CHANGE = {
  type: 'question' as const,
  message: 'File changed on disk.',
  detail: 'The file has been modified externally. Reload and lose your changes?',
  buttons: ['Reload', 'Keep mine'],
  defaultId: 1,
  cancelId: 1,
}

// The document of the window as the interface keeps it in step with the shell. A save answers how it went and clears
// the unsaved mark only if the text has not changed since it was sent. Saves and the taking of a new document run one
// at a time, in the order asked, so a save always ends before the window takes another document. The shell numbers
// each document it holds (a generation): a change on disk of another document is not taken, and while the window
// takes a new document the changes of the old one are dropped and those of the new one wait for its number.
export const makeDocumentSession = (
  shell: Pick<Platform, 'saveFile' | 'documentOpened' | 'showMessageBox'>,
  editor: SessionEditor,
) => {
  let generation = 0
  let version = 0
  let taking = false
  let held: DiskChange | undefined
  // a change of the old document seen while a new one is being taken: dropped if the taking goes through
  let heldOld: DiskChange | undefined
  let queue: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work)
    queue = run.catch(() => undefined)
    return run
  }
  let asking = false
  let cameWhileAsking: DiskChange | undefined

  const hold = (change: DiskChange) => {
    if (!held || change.generation >= held.generation) held = change
  }
  // a state named by the shell; a change held for its generation is taken now
  const known = (next: number, nextVersion: number) => {
    if (next < generation || (next === generation && nextVersion <= version)) return
    generation = next
    version = nextVersion
    const waiting = held
    held = undefined
    if (waiting && waiting.generation === next) session.diskChanged(waiting)
    else if (waiting && waiting.generation > next) held = waiting
  }

  const runSave = async (saveAs: boolean): Promise<SaveResult | { status: 'skipped' }> => {
    if (!saveAs && !editor.isDirty() && editor.filePath()) return { status: 'skipped' }
    const sentRevision = editor.revision()
    const result: SaveResult = await shell
      .saveFile({ content: editor.text(), filePath: editor.filePath(), saveAs, generation })
      .catch(error => ({ status: 'failed' as const, message: String(error) }))
    if (result.status === 'saved') {
      if (result.watching === false) console.warn(`${result.filePath} is not watched: outside changes will not be seen`)
      editor.saved(result.filePath, editor.revision() === sentRevision)
      known(result.generation, result.version)
    }
    return result
  }

  const session = {
    // a save asked while another runs waits for it; then a plain save goes only if there is still something to save
    save(saveAs = false): Promise<SaveResult | { status: 'skipped' }> {
      return inTurn(() => runSave(saveAs))
    },
    // The window takes an offered document in its turn: the shell takes it first and answers the new generation and a
    // change made on disk since the file was read; only then does the text go in. An offer the shell no longer has
    // leaves the window as it was. Meanwhile changes of the old document are dropped and those of the new one wait.
    take(offerId: number, putIn: () => void): Promise<void> {
      return inTurn(async () => {
        taking = true
        held = held && held.generation > generation ? held : undefined
        heldOld = undefined
        let opened: Opened
        try {
          opened = await shell.documentOpened(offerId)
        } catch (error) {
          // the window stays with the old document, and a change of it seen meanwhile is taken now
          taking = false
          const old = heldOld
          heldOld = undefined
          if (old) await session.diskChanged(old)
          throw error
        }
        heldOld = undefined
        if (opened.watching === false) console.warn('the document is not watched: outside changes will not be seen')
        putIn()
        taking = false
        known(opened.generation, opened.version)
        if (opened.changed) await session.diskChanged(opened.changed)
      })
    },
    async diskChanged(change: DiskChange) {
      if (taking) {
        if (change.generation > generation) hold(change)
        else if (change.generation === generation) heldOld = change
        return
      }
      if (change.generation < generation) return
      if (change.generation > generation) return hold(change)
      // a change seen before a save the window has already had answered is older than the text saved
      if (change.version <= version) return
      if (asking) {
        cameWhileAsking = change
        return
      }
      if (!editor.isDirty()) {
        version = change.version
        return editor.apply(change.content, true)
      }
      asking = true
      try {
        const { response } = await shell.showMessageBox(OUTSIDE_CHANGE)
        const latest = cameWhileAsking ?? change
        cameWhileAsking = undefined
        if (latest.generation !== generation || latest.version <= version) return
        version = latest.version
        if (response === 0) editor.apply(latest.content, true)
      } finally {
        asking = false
      }
    },
    generation: () => generation,
  }
  return session
}

export type DocumentSession = ReturnType<typeof makeDocumentSession>
