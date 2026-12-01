import * as React from 'react'
import { ConverterResult, EditorSessionState, HighlightedCode, SaveAssetCallback } from '@podlite/editor-react'
import { Editor2 } from '@podlite/editor-react'
import { podlite as podlite_core } from 'podlite'
import Podlite, { WrapElement } from '@podlite/to-jsx'
import { useEffect, useState } from 'react'
import {
  Rules,
  makeInterator,
  Node,
  PodNode,
  getTextContentFromNode,
  PodliteDocument,
  setFn,
  makeAttrs,
  linkTarget,
  sameDocTarget,
  readLinkConfig,
  codeConfigWithDefaults,
  isCovered,
  maskText,
  getSafeNodeId,
} from '@podlite/schema'

import { PODLITE_CSS } from '../utils/export-html'
import './App.css'

import '@podlite/to-jsx/lib/podlite.css'
import '@podlite/editor-react/lib/podlite-vars.css'
import '@podlite/editor-react/lib/Editor.css'

import * as ReactDOM from 'react-dom'
import { waitDrawn } from '../utils/wait-drawn'
import { editorLinkToOpen, interceptPreviewLinks } from '../links'
import { DocumentSession, makeDocumentSession } from '../document-session'
import { EditorSnapshot, makeSnapshotSender } from '../session-snapshot'
import { windowTitle } from '../title'
import { listenForShortcuts } from '../menu-keys'
import { startMediaProbe } from '../media-probe'
import { startVideoRetry } from '../video-retry'
import { Dropped, giveAsDrop, passDrop } from '../native-drop'
import { giveAsPaste, takeEmptyPaste } from '../native-paste'
import { EditName, findFieldChanged, runEdit } from '../edit-commands'
import { replaceVideos } from '../utils/pdf-video'
import { outwardAddresses } from '../utils/outward'
import { applyEdit, kept, Loaded } from '../utils/line-endings'
import { EditorView, ViewUpdate } from '@codemirror/view'
import { StateEffect } from '@codemirror/state'
import { DiskChange, ShellListener } from '../../platform/types'
import { ImageResolver, makeImageResolver } from '../utils/image-src'
import { getPaths, getPlatform } from '../platform'
import { IncludeStore, makeIncludeStore, pathToOpen, resolveFileLink, saveAsset as saveAssetFile } from '../documents'

// a node may be a bare string, and not every block carries a location
const lineOf = (node: PodNode): number | undefined =>
  typeof node === 'object' && node !== null && 'location' in node ? node.location?.start?.line : undefined

// wrap all elements and add line link info
const wrapFunction: WrapElement = (node, children) => {
  const line = lineOf(node)
  if (line) {
    return (
      <div key={line} className="line-src" data-line={line} id={`line-${line}`}>
        {children}
      </div>
    )
  } else {
    return <>{children}</>
  }
}

const wrapFunctionNoLines: WrapElement = (_node, children) => <>{children}</>

// undefined: asked and not answered yet (the include waits); null: the file cannot be read
type IncludeReader = (path: string, baseDir?: string) => string | null | undefined
type ExpandPaths = (pattern: string, baseDir?: string) => string[] | undefined

// a local picture is read by the shell into a data URL
// a control build of the acceptance kit reads another file of the same size instead (plan D-83, media-probe.ts)
const readMedia = (path: string): Promise<string | null> =>
  getPlatform().readMediaAsDataUrl(import.meta.env.VITE_PODLITE_RED === 'picture-swap' ? `${path}.swap` : path)

const MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.mkdn', '.mkd', '.mdown']

const isMarkdownPath = (filePath: string): boolean =>
  MARKDOWN_EXTENSIONS.includes(
    getPaths()
      .extname(filePath || '')
      .toLowerCase(),
  )

export const onConvertSource = (
  text: string,
  filePath: string,
  skipLineNumbers: boolean = false,
  includeReader?: IncludeReader,
  expandPaths?: ExpandPaths,
  images: ImageResolver = makeImageResolver(readMedia),
): ConverterResult => {
  let podlite = podlite_core({ importPlugins: true }).use({})
  const plugins = (makeComponent): Partial<Rules> => {
    const mkComponent = (src, attr?: {}) => () => (node, ctx, interator) => {
      // check if node.content defined
      return makeComponent(src, node, 'content' in node ? interator(node.content, { ...ctx }) : [], { ...attr })
    }
    // A code block without a language is highlighted as text, as before the shared highlighter,
    // which leaves such a block plain. The language goes first among the block's own settings:
    // the first value wins, so an empty :lang is replaced too. The real context goes to the
    // highlighter: it carries what is hidden and what =config sets.
    const codeBlock = (node, ctx, interator) => {
      const shown = makeAttrs(node, ctx).getFirstValue('lang')
        ? node
        : {
            ...node,
            config: [
              { name: 'lang', type: 'string', value: 'text' },
              ...(Array.isArray(node.config) ? node.config : []),
            ],
          }
      return makeComponent(
        ({ key, children }) => (
          <HighlightedCode node={shown} keyProp={key} ctx={ctx}>
            {children}
          </HighlightedCode>
        ),
        node,
        'content' in node ? interator(node.content, { ...ctx }) : [],
        {},
      )
    }
    return {
      useReact: setFn(node => {
        const text = getTextContentFromNode(node)
        return mkComponent(({ key }) => (
          <div key={key}>
            <i>=useReact</i> {text}
          </div>
        ))
      }),
      // the link rule of to-jsx 0.0.89 (it is not exported), with one addition: a relative file:
      // address becomes absolute. It is a rule and not a pass over the tree, because the links of
      // included documents and of aliases appear only while the document renders
      'L<>': () => (node, ctx, interator) => {
        const inner = 'content' in node ? interator(node.content, { ...ctx, insideLink: true }) : []
        // HTML has no link within a link: a link inside the text of another gives its text
        if (ctx?.insideLink) {
          return makeComponent(
            ({ children, key }) => <React.Fragment key={key}>{children}</React.Fragment>,
            node,
            inner,
            {},
            ctx,
          )
        }
        const target = linkTarget(node)
        const address = target === undefined ? undefined : sameDocTarget(target, ctx, ctx?.__anchors, node)
        const href =
          address === undefined
            ? undefined
            : resolveFileLink(getPaths(), String(address), filePath, getPlatform().homeDir())
        // a title or a file name written on a link inside hidden content is hidden with it
        const conceal = (text: string) => (isCovered(node, ctx) ? maskText(text) : text)
        const { newContext, title, lang, download } = readLinkConfig(codeConfigWithDefaults(node, ctx))
        const linkProps: { [key: string]: any } = {}
        if (newContext) linkProps.target = '_blank'
        if (title !== undefined) linkProps.title = conceal(title)
        if (lang !== undefined) linkProps.hrefLang = lang
        if (download !== undefined) linkProps.download = typeof download === 'string' ? conceal(download) : download
        return makeComponent(
          ({ children, key }) => (
            <a href={href} key={key} {...linkProps}>
              {children}
            </a>
          ),
          node,
          inner,
          { id: getSafeNodeId(node, ctx) },
          ctx,
        )
      },
      React: () => (node, ctx, interator) => {
        const text = getTextContentFromNode(node)
        let podlite = podlite_core({ importPlugins: true }).use({})
        let tree = podlite.parse(text)
        const asAst = podlite.toAstResult(tree).interator as PodliteDocument
        const childrens = interator(asAst.content, ctx)
        return makeComponent(
          ({ key, children }) => {
            return (
              <div className="react" key={key}>
                {children.map((i, id) => (
                  <div id={id} style={{ border: '1px dotted #ff000033', padding: '5px', margin: '1px' }}>
                    {i}
                  </div>
                ))}
              </div>
            )
          },
          node,
          childrens,
        )
      },
      ':code': () => (node, ctx, interator) => codeBlock(node, ctx, interator),
      code: () => (node, ctx, interator) => codeBlock(node, ctx, interator),
    }
  }
  let tree = isMarkdownPath(filePath) ? podlite.parse(text, { mode: 'md' }) : podlite.parse(text)
  const { interator: astTree, ...astResult } = podlite.toAstResult(tree)
  // process ast tree by converting paths to absolute
  const rules = {
    ':image': node => {
      const { path } = pathToOpen(getPaths(), node.src, filePath)
      return { ...node, src: path }
    },
  }
  const astProcessed = makeInterator(rules)(astTree, {})
  const asAst = {
    interator: astProcessed,
    ...astResult,
  }
  //@ts-ignore
  return {
    result: (
      <Podlite
        // another document mounts its media anew: a mounted video would keep the address the old resolver revoked
        key={filePath ?? ''}
        plugins={plugins}
        wrapElement={skipLineNumbers ? wrapFunctionNoLines : wrapFunction}
        tree={asAst}
        includeReader={includeReader}
        includeBaseDir={filePath ? getPaths().dirname(filePath) : undefined}
        expandPaths={expandPaths}
        imageSrc={images.imageSrc}
        imageBaseDir={filePath ? getPaths().dirname(filePath) : undefined}
      />
    ),
    errors: asAst.errors,
  }
}

// An export that fails after the user chose its place says so once, in the window, with the reason (plan D-84);
// the log keeps it too. A cancelled dialog is not a failure.
const exportFailed = async (target: string, error: unknown) => {
  console.error(`Error exporting ${target}:`, error)
  await getPlatform().showMessageBox({
    type: 'error',
    message: `Cannot export ${getPaths().basename(target)}`,
    detail: String(error instanceof Error ? error.message : error),
    buttons: ['OK'],
  })
}

// control builds of the acceptance kit (plan D-84): the HTML export loses its formula, or draws another one; (plan D-86)
// its file: addresses lose the drive letter, as they did before plan D-101
const exportSource = (text: string) =>
  import.meta.env.VITE_PODLITE_RED === 'export-formula' ? text.replace(/^(=formula\n).*$/m, '$1x^2') : text
const exportedHtml = (html: string) => {
  if (import.meta.env.VITE_PODLITE_RED === 'export-file-url') return html.replace(/file:\/\/\/[A-Za-z]:\//g, 'file:///')
  // the Linux control: a link's file: address loses its folder (plan D-87, S16)
  if (import.meta.env.VITE_PODLITE_RED === 'export-file-folder')
    return html.replace(/href="file:\/\/\/[^"]*\/([^"/]+)"/g, 'href="file:///$1"')
  if (import.meta.env.VITE_PODLITE_RED !== 'export-html') return html
  const doc = new DOMParser().parseFromString(html, 'text/html')
  doc.querySelectorAll('.formula').forEach(formula => formula.remove())
  return doc.documentElement.outerHTML
}

export const prepareHTML = (
  text: string,
  filePath: string,
  {
    wait = waitDrawn,
    read = readMedia,
  }: {
    wait?: (root: HTMLElement, options: { pending: () => number }) => Promise<string[]>
    read?: (path: string) => Promise<string | null>
  } = {},
): Promise<string> => {
  // this export's own pictures: it waits only for what it asked for
  const images = makeImageResolver(read)
  return new Promise((resolve, reject) => {
    const newDiv = document.createElement('div')
    newDiv.hidden = true
    document.body.appendChild(newDiv)
    // the hidden copy goes in every outcome; a failure reaches the export, which says so (plan D-84)
    const remove = () => {
      ReactDOM.unmountComponentAtNode(newDiv)
      newDiv.remove()
    }
    const draw = async () => {
      // formulas, diagrams, highlighted code and pictures are drawn after the render's callback
      const left = await wait(newDiv, { pending: images.pending })
      // not drawn in time is a warning, not a failure: the export goes on with what is there (D-102)
      if (left.length > 0) console.warn(`export: not drawn: ${left.join(', ')}`)
      const rendered = newDiv.innerHTML
      const html = `<html>
        <head>
        <style>
        ${PODLITE_CSS}

        footer {
            font-size: 9px;
            opacity: 0.3;
            color: gray;
            text-align: right;
        }
        
        footer  a:link {
            color: gray;
        }
          
        @media print {
            body {
                font-size: 20px;
            }
            footer {
              position: fixed;
              bottom: 0px;
              right:0;
            }
        }

        </style>
        </head>
        <body>
        <div class="EditorApp">
            <div class="layoutPreview">
                <div class="Editorright">
                 <div class="content"> 
                    ${rendered}
                </div>
                </div>
            </div>
        </div>
        <footer id="pageFooter">Made in <a href="https://github.com/podlite/podlite-desktop">podlite</a></footer>
        </body>
        </html>`
      return html
    }
    try {
      ReactDOM.render(
        <React.StrictMode>
          <div>{onConvertSource(text, filePath, true, undefined, undefined, images).result}</div>
        </React.StrictMode>,
        newDiv,
        () => {
          draw().then(resolve, reject).finally(remove)
        },
      )
    } catch (error) {
      remove()
      reject(error)
    }
  })
}

const App = () => {
  // the file's text with its own line endings, and with LF as the editor holds it; edits are laid onto it as they happen
  const keptRef = React.useRef(kept(''))
  // the text last put in the window as a file's own
  const loadedRef = React.useRef(kept(''))
  const [text, updateText] = useState('')
  // the user's edits: each one counts, so a save can tell whether the text it sent is still the text in the window
  const revisionRef = React.useRef(0)
  const [filePath, setFilePath] = useState('')
  const [fileType, setFileType] = useState<'podlite' | 'markdown'>('podlite')
  const [isPreviewMode, setPreviewMode] = useState(false)
  const [isHalfPreviewMode, setHalfPreviewMode] = useState(false)
  const [isTextChanged, setTextChanged] = useState(false)
  const [initialEditorState, setInitialEditorState] = useState<EditorSessionState | undefined>(undefined)
  const editorStateRef = React.useRef<EditorSessionState>({})
  const editorComponentRef = React.useRef<any>(null)
  // Refs mirror live state for IPC listeners that are attached once (with []
  // deps) so they read the latest value without re-attaching on every render.
  const isTextChangedRef = React.useRef(false)
  const filePathRef = React.useRef('')
  const isPreviewModeRef = React.useRef(false)
  const isHalfPreviewModeRef = React.useRef(false)
  // the refs of the mark and the path change at once with the state, as the session reads them right away
  const setDirty = React.useCallback((dirty: boolean) => {
    isTextChangedRef.current = dirty
    setTextChanged(dirty)
  }, [])
  const setPath = React.useCallback((path: string) => {
    filePathRef.current = path
    setFilePath(path)
  }, [])
  isPreviewModeRef.current = isPreviewMode
  isHalfPreviewModeRef.current = isHalfPreviewMode
  // what the editor shows goes to the shell for the session, with the document it shows it for
  const snapshotRef = React.useRef<ReturnType<typeof makeSnapshotSender>>()
  if (!snapshotRef.current) snapshotRef.current = makeSnapshotSender(getPlatform())
  const snapshots = snapshotRef.current
  const currentSnapshot = (): EditorSnapshot => ({
    ...editorStateRef.current,
    isPreviewMode: isPreviewModeRef.current,
    isHalfPreviewMode: isHalfPreviewModeRef.current,
  })
  const setEditorState = React.useCallback(
    (state: EditorSessionState) => {
      editorStateRef.current = state
      ;(window as any).__podliteEditorState = {
        ...state,
        isPreviewMode,
        isHalfPreviewMode,
      }
      snapshots.changed(currentSnapshot(), sessionRef.current?.generation() ?? 0)
    },
    [isPreviewMode, isHalfPreviewMode],
  )

  // Expose state to main process via window globals
  useEffect(() => {
    ;(window as any).__podliteHasUnsavedChanges = isTextChanged
    ;(window as any).__podliteCurrentFilePath = filePath
    ;(window as any).__podliteEditorState = {
      ...editorStateRef.current,
      isPreviewMode,
      isHalfPreviewMode,
    }
  }, [isTextChanged, filePath, isPreviewMode, isHalfPreviewMode])

  useEffect(() => {
    // a control build of the closed kit drops the change mark (plan D-86: the title with its « *»)
    const marked = import.meta.env.VITE_PODLITE_RED === 'title-mark' ? false : isTextChanged
    getPlatform().setWindowTitle(windowTitle(getPaths(), filePath, marked))
  }, [isTextChanged, filePath])

  // a change of the view mode is part of what the session keeps
  const firstModes = React.useRef(true)
  useEffect(() => {
    if (firstModes.current) {
      firstModes.current = false
      return
    }
    snapshots.changed(currentSnapshot(), sessionRef.current?.generation() ?? 0)
  }, [isPreviewMode, isHalfPreviewMode])

  // The editor tells its state only after a quiet spell, which steady scrolling keeps putting off; the window reads
  // the scroll itself, and the sender sends it at least once a second.
  useEffect(() => {
    const scroller = editorComponentRef.current?.editor?.current?.view?.scrollDOM as HTMLElement | undefined
    if (!scroller) return
    const onScroll = () => {
      editorStateRef.current = { ...editorStateRef.current, scrollTop: scroller.scrollTop }
      snapshots.changed(currentSnapshot(), sessionRef.current?.generation() ?? 0)
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  })

  // A file's text goes in as the file's own, not as an edit: the window keeps the bytes as read, the editor gets the
  // text with LF. The editor's view is changed directly, with the bytes on the transaction, and always, even when only
  // the line endings differ; the value prop follows only the loads, never the typing, so its late copy of a load is the
  // only thing the editor can lay over an edit, and applyEdit keeps that load's bytes then.
  const applyText = React.useCallback(
    (content: string, fromDisk: boolean) => {
      const savedCursor = editorStateRef.current.cursorOffset ?? 0
      const load = kept(content)
      const shown = load.shown
      keptRef.current = load
      loadedRef.current = load
      // the editor first: a render React does on the state below runs the value prop's sync, which must find the
      // document already loaded
      const view = editorComponentRef.current?.editor?.current?.view
      if (view) {
        const same = view.state.doc.toString() === shown
        view.dispatch({
          changes: same ? undefined : { from: 0, to: view.state.doc.length, insert: shown },
          annotations: Loaded.of(content),
        })
      }
      updateText(shown)
      setDirty(false)
      if (fromDisk && view) {
        // the cursor stays where it was, as far as the new text reaches
        requestAnimationFrame(() => {
          view.dispatch({ selection: { anchor: Math.min(savedCursor, view.state.doc.length) } })
          view.focus()
        })
      }
    },
    [setDirty],
  )

  const sessionRef = React.useRef<DocumentSession>()
  if (!sessionRef.current) {
    sessionRef.current = makeDocumentSession(getPlatform(), {
      text: () => keptRef.current.source,
      revision: () => revisionRef.current,
      isDirty: () => isTextChangedRef.current,
      filePath: () => filePathRef.current,
      saved: (path, unchanged) => {
        setPath(path)
        if (unchanged) setDirty(false)
      },
      apply: (content, fromDisk) => applyText(content, fromDisk),
    })
  }
  const session = sessionRef.current

  // While the window decides about closing or quitting (the question and the save) it is frozen: no typing, no other
  // document, no menu command, so the text saved is the text asked about
  const frozenRef = React.useRef(false)
  // The page is frozen too from its first render until the shell knows it listens (plan D-82): a close before that
  // would not ask it. That freeze has its own reason; the quit and close events do not lift it, page_ready does.
  const startingRef = React.useRef(true)
  const showFrozen = () => document.body.toggleAttribute('inert', startingRef.current || frozenRef.current)
  const freeze = (on: boolean) => {
    frozenRef.current = on
    showFrozen()
    // documents the frozen window passed over are taken again
    if (!on) getPlatform().retakeFiles()
  }
  // Unsaved text, asked about before the window closes or the app quits: Save lets it go only when this very text was
  // saved; Cancel, a cancelled or failed save keep it
  const decideUnsaved = async (): Promise<boolean> => {
    if (!isTextChangedRef.current) return true
    const { response } = await getPlatform().showMessageBox({
      type: 'warning',
      buttons: ['Save', 'Discard', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      message: 'The current file has unsaved changes.',
      detail: 'Do you want to save it before closing?',
    })
    if (response === 2) return false
    if (response === 1) return true
    snapshots.drop()
    try {
      const saved = await session.save(false)
      return saved.status === 'saved' && !isTextChangedRef.current
    } finally {
      snapshots.resend(currentSnapshot(), session.generation())
    }
  }
  const decide = async (): Promise<boolean> => {
    freeze(true)
    let ok = false
    try {
      ok = await decideUnsaved()
    } catch (error) {
      console.error('Error deciding about unsaved text:', error)
    }
    if (!ok) freeze(false)
    return ok
  }

  // The shell asks before the window closes, and asks each window in turn before the app quits. A window that said
  // yes to a quit stays frozen until the quit goes or stops; one busy deciding something else says no.
  useEffect(() => {
    const onClose = async (_, { request }) => {
      if (frozenRef.current) return getPlatform().closeReady(request, false)
      getPlatform().closeReady(request, await decide())
    }
    const onCloseBlocked = () => freeze(false)
    const onQuit = async (_, { attempt }) => {
      if (frozenRef.current) return getPlatform().quitReady(attempt, false, 'busy')
      const ok = await decide()
      getPlatform().quitReady(attempt, ok, ok ? undefined : 'not saved')
    }
    // the quit stopped, also while the window was deciding: it goes back to work
    const onQuitBlocked = () => freeze(false)
    getPlatform().on('close-requested', onClose)
    getPlatform().on('close-blocked', onCloseBlocked)
    getPlatform().on('quit-requested', onQuit)
    getPlatform().on('quit-blocked', onQuitBlocked)
    return () => {
      getPlatform().off('close-requested', onClose)
      getPlatform().off('close-blocked', onCloseBlocked)
      getPlatform().off('quit-requested', onQuit)
      getPlatform().off('quit-blocked', onQuitBlocked)
    }
  }, [])

  // the editor's document object: a new one after any edit or reload (the bridges of drop and paste compare it)
  const currentEditorDoc = () => {
    const editor = document.querySelector('.cm-editor')
    return editor ? EditorView.findFromDOM(editor as HTMLElement)?.state.doc : undefined
  }
  // files dropped on the window, passed on by the shell on Linux (plan D-87, R4): the editor under the point takes them
  useEffect(() => {
    const onDropped: ShellListener<Dropped> = (_event, dropped) => {
      void passDrop(dropped, {
        at: (x, y) => document.elementFromPoint(x, y),
        editor: () => {
          const editor = document.querySelector('.cm-editor')
          return editor ? EditorView.findFromDOM(editor as HTMLElement) : null
        },
        read: path => getPlatform().readMediaAsDataUrl(path),
        document: () => filePathRef.current,
        version: () => currentEditorDoc(),
        name: path => getPaths().basename(path),
        give: giveAsDrop,
      })
    }
    getPlatform().on('files-dropped', onDropped)
    return () => getPlatform().off('files-dropped', onDropped)
  }, [])

  // where a picture pasted from the clipboard comes as an empty paste (Linux), the shell reads it (plan D-87, R4); the
  // listener goes first (capture), before the editor's own
  useEffect(() => {
    const read = getPlatform().readClipboardImage
    if (!read) return
    const onPaste = (event: ClipboardEvent) => {
      takeEmptyPaste(event, {
        editor: () => {
          const editor = document.querySelector('.cm-editor')
          return editor ? EditorView.findFromDOM(editor as HTMLElement) : null
        },
        read,
        document: () => filePathRef.current,
        version: () => currentEditorDoc(),
        give: giveAsPaste,
      })
    }
    window.addEventListener('paste', onPaste, true)
    return () => window.removeEventListener('paste', onPaste, true)
  }, [])

  // where videos play from memory (Linux), they preload metadata only, and one that fails is loaded again (plan D-87, R3)
  useEffect(() => (getPlatform().loadVideo ? startVideoRetry() : undefined), [])

  // the probe build of the acceptance kit writes what the preview's media do into the page (plan D-83)
  useEffect(() => {
    if (import.meta.env.VITE_PODLITE_MEDIA_PROBE) startMediaProbe(import.meta.env.VITE_PODLITE_RED)
  }, [])

  // A control build of the acceptance kit turns spell checking on in the editor's field, to show that the engine
  // underlines once the field lets it (plan D-81); it also writes what the field says into the page, where the kit
  // reads it. The app keeps the editor's own setting (off), as 0.9.0 did; turning it on is D-17.
  const spellingOn = import.meta.env.VITE_PODLITE_SPELLING
    ? (view: EditorView) => {
        view.dispatch({ effects: StateEffect.appendConfig.of(EditorView.contentAttributes.of({ spellcheck: 'true' })) })
        const told = document.body.appendChild(document.createElement('div'))
        told.style.cssText = 'position:fixed;right:4px;bottom:4px;font-size:10px;opacity:.6'
        told.textContent = `spellcheck=${view.contentDOM.getAttribute('spellcheck')}`
      }
    : undefined

  // The menu's shortcuts, caught by the window itself on the systems where the menu does not get them (the shell says
  // which); and Edit → Delete, which deletes the selection of the editor
  useEffect(() => {
    let stop = () => {}
    let gone = false
    getPlatform()
      .keyCommands()
      .then(({ on, commands }) => {
        if (on && !gone) stop = listenForShortcuts(window, getPlatform(), commands, () => frozenRef.current)
      })
    const deleteSelection = () => {
      if (frozenRef.current) return
      const element = document.querySelector('.cm-editor')
      const view = element && EditorView.findFromDOM(element as HTMLElement)
      if (view && !view.state.selection.main.empty) view.dispatch(view.state.replaceSelection(''))
    }
    getPlatform().on('edit-delete', deleteSelection)
    // Undo, Redo and Select All of the Linux Edit menu (edit-commands.ts)
    const edits: [string, () => void][] = ([
      ['edit-undo', 'undo'],
      ['edit-redo', 'redo'],
      ['edit-select-all', 'selectAll'],
    ] as [string, EditName][]).map(([event, name]) => [
      event,
      () => {
        if (frozenRef.current) return
        runEdit(name, {
          view: () => {
            const element = document.querySelector('.cm-editor')
            return element ? EditorView.findFromDOM(element as HTMLElement) : null
          },
          active: () => document.activeElement,
          exec: command => document.execCommand(command),
        })
      },
    ])
    for (const [event, run] of edits) getPlatform().on(event, run)
    const tellFindField = (event: Event) =>
      findFieldChanged(event)?.dispatchEvent(new Event('change', { bubbles: true }))
    document.addEventListener('input', tellFindField, true)
    return () => {
      document.removeEventListener('input', tellFindField, true)
      gone = true
      stop()
      getPlatform().off('edit-delete', deleteSelection)
      for (const [event, run] of edits) getPlatform().off(event, run)
    }
  }, [])

  // hot keys
  useEffect(() => {
    // an untitled document is saved too: the shell asks where. Whatever the save ends with, the editor state goes to
    // the shell anew, for the generation it ended with
    const saveFileAction = () => {
      if (frozenRef.current) return
      snapshots.drop()
      session.save(false).finally(() => snapshots.resend(currentSnapshot(), session.generation()))
    }
    const saveFileAsAction = () => {
      if (frozenRef.current) return
      snapshots.drop()
      session.save(true).finally(() => snapshots.resend(currentSnapshot(), session.generation()))
    }
    const togglePreviewMode = e => {
      Object.hasOwnProperty.call(e, 'preventDefault') && e.preventDefault()
      if (isHalfPreviewModeRef.current && !isPreviewModeRef.current) {
        setHalfPreviewMode(false)
      }
      setPreviewMode(!isPreviewModeRef.current)
    }
    const toggleHalfPreviewMode = e => {
      Object.hasOwnProperty.call(e, 'preventDefault') && e.preventDefault()
      setHalfPreviewMode(!isHalfPreviewModeRef.current)
    }

    getPlatform().on('menu-file-save', saveFileAction)
    getPlatform().on('menu-file-save-as', saveFileAsAction)
    getPlatform().on('view-preview-toggle', togglePreviewMode)
    getPlatform().on('view-halfpreview-toggle', toggleHalfPreviewMode)

    return () => {
      getPlatform().off('menu-file-save', saveFileAction)
      getPlatform().off('menu-file-save-as', saveFileAsAction)
      getPlatform().off('view-preview-toggle', togglePreviewMode)
      getPlatform().off('view-halfpreview-toggle', toggleHalfPreviewMode)
    }
  }, [])

  useEffect(() => {
    const exportToHtml = async (): Promise<void> => {
      const filePath = filePathRef.current
      const fileName = filePath ? getPaths().stem(filePath) : filePath
      const { canceled, filePath: filePath1 } = await getPlatform().showSaveDialog({
        defaultPath: `*/${fileName}.html`,
        buttonLabel: 'Export',
      })
      if (canceled || !filePath1) return
      try {
        const html = exportedHtml(await prepareHTML(exportSource(keptRef.current.shown), filePath))
        await getPlatform().writeTextFile(
          filePath1,
          outwardAddresses(html, getPaths(), filePath, getPlatform().homeDir()),
        )
      } catch (error) {
        await exportFailed(filePath1, error)
      }
    }
    getPlatform().on('exportHtml', exportToHtml)
    return () => getPlatform().off('exportHtml', exportToHtml)
  }, [])

  useEffect(() => {
    const exportPdf = async (): Promise<void> => {
      const filePath = filePathRef.current
      const fileName = filePath ? getPaths().stem(filePath) : filePath
      const { canceled, filePath: filePath1 } = await getPlatform().showSaveDialog({
        defaultPath: `*/${fileName}.pdf`,
        buttonLabel: 'Export',
      })
      if (canceled || !filePath1) return
      try {
        // the engine prints no frame of a video: on the PDF path it becomes a frame with its name
        const html = await prepareHTML(keptRef.current.shown, filePath)
        // the videos first: their names are read from the raw addresses
        const page = outwardAddresses(
          import.meta.env.VITE_PODLITE_RED === 'pdf-video' ? html : replaceVideos(html),
          getPaths(),
          filePath,
          getPlatform().homeDir(),
        )
        // the shell prints the page and writes the file itself: a window closed meanwhile does not lose it
        await getPlatform().exportPdf(page, filePath1)
      } catch (error) {
        await exportFailed(filePath1, error)
      }
    }
    getPlatform().on('exportPdf', exportPdf)
    return () => getPlatform().off('exportPdf', exportPdf)
  }, [])

  // A link clicked in the preview opens outside, and the window keeps its page. A control build of the
  // acceptance kit leaves links to the shell's own guard, to show that guard works by itself.
  useEffect(
    () =>
      import.meta.env.VITE_PODLITE_SHELL_LINKS
        ? undefined
        : interceptPreviewLinks(url =>
            // a link the image plugin wrote itself is still relative to the document
            getPlatform().openUrl(resolveFileLink(getPaths(), url, filePathRef.current, getPlatform().homeDir())),
          ),
    [],
  )

  // the offers this window has taken or turned down (plan D-82)
  const answeredRef = React.useRef(new Set<number>())

  // desktop section - start
  // A document offered by the shell (named at launch or chosen with Open). Unsaved text is asked about first; the
  // new file goes in only when that text is saved or given up, never on a failed or cancelled save.
  useEffect(() => {
    const handlerContent = async (
      _,
      { content, filePath: newFilePath, fileType: newFileType, editorState: savedEditorState, openInPreview, offerId },
    ) => {
      // an offer the window does not take is given back, so the file is free for another window
      const decline = () => offerId !== undefined && getPlatform().documentDeclined(offerId)
      // a frozen window (starting, or deciding about closing or quitting) passes an offer over without an answer: it
      // stays with the shell and is taken again once the window thaws (plan D-82)
      if (startingRef.current || frozenRef.current) return
      // the shell gives an offer at every take until the window answers it: the window answers it once
      if (offerId !== undefined) {
        if (answeredRef.current.has(offerId)) return
        answeredRef.current.add(offerId)
      }
      try {
        if (newFilePath && newFilePath === filePathRef.current) return decline()
        if (isTextChangedRef.current) {
          const { response } = await getPlatform().showMessageBox({
            type: 'warning',
            buttons: ['Save', 'Discard', 'Cancel'],
            defaultId: 0,
            cancelId: 2,
            message: 'The current file has unsaved changes.',
            detail: 'Do you want to save it before opening the new file?',
          })
          if (response === 2) return decline()
          if (response === 0) {
            const saved = await session.save(false)
            if (saved.status !== 'saved' || isTextChangedRef.current) return decline()
          }
        }
        snapshots.drop()
        await session.take(offerId, () => {
          // the editor state of the new document is the one it comes with, not the one of the document before it
          editorStateRef.current = savedEditorState || {}
          setPath(newFilePath)
          setFileType(newFileType || 'podlite')
          applyText(content, false)

          // Reset view mode before applying new state
          setPreviewMode(false)
          setHalfPreviewMode(false)

          // The view mode the window had, when it was kept (a kept false counts too); else the setting «Open Files
          // in Preview»
          const kept = (key: string) => !!savedEditorState && key in savedEditorState
          if (kept('isPreviewMode') || kept('isHalfPreviewMode')) {
            if (savedEditorState.isPreviewMode) setPreviewMode(true)
            if (savedEditorState.isHalfPreviewMode) setHalfPreviewMode(true)
          } else if (openInPreview && newFilePath) {
            setPreviewMode(true)
          }
          setInitialEditorState(savedEditorState || {})
        })
      } catch (error) {
        // the window keeps its text: nothing is loaded over it on a failure
        console.error('Error in handlerContent:', error)
        decline()
      } finally {
        snapshots.resend(currentSnapshot(), session.generation())
      }
    }
    getPlatform().on('file', handlerContent)
    return () => {
      getPlatform().off('file', handlerContent)
    }
  }, [])

  // the open document changed on disk: the session takes it, asks when there is unsaved text
  useEffect(() => {
    const handleFileChangedOnDisk = (_, change: DiskChange) => {
      session.diskChanged(change)
    }
    getPlatform().on('file-changed-on-disk', handleFileChangedOnDisk)
    return () => {
      getPlatform().off('file-changed-on-disk', handleFileChangedOnDisk)
    }
  }, [])

  // What the preview knows of included files; it asks the shell and draws again when an answer or a change on
  // disk comes. Made on the first render, which touches nothing; it hears the shell from the effect below.
  const [includeVersion, setIncludeVersion] = useState(0)
  const includeStoreRef = React.useRef<IncludeStore>()
  if (!includeStoreRef.current) {
    includeStoreRef.current = makeIncludeStore(getPaths(), getPlatform(), () => setIncludeVersion(v => v + 1))
  }
  const includeStore = includeStoreRef.current
  React.useEffect(() => {
    includeStore.connect()
    return () => includeStore.disconnect()
  }, [includeStore])

  const includeReader: IncludeReader = React.useMemo(() => (path, baseDir) => includeStore.read(path, baseDir), [
    includeStore,
  ])
  const expandPaths: ExpandPaths = React.useMemo(() => (pattern, baseDir) => includeStore.expand(pattern, baseDir), [
    includeStore,
  ])

  // one resolver per document: the pictures keep their resolver between edits, so they are not read
  // again and do not blink on every key
  // on Linux its videos are read into Blobs (plan D-87, R3); a control build of the acceptance kit keeps the asset
  // address instead, as before the fix
  const previewImages = React.useMemo(
    () =>
      makeImageResolver(
        readMedia,
        src => getPlatform().mediaUrl(src),
        import.meta.env.VITE_PODLITE_RED === 'video-asset' ? undefined : getPlatform().loadVideo,
      ),
    [filePath],
  )
  // the resolver of the document left behind stops its reads and revokes its video addresses
  useEffect(() => () => previewImages.dispose(), [previewImages])
  // a new converter after every include answer: the editor draws the preview again when its converter changes
  const onConvertSourceComponent = React.useCallback(
    (text: string) => {
      includeStore.useDocument(filePath)
      return onConvertSource(text, filePath, false, includeReader, expandPaths, previewImages)
    },
    [filePath, includeStore, includeReader, expandPaths, previewImages, includeVersion],
  )

  // Last of the effects, after every subscription above was made: once they are confirmed the shell is told the page
  // listens (plan D-82); until it answers the page stays frozen, then it thaws and takes its documents. A failed try
  // is made again after 1, 2 and 4 seconds; after that the window says it cannot work and stays frozen, as the shell
  // would let it close without asking about its text.
  useEffect(() => {
    startingRef.current = true
    showFrozen()
    let gone = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tryReady = (failures: number) =>
      getPlatform()
        .pageReady()
        .then(
          () => {
            if (gone) return
            startingRef.current = false
            showFrozen()
          },
          error => {
            if (gone) return
            console.error('The window could not tell the shell it listens:', error)
            if (failures < 3) {
              timer = setTimeout(() => tryReady(failures + 1), 1000 * 2 ** failures)
              return
            }
            getPlatform()
              .showMessageBox({
                type: 'error',
                message: 'This window cannot work',
                detail: 'It could not connect to the app. Close it and open the document again.',
              })
              .catch(() => {})
          },
        )
    tryReady(0)
    return () => {
      gone = true
      clearTimeout(timer)
    }
  }, [])

  const saveAsset: SaveAssetCallback = React.useCallback(
    (file, source) => saveAssetFile(getPaths(), getPlatform(), file, source, filePathRef.current, new Date()),
    [],
  )

  // a control build of the closed kit (plan D-87): a second title bar drawn by the interface over the window's own; fixed
  // above the editor, which otherwise covers it (28.11: in flow it was in the accessibility tree only, not on the screen)
  const doubleTitle =
    import.meta.env.VITE_PODLITE_RED === 'double-title' ? (
      <div
        role="heading"
        aria-level={1}
        style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          zIndex: 1000,
          height: 28,
          padding: '6px 12px',
          boxSizing: 'border-box',
          font: '13px sans-serif',
          textAlign: 'center',
          background: '#dedede',
          borderBottom: '1px solid #b0b0b0',
        }}
      >
        {windowTitle(getPaths(), filePath, isTextChanged)}
      </div>
    ) : null
  return (
    <>
      {doubleTitle}
      <Editor2
        ref={editorComponentRef}
        onCreateEditor={spellingOn}
        language={fileType}
        onUpdate={(update: ViewUpdate) => {
          // in the editor's transaction itself, transaction by transaction: a load sets the bytes, anything else that
          // changes the document is an edit; the refs first, then React
          let edited = false
          for (const tr of update.transactions) {
            const loaded = tr.annotation(Loaded)
            if (loaded !== undefined) {
              const load = loaded === loadedRef.current.source ? loadedRef.current : kept(loaded)
              keptRef.current = load
              loadedRef.current = load
              continue
            }
            if (!tr.docChanged) continue
            const { error, ...next } = applyEdit(
              keptRef.current,
              loadedRef.current,
              tr.startState.doc,
              tr.changes,
              tr.newDoc,
            )
            if (error) console.error(`Line endings: ${error}; the text is kept with LF line endings`)
            keptRef.current = next
            revisionRef.current++
            edited = true
          }
          if (edited && !isTextChangedRef.current) setDirty(true)
        }}
        onOpenLink={(url: string) =>
          getPlatform().openUrl(editorLinkToOpen(getPaths(), url, filePath, getPlatform().homeDir()))
        }
        makePreviewComponent={onConvertSourceComponent}
        value={text}
        enablePreview={isPreviewMode || isHalfPreviewMode}
        previewWidth={isPreviewMode || isHalfPreviewMode ? (isHalfPreviewMode ? '50%' : '100%') : '0%'}
        readOnly={false}
        isFullscreen={true}
        initialEditorState={initialEditorState}
        onEditorStateChange={setEditorState}
        onSaveAsset={saveAsset}
      />
    </>
  )
}
export default App
