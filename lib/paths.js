/**
 * Where everything lives.
 *
 * One module, because two halves of the project have to agree on it: the
 * classifier fills these folders and the plugin serves from them, and a layout
 * that is written down twice is a layout that will disagree with itself.
 *
 * The model is a drop-in inbox:
 *
 *   assets/photos/raw/       put images here — this is the only folder a user
 *                            ever writes to
 *   assets/photos/used/      images that passed, and ONLY these are served
 *   assets/photos/used/faces.json
 *                            what was detected in them, and the figure estimate
 *                            the crop is solved from
 *   assets/photos/no_used/   images that did not pass, kept so the verdict can
 *                            be looked at
 *   assets/previews/         labelled thumbnails, one per processed image: the
 *                            face, the figure, the middle band, the crop
 *
 * Nothing is copied: a run MOVES each image out of `raw/` into one of the two
 * verdict folders, so a photo exists in exactly one place and "which folder is
 * it in" is the whole state. That is what makes deleting it, re-running it, or
 * handing the folder to someone else unambiguous.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** Repository root: the directory holding package.json. */
export const ROOT = path.resolve(HERE, '..')

/** Everything the project generates, as opposed to keeps. Gitignored. */
export const STATE = path.join(ROOT, 'data')

export const ASSETS = path.join(ROOT, 'assets')
export const PHOTOS = path.join(ASSETS, 'photos')
export const RAW = path.join(PHOTOS, 'raw')
export const USED = path.join(PHOTOS, 'used')
export const NO_USED = path.join(PHOTOS, 'no_used')
export const PREVIEWS = path.join(ASSETS, 'previews')

/** The face record: what was detected, for the images in the two live folders. */
export const FACE_RECORD = path.join(USED, 'faces.json')

/** Per-run statistics, and the reject log a rerun can be compared against. */
export const REPORT = path.join(STATE, 'report.json')
export const REJECT_LOG = path.join(STATE, 'rejections.json')

/**
 * Screen-sized crops of the photos, rendered on demand and cached here.
 *
 * The originals are photographs — tens of megapixels — while the window is a
 * couple of megapixels of physical pixels. This is where the difference is
 * thrown away once instead of being decoded again on every switch. Gitignored
 * with the rest of `data/`.
 */
export const DISPLAY = path.join(STATE, 'display')

/** The detector. Shipped with the project: it is small and nothing works without it. */
export const MODEL = path.join(ROOT, 'models', 'face_detection_yunet_2023mar.onnx')

/** File extensions treated as photos, in one place for the same reason. */
export const PHOTO_EXT = ['.jpg', '.jpeg', '.png', '.webp']

/** Whether a file name looks like a photo this project can handle. */
export function isPhoto(name) {
  return PHOTO_EXT.includes(path.extname(name).toLowerCase())
}
