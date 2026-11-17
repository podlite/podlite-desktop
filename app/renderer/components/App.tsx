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
const readMedia = (path: string): Promise<string | null> => getPlatform().readMediaAsDataUrl(path)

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

const preparePDF = async (text: string, filePath: string) => {
  const html = await prepareHTML(text, filePath)
  return getPlatform()
    .htmlToPdf(html, {
      landscape: false,
      pageSize: 'A4',
      printBackground: true,
      printSelectionOnly: false,
      marginsType: 0,
    })
    .catch(error => {
      console.error('Error generating PDF:', error)
      throw error
    })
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
  return new Promise(resolve => {
    var newDiv = document.createElement('div')
    newDiv.hidden = true
    document.body.appendChild(newDiv)
    ReactDOM.render(
      <React.StrictMode>
        <div>{onConvertSource(text, filePath, true, undefined, undefined, images).result}</div>
      </React.StrictMode>,
      newDiv,
      async () => {
        // formulas, diagrams, highlighted code and pictures are drawn after this callback
        const left = await wait(newDiv, { pending: images.pending })
        if (left.length > 0) console.warn(`export: not drawn: ${left.join(', ')}`)
        const rendered = newDiv.innerHTML
        document.body.removeChild(newDiv)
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
        resolve(html)
      },
    )
  })
}

const App = () => {
  const textRef = React.useRef('')
  const [text, updateText] = useState('')
  // Stable setter that updates ref immediately, defers state update
  const updateTextFromEditor = React.useCallback((content: string) => {
    textRef.current = content
  }, [])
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
  isTextChangedRef.current = isTextChanged
  filePathRef.current = filePath
  isPreviewModeRef.current = isPreviewMode
  isHalfPreviewModeRef.current = isHalfPreviewMode
  const setEditorState = React.useCallback(
    (state: EditorSessionState) => {
      editorStateRef.current = state
      ;(window as any).__podliteEditorState = {
        ...state,
        isPreviewMode,
        isHalfPreviewMode,
      }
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
    const fileName = filePath ? getPaths().stem(filePath) : filePath
    getPlatform().setWindowTitle(`${fileName || '[new]'}${isTextChanged ? ' *' : ''}`)
  }, [isTextChanged, filePath])

  useEffect(() => {
    const handlerFileSaved = (_, { filePath }) => {
      setTextChanged(false)
      setFilePath(filePath)
    }
    getPlatform().on('file-saved', handlerFileSaved)
    return () => {
      getPlatform().off('file-saved', handlerFileSaved)
    }
  }, [])

  // hot keys
  useEffect(() => {
    const saveFileAction = () => {
      // Trigger save when there are unsaved edits OR when the document is
      // untitled (no path yet). For an untitled doc the main-process save
      // handler falls back to a Save-As dialog so the user can name it.
      if (isTextChangedRef.current || !filePathRef.current) {
        getPlatform().saveFile({ content: textRef.current, filePath: filePathRef.current })
      }
    }
    const saveFileAsAction = () => {
      getPlatform().saveFileAs({ content: textRef.current })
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
      if (!canceled && filePath1) {
        const html = await prepareHTML(textRef.current, filePath)
        await getPlatform()
          .writeTextFile(filePath1, html)
          .catch(error => console.error('Error writing HTML:', error))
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
      if (!canceled && filePath1) {
        const pdf = await preparePDF(textRef.current, filePath).catch(() => null)
        if (pdf)
          await getPlatform()
            .writeBinaryFile(filePath1, pdf)
            .catch(error => console.error('Error writing PDF:', error))
      }
    }
    getPlatform().on('exportPdf', exportPdf)
    return () => getPlatform().off('exportPdf', exportPdf)
  }, [])

  // A link clicked in the preview opens outside, and the window keeps its page. A control build of the
  // acceptance kit leaves links to the shell's own guard, to show that guard works by itself.
  useEffect(
    () =>
      import.meta.env.VITE_PODLITE_SHELL_LINKS ? undefined : interceptPreviewLinks(url => getPlatform().openUrl(url)),
    [],
  )

  // desktop section - start
  useEffect(() => {
    const handlerContent = async (
      _,
      { content, filePath: newFilePath, fileType: newFileType, editorState: savedEditorState, openInPreview },
    ) => {
      try {
        // Check if current file has unsaved changes
        if (isTextChanged) {
          const confirmResult = await getPlatform().showMessageBox({
            type: 'warning',
            buttons: ['Save', 'Discard', 'Cancel'],
            defaultId: 0,
            cancelId: 2,
            message: 'The current file has unsaved changes.',
            detail: 'Do you want to save it before opening the new file?',
          })

          if (confirmResult.response === 2) {
            // Cancel
            return
          } else if (confirmResult.response === 0) {
            // Save current file first
            await new Promise(resolve => {
              const saveHandler = () => {
                getPlatform().off('file-saved', saveHandler)
                resolve(true)
              }
              getPlatform().on('file-saved', saveHandler)
              getPlatform().saveFile({ content: textRef.current, filePath })
            })
          }
          // If response === 1 (Discard), continue without saving
        }

        setFilePath(newFilePath)
        setFileType(newFileType || 'podlite')
        textRef.current = content
        updateText(content)
        setTextChanged(false)

        // Reset view mode before applying new state
        setPreviewMode(false)
        setHalfPreviewMode(false)

        // Restore view mode: per-file saved → openInPreview setting → editor
        if (savedEditorState && (savedEditorState.isPreviewMode || savedEditorState.isHalfPreviewMode)) {
          if (savedEditorState.isPreviewMode) setPreviewMode(true)
          if (savedEditorState.isHalfPreviewMode) setHalfPreviewMode(true)
        } else if (openInPreview && newFilePath) {
          setPreviewMode(true)
        }
        setInitialEditorState(savedEditorState || {})
      } catch (error) {
        console.error('Error in handlerContent:', error)
        // Fallback: load the new file anyway
        setFilePath(newFilePath)
        setFileType(newFileType || 'podlite')
        textRef.current = content
        updateText(content)
        setTextChanged(false)
      }
    }
    getPlatform().on('file', handlerContent)
    return () => {
      getPlatform().off('file', handlerContent)
    }
  }, [isTextChanged, filePath])

  // Handle external file changes (file watcher in main process)
  useEffect(() => {
    const handleFileChangedOnDisk = (_, { content }) => {
      // Save cursor position before replacing text
      const savedCursor = editorStateRef.current.cursorOffset ?? 0

      textRef.current = content
      updateText(content)
      setTextChanged(false)

      // Restore cursor position and focus after React re-render + CodeMirror update
      requestAnimationFrame(() => {
        const view = editorComponentRef.current?.editor?.current?.view
        if (view) {
          const maxPos = view.state.doc.length
          const clampedPos = Math.min(savedCursor, maxPos)
          view.dispatch({ selection: { anchor: clampedPos } })
          view.focus()
        }
      })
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
  const previewImages = React.useMemo(() => makeImageResolver(readMedia), [filePath])
  // a new converter after every include answer: the editor draws the preview again when its converter changes
  const onConvertSourceComponent = React.useCallback(
    (text: string) => {
      includeStore.useDocument(filePath)
      return onConvertSource(text, filePath, false, includeReader, expandPaths, previewImages)
    },
    [filePath, includeStore, includeReader, expandPaths, previewImages, includeVersion],
  )

  const saveAsset: SaveAssetCallback = React.useCallback(
    (file, source) => saveAssetFile(getPaths(), getPlatform(), file, source, filePathRef.current, new Date()),
    [],
  )

  return (
    <Editor2
      ref={editorComponentRef}
      language={fileType}
      onChange={(content: string) => {
        updateTextFromEditor(content)
        if (!isTextChanged) setTextChanged(true)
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
  )
}
export default App
