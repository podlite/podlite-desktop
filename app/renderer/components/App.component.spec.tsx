// block ids are random, and they would land in the snapshots below
jest.mock('nanoid', () => ({ nanoid: () => 'id' }))

import { onConvertSource } from './App'
import { setPlatform } from '../platform'
import { fakePlatform } from '../../../t/fake-platform'
import React from 'react'
import ReactDOM from 'react-dom'
import { act } from 'react-dom/test-utils'

const root = document.body.appendChild(document.createElement('div'))

function render(jsx) {
  return ReactDOM.render(jsx, root)
}

beforeAll(() => setPlatform(fakePlatform()))

afterEach(() => ReactDOM.unmountComponentAtNode(root))

// the picture's address is resolved after the render; with no main process to read it, it keeps its address
it('accepts =Image', async () => {
  render(
    onConvertSource(
      `
=Image test.jpg
sdsd
`,
      '/tmp/test.pod6',
    ).result,
  )
  await act(async () => {})
  expect(root.innerHTML).toMatchInlineSnapshot(`
    <div class="line-src"
         data-line="2"
         id="line-2"
    >
      <div class="image_block"
           id="id"
      >
        <img src="file:///tmp/test.jpg">
        <div class="caption">
          sdsd
        </div>
      </div>
    </div>
  `)
})

it('accepts =alias', () => {
  render(
    onConvertSource(
      `
  =alias img test.jpg1
  =para
  test A<img>
  `,
      '/tmp/test.pod6',
    ).result,
  )
  expect(root.innerHTML).toMatchInlineSnapshot(`
    <div class="line-src"
         data-line="3"
         id="line-3"
    >
      <div id="id">
        <div class="line-src"
             data-line="3"
             id="line-3"
        >
          <p>
            test test.jpg1
          </p>
        </div>
      </div>
    </div>
  `)
})

it('renders a task list with checkboxes', () => {
  render(
    onConvertSource(
      `
=item [ ] Clean the garage

=item [x] Buy groceries
`,
      '/tmp/test.podlite',
    ).result,
  )
  expect(root.innerHTML).toMatchInlineSnapshot(`
    <ul class="task-list">
      <div class="line-src"
           data-line="2"
           id="line-2"
      >
        <li id="id"
            class="task-list-item"
        >
          <input type="checkbox"
                 disabled
          >
          <div class="line-src"
               data-line="2"
               id="line-2"
          >
            <p>
              Clean the garage
            </p>
          </div>
        </li>
      </div>
      <div class="line-src"
           data-line="4"
           id="line-4"
      >
        <li id="id"
            class="task-list-item"
        >
          <input type="checkbox"
                 disabled
                 checked
          >
          <div class="line-src"
               data-line="4"
               id="line-4"
          >
            <p>
              Buy groceries
            </p>
          </div>
        </li>
      </div>
    </ul>
  `)
})

it('renders a folded section closed, with the heading as its summary', () => {
  render(
    onConvertSource(
      `
=for head2 :folded
Section

Hidden paragraph
`,
      '/tmp/test.podlite',
    ).result,
  )
  expect(root.innerHTML).toMatchInlineSnapshot(`
    <details class="folded-section">
      <summary class="folded-section-summary">
        <div class="line-src"
             data-line="2"
             id="line-2"
        >
          <h2 id="Section">
            Section
          </h2>
        </div>
      </summary>
      <div class="folded-section-content">
        <div class="line-src"
             data-line="5"
             id="line-5"
        >
          <p>
            Hidden paragraph
          </p>
        </div>
      </div>
    </details>
  `)
})
