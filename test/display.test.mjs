/**
 * The screen-copy maths, and the cache around it.
 *
 * `lib/display.js` is what decides how much of the source the browser is asked to
 * decode; if its rectangle or its geometry is off, the wallpaper is framed wrong
 * — so both are checked against hand-computed numbers here rather than against
 * whatever the function happens to return.
 *
 * Run: node test/display.test.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import {
  displayDir, displayPath, displayPlan, displayGeometry,
  displayQuery, parseDisplayQuery, ensureDisplay, pruneDisplay, DISPLAY_VERSION, subjectOf,
} from '../lib/display.js'

let checks = 0
let failures = 0
const ok = (m) => { checks++; console.log('  ok   ' + m) }
const fail = (m) => { failures++; console.log('  FAIL ' + m) }
const near = (a, b, eps = 1e-6) => Number.isFinite(a) && Math.abs(a - b) <= eps

// ── 1. the source rectangle, from the solve the client was framed with ─────────
console.log('\n=== 1. the crop is the visible source rectangle ===')
{
  // 4000x3000 painted at S=0.4 is 1600x1200 CSS px; the window is 1536x730 of
  // that, starting 100 source px in (offsetX -40 / 0.4) — a solver-legal offset,
  // because the painted image is only 64 px wider than the window.
  const entry = { width: 4000, height: 3000 }
  const crop = { ok: true, scale: 0.4, offsetX: -40, offsetY: -40 }
  const plan = displayPlan(entry, { width: 1536, height: 730 }, 1.25, crop)
  if (!plan) { fail('a 4000x3000 source at S=0.4 should want a copy') }
  else {
    if (plan.left === 100 && plan.top === 100) ok('the rectangle starts where the window does (100, 100)')
    else fail(`rectangle origin should be (100, 100), got (${plan.left}, ${plan.top})`)
    if (plan.width === 3840 && plan.height === 1825) ok('the rectangle is viewport / S wide: 3840x1825')
    else fail(`rectangle should be 3840x1825, got ${plan.width}x${plan.height}`)
    if (plan.outW === 1920 && plan.outH === 913) ok('it renders at the window physical size: 1920x913')
    else fail(`output should be 1920x913, got ${plan.outW}x${plan.outH}`)

    const geom = displayGeometry(plan, { width: 1536, height: 730 })
    if (geom.width === 1920 && geom.height === 913) ok('the client is handed the copy dimensions')
    else fail(`geometry dimensions should be 1920x913, got ${geom.width}x${geom.height}`)
    if (near(geom.width * geom.scale, 1536, 1e-9)) ok('width * scale still lands on the solved window width')
    else fail(`width * scale should be 1536, got ${geom.width * geom.scale}`)
    if (Math.abs(geom.height * geom.scale - 730) <= 1) ok('height * scale lands within a pixel of the solved window height')
    else fail(`height * scale should be ~730, got ${geom.height * geom.scale}`)
    if (geom.offsetX === 0 && geom.offsetY === 0) ok('both offsets are zero — the copy starts where the window does')
    else fail('offsets on a display copy must be zero')
  }
}

// ── 2. the rectangle never leaves the file ────────────────────────────────────
console.log('\n=== 2. the rectangle is clamped to the source ===')
{
  const entry = { width: 4000, height: 3000 }
  const zero = displayPlan(entry, { width: 1536, height: 730 }, 1.25, { ok: true, scale: 0.4, offsetX: 0, offsetY: 0 })
  if (zero && zero.left === 0 && zero.top === 0) ok('offset 0 means the rectangle starts at the origin')
  else fail('offset 0 should give left=top=0')

  // A float offset that would read one pixel past the end is pulled back inside.
  const edge = displayPlan(
    entry,
    { width: 1536, height: 730 },
    1.25,
    { ok: true, scale: 0.4, offsetX: -63.9, offsetY: 0 },
  )
  if (edge && edge.left + edge.width <= 4000) ok('a float offset cannot push the rectangle past the right edge')
  else fail('rectangle escaped the source: ' + JSON.stringify(edge))
  // A sign the solver would never emit is clamped at the origin instead of going negative.
  const weird = displayPlan(
    entry,
    { width: 1536, height: 730 },
    1.25,
    { ok: true, scale: 0.4, offsetX: 5, offsetY: 5 },
  )
  if (weird && weird.left === 0 && weird.top === 0) ok('a positive offset is clamped to the origin, never negative')
  else fail('positive offsets leaked through: ' + JSON.stringify(weird))
}

// ── 3. when the original is already display-sized, keep it ────────────────────
console.log('\n=== 3. no copy when the original is already screen-sized ===')
{
  const entry = { width: 1920, height: 913 }
  const crop = { ok: true, scale: 0.8, offsetX: 0, offsetY: 0 }
  if (displayPlan(entry, { width: 1536, height: 730 }, 1.25, crop) === null) {
    ok('a source whose crop is the screen size returns null (serve the original)')
  } else fail('a 1:1 source should not get a copy')
  if (displayPlan(entry, { width: 1536, height: 730 }, 1.25, { ok: false, reason: 'too-soft' }) === null) {
    ok('a crop the solver refused has no copy')
  } else fail('a refused crop must not produce a plan')
  if (displayPlan(null, { width: 1536, height: 730 }, 1.25, crop) === null) ok('a missing entry has no copy')
  else fail('a missing entry must not produce a plan')
  const anyEntry = { width: 4000, height: 3000 }
  if (displayPlan(anyEntry, { width: 1536, height: 730 }, 1.25, { ok: true, scale: 0, offsetX: 0, offsetY: 0 }) === null) {
    ok('a zero scale has no copy')
  } else fail('a zero scale must not produce a plan')
}

// ── 4. the window-shape key and the cache layout ──────────────────────────────
console.log('\n=== 4. the shape key round-trips, and copies are filed by shape ===')
{
  const viewport = { width: 1536, height: 730 }
  const key = displayQuery(viewport, 1.25)
  if (key === '1536x730@1.25') ok('the key is written 1536x730@1.25')
  else fail('unexpected key: ' + key)
  const parsed = parseDisplayQuery(key)
  if (parsed && parsed.viewport.width === 1536 && parsed.viewport.height === 730 && parsed.dpr === 1.25) {
    ok('the key parses back to the same window shape')
  } else fail('key did not round-trip: ' + JSON.stringify(parsed))
  for (const bad of ['', 'junk', '100x100@1', '1536x730@99', '1536x730@1.25x', '-1x2@1']) {
    if (parseDisplayQuery(bad) === null) ok(`"${bad || '(empty)'}" is not a shape`)
    else fail('accepted nonsense as a window shape: ' + bad)
  }
  const dir = displayDir('/cache', viewport, 1.25)
  if (dir.includes(`v${DISPLAY_VERSION}-1536x730_1.25`)) ok('copies live under a versioned shape directory')
  else fail('unexpected directory: ' + dir)
  const jpg = displayPath('/cache', 'photo.webp', viewport, 1.25)
  if (jpg.endsWith('.jpg') && jpg.includes('photo.jpg') && path.dirname(jpg) === dir) {
    ok('a copy is always JPEG and keeps the source name')
  } else fail('unexpected copy path: ' + jpg)
}

// ── 5. the record helper the route and the manifest share ─────────────────────
console.log('\n=== 5. subjectOf mirrors what the solver reads ===')
{
  const entry = { width: 400, height: 300, subject: { px0: 1, px1: 2, py0: 3, py1: 4 }, faces: [{ x: 9 }] }
  const plain = subjectOf(entry)
  if (plain.imgW === 400 && plain.imgH === 300 && plain.px0 === 1 && plain.py1 === 4 && plain.face === entry.faces[0]) {
    ok('subjectOf copies the dimensions, the extent, and falls back to the first face')
  } else fail('subjectOf lost something: ' + JSON.stringify(plain))
  const withFace = subjectOf({ ...entry, face: { x: 7 } })
  if (withFace.face && withFace.face.x === 7) ok('an explicit face entry wins over faces[0]')
  else fail('subjectOf ignored the face entry')
}

// ── 6. rendering, and doing it only once ──────────────────────────────────────
console.log('\n=== 6. a copy is rendered once and then reused ===')
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshwp-display-'))
  const source = path.join(tmp, 'source.png')
  const target = path.join(tmp, 'v1-100x50@1', 'copy.jpg')
  await sharp({ create: { width: 640, height: 480, channels: 3, background: '#336699' } }).png().toFile(source)
  const plan = { left: 10, top: 20, width: 200, height: 100, outW: 100, outH: 50 }
  await ensureDisplay(source, plan, target)
  if (fs.existsSync(target)) ok('the copy was written')
  else fail('no copy on disk after ensureDisplay')
  const meta = await sharp(target).metadata()
  if (meta.width === 100 && meta.height === 50) ok('the copy is exactly the planned size (100x50)')
  else fail(`copy is ${meta.width}x${meta.height}, expected 100x50`)
  if (meta.format === 'jpeg') ok('the copy is a JPEG whatever the source was')
  else fail('copy format is ' + meta.format)
  const first = fs.statSync(target).mtimeMs
  await ensureDisplay(source, plan, target)
  if (fs.statSync(target).mtimeMs === first) ok('a second ask reuses the cached copy')
  else fail('the cached copy was rewritten')
  // Two asks in flight at once must not both render.
  const third = path.join(tmp, 'v1-100x50@1', 'copy2.jpg')
  await Promise.all([ensureDisplay(source, plan, third), ensureDisplay(source, plan, third)])
  if (fs.existsSync(third)) ok('concurrent asks share one job and still produce the file')
  else fail('concurrent asks produced nothing')
  fs.rmSync(tmp, { recursive: true, force: true })
}

// ── 7. old window shapes are pruned ───────────────────────────────────────────
console.log('\n=== 7. only the newest window shapes survive ===')
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshwp-prune-'))
  const shapes = ['v1-1x1@1', 'v1-2x2@1', 'v1-3x3@1', 'v1-4x4@1']
  const now = Date.now()
  shapes.forEach((name, i) => {
    fs.mkdirSync(path.join(tmp, name))
    fs.writeFileSync(path.join(tmp, name, 'x.jpg'), 'x')
    fs.utimesSync(path.join(tmp, name), new Date(now - (shapes.length - i) * 1000), new Date(now - (shapes.length - i) * 1000))
  })
  fs.writeFileSync(path.join(tmp, 'last-viewport.json'), '{}')
  const removed = pruneDisplay(tmp, 2)
  const left = shapes.filter((name) => fs.existsSync(path.join(tmp, name)))
  if (removed.length === 2 && left.join(',') === 'v1-3x3@1,v1-4x4@1') ok('the two oldest shapes were removed, the two newest kept')
  else fail('pruneDisplay removed ' + JSON.stringify(removed) + ', left ' + JSON.stringify(left))
  if (fs.existsSync(path.join(tmp, 'last-viewport.json'))) ok('the shape note is not a shape and survives')
  else fail('pruneDisplay removed last-viewport.json')
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'}  (${checks} assertions passed)`)
process.exit(failures === 0 ? 0 : 1)
