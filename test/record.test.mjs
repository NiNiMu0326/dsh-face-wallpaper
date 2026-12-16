/**
 * The record's dangerous edges: a file that cannot be read as a record, a requeue
 * that would empty the folder the plugin serves from, and the ORDER between
 * planning that requeue and performing it.
 *
 * All three are tested here rather than through the classifier because all three
 * are decisions `reconcile` makes before any detection runs — and because the
 * failure mode they guard is the one that is worth a test even if it never fires:
 * a single unreadable `faces.json` used to present itself as an empty record, and
 * an empty record means every photo in `used/` "has no entry" and is renamed into
 * `raw/`. At this library's size that is 2000+ photos out of the served folder per
 * run.
 *
 * "Unreadable" is a matter of SHAPE as well as syntax: `null`, `[]`, `{}` and
 * `{"photos":[]}` all parse cleanly, and reading any of them as an empty record is
 * the same disaster by a quieter route. And the guard that recognises the disaster
 * is only worth anything if it is consulted BEFORE the move — block 5 pins that
 * ordering down, since the classifier's own copy of it cannot be reached from a
 * unit test.
 *
 * Run: node test/record.test.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readRecord, writeRecord, reconcile, requeueLooksLikeDataLoss, RECORD_VERSION } from '../lib/record.js'

let checks = 0
let failures = 0
const ok = (m) => { checks++; console.log('  ok   ' + m) }
const fail = (m) => { failures++; console.log('  FAIL ' + m) }

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dshfw-rec-'))

const entry = () => ({
  v: RECORD_VERSION, size: 5, mtimeMs: 1, width: 100, height: 50,
  faces: [{ score: 0.9, x: 1, y: 2, w: 3, h: 4, kps: [[1, 2]] }],
  subject: { px0: 0, px1: 1, py0: 0, py1: 1 },
})

/** A world with `names` in each folder, and a record holding `recorded`.
 *  The record lives in `used/` — that is where paths.js puts it, and reconcile
 *  reads the same folder, so keeping it anywhere else would leave the most
 *  dangerous case untested. */
function makeWorld(names, recorded) {
  const root = tmp()
  const dirs = {}
  for (const d of ['raw', 'used', 'no_used']) {
    dirs[d] = path.join(root, d)
    fs.mkdirSync(dirs[d], { recursive: true })
  }
  for (const n of names.used || []) fs.writeFileSync(path.join(dirs.used, n), 'photo')
  for (const n of names.raw || []) fs.writeFileSync(path.join(dirs.raw, n), 'photo')
  for (const n of names.noUsed || []) fs.writeFileSync(path.join(dirs.no_used, n), 'photo')
  const recordFile = path.join(dirs.used, 'faces.json')
  writeRecord(recordFile, new Map((recorded || []).map((n) => [n, entry()])))
  return { root, dirs: { raw: dirs.raw, used: dirs.used, noUsed: dirs.no_used }, recordFile }
}

console.log('\n=== 1. a record that cannot be read is not an empty record ===')
{
  const root = tmp()
  const missing = path.join(root, 'nothing-here.json')
  const empty = readRecord(missing)
  if (empty instanceof Map && empty.size === 0) ok('a missing file is an empty record (ENOENT)')
  else fail('a missing file should be an empty Map, got ' + JSON.stringify(empty))

  const good = path.join(root, 'good.json')
  writeRecord(good, new Map([['a.jpg', entry()]]))
  const parsed = readRecord(good)
  if (parsed instanceof Map && parsed.size === 1) ok('a valid record round-trips')
  else fail('a valid record did not parse, got ' + JSON.stringify(parsed))

  // The one that matters: present, non-empty, unparseable.
  const broken = path.join(root, 'broken.json')
  fs.writeFileSync(broken, '{"version":4,"photos":{"a.jpg":{"v":4,', 'utf8')
  const got = readRecord(broken)
  if (got === null) ok('a truncated record returns null, not an empty Map')
  else fail('a truncated record must return null (it returned ' + JSON.stringify(got) + ')')

  const junk = path.join(root, 'junk.json')
  fs.writeFileSync(junk, 'not json at all', 'utf8')
  if (readRecord(junk) === null) ok('unparseable content returns null')
  else fail('unparseable content must return null')

  // …and neither is JSON that PARSES but is not a record. Each of these is a
  // perfectly valid document and an invalid record, and reading any of them as
  // "empty" answers "no photo here is known" — the one answer this function must
  // never give, because reconcile turns it into "move the whole of used/ back to
  // raw/". Syntax alone let every one of them through: `typeof [] === 'object'`.
  const notRecords = [
    ['null', 'null'],
    ['an array', '[]'],
    ['an empty object', '{}'],
    ['photos as an array', '{"version":4,"photos":[]}'],
    ['photos as a string', '{"version":4,"photos":"oops"}'],
  ]
  const shapeFile = path.join(root, 'shape.json')
  let shapeBad = 0
  for (const [why, text] of notRecords) {
    fs.writeFileSync(shapeFile, text, 'utf8')
    const r = readRecord(shapeFile)
    if (r !== null) { shapeBad++; fail(`${why} (${text}) must be unreadable, not an empty record`) }
  }
  if (!shapeBad) ok(`all ${notRecords.length} non-record documents are refused rather than read as empty`)

  // …while an empty RECORD is still an empty record. `photos` present and empty
  // is exactly what a library with nothing in it looks like, and refusing it
  // would break the first run of a fresh checkout.
  const emptyRecord = path.join(root, 'empty-record.json')
  writeRecord(emptyRecord, new Map())
  const er = readRecord(emptyRecord)
  if (er instanceof Map && er.size === 0) ok('a record with an empty photos map is still an empty record')
  else fail('an empty-but-valid record must read as an empty Map, got ' + JSON.stringify(er))
}

console.log('\n=== 2. writing never leaves a stray temporary behind ===')
{
  const root = tmp()
  const file = path.join(root, 'nested', 'faces.json')
  writeRecord(file, new Map([['a.jpg', entry()], ['b.jpg', entry()]]))
  const leftovers = fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.tmp'))
  if (leftovers.length === 0) ok('no .tmp files left after a successful write')
  else fail('left stray temporaries: ' + leftovers.join(', '))
  if (readRecord(file).size === 2) ok('the written record reads back')
  else fail('the written record did not read back')
}

console.log('\n=== 3. a wholesale requeue is recognised as data loss ===')
{
  const cases = [
    [0, 2105, false, 'nothing to requeue'],
    [1, 2105, false, 'one photo is ordinary drift'],
    [50, 2105, false, 'well under half'],
    [1052, 2105, false, 'exactly half is not "more than half"'],
    [1053, 2105, true, 'just over half'],
    [2105, 2105, true, 'the whole folder — a lost record'],
    [19, 19, false, 'a tiny library is re-filed rather than refused'],
    [20, 20, true, 'at the threshold the guard engages'],
  ]
  let bad = 0
  for (const [requeued, used, want, why] of cases) {
    const got = requeueLooksLikeDataLoss(requeued, used)
    if (got !== want) { bad++; fail(`${requeued}/${used} -> ${got}, wanted ${want} (${why})`) }
  }
  if (!bad) ok(`all ${cases.length} thresholds behave (${cases.map((c) => c[0] + '/' + c[1]).join(', ')})`)
}

console.log('\n=== 4. reconcile reports what it actually did ===')
{
  // An entry whose image is gone everywhere: dropped, and counted as orphaned.
  const w1 = makeWorld({ used: ['kept.jpg'], raw: [], noUsed: [] }, ['kept.jpg', 'gone.jpg'])
  const r1 = reconcile(readRecord(w1.recordFile), w1.dirs)
  if (r1.dropped.includes('gone.jpg') && r1.orphaned.includes('gone.jpg')) ok('an entry with no image is dropped and reported orphaned')
  else fail('orphan not reported: ' + JSON.stringify(r1))
  if (!r1.requeued.length) ok('a photo WITH an entry is left alone')
  else fail('requeued a photo that had an entry: ' + JSON.stringify(r1.requeued))
  if (r1.failed.length === 0) ok('nothing reported as failed on the happy path')

  // A photo in used/ with no entry: requeued into raw/, and it really moves.
  const w2 = makeWorld({ used: ['stray.jpg'] }, [])
  const r2 = reconcile(readRecord(w2.recordFile), w2.dirs)
  if (r2.requeued.includes('stray.jpg')) ok('a used/ photo with no entry is requeued')
  else fail('stray not requeued: ' + JSON.stringify(r2))
  if (fs.existsSync(path.join(w2.dirs.raw, 'stray.jpg')) && !fs.existsSync(path.join(w2.dirs.used, 'stray.jpg'))) {
    ok('the requeue actually moved the file to raw/')
  } else fail('the requeue did not move the file')
  if (r2.failed.length === 0) ok('a successful requeue is not reported as failed')
  else fail('reported a failure for a move that worked: ' + JSON.stringify(r2.failed))

  // photos.json is the record itself and lives in used/: it must never be treated
  // as a photo with no entry, or reconcile would move the record into raw/.
  if (fs.existsSync(path.join(w2.dirs.used, 'faces.json'))) ok('the record file itself was left in used/')
  else fail('reconcile moved the record file out of used/')
}

console.log('\n=== 5. the requeue is PLANNED before it is applied ===')
{
  // Why this block exists: the classifier has to read the requeue list BEFORE a
  // single photo leaves used/, because the decision it takes from that list
  // ("this many at once is a lost record, not a lost run") is worth nothing once
  // the folder is empty. It used to call reconcile — which moves the files —
  // and only then ask, so the guard's own "Nothing was moved" was printed about a
  // folder it had already emptied. `apply: false` is what makes the ordering
  // possible, and it is only useful if a plan has NO side effects at all.
  const names = Array.from({ length: 30 }, (_, i) => `p${i}.jpg`)
  // One entry for a photo that is nowhere, so the plan has a drop to report and
  // "the record was not mutated" is a real assertion rather than a vacuous one.
  const w = makeWorld({ used: names, raw: [], noUsed: [] }, ['gone.jpg'])
  const record = readRecord(w.recordFile)
  const photos = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).length

  const plan = reconcile(record, w.dirs, { apply: false })
  if (plan.requeued.length === 30) ok('the plan reports all 30 photos as having no entry')
  else fail(`the plan reported ${plan.requeued.length} requeues, wanted 30`)
  if (plan.dropped.includes('gone.jpg') && plan.orphaned.includes('gone.jpg')) ok('the plan reports the stale entry too')
  else fail('the plan missed the orphan: ' + JSON.stringify(plan))
  if (photos(w.dirs.used) === 30) ok('the plan moved nothing out of used/')
  else fail(`the plan moved files: used/ holds ${photos(w.dirs.used)} photos, wanted 30`)
  if (photos(w.dirs.raw) === 0) ok('the plan put nothing into raw/')
  else fail(`the plan put ${photos(w.dirs.raw)} file(s) into raw/`)
  if (record.size === 1) ok('the plan left the record itself untouched')
  else fail(`the plan mutated the record: ${record.size} entr(ies), wanted 1`)

  // The guard the classifier consults, on exactly the numbers the plan returned,
  // and with the folder still intact when it answers.
  if (requeueLooksLikeDataLoss(plan.requeued.length, photos(w.dirs.used))) ok('the guard reads the plan as a lost record')
  else fail('the guard did not recognise a wholesale requeue')
  if (photos(w.dirs.used) === 30) ok('…and used/ is still whole at the moment the guard answers')
  else fail('the guard answered about a folder that had already been emptied')

  // Only the apply moves anything.
  const done = reconcile(record, w.dirs)
  if (done.requeued.length === 30 && photos(w.dirs.used) === 0) ok('the apply is what moves them out of used/')
  else fail(`the apply left ${photos(w.dirs.used)} photo(s) in used/`)
  if (photos(w.dirs.raw) === 30) ok('all 30 are in raw/ once applied')
  else fail(`raw/ holds ${photos(w.dirs.raw)}, wanted 30`)
  if (record.size === 0) ok('the apply is what drops the stale entry')
  else fail(`the record still holds ${record.size} entr(ies) after the apply`)
}

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'}  (${checks} assertions passed)`)
process.exit(failures === 0 ? 0 : 1)