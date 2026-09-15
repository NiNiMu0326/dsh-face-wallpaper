/**
 * The record's two dangerous edges: a file that cannot be read as a record, and a
 * requeue that would empty the folder the plugin serves from.
 *
 * Both are tested here rather than through the classifier because both are
 * decisions `reconcile` makes before any detection runs — and because the failure
 * mode they guard is the one that is worth a test even if it never fires: a single
 * unreadable `faces.json` used to present itself as an empty record, and an empty
 * record means every photo in `used/` "has no entry" and is renamed into `raw/`.
 * At this library's size that is 2000+ photos out of the served folder per run.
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

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'}  (${checks} assertions passed)`)
process.exit(failures === 0 ? 0 : 1)
