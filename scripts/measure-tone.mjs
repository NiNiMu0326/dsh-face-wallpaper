/**
 * Measure the library's photos, and show what the modes would filter.
 *
 *   node scripts/measure-tone.mjs              measure what is missing, then report
 *   node scripts/measure-tone.mjs --report     report only, measure nothing
 *   node scripts/measure-tone.mjs --list       name every photo in each pool
 *   node scripts/measure-tone.mjs --dim 0.4    report at a dim other than the stored one
 *
 * The host measures in the background on its own; this is for looking at the
 * answer directly, and for filling `data/tone.json` before the server ever runs.
 * Read-only unless a measurement is actually missing.
 */
import fs from 'node:fs'
import { USED } from '../lib/paths.js'
import { measureMissing, readTones, toneCoverage } from '../lib/measure.js'
import { poolFor, effectiveInk, inkFlipDim, WHITE_BELOW } from '../lib/tone.js'

const argv = process.argv.slice(2)
const has = (flag) => argv.includes(flag)
const value = (flag, fallback) => {
  const i = argv.indexOf(flag)
  if (i < 0) return fallback
  const raw = Number(argv[i + 1])
  return Number.isFinite(raw) ? raw : fallback
}

const readSettings = async () => {
  try {
    const path = await import('node:path')
    const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
    return JSON.parse(fs.readFileSync(path.join(home, 'dsh-face-wallpaper.json'), 'utf8'))
  } catch (err) {
    return {}
  }
}

const main = async () => {
  const settings = await readSettings()
  const dim = has('--dim') ? value('--dim', 0.25) : (Number(settings.dim) || 0)
  const overrides = settings.textOverrides || {}
  const list = has('--list')

  if (!has('--report')) {
    const before = toneCoverage(readTones(), USED)
    if (before.missing > 0) {
      console.log(`measuring ${before.missing} of ${before.total} photos (~${Math.round(before.missing * 0.03)}s)…`)
      let last = 0
      const result = await measureMissing({
        onProgress: ({ done, of }) => {
          if (done - last >= 50 || done === of) { last = done; process.stdout.write(`\r  ${done}/${of}`) }
        },
      })
      process.stdout.write('\n')
      console.log(`measured ${result.measured}, already had ${result.skipped}, failed ${result.failed.length}, in ${(result.ms / 1000).toFixed(1)}s`)
      for (const f of result.failed.slice(0, 10)) console.log(`  FAILED ${f.name}: ${f.error}`)
      if (result.failed.length > 10) console.log(`  … and ${result.failed.length - 10} more`)
    } else {
      console.log(`all ${before.total} photos already measured`)
    }
  }

  const tones = readTones()
  if (tones === null) {
    console.error('data/tone.json exists but could not be read — delete it and re-run')
    process.exit(1)
  }
  const coverage = toneCoverage(tones, USED)
  // The set is `used/` itself — the same rule the manifest follows. Reading it
  // off the sidecar instead would report an empty library before the first pass,
  // and would hide a photo the moment its measurement failed.
  const items = fs.readdirSync(USED)
    .filter((name) => /\.(jpe?g|png|webp)$/i.test(name))
    .sort()
    .map((file) => ({ file, tone: tones.has(file) ? tones.get(file).tone : null }))

  console.log(`\ndim = ${dim}   (threshold WHITE_BELOW = ${WHITE_BELOW})`)
  console.log(`coverage: ${coverage.measured}/${coverage.total} measured, ${coverage.missing} missing`)
  console.log(`unmeasured photos are shown in BOTH modes — a mode must not hide what it cannot see\n`)

  for (const mode of ['auto', 'dark', 'light']) {
    const pool = poolFor(items, { inkMode: mode, overrides, dim })
    const label = mode === 'dark' ? '深色 (white ink)' : mode === 'light' ? '浅色 (black ink)' : '正常 (all)'
    console.log(`${label.padEnd(20)} ${String(pool.length).padStart(5)} photos`)
  }

  const measured = items.filter((i) => typeof i.tone === 'number')
  const flippable = measured.filter((i) => {
    const d = inkFlipDim(i.tone)
    return d > 0 && d <= 1
  })
  console.log(`\nflippable by the dim slider: ${flippable.length} of ${measured.length} (${(flippable.length / Math.max(1, measured.length) * 100).toFixed(1)}%)`)
  console.log('  the rest are one ink at every dim setting — too dark (<= 0) or too bright (> 1) to be moved')
  if (flippable.length) {
    const cuts = flippable.map((i) => inkFlipDim(i.tone)).sort((a, b) => a - b)
    console.log(`  their flip points run ${cuts[0].toFixed(3)} .. ${cuts[cuts.length - 1].toFixed(3)}`)
  }

  if (list) {
    for (const mode of ['dark', 'light']) {
      const pool = poolFor(items, { inkMode: mode, overrides, dim })
      console.log(`\n── ${mode === 'dark' ? '深色 / white ink' : '浅色 / black ink'} — ${pool.length} photos ──`)
      for (const i of pool) {
        const item = items[i]
        const ink = effectiveInk(item, overrides, dim)
        const pin = overrides[item.file] ? ' [pinned]' : ''
        const tone = typeof item.tone === 'number' ? `L=${item.tone.toFixed(4)}  dim*=${inkFlipDim(item.tone).toFixed(3)}` : 'L=—'
        console.log(`  ${(ink || '?').padEnd(5)} ${tone.padEnd(26)} ${item.file}${pin}`)
      }
    }
  } else {
    const light = poolFor(items, { inkMode: 'light', overrides, dim })
    console.log(`\nrun with --list to name every photo in each pool (${light.length} in 浅色)`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
