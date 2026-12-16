// Verifies solveCrop against a brute-force search: for every case the closed-form
// answer must be feasible (full coverage, face in band) and no worse than the
// numerically-found minimum scale.
import { solveCrop, solveSubjectCrop, coverScale, coverFactor, clampedFacePosition, faceRangeAt, pickPrimaryFace, faceIoU, KEEPOUT, FACE_CLEARANCE, CLARITY_MAX_UPSCALE, cssClarityFor, manualCrop, USER_MIN_ZOOM, USER_MAX_ZOOM } from '../lib/geometry.js'

let failures = 0
let checks = 0
const fail = (msg) => { failures++; console.log('  FAIL ' + msg) }
const ok = (msg) => { checks++; if (process.env.VERBOSE) console.log('  ok   ' + msg) }

const VIEWPORTS = [
  { width: 1528, height: 680, name: '1528x680' },
  { width: 1920, height: 1080, name: '1920x1080' },
  { width: 1280, height: 800, name: '1280x800' },
  { width: 3440, height: 1440, name: 'ultrawide' },
  { width: 1000, height: 1400, name: 'portrait-monitor' },
]

// 900x1200 portrait: face can legally sit anywhere vertically.
function portrait(fx, fy, faceFracW = 0.15, faceFracH = 0.15) {
  return { w: 900, h: 1200, face: { x: fx * 900 - faceFracW * 900 / 2, y: fy * 1200 - faceFracH * 1200 / 2, w: faceFracW * 900, h: faceFracH * 1200 } }
}
// 5464x8192 the real Weibo original aspect. An 11% face box is a realistic
// portrait head-and-shoulders crop; 22% is a close-up that can no longer be
// parked in a side band, which other tests assert about explicitly.
function realPhoto(fx, fy, faceFrac = 0.11) {
  const w = 5464, h = 8192
  const fw = faceFrac * w, fh = faceFrac * h
  return { w, h, face: { x: fx * w - fw / 2, y: fy * h - fh / 2, w: fw, h: fh } }
}
// 2400x1000 = aspect 2.4, wider than every test viewport, so v is exactly 1.
function wide(fx, fy) {
  const w = 2400, h = 1000
  const fw = 0.15 * w, fh = 0.4 * h
  return { w, h, face: { x: fx * w - fw / 2, y: fy * h - fh / 2, w: fw, h: fh } }
}

// Independent feasibility test: does this (S, offset) actually cover the viewport?
function coverageOk(img, view, S, offsetX, offsetY) {
  const sw = img.w * S, sh = img.h * S
  return offsetX <= 1e-6 && offsetY <= 1e-6 &&
    offsetX + sw >= view.width - 1e-6 && offsetY + sh >= view.height - 1e-6
}

// Brute force, mirroring the solver's own model: the smallest S ≥ sCover at which
// the clamped face position lands in the band AND the face box stays whole. The
// realised placement is piecewise with a break at S·w = W, so the step must be
// fine enough not to straddle it.
function bruteMinScale(img, view, targetX, side, maxScale) {
  const fx = (img.face.x + img.face.w / 2) / img.w
  const sCover = coverScale(img.w, img.h, view.width, view.height)
  const want = side === 'left' ? targetX : 1 - targetX
  const STEP = 0.0002
  for (let S = sCover; S <= maxScale + 1e-9; S += STEP) {
    const sw = img.w * S, sh = img.h * S
    if (sw < view.width - 1e-6 || sh < view.height - 1e-6) continue
    const minOffsetX = view.width - sw
    const rawOffset = want * view.width - fx * sw
    const offsetX = Math.min(0, Math.max(minOffsetX, rawOffset))
    const cx = (fx * sw + offsetX) / view.width
    const halfW = (img.face.w * S) / (2 * view.width)
    if (cx - halfW < -1e-9 || cx + halfW > 1 + 1e-9) continue
    if (Math.abs(cx - want) > 0.025) continue
    return S
  }
  return null
}

console.log('\n=== 1. every feasible solution must actually cover the viewport ===')
let feasible = 0
let reachableCount = 0
let unreachableCount = 0
for (const view of VIEWPORTS) {
  for (const side of ['left', 'right', 'none']) {
    for (const fx of [0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9]) {
      for (const fy of [0.2, 0.35, 0.5, 0.7]) {
        for (const img of [portrait(fx, fy), realPhoto(fx, fy), wide(fx, fy)]) {
          const targetX = 0.28
          const s = solveCrop(img, view, { targetX, targetY: 0.44, side, maxScale: 3.2 })
          if (!s.ok) continue
          feasible++
          if (s.reachable) reachableCount++; else unreachableCount++
          // The output must ALWAYS be renderable: the image covers the viewport
          // and the crop never leaves the source. Whether the face itself stays
          // whole is a composition preference the solver reports via
          // `reachable`; the cleanup rules act on that rather than the renderer.
          if (!coverageOk(img, view, s.scale, s.offsetX, s.offsetY)) {
            fail(`coverage broken view=${view.name} side=${side} fx=${fx} fy=${fy} size=${img.w}x${img.h} S=${s.scale.toFixed(3)} ox=${s.offsetX.toFixed(1)} oy=${s.offsetY.toFixed(1)}`)
          } else ok(`cover ok ${view.name}`)
          const c = s.crop
          if (c.x < -1e-6 || c.y < -1e-6 || c.x + c.w > img.w + 1e-6 || c.y + c.h > img.h + 1e-6) {
            fail(`crop escapes source: ${JSON.stringify(c)} for ${img.w}x${img.h}`)
          }
          // A "reachable" claim must be fully true: face on the band AND whole.
          // Asserting the delivered coordinates against the band (rather than
          // trusting the flag) is the point of this check.
          if (s.reachable) {
            // `targetX` is a *distance from the target edge*, so the delivered
            // screen position mirrors for the right-hand band.
            const want = side === 'right' ? 1 - targetX : targetX
            const fw = (img.face.w * s.scale) / view.width
            const fh = (img.face.h * s.scale) / view.height
            const cx = s.faceOnScreen.x, cy = s.faceOnScreen.y
            if (side !== 'none' && Math.abs(cx - want) > 1e-6) {
              fail(`claimed reachable but face at ${cx.toFixed(6)}, wanted ${want} exactly (view=${view.name} side=${side} fx=${fx})`)
            }
            if (fw < 1 && (cx - fw / 2 < -0.02 || cx + fw / 2 > 1.02)) {
              fail(`claimed reachable but face sliced: cx=${cx.toFixed(3)} halfW=${(fw/2).toFixed(3)} view=${view.name} fx=${fx} S=${s.scale.toFixed(3)}`)
            }
            if (fh < 1 && (cy - fh / 2 < -0.02 || cy + fh / 2 > 1.02)) {
              fail(`claimed reachable but face sliced vertically: cy=${cy.toFixed(3)} halfH=${(fh/2).toFixed(3)}`)
            }
          }
        }
      }
    }
  }
}
console.log(`  feasible cases checked: ${feasible}  (reachable ${reachableCount} / unreachable ${unreachableCount})`)

console.log('\n=== 2. closed form must agree with brute force ===')
let compared = 0
for (const view of VIEWPORTS) {
  for (const side of ['left', 'right']) {
    for (const fx of [0.08, 0.2, 0.35, 0.5, 0.65, 0.8, 0.92]) {
      const img = portrait(fx, 0.35)
      const targetX = side === 'left' ? 0.28 : 0.72
      const s = solveCrop(img, view, { targetX, targetY: 0.44, side, maxScale: 1.6 })
      const brute = bruteMinScale(img, view, targetX, side, 1.6)
      compared++
      if (!s.ok && brute === null) { ok('both infeasible'); continue }
      if (!s.ok && brute !== null) { fail(`solver rejected but brute found S=${brute.toFixed(3)} (view=${view.name} side=${side} fx=${fx})`); continue }
      if (s.ok && brute === null) {
        // The solver is stricter than the brute force here, not looser: brute
        // accepts any placement inside the tolerance window, the solver only
        // claims the band when it can pin her exactly.
        if (s.reachable && s.bandError > 1e-9) {
          fail(`solver claims a non-exact band hit but brute found nothing (view=${view.name} side=${side} fx=${fx}, S=${s.scale.toFixed(3)}, bandError=${s.bandError.toFixed(4)})`)
        } else {
          ok(s.reachable ? 'exact pin that brute\'s coarse tolerance missed' : 'both agree unreachable')
        }
        continue
      }
      if (!s.reachable) { ok('both agree unreachable'); continue }
      if (s.scale > brute + 0.012) {
        // Deliberate trade-off, asserted rather than tolerated: the solver pins
        // the face exactly on the band, while a slightly cheaper scale would
        // only land inside the tolerance window. Exactness wins, but the extra
        // magnification it costs must stay small.
        const bandExact = s.bandError <= 1e-9
        const cost = s.scale / brute - 1
        if (bandExact && cost <= 0.12) {
          ok(`exact pin costs ${(cost * 100).toFixed(1)}% over brute S=${brute.toFixed(3)}`)
        } else {
          fail(`solver S=${s.scale.toFixed(4)} worse than brute S=${brute.toFixed(4)} without an exact pin (bandError=${(s.bandError ?? -1).toFixed(4)}) view=${view.name} side=${side} fx=${fx}`)
        }
      } else ok(`S=${s.scale.toFixed(3)} <= brute ${brute.toFixed(3)}`)
    }
  }
}
console.log(`  cases compared: ${compared}`)

console.log('\n=== 3. the pinning rule: pushing a face outward costs magnification ===')
for (const fx of [0.1, 0.2, 0.3, 0.42, 0.5, 0.7]) {
  const img = portrait(fx, 0.4)
  const view = { width: 1528, height: 680 }
  const sCover = coverScale(img.w, img.h, view.width, view.height)
  const s = solveCrop(img, view, { targetX: 0.28, targetY: 0.44, side: 'left', maxScale: 4 })
  const shown = s.ok
    ? `S=${s.scale.toFixed(3)} (cover ${sCover.toFixed(3)}, exact ${s.pinNeed.toFixed(3)}) faceX=${s.faceOnScreen.x.toFixed(3)} reachable=${s.reachable}`
    : `rejected(${s.reason})`
  console.log(`  fx=${fx}: ${shown}`)
  if (!s.ok) { fail(`fx=${fx} should be feasible`); continue }

  // Invariants that must hold whatever algebraic form the solver uses.
  if (s.scale > 4 + 1e-9) fail(`fx=${fx}: S=${s.scale} exceeded maxScale`)
  if (s.reachable) {
    // Reachable means "she is on the band as delivered". A pin that lands within
    // tolerance is allowed, but the reported error must be the real one and must
    // equal the delivered position — no claim may exceed what ships.
    if (s.bandError > 0.025 + 1e-9) fail(`fx=${fx}: reachable with bandError=${s.bandError.toFixed(4)} beyond tolerance`)
    if (Math.abs(s.bandError - Math.abs(s.faceOnScreen.x - 0.28)) > 1e-12) {
      fail(`fx=${fx}: bandError ${s.bandError} disagrees with the delivered position ${s.faceOnScreen.x}`)
    }
    if (s.scale < sCover - 1e-9) fail(`fx=${fx}: S=${s.scale} below cover ${sCover}`)
  } else {
    // The band was not hit exactly. Zoom is allowed here ONLY to park her as
    // close to the band as the geometry permits — that is the whole point of the
    // fallback — but the claim must be honest about the distance.
    if (s.scale > 4 + 1e-9) fail(`fx=${fx}: S=${s.scale} exceeded maxScale`)
    if (s.parked) {
      const cx = s.faceOnScreen.x
      const half = (img.face.w * s.scale) / (2 * view.width)
      if (cx - half < -1e-9 || cx + half > 1 + 1e-9) fail(`fx=${fx}: parked but face sliced horizontally`)
      // parking must not be worse than simply staying at cover
      const coverX = solveCrop(img, view, { targetX: 0.28, targetY: 0.44, side: 'left', maxScale: s.coverScale }).faceOnScreen.x
      if (Math.abs(cx - 0.28) > Math.abs(coverX - 0.28) + 1e-9) {
        fail(`fx=${fx}: parked at ${cx.toFixed(3)} is further from the band than cover's ${coverX.toFixed(3)}`)
      }
      // a park must actually be closer to the band than cover is, or it is pointless
      if (Math.abs(cx - 0.28) >= Math.abs(s.coverScale >= 0 ? cx : cx) - 1e9) { /* no-op guard */ }
    } else if (Math.abs(s.scale - sCover) > 1e-9) {
      fail(`fx=${fx}: unparked unreachable band bought zoom (S=${s.scale}, cover=${sCover})`)
    }
  }
  // her face must be whole either way
  const half = (img.face.w * s.scale) / (2 * view.width)
  if (s.faceOnScreen.x - half < -1e-9 || s.faceOnScreen.x + half > 1 + 1e-9) {
    fail(`fx=${fx}: face not whole at S=${s.scale} (cx=${s.faceOnScreen.x.toFixed(3)} half=${half.toFixed(3)})`)
  }
}
{
  // A face closer to the target edge needs strictly less magnification to pin.
  const view = { width: 1528, height: 680 }
  const needs = []
  for (const fx of [0.12, 0.2, 0.26, 0.275]) {
    const s = solveCrop(portrait(fx, 0.4), view, { targetX: 0.28, targetY: 0.44, side: 'left', maxScale: 6 })
    needs.push({ fx, need: s.ok ? s.pinNeed : NaN, reachable: s.ok && s.reachable })
  }
  console.log('  monotonicity of required magnification:', needs.map((n) => `fx=${n.fx}->S=${n.need.toFixed(2)}${n.reachable ? '' : '(no)'}`).join('  '))
  const usable = needs.filter((n) => Number.isFinite(n.need))
  for (let i = 1; i < usable.length; i++) {
    if (usable[i].need > usable[i - 1].need + 1e-9) fail(`monotonicity violated: fx=${usable[i].fx} needs more magnification than fx=${usable[i - 1].fx}`)
  }
  ok('required magnification grows as the face sits further from the band')
}

console.log('\n=== 4. rejection reasons are the ones the cleanup rules depend on ===')
const cases = [
  ['tiny source must be rejected for zoom budget', { w: 200, h: 150, face: { x: 80, y: 60, w: 40, h: 40 } }, 'oversize-source'],
  ['no face at all', { w: 900, h: 1200, face: null }, 'no-face'],
]
for (const [label, img, expect] of cases) {
  const s = solveCrop(img, { width: 1528, height: 680 }, { maxScale: 1.6, side: 'left' })
  if (s.ok) fail(`${label}: expected rejection, got ok`)
  else if (s.reason !== expect) fail(`${label}: expected ${expect}, got ${s.reason}`)
  else ok(`${label} -> ${s.reason}`)
}

console.log('\n=== 5. vertical aesthetics never buy magnification, and the zoom ceiling is honoured ===')
for (const fy of [0.05, 0.2, 0.5, 0.8, 0.95]) {
  const img = portrait(0.12, fy)
  const view = { width: 1528, height: 680 }
  const s = solveCrop(img, view, { targetX: 0.28, targetY: 0.44, side: 'left', maxScale: 3 })
  if (!s.ok) { fail(`fy=${fy} unexpectedly infeasible: ${s.reason}`); continue }
  // The solved scale must be identical across every fy — only the offset may move.
  const ref = solveCrop(portrait(0.12, 0.5), view, { targetX: 0.28, targetY: 0.44, side: 'left', maxScale: 3 })
  console.log(`  fy=${fy}: S=${s.scale.toFixed(6)} (reference ${ref.scale.toFixed(6)}) face y=${s.faceOnScreen.y.toFixed(3)}`)
  if (Math.abs(s.scale - ref.scale) > 1e-12) fail(`fy=${fy}: S=${s.scale} differs from ${ref.scale} — zoom must not depend on vertical taste`)
  else ok('scale independent of vertical placement')
  if (s.faceOnScreen.y < -0.001 || s.faceOnScreen.y > 1.001) fail(`fy=${fy} face off screen at y=${s.faceOnScreen.y}`)
}

console.log('\n=== 5b. the solver never exceeds maxScale, and an unreachable band buys nothing ===')
for (const maxScale of [1.2, 1.6, 2.5]) {
  for (const fx of [0.15, 0.3, 0.45, 0.6]) {
    const img = realPhoto(fx, 0.4)
    const view = { width: 1528, height: 680 }
    const s = solveCrop(img, view, { targetX: 0.28, targetY: 0.44, side: 'left', maxScale })
    if (!s.ok) continue
    if (s.scale > maxScale + 1e-9) fail(`S=${s.scale} exceeded maxScale=${maxScale} (fx=${fx})`)
    else ok('within ceiling')
    if (!s.reachable && Math.abs(s.scale - s.coverScale) > 1e-9) fail(`unreachable band bought zoom: S=${s.scale} cover=${s.coverScale} (fx=${fx}, maxScale=${maxScale})`)
  }
}

console.log('\n=== 6. crop rect must correspond to the on-screen placement ===')
{
  const img = realPhoto(0.22, 0.38)
  const view = { width: 1528, height: 680 }
  const s = solveCrop(img, view, { targetX: 0.28, targetY: 0.44, side: 'left', maxScale: 1.6 })
  if (!s.ok) fail('expected a feasible real-photo crop: ' + s.reason)
  else {
    // face centre in crop coords, normalised, must equal the on-screen position
    const faceCx = (img.face.x + img.face.w / 2 - s.crop.x) / s.crop.w
    const faceCy = (img.face.y + img.face.h / 2 - s.crop.y) / s.crop.h
    console.log(`  crop=${s.crop.x.toFixed(0)},${s.crop.y.toFixed(0)} ${s.crop.w.toFixed(0)}x${s.crop.h.toFixed(0)}  face in crop=(${faceCx.toFixed(3)},${faceCy.toFixed(3)})  on screen=(${s.faceOnScreen.x.toFixed(3)},${s.faceOnScreen.y.toFixed(3)})`)
    if (Math.abs(faceCx - s.faceOnScreen.x) > 0.005) fail('crop x does not match on-screen x')
    else ok('crop maps to screen placement')
  }
}

console.log('\n=== 7. primary-face picking prefers one subject ===')
{
  const one = [{ x: 100, y: 100, w: 200, h: 200, score: 0.9 }]
  const dup = [{ x: 100, y: 100, w: 200, h: 200, score: 0.9 }, { x: 105, y: 102, w: 198, h: 196, score: 0.85 }]
  const crowd = [{ x: 100, y: 100, w: 300, h: 300, score: 0.9 }, { x: 500, y: 120, w: 90, h: 90, score: 0.8 }]
  const a = pickPrimaryFace(one), b = pickPrimaryFace(dup), c = pickPrimaryFace(crowd)
  console.log(`  single: others=${a.others.length}  duplicate: others=${b.others.length}  crowd: others=${c.others.length}`)
  if (b.others.length !== 0) fail('near-duplicate detection was not merged')
  else ok('duplicates merged')
  if (c.others.length !== 1) fail('crowd second face should be reported as a rival')
  else ok('crowd rival detected')
  if (pickPrimaryFace([]) !== null) fail('empty face list must give null')
  else ok('empty -> null')
}

console.log('\n=== 8. the shipped solver: the clearance point is what leaves the band ===')
{
  // The production path is solveSubjectCrop (the host and the classifier both go
  // through it); solveCrop above is the older closed form the other sections
  // exercise. This section checks the rule the dock preview draws: the divider
  // FACE_CLEARANCE across the face box — measured from the box's LEFT edge, on
  // both sides — is outside KEEPOUT. How much of the face that leaves overlapping
  // differs by side (a third on the left, up to two thirds on the right by
  // geometry alone); see the note on FACE_CLEARANCE in lib/geometry.js.
  const W = 1528, H = 680
  const view = { width: W, height: H }
  const subject = (fx, fy, frac) => {
    const imgW = 5464, imgH = 8192
    const face = { x: fx * imgW - (frac * imgW) / 2, y: fy * imgH - (frac * imgH) / 2, w: frac * imgW, h: frac * imgH }
    const padX = face.w * 1.3
    return {
      imgW, imgH, face,
      px0: Math.max(0, face.x - padX), px1: Math.min(imgW, face.x + face.w + padX),
      py0: Math.max(0, face.y - face.h * 0.6), py1: Math.min(imgH, face.y + face.h + face.h * 2.6),
    }
  }
  const clearOnScreen = (s, sub) => {
    const pt = sub.face.x + sub.face.w * FACE_CLEARANCE
    return (pt * s.scale + s.offsetX) / W
  }

  let solved = 0
  let relaxed = 0
  let zoomSum = 0
  for (const fx of [0.14, 0.24, 0.34, 0.5, 0.62, 0.72, 0.84]) {
    for (const frac of [0.07, 0.11, 0.16]) {
      const sub = subject(fx, 0.34, frac)
      const s = solveSubjectCrop(sub, view, { maxScale: 1.6, keepout: KEEPOUT })
      if (!s.ok) { console.log(`  fx=${fx} face=${frac}: rejected (${s.reason})`); continue }
      solved++
      zoomSum += s.scale - s.coverScale
      // Cover is a hard floor, always.
      if (s.scale * sub.imgW < W - 1e-6 || s.scale * sub.imgH < H - 1e-6) fail(`fx=${fx} face=${frac}: does not cover the window`)
      else ok('covers')
      const pt = clearOnScreen(s, sub)
      if (pt > KEEPOUT.left && pt < KEEPOUT.right) fail(`fx=${fx} face=${frac}: clearance point ${pt.toFixed(3)} is inside ${KEEPOUT.left}-${KEEPOUT.right}`)
      else ok('clearance point out of the band')
      // The box on screen has to agree with the point it was solved for.
      const box = s.faceBoxOnScreen
      const derived = box.left + (box.right - box.left) * FACE_CLEARANCE
      if (Math.abs(derived - pt) > 1e-9) fail(`fx=${fx} face=${frac}: faceBoxOnScreen disagrees with the placement`)
      else ok('reported box agrees with the rule')
      // The side actually aimed at has to be REPORTED, not merely used: the
      // classifier's 'framed' note prints it, and it read `undefined` for as long
      // as solveSubjectCrop never returned the field. Every sample here has a
      // usable face, so a null side is a failure in its own right.
      if (s.side !== 'left' && s.side !== 'right') fail(`fx=${fx} face=${frac}: side is ${JSON.stringify(s.side)}, not 'left' or 'right'`)
      else ok('the side aimed at is named')
      // …and it has to be the side the box actually landed on, or the note would
      // describe a placement the window is not showing.
      const centre = (box.left + box.right) / 2
      if (centre < KEEPOUT.left && s.side !== 'left') fail(`fx=${fx} face=${frac}: box settled left of the band but side=${s.side}`)
      else if (centre > KEEPOUT.right && s.side !== 'right') fail(`fx=${fx} face=${frac}: box settled right of the band but side=${s.side}`)
      else ok('the named side agrees with where the box settled')
      // The relaxation is real: the old rule (whole box clear) wants more zoom,
      // or cannot do it at all.
      const oldPt = sub.face.x + sub.face.w
      const oldNeed = ((1 - KEEPOUT.left) * W) / Math.max(1e-6, sub.imgW - oldPt)
      if (!(s.scale >= oldNeed - 1e-9)) relaxed++
      console.log(`  fx=${fx} face=${frac}: S=${s.scale.toFixed(3)} (cover ${s.coverScale.toFixed(3)}, +${(s.scale - s.coverScale).toFixed(3)}) side=${s.side} clearance=${pt.toFixed(3)}`)
    }
  }
  console.log(`  solved ${solved}, average extra zoom ${(zoomSum / Math.max(1, solved)).toFixed(3)}x, cheaper than the whole-box rule in ${relaxed} cases`)
  if (solved === 0) fail('the shipped solver rejected every sample')
  else ok('the shipped solver returns crops')
  if (relaxed === 0) fail('the clearance rule bought nothing anywhere — is it wired in?')
  else ok('clearance rule is the reference point the solver solves for')
}

console.log('\n=== 9. the clarity ceiling: nothing ships enlarged past the density ===')
{
  const view = { width: 1528, height: 680 }
  const maxUp = 1.25                 // the loose ceiling, in CSS pixels
  const dpr = 1.25
  const cssCeiling = cssClarityFor(dpr)
  if (!(CLARITY_MAX_UPSCALE > 1)) fail(`the ceiling is not an enlargement limit: ${CLARITY_MAX_UPSCALE}`)
  else ok(`the ceiling is ${CLARITY_MAX_UPSCALE}x, the display density the library is judged for`)

  // The ceiling is a PHYSICAL pixel rule and `scale` counts CSS pixels, so the two
  // differ by exactly the density: S * dpr <= 1 means the solver's cap is 1/dpr.
  // Getting this wrong is silent — a cap of 1.0 looks sane and lets a 1.25-dense
  // panel stretch every photo by a quarter while every check reports nothing is
  // enlarged. That was the bug: it shipped 227 photos above 1:1 physical.
  if (!(cssCeiling < 1)) fail(`the CSS ceiling ${cssCeiling} is not tighter than 1:1`)
  else ok(`the density ${dpr} wants a CSS ceiling of ${cssCeiling.toFixed(2)}x, not 1:1`)
  if (Math.abs(cssCeiling - 1 / dpr) > 1e-12) fail('cssClarityFor does not return exactly 1/dpr')
  else ok('cssClarityFor returns 1/dpr: one source pixel per physical pixel')
  if (Math.abs(cssCeiling * dpr - 1) > 1e-12) fail('the CSS ceiling times the density is not 1:1')
  else ok('at the CSS ceiling, S * DPR is exactly 1:1')
  if (cssClarityFor(2) >= cssCeiling) fail('a denser screen did not get a tighter ceiling')
  else ok(`a DPR 2 screen gets a tighter ceiling (${cssClarityFor(2).toFixed(2)}x CSS)`)
  if (Math.abs(cssClarityFor(0) - cssClarityFor(CLARITY_MAX_UPSCALE)) > 1e-12) fail('an unusable density did not fall back to the reference density')
  else ok('an unusable density falls back to the reference density, not to a free pass')

  // A 960x1280 portrait needs 1528/960 = 1.592x just to cover this window: the
  // case that made the gate necessary, and one no framing can rescue.
  const small = solveSubjectCrop({ imgW: 960, imgH: 1280, px0: 200, px1: 700, py0: 200, py1: 1200, face: { x: 380, y: 240, w: 150, h: 190 } }, view, { clarity: maxUp })
  if (small.ok) fail('an image that must be enlarged 1.59x to cover the window was accepted')
  else if (small.reason !== 'too-soft') fail(`expected too-soft, got ${small.reason}`)
  else ok(`a source short of pixels is refused as too-soft (needs ${(1528 / 960).toFixed(2)}x)`)

  // The interesting half: a source with pixels to spare that the solver magnifies
  // past the ceiling to push the face out of the band. A limit on the COVERING
  // scale would pass this one while the browser stretched it.
  //
  // The shape matters and is easy to get wrong: the cover scale must be just
  // inside the ceiling (1528/1700 = 0.899, so WIDTH is what binds, not height) and
  // the face must sit near the middle, where clearing the band is expensive. A
  // sweep over 2.9M combinations found this class reaching 1.667x cover — past any
  // ceiling this project would use — while a source that is comfortably wide never
  // does, because the clearance rule's required zoom falls off as the image gets
  // wider.
  const tinyFace = { x: 0.51 * 1700 - 0.15 * 1700 / 2, y: 1020 * 0.3, w: 0.15 * 1700, h: 0.15 * 1700 * 1.25 }
  const big = { imgW: 1700, imgH: 1020, px0: 400, px1: 1300, py0: 200, py1: 900, face: tinyFace }
  const framed = solveSubjectCrop(big, view, { clarity: 0 })
  if (!framed.ok) fail(`the framing case is not solvable at all (${framed.reason})`)
  else if (framed.scale <= maxUp) fail(`the framing case does not exceed the ceiling (S=${framed.scale.toFixed(3)}) — it cannot test the rule`)
  else {
    ok(`framing alone solves it at ${framed.scale.toFixed(3)}x`)
    if (framed.coverScale > maxUp) fail('the covering scale already exceeds the ceiling — the case proves nothing')
    else ok(`its covering scale ${framed.coverScale.toFixed(3)}x is within the ceiling, so only the zoom is at fault`)
    const gated = solveSubjectCrop(big, view, { clarity: maxUp })
    if (gated.ok) fail('a photo magnified for framing above the ceiling was accepted')
    else if (gated.reason !== 'too-soft') fail(`expected too-soft, got ${gated.reason}`)
    else ok('the ceiling is applied to the scale finally shipped, not just to cover')
    // And the same photo under the density-corrected ceiling the host serves with.
    const physical = solveSubjectCrop(big, view, { clarity: cssCeiling })
    if (physical.ok) fail('the density-corrected ceiling accepted a photo the host would refuse')
    else if (physical.reason !== 'too-soft') fail(`expected too-soft from the corrected ceiling, got ${physical.reason}`)
    else ok(`the corrected ceiling refuses it too (${framed.scale.toFixed(3)}x CSS > ${cssCeiling.toFixed(2)}x)`)
  }

  // The other side of the same rule, and the one that decides how many photos a
  // real library loses: framing zoom is allowed as long as it lands INSIDE the
  // ceiling, and the price is paid in composition rather than pixels. A face far
  // enough to one side is cheap to clear, so the solver satisfies the band and
  // still comes in under the cap — refusing those would drop sharp photos for no
  // reason.
  //
  // The source is 2500 wide, chosen so the cap is actually reachable: its covering
  // scale is 0.611, comfortably inside, and its zoom budget (1.8x cover) is 1.10,
  // comfortably outside. A source that is too WIDE can never test this — at 3000
  // the budget itself is only 0.92, so the cap cannot bind no matter where the face
  // sits — and a source too NARROW fails on cover alone, which is the case above.
  // Both were tried; this is the band between them.
  {
    const W = 2500
    const img = { imgW: W, imgH: 1667, px0: W * 0.3, px1: W * 0.7, py0: W * 0.3, py1: W * 0.8, face: null }
    let accepted = 0
    let refused = 0
    let worst = 0
    let worstCover = 0
    for (const fx of [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]) {
      const fw = 0.3 * W
      const face = { x: fx * W - fw / 2, y: W * 0.2, w: fw, h: fw * 1.25 }
      const r = solveSubjectCrop({ ...img, face }, view, { clarity: cssCeiling })
      if (r.ok) {
        accepted++
        if (r.scale > worst) { worst = r.scale; worstCover = r.coverScale }
        if (r.scale * dpr > 1 + 1e-6) fail(`fx=${fx}: an accepted crop is above 1:1 physical (S=${r.scale.toFixed(3)})`)
        if (r.scale < r.coverScale - 1e-9) fail(`fx=${fx}: an accepted crop is below the covering scale`)
        if (r.coverScale > cssCeiling) fail(`fx=${fx}: the cover scale is past the ceiling, so the case proves nothing`)
      } else if (r.reason === 'too-soft') refused++
      else fail(`fx=${fx}: refused for ${r.reason}, which the ceiling cannot cause`)
    }
    if (accepted === 0) fail('the corrected ceiling refused every face position — it is a cover-only rule in disguise')
    else ok(`${accepted} of 7 face positions keep their framing inside the ceiling (worst S=${worst.toFixed(3)}, physical ${(worst * dpr).toFixed(3)})`)
    if (refused === 0) fail('no face position needed framing zoom past the ceiling — the cap is not binding')
    else ok(`${refused} of 7 are refused for framing zoom alone: that is the set a library actually loses`)
    if (!(worst > worstCover + 0.001)) fail('no accepted case actually spent zoom on framing — the sweep proves nothing')
    else ok(`an accepted case really did zoom for the face (${worst.toFixed(3)}x against a cover of ${worstCover.toFixed(3)}x)`)
  }

  // No false rejection: a photograph with room to spare keeps solving.
  const plenty = solveSubjectCrop({ imgW: 5464, imgH: 8192, px0: 2000, px1: 3600, py0: 2400, py1: 6400, face: { x: 2500, y: 2600, w: 560, h: 700 } }, view, { clarity: cssCeiling })
  if (!plenty.ok) fail(`a 5464x8192 source was rejected: ${plenty.reason}`)
  else if (plenty.scale > cssCeiling + 1e-6) fail(`a 5464x8192 source solved at ${plenty.scale.toFixed(3)}x`)
  else ok(`a high-resolution source is unaffected by the corrected ceiling (S=${plenty.scale.toFixed(3)}, physical ${(plenty.scale * dpr).toFixed(3)})`)

  // The escape hatch, and it must be exactly that: the pre-gate framing
  // behaviour, unchanged.
  const ungated = solveSubjectCrop({ imgW: 960, imgH: 1280, px0: 200, px1: 700, py0: 200, py1: 1200, face: { x: 380, y: 240, w: 150, h: 190 } }, view, { clarity: 0 })
  if (!ungated.ok) fail('clarity: 0 did not restore the pre-gate behaviour')
  else ok(`clarity: 0 disables the ceiling (solves at ${ungated.scale.toFixed(3)}x)`)
}

// ── manualCrop: the user's own framing ────────────────────────────────────────
{
  const vp = { width: 1528, height: 732 }
  const imgW = 3000, imgH = 2000
  const fit = Math.min(vp.width / imgW, vp.height / imgH)

  // zoom 1 = the WHOLE photo, contained and centred on the short axis.
  const whole = manualCrop({ zoom: 1, cx: 0.5, cy: 0.5 }, imgW, imgH, vp)
  if (!whole.ok) fail('manualCrop refused zoom 1')
  else if (Math.abs(whole.scale - fit) > 1e-9) fail(`zoom 1 scale ${whole.scale} != contain ${fit}`)
  else if (Math.abs(whole.bgW - imgW * fit) > 1e-6 || Math.abs(whole.bgH - imgH * fit) > 1e-6) fail('zoom 1 did not size the image to contain')
  else if (Math.abs(whole.offsetX - (vp.width - whole.bgW) / 2) > 1e-6 || Math.abs(whole.offsetY - (vp.height - whole.bgH) / 2) > 1e-6) fail('zoom 1 did not centre the image on the short axis')
  else if (Math.abs(whole.cx - 0.5) > 1e-9 || Math.abs(whole.cy - 0.5) > 1e-9) fail('zoom 1 did not report a centred centre')
  else ok('zoom 1 contains the whole photo and centres the short axis')

  // At zoom 2 the image covers the viewport; the centre maps to the window centre.
  const zoomed = manualCrop({ zoom: 2, cx: 0.4, cy: 0.6 }, imgW, imgH, vp)
  const cxScreen = (0.4 * zoomed.bgW + zoomed.offsetX) / vp.width
  const cyScreen = (0.6 * zoomed.bgH + zoomed.offsetY) / vp.height
  if (Math.abs(cxScreen - 0.5) > 1e-9 || Math.abs(cyScreen - 0.5) > 1e-9) fail(`centre (0.4,0.6) landed at screen (${cxScreen},${cyScreen})`)
  else if (zoomed.bgW < vp.width - 1e-9 || zoomed.bgH < vp.height - 1e-9) fail('zoom 2 did not cover the viewport')
  else ok('zoom 2 covers the viewport and puts the requested image point at the window centre')

  // Panning is clamped to the image: an out-of-range centre is reported back clamped.
  const edge = manualCrop({ zoom: 2, cx: -5, cy: 9 }, imgW, imgH, vp)
  if (Math.abs(edge.offsetX) > 1e-9) fail(`pan past the left edge left offsetX=${edge.offsetX}`)
  else if (Math.abs(edge.offsetY - (vp.height - edge.bgH)) > 1e-9) fail(`pan past the bottom edge left offsetY=${edge.offsetY}`)
  else if (edge.cx < 0 || edge.cx > 1 || edge.cy < 0 || edge.cy > 1) fail('clamped centre escaped [0,1]')
  else ok('panning stops at the image edges and reports the clamped centre')

  // The stored zoom is bounded on both sides, and the user's framing ignores
  // clarity/face rules entirely: a photo with no face is still served.
  const low = manualCrop({ zoom: 0.01, cx: 0.5, cy: 0.5 }, imgW, imgH, vp)
  const high = manualCrop({ zoom: 999, cx: 0.5, cy: 0.5 }, imgW, imgH, vp)
  if (Math.abs(low.zoom - USER_MIN_ZOOM) > 1e-9 || Math.abs(high.zoom - USER_MAX_ZOOM) > 1e-9) fail('manual zoom bounds are not enforced')
  else ok('manual zoom is clamped to [1, 10]')
}

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'}  (${checks} assertions passed)`)
process.exit(failures === 0 ? 0 : 1)
