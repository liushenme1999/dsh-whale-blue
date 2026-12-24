/**
 * Self-update helpers behind the "检查更新" and "更新到指定版本" controls.
 *
 * A version is a release tag of this repository on GitHub (`v1.6.0`). Tags are
 * listed with `git ls-remote --tags` first — the same transport pnpm and the
 * DSH plugin manager use for GitHub, so it honours the machine's git proxy and
 * credentials — and with GitHub's smart-HTTP ref advertisement (`info/refs`, a
 * plain GET that is not the rate-limited REST API) as the fallback. Installing
 * a version is left to the caller: it runs the profile's own pnpm with
 * {@link installSpec}.
 */

import { execFile } from 'node:child_process'

/** GitHub repository that publishes this package, without the host prefix. */
export const REPOSITORY = 'liushenme1999/dsh-whale-blue'
/** The repository's git URL, what `git ls-remote` is pointed at. */
export const REPOSITORY_URL = `https://github.com/${REPOSITORY}.git`
/** Where GitHub advertises its refs (branch and tag names with their commits). */
export const REFS_URL = `${REPOSITORY_URL}/info/refs?service=git-upload-pack`
/** pnpm dependency spec prefix for a tag of {@link REPOSITORY}. */
export const SPEC_PREFIX = `github:${REPOSITORY}#`
/** Release tags are `v` + three numeric parts, nothing else. */
const RELEASE = /^v(\d+\.\d+\.\d+)$/

/**
 * Normalize a user-supplied version: trim, drop one leading `v`, keep nothing else.
 * @param {unknown} value - what the form sent.
 * @returns {string} the bare `x.y.z` form (possibly empty or malformed).
 */
export function normalizeVersion(value) {
  return String(value ?? '').trim().replace(/^v/i, '')
}

/**
 * Compare two `x.y.z` versions numerically.
 * @param {string} left - first version.
 * @param {string} right - second version.
 * @returns {number} negative when left < right, positive when left > right, zero when equal.
 */
export function compareVersions(left, right) {
  const a = String(left).split('.').map(Number)
  const b = String(right).split('.').map(Number)
  for (let index = 0; index < 3; index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * Pull the release tags out of an `info/refs` advertisement.
 *
 * The body is git pkt-line text: `001e# service=git-upload-pack`, then one
 * `<sha> <refname>` per line (the first line also carries the capabilities after
 * a NUL). An annotated tag appears twice: the tag object and a peeled
 * `refs/tags/<name>^{}` line naming the commit it points at; the commit wins.
 * @param {string} text - the advertisement body.
 * @returns {{ versions: string[], tags: Record<string, string>, head: string | null }} bare versions (newest first), version → commit, and the main branch commit.
 */
export function parseRefs(text) {
  const tags = {}
  let head = null
  const pattern = /([0-9a-f]{40})\s+(refs\/(?:tags|heads)\/[^\s\u0000]+)/g
  for (const match of String(text).matchAll(pattern)) {
    const [, commit, ref] = match
    if (ref === 'refs/heads/main') head = commit
    const tag = RELEASE.exec(ref.slice('refs/tags/'.length).replace(/\^\{\}$/, ''))
    if (tag === null) continue
    const version = tag[1]
    if (ref.endsWith('^{}') || tags[version] === undefined) tags[version] = commit
  }
  const versions = Object.keys(tags).sort((a, b) => compareVersions(b, a))
  return { versions, tags, head }
}

/**
 * List the repository's tags with `git ls-remote --tags`.
 *
 * Git is the transport this machine already trusts for GitHub: pnpm clones the
 * package the same way and a per-host `http.https://github.com.proxy` setting
 * (which Node's own fetch ignores) is honoured here. Output lines are
 * `<sha>\t<refname>`, the same shape {@link parseRefs} reads.
 * @param {{ timeoutMs?: number }} [options] - how long git may take.
 * @returns {Promise<string>} git's stdout.
 */
export function gitTags({ timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', ['ls-remote', '--tags', REPOSITORY_URL], { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(String(stderr || '').trim() || error.message))
        return
      }
      resolve(stdout)
    })
  })
}

/**
 * Ask GitHub which release tags exist.
 * @param {{ listTags?: (options: { timeoutMs: number }) => Promise<string>, fetchImpl?: typeof fetch, timeoutMs?: number, url?: string }} [options] - test seams.
 * @returns {Promise<{ versions: string[], tags: Record<string, string>, head: string | null, latest: string | null }>} the remote catalogue.
 */
export async function readVersions({ listTags = gitTags, fetchImpl = fetch, timeoutMs = 20000, url = REFS_URL } = {}) {
  let text
  try {
    text = await listTags({ timeoutMs })
  } catch (gitError) {
    // No git on PATH, or it could not reach GitHub: the ref advertisement needs
    // nothing but fetch. Report both failures when that does not work either.
    let response
    try {
      response = await fetchImpl(url, { headers: { accept: '*/*' }, signal: AbortSignal.timeout(timeoutMs) })
    } catch (fetchError) {
      throw new Error(`读不到 GitHub 上的版本：git（${gitError instanceof Error ? gitError.message : String(gitError)}），https（${fetchError instanceof Error ? fetchError.message : String(fetchError)}）`)
    }
    if (!response.ok) throw new Error(`GitHub 返回 HTTP ${response.status}`)
    text = await response.text()
  }
  const parsed = parseRefs(text)
  return { ...parsed, latest: parsed.versions[0] ?? null }
}

/**
 * The pnpm dependency spec that installs one version.
 * @param {string} version - bare `x.y.z`.
 * @returns {string} `github:<owner>/<repo>#v<version>`.
 */
export function installSpec(version) {
  return `${SPEC_PREFIX}v${version}`
}
