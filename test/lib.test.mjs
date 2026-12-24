import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { readAsarFile, replaceAsarFile } from '../lib/asar.mjs'
import { normalizeColor, whaleCss } from '../lib/css.mjs'
import { desktopStatus, paintWelcomeMark, patchDesktopAssets, recolorIcon } from '../lib/desktop.mjs'
import { decodeIco, encodeIco, transformIco } from '../lib/ico.mjs'
import { decodePng, encodePng } from '../lib/png.mjs'
import { hasPluginRow, installPluginRow, pluginDir, readPluginRow, removePluginRow, selectsBundle } from '../lib/profile.mjs'
import { locatePatchFile, readRowBlock, replaceRowBlock, stripRowBlock } from '../lib/row.mjs'
import { parseColor, recolorRgba } from '../lib/recolor.mjs'
import { compareVersions, installSpec, normalizeVersion, parseRefs, readVersions } from '../lib/update.mjs'

/** @returns {Buffer} a small deterministic RGBA image. */
function sampleImage(width = 4, height = 3) {
  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 20
    rgba[i * 4 + 1] = 24
    rgba[i * 4 + 2] = 32
    rgba[i * 4 + 3] = 255
  }
  rgba[0] = 240
  rgba[1] = 240
  rgba[2] = 240
  return rgba
}

/**
 * Write the welcome wordmark into a one-entry asar, like the desktop shell ships it.
 * @param {string} appDir - fake install directory.
 * @param {number} shape - artwork variant, standing in for a DSH release.
 */
function writeFakeArchive(appDir, shape) {
  const svg = Buffer.from(
    '<svg><style>:root{--dsw-alias-label-primary:#0f1115}</style>' +
      '<path d="M1 1h2v2H1z" fill="var(--dsw-alias-label-primary)"/>' +
      `<g clip-path="url(#c)"><path d="M${shape + 2} 3h2v2H${shape + 2}z" fill="var(--dsw-alias-label-primary)"/></g></svg>`,
  )
  const header = JSON.stringify({ files: { renderer: { files: { assets: { files: { 'welcome-brand.svg': { size: svg.length, offset: '0' } } } } } } })
  const headerSize = Buffer.byteLength(header)
  const prefix = Buffer.alloc(16)
  prefix.writeUInt32LE(4, 0)
  prefix.writeUInt32LE(headerSize + 8, 4)
  prefix.writeUInt32LE(headerSize + 4, 8)
  prefix.writeUInt32LE(headerSize, 12)
  writeFileSync(join(appDir, 'resources', 'app.asar'), Buffer.concat([prefix, Buffer.from(header), svg]))
}

/**
 * Write the raster icons of a fake install; a different `shape` gives different artwork.
 * @param {string} appDir - fake install directory.
 * @param {number} shape - artwork variant (1 or 2).
 */
function writeFakeIcons(appDir, shape) {
  mkdirSync(join(appDir, 'resources'), { recursive: true })
  const artwork = (width, height) => {
    const rgba = Buffer.alloc(width * height * 4)
    for (let i = 1; i < width * height; i++) {
      rgba[i * 4] = 20
      rgba[i * 4 + 1] = 24
      rgba[i * 4 + 2] = 32
      rgba[i * 4 + 3] = 255
    }
    rgba[0] = 240
    rgba[1] = 240
    rgba[2] = 240
    rgba[3] = 255
    return rgba
  }
  const frames = (shape === 1 ? [16, 32] : [20, 40]).map((size) => ({
    width: size,
    height: size,
    png: encodePng({ width: size, height: size, rgba: artwork(size, size) }),
  }))
  writeFileSync(join(appDir, 'resources', 'tray.ico'), encodeIco(frames))
  const side = shape === 1 ? 8 : 10
  writeFileSync(join(appDir, 'resources', 'icon.png'), encodePng({ width: side, height: side, rgba: artwork(side, side) }))
}

/** @param {string} appDir - fake install directory. @param {number} shape - artwork variant. */
function writeFakeDesktop(appDir, shape) {
  writeFakeIcons(appDir, shape)
  writeFakeArchive(appDir, shape)
}

test('png survives an encode/decode round trip', () => {
  const rgba = sampleImage()
  const png = encodePng({ width: 4, height: 3, rgba })
  const decoded = decodePng(png)
  assert.equal(decoded.width, 4)
  assert.equal(decoded.height, 3)
  assert.deepEqual(decoded.rgba, rgba)
})

test('whale stylesheet skips the settings preview icons', () => {
  const css = whaleCss({ light: '#4d6bfe', dark: '#7aaaff' })
  assert.match(css, /svg\[viewBox="0 0 23\.16 17\.04"\]:not\(\[data-dsh-wb-icon\]\) path\{fill:#4d6bfe\}/)
  assert.match(css, /body\[data-ds-dark-theme\] svg\[viewBox="0 0 23\.16 17\.04"\]:not\(\[data-dsh-wb-icon\]\) path\{fill:#7aaaff\}/)
  assert.equal(css.match(/data-dsh-wb-icon/g).length, 2, 'both rules carry the exclusion')
  assert.equal(normalizeColor('#ff0000; }body{display:none}', '#4d6bfe'), '#4d6bfe')
})

test('the browser half survives being executed twice in one page scope', () => {
  // Turning the bundle off and on re-arrives its graph row, so the page runs
  // client.js again without wiping the global scope: a top-level `const` there
  // throws "Identifier has already been declared" and the form never registers.
  const registrationTarget = { mode: 'live', load: () => undefined }
  const ids = []
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (registration) => {
          ids.push(registration.id)
          registrationTarget.load(registration)
        },
      },
    },
  }
  const context = vm.createContext(sandbox)
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  vm.runInContext(source, context)
  vm.runInContext(source, context)
  assert.deepEqual(ids, ['dsh-whale-blue', 'dsh-whale-blue'])
})

test('release tags are read from the GitHub ref advertisement', () => {
  const sha = (digit) => String(digit).repeat(40)
  const text = [
    '001e# service=git-upload-pack',
    `015a${sha(1)} HEAD\u0000multi_ack thin-pack`,
    `003d${sha(1)} refs/heads/main`,
    `003e${sha(2)} refs/tags/v1.4.0`,
    `0040${sha(3)} refs/tags/v1.10.0`,
    `0045${sha(4)} refs/tags/v1.10.0^{}`,
    `0042${sha(5)} refs/tags/v2.0.0-rc.1`,
    `0040${sha(6)} refs/tags/not-a-release`,
    `0040${sha(7)} refs/heads/feature/v9.9.9`,
  ].join('\n')
  const parsed = parseRefs(text)
  assert.deepEqual(parsed.versions, ['1.10.0', '1.4.0'], 'numeric order, only x.y.z tags')
  assert.equal(parsed.head, sha(1))
  assert.equal(parsed.tags['1.10.0'], sha(4), 'an annotated tag resolves to its peeled commit')
  assert.equal(parsed.tags['1.4.0'], sha(2))
  assert.equal(parsed.tags['2.0.0-rc.1'], undefined)

  assert.ok(compareVersions('1.10.0', '1.9.9') > 0)
  assert.equal(compareVersions('1.5.0', '1.5.0'), 0)
  assert.equal(normalizeVersion(' v1.6.0 '), '1.6.0')
  assert.equal(installSpec(normalizeVersion('v1.6.0')), 'github:liushenme1999/dsh-whale-blue#v1.6.0')
})

test('readVersions reports the newest release and refuses a failed answer', async () => {
  const answer = async () => ({ ok: true, status: 200, text: async () => `0040${'a'.repeat(40)} refs/tags/v1.5.0\n` })
  const noGit = async () => { throw new Error('git is not on PATH') }
  const found = await readVersions({ listTags: noGit, fetchImpl: answer })
  assert.equal(found.latest, '1.5.0')
  assert.deepEqual(found.versions, ['1.5.0'])
  await assert.rejects(
    () => readVersions({ listTags: noGit, fetchImpl: async () => ({ ok: false, status: 429, text: async () => '' }) }),
    /HTTP 429/,
  )
  await assert.rejects(
    () => readVersions({ listTags: noGit, fetchImpl: async () => { throw new Error('fetch failed') } }),
    /读不到 GitHub 上的版本/,
  )

  // git ls-remote prints `<sha>\t<ref>`: that answer is used without any HTTP.
  const fromGit = await readVersions({
    listTags: async () => `${'b'.repeat(40)}\trefs/tags/v1.6.0\n`,
    fetchImpl: async () => { throw new Error('should not be called') },
  })
  assert.equal(fromGit.latest, '1.6.0')
  assert.equal(fromGit.tags['1.6.0'], 'b'.repeat(40))
})

test('recolor maps dark pixels and leaves light ones alone', () => {
  const rgba = Buffer.from([20, 24, 32, 255, 240, 240, 240, 255, 0, 0, 0, 0])
  const blue = parseColor('#4d6bfe')
  const out = recolorRgba(rgba, blue)
  assert.deepEqual([...out.subarray(0, 3)], [77, 107, 254])
  assert.deepEqual([...out.subarray(4, 7)], [240, 240, 240])
  assert.deepEqual([...out.subarray(8, 11)], [0, 0, 0])
  assert.equal(out[11], 0)
})

test('recolor fades antialiased edges towards white', () => {
  const rgba = Buffer.from([136, 136, 136, 255])
  const out = recolorRgba(rgba, parseColor('#4d6bfe'), { body: 72, paper: 200 })
  assert.ok(out[0] > 77 && out[0] < 255, 'red channel sits between the brand color and white')
  assert.ok(out[2] >= 254)
})

test('welcome mark keeps its byte length and repaints only the whale', () => {
  const svg = Buffer.from(
    '<svg><style>:root{--dsw-alias-label-primary:#0f1115}</style>' +
      '<path d="M1 1h2v2H1z" fill="var(--dsw-alias-label-primary)"/>' +
      '<g clip-path="url(#c)"><path d="M3 3h2v2H3z" fill="var(--dsw-alias-label-primary)"/></g>' +
      '<g clip-path="url(#d)"><path d="M5 5h2v2H5z" fill="var(--dsw-alias-label-primary)"/></g></svg>',
  )
  const next = paintWelcomeMark(svg, parseColor('#4d6bfe'))
  assert.equal(next.length, svg.length)
  const text = next.toString('utf8')
  assert.match(text, /fill="rgb\(77,107,254\s*\)"/)
  assert.equal((text.match(/fill="var\(--dsw-alias-label-primary\)"/g) ?? []).length, 2)
  assert.match(text, /<style>:root\{--dsw-alias-label-primary:#0f1115\}<\/style>/)
})

test('welcome mark refuses artwork without the expected whale group', () => {
  const svg = Buffer.from('<svg><path d="M0 0h1v1H0z" fill="#000"/></svg>')
  assert.throws(() => paintWelcomeMark(svg, parseColor('#4d6bfe')), /whale fill not found/)
})

test('a DSH update that replaces the artwork is seen as unpatched and repaired', () => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-desktop-'))
  try {
    const appDir = join(dir, 'app')
    writeFakeDesktop(appDir, 1)
    assert.equal(patchDesktopAssets({ appDir, color: '#4d6bfe', log: () => {} }).welcome, 'patched')
    assert.equal(desktopStatus(appDir).installed, true)

    // The updater swaps in new artwork; our state directory is still there.
    writeFakeDesktop(appDir, 2)
    assert.equal(desktopStatus(appDir).installed, false, 'a new vendor icon is not our patch')
    assert.equal(existsSync(join(appDir, 'resources', '.dsh-whale-blue', 'state.json')), true)

    assert.equal(patchDesktopAssets({ appDir, color: '#4d6bfe', log: () => {} }).welcome, 'patched')
    assert.equal(desktopStatus(appDir).installed, true, 'the next start repairs the new artwork')
    const backupTray = readFileSync(join(appDir, 'resources', '.dsh-whale-blue', 'backup', 'tray.ico'))
    assert.deepEqual(decodeIco(backupTray).map((frame) => frame.width), [20, 40], 'the backup is retaken from the new version')
    const tray = readFileSync(join(appDir, 'resources', 'tray.ico'))
    assert.ok(tray.equals(recolorIcon(backupTray, parseColor('#4d6bfe'))))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a welcome mark that could not be written is retried at the next start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-desktop-'))
  try {
    const appDir = join(dir, 'app')
    writeFakeIcons(appDir, 1)
    const first = patchDesktopAssets({ appDir, color: '#4d6bfe', log: () => {} })
    assert.equal(first.welcome, 'failed')
    assert.equal(desktopStatus(appDir).installed, false, 'icons alone do not make a complete patch')

    writeFakeArchive(appDir, 1)
    assert.equal(patchDesktopAssets({ appDir, color: '#4d6bfe', log: () => {} }).welcome, 'patched')
    assert.equal(desktopStatus(appDir).installed, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ico round trips every frame and can be recolored', () => {
  const frames = [
    { width: 16, height: 16, png: encodePng({ width: 16, height: 16, rgba: sampleImage(16, 16) }) },
    { width: 32, height: 32, png: encodePng({ width: 32, height: 32, rgba: sampleImage(32, 32) }) },
  ]
  const ico = encodeIco(frames)
  const parsed = decodeIco(ico)
  assert.deepEqual(parsed.map((frame) => [frame.width, frame.height]), [[16, 16], [32, 32]])

  const recolored = transformIco(ico, (rgba) => recolorRgba(rgba, parseColor('#4d6bfe')))
  const framesAfter = decodeIco(recolored)
  assert.equal(framesAfter.length, 2)
  const pixel = decodePng(framesAfter[1].png).rgba
  assert.deepEqual([...pixel.subarray(0, 3)], [240, 240, 240], 'the light corner stays light')
  const dark = decodePng(framesAfter[1].png).rgba.subarray((32 * 32 - 1) * 4, (32 * 32 - 1) * 4 + 3)
  assert.deepEqual([...dark], [77, 107, 254])
})

test('asar entries can be read and replaced in place, and length changes are rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-asar-'))
  try {
    const archive = join(dir, 'test.asar')
    const payload = Buffer.from('hello whale')
    const header = JSON.stringify({ files: { a: { files: { 'b.txt': { size: payload.length, offset: '0' } } } } })
    const headerSize = Buffer.byteLength(header)
    const prefix = Buffer.alloc(16)
    prefix.writeUInt32LE(4, 0)
    prefix.writeUInt32LE(headerSize + 8, 4)
    prefix.writeUInt32LE(headerSize + 4, 8)
    prefix.writeUInt32LE(headerSize, 12)
    writeFileSync(archive, Buffer.concat([prefix, Buffer.from(header), payload]))

    assert.equal(readAsarFile(archive, 'a/b.txt').toString('utf8'), 'hello whale')
    replaceAsarFile(archive, 'a/b.txt', (original) => Buffer.from('HELLO WHALE'))
    assert.equal(readAsarFile(archive, 'a/b.txt').toString('utf8'), 'HELLO WHALE')
    assert.throws(() => replaceAsarFile(archive, 'a/b.txt', () => Buffer.from('short')), /byte length/)
    assert.equal(readAsarFile(archive, 'a/b.txt').toString('utf8'), 'HELLO WHALE')
    assert.throws(() => readAsarFile(archive, 'nope.txt'), /not found/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('managed row round trips, keeps user rows, and never duplicates itself', () => {
  const initial = '- id: keep\n  name: "keep"\n'
  const values = { name: 'file:///C:/x/index.mjs', light: '#4d6bfe', dark: '#7aaaff', enabled: true, desktop: false }
  const once = replaceRowBlock(initial, values)
  assert.match(once, /- id: keep/)
  assert.equal((once.match(/dsh-whale-blue:start/g) ?? []).length, 1)

  const twice = replaceRowBlock(once, { ...values, enabled: false, light: '#0000ff' })
  assert.equal((twice.match(/dsh-whale-blue:start/g) ?? []).length, 1, 'a second write replaces the block')
  assert.match(twice, /- id: keep/)

  const parsed = readRowBlock(twice)
  assert.equal(parsed.enabled, false)
  assert.equal(parsed.light, '#0000ff')
  assert.equal(readRowBlock(initial), null)

  const stripped = stripRowBlock(twice)
  assert.match(stripped, /- id: keep/)
  assert.doesNotMatch(stripped, /whale-blue/)
})

test('a bundle install patches the row by id instead of inserting a second one', () => {
  const values = { name: 'file:///C:/x/index.mjs', light: '#4d6bfe', dark: '#7aaaff', enabled: true, desktop: false }
  const bundle = replaceRowBlock("", { ...values, mode: 'override' })
  assert.match(bundle, /^- id: whale-blue$/m)
  assert.doesNotMatch(bundle, /insert:/, 'the bundle patch already inserts the row')
  assert.match(bundle, /^ {2}config:$/m)
  assert.match(bundle, /^ {4}light: "#4d6bfe"$/m)

  const parsed = readRowBlock(bundle)
  assert.equal(parsed.mode, 'override')
  assert.equal(parsed.light, '#4d6bfe')
  assert.equal(parsed.name, undefined, 'an override never carries a name, so it cannot trip the loader\'s name check')

  // Switching install method rewrites the block wholesale: one block, one shape.
  const switched = replaceRowBlock(bundle, { ...values, mode: 'insert' })
  assert.equal((switched.match(/dsh-whale-blue:start/g) ?? []).length, 1)
  assert.equal(readRowBlock(switched).mode, 'insert')
  assert.match(switched, /- insert:\n {4}- id: whale-blue\n {6}name: "file:\/\/\/C:\/x\/index.mjs"\n {6}config:/)
  const back = replaceRowBlock(switched, { ...values, mode: 'override' })
  assert.equal((back.match(/- insert:/g) ?? []).length, 0, 'the standalone insert is gone, not duplicated')
  assert.equal(readRowBlock(back).mode, 'override')
})

test('an empty patch list stays a valid list after the managed block is added', () => {
  const values = { name: 'file:///C:/x/index.mjs', light: '#4d6bfe', dark: '#7aaaff', enabled: true, desktop: false }
  // A profile that never patched anything records an empty flow sequence; a
  // block appended behind it without a separator is not parseable YAML.
  const next = replaceRowBlock('[]\n', values)
  assert.doesNotMatch(next, /^\[\]$/m, 'the empty list is dropped, not kept above the block')
  assert.match(next, /^- insert:$/m)
  assert.equal(readRowBlock(next).mode, 'insert')

  // An empty file is the same case with nothing to drop.
  const fromEmpty = replaceRowBlock('', values)
  assert.match(fromEmpty, /^- insert:$/m)
})

test('patch file is located from the config, the profile env, or the installed layout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-locate-'))
  try {
    const profile = join(dir, 'profiles', 'desktop')
    const here = join(profile, 'local', 'whale-blue')
    mkdirSync(here, { recursive: true })
    const patch = join(profile, 'cordis.patch.yml')
    writeFileSync(patch, '- id: keep\n')

    assert.equal(locatePatchFile({ patchFile: 'D:/x/cordis.patch.yml' }), 'D:/x/cordis.patch.yml')
    assert.equal(locatePatchFile({ patchFile: 'D:/x/cordis.patch.yml', profileDir: profile }), 'D:/x/cordis.patch.yml')
    assert.equal(locatePatchFile({ profileDir: profile, here }), patch)
    assert.equal(locatePatchFile({ here }), patch, 'a host that exports no profile dir still finds the profile')
    assert.equal(locatePatchFile({ here: join(dir, 'elsewhere') }), null, 'nothing to guess from')

    // A bundle install: pnpm's store is several levels deep, and the package
    // ships its own cordis.patch.yml, which must not be mistaken for the profile.
    const bundle = join(profile, 'node_modules', '.pnpm', 'dsh-whale-blue@1.3.0', 'node_modules', 'dsh-whale-blue')
    mkdirSync(bundle, { recursive: true })
    writeFileSync(join(bundle, 'cordis.patch.yml'), '- id: bundle\n')
    assert.equal(locatePatchFile({ here: bundle }), patch, 'the profile, not the bundle patch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('profile row is installed idempotently and removed cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-profile-'))
  try {
    const home = join(dir, 'home')
    const profile = 'desktop'
    mkdirSync(join(home, 'profiles', profile), { recursive: true })
    writeFileSync(join(home, 'profiles', profile, 'package.json'), '{"name":"profile"}\n')
    writeFileSync(join(home, 'profiles', profile, 'cordis.patch.yml'), '- id: keep\n  name: "keep"\n')

    const pkg = join(dir, 'pkg')
    mkdirSync(join(pkg, 'lib'), { recursive: true })
    writeFileSync(join(pkg, 'index.js'), 'export function apply() {}\n')
    writeFileSync(join(pkg, 'client.js'), 'window.__ModuleLoader__.load({})\n')
    writeFileSync(
      join(pkg, 'package.json'),
      `${JSON.stringify({
        name: 'dsh-whale-blue',
        version: '1.1.0',
        dsh: { client: { platform: 'web', immediately: true, inject: ['@deepseek-ai/dsh-client-ui-plugin-manager'] } },
      })}\n`,
    )
    writeFileSync(join(pkg, 'lib', 'extra.mjs'), 'console.log("panel")\n')

    const log = () => {}
    installPluginRow({ dshHome: home, profile, packageDir: pkg, light: '#4d6bfe', dark: '#7aaaff', log })
    installPluginRow({ dshHome: home, profile, packageDir: pkg, light: '#4d6bfe', dark: '#7aaaff', log })

    const patch = readFileSync(join(home, 'profiles', profile, 'cordis.patch.yml'), 'utf8')
    assert.equal((patch.match(/dsh-whale-blue:start/g) ?? []).length, 1, 'installing twice keeps one block')
    assert.match(patch, /- id: keep/, 'the user rows survive')
    assert.match(patch, /light: "#4d6bfe"/)
    assert.ok(hasPluginRow(home, profile))
    assert.equal(readPluginRow(home, profile).desktop, false)
    assert.ok(readFileSync(join(pluginDir(home, profile), 'index.mjs'), 'utf8').includes('apply'))
    assert.ok(readFileSync(join(pluginDir(home, profile), 'lib', 'extra.mjs'), 'utf8').includes('panel'))
    // The browser half is only served when the installed copy keeps declaring it.
    const installed = JSON.parse(readFileSync(join(pluginDir(home, profile), 'package.json'), 'utf8'))
    assert.equal(installed.exports['./client'], './client.js')
    assert.equal(installed.dsh.client.platform, 'web')
    assert.ok(readFileSync(join(pluginDir(home, profile), 'client.js'), 'utf8').includes('__ModuleLoader__'))

    removePluginRow({ dshHome: home, profile, log })
    assert.equal(hasPluginRow(home, profile), false)
    const after = readFileSync(join(home, 'profiles', profile, 'cordis.patch.yml'), 'utf8')
    assert.match(after, /- id: keep/)
    assert.doesNotMatch(after, /whale-blue/)

    // A profile that installs the package from the Plugins page already has the
    // row from the bundle patch; the CLI must refuse rather than add a second one.
    writeFileSync(
      join(home, 'profiles', profile, 'package.json'),
      `${JSON.stringify({ name: 'profile', dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-whale-blue'] } } })}\n`,
    )
    assert.equal(selectsBundle(home, profile), true)
    assert.throws(
      () => installPluginRow({ dshHome: home, profile, packageDir: pkg, light: '#4d6bfe', dark: '#7aaaff', log }),
      /already installs dsh-whale-blue as a bundle/,
    )
    assert.equal(hasPluginRow(home, profile), false, 'the refusal writes nothing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
