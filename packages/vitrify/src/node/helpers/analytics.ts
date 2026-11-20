import type { VitrifyAnalyticsConfig } from '../vitrify-config.js'

/**
 * Analytics tags for the served HTML.
 *
 * The tag is produced here, once, at build time, from the config — not from a
 * component and not from a runtime check. That ordering is the point:
 *
 *   - a tag added by an `onMounted` exists only after the client bundle has run,
 *     so the first page view of a visitor on a slow connection is unmeasured, and
 *     a crawler never sees it at all;
 *   - an empty website id is a *build*-time fact, so a site without one ships no
 *     third-party request anywhere — no dead `<script>` waiting behind a guard.
 *
 * Umami is the first and currently only tool here. It stores nothing on the
 * visitor's device, which is what makes it usable without a consent banner; the
 * `analytics` object is shaped so a consent-gated tool can be added beside it as
 * a visibly different thing, rather than folded into "the analytics option".
 *
 * Every attribute umami's tracker reads is documented at
 * https://umami.is/docs/tracker-configuration; `scriptName`, `scriptType` and
 * `sendTo` describe the tag's own `<script>`, and the rest map one-to-one onto
 * `data-*` attributes of the same name.
 */

/** `analytics.example.com` → `https://analytics.example.com`. */
function normaliseHost(host: string): string {
  const trimmed = host.trim().replace(/\/+$/, '')

  if (!trimmed) return ''

  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

/** Attribute values in HTML: escape what would end the tag. */
function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Warn about a configuration the tracker cannot honour.
 *
 * A build is where this is cheap to notice, and the alternative — shipping a tag
 * whose attribute is silently ignored — looks like the option works.
 */
function warn(name: string, reason: string): void {
  console.warn(`[vitrify] analytics.umami.${name}: ${reason}`)
}

/**
 * Booleans are attributes whose value is the string `"true"`, so a `false` is
 * emitted as nothing at all — leaving it out is the tracker's default for every
 * flag except `data-do-not-track`, which is handled where it is built.
 */
function flag(name: string, value: boolean | undefined): string {
  return value ? `${name}="true"` : ''
}

/**
 * The Umami `<script>` for this config, or an empty string.
 *
 * An empty string rather than `undefined`: the caller appends whatever comes back,
 * and the decision "no id means no tag" belongs in exactly one place.
 */
export function umamiTag(umami?: VitrifyAnalyticsConfig['umami']): string {
  if (!umami?.websiteId || !umami.websiteId.trim()) return ''

  const origin = normaliseHost(umami.host ?? '')
  if (!origin) return ''

  const src = `${origin}/${(umami.scriptName ?? 'script.js').replace(/^\/+/, '')}`
  // `async`, not `defer`: a defer script is executed before DOMContentLoaded, so
  // an analytics host that is slow or unreachable holds the page's own
  // DOMContentLoaded — and with it anything that waits for the page to be ready.
  // Analytics is independent of the app; it has no business ordering it.
  const attributes = [
    umami.scriptType ? `type="${escapeAttribute(umami.scriptType)}"` : '',
    'async',
    `src="${escapeAttribute(src)}"`,
    `data-website-id="${escapeAttribute(umami.websiteId.trim())}"`
  ]

  // Where the tracker sends. Untouched by default, because the script's own
  // location is the ordinary case; a self-hosted instance behind a CDN is not,
  // and setting it means the `src` origin no longer decides collection.
  if (umami.sendTo) {
    const sendTo = normaliseHost(umami.sendTo)
    if (sendTo) attributes.push(`data-host-url="${escapeAttribute(sendTo)}"`)
  }

  // `data-auto-track="false"` leaves the tag installed and does nothing else,
  // which is a real choice for a site that drives the tracker itself.
  if (umami.autoTrack === false) attributes.push('data-auto-track="false"')

  if (umami.autoPageview === false) {
    attributes.push('data-auto-pageview="false"')
  }

  if (umami.domains?.length) {
    attributes.push(
      `data-domains="${escapeAttribute(umami.domains.join(',').trim())}"`
    )
  }

  /**
   * A string attribute, omitted when unset; over umami's limit is a warning,
   * because the tracker truncates and the config would read as if it applied.
   */
  const optional = (
    name: string,
    key: string,
    value?: string,
    limit?: number
  ): string => {
    const trimmed = value?.trim()
    if (!trimmed) return ''

    if (limit && trimmed.length > limit) {
      warn(
        key,
        `\`${trimmed}\` is longer than umami's ${limit}-character limit and will be truncated.`
      )
    }

    return `${name}="${escapeAttribute(trimmed)}"`
  }

  attributes.push(optional('data-tag', 'tag', umami.tag))
  attributes.push(
    optional('data-distinct-id', 'distinctId', umami.distinctId, 50)
  )

  // A salt is hashed into the server's session salt, so it splits sessions —
  // and it does nothing unless the instance sets `ENABLE_CLIENT_SALT`.
  attributes.push(optional('data-salt', 'salt', umami.salt))
  if (umami.saltRotation) {
    attributes.push(
      `data-salt-rotation="${escapeAttribute(umami.saltRotation)}"`
    )
  }

  attributes.push(flag('data-performance', umami.performance))
  attributes.push(flag('data-errors', umami.errors))

  // Release and environment are read only by a tracker whose errors are on: a
  // tag that carries them without `data-errors` describes errors it never sends.
  if (umami.errors) {
    attributes.push(
      optional('data-release', 'release', umami.release, 100),
      optional('data-environment', 'environment', umami.environment, 50)
    )
  }

  attributes.push(flag('data-exclude-search', umami.excludeSearch))
  attributes.push(flag('data-exclude-hash', umami.excludeHash))

  // `data-do-not-track` is on unless the caller turns it off: it costs nothing
  // and it honours a preference the visitor already expressed.
  if (umami.doNotTrack !== false) attributes.push('data-do-not-track="true"')

  // A function cannot cross into HTML, so only the name of one can be emitted —
  // and the payload hook has to exist on `window` before the script runs.
  if (umami.beforeSend) {
    if (typeof umami.beforeSend === 'string' && umami.beforeSend.trim()) {
      attributes.push(
        `data-before-send="${escapeAttribute(umami.beforeSend.trim())}"`
      )
    } else {
      warn(
        'beforeSend',
        'only the name of a function on `window` can be set through an attribute; a function value is not emitted.'
      )
    }
  }

  if (umami.fetchCredentials) {
    attributes.push(
      `data-fetch-credentials="${escapeAttribute(umami.fetchCredentials)}"`
    )
  }

  return `<script ${attributes.filter(Boolean).join(' ')}></script>`
}

/**
 * Every analytics tag this config asks for, as one HTML fragment.
 *
 * Returned as a string (possibly empty) so the caller can append it to the head
 * without branching: `appendToHead(analyticsTags(config), html)`.
 */
export function analyticsTags(analytics?: VitrifyAnalyticsConfig): string {
  return umamiTag(analytics?.umami)
}
