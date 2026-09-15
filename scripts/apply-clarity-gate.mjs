#!/usr/bin/env node
/**
 * One-off: apply the clarity gate to the library that is ALREADY filed.
 *
 * The gate now lives in the classifier (`too-soft`, see CLARITY in
 * classify.mjs and CLARITY_MAX_UPSCALE in lib/geometry.js), so any photo that
 * goes through the queue from now on is judged by it. But the thousands of
 * photos already sitting in `used/` were filed before the rule existed, and
 * pushing them all back through `raw/` would re-detect every one of them for a
 * decision that needs neither the detector nor the model — seconds of neural
 * network per photo to answer a question about pixels.
 *
 * So this script makes the same decision from the same inputs the classifier
 * would — the face record plus the solver — and files the losers the same way:
 *
 *   used/<file>   ->  no_used/<file>     the verdict folder, so the rejection is
 *                                        visible in the same place as any other
 *   previews/<file>  ->  DELETED         a rejected photo keeps no thumbnail
 *   faces.json    ->  entry dropped      an entry beside no servable image is
 *                                        what reconcile() exists to prevent
 *
 * Nothing here is specific to one run: it is idempotent (a second pass finds
 * nothing to do), it never touches a photo it cannot measure, and it prints the
 * list it acted on. `--dry-run` is the default; pass --apply to move anything.
 *
 *   node scripts/apply-clarity-gate.mjs                    # report only
 *   node scripts/apply-clarity-gate.mjs --viewport 1528x680
 *   node scripts/apply-clarity-gate.mjs --dpr 1.25          # the display density
 *   node scripts/apply-clarity-gate.mjs --apply            # move the files
 *
 * The viewport matters and has no safe default: it is the window the photos are
 * framed for, and the classifier's own default is 1528x680. Run this with the
 * same value the library was classified at, or the two disagree.
 *
 * --dpr is the display density, and it is not decoration: the ceiling is a
 * physical-pixel rule (CLARITY_MAX_UPSCALE) while the solver's scale counts CSS
 * pixels, so a pass run at the wrong density files photos that are soft on the
 * real screen. It defaults to REFERENCE_DPR, the density the library was judged
 * at. --viewport sets the window SHAPE, which changes the answer too: a wider
 * window needs more magnification, so a pass at 1528 wide and one at 1536 do not
 * drop the same set.
 */
import fs from 'node:fs'
import path from 'node:path'
import { USED, NO_USED, PREVIEWS, FACE_RECORD, STATE, isPhoto } from '../lib/paths.js'
import { readRecord, writeRecord } from '../lib/record.js'
import { solveSubjectCrop, coverScale, KEEPOUT, CLARITY_MAX_UPSCALE, REFERENCE_DPR, MAX_SCALE, cssClarityFor } from '../lib/geometry.js'

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback
}
const APPLY = args.includes('--apply')
const LIMIT = Number(opt('--limit', '25'))
// Comma-separated basenames, for acting on a set decided elsewhere (a probe, a
// review pass). Absent means "the whole library".
const ONLY = (opt('--only', '') || '').split(',').map((s) => s.trim()).filter(Boolean)
const [VW, VH] = opt('--viewport', '1528x680').split('x').map(Number)
const VIEWPORT = { width: VW, height: VH }
// The ceiling is physical, the solver counts CSS pixels, so the density divides
// out. Defaults to the density the library is classified for, which is the only
// density at which a photo's presence in `used/` was ever justified.
const DPR = Number(opt('--dpr', String(REFERENCE_DPR)))
const CLARITY = cssClarityFor(DPR)

const log = (...a) => console.log(...a)

/**
 * Whether this photo can fill the window without being enlarged past the limit.
 *
 * Deliberately the solver's own answer rather than a re-derivation: the number
 * that decides is the scale finally shipped, and the only way to be sure this
 * script and the pipeline agree is to ask the function they both use. `sCover`
 * comes back too, purely so the report can say WHICH of the two ways the photo
 * failed — too few pixels, or magnified to move a face out of the text.
 */
function measure(entry) {
  const face = entry.face || (Array.isArray(entry.faces) ? entry.faces[0] : null)
  if (!face || !entry.subject || !(entry.width > 0) || !(entry.height > 0)) return null
  const subject = {
    imgW: entry.width, imgH: entry.height,
    px0: entry.subject.px0, px1: entry.subject.px1,
    py0: entry.subject.py0, py1: entry.subject.py1,
    face,
  }
  const sCover = coverScale(entry.width, entry.height, VIEWPORT.width, VIEWPORT.height)
  const crop = solveSubjectCrop(subject, VIEWPORT, { maxScale: MAX_SCALE, keepout: KEEPOUT, clarity: CLARITY })
  // What it WOULD have been painted at, had clarity not refused it: the solver
  // stops at the refusal, so the report needs its own number for "how soft".
  const unclamped = solveSubjectCrop(subject, VIEWPORT, { maxScale: MAX_SCALE, keepout: KEEPOUT, clarity: 0 })
  return { sCover, crop, wouldBe: unclamped.ok ? unclamped.scale : sCover }
}

function main() {
  if (!fs.existsSync(USED)) {
    log(`no such folder: ${USED}`)
    process.exit(1)
  }
  const record = readRecord(FACE_RECORD)
  const all = fs.readdirSync(USED).filter(isPhoto).sort()
  const files = ONLY.length ? all.filter((f) => ONLY.includes(f)) : all
  if (ONLY.length) {
    const missing = ONLY.filter((f) => !all.includes(f))
    log(`--only: ${ONLY.length} requested, ${files.length} present in used/${missing.length ? `; not found: ${missing.join(', ')}` : ''}`)
  }

  log(`clarity gate: may not be painted above ${CLARITY.toFixed(3)}x CSS at density ${DPR} (1:1 physical)`)
  log(`viewport    : ${VIEWPORT.width}x${VIEWPORT.height}`)
  log(`mode        : ${APPLY ? 'APPLY — files will be moved' : 'dry run — nothing will be touched'}`)
  log(`record      : ${record.size} entries\n`)

  const kept = []
  const dropped = []
  const unmeasured = []

  for (const file of files) {
    const entry = record.get(file)
    if (!entry) { unmeasured.push({ file, why: 'no record entry' }); continue }
    const m = measure(entry)
    if (!m) { unmeasured.push({ file, why: 'incomplete record (no face or no subject)' }); continue }
    if (!m.crop.ok) {
      dropped.push({
        file, why: m.crop.reason,
        wouldBe: m.wouldBe, sCover: m.sCover,
        // Two different failures, and the report has to keep them apart: a source
        // without the pixels (`resolution`) versus a photo magnified to move a
        // face out of the text (`framing`).
        cause: m.sCover > CLARITY + 1e-6 ? 'resolution' : 'framing',
        w: entry.width, h: entry.height,
      })
    } else {
      kept.push({ file, scale: m.crop.scale })
    }
  }

  const byCause = { resolution: 0, framing: 0 }
  for (const d of dropped) byCause[d.cause]++

  log(`measured    : ${kept.length + dropped.length} of ${files.length}`)
  log(`  within the floor : ${kept.length}`)
  log(`  too soft         : ${dropped.length}`)
  log(`     source short of pixels : ${byCause.resolution}   (no framing could fix these)`)
  log(`     magnified for framing  : ${byCause.framing}   (sharp enough; the zoom was for the face)`)
  if (unmeasured.length) log(`  not measurable: ${unmeasured.length}  (left exactly as they are)`)

  if (dropped.length) {
    const buckets = [[CLARITY, 1.5], [1.5, 2], [2, 3], [3, 99]]
    log(`\nhow far above the ${CLARITY.toFixed(3)}x CSS ceiling they would have been painted:`)
    for (const [lo, hi] of buckets) {
      const n = dropped.filter((d) => d.wouldBe > lo + 1e-9 && d.wouldBe <= hi + 1e-9).length
      if (n) log(`  ${lo.toFixed(2)}x – ${hi === 99 ? '∞' : hi.toFixed(2) + 'x'}: ${n}`)
    }

    log(`\nworst ${Math.min(LIMIT, dropped.length)} by how soft they would have looked:`)
    log('  would be  cover  cause       source          file')
    for (const d of dropped.slice().sort((a, b) => b.wouldBe - a.wouldBe).slice(0, LIMIT)) {
      log(`  ${d.wouldBe.toFixed(3)}x   ${d.sCover.toFixed(3)}  ${d.cause.padEnd(10)}  ${String(d.w).padStart(5)}x${String(d.h).padEnd(5)}  ${d.file.slice(0, 42)}`)
    }

    if (APPLY) {
      // `--limit` bounds the ACTION, not just the table above. It is documented
      // as a cap on how much a pass touches, and it used to be spent entirely on
      // the `worst N` printout — so `--apply --limit 5` reported five rows and
      // then moved every dropped photo in the library. Worst-first, because that
      // is the order the report already argues in.
      const doomed = dropped.slice().sort((a, b) => b.wouldBe - a.wouldBe).slice(0, LIMIT)
      log(`\napplying to ${doomed.length} of ${dropped.length} dropped photo(s) — worst first, capped at --limit ${LIMIT}`)
      let moved = 0
      let previews = 0
      let failed = 0
      for (const d of doomed) {
        try {
          fs.renameSync(path.join(USED, d.file), path.join(NO_USED, d.file))
          moved++
        } catch (err) {
          failed++
          log(`  could not move ${d.file}: ${err.code || err.message}`)
          continue
        }
        try {
          const p = path.join(PREVIEWS, d.file)
          if (fs.existsSync(p)) { fs.unlinkSync(p); previews++ }
        } catch (err) { /* a locked thumbnail must not abort the pass */ }
        record.delete(d.file)
      }
      writeRecord(FACE_RECORD, record)
      log(`moved to no_used/: ${moved}   thumbnails removed: ${previews}   failed: ${failed}`)
      log(`record entries now: ${record.size}`)
      log('the plugin serves from used/, so these stop being wallpapers immediately')
      if (doomed.length < dropped.length) log(`\n${dropped.length - doomed.length} more are still over the ceiling; re-run to continue (nothing was moved twice).`)
    } else {
      const out = path.join(STATE, 'clarity-gate-dry-run.json')
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.writeFileSync(out, JSON.stringify({
        generatedAt: new Date().toISOString(),
        viewport: VIEWPORT, clarity: CLARITY, clarityPhysical: 1, dpr: DPR,
        measured: kept.length + dropped.length, kept: kept.length, dropped: dropped.length,
        unmeasured,
        // Sorted by how soft they would have looked, which is `wouldBe` — there is
        // no `upscale` field on these rows, so sorting on it left the list in
        // directory order and the worst offender was not the first line.
        items: dropped.slice().sort((a, b) => b.wouldBe - a.wouldBe),
      }, null, 2), 'utf8')
      log(`\nnothing was moved. full list: ${path.relative(process.cwd(), out)}`)
      log('re-run with --apply to file them into no_used/')
    }
  } else {
    log('\nnothing to do: every filed photo already meets the clarity ceiling')
  }
}

main()
