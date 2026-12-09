// The fingerprint a review note carries: an anchor and a crop, both taken where the DOM is.
//
// One implementation, two hosts: the browser console imports it to annotate what the reviewer
// right-clicked, and the dev server's `POST /annotate` evaluates `ANCHOR_SOURCE` inside a page it
// drives itself. The alternative — a copy on each side — is what made an agent's note and a
// human's note drift apart, and the journal then held notes the console could not highlight.
//
// The builders are self-contained on purpose (no module-scope references): `String(fn)` survives
// bundling and minification, so the dev server can send their source text into the page.

/** A CSS selector Playwright can resolve: an id when it is unique, else a nth-of-type chain. */
export function pathOf(el: Element): string {
  if (
    el.id &&
    !/[ "'<>#]/i.test(el.id) &&
    document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1
  ) {
    return `#${CSS.escape(el.id)}`
  }
  const parts: string[] = []
  let node: Element | null = el
  while (node && node !== document.body) {
    const current: Element = node
    let part = current.tagName.toLowerCase()
    const parent: Element | null = current.parentElement
    if (parent) {
      const same = [...parent.children].filter(
        (c) => c.tagName === current.tagName
      )
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(current) + 1})`
    }
    parts.unshift(part)
    node = parent
  }
  return ['body', ...parts].join(' > ')
}

/** `{x,y,w,h}` in page coordinates, integers: what the overlay paints markers from. */
export function boxOf(el: Element): {
  x: number
  y: number
  w: number
  h: number
} {
  const r = el.getBoundingClientRect()
  return {
    x: Math.round(r.x + window.scrollX),
    y: Math.round(r.y + window.scrollY),
    w: Math.round(r.width),
    h: Math.round(r.height)
  }
}

/** A short human label for the picker chip (`div data-testid="card" · Sign in`). */
export function labelOf(el: Element): string {
  const text = (el.textContent || '').replace(/\s+/g, ' ').trim()
  const snippet = text.length > 42 ? `${text.slice(0, 42)}…` : text
  const attrs = ['data-testid', 'aria-label', 'name', 'id']
    .filter((a) => el.hasAttribute(a))
    .map((a) => `${a}="${el.getAttribute(a)}"`)
  const head = [el.tagName.toLowerCase(), ...attrs].join(' ')
  return snippet ? `${head} · ${snippet}` : head
}

/** The viewport a note was taken at; the server crops at the recorded width. */
export function viewportOf(): { width: number; height: number } {
  return { width: window.innerWidth, height: window.innerHeight }
}

/** The payload a journal entry stores. Field names are the console's contract; do not rename. */
export interface AnchorPayload {
  path: string
  box: { x: number; y: number; w: number; h: number }
  viewportBox: { x: number; y: number; w: number; h: number }
  parentBox: { x: number; y: number; w: number; h: number }
  text: string
  page: string
  origin: string
  viewport: { width: number; height: number }
  dpr: number
}

/** The anchor for one element. The parent is the context: an element alone is a pixel. */
export function anchorFor(
  el: Element | null
): AnchorPayload | { error: string } {
  if (!el || el.nodeType !== 1)
    return { error: 'that element is no longer in the page' }
  const rect = el.getBoundingClientRect()
  const parentRect = (el.parentElement ?? el).getBoundingClientRect()
  return {
    path: pathOf(el),
    box: boxOf(el),
    // The capture is the viewport, so the crop needs the rect as the screen sees it.
    viewportBox: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
    parentBox: {
      x: parentRect.x,
      y: parentRect.y,
      w: parentRect.width,
      h: parentRect.height
    },
    text: labelOf(el),
    page: location.pathname + location.search,
    origin: location.origin,
    viewport: viewportOf(),
    dpr: window.devicePixelRatio || 1
  }
}

/**
 * The source text of the builders, for an expression evaluated in a page the dev server drives.
 * Bound by array position, not by the function's own name: after minification `String(pathOf)` is
 * `function u(e)…`, and a self-named list left `boxOf is not defined` in the built expression
 * (measured in the console before it moved here).
 */
export const ANCHOR_SOURCE = (): string => {
  const fns = [pathOf, boxOf, labelOf, viewportOf, anchorFor]
    .map(String)
    .join(',\n')
  // The assignment is what makes the function reachable from a *later* evaluation: a script's
  // top-level `const` lives in the global lexical scope but is not a property of `window`.
  return `const [pathOf, boxOf, labelOf, viewportOf, anchorFor] = [\n${fns}\n];\nglobalThis.__vitrifyAnchorFor = anchorFor;`
}

/**
 * Crop the element out of a viewport capture, in the browser. Kept here so the ratio and the rect
 * are read in one place; the dev server photographs the element directly with its own browser and
 * never calls this.
 */
export async function cropShot(
  captureUrl: string,
  payload: AnchorPayload,
  which: 'element' | 'parent' = 'element'
): Promise<string | null> {
  const bitmap = await createImageBitmap(await (await fetch(captureUrl)).blob())
  const { dpr } = payload
  const box = which === 'parent' ? payload.parentBox : payload.viewportBox
  const sx = Math.max(0, Math.round(box.x * dpr))
  const sy = Math.max(0, Math.round(box.y * dpr))
  const sw = Math.max(1, Math.round(box.w * dpr))
  const sh = Math.max(1, Math.round(box.h * dpr))
  const canvas = new OffscreenCanvas(sw, sh)
  const context = canvas.getContext('2d')
  if (!context) return null
  context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh)
  const blob = await canvas.convertToBlob({ type: 'image/png' })
  const buffer = await blob.arrayBuffer()
  let binary = ''
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte)
  return `data:image/png;base64,${btoa(binary)}`
}
