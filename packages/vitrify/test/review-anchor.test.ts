// @vitest-environment happy-dom
import { expect, test } from 'vitest'
import {
  ANCHOR_SOURCE,
  anchorFor,
  labelOf,
  pathOf
} from '../src/node/helpers/review-anchor.js'

/**
 * The anchor is the console's contract: the dev server evaluates `ANCHOR_SOURCE` in a page it
 * drives and the console builds the same payload from its own import. A rename here is a note the
 * reviewer can no longer see highlighted, so the shape is asserted field by field.
 */
test('an anchor names the element the way the console posts it', () => {
  document.body.innerHTML =
    '<main><section id="band"><div class="row">the note</div><div class="row">other</div></section></main>'
  const el = document.querySelectorAll('.row')[1] as Element
  const anchor = anchorFor(el) as any
  expect(anchor).toMatchObject({
    path: 'body > main > section > div:nth-of-type(2)',
    text: expect.stringContaining('other'),
    page: expect.any(String),
    origin: expect.any(String),
    viewport: { width: expect.any(Number), height: expect.any(Number) },
    dpr: expect.any(Number)
  })
  expect(anchor.box).toEqual({
    x: expect.any(Number),
    y: expect.any(Number),
    w: expect.any(Number),
    h: expect.any(Number)
  })
  expect(anchor.viewportBox).toHaveProperty('w')
  expect(anchor.parentBox).toHaveProperty('h')
})

test('a unique id is the whole selector, and a shared tag gets nth-of-type', () => {
  document.body.innerHTML = '<div id="only"><span>a</span><span>b</span></div>'
  expect(pathOf(document.querySelector('#only')!)).toBe('#only')
  expect(pathOf(document.querySelectorAll('span')[1])).toBe(
    'body > div > span:nth-of-type(2)'
  )
})

test('the source text carries all five builders, positionally', () => {
  // `String(fn)` is `function u(e)…` after minification, so the array is bound by position — a
  // self-named list left `boxOf is not defined` in the built expression once (measured).
  document.body.innerHTML = '<div class="row">here</div>'
  const source = ANCHOR_SOURCE()
  expect(
    source.startsWith(
      'const [pathOf, boxOf, labelOf, viewportOf, anchorFor] = ['
    )
  ).toBe(true)
  // The builder's own source survived: the chain convention lives in its text, not only in TS.
  expect(source).toContain('nth-of-type')
  // Run it the way the plugin does: as an expression evaluated in the page's realm.
  const built = new Function(
    `${source}\nreturn anchorFor(document.querySelector('.row'));`
  )
  const anchor = built() as any
  expect(anchor.path).toBe('body > div')
})

test('an element that is gone is an error, not an anchor of something else', () => {
  expect(anchorFor(null)).toEqual({
    error: 'that element is no longer in the page'
  })
})

test('the label keeps the attributes that identify an element', () => {
  document.body.innerHTML =
    '<div data-testid="card" aria-label="Sign in">Sign in please</div>'
  const label = labelOf(document.querySelector('div')!)
  expect(label).toContain('data-testid="card"')
  expect(label).toContain('Sign in please')
})
