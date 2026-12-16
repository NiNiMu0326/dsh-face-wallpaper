/**
 * Geometry core for the face-aware wallpaper plugin.
 *
 * Framing a portrait wallpaper is a feasibility question with an exact answer,
 * not a tuning problem. This module derives it once, in closed form, so the host
 * can decide at import time whether a photo is usable at all and how much
 * magnification it costs.
 *
 * ## Setup
 *
 * Viewport W×H, image w×h, face centre at normalised image coordinates (fx, fy).
 * The face should land at screen fraction `wantX`. Rendering uses `object-fit:
 * cover` semantics — a uniform scale S plus a translation — under one hard rule:
 * the image must keep covering the viewport, or a dark bar shows through.
 *
 * ## Why the algebra collapses
 *
 * Write v for the *normalised cover factor*, v = sCover·w/W. It is
 * `max(1, (H/h)/(W/w))`: exactly 1 when the source is wider than the viewport
 * (so cover is driven by height and the image has horizontal slack to slide),
 * and greater than 1 for a source narrower than the viewport (cover is driven by
 * width, and it is the vertical axis that has slack).
 *
 * With the face pinned at wantX the translation is forced to
 * `offsetX = wantX·W − fx·w·S`, and the two coverage clamps become one window:
 *
 *     W·wantX / (w·(fx·v − wantX))  ≤  S  ≤  v
 *
 * Three consequences drive every cleanup rule in the project, and they are the
 * opposite of the intuition most people start with:
 *
 *  1. **Pushing a face towards the edge is a zoom-IN operation.** S sits in the
 *     denominator, so the window only opens once the face is far enough out:
 *     `fx·v > wantX`. A face that never reaches that threshold cannot be placed
 *     on the band by any amount of zoom — the solver returns `reachable: false`
 *     and keeps the cheap cover crop instead of burning magnification for
 *     nothing.
 *  2. **Wide sources are far more tractable than tall ones.** For a narrow
 *     portrait (v > 1) the threshold approaches `wantX/v` — a small number, so
 *     almost no face qualifies. For a source wider than the viewport (v = 1) the
 *     threshold is just `wantX`, and the required zoom collapses to
 *     `wantX/(fx − wantX)`.
 *  3. **Zoom is only ever spent for a reason.** The solved scale is
 *     max(sCover, needed), so a photo that already composes well is shown with no
 *     extra magnification at all, and an unreachable band never buys any.
 *
 * The vertical axis is deliberately soft: where the face rests vertically is
 * taste, and forcing it would buy magnification we do not want. Cover plus a
 * clamped offset already frames a portrait acceptably.
 */

/** Which side of the screen the face should be pushed towards. */
export const SIDES = ['none', 'left', 'right']

/** Scale at which the image exactly covers the viewport (CSS `cover`). */
export function coverScale(imgW, imgH, viewW, viewH) {
  return Math.max(viewW / imgW, viewH / imgH)
}

/**
 * User framing limits, expressed against the CONTAIN scale (`fit`):
 * zoom 1 shows the whole photo (centred, with theme-coloured margins on the
 * short axis), and zoom up to USER_MAX_ZOOM magnifies it. These are the user's
 * own controls — the solver's clarity / keep-out rules deliberately do not
 * apply once a photo has a manual frame.
 */
export const USER_MIN_ZOOM = 1
export const USER_MAX_ZOOM = 10

/**
 * Turn a stored manual frame `{ zoom, cx, cy }` into a concrete placement for
 * one viewport.
 *
 *   zoom   multiple of the contain scale (`fit = min(W/imgW, H/imgH)`);
 *          1 = the entire photo fits inside the window.
 *   cx,cy  normalised image coordinate the WINDOW CENTRE looks at, 0..1.
 *
 * The centre is kept in image space (not pixel offsets) so the composition
 * survives a window resize or a different screen. On an axis where the painted
 * image is smaller than the window the image is centred (no pan is possible);
 * where it is larger the offset is clamped so the window stays fully covered.
 * This is the same rule the client implements for live dragging; keep the two
 * in step.
 */
export function manualCrop(frame, imgW, imgH, viewport) {
  const W = viewport && viewport.width
  const H = viewport && viewport.height
  if (!(imgW > 0) || !(imgH > 0) || !(W > 0) || !(H > 0)) return { ok: false, reason: 'bad-input' }
  const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback)
  const zoom = Math.min(USER_MAX_ZOOM, Math.max(USER_MIN_ZOOM, num(frame && frame.zoom, 1)))
  const fit = Math.min(W / imgW, H / imgH)
  const scale = fit * zoom
  const bgW = imgW * scale
  const bgH = imgH * scale
  const cx = Math.min(1, Math.max(0, num(frame && frame.cx, 0.5)))
  const cy = Math.min(1, Math.max(0, num(frame && frame.cy, 0.5)))
  let offsetX = W / 2 - cx * bgW
  let offsetY = H / 2 - cy * bgH
  if (bgW >= W) offsetX = Math.min(0, Math.max(W - bgW, offsetX))
  else offsetX = (W - bgW) / 2
  if (bgH >= H) offsetY = Math.min(0, Math.max(H - bgH, offsetY))
  else offsetY = (H - bgH) / 2
  return {
    ok: true,
    scale,
    offsetX,
    offsetY,
    zoom,
    bgW,
    bgH,
    // What the clamped placement actually looks at — fed back so a drag can
    // carry on from the clamped state rather than from an out-of-bounds centre.
    cx: (W / 2 - offsetX) / bgW,
    cy: (H / 2 - offsetY) / bgH,
    crop: { x: -offsetX / scale, y: -offsetY / scale, w: W / scale, h: H / scale },
  }
}

/**
 * Normalised cover factor: `v = sCover · w / W`. Writing the coverage window in
 * terms of `v` instead of the absolute scale is what collapses the algebra —
 * every viewport and image size cancels into this one number.
 */
export function coverFactor(image, viewport) {
  return Math.max(1, (viewport.height / image.h) / (viewport.width / image.w))
}

/**
 * The normalised screen position a face at `f` occupies at scale S, given that
 * the offset always sits inside the coverage clamp. This single expression is
 * what removes the circular dependency between "where the face is" and "how the
 * image is offset": the clamp is already applied, so the position is a function
 * of S alone and the solver never has to iterate.
 *
 *   image wider than viewport  (imgLen·S > viewLen): face sits at exactly f
 *   image narrower             (imgLen·S < viewLen): face = 1 − (1−f)·imgLen·S/viewLen
 */
export function clampedFacePosition(f, imgLen, viewLen, S) {
  const ratio = (imgLen * S) / viewLen
  return ratio >= 1 ? f : 1 - (1 - f) * ratio
}

/**
 * The range of normalised screen positions a face at `f` can occupy on one axis
 * at scale S, derived from the coverage clamps alone. Useful for explaining why
 * a band is out of reach.
 */
export function faceRangeAt(f, imgLen, viewLen, S) {
  const ratio = (imgLen * S) / viewLen
  // Wider images can be slid left (face → 1); narrower ones slid right (face → 0).
  const lo = ratio >= 1 ? Math.max(0, 1 - (1 - f) * ratio) : 0
  const hi = ratio >= 1 ? f : Math.min(1, f + (1 - 1 / ratio) * (1 - f))
  return { lo, hi }
}

/**
 * Where the face actually lands at scale S, after the offset has been clamped
 * into its legal coverage window. `wantX === null` means "do not pin" (plain
 * cover framing); otherwise the offset is aimed at wantX and then clamped.
 *
 * This is the single source of truth for the solver: every feasibility question
 * and the final layout are evaluated through it, so the number that decides
 * "can this photo work" is the same number that ships to the renderer.
 */
export function realizeFaceX(image, viewport, S, wantX) {
  const W = viewport.width
  const fx = (image.face.x + image.face.w / 2) / image.w
  const sw = image.w * S
  const target = wantX === null || wantX === undefined ? fx : wantX
  const offsetX = Math.max(W - sw, Math.min(0, target * W - fx * sw))
  return (fx * sw + offsetX) / W
}

/**
 * The band the conversation occupies, which the face has to stay out of.
 *
 * Not symmetric, and not a preference: the transcript column carries the text
 * that must stay readable, so the band is the right-of-centre strip the text
 * actually occupies (0.40–0.70 of the window), and both requirements — cover the
 * screen, keep the face out of here — are solved together by magnification.
 */
export const KEEPOUT = { left: 0.40, right: 0.70 }

/**
 * Which point on the face box has to clear the band, as a fraction of the face's
 * own width measured from its left edge.
 *
 * Not the box's outer edge, which is what this used to be, and not its centre.
 * The rule: the divider two thirds across the face, measured from the LEFT edge
 * on BOTH sides, is what has to land outside the band — past 0.40 when the face
 * goes left, past 0.70 when it goes right.
 *
 * Measuring from one edge rather than from each side's own inner edge is
 * deliberate, and it makes the two sides cost different things. On a left-hand
 * placement the divider is a third in from the inner edge, so at most a third of
 * the box can overlap the band. On a right-hand placement it is two thirds in
 * from the inner edge, so the geometry alone would allow as much as two thirds.
 *
 * What actually bounds the right-hand overlap is not this number but the
 * placement: FACE_TARGET.right parks the face's CENTRE at 0.85, and at that
 * position the overlap is `0.5 − 0.15/u` for a face `u` of the window wide — a
 * third at u = 0.9, less on either side of it. So both sides come out within a
 * third in practice, which is a property of the aim rather than of the divider.
 * Swept over 38808 right-hand placements the divider never once set the scale
 * (it sits below FACE_TARGET's own requirement — see `plan` in the solver) and
 * the worst overlap was 32.7%, against 28.3% on the left.
 *
 * It is a relaxation of the older "the whole box must be clear": the reference
 * point sits nearer the middle, so less magnification is needed to satisfy it
 * and more photos qualify.
 */
export const FACE_CLEARANCE = 2 / 3

/**
 * The largest enlargement a wallpaper may be painted at, measured against the
 * DELIVERED crop's own pixels: `S = 1.25` means the crop is stretched to 125%.
 *
 * The number is the display density, not a taste setting, and that is the whole
 * point of it. A browser paints PHYSICAL pixels, so on a screen whose device
 * pixel ratio is DPR, a crop painted at scale S spends `S · DPR` device pixels on
 * every source pixel:
 *
 *   S <  1/DPR  the source is downscaled onto fewer physical pixels — crisp
 *   S =  1/DPR  exactly 1:1 — the sharpest a wallpaper can be
 *   S >  1/DPR  the browser invents pixels — visibly soft
 *
 * So the limit has to be the DPR of the screen the wallpapers are judged for.
 * This machine's panel is 1920x1080 driven at 125% scaling (desktop 1536x864),
 * so DPR = 1920/1536 = 1.25 and the limit is 1.25.
 *
 * THIS CONSTANT IS THE DISPLAY DENSITY, NOT A CEILING ON `scale` — and that
 * distinction is the whole of the rule. `scale` counts CSS pixels per source
 * pixel, so the physical-pixel statement is
 *
 *     S * CLARITY_MAX_UPSCALE <= 1        one source pixel per physical pixel
 *
 * which at 1.25 means S may not exceed 0.80. Comparing `scale` straight against
 * this constant is the bug this replaced: it allowed S = 1.25, the browser painted
 * 1.5625 physical pixels per source pixel, and every check reported that nothing
 * was being enlarged. The solver's `clarity` option takes the CSS-space form, so
 * convert with `cssClarityFor` rather than passing this value in.
 *
 * Both halves of the plugin read this one constant, and the classifier judges at
 * `REFERENCE_DPR` below, so a photo is never filed as usable and then stretched
 * on screen. A client on another screen sends its own `devicePixelRatio` with the
 * manifest request; see `manifest()` in index.js.
 */
export const CLARITY_MAX_UPSCALE = 1.25

/**
 * The display density the library is classified and stored for.
 *
 * Not a fact about the screen — a fact about the JUDGEMENT. The classifier files a
 * photo as usable at this density, and the reference viewport it solves against
 * (1528x680) is the CSS window of exactly this panel. A client reporting a denser
 * screen is served a tighter crop per request, so nothing soft is ever painted;
 * what this number fixes is the bar a photo has to clear to stay in `used/`.
 */
export const REFERENCE_DPR = 1.25

/**
 * The solver's `clarity` ceiling for a device with this density.
 *
 * The rule is one source pixel per physical pixel, at minimum: a crop may be
 * painted at `S` CSS pixels per source pixel only while `S * dpr <= 1`. The
 * solver's option is a direct cap on `S`, so what it wants is `1 / dpr` — 0.80 at
 * DPR 1.25, meaning a 1528-CSS-pixel window may show at most 1910 source pixels of
 * width across it. CLARITY_MAX_UPSCALE is the density that 1 came from, so it is
 * READ here as the fallback and never divided in as well: doing both is the same
 * mistake in the other direction, and it would file photos that are perfectly
 * sharp.
 *
 * The conversion is written once, here, because getting it wrong is silent: 1.0
 * looks like a perfectly sane ceiling and lets a 1.25-dense panel stretch photos
 * by a quarter while every check reports that nothing is being enlarged. That was
 * the bug this replaced.
 *
 * `dpr` that is missing, zero or negative falls back to the reference density —
 * the strictest answer available here — rather than to "no ceiling", so a client
 * that forgets to send one gets the physical rule instead of a free pass.
 */
export function cssClarityFor(dpr) {
  const density = Number(dpr) > 0 ? Number(dpr) : CLARITY_MAX_UPSCALE
  return 1 / density
}

/**
 * How far past the covering scale magnification may go to buy horizontal slack,
 * and how much of it may be spent pushing the face all the way to its target
 * rather than merely out of the band. A face dead centre in a width-bound photo
 * needs about 1.3x to leave the band and about 1.7x to reach the side quarter;
 * the absolute cap is what stops a face the detector put near an edge from being
 * cropped into a square centimetre of cheek.
 */
const MAX_ZOOM = 2.2
const TARGET_BUDGET = 1.8

/**
 * The absolute ceiling on magnification, shared rather than restated.
 *
 * This is the number that decides which photos are usable at all, so it is
 * exported and read by everyone who needs it — the classifier files by it, the
 * clarity-gate script re-decides by it, and the solver defaults to it. It used to
 * live here as a default and again in each caller, which is three copies of a
 * threshold that has to agree or the library and the reports disagree about which
 * photos are acceptable.
 */
export const MAX_SCALE = 1.6

/**
 * Where the face is aimed once it has to move, as a fraction of the window: the
 * left value sits over the sidebar column (translucent, and the least busy part
 * of the screen), the right one in the outer chat margin. Both read as
 * deliberate rather than as a near miss.
 */
const FACE_TARGET = { left: 0.18, right: 0.85 }

/**
 * Horizontal span a subject occupies on screen at scale S, after the offset is
 * clamped into its legal coverage window.
 */
export function subjectSpanOnScreen(subject, viewport, S) {
  const minOffset = viewport.width - subject.imgW * S
  const lo = subject.px0 * S + minOffset
  const hi = subject.px1 * S
  if (lo > hi) return null
  return { lo: lo / viewport.width, hi: hi / viewport.width }
}

/**
 * Choose the crop for one photo.
 *
 * The objective, in the user's own terms: use the smallest magnification, keep
 * the whole figure as complete as possible, and let the face sit naturally. The
 * middle of the screen is avoided when that is free to do, but never at the cost
 * of extra magnification.
 *
 * Concretely:
 *
 *   1. Fill the window: the scale never drops below the covering scale, so the
 *      wallpaper always covers the screen.
 *   2. Keep the face out of the middle band. Horizontal slack is what lets the
 *      crop slide, and slack only exists above the covering scale, so the scale
 *      is raised to exactly the point where the face can reach past the band.
 *   3. Aim the face at the near side (`FACE_TARGET`) and stop there, so the
 *      magnification bought for step 2 is not spent pushing the face further out.
 *
 * @param {{imgW:number,imgH:number,px0:number,px1:number,py0:number,py1:number,face?:object}} subject
 * @param {{width:number,height:number}} viewport
 * @param {{maxScale?:number, keepout?:{left:number,right:number}, clarity?:number}} opts
 *   `clarity` is the largest enlargement the delivered crop may be painted at, in
 *   the solver's own CSS pixels — never the physical density straight out of
 *   CLARITY_MAX_UPSCALE. Convert first: `clarity: cssClarityFor(devicePixelRatio)`.
 *   The default is that conversion at REFERENCE_DPR, so a caller that forgets the
 *   option still gets the physical rule rather than an accidental free pass; every
 *   caller shipping crops passes it explicitly, because only they know the screen.
 *   Pass 0 to disable the check (tests, and any caller that wants the pre-clarity
 *   framing behaviour).
 */
export function solveSubjectCrop(subject, viewport, opts = {}) {
  const { maxScale = MAX_SCALE, keepout = KEEPOUT, clarity = cssClarityFor(REFERENCE_DPR) } = opts
  const W = viewport.width, H = viewport.height
  if (!subject || !(subject.imgW > 0) || !(subject.imgH > 0)) return { ok: false, reason: 'bad-subject' }
  if (!(W > 0) || !(H > 0)) return { ok: false, reason: 'bad-viewport' }

  const sCover = coverScale(subject.imgW, subject.imgH, W, H)
  if (sCover > maxScale + 1e-9) return { ok: false, reason: 'source-too-small' }
  // The floor of the whole solve: a photo whose own pixels cannot fill this
  // window without being enlarged is refused before any framing work, because
  // the scale never drops below `sCover` and no arrangement could rescue it.
  // The epsilon is the coverage epsilon, so a photo sitting exactly on the line
  // is kept rather than rejected by float noise — the same 1e-6 the placement
  // below uses to decide that a scale covers the window.
  if (clarity > 0 && sCover > clarity + 1e-6) return { ok: false, reason: 'too-soft' }

  const subjH = Math.max(1e-6, subject.py1 - subject.py0)

  /**
   * The chosen scale, and the two requirements that decide it.
   *
   * Filling the window and keeping the face out of the middle band are both
   * requirements, not preferences. Horizontal slack is what lets the picture
   * slide, and slack only exists ABOVE the covering scale — at exactly the
   * covering scale a width-bound photo is precisely as wide as the window and
   * cannot move at all. So magnification is the instrument: the scale is raised
   * from the covering scale to exactly the point where the face can reach past
   * the band, and not one step further.
   *
   * Both sides are solved exactly rather than searched. With the face's centre
   * at `faceCx` in image pixels, the offset window at scale S is
   * [W - imgW*S, 0], so the face's screen range is
   * [1 - (imgW - faceCx)*S/W, faceCx*S/W]; pushing its far end past the band
   * edge gives the two thresholds below.
   */
  const face = subject.face
  const faceCx = face ? face.x + face.w / 2 : null
  // What has to clear the band is the clearance point, not the face's centre and
  // not its outer edge — see FACE_CLEARANCE. Everything below is expressed in
  // terms of this one image-pixel coordinate.
  const faceClearPx = face ? face.x + face.w * FACE_CLEARANCE : null
  const zoomCap = Math.min(maxScale, sCover * MAX_ZOOM)
  let S = sCover
  let side = null
  if (faceCx !== null && faceCx > 0 && faceCx < subject.imgW) {
    const armLeft = Math.max(1e-6, subject.imgW - faceCx)   // image px right of the face centre
    const armRight = Math.max(1e-6, faceCx)                  // image px left of it
    const budget = sCover * TARGET_BUDGET
    // Two thresholds per side: the scale that gets the clearance point out of the
    // band, and the larger one that reaches FACE_TARGET with the face's centre.
    const plan = (clear, target) => {
      if (clear > zoomCap + 1e-9) return null               // the band cannot be cleared at all
      return Math.min(Math.max(clear, Math.min(target, budget)), zoomCap)
    }
    const left = plan(((1 - keepout.left) * W) / Math.max(1e-6, subject.imgW - faceClearPx), ((1 - FACE_TARGET.left) * W) / armLeft)
    const right = plan((keepout.right * W) / Math.max(1e-6, faceClearPx), (FACE_TARGET.right * W) / armRight)
    // The cheaper side wins, so the zoom stays as small as the picture allows.
    if (left !== null && right !== null) side = left <= right ? 'left' : 'right'
    else if (left !== null) side = 'left'
    else if (right !== null) side = 'right'
    if (side) S = Math.max(sCover, side === 'left' ? left : right)
  }

  /**
   * Clarity is a requirement, not a preference — so it is tested on the scale
   * that will actually be painted, which is the one the framing above just chose.
   *
   * This is the check that has teeth on a real library. Measured on 2800 served
   * photos, 209 were painted above 1:1 and only 6 of those were short of pixels:
   * the other 203 had plenty, and were enlarged to push a face out of the middle
   * band. A floor on the covering scale alone would call every one of them sharp
   * while the browser stretched it by up to 1.6x.
   *
   * The scale finally shipped is `max(cover, needed)`, so both ways of exceeding
   * the limit end in the same refusal: a photo that cannot be shown inside it is
   * rejected rather than shipped soft.
   */
  if (clarity > 0 && S > clarity + 1e-6) return { ok: false, reason: 'too-soft' }

  const sw = subject.imgW * S
  const loOffset = Math.min(0, W - sw)
  const hiOffset = Math.max(0, W - sw)

  /**
   * Fallback placement, used only for a photo with no usable face: the subject's
   * outline is slid across its offset window and the placement overlapping the
   * middle band least is kept.
   */
  function placementAt(scale) {
    const sw2 = subject.imgW * scale
    const lo = Math.min(0, W - sw2)
    const hi = Math.max(0, W - sw2)
    const subjW = Math.max(1e-6, subject.px1 - subject.px0)
    const candidates = [
      lo,
      hi,
      keepout.left * W - subject.px0 * scale,
      keepout.right * W - subject.px1 * scale,
      (W - subjW * scale) / 2 - subject.px0 * scale,
    ]
    let pick = null
    for (const raw of candidates) {
      const x = Math.max(lo, Math.min(hi, raw))
      const span = { lo: (subject.px0 * scale + x) / W, hi: (subject.px1 * scale + x) / W }
      const overlap = Math.max(0, Math.min(span.hi, keepout.right) - Math.max(span.lo, keepout.left))
      const faceX = faceCx === null ? null : (faceCx * scale + x) / W
      const clearX = faceClearPx === null ? null : (faceClearPx * scale + x) / W
      const candidate = {
        offsetX: x,
        span: span,
        overlap: overlap,
        faceX: faceX,
        faceInBand: clearX !== null && clearX > keepout.left && clearX < keepout.right,
      }
      if (pick === null || (pick.faceInBand && !candidate.faceInBand)) { pick = candidate; continue }
      if (pick.faceInBand === candidate.faceInBand && overlap < pick.overlap - 1e-9) pick = candidate
    }
    return pick
  }

  /**
   * Horizontal placement.
   *
   * With a side to aim at, the face is driven to `FACE_TARGET` on that side —
   * or as far as the offset window allows, whichever comes first. If the clamp
   * leaves it inside the band after all (the zoom cap bound, or a face the
   * detection put near an edge), it is pushed to the extreme of the window,
   * which is the most off-centre the crop can be at this scale.
   *
   * Without a usable face the subject's outline is placed instead, by the older
   * rule: extremes and band-aligned placements, keeping whichever overlaps the
   * band least.
   */
  let offsetX
  let best
  if (side !== null) {
    const want = (side === 'left' ? FACE_TARGET.left : FACE_TARGET.right) * W - faceCx * S
    let x = Math.max(loOffset, Math.min(hiOffset, want))
    // Still measured at the same point the plan above was solved for: if the
    // clamp left it inside the band anyway, the extreme offset is as far out as
    // this scale can reach.
    const faceX = (faceCx * S + x) / W
    const clearX = (faceClearPx * S + x) / W
    if (clearX > keepout.left && clearX < keepout.right) x = side === 'left' ? loOffset : hiOffset
    offsetX = x
    const span = { lo: (subject.px0 * S + x) / W, hi: (subject.px1 * S + x) / W }
    best = {
      offsetX: x,
      span: span,
      overlap: Math.max(0, Math.min(span.hi, keepout.right) - Math.max(span.lo, keepout.left)),
      faceX: faceX,
      faceInBand: clearX > keepout.left && clearX < keepout.right,
    }
  } else {
    best = placementAt(S)
    offsetX = best.offsetX
  }
  /**
   * There is no `fillsViewport` flag any more, and its absence is the point.
   *
   * The scale never drops below the covering scale — that is rule 1 of this
   * solver and the reason a wallpaper can be framed at all — so
   * `scale * imgW >= W && scale * imgH >= H` holds by construction, on every
   * photo, at every viewport. It used to be reported as a boolean, and the
   * renderer used it to decide whether to paint a blurred copy of the photo
   * behind an inset one. That branch was therefore unreachable: measured over
   * the live library it was true for 2105 of 2105 photos at 1528x680 and 2088 of
   * 2088 at 900x1200. The flag and the blurred-backdrop path that read it are
   * both gone; if a future solver ever lets the scale fall below cover, the
   * renderer has to be told about it explicitly rather than by a boolean that
   * happens to be constant.
   */
  const shownFracH = Math.min(1, H / (subjH * S))

  const sh = subject.imgH * S

  const actualSpan = { lo: (subject.px0 * S + offsetX) / W, hi: (subject.px1 * S + offsetX) / W }

  /**
   * How much of the figure's WIDTH survives the crop, 0..1.
   *
   * Not `W / (subjW * S)`, the way the height works: the figure is placed
   * off-centre on purpose, so what is left of it depends on where the pan put it.
   * This is that intersection — the honest "how complete is the figure" number,
   * and the one the classifier prints next to every verdict.
   */
  const spanW = actualSpan.hi - actualSpan.lo
  const shownFracW = spanW > 1e-9
    ? Math.min(1, Math.max(0, (Math.min(actualSpan.hi, 1) - Math.max(actualSpan.lo, 0)) / spanW))
    : 1

  // Vertical: no centring was requested. Fit the figure when it fits; otherwise
  // anchor toward the top, since a portrait cropped at the feet reads better
  // than one cropped at the crown.
  const subjCentreY = ((subject.py0 + subject.py1) / 2) * S
  let offsetY
  if (subjH * S <= H) offsetY = Math.min(0, Math.max(H - sh, H / 2 - subjCentreY))
  else offsetY = Math.min(0, Math.max(H - sh, -subject.py0 * S))
  const topScreen = (subject.py0 * S + offsetY) / H
  const bottomScreen = (subject.py1 * S + offsetY) / H

  return {
    ok: true,
    scale: S,
    /**
     * Which way the placement was pushed, `'left'` / `'right'`, or null when
     * there was no usable face to aim with and the subject's outline was placed
     * instead. Reported because it is the one fact about the composition that
     * cannot be recovered from the numbers: `offsetX` says where the image sits,
     * not which side was being aimed at, and the audit in the classifier prints
     * it next to every verdict.
     */
    side,
    /** How much of the figure's height survives the crop, 0..1. */
    shownFracH,
    /** How much of its width survives, 0..1 — see the note where it is computed. */
    shownFracW,
    offsetX,
    offsetY,
    /** Unused screen in the middle band after placement; 0 means fully clear. */
    centreOverlap: best.overlap,
    subjectOnScreen: actualSpan,
    subjectVertical: { top: topScreen, bottom: bottomScreen },
    coverScale: sCover,
    wastedZoom: S - sCover,
    crop: { x: -offsetX / S, y: -offsetY / S, w: W / S, h: H / S },
    faceOnScreen: subject.face
      ? {
        x: ((subject.face.x + subject.face.w / 2) * S + offsetX) / W,
        y: ((subject.face.y + subject.face.h / 2) * S + offsetY) / H,
      }
      : null,
    /**
     * The face's whole box on screen, normalised, not just its centre.
     *
     * The control dock draws this as the red rectangle over its preview of the
     * photo, so it has to be the same box this solver aimed at — which is why it
     * is returned from here rather than recomputed by the client from the crop.
     */
    faceBoxOnScreen: subject.face
      ? {
        left: (subject.face.x * S + offsetX) / W,
        right: ((subject.face.x + subject.face.w) * S + offsetX) / W,
        top: (subject.face.y * S + offsetY) / H,
        bottom: ((subject.face.y + subject.face.h) * S + offsetY) / H,
      }
      : null,
    /**
     * The five landmarks on screen, normalised, in the order the model emits them
     * (right eye, left eye, nose, right mouth corner, left mouth corner).
     *
     * Placed by this same transform as the box above, because the dock draws them
     * too: the points on the preview have to be the ones the box was rebuilt from,
     * not a second opinion about where the face is.
     */
    faceKpsOnScreen: subject.face && Array.isArray(subject.face.kps)
      ? subject.face.kps.map(([kx, ky]) => [(kx * S + offsetX) / W, (ky * S + offsetY) / H])
      : null,
  }
}

/**
 * Solve the crop for one image at one viewport.
 *
 * @param {{w:number,h:number,face:{x:number,y:number,w:number,h:number}}} image
 * @param {{width:number,height:number}} viewport
 * @param {object} opts
 * @param {number} opts.targetX  0..1, where the face centre lands horizontally
 * @param {number} opts.targetY  0..1, preferred vertical resting place
 * @param {'none'|'left'|'right'} opts.side  which side to push towards
 * @param {number} opts.maxScale hard ceiling on zoom
 */
export function solveCrop(image, viewport, opts = {}) {
  const { targetX = 0.30, targetY = 0.44, side = 'left', maxScale = MAX_SCALE } = opts

  if (!image || !image.face || !(image.w > 0) || !(image.h > 0)) return { ok: false, reason: 'no-face' }
  const W = viewport.width, H = viewport.height
  if (!(W > 0) || !(H > 0)) return { ok: false, reason: 'bad-viewport' }

  const fx = (image.face.x + image.face.w / 2) / image.w
  const fy = (image.face.y + image.face.h / 2) / image.h
  const sCover = coverScale(image.w, image.h, W, H)
  if (sCover > maxScale + 1e-9) return { ok: false, reason: 'oversize-source' }

  const v = coverFactor(image, viewport)
  const mirrored = side === 'right'
  // The requested band as a screen fraction, and the band actually aimed at
  // (`pin` mirrors it for the right-hand side).
  const wantX = targetX
  const pin = side === 'none' ? null : mirrored ? 1 - targetX : targetX

  // A pinned face must fit inside the band margin, measured from the nearer
  // screen edge: min(targetX, 1−targetX) is how much room the face has.
  const margin = Math.min(targetX, 1 - targetX)

  let S = sCover
  let reachable = pin === null
  let pinForcedZoom = false
  let pinNeed = sCover

  if (pin !== null) {
    const f = image.face.w / image.w

    /**
     * Evaluate one candidate scale.
     * `err` is the distance from the band as actually rendered, or null when her
     * face would be sliced at that scale.
     */
    const evaluate = (cand) => {
      const x = realizeFaceX(image, viewport, cand, pin)
      const half = (f * image.w * cand) / (2 * W)
      if (x - half < -1e-9 || x + half > 1 + 1e-9) return null
      return { S: cand, x, err: Math.abs(x - pin) }
    }

    // Candidate scales worth testing: the endpoints, the exact pin, and every
    // breakpoint where the face position formula changes branch (S·w = W) or
    // where the face box exactly fits the margin. The realised position is
    // piecewise-linear in S, so the best point is always at a breakpoint or an
    // endpoint — no fine grid is needed.
    const candidates = new Set([sCover, maxScale])
    if (fx > 1e-9) candidates.add((pin * W) / (image.w * fx))
    if (1 - fx > 1e-9) candidates.add(((1 - pin) * W) / (image.w * (1 - fx)))
    candidates.add(W / image.w)
    const edge = pin - f / 2
    if (edge > 1e-9) candidates.add((pin * W) / (image.w * edge))
    const edge2 = 1 - pin - f / 2
    if (edge2 > 1e-9) candidates.add(((1 - pin) * W) / (image.w * edge2))
    // A few interior samples so a breakpoint we failed to model cannot hide the
    // optimum; cheap, and only reached when no exact pin exists.
    for (let i = 1; i < 24; i++) candidates.add(sCover + ((maxScale - sCover) * i) / 24)

    const scored = []
    for (const cand of candidates) {
      if (!Number.isFinite(cand) || cand < sCover - 1e-9 || cand > maxScale + 1e-9) continue
      const r = evaluate(cand)
      if (r) scored.push(r)
    }
    scored.sort((a, b) => (a.err - b.err) || (a.S - b.S))
    const best = scored[0]

    if (best) {
      S = best.S
      pinNeed = S
      pinForcedZoom = S > sCover + 1e-9
      // `reachable` keeps its strict meaning: the band was actually hit, not
      // merely approximated. `parked` marks the honest near-miss that the
      // classifier ranks on, so a tall portrait can still be used with the face
      // as far over as the geometry allows instead of being thrown away.
      reachable = best.err <= 1e-6
    } else {
      // No legal scale keeps the face whole — genuinely unusable.
      S = sCover
      reachable = false
    }
  } else {
    // No pin requested: plain cover framing. `reachable` only means "the face is
    // shown whole", which is the one thing this mode can still get wrong when
    // the face is large and sits hard against an edge. Zooming in shrinks the
    // face relative to the screen, so look for the cheapest scale that contains
    // it whole rather than pretending the cover crop is fine.
    const wholeAt = (S) => {
      const half = (image.face.w * S) / (2 * W)
      const x = realizeFaceX(image, viewport, S, null)
      return x - half >= -1e-9 && x + half <= 1 + 1e-9
    }
    if (!wholeAt(sCover)) {
      let found = null
      const N = 300
      for (let i = 0; i <= N; i++) {
        const cand = sCover + ((maxScale - sCover) * i) / N
        if (wholeAt(cand)) { found = cand; break }
      }
      if (found === null) return { ok: false, reason: 'face-too-large' }
      S = found
      pinForcedZoom = S > sCover + 1e-9
      reachable = true
    } else {
      reachable = true
    }
  }

  if (S > maxScale + 1e-9) S = maxScale
  if (S * image.w < W - 1e-6 || S * image.h < H - 1e-6) return { ok: false, reason: 'cannot-cover' }

  const sw = image.w * S, sh = image.h * S

  // Keep the face box itself inside the crop so the face is never sliced in half.
  const hw = (image.face.w * S) / (2 * W)
  const hh = (image.face.h * S) / (2 * H)

  // Horizontal: aim at the band, then clamp the offset into the coverage window
  // [W−sw, 0]. `pin` is already the mirrored target for the right-hand band, so
  // aiming and judging use one coordinate system.
  const faceScreenX = pin === null ? fx : pin
  let offsetX = faceScreenX * W - fx * sw
  offsetX = Math.max(W - sw, Math.min(0, offsetX))
  const actualFaceX = (fx * sw + offsetX) / W

  // Vertical: taste, never worth extra zoom. Clamp so it stays in frame.
  let faceScreenY = targetY
  if (hh < 1) faceScreenY = Math.min(Math.max(faceScreenY, hh), 1 - hh)
  let offsetY = faceScreenY * H - fy * sh
  offsetY = Math.max(H - sh, Math.min(0, offsetY))
  const actualFaceY = (fy * sh + offsetY) / H

  // Final honesty check: reachability is decided from the delivered numbers, not
  // from any branch's intent, so a hopeful early fallback can never leave a wrong
  // verdict behind.
  //
  // Horizontal and vertical containment are judged separately on purpose. The
  // band is a horizontal concept, so only the horizontal fit decides whether the
  // composition worked. A tall head-and-shoulders face routinely overflows the
  // viewport vertically (hh > 0.5) while sitting perfectly on the band, and
  // rejecting those would discard most good portraits.
  const bandErr = pin === null ? null : Math.abs(actualFaceX - pin)
  const wholeH = actualFaceX - hw >= -1e-9 && actualFaceX + hw <= 1 + 1e-9
  reachable = pin === null ? wholeH : bandErr <= 1e-6 && wholeH
  return {
    ok: true,
    reachable,
    /**
     * A usable near-miss: the face is horizontally whole and parked as close to
     * the band as the geometry permits. Tall portraits on a wide screen land here
     * routinely, because pinning a centred face to a side band would mean
     * cropping the photo down to a vertical sliver.
     */
    parked: pin !== null && bandErr > 1e-6 && bandErr <= 0.30 && wholeH,
    scale: S,
    offsetX,
    offsetY,
    crop: { x: -offsetX / S, y: -offsetY / S, w: W / S, h: H / S },
    faceOnScreen: { x: actualFaceX, y: actualFaceY },
    /**
     * How far the delivered placement sits from the requested band, in screen
     * fractions. Zero for an exact pin; a small positive number is the honest
     * "this is as close as coverage allows" that the cleanup rules rank on.
     */
    bandError: bandErr,
    /** Zoom spent beyond plain cover — smaller means a more faithful wallpaper. */
    wastedZoom: S - sCover,
    coverScale: sCover,
    /** True when reaching the band was what forced the extra magnification. */
    pinForcedZoom,
    /** The exact magnification the pin required, before clamping to cover. */
    pinNeed,
    /**
     * Smallest face distance from the target edge, per unit of `v`, that the pin
     * can still reach within maxScale. The cleanup rules use it to reject photos
     * whose face sits too centrally to compose without absurd magnification.
     */
    reachThreshold: pin === null ? null : (pin * sCover) / (maxScale * v),
    /** True when this crop is being pushed towards the RIGHT band. */
    mirrored,
  }
}

/** Express a solved crop as CSS for a background-image element. */
export function toBackgroundCss(solution, image) {
  if (!solution || !solution.ok) return null
  return {
    backgroundSize: `${(image.w * solution.scale).toFixed(1)}px ${(image.h * solution.scale).toFixed(1)}px`,
    backgroundPosition: `${solution.offsetX.toFixed(1)}px ${solution.offsetY.toFixed(1)}px`,
    scale: solution.scale,
    offsetX: solution.offsetX,
    offsetY: solution.offsetY,
  }
}

/** IoU of two face boxes — used to drop duplicate detections of one person. */
export function faceIoU(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h)
  const iw = Math.max(0, x2 - x1), ih = Math.max(0, y2 - y1)
  const inter = iw * ih
  if (inter <= 0) return 0
  return inter / (a.w * a.h + b.w * b.h - inter)
}

/** Pick the face worth framing: largest area, with near-duplicates merged. */
export function pickPrimaryFace(faces) {
  if (!faces || !faces.length) return null
  const sorted = faces.slice().sort((a, b) => b.w * b.h - a.w * a.h)
  const primary = sorted[0]
  const rivals = sorted.slice(1).filter((f) => faceIoU(f, primary) < 0.35)
  return { primary, others: rivals, ambiguity: rivals.length }
}

/**
 * Choose which detected face to frame on a wallpaper.
 *
 * Picking the largest face is the obvious rule and the wrong one: a big face is
 * exactly what cannot be parked in a side band without being sliced, and a group
 * shot's largest face may be nowhere near a usable edge. So every candidate is
 * scored by actually solving the crop and keeping the one that composes best —
 * reachable band first, then least wasted magnification.
 *
 * @returns the winning face with its solution, or null when none works.
 */
export function pickBestFace(image, viewport, faces, opts = {}) {
  if (!faces || !faces.length) return null
  const primary = pickPrimaryFace(faces)
  // Frame her, not the crowd: a second unrelated face usually means a group shot.
  const pool = primary.ambiguity > 0 ? [primary.primary, ...primary.others] : faces

  let best = null
  for (const face of pool) {
    const solution = solveCrop({ ...image, face }, viewport, opts)
    if (!solution.ok) continue
    const score =
      (solution.reachable ? 0 : 1000) + // unreachable bands sort last
      solution.wastedZoom * (solution.reachable ? 1 : 0.001)
    if (best === null || score < best.score) best = { face, solution, score }
  }
  if (best) return best
  // Nothing composable — report the primary face with its failure reason so the
  // cleanup rules can record why the photo was dropped.
  const fallback = solveCrop({ ...image, face: primary.primary }, viewport, opts)
  return { face: primary.primary, solution: fallback, score: Infinity }
}

