/**
 * The first restart, against a copy of the user's REAL settings file.
 *
 * The dangerous moment for this feature is not the maths, it is `writeSettings`:
 * it rebuilds the settings document from DEFAULT_SETTINGS plus whatever it was
 * given, so a key it does not know is a key the user loses. `inkMode` is new, and
 * the file on disk predates it — so this checks, on a copy, that a write adds the
 * new key without disturbing a single existing one, and that a nonsense value is
 * replaced rather than stored.
 *
 * It runs against a COPY under a temporary DSH_HOME, so the real file is not
 * touched.
 *
 *   node scripts/diag-settings.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const realHome = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
const realFile = path.join(realHome, 'dsh-face-wallpaper.json')
if (!fs.existsSync(realFile)) {
  console.log(`no settings file at ${realFile} — nothing to check`)
  process.exit(0)
}
const original = JSON.parse(fs.readFileSync(realFile, 'utf8'))
console.log(`real settings (${realFile}):`)
for (const [k, v] of Object.entries(original)) {
  const shown = typeof v === 'object' ? JSON.stringify(v) : JSON.stringify(v)
  console.log(`  ${k.padEnd(18)} ${shown.length > 70 ? shown.slice(0, 67) + '…' : shown}`)
}

// A throwaway DSH_HOME holding that document verbatim.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dshfw-home-'))
fs.writeFileSync(path.join(tmpHome, 'dsh-face-wallpaper.json'), JSON.stringify(original, null, 2), 'utf8')
process.env.DSH_HOME = tmpHome

const { apply, DEFAULT_SETTINGS } = await import('../lib/index.js')
const routes = []
apply({ webServer: { register(route) { routes.push(route); return () => {} } } })
const settingsRoute = routes.find((r) => r.path.endsWith('/settings.json'))
const call = (method, body) => new Promise((resolve, reject) => {
  // `readBody` in lib/index.js subscribes with req.on('data') / req.on('end'), so
  // the fake request has to speak THAT contract; an async iterator would leave the
  // promise pending forever and every write would look like a no-op.
  const req = {
    method,
    url: '/dsh-face-wallpaper/settings.json',
    headers: {},
    _handlers: {},
    on(event, fn) { (this._handlers[event] = this._handlers[event] || []).push(fn); return this },
    destroy() {},
  }
  settingsRoute.handler(req, {
    writeHead() {},
    end(text) { try { resolve(JSON.parse(text)) } catch (err) { reject(err) } },
  })
  if (body !== undefined) {
    queueMicrotask(() => {
      for (const fn of req._handlers.data || []) fn(Buffer.from(JSON.stringify(body), 'utf8'))
      for (const fn of req._handlers.end || []) fn()
    })
  }
})

console.log('\n--- a plain read, before any write ---')
const read = await call('GET')
const missing = Object.keys(DEFAULT_SETTINGS).filter((k) => !(k in original))
console.log(`  keys in the file that this build does not know : ${Object.keys(original).filter((k) => !(k in DEFAULT_SETTINGS)).join(', ') || '(none)'}`)
console.log(`  keys this build adds on the next write        : ${missing.join(', ') || '(none)'}`)
if (missing.includes('inkMode')) console.log('  → inkMode is new; it defaults to ' + JSON.stringify(DEFAULT_SETTINGS.inkMode))
else console.log('  → inkMode is already in the file')

console.log('\n--- writes, on the copy ---')
let failures = 0
const after = async (label, patch, expect) => {
  const reply = await call('POST', patch)
  const stored = JSON.parse(fs.readFileSync(path.join(tmpHome, 'dsh-face-wallpaper.json'), 'utf8'))
  const lost = Object.keys(original).filter((k) => JSON.stringify(stored[k]) !== JSON.stringify(original[k]) && !(k in patch))
  const ok = !lost.length && Object.entries(expect).every(([k, v]) => JSON.stringify(stored[k]) === JSON.stringify(v))
  if (!ok) failures++
  console.log(`  ${ok ? 'ok  ' : 'BAD '} ${label}`)
  if (lost.length) console.log(`        LOST/CHANGED: ${lost.map((k) => `${k} ${JSON.stringify(original[k])} -> ${JSON.stringify(stored[k])}`).join(', ')}`)
  for (const [k, v] of Object.entries(expect)) {
    if (JSON.stringify(stored[k]) !== JSON.stringify(v)) console.log(`        ${k}: expected ${JSON.stringify(v)}, got ${JSON.stringify(stored[k])}`)
  }
  return { reply, stored }
}

await after('a write of dim alone keeps every other key', { dim: original.dim ?? 0.25 }, { dim: original.dim ?? 0.25 })
await after('choosing 深色 stores it', { inkMode: 'dark' }, { inkMode: 'dark' })
await after('choosing 浅色 stores it', { inkMode: 'light' }, { inkMode: 'light' })
await after('a nonsense mode falls back to auto', { inkMode: 'chartreuse' }, { inkMode: 'auto' })
await after('a non-string mode falls back to auto', { inkMode: 7 }, { inkMode: 'auto' })
const { stored } = await after('and the user\'s textOverrides survive all of it', { inkMode: 'dark' }, { inkMode: 'dark' })
console.log(`  textOverrides in the copy : ${JSON.stringify(stored.textOverrides)}`)
console.log(`  textOverrides in the file : ${JSON.stringify(original.textOverrides)}`)

console.log('\n--- the manifest the restarted host will serve ---')
const manifestRoute = routes.find((r) => r.path.endsWith('/manifest.json'))
const body = await new Promise((resolve, reject) => {
  manifestRoute.handler({ url: '/dsh-face-wallpaper/manifest.json?w=1528&h=680&dpr=1.25', method: 'GET', headers: {} }, {
    writeHead() {},
    end(text) { try { resolve(JSON.parse(text)) } catch (err) { reject(err) } },
  })
})
const need = ['items', 'viewport', 'keepout', 'clearance', 'toneThreshold', 'pools', 'toneCoverage']
const absent = need.filter((k) => !(k in body))
console.log(`  fields present: ${need.filter((k) => k in body).join(', ')}`)
if (absent.length) { failures++; console.log(`  MISSING: ${absent.join(', ')}`) }
const toned = body.items.filter((i) => typeof i.tone === 'number').length
console.log(`  ${body.items.length} items, ${toned} carrying a tone`)
console.log(`  toneThreshold ${body.toneThreshold}   pools ${JSON.stringify(body.pools)}`)
if (!toned) { failures++; console.log('  BAD: no item carries a tone — the sidecar did not resolve') }
if (body.pools && JSON.stringify(body.pools) !== JSON.stringify({ auto: 1978, dark: 1833, light: 145 })) {
  console.log(`  note: pools differ from the numbers measured earlier — check dim and textOverrides in the copy`)
}

fs.rmSync(tmpHome, { recursive: true, force: true })
console.log(`\n${failures ? failures + ' CHECK(S) FAILED' : 'all checks passed'}  (the real settings file was never written)`)
process.exit(failures ? 1 : 0)
