import { describe, expect, it } from 'vitest'
import { readEnv } from '../src/env/index.js'

/**
 * A built server carries `import.meta.env` frozen at build time, and it used to answer first: a
 * container that set `VITE_LANG=nl-NL` was read as the image's `en-US` (measured in a deployment,
 * 2026-12-15). The two sources are passed in here, so the order is testable without a live process.
 */
describe('readEnv', () => {
  it('prefers the process value over the one frozen into the bundle', () => {
    expect(
      readEnv('VITE_LANG', { VITE_LANG: 'nl-NL' }, { VITE_LANG: 'en-US' })
    ).toBe('nl-NL')
  })

  it('falls back to the frozen value when the process sets nothing', () => {
    expect(readEnv('VITE_LANG', {}, { VITE_LANG: 'en-US' })).toBe('en-US')
  })

  it('follows the secret-file pointer the process carries', () => {
    expect(
      readEnv('OTP_SECRET', { OTP_SECRET_FILE: '/run/secrets/OTP_SECRET' }, {})
    ).toBe('/run/secrets/OTP_SECRET')
  })

  it('answers nothing when neither source has the key', () => {
    expect(readEnv('MISSING', {}, {})).toBeUndefined()
  })
})
