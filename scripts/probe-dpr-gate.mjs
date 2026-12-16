/**
 * How many filed photos are being enlarged on screen right now.
 *
 * The rule is one source pixel per physical pixel, so the number that matters is
 * `scale * dpr`: at or below 1 the browser is downscaling (crisp, and the more
 * headroom the better), above 1 it is inventing pixels (soft). This asks the LIVE
 * server, which is the only place the answer exists — the crop depends on the
 * window the browser reports, and the density is the screen's own.
 *
 * Prints the census at a few window shapes, because a wider or taller window needs
 * more magnification for the same photo and so shifts the count. Whichever shape
 * is the real one decides how many photos `apply-clarity-gate.mjs` should move.
 *
 * The server gates what it serves with the same rule, so once it has been restarted
 * with the density fix every count below should be 0. A non-zero count against a
 * restarted server means the gate and this census disagree, which is worth knowing
 * before trusting either.
 *
 * Run: node scripts/probe-dpr-gate.mjs [dpr]   (set DSH_URL to point at another server)
 */
const BASE = (process.env.DSH_URL || 'http://127.0.0.1:3080').replace(/\/+$/, '')
const ROUTE = BASE + '/dsh-face-wallpaper/manifest.json'
const DPR = Number(process.argv[2] || 1.25)

/** The reference viewport, and the window this library is judged for. */
const CANDIDATES = [
  { w: 1528, h: 732, label: 'the window this library is judged for' },
  { w: 1528, h: 680, label: 'the classifier reference viewport' },
  { w: 1536, h: 780, label: 'a maximised browser, chrome deducted' },
]

const getJson = async (url) => {
  const res = await fetch(url)
  if (!res.ok) throw new Error(url + ' -> HTTP ' + res.status)
  return res.json()
}

console.log('density', DPR, '- a crop is soft when scale x density > 1\n')
console.log('viewport     items   enlarged   share   worst   max scale   note')
const sets = new Map()
for (const c of CANDIDATES) {
  // `dpr` has to go along, not just be used for the comparison here: the server
  // gates what it serves with `scale * dpr <= 1` and reads the density from this
  // query, defaulting to the reference 1.25 when it is absent. Asking for the
  // crops at one density and then judging them against another compares two
  // different rules, and the census below would report as "enlarged" photos the
  // server had already refused to serve at that density.
  const body = await getJson(ROUTE + '?w=' + c.w + '&h=' + c.h + '&dpr=' + DPR)
  const items = body.items || []
  const over = items.filter((i) => i.scale * DPR > 1 + 1e-6)
  sets.set(c.w + 'x' + c.h, new Set(over.map((i) => i.file)))
  // An empty set is a real answer (nothing was served at all) and must not print
  // NaN, which is what dividing by zero items did.
  const worst = over.reduce((m, i) => Math.max(m, i.scale * DPR), 0)
  const share = items.length ? ((over.length / items.length) * 100).toFixed(1) + '%' : '-'
  const maxScale = items.length ? Math.max(...items.map((i) => i.scale)).toFixed(4) : '-'
  console.log(
    (c.w + 'x' + c.h).padEnd(12),
    String(items.length).padStart(5),
    String(over.length).padStart(10),
    share.padStart(7),
    (over.length ? worst.toFixed(4) : '-').padStart(8),
    maxScale.padStart(11),
    ' ' + c.label)
}

const names = [...sets.keys()]
const union = new Set(names.flatMap((n) => [...sets.get(n)]))
const core = [...sets.get(names[0])].filter((f) => names.every((n) => sets.get(n).has(f)))
console.log()
console.log('enlarged at every shape tried :', core.length)
console.log('enlarged at some shape        :', union.size)
for (const n of names) console.log('  ' + n.padEnd(12), sets.get(n).size)
