<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./doc/podlite-mark-desktop-dark.svg">
    <img src="./doc/podlite-mark-desktop.svg" width="350" alt="Podlite Desktop">
  </picture>
</p>
<div align="center">

A block-based markup editor for [Podlite](https://podlite.org) with live preview, Markdown included. Available on Windows, Linux and macOS.

[![GitHub release](https://img.shields.io/github/v/release/podlite/podlite-desktop)](https://github.com/podlite/podlite-desktop/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Mac App Store](https://img.shields.io/badge/Mac_App_Store-available-blue)](https://apps.apple.com/us/app/podlite/id1526511053)
[![Microsoft Store](https://img.shields.io/badge/Microsoft_Store-available-blue)](https://www.microsoft.com/store/apps/9NVNT9SNQJM8)
[![Snap Store](https://img.shields.io/badge/Snap_Store-available-blue)](https://snapcraft.io/podlite)

</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/podlite/podlite-desktop/master/doc/markdown-highlighting.png" alt="Podlite Desktop: a Markdown file, highlighted source on the left, rendered preview on the right" width="900">
</p>

## Get Podlite

Download the [latest release](https://github.com/podlite/podlite-desktop/releases/latest):

### [Download Podlite](https://github.com/podlite/podlite-desktop/releases/latest)

Also available from [Mac App Store](https://apps.apple.com/us/app/podlite/id1526511053), [Microsoft Store](https://www.microsoft.com/store/apps/9NVNT9SNQJM8) and [Snap Store](https://snapcraft.io/podlite).

## Smart Lists

Press Enter to continue a list. Checkboxes and numbered markers carry over to the next item.

![Smart Lists](https://raw.githubusercontent.com/podlite/podlite-desktop/master/doc/Smart%20Lists.gif)

Tab increases nesting level. Shift+Tab decreases it. Works with plain lists, numbered lists and task lists.

![Nesting Levels](https://raw.githubusercontent.com/podlite/podlite-desktop/master/doc/nesting_levels.gif)

## Code Folding

Collapse `=begin`/`=end` blocks and `=head` sections to navigate large documents. Fold state is preserved between sessions.

![Code Folding](https://raw.githubusercontent.com/podlite/podlite-desktop/master/doc/Code_Folding.gif)

## Collapsible Blocks

Add `:folded` to any block to make it collapsible in preview. Use `:!folded` for expanded by default.

![Folded blocks](https://raw.githubusercontent.com/podlite/podlite-desktop/master/doc/folded.gif)

## Images: Drag-Drop or Paste

Drop an image from Finder onto the editor, or paste a clipboard image with Cmd+V. The file is saved to a `media/` folder next to the document and an `=picture media/<name>` line is inserted at the cursor. A file already living in `media/` is referenced in place without copying.

![Drag-drop and paste](https://raw.githubusercontent.com/podlite/podlite-desktop/master/doc/drag-drop.gif)

## Features

### Editor

- smart list continuation on Enter with preserved type prefix (`[ ]`, `#`)
- Tab / Shift+Tab to change nesting level
- code folding for `=begin`/`=end` and `=head` sections (Ctrl+Shift+\[ / Ctrl+Shift+\])
- image drag-drop and clipboard paste — auto-inserts `=picture media/<name>`
- near-zero input latency on large documents
- syntax highlighting for Podlite markup, including semantic blocks (`=TITLE`, `=NAME`, `=Diagram`)
- text search (Cmd+F / Ctrl+F)

### Preview

- live preview while you type
- split view (Cmd+. / Ctrl+.)
- full preview (Cmd+\\ / Ctrl+\\)
- collapsible blocks with `:folded` attribute and recursive folding for headings
- automatic heading numbering with `:numbered` and `=config head1 :numbered`
- `=include` resolved at render time, with a file watcher that refreshes the preview when included files change
- export to HTML and PDF

### Workspace

- session restore: cursor position, scroll, folds, view mode
- per-file view mode persistence (editor / split / preview)
- auto-reload when file changes on disk — including atomic-write edits from IDEs and sync tools
- import from Markdown

### Blocks and Extensions

- `=markdown` — GitHub Flavored Markdown
- `=Mermaid` — diagrams and charts
- `=formula` — math formulas
- `=picture` — images and video
- `=toc` — table of contents
- `=table`, `=row`, `=cell`, `=data-table` — structured and CSV/TSV-sourced tables with `:folded` support
- `=config` — block preconfiguration (defaults applied to every block of a type)

## Podlite Blocks

### `=markdown`

Switch to GitHub Flavored Markdown inside a Podlite document:

```
=begin markdown

# Heading

*Write* the docs with the markup you __love__!

* item 1
* item 2

=end markdown
```

[Try in pod6.in](https://pod6.in/#p=%3Dbegin+markdown%0A%0A++%23+Cases%0A++%0A++*Write*+the+documentation+with+the+markup+you+__love__%21%0A%0A++*+item1+%0A++*+item2%0A++%09+*+%7E%7Esub+item1%7E%7E%0A+++++*+sub+item2%0A%0A%3Dend+markdown)

### `=Mermaid`

Render diagrams, flowcharts and sequence diagrams:

```
=begin Mermaid
graph LR
    A-->B
    B-->C
    C-->A
    D-->C
=end Mermaid
```

![Mermaid diagram](https://raw.githubusercontent.com/podlite/podlite-desktop/master/doc/diagram-sample1.png)

[Try in pod6.in](https://pod6.in/#p=%3Dbegin+Mermaid%0Agraph+LR%0A++++++++A-->B%0A++++++++B-->C%0A++++++++C-->A%0A++++++++D-->C%0A%3Dend+Mermaid) — [Mermaid syntax reference](https://mermaid.js.org/intro/)

### `=toc`

Generate a table of contents from headings:

```
=for toc :caption('Table of contents')
head1, head2, head3
```

### `=picture`

Embed images or video:

```
=picture photo.png
A caption for the image
```

## Documentation

- [Podlite markup language](https://podlite.org)
- [Specification](https://podlite.org/specification)
- [Quick tour](https://podlite.org/quick-tour)
- [Online editor: pod6.in](https://pod6.in/)

## Contributing

This is an open source project. Feel free to fork and contribute.

Please submit pull requests against the develop branch to keep documentation in sync with the latest release.

## Linux Note

![AppImage permissions](https://raw.githubusercontent.com/podlite/podlite-desktop/master/doc/linuxAppImage-permissions.png)

## Links

<div align="center">
<table border=0><tr><td valign=top><div align="center">

##### specification

</div>

- [Source](https://github.com/podlite/podlite-specs)
- [HTML](https://podlite.org/specification)
- [Discussions](https://github.com/podlite/podlite-specs/discussions)

<div align="center">

##### implementation

</div>

- [Source](https://github.com/podlite/podlite)
- [Changelog](https://github.com/podlite/podlite/releases)
- [Issues](https://github.com/podlite/podlite/issues)

</td><td valign=top><div align="center">

##### publishing

</div>

- [Podlite-web](https://github.com/podlite/podlite-web)
- [How-to article](https://zahatski.com/2022/8/23/1/start-you-own-blog-site-with-podlite-for-web)
- [Changelog](https://github.com/podlite/podlite-web/releases)

</td><td valign=top><div align="center">

##### desktop editor

</div>

- [Releases](https://github.com/podlite/podlite-desktop/releases)
- [Issues](https://github.com/podlite/podlite-desktop/issues)
- Stores: [Mac](https://apps.apple.com/us/app/podlite/id1526511053) · [Windows](https://www.microsoft.com/store/apps/9NVNT9SNQJM8) · [Linux](https://snapcraft.io/podlite)

</td><td valign=top><div align="center">

##### resources

</div>

- [podlite.org](https://podlite.org)
- [pod6.in](https://pod6.in/)
- [github.com/podlite](https://github.com/podlite/)
- [Funding](https://opencollective.com/podlite)

</td></tr></table>
</div>

<p align="center">
  <a href="https://podlite.org"><img src="./doc/podlite-mark-mono.svg" width="80" alt="Podlite"></a>
</p>

## Author

Copyright (c) 2020–2026 Alexandr Zahatski

## License

Released under a MIT License.
