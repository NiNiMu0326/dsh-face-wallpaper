#!/usr/bin/env node
/**
 * Render the plugin's screen-sized copies ahead of time.
 *
 * The plugin makes these on demand the first time a photo is asked for, but the
 * first ask is exactly when nobody wants to wait — and a fresh library is all
 * first asks. This script walks `used/` and renders every copy the current window
 * shape would ask for, so the carousel finds them already on disk.
 *
 * It renders the same copies the route would: the same solver, the same
 * `displayPlan`, the same encoder, from the same `faces.json`. The shape to warm
 * comes from `data/display/last-viewport.json`, which the plugin writes whenever
 * the browser asks for a manifest — that is the only way to know whether the app
 * is opening at 1536x730 or 1920x1080 without guessing.
 *
 * Usage (from the repository root):
 *   node scripts/build-display.mjs --from-last
 *   node scripts/build-display.mjs --viewport 1536x730 --dpr 1.25
 *   node scripts/build-display.mjs --out <dir> --concurrency 2
 *   node scripts/build-display.mjs --from-last --dry-run
 *
 * Options:
 *   --from-last         use the window shape the app last asked about
 *   --viewport WxH      override the shape
 *   --dpr N             override the density
 *   --out <dir>         where the copies live (default: this checkout's data/display)
 *   --concurrency <n>   parallel renders (default 3)
 *   --limit <n>         stop after n copies (for a quick look)
 *   --dry-run           report what would be rendered, render nothing
 */
import fs from 'node:fs'
import path from 'node:path'
import { solveSubjectCrop, KEEPOUT, REFERENCE_DPR, cssClarityFor } from '../lib/geometry.js'
import { USED, FACE_RECORD, DISPLAY } from '../lib/paths.js'
import { readRecord } from '../lib/record.js'
import {
  displayPath, displayPlan, displayQuery, ensureDisplay, pruneDisplay, subjectOf,
} from '../lib/display.js'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const opt = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback
}
const die = (message) => { console.error('build-display: ' + message); process.exit(1) }

const outDir = path.resolve(opt('--out', DISPLAY))
const dryRun = flag('--dry-run')
const concurrency = Math.max(1, Number(opt('--concurrency', '3')) || 3)
const limit = Number(opt('--limit', '0')) || Infinity

// ── which window shape ────────────────────────────────────────────────────────
let viewport = { width: 1528, height: 680 }
let dpr = REFERENCE_DPR
if (flag('--from-last')) {
  const file = path.join(outDir, 'last-viewport.json')
  if (!fs.existsSync(file)) {
    die(`no ${file} yet — open the app once (it writes the shape it asks for), or pass --viewport/--dpr`)
  }
  const last = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (last.viewport && last.viewport.width > 0 && last.viewport.height > 0) viewport = last.viewport
  if (Number(last.dpr) > 0) dpr = Number(last.dpr)
}
const shape = opt('--viewport', null)
if (shape) {
  const m = /^(\d{2,5})x(\d{2,5})$/.exec(shape)
  if (!m) die(`--viewport wants WxH, got ${shape}`)
  viewport = { width: Number(m[1]), height: Number(m[2]) }
}
if (args.includes('--dpr')) {
  const value = Number(opt('--dpr', ''))
  if (!(value >= 0.5 && value <= 8)) die(`--dpr wants a number in 0.5..8, got ${opt('--dpr', '')}`)
  dpr = value
}

// ── which photos, and which need a copy ───────────────────────────────────────
const files = fs.existsSync(USED) ? fs.readdirSync(USED).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).sort() : []
if (!files.length) die(`no photos in ${USED}`)
const record = readRecord(FACE_RECORD)

const jobs = []
let nearDisplaySize = 0
let unplaceable = 0
let already = 0
for (const file of files) {
  const entry = record.get(file)
  if (!entry || !entry.subject || !Array.isArray(entry.faces) || !entry.faces.length) { unplaceable++; continue }
  const crop = solveSubjectCrop(subjectOf(entry), viewport, { keepout: KEEPOUT, clarity: cssClarityFor(dpr) })
  if (!crop.ok) { unplaceable++; continue }
  const plan = displayPlan(entry, viewport, dpr, crop)
  if (!plan) { nearDisplaySize++; continue }
  const target = displayPath(outDir, file, viewport, dpr)
  if (fs.existsSync(target)) { already++; continue }
  jobs.push({ file, plan, target })
  if (jobs.length >= limit) break
}

console.log(`窗口形状   ${displayQuery(viewport, dpr)}（${viewport.width}x${viewport.height} @ ${dpr}x）`)
console.log(`照片       ${files.length} 张；需要副本 ${jobs.length + already} 张（已有 ${already}，待生成 ${jobs.length}）`)
console.log(`跳过       原图已接近屏幕尺寸 ${nearDisplaySize} 张；当前形状下不可用 ${unplaceable} 张`)
console.log(`输出       ${outDir}`)
if (dryRun) {
  console.log('\n--dry-run：只报告，不生成。')
  process.exit(0)
}
if (!jobs.length) {
  console.log('\n全部已有，无需生成。')
  process.exit(0)
}

// ── render, with a small pool so one 132 MP source does not own the machine ───
const startedAt = Date.now()
let next = 0
let done = 0
let generated = 0
let bytes = 0
let failed = 0
const total = jobs.length

async function worker() {
  for (;;) {
    const index = next++
    if (index >= total) return
    const job = jobs[index]
    try {
      await ensureDisplay(path.join(USED, job.file), job.plan, job.target)
      bytes += fs.statSync(job.target).size
      generated++
    } catch (err) {
      failed++
      console.error(`  FAILED ${job.file}: ${err.message}`)
    }
    done++
    if (done % 25 === 0 || done === total) {
      const secs = (Date.now() - startedAt) / 1000
      console.log(`  ${done}/${total}  ${secs.toFixed(0)}s  ${(bytes / 1048576).toFixed(0)} MB`)
    }
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()))

const secs = (Date.now() - startedAt) / 1000
console.log(`\n生成 ${generated} 张，失败 ${failed} 张，共 ${(bytes / 1048576).toFixed(1)} MB，用时 ${secs.toFixed(0)}s`)
if (generated) console.log(`平均 ${(bytes / generated / 1024).toFixed(0)} KB/张`)
const removed = pruneDisplay(outDir, 3)
if (removed.length) console.log(`清理旧窗口形状 ${removed.length} 个：${removed.join(', ')}`)
process.exit(failed ? 1 : 0)
