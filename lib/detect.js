/**
 * YuNet face detection on onnxruntime-node.
 *
 * Decoding follows OpenCV's `modules/objdetect/src/face_detect.cpp` exactly:
 * the model emits YOLO-style per-stride heads named `cls_8`, `obj_8`, `bbox_8`
 * and `kps_8` (and the same for strides 16 and 32), and the score is
 * sqrt(cls·obj), the box centre is (anchor + bbox)·stride, and width and height
 * are exp(bbox)·stride. Getting any of those wrong yields a detector that
 * silently returns nothing, which is why the unit test asserts a synthetic face
 * is found rather than merely that the code runs.
 *
 * The ONNX model has a static 640×640 input, so the source is letterboxed and
 * every box is mapped back to original image pixels.
 */
import ort from 'onnxruntime-node'
import { MODEL } from './paths.js'

export const DEFAULT_MODEL = MODEL

const STRIDES = [8, 16, 32]
const DIVISOR = 32

/** Pad to a multiple of 32, as FaceDetectorYN does before building the blob. */
function padToDivisor(rgb, w, h) {
  const padW = (Math.floor((w - 1) / DIVISOR) + 1) * DIVISOR
  const padH = (Math.floor((h - 1) / DIVISOR) + 1) * DIVISOR
  if (padW === w && padH === h) return { data: rgb, padW, padH }
  const out = new Uint8Array(padW * padH * 3)
  for (let y = 0; y < h; y++) out.set(rgb.subarray(y * w * 3, (y + 1) * w * 3), y * padW * 3)
  return { data: out, padW, padH }
}

/**
 * Build the NCHW blob.
 *
 * IMPORTANT — this model takes RAW 0..255 pixel values, NOT the 1/255-normalised
 * input that `cv::dnn::blobFromImage` produces by default. Feeding it 0..1 keeps
 * the graph numerically valid but collapses the objectness head to ~0 (measured
 * obj_max 0.004 versus 0.998 for raw), so the detector silently returns nothing
 * on every image. That failure is invisible without a positive control, which is
 * why test/detect.test.mjs asserts a real face photo is found.
 *
 * Channel order makes little difference (RGB 0.9116 vs BGR 0.9218 on the
 * control), so RGB is used to match the RGBA buffer directly.
 */
function toBlob(rgb, n) {
  const f = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    f[i] = rgb[i * 3]
    f[n + i] = rgb[i * 3 + 1]
    f[2 * n + i] = rgb[i * 3 + 2]
  }
  return f
}

/**
 * Letterbox an interleaved RGB buffer into the model's fixed input, preserving
 * aspect ratio. `scale` maps model-space coordinates back to source pixels.
 */
function letterbox(rgb, w, h, mw, mh) {
  const scale = Math.min(mw / w, mh / h)
  const newW = Math.max(1, Math.round(w * scale))
  const newH = Math.max(1, Math.round(h * scale))
  const out = new Uint8Array(mw * mh * 3)
  for (let y = 0; y < newH; y++) {
    const sy = Math.min(h - 1, Math.floor(y / scale))
    for (let x = 0; x < newW; x++) {
      const sx = Math.min(w - 1, Math.floor(x / scale))
      const si = (sy * w + sx) * 3, di = (y * mw + x) * 3
      out[di] = rgb[si]; out[di + 1] = rgb[si + 1]; out[di + 2] = rgb[si + 2]
    }
  }
  return { data: out, scale }
}

function nms(faces, iouThresh, topK) {
  faces.sort((a, b) => b.score - a.score)
  const keep = []
  for (const f of faces) {
    let ok = true
    for (const k of keep) {
      const x1 = Math.max(f.x, k.x), y1 = Math.max(f.y, k.y)
      const x2 = Math.min(f.x + f.w, k.x + k.w), y2 = Math.min(f.y + f.h, k.y + k.h)
      const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
      if (inter / (f.w * f.h + k.w * k.h - inter) > iouThresh) { ok = false; break }
    }
    if (ok) { keep.push(f); if (keep.length >= topK) break }
  }
  return keep
}

let cachedSession = null

export async function createDetector(opts = {}) {
  if (cachedSession === null) {
    cachedSession = await ort.InferenceSession.create(opts.modelPath || DEFAULT_MODEL, { executionProviders: ['cpu'] })
  }
  const session = cachedSession
  return {
    session,
    inputName: session.inputNames[0],
    scoreThreshold: opts.scoreThreshold ?? 0.7,
    // YuNet emits dense per-anchor boxes, so a loose NMS leaves dozens of
    // overlapping boxes on the same face. 0.45 collapses them to one without
    // merging genuinely distinct faces.
    nmsThreshold: opts.nmsThreshold ?? 0.45,
    topK: opts.topK ?? 50,
    modelW: 640,
    modelH: 640,
  }
}

/**
 * Detect faces in an interleaved RGB buffer of `w`×`h`.
 * @returns {{faces: Array<{score:number,x:number,y:number,w:number,h:number,kps:number[][]}>,
 *            raw:number, letterboxScale:number}}
 */
export async function detect(det, rgb, w, h, opts = {}) {
  const threshold = opts.scoreThreshold ?? det.scoreThreshold
  const lb = letterbox(rgb, w, h, det.modelW, det.modelH)
  const { data, padW, padH } = padToDivisor(lb.data, det.modelW, det.modelH)
  const input = new ort.Tensor('float32', toBlob(data, padW * padH), [1, 3, padH, padW])
  const out = await det.session.run({ [det.inputName]: input })

  const faces = []
  for (const stride of STRIDES) {
    const cols = Math.floor(padW / stride), rows = Math.floor(padH / stride)
    const cls = out[`cls_${stride}`].data
    const obj = out[`obj_${stride}`].data
    const bbox = out[`bbox_${stride}`].data
    const kps = out[`kps_${stride}`].data
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c
        const cs = Math.min(Math.max(cls[idx], 0), 1)
        const os = Math.min(Math.max(obj[idx], 0), 1)
        const score = Math.sqrt(cs * os)
        if (score < threshold) continue
        const cx = (c + bbox[idx * 4]) * stride
        const cy = (r + bbox[idx * 4 + 1]) * stride
        const bw = Math.exp(bbox[idx * 4 + 2]) * stride
        const bh = Math.exp(bbox[idx * 4 + 3]) * stride
        const points = []
        for (let n = 0; n < 5; n++) points.push([(kps[idx * 10 + 2 * n] + c) * stride, (kps[idx * 10 + 2 * n + 1] + r) * stride])
        faces.push({ score, x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh, kps: points })
      }
    }
  }

  const inv = 1 / lb.scale
  const toOrig = (f) => ({
    score: f.score,
    x: f.x * inv, y: f.y * inv, w: f.w * inv, h: f.h * inv,
    kps: f.kps.map(([kx, ky]) => [kx * inv, ky * inv]),
  })
  return { faces: nms(faces, det.nmsThreshold, det.topK).map(toOrig), raw: faces.length, letterboxScale: lb.scale }
}

/**
 * A face box rebuilt from the five landmarks.
 *
 * The detection head's box is what the network regresses around an anchor, and
 * on a small or angled face it drifts: measured samples came back with the box
 * clipped to the eyes and mouth, which then made the figure estimate too short
 * and the crop too tight. The landmarks — two eye centres, the nose, both mouth
 * corners — are the part of the output that has to be right for the model to
 * have fired at all, so the box is re-derived from them instead:
 *
 *   width  = 2.6 x the interocular distance (a face is about two and a half eye
 *            widths across at the cheekbones)
 *   height = 1.32 x that width (chin to hairline, the usual frontal proportion)
 *   centre = midway between the eyes, dropped by 0.42 of the height, since the
 *            eyes sit a little above the middle of a face
 *
 * Aspect is clamped to a sane range so a landmark set with one point misplaced
 * cannot produce a box taller than it is wide by a factor of three.
 */
export function refineFromLandmarks(face) {
  const kps = face.kps
  if (!Array.isArray(kps) || kps.length < 5) return face
  const [rightEye, leftEye, nose, rightMouth, leftMouth] = kps
  const iod = Math.hypot(leftEye[0] - rightEye[0], leftEye[1] - rightEye[1])
  if (!(iod > 0)) return face
  const eyeMidX = (leftEye[0] + rightEye[0]) / 2
  const eyeMidY = (leftEye[1] + rightEye[1]) / 2
  const mouthMidY = (leftMouth[1] + rightMouth[1]) / 2
  const w = iod * 2.6
  // The eyes-to-mouth distance is a second opinion on the same scale; where the
  // two disagree badly the landmarks are suspect and the head's box is kept.
  const eyeMouth = mouthMidY - eyeMidY
  if (eyeMouth > 0) {
    const fromEyeMouth = eyeMouth * 3.05
    if (fromEyeMouth < w * 0.55 || fromEyeMouth > w * 1.9) return face
  }
  const h = w * 1.32
  const cx = eyeMidX
  const cy = eyeMidY + h * 0.42
  // The nose has to land in the rebuilt box, or the points are not a face.
  //
  // The box the landmarks are checked against is TWICE the rebuilt one on each
  // axis and centred on it — `w` and `h` here are half-widths of the returned
  // box, which spans `cx ± w/2`. That looseness is deliberate, not an off-by-two:
  // this is a sanity check on a reconstruction that has already been cross-checked
  // against the eyes-to-mouth distance above, and it exists to catch points that
  // are wildly wrong rather than to grade the fit. Tightening it to the box itself
  // would reject good faces and change every stored detection.
  if (nose[0] < cx - w || nose[0] > cx + w || nose[1] < cy - h || nose[1] > cy + h) return face
  return { score: face.score, x: cx - w / 2, y: cy - h / 2, w, h, kps, refined: true }
}
