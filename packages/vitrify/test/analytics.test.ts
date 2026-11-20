import { describe, expect, it } from 'vitest'
import { analyticsTags, umamiTag } from '../src/node/helpers/analytics.js'

/**
 * The analytics tag, as the build produces it.
 *
 * These assertions are about the *served* HTML, which is why the cases are shaped
 * the way they are: a site with no website id must ship no tag at all (not a tag
 * with an empty attribute that a later build forgets to fix), and the tag a site
 * with an id gets must name only the instance it was configured with.
 */
describe('umamiTag', () => {
  it('produces nothing without a website id', () => {
    expect(umamiTag(undefined)).toBe('')
    expect(umamiTag({ websiteId: '', host: 'analytics.example.com' })).toBe('')
    expect(umamiTag({ websiteId: '   ', host: 'analytics.example.com' })).toBe(
      ''
    )
  })

  it('produces nothing without a host, even with an id', () => {
    // An id with nowhere to send it is a broken configuration, not a tag: a
    // `<script src="/script.js">` would ask this site's own server for a file.
    expect(umamiTag({ websiteId: 'abc', host: '' })).toBe('')
  })

  it('builds the tag from the configured host and id', () => {
    const tag = umamiTag({
      websiteId: 'abc-123',
      host: 'analytics.example.com'
    })

    expect(tag).toBe(
      '<script async src="https://analytics.example.com/script.js" data-website-id="abc-123" data-do-not-track="true"></script>'
    )
  })

  it('accepts a host that already carries a scheme or a trailing slash', () => {
    for (const host of [
      'https://analytics.example.com',
      'https://analytics.example.com/',
      'analytics.example.com/'
    ]) {
      expect(umamiTag({ websiteId: 'abc', host })).toContain(
        'src="https://analytics.example.com/script.js"'
      )
    }
  })

  it('emits the domain list, which is what keeps a preview out of the numbers', () => {
    const tag = umamiTag({
      websiteId: 'abc',
      host: 'analytics.example.com',
      domains: ['example.com', 'www.example.com']
    })

    expect(tag).toContain('data-domains="example.com,www.example.com"')
  })

  it('omits the domains attribute when no list is configured', () => {
    const tag = umamiTag({ websiteId: 'abc', host: 'analytics.example.com' })

    expect(tag).not.toContain('data-domains')
  })

  it('honours doNotTrack: false, which is the only way to turn it off', () => {
    const tag = umamiTag({
      websiteId: 'abc',
      host: 'analytics.example.com',
      doNotTrack: false
    })

    expect(tag).not.toContain('data-do-not-track')
  })

  it('lets a renamed script be addressed', () => {
    const tag = umamiTag({
      websiteId: 'abc',
      host: 'analytics.example.com',
      scriptName: '/stats/umami.js'
    })

    expect(tag).toContain('src="https://analytics.example.com/stats/umami.js"')
  })

  it('escapes an id that would otherwise end the attribute', () => {
    // A website id is copied from a dashboard, not typed by an attacker — but a
    // config file is editable, and a quote in it must not produce two attributes.
    const tag = umamiTag({ websiteId: 'a"b<c', host: 'analytics.example.com' })

    expect(tag).toContain('data-website-id="a&quot;b&lt;c"')
  })

  // The rest of the tracker's documented attributes
  // (https://umami.is/docs/tracker-configuration). One config with everything
  // on, so a new option that is added to the type but never emitted here fails.
  it('emits every tracker attribute that is configured', () => {
    const tag = umamiTag({
      websiteId: 'abc',
      host: 'analytics.example.com',
      sendTo: 'stats.example.com/',
      autoPageview: false,
      domains: ['example.com'],
      tag: 'homepage-layout-a',
      distinctId: 'user-123',
      salt: '2026-10-30',
      performance: true,
      errors: true,
      release: '1.4.2',
      environment: 'staging',
      excludeSearch: true,
      excludeHash: true,
      beforeSend: 'beforeSendHandler',
      fetchCredentials: 'include'
    })

    expect(tag).toContain('data-host-url="https://stats.example.com"')
    expect(tag).toContain('data-auto-pageview="false"')
    expect(tag).toContain('data-tag="homepage-layout-a"')
    expect(tag).toContain('data-distinct-id="user-123"')
    expect(tag).toContain('data-salt="2026-10-30"')
    expect(tag).toContain('data-performance="true"')
    expect(tag).toContain('data-errors="true"')
    expect(tag).toContain('data-release="1.4.2"')
    expect(tag).toContain('data-environment="staging"')
    expect(tag).toContain('data-exclude-search="true"')
    expect(tag).toContain('data-exclude-hash="true"')
    expect(tag).toContain('data-before-send="beforeSendHandler"')
    expect(tag).toContain('data-fetch-credentials="include"')
  })

  it('leaves the optional attributes out when nothing asks for them', () => {
    const tag = umamiTag({ websiteId: 'abc', host: 'analytics.example.com' })

    for (const name of [
      'data-host-url',
      'data-auto-track',
      'data-auto-pageview',
      'data-tag',
      'data-distinct-id',
      'data-salt',
      'data-salt-rotation',
      'data-performance',
      'data-errors',
      'data-release',
      'data-environment',
      'data-exclude-search',
      'data-exclude-hash',
      'data-before-send',
      'data-fetch-credentials'
    ]) {
      expect(tag).not.toContain(name)
    }
  })

  it('emits autoTrack: false, which installs the tracker without using it', () => {
    const tag = umamiTag({
      websiteId: 'abc',
      host: 'analytics.example.com',
      autoTrack: false
    })

    expect(tag).toContain('data-auto-track="false"')
  })

  it('keeps release and environment out of a tag without error tracking', () => {
    // They are error metadata; a tag that carries them without `data-errors`
    // describes errors it never sends.
    const tag = umamiTag({
      websiteId: 'abc',
      host: 'analytics.example.com',
      release: '1.4.2',
      environment: 'staging'
    })

    expect(tag).not.toContain('data-release')
    expect(tag).not.toContain('data-environment')
  })

  it('warns instead of emitting a beforeSend function', () => {
    const warn = console.warn
    const warnings: string[] = []
    console.warn = (message: string) => warnings.push(message)

    try {
      const tag = umamiTag({
        websiteId: 'abc',
        host: 'analytics.example.com',
        beforeSend: ((_: unknown, payload: unknown) => payload) as never
      })

      expect(tag).not.toContain('data-before-send')
      expect(warnings.join('\n')).toContain('analytics.umami.beforeSend')
    } finally {
      console.warn = warn
    }
  })

  it('warns about a distinct id umami will truncate', () => {
    const warn = console.warn
    const warnings: string[] = []
    console.warn = (message: string) => warnings.push(message)

    try {
      umamiTag({
        websiteId: 'abc',
        host: 'analytics.example.com',
        distinctId: 'u'.repeat(51)
      })

      expect(warnings.join('\n')).toContain('analytics.umami.distinctId')
      expect(warnings.join('\n')).toContain('50-character')
    } finally {
      console.warn = warn
    }
  })
})

describe('analyticsTags', () => {
  it('is empty when no analytics is configured at all', () => {
    expect(analyticsTags(undefined)).toBe('')
    expect(analyticsTags({})).toBe('')
  })

  it('returns exactly the umami tag when umami is configured', () => {
    const analytics = {
      umami: { websiteId: 'abc', host: 'analytics.example.com' }
    }

    expect(analyticsTags(analytics)).toBe(umamiTag(analytics.umami))
  })
})
