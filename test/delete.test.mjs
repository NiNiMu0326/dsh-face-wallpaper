// The delete path, and the record's self-consistency: a photo must leave every
// folder it could be in, and nothing else may be touched. Run against a temporary
// tree — never the real one.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deletePhoto } from '../lib/index.js'
import { readRecord, writeRecord, reconcile, RECORD_VERSION } from '../lib/record.js'

let failures = 0
let checks = 0
const fail = (msg) => { failures++; console.log('  FAIL ' + msg) }
const ok = (msg) => { checks++; if (process.env.VERBOSE) console.log('  ok   ' + msg) }

const TARGET = 'sample-target.jpg'
const OTHER = 'sample-other.jpg'
const entry = () => ({
  v: RECORD_VERSION, size: 5, mtimeMs: 1, width: 100, height: 50,
  faces: [{ score: 0.9, x: 1, y: 2, w: 3, h: 4, kps: [[1, 2]] }],
  subject: { px0: 0, px1: 1, py0: 0, py1: 1 },
})

function makeWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshfw-del-'))
  const dirs = ['raw', 'used', 'no_used'].map((name) => {
    const dir = path.join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, TARGET), 'photo')
    fs.writeFileSync(path.join(dir, OTHER), 'photo')
    return dir
  })
  const previews = path.join(root, 'previews')
  fs.mkdirSync(previews, { recursive: true })
  fs.writeFileSync(path.join(previews, TARGET), 'preview')
  fs.writeFileSync(path.join(previews, OTHER), 'preview')

  const recordFile = path.join(root, 'faces.json')
  writeRecord(recordFile, new Map([[TARGET, entry()], [OTHER, entry()]]))
  return { root, dirs, previews, recordFile }
}

console.log('\n=== 1. the photo leaves every folder, and only it ===')
{
  const w = makeWorld()
  const result = deletePhoto(TARGET, { dirs: [...w.dirs, w.previews], recordFile: w.recordFile })
  console.log(`  removed ${result.removed.length} files, record dropped: ${result.recordDropped}`)
  // raw/ + used/ + no_used/ + its thumbnail
  if (result.removed.length !== 4) fail(`expected 4 files removed, got ${result.removed.length}`)
  else ok('every copy removed')
  for (const dir of [...w.dirs, w.previews]) {
    if (fs.existsSync(path.join(dir, TARGET))) fail(`the deleted photo survived in ${path.basename(dir)}`)
    // A delete that takes the neighbours with it is worse than no delete at all.
    if (!fs.existsSync(path.join(dir, OTHER))) fail(`the neighbouring photo was removed from ${path.basename(dir)}`)
  }
  ok('neighbours intact')

  const record = readRecord(w.recordFile)
  if (record.has(TARGET)) fail('the face record still lists the deleted photo')
  else if (!record.has(OTHER)) fail('the face record lost an unrelated photo')
  else ok('record pruned')

  fs.rmSync(w.root, { recursive: true, force: true })
}

console.log('\n=== 2. a name that tries to walk out of the tree ===')
{
  const w = makeWorld()
  const outside = path.join(w.root, 'outside.jpg')
  fs.writeFileSync(outside, 'must survive')
  const result = deletePhoto(path.join('..', 'outside.jpg'), { dirs: [w.dirs[0]], recordFile: w.recordFile })
  if (!fs.existsSync(outside)) fail('a traversal name deleted a file outside the photo folders')
  else ok('traversal refused')
  if (result.removed.length !== 0) fail('the traversal reported removals')
  else ok('nothing reported')
  fs.rmSync(w.root, { recursive: true, force: true })
}

console.log('\n=== 3. deleting a photo that is already gone ===')
{
  const w = makeWorld()
  const result = deletePhoto('does-not-exist.jpg', { dirs: w.dirs, recordFile: w.recordFile })
  if (result.removed.length !== 0) fail('removed something for a photo that was not there')
  else ok('no-op')
  if (!fs.existsSync(path.join(w.dirs[0], TARGET))) fail('an unrelated photo was removed')
  else ok('unrelated files intact')
  fs.rmSync(w.root, { recursive: true, force: true })
}

console.log('\n=== 4. reconcile keeps the record and the folders in agreement ===')
{
  const w = makeWorld()
  // Three cases at once: an image in used/ with no entry, an entry whose image is
  // gone entirely, and an entry for a photo that was rejected.
  fs.writeFileSync(path.join(w.root, 'used', 'mystery.jpg'), 'photo')
  const record = readRecord(w.recordFile)
  record.set('gone.jpg', { v: RECORD_VERSION, faces: [] })
  record.set('rejected.jpg', { v: RECORD_VERSION, faces: [] })
  fs.writeFileSync(path.join(w.root, 'no_used', 'rejected.jpg'), 'photo')

  const fixed = reconcile(record, { raw: w.dirs[0], used: w.dirs[1], noUsed: w.dirs[2] })
  console.log(`  requeued ${JSON.stringify(fixed.requeued)}  dropped ${JSON.stringify(fixed.dropped)}  orphaned ${JSON.stringify(fixed.orphaned)}`)

  if (!fixed.requeued.includes('mystery.jpg')) fail('a photo in used/ with no record should be requeued')
  else if (!fs.existsSync(path.join(w.dirs[0], 'mystery.jpg'))) fail('the requeued photo did not land in raw/')
  else if (fs.existsSync(path.join(w.dirs[1], 'mystery.jpg'))) fail('the requeued photo is still in used/')
  else ok('an image without a record goes back to the queue')

  if (!fixed.dropped.includes('gone.jpg') || !fixed.dropped.includes('rejected.jpg')) fail('records with no servable image should be dropped')
  else if (record.has('gone.jpg') || record.has('rejected.jpg')) fail('the stale entries are still in the record')
  else ok('stale entries dropped')
  if (!fixed.orphaned.includes('gone.jpg')) fail('an entry whose image is nowhere should be reported as orphaned')
  else ok('orphans reported')

  // A photo still queued in raw/ keeps its record: that is what makes a rerun cheap.
  if (!record.has(TARGET)) fail('a queued photo lost its record')
  else ok('queued photos keep their record')

  // The record lives in `used/` in the real layout, next to the photos it
  // describes. A listing that returns every file reports it as a photo with no
  // entry, and reconcile then MOVES IT into raw/ — the plugin is left with nothing
  // to frame from until the run writes a new one at the end.
  const recordInUsed = path.join(w.dirs[1], 'faces.json')
  fs.writeFileSync(recordInUsed, JSON.stringify({ version: RECORD_VERSION, photos: {} }))
  const second = reconcile(readRecord(recordInUsed), { raw: w.dirs[0], used: w.dirs[1], noUsed: w.dirs[2] })
  if (second.requeued.includes('faces.json')) fail('the record file was queued as if it were a photo')
  else if (!fs.existsSync(recordInUsed)) fail('the record was moved out of used/')
  else ok('the record file is not treated as a photo')

  fs.rmSync(w.root, { recursive: true, force: true })
}

console.log(`\n${failures === 0 ? 'ALL PASS' : failures + ' FAILURES'}  (${checks} assertions passed)`)
process.exit(failures === 0 ? 0 : 1)
