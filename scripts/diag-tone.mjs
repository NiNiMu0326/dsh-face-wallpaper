/**
 * Diagnostics for the tone layer: things that are worth checking against the real
 * library rather than against fixtures.
 *
 *   node scripts/diag-tone.mjs            both checks (bands + manifest agreement)
 *   node scripts/diag-tone.mjs --bands    band rectangles only (dimensions only, no decode)
 *   node scripts/diag-tone.mjs --manifest the host's route against the real library
 *
 * ## Why these two checks exist
 *
 * **`--bands`** exists because of a bug that unit tests with invented dimensions
 * did not catch and that no error message pointed at: the visible region was
 * derived from a CENTRED offset instead of the crop's own offset, so every
 * portrait photo's band projected to a negative height and 1145 of the library's
 * 1978 photos were simply refused. It reads dimensions only — 2000 metadata calls
 * in under a second — so it is cheap enough to run before trusting a measurement
 * pass.
 *
 * **`--manifest`** exists because the pool rule is stated TWICE: `lib/tone.js` is
 * the tested copy the host counts pools with, and `client.js` states it again
 * because a client bundle cannot import a module (one browser entry per package).
 * The two copies are held together by this check — the host's counts computed one
 * way, the client's rule computed the other, over the same real items.
 */
import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { USED } from '../lib/paths.js'
import { coverFrame, toneBandRects, KEEPOUT, inkForTone, poolCounts, WHITE_BELOW } from '../lib/tone.js'
import { REFERENCE_VIEWPORT, readTones, toneCoverage } from '../lib/measure.js'

const argv = process.argv.slice(2)
const has = (flag) => argv.includes(flag)
const both = !has('--bands') && !has('--manifest')

let failures = 0

async function checkBands() {
  console.log('=== band rectangles, whole library (dimensions only) ===')
  const names = fs.readdirSync(USED).filter((n) => /\.(jpe?g|png|webp)$/i.test(n)).sort()
  const t0 = Date.now()
  let checked = 0
  let portraits = 0
  let bad = 0
  const complaints = []
  for (const name of names) {
    let meta
    try { meta = await sharp(path.join(USED, name)).metadata() } catch (err) { continue }
    if (!(meta.width > 0) || !(meta.height > 0)) continue
    checked++
    if (meta.height > meta.width) portraits++
    const frame = coverFrame(meta.width, meta.height, REFERENCE_VIEWPORT.width, REFERENCE_VIEWPORT.height)
    const rects = frame && toneBandRects(
      { imgW: meta.width, imgH: meta.height, scale: frame.scale, offsetX: frame.offsetX, offsetY: frame.offsetY },
      REFERENCE_VIEWPORT.width, REFERENCE_VIEWPORT.height, KEEPOUT,
    )
    if (!rects || !rects.centre || !rects.left || !rects.right) {
      bad++
      complaints.push(`no bands: ${name} ${meta.width}x${meta.height}`)
      continue
    }
    for (const [band, b] of Object.entries(rects)) {
      if (b.width < 1 || b.height < 1 || b.left < 0 || b.top < 0 ||
          b.left + b.width > meta.width || b.top + b.height > meta.height) {
        bad++
        complaints.push(`${band} out of bounds: ${name} ${JSON.stringify(b)} in ${meta.width}x${meta.height}`)
        break
      }
    }
  }
  console.log(`  checked ${checked} photos (${portraits} portrait) in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  console.log(`  bad: ${bad}`)
  for (const c of complaints.slice(0, 10)) console.log('   ', c)
  if (bad) failures++
  return bad === 0
}

async function checkManifest() {
  console.log('\n=== the host manifest route, against the real library ===')
  const { apply } = await import('../lib/index.js')
  const routes = []
  apply({ webServer: { register(route) { routes.push(route); return () => {} } } })
  const manifestRoute = routes.find((r) => r.path.endsWith('/manifest.json'))
  const settingsRoute = routes.find((r) => r.path.endsWith('/settings.json'))
  if (!manifestRoute || !settingsRoute) {
    console.log('  FAIL the host registered no manifest/settings route')
    failures++
    return false
  }
  const call = (route, url) => new Promise((resolve, reject) => {
    route.handler({ url, method: 'GET', headers: {} }, {
      writeHead() {},
      end(text) { try { resolve(JSON.parse(text)) } catch (err) { reject(err) } },
    })
  })
  const settings = (await call(settingsRoute, '/dsh-face-wallpaper/settings.json')).settings
  const dim = Number(settings.dim) || 0
  const overrides = settings.textOverrides || {}
  const body = await call(manifestRoute, '/dsh-face-wallpaper/manifest.json?w=1528&h=680&dpr=1.25')
  const items = body.items

  console.log(`  items ${items.length}; tone on ${items.filter((i) => typeof i.tone === 'number').length}`)
  console.log(`  toneThreshold sent: ${body.toneThreshold} (host constant ${WHITE_BELOW})`)
  console.log(`  coverage: ${JSON.stringify(body.toneCoverage)}`)
  console.log(`  host pools field: ${body.pools ? JSON.stringify(body.pools) + ' (nothing reads this any more)' : 'absent, as intended — the dock counts its own'}`)

  // The client's rule, restated here from the client's own source semantics —
  // deliberately NOT by importing tone.js, which would make this check a no-op.
  const clientInk = (item) => {
    const pinned = overrides[item.file]
    if (pinned === 'white' || pinned === 'black') return pinned
    if (typeof item.tone !== 'number' || !Number.isFinite(item.tone)) return null
    return (1 - item.tone * (1 - dim)) > body.toneThreshold ? 'white' : 'black'
  }
  const counts = { auto: items.length, dark: 0, light: 0 }
  for (const item of items) {
    const ink = clientInk(item)
    if (ink === null) { counts.dark++; counts.light++; continue }
    counts[ink === 'white' ? 'dark' : 'light']++
  }
  console.log(`  client rule (restated): ${JSON.stringify(counts)}`)
  // The oracle: tone.js's own reading of the same item list. The dock displays
  // what the CLIENT computes, so this is the thing that holds the two statements
  // of the pooling rule together.
  const oracle = poolCounts(items, overrides, dim)
  console.log(`  tone.js oracle        : ${JSON.stringify(oracle)}`)

  const agree = ['auto', 'dark', 'light'].every((k) => oracle[k] === counts[k])
  if (agree) console.log('  AGREE — the client\'s rule and tone.js give the same pools on the real library')
  else {
    failures++
    console.log('  DISAGREE — the button counts would not match what the carousel shows:')
    for (const k of ['auto', 'dark', 'light']) {
      if (oracle[k] !== counts[k]) console.log(`    ${k}: tone.js ${oracle[k]} vs client ${counts[k]}`)
    }
  }

  const tones = readTones()
  console.log(`  sidecar: ${tones ? tones.size + ' entries' : 'UNREADABLE'}; coverage ${JSON.stringify(toneCoverage(tones || new Map()))}`)
  const sample = items.filter((i) => typeof i.tone === 'number').slice(0, 3)
  for (const s of sample) console.log(`    ${s.file.slice(0, 34).padEnd(36)} tone=${s.tone.toFixed(5)} ink@dim${dim}=${inkForTone(s.tone, dim)}`)
  return agree
}

if (both || has('--bands')) await checkBands()
if (both || has('--manifest')) await checkManifest()

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
