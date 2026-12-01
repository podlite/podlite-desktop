import { makeDocumentSession, SessionEditor } from './document-session'
import { DiskChange, Opened, SaveResult } from '../platform/types'

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void }
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// lets settled promises run their handlers; counts rounds, not time
const settle = async () => {
  for (let round = 0; round < 20; round++) await Promise.resolve()
}

// a window whose text, edits, mark and path the test sees and changes
const window = (text = 'first', filePath = '/n/a.podlite') => {
  const state = { text, revision: 0, dirty: false, filePath, applied: [] as string[] }
  const editor: SessionEditor = {
    text: () => state.text,
    revision: () => state.revision,
    isDirty: () => state.dirty,
    filePath: () => state.filePath,
    saved: (path, unchanged) => {
      state.filePath = path
      if (unchanged) state.dirty = false
    },
    apply: content => {
      state.text = content
      state.dirty = false
      state.applied.push(content)
    },
  }
  const type = (more: string) => {
    state.text += more
    state.revision++
    state.dirty = true
  }
  return { state, editor, type }
}

// a shell whose saves, takings and questions wait until the test answers them
const heldShell = () => {
  const saves: Array<{ request: any } & Deferred<SaveResult>> = []
  const takes: Array<{ offerId: number } & Deferred<Opened>> = []
  const questions: Array<{ options: any } & Deferred<{ response: number }>> = []
  const shell = {
    saveFile: vi.fn((request: any) => {
      const d = deferred<SaveResult>()
      saves.push({ request, ...d })
      return d.promise
    }),
    documentOpened: vi.fn((offerId: number) => {
      const d = deferred<Opened>()
      takes.push({ offerId, ...d })
      return d.promise
    }),
    showMessageBox: vi.fn((options: any) => {
      const d = deferred<{ response: number }>()
      questions.push({ options, ...d })
      return d.promise
    }),
  }
  return { shell, saves, takes, questions }
}

// a change on disk; the shell numbers it after the states before it
let versions = 100
const change = (content: string, generation: number, filePath = '/n/a.podlite', version = ++versions): DiskChange => ({
  content,
  filePath,
  generation,
  version,
})

// a session that holds /n/a.podlite as generation 1
const opened = async () => {
  const w = window()
  const h = heldShell()
  const session = makeDocumentSession(h.shell, w.editor)
  const taking = session.take(1, () => {})
  await settle()
  h.takes[0].resolve({ generation: 1, version: 0 })
  await taking
  return { ...w, ...h, session }
}

describe('saving', () => {
  it('a save clears the mark only if the text is still the one sent', async () => {
    const s = await opened()
    s.type(' A')
    const first = s.session.save()
    await settle()
    expect(s.saves[0].request).toEqual({ content: 'first A', filePath: '/n/a.podlite', saveAs: false, generation: 1 })
    s.type(' B')
    s.saves[0].resolve({ status: 'saved', filePath: '/n/a.podlite', generation: 1, version: ++versions })
    await first
    expect(s.state.dirty).toBe(true)
    const second = s.session.save()
    await settle()
    s.saves[1].resolve({ status: 'saved', filePath: '/n/a.podlite', generation: 1, version: ++versions })
    await second
    expect(s.state.dirty).toBe(false)
  })

  it('a cancelled, failed, refused or stale save changes nothing', async () => {
    const s = await opened()
    s.type(' A')
    const outcomes: Array<(d: Deferred<SaveResult>) => void> = [
      d => d.resolve({ status: 'canceled' }),
      d => d.resolve({ status: 'failed', message: 'ENOSPC' }),
      d => d.reject(new Error('no shell')),
      d => d.resolve({ status: 'stale' }),
    ]
    for (const [i, answer] of outcomes.entries()) {
      const saving = s.session.save()
      await settle()
      answer(s.saves[i])
      await saving
      expect([s.state.dirty, s.state.filePath, s.state.text]).toEqual([true, '/n/a.podlite', 'first A'])
    }
  })

  it('one save at a time: a second waits for the first and goes with the text of then', async () => {
    const s = await opened()
    s.type(' A')
    const first = s.session.save()
    await settle()
    s.type(' B')
    const second = s.session.save()
    await settle()
    expect(s.saves).toHaveLength(1)
    s.saves[0].resolve({ status: 'saved', filePath: '/n/a.podlite', generation: 1, version: ++versions })
    await first
    await settle()
    expect(s.saves).toHaveLength(2)
    expect(s.saves[1].request.content).toBe('first A B')
    s.saves[1].resolve({ status: 'saved', filePath: '/n/a.podlite', generation: 1, version: ++versions })
    await second
    expect(s.state.dirty).toBe(false)
  })

  it('a plain save of a clean document with a path is skipped; Save As goes anyway', async () => {
    const s = await opened()
    s.type(' A')
    const first = s.session.save()
    const again = s.session.save()
    const as = s.session.save(true)
    await settle()
    s.saves[0].resolve({ status: 'saved', filePath: '/n/a.podlite', generation: 1, version: ++versions })
    await first
    expect(await again).toEqual({ status: 'skipped' })
    await settle()
    expect(s.saves).toHaveLength(2)
    expect(s.saves[1].request.saveAs).toBe(true)
    s.saves[1].resolve({ status: 'saved', filePath: '/n/b.podlite', generation: 2, version: ++versions })
    await as
    expect([s.state.filePath, s.session.generation()]).toEqual(['/n/b.podlite', 2])
  })

  it('an untitled document is saved even when nothing was typed', async () => {
    const w = window('', '')
    const h = heldShell()
    const session = makeDocumentSession(h.shell, w.editor)
    session.save()
    await settle()
    expect(h.saves).toHaveLength(1)
  })

  it('a save asked while a new document waits to be taken goes after the taking, for the new document', async () => {
    const s = await opened()
    s.type(' A')
    const first = s.session.save()
    await settle()
    const taking = s.session.take(2, () => {
      s.state.text = 'second document'
      s.state.filePath = '/n/b.podlite'
      s.state.dirty = false
    })
    const second = s.session.save(true)
    s.saves[0].resolve({ status: 'saved', filePath: '/n/a.podlite', generation: 1, version: ++versions })
    await first
    await settle()
    // the second save has not gone with the old document's path while the new one was being taken
    expect(s.saves).toHaveLength(1)
    s.takes[1].resolve({ generation: 2, version: 0 })
    await taking
    await settle()
    expect(s.saves[1].request).toMatchObject({ content: 'second document', filePath: '/n/b.podlite', generation: 2 })
    s.saves[1].resolve({ status: 'canceled' })
    await second
  })

  it('the result of a save for a document the window has left is not applied', async () => {
    const s = await opened()
    s.type(' A')
    const saving = s.session.save()
    await settle()
    // the window takes another document while the save runs: take waits for the save, so it is answered first
    const taking = s.session.take(2, () => {
      s.state.filePath = '/n/b.podlite'
      s.state.dirty = false
    })
    s.saves[0].resolve({ status: 'saved', filePath: '/n/a.podlite', generation: 1, version: ++versions })
    await saving
    await settle()
    s.takes[1].resolve({ generation: 2, version: 0 })
    await taking
    expect(s.state.filePath).toBe('/n/b.podlite')
  })
})

describe('taking a document', () => {
  it('takes after the saves under way, and applies a change made on disk since the file was read', async () => {
    const s = await opened()
    s.type(' A')
    const saving = s.session.save()
    const putIn = vi.fn()
    const taking = s.session.take(2, putIn)
    await settle()
    expect(putIn).not.toHaveBeenCalled()
    s.saves[0].resolve({ status: 'saved', filePath: '/n/a.podlite', generation: 1, version: ++versions })
    await saving
    await settle()
    expect(putIn).not.toHaveBeenCalled()
    s.takes[1].resolve({ generation: 2, version: 0, changed: change('changed since read', 2, '/n/b.podlite') })
    await taking
    expect(putIn).toHaveBeenCalledTimes(1)
    expect(s.state.applied).toEqual(['changed since read'])
  })

  it('an offer the shell no longer has leaves the window as it was', async () => {
    const s = await opened()
    const putIn = vi.fn()
    const taking = s.session.take(9, putIn)
    await settle()
    s.takes[1].reject(new Error('no such offer'))
    await expect(taking).rejects.toThrow('no such offer')
    expect(putIn).not.toHaveBeenCalled()
    expect(s.session.generation()).toBe(1)
    await s.session.diskChanged(change('still the old document', 1))
    expect(s.state.applied).toEqual(['still the old document'])
  })

  it('a change of the old document seen while a taking fails is taken once the taking has failed', async () => {
    const s = await opened()
    const taking = s.session.take(9, () => {})
    await settle()
    await s.session.diskChanged(change('old document changed meanwhile', 1))
    expect(s.state.applied).toEqual([])
    s.takes[1].reject(new Error('no such offer'))
    await expect(taking).rejects.toThrow('no such offer')
    expect(s.state.applied).toEqual(['old document changed meanwhile'])
  })

  it('a change of the old document that arrives while the new one is taken is dropped', async () => {
    const s = await opened()
    const taking = s.session.take(2, () => {})
    await settle()
    await s.session.diskChanged(change('old document text', 1))
    s.takes[1].resolve({ generation: 2, version: 0 })
    await taking
    expect(s.state.applied).toEqual([])
  })

  it('a change of the new document that arrives before the answer waits for it', async () => {
    const s = await opened()
    const taking = s.session.take(2, () => {})
    await settle()
    await s.session.diskChanged(change('new document changed', 2, '/n/b.podlite'))
    expect(s.state.applied).toEqual([])
    s.takes[1].resolve({ generation: 2, version: 0 })
    await taking
    await settle()
    expect(s.state.applied).toEqual(['new document changed'])
  })

  it('a change of a generation named only by a Save As answer waits for that answer', async () => {
    const s = await opened()
    const as = s.session.save(true)
    await settle()
    await s.session.diskChanged(change('after save as', 2, '/n/b.podlite', 2))
    expect(s.state.applied).toEqual([])
    s.saves[0].resolve({ status: 'saved', filePath: '/n/b.podlite', generation: 2, version: 1 })
    await as
    await settle()
    expect(s.state.applied).toEqual(['after save as'])
  })
})

describe('a document the shell cannot watch', () => {
  it('is said in the log, when taken and when saved', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const w = window()
      const h = heldShell()
      const session = makeDocumentSession(h.shell, w.editor)
      const taking = session.take(1, () => {})
      await settle()
      h.takes[0].resolve({ generation: 1, version: 0, watching: false })
      await taking
      expect(warn).toHaveBeenCalledTimes(1)
      const saving = session.save(true)
      await settle()
      h.saves[0].resolve({ status: 'saved', filePath: '/n/b.podlite', generation: 2, version: 1, watching: false })
      await saving
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('a change on disk', () => {
  it('without unsaved text goes in at once; a change of an older document is dropped', async () => {
    const s = await opened()
    await s.session.diskChanged(change('from outside', 1))
    await s.session.diskChanged(change('older', 0))
    expect(s.state.applied).toEqual(['from outside'])
    expect(s.questions).toHaveLength(0)
  })

  it('a change seen before a save already answered is older than the saved text; one seen after is taken', async () => {
    const s = await opened()
    s.type(' A')
    const before = change('outside before the save', 1)
    const saving = s.session.save()
    await settle()
    s.saves[0].resolve({ status: 'saved', filePath: '/n/a.podlite', generation: 1, version: ++versions })
    await saving
    await s.session.diskChanged(before)
    expect(s.state.applied).toEqual([])
    await s.session.diskChanged(change('outside after the save', 1))
    expect(s.state.applied).toEqual(['outside after the save'])
  })

  it('with unsaved text asks; Keep mine keeps the text and the mark, Reload takes the disk', async () => {
    const s = await opened()
    s.type(' mine')
    const first = s.session.diskChanged(change('theirs', 1))
    await settle()
    expect(s.questions[0].options).toMatchObject({ buttons: ['Reload', 'Keep mine'], defaultId: 1, cancelId: 1 })
    s.questions[0].resolve({ response: 1 })
    await first
    expect([s.state.text, s.state.dirty]).toEqual(['first mine', true])
    const second = s.session.diskChanged(change('theirs again', 1))
    await settle()
    s.questions[1].resolve({ response: 0 })
    await second
    expect([s.state.text, s.state.dirty]).toEqual(['theirs again', false])
  })

  it('a change that comes while the question is open is the one Reload takes', async () => {
    const s = await opened()
    s.type(' mine')
    const asking = s.session.diskChanged(change('theirs 1', 1))
    await settle()
    await s.session.diskChanged(change('theirs 2', 1))
    expect(s.questions).toHaveLength(1)
    s.questions[0].resolve({ response: 0 })
    await asking
    expect(s.state.applied).toEqual(['theirs 2'])
  })

  it('the answer is not applied when the document changed while the question was open', async () => {
    const s = await opened()
    s.type(' mine')
    const asking = s.session.diskChanged(change('theirs', 1))
    await settle()
    const taking = s.session.take(2, () => {})
    await settle()
    s.takes[1].resolve({ generation: 2, version: 0 })
    await taking
    s.questions[0].resolve({ response: 0 })
    await asking
    expect(s.state.applied).toEqual([])
  })
})
