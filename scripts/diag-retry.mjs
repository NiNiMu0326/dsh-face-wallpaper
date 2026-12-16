/**
 * Does the host notice a photo it has no measurement for?
 *
 * The background pass has two triggers: mounting, and a manifest rebuild that
 * finds a photo without a tone. The second is the one that matters in practice —
 * photos get added while the server is up — and it is also the one that is easy to
 * get wrong silently, because a missing tone is a VALID state (the photo stays
 * visible in every mode) and so nothing errors when the retry never happens.
 *
 * This takes one entry out of `data/tone.json`, asks for a manifest, and checks
 * that the host reports the photo as unmeasured, keeps it in every pool, and can
 * measure it again. The sidecar is restored from a copy at the end whatever
 * happens.
 *
 *   node scripts/diag-retry.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TONE_RECORD, readTones, toneCoverage, measureMissing } from '../lib/measure.js'

const backup = fs.readFileSync(TONE_RECORD, 'utf8')
const original = JSON.parse(backup)
const names = Object.keys(original.photos)
if (!names.length) {
  console.log('the sidecar is empty — nothing to test')
  process.exit(0)
}

// A throwaway DSH_HOME so the settings document is not touched either.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dshfw-bf-'))
process.env.DSH_HOME = tmpHome

let failures = 0
const check = (label, ok, detail) => {
  console.log(`  ${ok ? 'ok  ' : 'BAD '} ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}

try {
  const { apply } = await import('../lib/index.js')
  const routes = []
  apply({ webServer: { register(route) { routes.push(route); return () => {} } } })
  const manifestRoute = routes.find((r) => r.path.endsWith('/manifest.json'))
  const ask = () => new Promise((resolve, reject) => {
    manifestRoute.handler({ url: '/dsh-face-wallpaper/manifest.json?w=1528&h=680&dpr=1.25', method: 'GET', headers: {} }, {
      writeHead() {},
      end(text) { try { resolve(JSON.parse(text)) } catch (err) { reject(err) } },
    })
  })

  console.log('--- with the sidecar intact ---')
  const before = await ask()
  const tonedBefore = before.items.filter((i) => typeof i.tone === 'number').length
  console.log(`  items ${before.items.length}, toned ${tonedBefore}, pools ${JSON.stringify(before.pools)}`)
  check('every photo carries a tone', tonedBefore === before.items.length, `${tonedBefore}/${before.items.length}`)
  check('coverage reports nothing missing', before.toneCoverage.missing === 0, JSON.stringify(before.toneCoverage))

  console.log('\n--- after taking one measurement away ---')
  const victim = names[0]
  const trimmed = { ...original, photos: { ...original.photos } }
  delete trimmed.photos[victim]
  fs.writeFileSync(TONE_RECORD, JSON.stringify(trimmed), 'utf8')
  const after = await ask()
  const tonedAfter = after.items.filter((i) => typeof i.tone === 'number').length
  const untoned = after.items.filter((i) => typeof i.tone !== 'number')
  console.log(`  removed: ${victim}`)
  console.log(`  toned ${tonedAfter}; untoned ${untoned.length} (${untoned.map((i) => i.file).join(', ') || '—'})`)
  console.log(`  coverage ${JSON.stringify(after.toneCoverage)}   pools ${JSON.stringify(after.pools)}`)
  check('the host reports the photo as unmeasured', after.toneCoverage.missing === 1, JSON.stringify(after.toneCoverage))
  check('and the manifest carries no tone for it', untoned.length === 1 && untoned[0].file === victim)
  check('正常 is unchanged', after.pools.auto === before.pools.auto, `${before.pools.auto} -> ${after.pools.auto}`)
  // The rule the client relies on: a photo the filter cannot place is in EVERY
  // pool, so it can never be hidden by a mode that has not seen it.
  const grew = after.pools.dark + after.pools.light >= before.pools.dark + before.pools.light
  check('the unmeasured photo stays in the filtered pools too', grew,
    `dark+light ${before.pools.dark + before.pools.light} -> ${after.pools.dark + after.pools.light}`)

  console.log('\n--- and it can be measured again ---')
  const result = await measureMissing({})
  check('a pass measured it', result.measured === 1, `measured ${result.measured}, failed ${result.failed.length}`)
  const coverage = toneCoverage(readTones() || new Map())
  check('coverage is complete again', coverage.missing === 0, JSON.stringify(coverage))
  const restored = await ask()
  const tonedBack = restored.items.filter((i) => typeof i.tone === 'number').length
  check('and the manifest carries a tone for every photo', tonedBack === restored.items.length, `${tonedBack}/${restored.items.length}`)
} finally {
  fs.writeFileSync(TONE_RECORD, backup, 'utf8')
  fs.rmSync(tmpHome, { recursive: true, force: true })
  const back = JSON.parse(fs.readFileSync(TONE_RECORD, 'utf8'))
  const same = Object.keys(back.photos).length === names.length
  console.log(`\nsidecar restored: ${same ? 'yes' : 'NO — check data/tone.json'}`)
  if (!same) failures++
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
