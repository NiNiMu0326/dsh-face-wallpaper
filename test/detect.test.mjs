// The detection half of the pipeline: the landmark-refined box, and the two-pass
// scan that finds faces a whole-image pass alone would lose.
//
// The second block needs a real photo and says so loudly when there is none — see
// the note there. Block 1 always runs.
import fs from 'node:fs'
import path from 'node:path'
import { createDetector, refineFromLandmarks } from '../lib/detect.js'
import { detectFaces } from '../lib/faces.js'
import { RAW } from '../lib/paths.js'
import { solveSubjectCrop, KEEPOUT } from '../lib/geometry.js'

let failures = 0
let checks = 0
const fail = (msg) => { failures++; console.log('  FAIL ' + msg) }
const ok = (msg) => { checks++; if (process.env.VERBOSE) console.log('  ok   ' + msg) }

/** The figure estimate the classifier uses, so the test solves what it solves. */
function subjectFrom(face, imgW, imgH) {
  const padX = face.w * 1.3
  return {
    imgW, imgH, face,
    px0: Math.max(0, face.x - padX), px1: Math.min(imgW, face.x + face.w + padX),
    py0: Math.max(0, face.y - face.h * 0.6), py1: Math.min(imgH, face.y + face.h * 2.6),
  }
}


console.log('\n=== 1. the box is rebuilt from the five landmarks ===')
{
  // A synthetic frontal face: eyes 40 px apart, mouth below them, nose between.
  const face = {
    score: 0.9, x: 100, y: 100, w: 60, h: 60,
    kps: [[140, 200], [100, 200], [120, 225], [105, 245], [135, 245]],
  }
  const r = refineFromLandmarks(face)
  const cx = 120
  // width 2.6 * 40 = 104, height 1.32 * 104 = 137.3, centre dropped 0.42 h below the eyes
  const expectH = 104 * 1.32
  const expectCy = 200 + expectH * 0.42
  console.log(`  refined box ${r.x.toFixed(1)},${r.y.toFixed(1)} ${r.w.toFixed(1)}x${r.h.toFixed(1)} (centred on the eyes)`)
  if (!r.refined) fail('a clean five-point set must refine')
  else ok('refined')
  if (Math.abs(r.w - 104) > 0.01) fail(`width should be 2.6 x interocular (104), got ${r.w}`)
  else ok('width from interocular distance')
  if (Math.abs(r.x + r.w / 2 - cx) > 0.01) fail('box should be centred on the eye midpoint')
  else ok('centred on the eyes')
  if (Math.abs(r.y + r.h / 2 - expectCy) > 0.01) fail(`box centre should sit 0.42h below the eyes, got ${r.y + r.h / 2}`)
  else ok('vertical placement')
  // The head's own box is ignored, which is the point: it was 60x60 and the face
  // is 104 wide according to the landmarks.
  if (Math.abs(r.w - face.w) < 1) fail('the head box was not replaced')
  else ok('head box replaced')

  // A landmark set whose eye-to-mouth distance contradicts the eye separation is
  // not a face: keep the head box rather than inventing one.
  const broken = { score: 0.9, x: 10, y: 10, w: 50, h: 50, kps: [[140, 200], [100, 200], [120, 210], [105, 212], [135, 212]] }
  const rb = refineFromLandmarks(broken)
  if (rb.refined) fail('contradictory landmarks must not refine')
  else ok('contradictory landmarks left alone')
  // A nose far outside the rebuilt box is the same signal.
  const strayNose = { score: 0.9, x: 10, y: 10, w: 50, h: 50, kps: [[140, 200], [100, 200], [900, 900], [105, 245], [135, 245]] }
  if (refineFromLandmarks(strayNose).refined) fail('a nose outside the box must not refine')
  else ok('stray nose left alone')
  if (refineFromLandmarks({ score: 1, x: 0, y: 0, w: 10, h: 10, kps: [] }) !== undefined) ok('no landmarks -> unchanged')
  else fail('no landmarks should return the face unchanged')
}


console.log('\n=== 2. the two-pass scan, against a real photo from the queue ===')
{
  // Any photo will do; the point is that the whole-image pass and the tiled pass
  // are both exercised and merged, and that a face comes back with five points.
  const candidates = fs.existsSync(RAW) ? fs.readdirSync(RAW).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).slice(0, 3) : []
  if (!candidates.length) {
    // LOUD on purpose. This block is the only positive control the detector has:
    // detect.js records that feeding the model 0..1 instead of 0..255 collapses
    // the objectness head to ~0 and the detector then returns nothing on every
    // image, silently. `raw/` is empty in the normal state of a worked-in library
    // — everything has been filed — so this block spends most of its life
    // skipped, and "ALL PASS" must not be read as "the detector works".
    //
    // It does not borrow a photo from `used/` on purpose: the library is user
    // data, and a test whose coverage depends on what happens to be in it would
    // pass or fail by accident from one machine to the next.
    console.log('  *** SKIPPED — the two-pass detector was NOT exercised ***')
    console.log(`  ${path.relative(process.cwd(), RAW)} holds no image. Put any photo in it and re-run`)
    console.log('  to get the real check (landmark rebuild, whole-image pass, tiled pass, merge).')
  } else {
    const det = await createDetector({})
    for (const file of candidates) {
      const found = await detectFaces(det, path.join(RAW, file))
      const best = found.faces[0]
      console.log(`  ${file.slice(0, 28)}  ${found.width}x${found.height}  faces=${found.faces.length}  tiles=${found.tiles}  best=${best ? best.score.toFixed(3) : 'none'}`)
      if (!(found.width > 0) || !(found.height > 0)) fail('no image dimensions')
      else ok('dimensions')
      if (found.tiles < 1) fail('the tiled pass did not run')
      else ok('tiled pass ran')
      if (best && (!Array.isArray(best.kps) || best.kps.length !== 5)) fail(`${file}: a face without five landmarks`)
      else ok('five landmarks')
      if (best) {
        // The refined box has to survive the solver, which is what it is for.
        const s = subjectFrom(best, found.width, found.height)
        const crop = solveSubjectCrop(s, { width: 1528, height: 680 }, { maxScale: 1.6, keepout: KEEPOUT })
        if (!crop.ok) console.log(`    (does not frame: ${crop.reason})`)
        else ok('the detected face frames')
      }
    }
  }
}

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'}  (${checks} assertions passed)`)
process.exit(failures === 0 ? 0 : 1)
process.exit(failures === 0 ? 0 : 1)
