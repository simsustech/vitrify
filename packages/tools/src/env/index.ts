import { readFileSync } from 'fs'

/**
 * Where an environment value comes from, most local first: the process that runs now, the secret
 * file it points at, and only then the `.env` frozen into the bundle at build time.
 *
 * `import.meta.env` used to answer first. It is the build machine's configuration — a built server
 * carries it frozen (`"VITE_LANG": "en-US"`) — so a container that set `VITE_LANG=nl-NL` was read as
 * the image's `en-US`, and every other `VITE_*` value in a compose file was ignored the same way.
 */
export const readEnv = (
  envVar: string,
  runtime: NodeJS.ProcessEnv,
  baked: Record<string, string | undefined>
) => runtime[envVar] || runtime[`${envVar}_FILE`] || baked[envVar]

const env = {
  read: (envVar: string) => {
    let result = readEnv(
      envVar,
      process?.env ?? {},
      import.meta.env as Record<string, string | undefined>
    )

    // A `_FILE` value is the path of a secret, not the secret.
    if (result && result.startsWith('/run/secrets')) {
      try {
        result = readFileSync(result, 'utf-8')
      } catch {}
    }

    return result
  }
}
export default env
