/**
 * Browser half of the face-aware wallpaper plugin.
 *
 * Delivered through the DSH client module system: `package.json` declares
 * `dsh.client { platform: 'web' }`, `exports["./client"]` names this file, and
 * the loader evaluates it as a **lazy CommonJS factory** —
 * `window.__ModuleLoader__.load({ id, factory })`, with React and the other
 * baseline libraries reaching the module through `require(...)`. The factory body
 * runs at materialization and its return value is the Cordis plugin.
 *
 * ## How the wallpaper is mounted
 *
 * The DSH shell paints an opaque `background-color` on the frame element and on
 * the sidebar/panel columns. The photo is written into `body`'s own multi-layer
 * `background-image`, so the dim veil, the wallpaper-opacity veil and the photo
 * are layers of ONE background stack and a cross-dissolve is a
 * `-webkit-cross-fade()` layer rather than an element. The shell's own
 * backgrounds are made translucent through CSS custom properties, so panels
 * become glass over the photo instead of hiding it.
 *
 * A `position: fixed` layer behind the shell is the obvious alternative, and it
 * is what this plugin first did. It costs the whole document its subpixel
 * antialiasing (ClearType): the text's compositing layer loses its opaque backing
 * and Chromium redraws every glyph in greyscale. Measured on this machine, glyph
 * edge pixels carrying colour fell from 95.2% to 0.0% — the full measurements are
 * in the note above STYLESHEET. Painting into the root background keeps the root
 * opaque, so text stays crisp.
 *
 * ## What the manifest provides
 *
 * The host precomputed, per photo, the scale and offsets that show the figure as
 * completely as possible at the smallest magnification while keeping it out of
 * the middle of the screen. The client applies those numbers verbatim: no
 * geometry runs in the browser, so what ships is what the classifier audited.
 */
window.__ModuleLoader__.load({
  id: 'dsh-face-wallpaper',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const ROUTE = '/dsh-face-wallpaper'
    const STYLE_ID = 'dsh-face-wallpaper-style'
    const TOKEN_STYLE_ID = STYLE_ID + '-tokens'
    /** The floating control dock. Declared here because STYLESHEET names it. */
    const DOCK_ID = 'dsh-face-wallpaper-dock'

    /**
     * Pixels around the dock's tab and panel that still count as "on the dock".
     *
     * The panel hangs 6px away from the tab, and that gap belongs to neither of
     * them: without slack, a pointer on its way from the tab to the panel reads as
     * leaving, and the card folds up on the way in.
     */
    const DOCK_HOVER_SLACK = 8

    /** Fallback fold-away delay, for an exit that arrives with no further move. */
    const DOCK_COLLAPSE_MS = 200

    /** Browser-side record of the photo on screen, so a load resumes there. */
    const POSITION_KEY = 'dsh-face-wallpaper.current'

    /**
     * Browser-side record of whether the carousel is paused.
     *
     * Pause used to be a variable in this closure, which meant it lasted exactly as
     * long as the page: every load set it back to "playing" and the carousel started
     * advancing again however deliberately it had been stopped. The photo on screen
     * already survives a reload, and being stopped is the same kind of fact about
     * the session, so it is stored the same way — the browser's copy first because
     * it is certainly this window's, and the settings document beside it as the
     * durable record.
     */
    const PAUSE_KEY = 'dsh-face-wallpaper.paused'

    /**
     * Manual framing limits, mirroring `USER_MIN_ZOOM`/`USER_MAX_ZOOM` in
     * lib/geometry.js. `zoom` is a multiple of the contain scale: 1 shows the
     * whole photo, 10 is the deepest magnification the preview will offer. The
     * host clamps the stored value with the same bounds.
     */
    const USER_MIN_ZOOM = 1
    const USER_MAX_ZOOM = 10
    /** Zoom sensitivity per wheel pixel (exponential, so a notch feels the same at every zoom). */
    const WHEEL_ZOOM_RATE = 0.0015

    /**
     * Transport icons, as bare paths on a 16x16 grid.
     *
     * Inline SVG rather than the media-control characters (U+23EE and friends):
     * on Windows those come from a colour-emoji font, so they arrive as a fixed
     * blue pictogram that ignores `currentColor` and cannot be sized or tinted to
     * match the dock.
     */
    const ICONS = {
      prev: ['M13 3.2 6.2 8 13 12.8Z', 'M3.6 3.2h1.7v9.6H3.6Z'],
      next: ['M3 3.2 9.8 8 3 12.8Z', 'M10.7 3.2h1.7v9.6h-1.7Z'],
      play: ['M5.2 3.2 13.2 8 5.2 12.8Z'],
      pause: ['M4.8 3.2h2.3v9.6H4.8Z', 'M8.9 3.2h2.3v9.6H8.9Z'],
      trash: ['M6.3 2.1h3.4v1.3H6.3Z', 'M2.7 4.1h10.6v1.5H2.7Z',
        'M3.9 6.4h8.2l-.6 6.8a1.2 1.2 0 0 1-1.2 1.1H5.7a1.2 1.2 0 0 1-1.2-1.1Z'],
    }

    /**
     * A 1x1 transparent GIF, and the length of the cross-dissolve.
     *
     * The dissolve rides inside the background stack rather than on an element
     * of its own — `-webkit-cross-fade(outgoing, this, 0%..100%)` is a layer that
     * fades to nothing above the incoming photo. An element would have to be a
     * full-viewport composited layer, which is what costs the document its
     * subpixel text rendering (see the note in STYLESHEET); a background layer
     * costs nothing but a repaint.
     */
    const TRANSPARENT_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=='
    const FADE_MS = 520

    /**
     * How the text polarity is decided, and why it is not measured here anymore.
     *
     * It used to be: the photo was painted onto a 24x24 canvas at paint time and
     * the pixels were read back. That answered "which ink reads better for THIS
     * crop" and nothing else — the answer existed only at paint time, so "which of
     * my 2000 photos want white text" had no answer anywhere, and the dark/light
     * modes need that answer for the whole library before the carousel reaches it.
     *
     * So the measurement moved to the host (`lib/tone.js`, `lib/measure.js`), which
     * reads the same three bands off each photo once and stores the number beside
     * it. What is left here is one line of arithmetic that turns that number into
     * an ink — see `liveInk` — and it is the same line the host's own tests check
     * against the arithmetic this file used to run.
     *
     * `TONE_THRESHOLD_FALLBACK` is only for a manifest that predates the field:
     * the host sends the real number, so the two cannot drift.
     */
    const TONE_THRESHOLD_FALLBACK = 0.5

    /** Client-side fallback while the host has not been restarted with the
     *  `cardOpacity` default yet; 1 keeps the stock theme. */
    const CARD_ALPHA_FALLBACK = 1

    /**
     * Which theme tokens each opacity slider rewrites.
     *
     * The window shells (frame, sidebar, chat column, right panel) and the
     * surfaces above them (cards, the composer, the thinking blocks, buttons)
     * are all opaque and all take their colour from a token, so one override per
     * token reaches every one of them at once — and keeps working when a rebuild
     * renames the classes. Deliberately absent: the menu, modal and inline-code
     * tokens. Those sit over the photo on their own layer and read better solid.
     */
    const TOKEN_GROUPS = [
      {
        alphaVar: '--dshwxy-panel-alpha',
        tokens: ['--dsw-alias-bg-base', '--dsw-specific-sidebar-fill'],
      },
      {
        alphaVar: '--dshwxy-card-alpha',
        tokens: [
          // Cards and layers
          '--dsw-alias-bg-layer-1',
          '--dsw-alias-bg-layer-2',
          '--dsw-alias-bg-layer-3',
          '--dsw-alias-bg-module-platform',
          '--dsw-alias-bg-multi-select',
          '--dsw-alias-bg-skeleton',
          // Buttons and controls
          '--dsw-alias-button-elevated-fill',
          '--dsw-alias-button-floating-fill',
          '--dsw-alias-button-floating-hover',
          '--dsw-alias-button-primary-dimmed',
          '--dsw-alias-button-ghost-active-fill',
          '--dsw-alias-button-tool-bar-fill',
          '--dsw-alias-button-tool-bar-fill-invisible',
          '--dsw-alias-interactive-bg-hover-solid',
          // Bubbles, composer, menus, sidebar items
          '--dsw-specific-bubble',
          '--dsw-specific-bubble-highlight',
          '--dsw-specific-input-major',
          '--dsw-specific-selector',
          '--dsw-specific-menu',
          '--dsw-specific-tip',
          '--dsw-specific-login-input',
          '--dsw-specific-sidebar-nav-item-active',
          '--dsw-specific-sidebar-nav-item-active-accent',
          '--dsw-specific-sidebar-nav-item-hover',
          // Markdown surfaces
          '--dsw-alias-markdown-code-block',
          '--dsw-alias-markdown-code-block-banner',
          '--dsw-alias-markdown-code-segment-selected',
          '--dsw-alias-markdown-code-segment-unselected',
          '--dsw-alias-markdown-inline-code',
          '--dsw-alias-markdown-citation',
          '--dsw-alias-markdown-tag',
          '--dsw-alias-markdown-placeholder',
          '--dsw-alias-fill-tsp-secondary',
        ],
      },
    ]

    /**
     * Translucency is expressed entirely through CSS variables so settings can
     * change without rebuilding a rule, and the stock theme is restored by
     * removing the variables.
     */
    const STYLESHEET = `
/* The wallpaper is painted as the BODY'S OWN BACKGROUND, not as a fixed layer
 * underneath it.
 *
 * A fixed wallpaper layer costs the whole document its subpixel antialiasing.
 * Measured on this machine (DPR 1.25, Chromium/Windows, white 26px bold text on
 * rgba(21,21,23,.2) over a neutral grey wallpaper, counting glyph-edge pixels
 * whose R/G/B channels differ by >= 6):
 *
 *   fixed layer + translucent panels  ->  0.0% coloured edges, max chroma 1
 *   body background + translucent panels ->  95.2% coloured edges, max chroma 125
 *
 * The trigger is not translucency — translucent panels over an opaque root keep
 * colour rendering at 44%+ — it is the text's compositing layer losing its
 * opaque backing, which is what a separately composited fixed layer under a
 * translucent panel causes. Chromium did the same thing to its own DevTools
 * panels in commit c28047f (2017), whose entire fix was adding an opaque
 * background-color to them.
 *
 * Painting the photo as the root background keeps the photo visible, keeps the
 * panels translucent, and keeps the glyphs coloured. Everything else the
 * renderer needs is expressible in the multi-layer background shorthand: the
 * dim and opacity veils are gradient layers above the photo, and the blurred
 * fill is a pre-blurred copy below it (baked on a canvas — a CSS filter would
 * reintroduce the very compositing layer this is avoiding).
 *
 * The body keeps the theme's own colour underneath, so a photo that cannot fill
 * the window fades into the theme instead of into black. */
body {
  background-color: var(--dsw-alias-bg-base) !important;
  background-repeat: no-repeat !important;
}
/* Translucency is generated at runtime — see TOKEN_GROUPS and refreshTokens.
 * The theme's colour tokens are captured on the body element, where the theme
 * declares them, and re-emitted on #root as translucent colours. Matching the
 * shells by class name does not survive a rebuild (the hashes change); the
 * tokens do, and one override reaches every element that reads them, including
 * the composer's gradient, which is built from the same token. */
/* ── the on-screen control dock ─────────────────────────────────────────────
 *
 * Small on purpose. A fixed element that covers the page is what costs the
 * document its subpixel text rendering (see the note at the top), so the dock is
 * a narrow tab in the margin plus a panel that only exists while it is open.
 * The tab stays put and the panel slides out beside it, which keeps the hover
 * target under the pointer instead of moving it away. */
#${DOCK_ID} {
  position: fixed;
  z-index: 30;
  font: 12px/1.5 var(--dsw-font-family, system-ui, sans-serif);
  color: var(--dsw-alias-label-primary);
}
#${DOCK_ID} .dshwxy-tab {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  width: 22px;
  height: 96px;
  cursor: grab;
  user-select: none;
  writing-mode: vertical-rl;
  letter-spacing: 2px;
  border-radius: 8px;
  color: var(--dsw-alias-label-secondary);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 72%, transparent);
  border: 1px solid var(--dsw-alias-border-l1);
  opacity: 0.5;
  transition: opacity 200ms ease;
}
#${DOCK_ID}:hover .dshwxy-tab { opacity: 1; }
#${DOCK_ID}[data-edge="top"] .dshwxy-tab,
#${DOCK_ID}[data-edge="bottom"] .dshwxy-tab { writing-mode: horizontal-tb; width: 96px; height: 22px; }
#${DOCK_ID} .dshwxy-panel {
  position: absolute;
  width: 252px;
  max-height: 76vh;
  overflow-y: auto;
  padding: 10px 12px 12px;
  box-sizing: border-box;
  border-radius: 12px;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 88%, transparent);
  border: 1px solid var(--dsw-alias-border-l1);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.38);
  opacity: 0;
  pointer-events: none;
  transition: opacity 180ms ease, transform 180ms ease;
}
#${DOCK_ID}[data-open="true"] .dshwxy-panel { opacity: 1; pointer-events: auto; transform: none; }
#${DOCK_ID}[data-edge="right"] .dshwxy-panel { right: 28px; top: 0; transform: translateX(12px); }
#${DOCK_ID}[data-edge="left"] .dshwxy-panel { left: 28px; top: 0; transform: translateX(-12px); }
#${DOCK_ID}[data-edge="top"] .dshwxy-panel { top: 28px; left: 0; transform: translateY(-12px); }
#${DOCK_ID}[data-edge="bottom"] .dshwxy-panel { bottom: 28px; left: 0; transform: translateY(12px); }
#${DOCK_ID} .dshwxy-dock-title { display: flex; align-items: center; justify-content: space-between;
  font-weight: 600; margin-bottom: 8px; cursor: grab; }
#${DOCK_ID} .dshwxy-dock-status { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--dsw-alias-label-secondary); margin-bottom: 4px; }
#${DOCK_ID} .dshwxy-jump {
  width: 52px;
  padding: 2px 4px;
  box-sizing: border-box;
  font: inherit;
  text-align: center;
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 70%, transparent);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 6px;
}
#${DOCK_ID} .dshwxy-jump:focus { outline: none; border-color: var(--dsw-alias-border-l3); }
/* The spinners eat half of a 52px box; the arrows and the keyboard still work. */
#${DOCK_ID} .dshwxy-jump::-webkit-outer-spin-button,
#${DOCK_ID} .dshwxy-jump::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
#${DOCK_ID} .dshwxy-dock-message { font-size: 11px; color: var(--dsw-alias-label-secondary); margin-bottom: 8px; overflow-wrap: anywhere; }
#${DOCK_ID} .dshwxy-dock-message[hidden] { display: none; }
#${DOCK_ID} .dshwxy-dock-row { display: flex; align-items: center; gap: 8px; min-height: 26px; margin-top: 6px; }
#${DOCK_ID} .dshwxy-dock-row > label { flex: 0 0 82px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
#${DOCK_ID} .dshwxy-dock-ctl { flex: 1; display: flex; align-items: center; gap: 6px; min-width: 0; }
#${DOCK_ID} .dshwxy-dock-ctl input[type=range] { flex: 1; min-width: 60px; }
#${DOCK_ID} .dshwxy-num { flex: 0 0 54px; width: 54px; text-align: right; font-size: 11px; font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; padding: 2px 4px; }
#${DOCK_ID} .dshwxy-unit { flex: 0 0 14px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
#${DOCK_ID} select, #${DOCK_ID} input[type=text] {
  flex: 1; min-width: 0; font-size: 11px; padding: 2px 4px;
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px;
}
#${DOCK_ID} .dshwxy-btn { font-size: 11px; padding: 3px 9px; cursor: pointer; border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary); }
#${DOCK_ID} .dshwxy-btn:hover { background: var(--dsw-alias-bg-layer-3); }
/* The transport row is icons only, and they carry no surface of their own: the
 * dock's own panel would otherwise show a stack of button-sized rectangles. */
#${DOCK_ID} .dshwxy-transport { display: flex; align-items: center; gap: 2px; margin-top: 6px; }
#${DOCK_ID} .dshwxy-iconbtn { display: inline-flex; align-items: center; justify-content: center;
  width: 26px; height: 24px; padding: 0; cursor: pointer; border: 0; background: none;
  color: var(--dsw-alias-label-secondary); }
#${DOCK_ID} .dshwxy-iconbtn:hover { color: var(--dsw-alias-label-primary); background: none; }
#${DOCK_ID} .dshwxy-iconbtn:active { color: var(--dsw-alias-brand-primary); }
#${DOCK_ID} .dshwxy-iconbtn svg { display: block; fill: currentColor; }
#${DOCK_ID} .dshwxy-iconbtn.dshwxy-danger:hover { color: #ff5f56; }
/* The transport icons carry no surface, so the one that is a STATE rather than an
 * action says so with a ring: while the carousel is paused the pause button keeps
 * its ring, and the status line leads with 已暂停. Without either, "two bars" and
 * "triangle" are a coin toss for anyone who did not write it. */
#${DOCK_ID} .dshwxy-iconbtn[data-active="true"] { color: var(--dsw-alias-label-primary);
  box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l3); border-radius: 6px; }
/* The preview of the wallpaper on screen, with the two boxes the solver works
 * with drawn over it: the face in red, the middle band in the classifier's cyan.
 * Painted as a background rather than an <img> so the framing is the live one —
 * the same numbers the body's background layer uses, scaled down. */
#${DOCK_ID} .dshwxy-peek { position: relative; width: 100%; margin: 2px 0 8px; border-radius: 8px;
  overflow: hidden; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1);
  background-color: var(--dsw-alias-bg-layer-2); background-repeat: no-repeat;
  cursor: grab; touch-action: none; user-select: none; }
#${DOCK_ID} .dshwxy-peek[data-dragging="true"] { cursor: grabbing; }
/* Shown only when the photo on screen has a manual frame — see syncPeek. */
#${DOCK_ID} .dshwxy-peek-reset { display: none; position: absolute; top: 4px; right: 4px; z-index: 2;
  padding: 0 6px; font-size: 10px; line-height: 17px; cursor: pointer; border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, 0.35); background: rgba(0, 0, 0, 0.55); color: #fff; }
#${DOCK_ID} .dshwxy-peek-reset:hover { background: rgba(0, 0, 0, 0.78); }
#${DOCK_ID} .dshwxy-peek[data-manual="true"] .dshwxy-peek-reset { display: block; }
#${DOCK_ID} .dshwxy-peek-band { position: absolute; top: 0; bottom: 0; box-sizing: border-box;
  background: rgba(0, 229, 255, 0.18); border-left: 1px solid rgba(0, 229, 255, 0.9);
  border-right: 1px solid rgba(0, 229, 255, 0.9); }
#${DOCK_ID} .dshwxy-peek-face { position: absolute; box-sizing: border-box;
  border: 1.5px solid #ff2d55; border-radius: 2px; }
#${DOCK_ID} .dshwxy-peek-kp { position: absolute; width: 4px; height: 4px; margin: -2px 0 0 -2px;
  border-radius: 50%; background: #ff2d55; box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.55); }
#${DOCK_ID} .dshwxy-peek-clear { position: absolute; top: 0; bottom: 0; width: 0;
  border-left: 1.5px dashed rgba(255, 45, 85, 0.9); }
#${DOCK_ID} .dshwxy-dock-btns { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
/* Three mutually exclusive choices, side by side. A <select> would need a click to
 * open and a second to pick, which is the whole reason this is not one. The active
 * choice is inverted rather than tinted: it has to be readable at 11px against a
 * photo showing through the panel. */
#${DOCK_ID} .dshwxy-choice { display: flex; gap: 4px; flex: 1; }
#${DOCK_ID} .dshwxy-choice button { flex: 1 1 0; min-width: 0; font-size: 11px; padding: 3px 0;
  cursor: pointer; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1);
  background: none; color: var(--dsw-alias-label-secondary); }
#${DOCK_ID} .dshwxy-choice button:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l3); }
#${DOCK_ID} .dshwxy-choice button[data-active="true"] { background: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); font-weight: 600; }
/* The ink a photo is getting WITHOUT the user having pinned it — 自动 when a mode
 * is deciding. Marked rather than filled, because an inverted button reads as "you
 * chose this" and this button is precisely the one the user did not choose. */
#${DOCK_ID} .dshwxy-choice button[data-implied="true"] { border-style: dashed;
  border-color: var(--dsw-alias-border-l3); color: var(--dsw-alias-label-primary); }
`

    function ensureStyle() {
      let el = document.getElementById(STYLE_ID)
      if (!el) {
        el = document.createElement('style')
        el.id = STYLE_ID
        document.head.appendChild(el)
      }
      el.textContent = STYLESHEET
    }

    /**
     * `rgb(r, g, b)` / `color(srgb r g b)` -> `rgba(..., a)`, for the
     * wallpaper-opacity veil. Falls back to a neutral dark when the theme hands
     * back a form this does not know, which is still better than dropping the
     * veil and flashing a fully opaque wallpaper.
     */
    function withAlpha(color, alpha) {
      const rgb = /^rgba?\(([^)]+)\)$/.exec(color)
      if (rgb) {
        const parts = rgb[1].split(',').map((x) => parseFloat(x))
        return 'rgba(' + parts[0] + ', ' + parts[1] + ', ' + parts[2] + ', ' + alpha + ')'
      }
      const srgb = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(color)
      if (srgb) {
        const to255 = (x) => Math.round(parseFloat(x) * 255)
        return 'rgba(' + to255(srgb[1]) + ', ' + to255(srgb[2]) + ', ' + to255(srgb[3]) + ', ' + alpha + ')'
      }
      return 'rgba(21, 21, 23, ' + alpha + ')'
    }

    /**
     * Parse a CSS colour into `[r, g, b, a]`, or null for a form this does not
     * know.
     *
     * Covers what this theme actually declares — `#rgb`, `#rrggbb`, `#rrggbbaa`,
     * and the `rgb()`/`rgba()` the browser hands back from a computed style.
     * Anything else returns null so callers leave that token alone rather than
     * guessing at a replacement for it.
     */
    function parseColour(value) {
      const hex = /^#([0-9a-f]+)$/i.exec(value)
      if (hex) {
        const h = hex[1]
        const byte = (i) => parseInt(h.length <= 4 ? h[i] + h[i] : h.slice(i * 2, i * 2 + 2), 16)
        if (h.length === 3 || h.length === 4) return [byte(0), byte(1), byte(2), h.length === 4 ? byte(3) / 255 : 1]
        if (h.length === 6 || h.length === 8) return [byte(0), byte(1), byte(2), h.length === 8 ? byte(3) / 255 : 1]
        return null
      }
      const rgb = /^rgba?\(([^)]+)\)$/i.exec(value)
      if (rgb) {
        const parts = rgb[1].trim().split(/[\s,/]+/).filter(Boolean).map(Number)
        if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) {
          return [parts[0], parts[1], parts[2], parts.length > 3 && Number.isFinite(parts[3]) ? parts[3] : 1]
        }
      }
      return null
    }

    /** WCAG relative luminance of an sRGB triple. */
    function luminance(r, g, b) {
      const lin = (c) => {
        const s = Math.min(255, Math.max(0, c)) / 255
        return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
      }
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
    }

    /** The same colour with its channels turned end for end, alpha untouched. */
    function invertColour(value) {
      const c = parseColour(value)
      if (!c) return null
      const flip = (x) => Math.round(Math.min(255, Math.max(0, 255 - x)))
      return 'rgba(' + flip(c[0]) + ', ' + flip(c[1]) + ', ' + flip(c[2]) + ', ' + c[3] + ')'
    }

    /** Text tokens: the ones whose colour is ink the user reads. */
    const TEXT_TOKEN = /^--dsw-(?:alias|specific)-[a-z0-9-]*(?:label|text)[a-z0-9-]*$/
    /**
     * …minus the exceptions, which are exceptions for a reason:
     *
     *  - `brand`: the accent is the user's choice, not the photo's, and the
     *    accent's own fill does not turn over with the wallpaper;
     *  - `foreground` / `inverted`: dark ink that already sits on a light fill
     *    (the primary button). That fill stays light in both polarities, so this
     *    ink has to stay dark in both as well.
     */
    const TEXT_TOKEN_SKIP = /brand|foreground|inverted|invert/
    /** Borders and hairlines, which are drawn in the polarity's own ink. */
    const BORDER_TOKEN = /^--dsw-(?:alias|specific)-[a-z0-9-]*border[a-z0-9-]*$/

    /**
     * The polarity the theme already has, read off the surface it paints behind
     * its text: 'white' when that surface is dark (the stock dark theme), 'black'
     * when it is light.
     *
     * Everything the wallpaper-driven polarity does is measured against this. When
     * the wanted polarity matches it, the theme is left exactly as it ships —
     * which is the common case, a dark theme and a dim photo.
     */
    function themePolarity(body) {
      const base = parseColour(body.getPropertyValue('--dsw-alias-bg-base').trim())
      if (!base) return null
      return luminance(base[0], base[1], base[2]) < 0.35 ? 'white' : 'black'
    }

    /**
     * The token overrides that turn the UI over to the other polarity.
     *
     * Text is re-emitted as white or black on a ramp whose strength comes from
     * how far each token sits from the theme's background — a distance, not a
     * rank, so tokens that share a value keep sharing it, and the primary /
     * secondary / tertiary hierarchy is reproduced without this having to know
     * which token is which. Borders are turned end for end with their alpha kept,
     * so a hairline drawn in 6% white becomes 6% black instead of disappearing.
     *
     * Coloured text is deliberately left alone: a warning is orange in either
     * polarity, and only the grey ramp means "the same ink, weaker".
     */
    function polarityRules(body, polarity) {
      const names = []
      for (let i = 0; i < body.length; i++) names.push(body[i])
      const ink = polarity === 'white' ? '255, 255, 255' : '0, 0, 0'
      const rules = []
      const labels = []
      for (const name of names) {
        const value = body.getPropertyValue(name).trim()
        if (!value) continue
        if (BORDER_TOKEN.test(name)) {
          const turned = invertColour(value)
          if (turned) rules.push(name + ': ' + turned + ' !important;')
          continue
        }
        if (!TEXT_TOKEN.test(name) || TEXT_TOKEN_SKIP.test(name)) continue
        const c = parseColour(value)
        if (!c) continue
        if (Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]) > 24) continue
        labels.push({ name: name, lum: luminance(c[0], c[1], c[2]) })
      }
      if (!labels.length) return rules
      const base = parseColour(body.getPropertyValue('--dsw-alias-bg-base').trim())
      const baseLum = base ? luminance(base[0], base[1], base[2]) : 0
      const distance = (token) => Math.abs(token.lum - baseLum)
      const widest = Math.max.apply(null, labels.map(distance)) || 1
      for (const token of labels) {
        // Exponent below 1 holds the strong end of the ramp near full strength
        // and lets the faint end fall away, which is the shape the theme's own
        // ramp has.
        const alpha = Math.min(0.95, Math.max(0.12, 0.95 * Math.pow(distance(token) / widest, 0.7)))
        rules.push(token.name + ': rgba(' + ink + ', ' + alpha.toFixed(2) + ') !important;')
      }
      return rules
    }

    /**
     * The ink the UI is currently in: `'white'`, `'black'`, or null for "however
     * the theme ships". Read by refreshTokens, written when a photo is painted.
     */
    let textPolarity = null

    /**
     * The CSS refreshTokens wrote last, so an unchanged answer is not re-emitted.
     *
     * A `<style>` assignment invalidates style for the whole document, and
     * refreshTokens is reachable from a MutationObserver on `<body>` — which the
     * wallpaper's own per-frame background writes also trip. Re-emitting an
     * identical table is therefore not a no-op but a full recalc, once per frame
     * for the length of every cross-dissolve.
     */
    let lastTokenCss = ''

    /**
     * Whether a cross-dissolve is available. `-webkit-cross-fade()` is the only
     * way to fade one photo into another from *inside* a background stack, so
     * without it the carousel changes photos in one step rather than fading out
     * the old one (never to a black gap — the photo is pre-decoded either way).
     */
    const CAN_CROSS_FADE = (() => {
      try { return window.CSS.supports('background-image', '-webkit-cross-fade(url(a), url(b), 50%)') } catch (err) { return false }
    })()

    /**
     * Rewrite the token table from the live theme.
     *
     * Regenerated rather than patched because the stock colour is only knowable
     * from the theme that is active right now, and switching light/dark changes
     * it. The original is read from `body` — which is never overridden — and
     * written to `#root`; a custom property resolves against the element that
     * declares it, so reading and writing on the same element would read back
     * the override.
     *
     * Anything unexpected is skipped rather than guessed: a token that this
     * build does not define, or that holds something other than a colour, simply
     * keeps its opaque value.
     */
    function refreshTokens() {
      const body = getComputedStyle(document.body)
      const html = getComputedStyle(document.documentElement)
      // The wallpaper can want the opposite ink to the theme's. That is one
      // decision, taken once, and every token below follows from it.
      const flip = textPolarity !== null && textPolarity !== themePolarity(body)
      const out = []
      for (const group of TOKEN_GROUPS) {
        const raw = html.getPropertyValue(group.alphaVar).trim()
        const alpha = raw === '' ? 1 : Number(raw)
        if (!(alpha < 1)) continue
        const rules = []
        for (const token of group.tokens) {
          const value = body.getPropertyValue(token).trim()
          if (!value) continue
          // `CSS` here is the browser's, not the stylesheet constant above:
          // shadowing it is what made this silently skip every token.
          try { if (!window.CSS.supports('color', value)) continue } catch (err) { continue }
          // Turning over keeps each surface's own alpha — only the end of the
          // scale its colour sits at changes.
          const source = flip ? (invertColour(value) || value) : value
          rules.push(token + ': color-mix(in srgb, ' + source + ' calc(var(' + group.alphaVar + ') * 100%), transparent) !important;')
        }
        if (rules.length) out.push('#root { ' + rules.join(' ') + ' }')
      }
      if (flip) {
        const rules = polarityRules(body, textPolarity)
        if (rules.length) out.push('#root { ' + rules.join(' ') + ' }')
      }
      // Written only when the answer actually changed.
      //
      // This is not an optimisation of the common case, it is the thing that
      // keeps the table from being rebuilt in a loop: the CSS below is what the
      // theme observer watches the document for, and a `<style>` rewrite is a
      // full-document style invalidation. `refreshTokens` reads the live theme,
      // so two consecutive calls with nothing changed between them produce
      // identical text — and assigning it again costs a recalc for no pixels.
      const css = out.join('\n')
      let el = document.getElementById(TOKEN_STYLE_ID)
      if (!css) {
        if (el) el.remove()
        lastTokenCss = ''
        return
      }
      if (el && css === lastTokenCss) return
      if (!el) {
        el = document.createElement('style')
        el.id = TOKEN_STYLE_ID
        document.head.appendChild(el)
      }
      lastTokenCss = css
      el.textContent = css
    }

    const inject = []

    function apply(ctx) {
      let settings = null
      let manifest = { items: [], viewport: null }
      let order = []
      let cursor = 0
      let timer = null
      let current = null
      /** The framing the window is showing, kept so a repaint or a dissolve can
       *  reuse it instead of re-deriving it. */
      let liveFrame = null
      /** The photo dissolving out, and how far the dissolve has run. */
      /** The photo dissolving out, with the clock reading its progress is measured
       *  from. Null when nothing is transitioning. */
      let outgoing = null
      let fadeRaf = 0
      let fadeGuard = 0
      /** The pre-blurred fill behind the photo on screen, once it exists. */
      let paintToken = 0
      /** Last position handed to savePosition, so a repaint does not rewrite it. */
      let savedFile = ''
      const state = { error: null, index: 0 }
      const disposers = []

      /** Every state change funnels here, and the dock is the only listener. */
      const emit = () => syncDock()

      function applySettings(s) {
        // Until the host knows the key (a restart is what teaches it), keep the
        // value this session already had instead of snapping back to the
        // fallback every time a POST comes back without it.
        if (s.cardOpacity === undefined) s.cardOpacity = settings ? settings.cardOpacity : CARD_ALPHA_FALLBACK
        // A direction that arrives from the settings document — another tab, or
        // the first load — has to rebuild the walk the same way the dock does.
        // The mode is the same kind of thing: it decides which photos are in the
        // walk, so a document that changed it has to re-derive the pool.
        const before = settings
        const turned = Boolean(before) && before.order !== s.order
        const repooled = Boolean(before) && (before.inkMode !== s.inkMode || before.textOverrides !== s.textOverrides)
        const redimmed = Boolean(before) && Number(before.dim) !== Number(s.dim)
        settings = s
        const root = document.documentElement
        // Both are opacity, not transparency: 0 makes the surface vanish, 1 is
        // the stock theme.
        root.style.setProperty('--dshwxy-panel-alpha', String(s.panelOpacity))
        root.style.setProperty('--dshwxy-card-alpha', String(s.cardOpacity))
        refreshTokens()
        // The dim and opacity settings are layers of the background stack, so a
        // change to either repaints the stack rather than restyling it.
        if (!s.enabled) clearWallpaper()
        else if (current) show(current)
        if (s.accent) root.style.setProperty('--dsw-alias-brand-primary', s.accent)
        else root.style.removeProperty('--dsw-alias-brand-primary')
        // The dock is placed before the settings arrive (its pose lives in the
        // browser), so a position that only exists in the settings document is
        // applied here, once, when that document turns up.
        if (dock) placeDock(readDockPose())
        // The veil is part of the ink decision, so a dim that arrived from outside
        // re-inks the photo before the repaint below reads the polarity.
        if (redimmed) syncInk()
        if (turned || repooled) resyncPool()
        emit()
      }

      /**
       * The running order for this round.
       *
       * `name` is the manifest as it arrives — `used/` sorted by file name, which
       * is NOT a timeline: exported file names often lead with a random or type
       * prefix that dominates the string sort, so this walks prefix blocks with the
       * rest of the name inside each block. `name-reverse` is that walk from the
       * far end. `time` sorts by the file's own mtime instead — for a library
       * added in batches each batch becomes one contiguous run, newest last — and
       * `time-reverse` is the newest file first.
       *
       * `shuffle` deliberately does NOT deal a shuffled round any more: it keeps
       * the name order and `next()` jumps to a random other slot (see next). The
       * dock's number is then a position in the same stable list every mode uses,
       * which is what stops it from rearranging itself when 随机 is picked — and
       * it makes 随机 a way of walking, not a different library order.
       *
       * The entries are indices into `manifest.items` and NOT positions within the
       * pool, so everything downstream — the count, the jump box, 上一张 — keeps
       * naming the same photos it always did. Narrowing the pool narrows the walk;
       * it does not renumber the library.
       */
      function buildOrder() {
        order = livePool()
        const mode = (settings && settings.order) || 'shuffle'
        if (mode === 'name-reverse') {
          order.reverse()
        } else if (mode === 'time' || mode === 'time-reverse') {
          const items = manifest.items
          // Ascending time first, ties broken by file name so the walk is
          // deterministic; `dir` flips both the time and the tie-break, which makes
          // 倒序-时间 the exact reverse of 顺序-时间 rather than "reverse with a
          // stable sort's leftovers". A missing `mtime` (an older host) reads as 0.
          const dir = mode === 'time-reverse' ? -1 : 1
          order.sort((a, b) => {
            const am = Number(items[a].mtime) || 0
            const bm = Number(items[b].mtime) || 0
            if (am !== bm) return (am - bm) * dir
            const af = items[a].file
            const bf = items[b].file
            return (af === bf ? 0 : (af < bf ? -1 : 1)) * dir
          })
        }
        cursor = 0
      }

      /**
       * Rebuild the running order, keeping the photo that is on screen.
       *
       * Called when the direction changes, and when the mode or the dim slider
       * changes the pool. Without it the sequence is only rebuilt at the end of a
       * round, so flipping 顺序/倒序 left the carousel walking the order it already
       * had — and the count, 上一张 and 下一张 all went on answering from the
       * sequence that had just been replaced.
       *
       * The history goes with it: those entries describe a walk that no longer
       * exists, and 上一张 after a flip should mean the photo before this one in the
       * NEW order, not wherever the old one happened to stop.
       *
       * Returns whether the photo on screen survived into the new walk. False
       * means the pool no longer holds it — the caller decides what to do, because
       * a mode change wants it replaced while a repaint wants it kept.
       */
      function rebuildOrder() {
        if (!manifest.items.length) return false
        const file = current ? current.file : ''
        buildOrder()
        played.length = 0
        if (!file) return false
        // Re-seat the photo in the new numbering, so the box and the count keep
        // describing what is actually on screen.
        const itemAt = manifest.items.findIndex((item) => item.file === file)
        const slot = order.indexOf(itemAt)
        if (slot < 0) return false
        cursor = slot
        state.index = cursor
        return true
      }

      /**
       * Re-derive the pool after something fixed about the photos changed: the
       * mode, a pin, or the dim slider settling.
       *
       * If the photo on screen survives, the walk simply carries on from it — the
       * user changed a filter, not the photo. If it does not, the carousel moves
       * on straight away rather than going on showing something the mode has just
       * excluded, which is the whole point of having picked a mode.
       */
      function resyncPool() {
        if (!manifest.items.length) return
        const kept = rebuildOrder()
        syncInk()
        if (!kept) next()
        restartTimer()
      }

      /**
       * Re-express the host's crop at the live viewport without deforming it.
       *
       * The host solved the composition for one fixed viewport. Stretching the
       * photo to the window with separate x and y factors only reproduces it when
       * the two aspects match; at any other window shape the figure comes out taller or
       * wider than it is. So everything is scaled by ONE factor — the larger of
       * the two ratios, which keeps the window covered — and the surplus is
       * handed back as a shift that re-centres the crop.
       *
       * `shiftX`/`shiftY` are that whole transform in one number: a coordinate in
       * SOLVED viewport pixels lands at `px * f + shiftX` in the live window. The
       * dock's preview needs exactly this, because its boxes arrive in solved
       * coordinates while the photo behind them is painted with this framing —
       * without it the box drifts off the face whenever the window has changed
       * size since the manifest was fetched.
       */
      // ── manual framing ───────────────────────────────────────────────────────
      //
      // The solver's crop is the starting point, not the last word. The preview in
      // the dock is the live window in miniature, so dragging it moves the photo
      // behind the window and the wheel zooms it — and the resulting
      // `{ zoom, cx, cy }` is stored per file in `settings.frameOverrides`. The
      // host then serves that photo from the ORIGINAL file instead of its display
      // copy: a copy only holds the solver's crop, so zooming out on it would show
      // cut-off edges rather than the rest of the photo (see lib/display.js).
      //
      // `zoom` is a multiple of the contain scale (`fit = min(W/imgW, H/imgH)`),
      // so 1 is the whole photo; `cx`/`cy` are the normalised image coordinate
      // the window centre looks at. The maths mirrors `manualCrop` in
      // lib/geometry.js — keep the two in step.

      /** The stored manual frames, `{ file: { zoom, cx, cy } }`. Empty on older hosts. */
      function frameOverrides() {
        const map = settings && settings.frameOverrides
        return map && typeof map === 'object' ? map : {}
      }

      /** The manual frame recorded for one file, or null. */
      function frameOverrideFor(file) {
        const map = frameOverrides()
        if (!Object.prototype.hasOwnProperty.call(map, file)) return null
        const f = map[file]
        return f && typeof f === 'object' ? f : null
      }

      /** Whether this entry is painted from the user's own framing (and the original file). */
      function isManual(entry) {
        if (!entry) return false
        return entry.manual === true || frameOverrideFor(entry.file) !== null
      }

      function finiteOr(value, fallback) {
        const n = Number(value)
        return Number.isFinite(n) ? n : fallback
      }

      function clamp01(value) {
        return Math.min(1, Math.max(0, value))
      }

      function normaliseFrame(frame) {
        return {
          zoom: Math.min(USER_MAX_ZOOM, Math.max(USER_MIN_ZOOM, finiteOr(frame && frame.zoom, 1))),
          cx: clamp01(finiteOr(frame && frame.cx, 0.5)),
          cy: clamp01(finiteOr(frame && frame.cy, 0.5)),
        }
      }

      /** The frame a photo is currently shown with (override first, then the manifest's own). */
      function manualFrameOf(entry) {
        const f = frameOverrideFor(entry.file) || (entry && entry.frame) || { zoom: 1, cx: 0.5, cy: 0.5 }
        return normaliseFrame(f)
      }

      /** Original pixel dimensions — `imgWidth/imgHeight` when the host sent them. */
      function originalSize(entry) {
        return {
          w: Number(entry && entry.imgWidth) || Number(entry && entry.width) || 0,
          h: Number(entry && entry.imgHeight) || Number(entry && entry.height) || 0,
        }
      }

      /**
       * Turn a manual frame into a concrete placement for the live window.
       *
       * Returns the clamped `cx`/`cy` as well as the offsets: a drag carries on
       * from what is actually on screen rather than from an out-of-bounds centre.
       * When the painted image is smaller than the window on an axis it is centred
       * there (no pan is possible), which is also how the host serves it.
       */
      function manualGeometry(frame, imgW, imgH, winW, winH) {
        if (!(imgW > 0) || !(imgH > 0) || !(winW > 0) || !(winH > 0)) return null
        const f = normaliseFrame(frame)
        const fit = Math.min(winW / imgW, winH / imgH)
        const scale = fit * f.zoom
        const bgW = imgW * scale
        const bgH = imgH * scale
        let x = winW / 2 - f.cx * bgW
        let y = winH / 2 - f.cy * bgH
        if (bgW >= winW) x = Math.min(0, Math.max(winW - bgW, x))
        else x = (winW - bgW) / 2
        if (bgH >= winH) y = Math.min(0, Math.max(winH - bgH, y))
        else y = (winH - bgH) / 2
        return {
          zoom: f.zoom,
          scale,
          bgW,
          bgH,
          x,
          y,
          cx: (winW / 2 - x) / bgW,
          cy: (winH / 2 - y) / bgH,
        }
      }

      /** The viewport the manifest was solved for (and the one faceScreen is expressed in). */
      function manifestWidth() {
        return manifest && manifest.viewport ? manifest.viewport.width : window.innerWidth
      }

      function manifestHeight() {
        return manifest && manifest.viewport ? manifest.viewport.height : window.innerHeight
      }

      /**
       * The frame to start editing an auto-framed photo from: the solver's own
       * placement, expressed as `{ zoom, cx, cy }`, so the first drag or wheel
       * continues from what is on screen instead of jumping to a default.
       */
      function initialManualFrame(entry) {
        const size = originalSize(entry)
        const vw = manifestWidth()
        const vh = manifestHeight()
        const src = entry && entry.source
        if (!src || !(src.scale > 0) || !(size.w > 0) || !(size.h > 0) || !(vw > 0) || !(vh > 0)) {
          return { zoom: 1, cx: 0.5, cy: 0.5 }
        }
        const fit = Math.min(vw / size.w, vh / size.h)
        const zoom = Math.min(USER_MAX_ZOOM, Math.max(USER_MIN_ZOOM, src.scale / fit))
        const bgW = size.w * src.scale
        const bgH = size.h * src.scale
        return normaliseFrame({
          zoom,
          cx: (vw / 2 - (Number(src.offsetX) || 0)) / bgW,
          cy: (vh / 2 - (Number(src.offsetY) || 0)) / bgH,
        })
      }

      /** The frame the preview should edit from right now. */
      function editFrame(entry) {
        const stored = frameOverrideFor(entry.file)
        if (stored) return normaliseFrame(stored)
        if (entry.manual && entry.frame) return normaliseFrame(entry.frame)
        return initialManualFrame(entry)
      }

      /**
       * The face box and landmarks in ORIGINAL image pixels.
       *
       * The manifest ships them already placed in the manifest viewport, under
       * either the solver crop (`source`) or the manual placement (`scale` /
       * `offsetX`). Inverting that transform once lets the preview re-place the
       * box under the live manual framing as the user drags or zooms.
       */
      function originalFace(entry) {
        if (!entry || !entry.faceScreen) return null
        const vw = manifestWidth()
        const vh = manifestHeight()
        let scale = 0
        let ox = 0
        let oy = 0
        if (entry.source && entry.source.scale > 0) {
          scale = Number(entry.source.scale)
          ox = Number(entry.source.offsetX) || 0
          oy = Number(entry.source.offsetY) || 0
        } else if (entry.scale > 0) {
          scale = Number(entry.scale)
          ox = Number(entry.offsetX) || 0
          oy = Number(entry.offsetY) || 0
        }
        if (!(scale > 0)) return null
        const f = entry.faceScreen
        const box = {
          x: (f.left * vw - ox) / scale,
          y: (f.top * vh - oy) / scale,
          w: ((f.right - f.left) * vw) / scale,
          h: ((f.bottom - f.top) * vh) / scale,
        }
        const kps = Array.isArray(entry.faceKpsScreen)
          ? entry.faceKpsScreen.map(([kx, ky]) => [(kx * vw - ox) / scale, (ky * vh - oy) / scale])
          : []
        return { box, kps }
      }

      /**
       * Re-express the host's crop at the live viewport without deforming it.
       *
       * The host solved the composition for one fixed viewport. Stretching the
       * photo to the window with separate x and y factors only reproduces it when
       * the two aspects match; at any other window shape the figure comes out taller or
       * wider than it is. So everything is scaled by ONE factor — the larger of
       * the two ratios, which keeps the window covered — and the surplus is
       * handed back as a shift that re-centres the crop.
       *
       * `shiftX`/`shiftY` are that whole transform in one number: a coordinate in
       * SOLVED viewport pixels lands at `px * f + shiftX` in the live window. The
       * dock's preview needs exactly this, because its boxes arrive in solved
       * coordinates while the photo behind them is painted with this framing —
       * without it the box drifts off the face whenever the window has changed
       * size since the manifest was fetched.
       *
       * A manually framed photo is the exception: its placement is defined against
       * the live window's own contain scale, so it is recomputed here directly and
       * needs none of the solver's subject-preserving shift.
       */
      function frameFor(entry, vw, vh) {
        const winW = window.innerWidth
        const winH = window.innerHeight
        if (isManual(entry)) {
          const size = originalSize(entry)
          const g = manualGeometry(manualFrameOf(entry), size.w, size.h, winW, winH)
          if (g) {
            return {
              bgW: g.bgW,
              bgH: g.bgH,
              x: g.x,
              y: g.y,
              f: 1,
              vw: winW,
              vh: winH,
              shiftX: 0,
              shiftY: 0,
              manual: true,
              scale: g.scale,
              zoom: g.zoom,
              cx: g.cx,
              cy: g.cy,
              imgW: size.w,
              imgH: size.h,
            }
          }
        }
        const f = Math.max(winW / vw, winH / vh)
        const x = placeAxis(entry.subjectOnScreen, vw * f, winW, entry.offsetX * f)
        const y = placeAxis(entry.subjectVertical, vh * f, winH, entry.offsetY * f)
        return {
          bgW: entry.width * entry.scale * f,
          bgH: entry.height * entry.scale * f,
          x: x,
          y: y,
          f: f,
          vw: vw,
          vh: vh,
          shiftX: x - entry.offsetX * f,
          shiftY: y - entry.offsetY * f,
        }
      }

      /**
       * @param span - the figure's extent along this axis in host-viewport units,
       *   or undefined when the host recorded none.
       * @param scaled - that viewport, scaled by the uniform factor.
       * @param win - the live window's extent along this axis.
       * @param base - where the host put the image's edge, already scaled.
       */
      function placeAxis(span, scaled, win, base) {
        const overflow = scaled - win
        if (overflow <= 0) return base
        // `shift` moves the scaled composition inside the window. Keeping it in
        // [-overflow, 0] shows only what the host's crop contained; keeping the
        // figure in view adds its own bounds.
        const centred = -overflow / 2
        if (!span) return base + centred
        const lo = span.lo * scaled
        const hi = span.hi * scaled
        const min = Math.max(-overflow, -lo)
        const max = Math.min(0, win - hi)
        if (min <= max) return base + Math.min(Math.max(centred, min), max)
        // The figure is wider than the window at this scale, so no shift can show
        // all of it. The host solved the placement — including how far off-centre
        // the face has to sit — so keep its placement rather than inventing one.
        // Re-centring here is what dragged a face the solver had pushed to the
        // left back into the middle of the screen.
        return base
      }

      /**
       * Paint the body's background stack for the state as it stands.
       *
       * Layer order, first painted last: the dim veil, the wallpaper-opacity
       * veil, the photo dissolving out (if a transition is running), then the
       * photo at the host-computed framing. The veils are gradients in this same
       * stack rather than elements of their own, because an extra element that
       * earns its own compositing layer is what costs the document its subpixel
       * antialiasing — see the note in STYLESHEET.
       *
       * Split out from commitShow() so a fade can repaint it once per frame
       * without re-deciding anything: the framing and the photo are both settled
       * before the first call.
       *
       * How far the dissolve has run is read off the CLOCK here rather than
       * carried in a variable, and that is what makes the transition safe to
       * abandon: a background tab gets no animation frames and timers in it are
       * throttled to about one a minute, so any repaint that happens later —
       * whatever caused it — computes the elapsed time, finds it past the end and
       * drops the outgoing layer on the spot. A half-faded ghost cannot survive a
       * repaint.
       */
      function paintStack() {
        if (!current || !liveFrame) return
        const images = []
        const sizes = []
        const positions = []
        const veil = (color) => {
          images.push('linear-gradient(' + color + ', ' + color + ')')
          sizes.push('100% 100%')
          positions.push('0 0')
        }
        const dim = settings ? Number(settings.dim) || 0 : 0
        if (dim > 0) veil('rgba(0, 0, 0, ' + dim + ')')
        const veilAlpha = settings ? 1 - (Number(settings.wallpaperOpacity) || 0) : 0
        if (veilAlpha > 0) veil(withAlpha(getComputedStyle(document.body).backgroundColor, veilAlpha))
        // The outgoing photo fades to nothing where it stands — its own size and
        // position, so the dissolve does not move it, and both photos keep their
        // own framing while they overlap.
        if (outgoing) {
          const elapsed = (performance.now() - outgoing.startedAt) / FADE_MS
          const t = Math.min(1, elapsed)
          if (t < 1) {
            // Smoothstep: a cross-dissolve reads better easing in and out than
            // ramping linearly.
            const eased = t * t * (3 - 2 * t)
            images.push('-webkit-cross-fade(url("' + outgoing.url + '"), url("' + TRANSPARENT_IMAGE + '"), ' + (eased * 100).toFixed(1) + '%)')
            sizes.push(outgoing.bgW.toFixed(1) + 'px ' + outgoing.bgH.toFixed(1) + 'px')
            positions.push(outgoing.x.toFixed(1) + 'px ' + outgoing.y.toFixed(1) + 'px')
          }
        }
        images.push('url("' + current.url + '")')
        sizes.push(liveFrame.bgW.toFixed(1) + 'px ' + liveFrame.bgH.toFixed(1) + 'px')
        positions.push(liveFrame.x.toFixed(1) + 'px ' + liveFrame.y.toFixed(1) + 'px')
        const style = document.body.style
        style.setProperty('background-image', images.join(', '), 'important')
        style.setProperty('background-size', sizes.join(', '), 'important')
        style.setProperty('background-position', positions.join(', '), 'important')
        // A manually framed photo zoomed out is SMALLER than the window on its
        // short axis; without this the default `repeat` would tile it across
        // the theme-coloured margins instead of leaving them empty.
        style.setProperty('background-repeat', 'no-repeat', 'important')
      }

      function stopFade() {
        if (fadeRaf) { cancelAnimationFrame(fadeRaf); fadeRaf = 0 }
        if (fadeGuard) { clearTimeout(fadeGuard); fadeGuard = 0 }
        outgoing = null
      }

      /**
       * The photo the panel is on.
       *
       * During a dissolve that is the INCOMING one — the photo the last navigation
       * actually landed on — and never the one dissolving away behind it. The
       * delete button and the preview both go through here, which is what keeps
       * them from disagreeing with each other and with the carousel.
       *
       * This used to return the OUTGOING photo instead, on the theory that it is
       * still most of the picture mid-transition. That cost the user a photo: a
       * fade runs for FADE_MS after every manual advance, so "next, then delete"
       * deleted the photo they had just left rather than the one they were looking
       * at, and the outgoing photo could not be deleted at all inside that window
       * because every click landed on it. Operations are ordered: a navigation
       * moves the carousel, and the next one applies to where the carousel now is,
       * not to where it just was.
       */
      function shownEntry() {
        return current
      }

      /**
       * Dissolve the photo that was on screen away, over the new one.
       *
       * Driven from script rather than by a CSS transition on a registered custom
       * property: the percentage lives inside `background-image`, which cannot be
       * transitioned, and stepping it here keeps the whole transition cancellable
       * (a resize, a deletion or a new advance mid-fade simply restarts it).
       *
       * The frames come from requestAnimationFrame; the END does not depend on
       * them — see the note in paintStack. The timer below is the second belt: it
       * settles a fade whose frames stopped arriving while the tab was hidden, so
       * that the layer is gone before the user looks at the window again rather
       * than being cleaned up by the first repaint they cause.
       */
      function startFade() {
        const started = performance.now()
        const step = () => {
          paintStack()
          if (performance.now() - started < FADE_MS) { fadeRaf = requestAnimationFrame(step); return }
          fadeRaf = 0
          outgoing = null
          paintStack()
          // The photo on screen just became the incoming one, so the preview and
          // the delete target change with it.
          emit()
        }
        fadeRaf = requestAnimationFrame(step)
        fadeGuard = setTimeout(() => {
          fadeGuard = 0
          if (fadeRaf) { cancelAnimationFrame(fadeRaf); fadeRaf = 0 }
          if (outgoing) { outgoing = null; paintStack(); emit() }
        }, FADE_MS + 250)
      }

      /**
       * Paint one manifest entry, optionally dissolving from the one on screen.
       *
       * The photo is always decoded before it is painted (see preload), so the
       * swap never lands on an empty layer: what the window shows during a
       * transition is the old photo, then both, then the new one.
       *
       * That guarantee is enforced HERE, by deferring the whole switch, and not
       * merely hoped for. A background layer whose bytes have not arrived paints
       * nothing at all, so naming a photo early does not show a blurry photo —
       * it shows whatever is UNDER the photo layer, which is the dim and opacity
       * veils over the theme's own colour. On a dark theme that is a black
       * window for as long as the fetch and the decode take, which for this
       * library (23 MP and 5.6 MB on average) is a third of a second on a local
       * server and seconds over a network.
       *
       * Painting first was defensible when the carousel pre-decoded the next
       * photo; it is not, because three ordinary paths land on a photo nothing
       * has decoded — the jump box, the photo after a deletion, and the first
       * photo of every round, which `preloadSoon` deliberately skips.
       *
       * So the switch is committed when the pixels are ready, and until then the
       * photo that is actually on screen stays the current one — which keeps
       * `shownEntry` answering with what the window shows, and therefore keeps
       * the preview and the delete button pointing at it.
       */
      function show(entry, options) {
        if (!entry) return
        const url = imageUrl(entry)
        // Claimed here rather than inside the commit: a deferred switch that is
        // overtaken by a newer one must not land afterwards.
        const token = ++paintToken
        if (decoded.has(url)) {
          commitShow(entry, options, url)
          return
        }
        // The outgoing photo is left standing, so a dissolve still in flight is
        // settled on it first rather than being frozen half-faded underneath.
        if (outgoing) {
          stopFade()
          paintStack()
        }
        preload(entry).then(
          () => { if (token === paintToken) commitShow(entry, options, url) },
          (err) => {
            if (token !== paintToken) return
            // A photo that cannot be fetched at all is a different problem from
            // one that is merely late, and it cannot be painted — the layer would
            // show the theme colour. Those are stepped over instead, and
            // remembered so the carousel cannot loop on them.
            unreachable.add(entry.file)
            state.error = String((err && err.message) || err)
            emit()
            if (order.length > 1 && unreachable.size < manifest.items.length) {
              next()
              restartTimer()
            }
          },
        )
      }

      /** Apply one entry to the window. Only reached with its pixels decoded. */
      function commitShow(entry, options, url) {
        const vw = manifest.viewport ? manifest.viewport.width : 1528
        const vh = manifest.viewport ? manifest.viewport.height : 680
        const frame = frameFor(entry, vw, vh)

        const dissolve = Boolean(options && options.fade) && Boolean(current) && Boolean(liveFrame) && CAN_CROSS_FADE
        const from = dissolve
          ? {
            url: current.url,
            bgW: liveFrame.bgW, bgH: liveFrame.bgH, x: liveFrame.x, y: liveFrame.y,
            startedAt: performance.now(),
          }
          : null

        stopFade()
        outgoing = from
        current = Object.assign({}, entry, { url: url })
        liveFrame = frame
        state.index = cursor

        // Decided before the photo is painted: the polarity turns the whole UI
        // over, and doing it after the paint would re-ink the page a fraction of
        // a second after the new photo had already arrived.
        applyTone(entry)

        paintStack()
        if (from) startFade()

        savePosition(entry.file)
        emit()
        // Everything is on screen; decode what the carousel needs next while the
        // interval runs, so the following switch has nothing left to wait for.
        preloadSoon(url)
      }

      /** Photos whose image could not be fetched, so they are not shown again. */
      const unreachable = new Set()

      /**
       * Record which photo is on screen, so the next load resumes there.
       *
       * Two stores, on purpose. The browser's own is what actually resumes today
       * (it also survives a server restart and needs no round-trip); the settings
       * document beside it is the durable copy, written fire-and-forget so a lost
       * position costs one photo and never surfaces as an error. Deliberately not
       * routed through updateSettings: that re-applies the whole settings object,
       * which repaints the wallpaper — and a repaint here would save again
       * forever.
       */
      function savePosition(file) {
        if (file === savedFile) return
        savedFile = file
        try { localStorage.setItem(POSITION_KEY, file) } catch (err) { /* private mode: server copy only */ }
        fetch(ROUTE + '/settings.json', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ current: file }),
        }).catch(() => { /* the carousel keeps running regardless */ })
      }

      // ── decoding, so a switch has something to paint ─────────────────────────

      /**
       * Photos decoded and held for the life of the session, by URL.
       *
       * This is what makes a switch instant. Without it, changing the background
       * to a photo the browser has never fetched paints nothing at all — the
       * window drops to the body's own colour until the bytes arrive and decode,
       * which is the black gap followed by a pop. An `<img>` that has finished
       * loading shares the browser's image cache with CSS backgrounds, so the
       * layer is ready the moment it is named.
       */
      const decoded = new Map()
      const loading = new Map()
      /** The photo on screen, the one dissolving out, and both neighbours that
       *  preloadSoon keeps warm. The browser owns the pixels and evicts under
       *  pressure; this is a hint list, not a retention guarantee. */
      const DECODED_KEEP = 4

      /**
       * The URL the window paints, and the preloader warms.
       *
       * The host may hand back `src` — a screen-sized copy with its own geometry
       * (see the host's display.js). When it does, that URL and the numbers beside
       * it are the whole answer and nothing here needs to know the crop. A photo
       * close enough to display size, or an older host, has no `src` and keeps the
       * original URL.
       */
      function imageUrl(entry) {
        // A manually framed photo is painted from the ORIGINAL file, never from
        // the display copy: the copy only contains the solver's crop, so zooming
        // out on it would show cut-off edges instead of the rest of the photo.
        if (isManual(entry)) return ROUTE + '/image/' + encodeURIComponent(entry.file)
        if (entry && typeof entry.src === 'string' && entry.src) return entry.src
        return ROUTE + '/image/' + encodeURIComponent(entry.file)
      }

      /** The uncropped original URL, for preloading before an edit begins. */
      function originalUrl(entry) {
        return ROUTE + '/image/' + encodeURIComponent(entry.file)
      }

      function preload(entry) {
        return preloadUrl(imageUrl(entry), entry)
      }

      function preloadUrl(url, entry) {
        const hit = decoded.get(url)
        if (hit) return Promise.resolve(hit)
        const inflight = loading.get(url)
        if (inflight) return inflight
        const promise = new Promise((resolve, reject) => {
          const img = new Image()
          img.decoding = 'async'
          img.onload = () => {
            loading.delete(url)
            decoded.set(url, img)
            while (decoded.size > DECODED_KEEP) decoded.delete(decoded.keys().next().value)
            // decode() settles one step past onload — when the bitmap is ready to
            // paint rather than merely parsed.
            const done = () => resolve(img)
            if (typeof img.decode === 'function') img.decode().then(done, done)
            else done()
          }
          img.onerror = () => {
            loading.delete(url)
            reject(new Error('照片载入失败：' + (entry && entry.file)))
          }
          img.src = url
        })
        loading.set(url, promise)
        return promise
      }

      let preloadTimer = null

      /**
       * Decode the photos either side of the one on screen, once it has settled.
       *
       * This is what keeps a switch instant, and since the switch now WAITS for
       * the decode rather than painting an empty layer, a photo nothing has
       * decoded is a visible pause rather than a flash. Two things were wrong
       * with the old version:
       *
       *  - it skipped the last slot of the round, on the grounds that the order
       *    is reshuffled there. That is true of `shuffle` and false of 顺序/倒序,
       *    where the wrap lands on a known photo — so with 顺序 the one switch per
       *    round that is most likely to be watched (the wrap) was always the
       *    un-decoded one. Under shuffle there is genuinely nothing to preload
       *    across the wrap, and the round simply starts with a short wait.
       *
       *  - it only looked forwards. 「上一张」 is a first-class control, and the
       *    photo behind it has usually just left the decoded window.
       *
       * The delay is a yield, not a grace period: 900ms was long enough that a
       * manual 下一张 inside that window found nothing pre-decoded at all. Idle
       * time is the real requirement — do not compete with the paint that just
       * happened — so ask for idle, and keep a short timer as the fallback for
       * browsers without requestIdleCallback.
       */
      const PRELOAD_FALLBACK_MS = 250

      function preloadSoon(currentUrl) {
        if (preloadTimer) {
          clearTimeout(preloadTimer)
          if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(preloadTimer)
          preloadTimer = null
        }
        const run = () => {
          preloadTimer = null
          if (!order.length) return
          // Under 随机 the next photo is not knowable — it is a jump — so there is
          // nothing to warm. That is a feature now: display copies cost ~10 ms to
          // fetch and decode, and not holding a decoded neighbour keeps the
          // renderer's image cache small on a machine that has other things to do.
          if (settings && settings.order === 'shuffle') return
          const at = (slot) => {
            const entry = manifest.items[order[slot]]
            if (!entry || imageUrl(entry) === currentUrl) return
            if (unreachable.has(entry.file)) return
            preload(entry).catch(() => { /* the switch waits for the fetch instead */ })
          }
          // Forwards, wrapping to the top of the next round …
          const last = cursor + 1 >= order.length
          if (!last) at(cursor + 1)
          else at(0)
          // …and backwards, which is always a real photo.
          if (cursor - 1 >= 0) at(cursor - 1)
        }
        if (typeof window.requestIdleCallback === 'function') preloadTimer = window.requestIdleCallback(run, { timeout: 1200 })
        else preloadTimer = setTimeout(run, PRELOAD_FALLBACK_MS)
      }

      // ── the wallpaper's colour, and the ink it asks for ──────────────────────

      /**
       * What the user pinned for one photo: 'white', 'black', or null for "let the
       * measurement decide".
       *
       * A pin outranks everything, in every mode — that is what pinning means, and
       * it is also why a pinned photo can never be filtered out from under the user.
       */
      function pinnedChoice(entry) {
        const map = settings && settings.textOverrides
        const picked = map && entry ? map[entry.file] : null
        return picked === 'white' || picked === 'black' ? picked : null
      }

      /** The window bands, straight from the manifest — the host's KEEPOUT. */
      function toneThreshold() {
        const sent = manifest && Number(manifest.toneThreshold)
        return Number.isFinite(sent) && sent > 0 && sent < 1 ? sent : TONE_THRESHOLD_FALLBACK
      }

      /**
       * The ink a photo wants right now, from the tone the host measured for it.
       *
       * `tone` is the photo's luminance where the text sits, measured once against
       * the reference window; the dim veil is applied here, so this follows the
       * slider without anything being re-measured. The arithmetic is the host's
       * `inkForTone` and the host's tests hold the two together.
       *
       * Null when the photo has not been measured. Null is not "black": it means
       * the modes must keep showing it, because a mode must not be able to hide a
       * photo it has never looked at.
       */
      function inkFromTone(tone) {
        if (typeof tone !== 'number' || !Number.isFinite(tone)) return null
        const dim = settings ? Number(settings.dim) || 0 : 0
        return (1 - tone * (1 - dim)) > toneThreshold() ? 'white' : 'black'
      }

      /**
       * The ink in force for this photo: the pin, then the mode, then the
       * measurement.
       *
       * The mode comes before the measurement and not after, which is what makes
       * 深色 mean "everything on screen is white text" rather than "everything on
       * screen measured dark" — those differ for exactly the photos that are
       * anywhere near the threshold.
       */
      function textChoice(entry) {
        const pinned = pinnedChoice(entry)
        if (pinned) return pinned
        const mode = settings && settings.inkMode
        if (mode === 'dark') return 'white'
        if (mode === 'light') return 'black'
        return (entry ? inkFromTone(entry.tone) : null) || textPolarity
      }

      /**
       * Which photos the current mode lets through, as indices into
       * `manifest.items`.
       *
       * ## Why this rule is written here as well as in `lib/tone.js`
       *
       * Because a client bundle cannot import one. `package.json` exposes exactly
       * one browser entry — `exports["./client"]` — and the client module system's
       * `require` answers only platform seeds and registered package factories, so
       * there is no path from this factory to `tone.js`. The choice was to have the
       * host ship the membership as data or to state the rule twice.
       *
       * Data loses: membership depends on the dim slider, which the user drags, so
       * shipping it would mean a round trip per drag step to learn which photos are
       * in the pool being dragged. So the rule is stated twice, and `lib/tone.js`
       * is the tested copy: it is where the flip-point formula and the pooling
       * contract live, and where a change belongs.
       *
       * A single statement of the filter, which the carousel (`livePool`) and the
       * buttons (`livePoolCounts`) both read — so the number on a button is a
       * count of what the carousel would actually walk, and cannot disagree with
       * it. An earlier version took those numbers from the manifest, counted on
       * the host at load time, and they went stale the moment anything pool-shaped
       * changed without a reload — which pinning a photo does. A number that can
       * only be right once per page load is worse than one recomputed for free.
       *
       * Recomputed on every call rather than cached for the same reason: a pin, the
       * mode and the dim slider all move without a page load. 1978 comparisons is
       * a fraction of a millisecond, and `syncDock` runs far less often than a
       * frame.
       */
      function livePool() {
        const mode = settings && settings.inkMode
        if (mode !== 'dark' && mode !== 'light') {
          const items = manifest.items
          const all = []
          for (let i = 0; i < items.length; i++) all.push(i)
          return all
        }
        return poolIndices(mode)
      }

      /**
       * How many photos each of the three buttons would show, right now.
       *
       * Deliberately NOT read off `order.length`, even for the mode in force: the
       * round is only re-dealt when something asks it to be, so `order` is exactly
       * the thing that goes stale after a pin. This is computed from the rule
       * instead, so pressing 白字 moves the number in the same frame as the click.
       */
      function livePoolCounts() {
        return {
          auto: manifest.items.length,
          dark: poolIndices('dark').length,
          light: poolIndices('light').length,
        }
      }

      /**
       * Indices into `manifest.items` for one mode — the ONE statement of the
       * filter, which the carousel and the buttons both read.
       *
       * A photo with no measurement is in EVERY pool: a mode must not be able to
       * hide a photo it has never looked at.
       */
      function poolIndices(want) {
        const items = manifest.items
        const map = (settings && settings.textOverrides) || null
        const ink = want === 'dark' ? 'white' : 'black'
        const out = []
        for (let i = 0; i < items.length; i++) {
          const item = items[i]
          const pinned = map ? map[item.file] : null
          if (pinned === 'white' || pinned === 'black') { if (pinned === ink) out.push(i); continue }
          const got = inkFromTone(item.tone)
          if (got === null || got === ink) out.push(i)
        }
        return out
      }

      /**
       * Turn the UI over if the photo on screen asks for the other ink.
       *
       * Runs before the photo is painted, and rebuilds the token table only when
       * the answer actually changes: a repaint for a resize, a slider or a theme
       * switch must not re-emit 40 tokens to reach the same conclusion.
       */
      function applyTone(entry) {
        const next = textChoice(entry)
        if (next === textPolarity) return
        textPolarity = next
        refreshTokens()
      }

      /**
       * Re-derive the ink for the photo on screen, after something that changes
       * the answer without changing the photo: the dim slider, a mode, a pin.
       */
      function syncInk() {
        if (current) applyTone(current)
      }

      /** Where the last session stopped, browser copy first. */
      function lastPosition() {
        try {
          const local = localStorage.getItem(POSITION_KEY)
          if (local) return local
        } catch (err) { /* fall through to the settings document */ }
        return settings && typeof settings.current === 'string' ? settings.current : ''
      }

      /** Hand the page back to the theme (used when the wallpaper is disabled). */
      function clearWallpaper() {
        paintToken++
        stopFade()
        const style = document.body.style
        style.removeProperty('background-image')
        style.removeProperty('background-size')
        style.removeProperty('background-position')
        style.removeProperty('background-repeat')
      }

      /**
       * Another slot in the round, never the one we are on.
       *
       * Drawing from `n - 1` slots and shifting past the current one avoids a
       * retry loop — and the infinite loop a constant `Math.random` (or a test
       * stub) would make of that loop. 随机 may come back to a photo it showed a
       * moment ago (1 → 1999 → 1 fine), but never repeats the one on screen.
       */
      function randomOtherSlot(current, n) {
        const slot = Math.floor(Math.random() * (n - 1))
        return slot >= current ? slot + 1 : slot
      }

      function next() {
        if (!order.length) return
        remember()
        if (settings && settings.order === 'shuffle') {
          // A random step, not the next slot of a pre-dealt round: the list (and
          // therefore the dock's number) stays in name order.
          if (order.length < 2) return // a one-photo library cannot move without repeating
          cursor = randomOtherSlot(cursor, order.length)
        } else {
          // Step over photos already known to be unfetchable: the manifest only
          // lists files that exist, so this is the case where one vanished between
          // the manifest and the request.
          for (let hop = 0; hop < order.length; hop++) {
            cursor++
            if (cursor >= order.length) cursor = 0
            const candidate = manifest.items[order[cursor]]
            if (candidate && !unreachable.has(candidate.file)) break
          }
        }
        show(manifest.items[order[cursor]], { fade: true })
      }

      /**
       * The photos that have actually been on screen, newest last.
       *
       * 「上一张」 walks back through this — but only under `shuffle`. There is no
       * "before" in a shuffled round: the slot before this one is a photo the user
       * has never seen, so the button becomes an undo and this is its stack.
       *
       * 顺序 and 倒序 are a real walk in a real direction, so there the button is
       * simply the previous slot; the stack is not consulted at all. It does not
       * survive a reload either way: what "just played" means is a property of this
       * session.
       */
      const played = []

      function remember() {
        if (!current) return
        if (played[played.length - 1] === current.file) return
        played.push(current.file)
        if (played.length > 200) played.shift()
      }

      /** A file that is still in the rotation, or '' when the stack has run dry. */
      function exists(file) {
        return Boolean(file) && manifest.items.some((item) => item.file === file)
      }

      function restartTimer() {
        if (timer) { clearInterval(timer); timer = null }
        if (paused || !settings || !settings.enabled) return
        timer = setInterval(next, Math.max(5, settings.intervalSeconds) * 1000)
      }

      /**
       * The generation of the newest load(), so a slow reply cannot win.
       *
       * Every load() is two round trips (settings, then a manifest that is a
       * megabyte of JSON for this library), and it is called from three places
       * that can overlap: the debounced resize, the 重新载入清单 button — which is
       * clickable twice — and the first mount. Nothing ordered them, so a reply
       * that came back second but had been sent first would install its viewport,
       * its crops and its resume position over the newer one, and the window
       * would go on framing photos for a window shape it no longer had. The
       * resize debounce does not prevent this: it only spaces the requests out,
       * and a load takes about as long as the debounce.
       */
      let loadSeq = 0

      function load() {
        const seq = ++loadSeq
        // Ask for a crop solved for the window this page is actually painting
        // into: the manifest's numbers were solved for the classifier's viewport,
        // and a different window shape would otherwise stretch or over-zoom them.
        //
        // `dpr` goes along because the clarity ceiling is a PHYSICAL pixel rule and
        // the host cannot see this screen. The scale it returns counts CSS pixels
        // per source pixel, so at 1.25 density a photo painted at S=1 spends only
        // 0.8 of a source pixel on each physical pixel — soft, and undetectable
        // from the host's side without this number.
        const query = '?w=' + Math.round(window.innerWidth)
          + '&h=' + Math.round(window.innerHeight)
          + '&dpr=' + (window.devicePixelRatio || 1)
        Promise.all([
          fetch(ROUTE + '/settings.json', { credentials: 'same-origin' }).then((r) => r.json()),
          fetch(ROUTE + '/manifest.json' + query, { credentials: 'same-origin' }).then((r) => r.json()),
        ]).then((res) => {
          if (seq !== loadSeq) return
          applySettings(res[0].settings)
          // …and the pause state, now that the settings copy exists to be read —
          // the first paint happens before this line, so a session restored from
          // the document alone starts playing until this stops it.
          adoptStoredPause()
          manifest = res[1]
          if (!manifest.items || !manifest.items.length) {
            state.error = manifest.missing || '还没有可用壁纸，请先运行 classifier'
            emit()
            return
          }
          buildOrder()
          // Resume where the last session left off. The host records the file
          // name on every advance, so a reload, a crash or a restart all come
          // back to the same photo rather than restarting the round.
          const wanted = lastPosition()
          const resumeAt = wanted
            ? order.findIndex((itemIndex) => manifest.items[itemIndex].file === wanted)
            : -1
          if (resumeAt >= 0) cursor = resumeAt
          const entry = manifest.items[order[cursor]]
          // Decoded before the first paint: the page then opens on the photo
          // itself rather than on the theme colour, and the polarity is decided
          // from a photo that is actually there.
          preload(entry).catch(() => null).then(() => {
            if (seq !== loadSeq) return
            show(entry)
            restartTimer()
            state.error = null
            emit()
          })
        }).catch((err) => {
          if (seq !== loadSeq) return
          state.error = String(err && err.message)
          emit()
        })
      }

      function updateSettings(patch) {
        return fetch(ROUTE + '/settings.json', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        }).then((r) => r.json()).then((j) => {
          // Re-apply the patch on top of the reply: a host build that predates a
          // key drops it silently, and the input must not snap back to a value
          // the user just changed.
          if (j.ok) { applySettings(Object.assign({}, j.settings, patch)); restartTimer() }
          return j.settings
        })
      }

      /**
       * Delete the wallpaper the panel is on — for real.
       *
       * The host unlinks the photo and its labelled thumbnail and drops its record
       * entry. Nothing is recoverable afterwards, so the target is the one the
       * panel has landed on (see shownEntry) — NOT whichever photo happens to be
       * dominating the pixels while a dissolve is still running. The two differ for
       * FADE_MS after every advance, and preferring the pixels is what deleted the
       * photo the user had just navigated away from.
       *
       * Locally the entry is dropped, the running order rebuilt and the next photo
       * shown: no refetch, no flicker. The dissolve is settled first so the window
       * is never left showing a photo that no longer exists.
       */
      function deleteCurrent() {
        const target = shownEntry()
        if (!target) return
        const file = target.file
        stopFade()
        paintStack()
        emit()
        fetch(ROUTE + '/delete', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file: file, viewport: { width: window.innerWidth, height: window.innerHeight } }),
        }).then((r) => r.json()).then((j) => {
          if (!j.ok) { state.error = j.error || '删除失败'; emit(); return }
          // What the host removed is deliberately NOT reported in the status line:
          // the note lingered until the page was reloaded, so a delete done long
          // ago kept sitting next to the photo on screen.
          const removedAt = manifest.items.findIndex((it) => it.file === file)
          if (removedAt < 0) return
          /**
           * Drop the photo and remap the running order onto the new indices.
           *
           * The slot it occupied now holds the NEXT photo — the cursor is left
           * where it was, so the carousel carries on forwards. Rebuilding the
           * order here (as this used to) restarted the round, which read as
           * "delete sent me back a picture".
           */
          manifest.items = manifest.items.filter((it, index) => index !== removedAt)
          order = order
            .filter((itemIndex) => itemIndex !== removedAt)
            .map((itemIndex) => (itemIndex > removedAt ? itemIndex - 1 : itemIndex))
          current = null
          if (!manifest.items.length) {
            clearWallpaper()
            state.error = '壁纸已全部删除'
            emit()
            return
          }
          if (cursor >= order.length) cursor = 0
          show(manifest.items[order[cursor]], { fade: true })
          restartTimer()
          emit()
        }).catch((err) => { state.error = String(err && err.message); emit() })
      }

      // The photo is framed in pixels against the host viewport, so a resize
      // needs a re-frame; nothing else about the entry changes.
      const onResize = () => { if (current) show(current) }
      window.addEventListener('resize', onResize)

      // A resize also changes the window's SHAPE, and the crop was solved for the
      // old one, so the manifest is re-solved — debounced, because dragging a
      // window edge fires continuously.
      let resizeTimer = null
      const onReshape = () => {
        if (dock) placeDock(readDockPose())
        if (resizeTimer) clearTimeout(resizeTimer)
        resizeTimer = setTimeout(() => { resizeTimer = null; load() }, 350)
      }
      window.addEventListener('resize', onReshape)

      // A theme switch redefines the tokens on `body`; the table has to be read
      // again, or the surfaces keep the old theme's colours.
      //
      // `body` is watched for its CLASS and the theme attribute but NOT for
      // `style`, and that omission is deliberate: `style` on the body is the
      // wallpaper's own canvas. paintStack() writes `background-image`,
      // `background-size` and `background-position` there on every frame of every
      // cross-dissolve, so watching it turned each frame into a theme change —
      // measured at ~370 refreshTokens() calls (and as many `<style>` rewrites)
      // for a single 520ms dissolve. The theme does not write body.style; it
      // swaps a class and `data-ds-dark-theme`, both of which are still watched
      // here, and `<html>` keeps `style` in its filter because the dock's own
      // opacity variables are written there and are genuinely a token input.
      const themeObserver = new MutationObserver(() => refreshTokens())
      try {
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-ds-dark-theme'] })
        themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-ds-dark-theme'] })
      } catch (err) { /* observation is an optimisation, never a requirement */ }
      const schemeQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null
      const onScheme = () => refreshTokens()
      if (schemeQuery && schemeQuery.addEventListener) schemeQuery.addEventListener('change', onScheme)

      disposers.push(() => {
        if (timer) clearInterval(timer)
        if (resizeTimer) clearTimeout(resizeTimer)
        if (dockCollapseTimer) clearTimeout(dockCollapseTimer)
        if (dockWriteTimer) clearTimeout(dockWriteTimer)
        if (preloadTimer) {
          clearTimeout(preloadTimer)
          if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(preloadTimer)
          preloadTimer = null
        }
        stopFade()
        window.removeEventListener('resize', onResize)
        window.removeEventListener('resize', onReshape)
        window.removeEventListener('pointermove', onDockPointerMove)
        if (dock) { dock.remove(); dock = null }
        dockTab = null
        dockPanel = null
        dockPeek = null
        dockPeekReset = null
        manualSwap = null
        peekDragging = false
        peekWidth = 0
        if (schemeQuery && schemeQuery.removeEventListener) schemeQuery.removeEventListener('change', onScheme)
        try { themeObserver.disconnect() } catch (err) { /* already gone */ }
        clearWallpaper()
        decoded.clear()
        loading.clear()
        textPolarity = null
        lastTokenCss = ''
        const style = document.getElementById(STYLE_ID)
        if (style) style.remove()
        const tokenStyle = document.getElementById(TOKEN_STYLE_ID)
        if (tokenStyle) tokenStyle.remove()
        const root = document.documentElement
        root.style.removeProperty('--dshwxy-panel-alpha')
        root.style.removeProperty('--dshwxy-card-alpha')
        root.style.removeProperty('--dsw-alias-brand-primary')
      })

      ensureStyle()
      load()

      // ── the control dock ────────────────────────────────────────────────────
      //
      // Plain DOM rather than a settings section: the controls belong on the
      // wallpaper they control, and they have to be draggable and snap to a
      // screen edge, none of which the settings dialog's React tree offers.

      const DOCK_STORAGE_KEY = 'dsh-face-wallpaper.dock'
      const dockControls = new Map()
      let dock = null
      /** The tab and the panel, kept apart from `dock` so the hover test can use them. */
      let dockTab = null
      let dockPanel = null
      let dockStatus = null
      /** `N 张 · 第 M 张`, and the box that jumps to another one. */
      let dockCount = null
      let dockJump = null
      /** The status line under the count, which carries errors and nothing else. */
      let dockMessage = null
      let dockPauseBtn = null
      /** The transport's back button: an undo under shuffle, a step under 顺序. */
      let dockPrevBtn = null
      let dockTextSelect = null
      /** The three text-colour buttons, by choice value. @see dockTextMode */
      const dockTextButtons = new Map()
      /** The 正常/深色/浅色 buttons, so their counts can be refreshed on sync. */
      const dockInkButtons = new Map()
      let dockPeek = null
      let dockPeekBand = null
      let dockPeekFace = null
      let dockPeekClear = null
      let dockPeekReset = null
      /** One dot per landmark, created on demand — see syncPeek. */
      const dockPeekPoints = []
      let dockCollapseTimer = null
      let dockWriteTimer = null
      let dockDragging = false
      /** True while a drag inside the preview is reframing the photo. */
      let peekDragging = false

      /**
       * Whether the carousel is stopped. Seeded from the stored state rather than
       * from `false`, so the decision the user made last session is what the first
       * `syncDock` draws and what the first `restartTimer` obeys — the pause button
       * and the interval agree from the first frame instead of a click later.
       */
      let paused = isPaused()

      /** Tiny DOM builder: `el('div', { class: 'x' }, [child])`. */
      function el(tag, props, children) {
        const node = document.createElement(tag)
        for (const key of Object.keys(props || {})) {
          const value = props[key]
          if (key === 'text') node.textContent = value
          else if (key === 'class') node.className = value
          else if (key === 'on') for (const type of Object.keys(value)) node.addEventListener(type, value[type])
          else node.setAttribute(key, value)
        }
        for (const child of children || []) if (child) node.appendChild(child)
        return node
      }

      /**
       * One icon, drawn inline.
       *
       * SVG in the document rather than a font glyph or a mask: the paths take
       * `currentColor`, so the same markup is the idle and the hover state and
       * there is nothing to load.
       */
      function icon(name) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
        svg.setAttribute('viewBox', '0 0 16 16')
        svg.setAttribute('width', '15')
        svg.setAttribute('height', '15')
        svg.setAttribute('aria-hidden', 'true')
        for (const d of ICONS[name] || []) {
          const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
          path.setAttribute('d', d)
          svg.appendChild(path)
        }
        return svg
      }

      /** A transport button: the icon is the whole control, so no surface. */
      function iconButton(name, title, onClick, extraClass) {
        const button = el('button', { class: 'dshwxy-iconbtn' + (extraClass ? ' ' + extraClass : ''), type: 'button', title: title })
        button.appendChild(icon(name))
        button.addEventListener('click', onClick)
        return button
      }

      /**
       * The wallpaper on screen, at the size of a postage stamp, with the two
       * boxes the composition is decided by drawn over it.
       *
       * The photo is the same URL the body paints, so it comes out of the image
       * cache the carousel already filled, and the framing is scaled straight off
       * the live numbers — what is in this box is what is behind the window, not a
       * second opinion about it. The band comes from the manifest's own `keepout`
       * rather than a constant here, so the picture cannot drift from the rule the
       * crops were solved against.
       *
       * Everything drawn is the manifest's, and specifically the PLACED versions:
       * the face box and the five landmarks are the ones the host returned from
       * the same solve that produced the crop, in window coordinates. Nothing here
       * is re-derived from the crop, because a preview that computes its own box
       * can agree with itself while disagreeing with the wallpaper.
       */
      function dockPeekPanel() {
        dockPeekBand = el('div', { class: 'dshwxy-peek-band' })
        // The divider the solver aims: FACE_CLEARANCE across the face box. Drawn
        // because it is what has to clear the band, so an overlap that looks
        // wrong is visible as such.
        dockPeekClear = el('div', { class: 'dshwxy-peek-clear' })
        dockPeekFace = el('div', { class: 'dshwxy-peek-face' }, [dockPeekClear])
        dockPeekReset = el('button', {
          class: 'dshwxy-peek-reset',
          type: 'button',
          text: '复位',
          title: '恢复自动构图（也可双击预览）',
        })
        // The button sits on top of the draggable preview, so its own presses
        // must not start a drag or reach the double-click reset below.
        dockPeekReset.addEventListener('pointerdown', (event) => { if (event.stopPropagation) event.stopPropagation() })
        dockPeekReset.addEventListener('dblclick', (event) => { if (event.stopPropagation) event.stopPropagation() })
        dockPeekReset.addEventListener('click', (event) => {
          if (event.stopPropagation) event.stopPropagation()
          resetFrame(current && current.file)
        })
        dockPeek = el('div', {
          class: 'dshwxy-peek',
          title: '当前壁纸：拖动调整位置 · 滚轮缩放 · 双击恢复自动构图；红框与人脸五点 = 实际用于计算的位置，红色虚线 = 判定用的三分之二线，青色带 = 中间保留区',
        }, [dockPeekBand, dockPeekFace, dockPeekReset])
        // Warm the original while the pointer is over the preview: the first
        // drag or wheel drops the display copy and paints from the original, and
        // decoding it during the hover keeps that switch from lagging the gesture.
        dockPeek.addEventListener('pointerenter', () => {
          if (current && !isManual(current)) preloadUrl(originalUrl(current), current).catch(() => { /* the gesture retries */ })
        })
        dockPeek.addEventListener('pointerdown', startPeekDrag)
        dockPeek.addEventListener('wheel', onPeekWheel, { passive: false })
        dockPeek.addEventListener('dblclick', (event) => {
          if (event.preventDefault) event.preventDefault()
          resetFrame(current && current.file)
        })
        return dockPeek
      }

      // ── framing the photo by hand, from the preview ──────────────────────────
      //
      // The preview is the window scaled down, so the same numbers drive both:
      // every gesture updates `settings.frameOverrides[file]`, re-derives
      // `liveFrame` and repaints the body's background stack immediately, so the
      // wallpaper behind the dock follows the pointer in real time. The write to
      // the settings document is debounced by `setSetting`.

      /** The preview's on-screen box, in CSS pixels. */
      function peekRect() {
        const r = dockPeek && typeof dockPeek.getBoundingClientRect === 'function' ? dockPeek.getBoundingClientRect() : null
        const width = r && r.width > 0 ? r.width : (peekWidth || 220)
        const height = r && r.height > 0 ? r.height : Math.max(40, Math.round(window.innerHeight * (width / window.innerWidth)))
        return { left: r ? r.left : 0, top: r ? r.top : 0, width, height }
      }

      /** Round a stored frame the way the host sanitises it, so a round trip is stable. */
      function roundFrame(frame) {
        const r6 = (v) => Math.round(v * 1e6) / 1e6
        return { zoom: r6(frame.zoom), cx: r6(frame.cx), cy: r6(frame.cy) }
      }

      /**
       * Record a manual frame for one photo and repaint immediately.
       *
       * The first time an auto-framed photo is edited its URL has to change from
       * the display copy to the original; that swap waits for the original's
       * decode (see ensureManualOriginal) so the body layer never goes empty. Once
       * the original is what is painted, every further move only rewrites
       * `liveFrame` and the background stack.
       */
      function applyManualFrame(file, frame) {
        if (!settings) return
        const map = Object.assign({}, frameOverrides())
        map[file] = roundFrame(frame)
        setSetting('frameOverrides', map)
        if (!current || current.file !== file) return
        const want = imageUrl(current)
        if (current.url !== want) {
          ensureManualOriginal(current).catch(() => {
            // The original could not be loaded: keep the display copy on screen and
            // drop the override, so the stored frame never points at a file that
            // cannot be painted.
            if (!current || current.file !== file) return
            const back = Object.assign({}, frameOverrides())
            if (!(file in back)) return
            delete back[file]
            setSetting('frameOverrides', back)
            const prev = frameFor(current, manifestWidth(), manifestHeight())
            if (prev) liveFrame = prev
            paintStack()
            syncPeek()
          })
          return
        }
        const next = frameFor(current, manifestWidth(), manifestHeight())
        if (next) liveFrame = next
        paintStack()
        syncPeek()
      }

      /** Pending swap of the painted layer from a display copy to the original. */
      let manualSwap = null

      /**
       * Put the original file on screen for a photo that has just become manual.
       *
       * `preload`/`preloadUrl` dedupe in-flight requests, so calling this on every
       * pointer move during the decode gap joins the same fetch; the swap happens
       * once, with the latest frame.
       */
      function ensureManualOriginal(entry) {
        const want = imageUrl(entry)
        if (entry.url === want) return Promise.resolve()
        if (manualSwap && manualSwap.promise && manualSwap.url === want && manualSwap.file === entry.file) {
          return manualSwap.promise
        }
        const promise = preloadUrl(want, entry).then(() => {
          if (manualSwap && manualSwap.promise === promise) manualSwap = null
          if (!current || current.file !== entry.file) return
          if (imageUrl(current) !== want) return
          if (current.url === want) return
          current = Object.assign({}, current, { url: want })
          const next = frameFor(current, manifestWidth(), manifestHeight())
          if (next) liveFrame = next
          paintStack()
          syncPeek()
        }, (err) => {
          if (manualSwap && manualSwap.promise === promise) manualSwap = null
          throw err
        })
        manualSwap = { url: want, file: entry.file, promise }
        return promise
      }

      /**
       * Drag the preview to move the photo behind the window.
       *
       * Only a press that actually moves counts as an edit: a click (or the
       * clicks of a double-click reset) must not pin an auto-framed photo to a
       * manual frame. The carousel is held still for the duration so the photo
       * cannot advance out from under the drag, and the interval restarts on
       * release.
       */
      function startPeekDrag(event) {
        const entry = shownEntry()
        if (!entry || !liveFrame || !settings || !settings.enabled) return
        if (event.button !== undefined && event.button !== 0) return
        if (event.preventDefault) event.preventDefault()
        const rect = peekRect()
        const startX = finiteOr(event.clientX, 0)
        const startY = finiteOr(event.clientY, 0)
        const kx = window.innerWidth / rect.width
        const ky = window.innerHeight / rect.height
        let base = null
        let moved = false
        const onMove = (move) => {
          if (!current || current.file !== entry.file) return
          const dx = finiteOr(move.clientX, startX) - startX
          const dy = finiteOr(move.clientY, startY) - startY
          if (!base) {
            if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return
            const frame = editFrame(current)
            const size = originalSize(current)
            const g = manualGeometry(frame, size.w, size.h, window.innerWidth, window.innerHeight)
            if (!g) return
            base = { frame: frame, g: g, size: size }
            moved = true
            peekDragging = true
            if (timer) { clearInterval(timer); timer = null }
            if (dockPeek) dockPeek.dataset.dragging = 'true'
            // The gesture is about to switch this photo to its original file.
            preloadUrl(originalUrl(current), current).catch(() => { /* the swap reports its own failure */ })
          }
          const winW = window.innerWidth
          const winH = window.innerHeight
          const next = manualGeometry({
            zoom: base.frame.zoom,
            cx: base.g.cx - (dx * kx) / base.g.bgW,
            cy: base.g.cy - (dy * ky) / base.g.bgH,
          }, base.size.w, base.size.h, winW, winH)
          if (!next) return
          applyManualFrame(current.file, { zoom: next.zoom, cx: next.cx, cy: next.cy })
        }
        const onUp = () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onUp)
          peekDragging = false
          if (dockPeek) dockPeek.dataset.dragging = 'false'
          if (moved) restartTimer()
          base = null
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
      }

      /**
       * Wheel over the preview to zoom the photo, anchored on the pointer.
       *
       * The image point under the cursor stays under it while the scale changes,
       * so zooming into a detail does not slide it out from under the pointer.
       * The bounds are the same as the host's (`USER_MIN_ZOOM..USER_MAX_ZOOM`);
       * at zoom 1 the whole photo is visible and centred on the short axis.
       */
      function onPeekWheel(event) {
        const entry = shownEntry()
        if (!entry || !liveFrame || !settings || !settings.enabled) return
        if (event.preventDefault) event.preventDefault()
        const delta = finiteOr(event.deltaY, 0)
        if (!delta) return
        const frame = editFrame(entry)
        const size = originalSize(entry)
        const winW = window.innerWidth
        const winH = window.innerHeight
        const g = manualGeometry(frame, size.w, size.h, winW, winH)
        if (!g) return
        const zoom = Math.min(USER_MAX_ZOOM, Math.max(USER_MIN_ZOOM, g.zoom * Math.exp(-delta * WHEEL_ZOOM_RATE)))
        if (Math.abs(zoom - g.zoom) < 1e-6) return
        const rect = peekRect()
        const px = finiteOr(event.clientX, rect.left + rect.width / 2)
        const py = finiteOr(event.clientY, rect.top + rect.height / 2)
        const sx = clamp01((px - rect.left) / rect.width)
        const sy = clamp01((py - rect.top) / rect.height)
        const ax = sx * winW
        const ay = sy * winH
        // The image point currently under the anchor …
        const ix = (ax - g.x) / g.scale
        const iy = (ay - g.y) / g.scale
        // … and the centre that keeps it there at the new scale.
        const fit = Math.min(winW / size.w, winH / size.h)
        const scale2 = fit * zoom
        const bgW2 = size.w * scale2
        const bgH2 = size.h * scale2
        const next = manualGeometry({
          zoom,
          cx: (winW / 2 - (ax - ix * scale2)) / bgW2,
          cy: (winH / 2 - (ay - iy * scale2)) / bgH2,
        }, size.w, size.h, winW, winH)
        if (!next) return
        applyManualFrame(entry.file, { zoom: next.zoom, cx: next.cx, cy: next.cy })
        restartTimer()
      }

      /**
       * Hand a photo back to the solver's framing.
       *
       * Removing the override is enough for an entry that still carries its
       * display copy — `show` switches back to it. An entry the host already
       * served as manual has no copy and carries the manual geometry, so the
       * write is flushed and the manifest re-fetched to get the auto-solved item.
       */
      function resetFrame(file) {
        if (!file || !current || current.file !== file) return
        const hadOverride = frameOverrideFor(file) !== null
        if (!hadOverride && !current.manual) return
        const map = Object.assign({}, frameOverrides())
        delete map[file]
        setSetting('frameOverrides', map)
        const entry = current
        if (entry.manual) {
          if (dockWriteTimer) { clearTimeout(dockWriteTimer); dockWriteTimer = null }
          const patch = Object.assign({}, dockPending || {}, { frameOverrides: map })
          dockPending = null
          updateSettings(patch).then(() => load()).catch(() => load())
          return
        }
        show(entry)
      }

      /**
       * The preview's width in CSS pixels, measured once.
       *
       * `syncPeek` runs on every `emit()`, which is every navigation, every
       * settings change and every single `resize` event — and a resize arrives
       * continuously while a window edge is dragged. Reading `clientWidth` there
       * is a forced synchronous layout of the whole application, taken right
       * after `paintStack()` invalidated style by writing the background stack,
       * so the two together are the most expensive thing a resize does. The
       * panel is a fixed 252px with 12px padding and a 1px border, so the answer
       * cannot change; measuring it again per event buys nothing.
       */
      let peekWidth = 0

      /** Repaint the preview from the photo on screen, the framing and the manifest. */
      function syncPeek() {
        const entry = shownEntry()
        if (!dockPeek || !entry || !liveFrame) return
        if (!peekWidth) {
          const measured = dockPeek.clientWidth
          // 0 means "not laid out yet", which is not an answer worth caching.
          if (measured > 0) peekWidth = measured
        }
        const width = peekWidth || 220
        const k = width / window.innerWidth
        dockPeek.style.height = Math.max(40, Math.round(window.innerHeight * k)) + 'px'
        dockPeek.style.backgroundImage = 'url("' + entry.url + '")'
        dockPeek.style.backgroundSize = (liveFrame.bgW * k).toFixed(1) + 'px ' + (liveFrame.bgH * k).toFixed(1) + 'px'
        dockPeek.style.backgroundPosition = (liveFrame.x * k).toFixed(1) + 'px ' + (liveFrame.y * k).toFixed(1) + 'px'
        // Drives the 复位 button (see STYLESHEET): a photo with a manual frame
        // can be handed back to the solver, an auto-framed one has nothing to reset.
        const manual = Boolean(liveFrame.manual)
        const flag = manual ? 'true' : 'false'
        if (dockPeek.dataset.manual !== flag) dockPeek.dataset.manual = flag

        const keepout = (manifest && manifest.keepout) || { left: 0.4, right: 0.7 }
        // Which point on the face box has to clear the band. Sent by the host from
        // the same constant the solver uses, so the dashed line in the preview is
        // the rule and not a copy of it; the fallback only covers an older host.
        const clearance = typeof (manifest && manifest.clearance) === 'number' ? manifest.clearance : 2 / 3
        dockPeekBand.style.left = (keepout.left * 100).toFixed(2) + '%'
        dockPeekBand.style.width = ((keepout.right - keepout.left) * 100).toFixed(2) + '%'

        // The band is a fraction of the WINDOW, so it needs no transform: the
        // preview is the window, scaled. The face box and the landmarks are not —
        // they arrive in the coordinates the crop was solved in and have to be
        // carried into the live framing, or they would sit beside the face rather
        // than on it whenever the window has changed size since the fetch.
        //
        // A manually framed photo is placed against the live window's own contain
        // scale instead, so its box is recomputed from the face's ORIGINAL image
        // coordinates through the live manual transform — that is what keeps the
        // red box on the face while the user drags and zooms the preview.
        const toLiveX = (pct) => ((pct * liveFrame.vw * liveFrame.f) + liveFrame.shiftX) / window.innerWidth
        const toLiveY = (pct) => ((pct * liveFrame.vh * liveFrame.f) + liveFrame.shiftY) / window.innerHeight

        let box = null
        let points = []
        if (manual) {
          const face = originalFace(entry)
          if (entry.faceScreen && face) {
            const s = liveFrame.scale
            const ox = liveFrame.x
            const oy = liveFrame.y
            box = {
              left: (face.box.x * s + ox) / window.innerWidth,
              right: ((face.box.x + face.box.w) * s + ox) / window.innerWidth,
              top: (face.box.y * s + oy) / window.innerHeight,
              bottom: ((face.box.y + face.box.h) * s + oy) / window.innerHeight,
            }
            points = face.kps.map(([kx, ky]) => [(kx * s + ox) / window.innerWidth, (ky * s + oy) / window.innerHeight])
          } else if (entry.faceScreen) {
            // An entry the host already placed for this viewport (no `source` to
            // invert): it is already in window fractions, so it is shown as-is.
            box = {
              left: entry.faceScreen.left,
              right: entry.faceScreen.right,
              top: entry.faceScreen.top,
              bottom: entry.faceScreen.bottom,
            }
            points = Array.isArray(entry.faceKpsScreen) ? entry.faceKpsScreen : []
          }
        } else if (entry.faceScreen) {
          box = {
            left: toLiveX(entry.faceScreen.left),
            right: toLiveX(entry.faceScreen.right),
            top: toLiveY(entry.faceScreen.top),
            bottom: toLiveY(entry.faceScreen.bottom),
          }
          points = Array.isArray(entry.faceKpsScreen) ? entry.faceKpsScreen : []
        }

        if (box) {
          const left = box.left
          const right = box.right
          const top = box.top
          const bottom = box.bottom
          dockPeekFace.style.display = ''
          dockPeekFace.style.left = (left * 100).toFixed(2) + '%'
          dockPeekFace.style.top = (top * 100).toFixed(2) + '%'
          dockPeekFace.style.width = Math.max(0.5, (right - left) * 100).toFixed(2) + '%'
          dockPeekFace.style.height = Math.max(0.5, (bottom - top) * 100).toFixed(2) + '%'
          // Inside the face box, so the divider is a fraction of it: this is the
          // line that has to end up outside the band.
          dockPeekClear.style.left = (clearance * 100).toFixed(1) + '%'
          // The five landmarks, at the positions the solver placed them: the eyes,
          // the nose and both mouth corners the box was rebuilt from.
          while (dockPeekPoints.length < points.length) {
            const dot = el('div', { class: 'dshwxy-peek-kp' })
            dockPeekPoints.push(dot)
            dockPeek.appendChild(dot)
          }
          for (let i = 0; i < dockPeekPoints.length; i++) {
            const dot = dockPeekPoints[i]
            const kp = points[i]
            if (!kp) { dot.style.display = 'none'; continue }
            dot.style.display = ''
            dot.style.left = (kp[0] * 100).toFixed(2) + '%'
            dot.style.top = (kp[1] * 100).toFixed(2) + '%'
          }
        } else {
          // No face box in the manifest — an older host, or a photo the detector
          // found nobody in. The band alone is still worth showing.
          dockPeekFace.style.display = 'none'
          for (const dot of dockPeekPoints) dot.style.display = 'none'
        }
      }

      /**
       * Write one setting, at once and then to disk.
       *
       * The opacity sliders drive CSS variables, so they answer the pointer
       * immediately; the settings document follows after a pause, so dragging a
       * slider does not fire one request per pixel.
       *
       * The pause coalesces the WRITES, and `dockPending` is what makes that safe.
       * The timer used to carry the one `{ key: value }` that armed it, so a
       * second setting changed inside the 180ms window — dim, then the interval,
       * which is an ordinary thing to do — cleared the timer and took the first
       * key with it. Nothing was sent for it, and the reply to the second key
       * then REPLACED the whole settings object (see updateSettings), so the dim
       * the user had just dragged snapped back to the stored value. Accumulating
       * the pending patch means every key touched in the window goes out
       * together, which is what the debounce was always meant to do.
       */
      let dockPending = null

      function setSetting(key, value) {
        settings = Object.assign({}, settings, { [key]: value })
        const root = document.documentElement
        if (key === 'panelOpacity') { root.style.setProperty('--dshwxy-panel-alpha', String(value)); refreshTokens() }
        if (key === 'cardOpacity') { root.style.setProperty('--dshwxy-card-alpha', String(value)); refreshTokens() }
        if (key === 'enabled') { if (!value) clearWallpaper(); else if (current) show(current) }
        if (key === 'order') { rebuildOrder(); restartTimer() }
        else if (key === 'intervalSeconds') restartTimer()
        // The mode IS the pool, so changing it changes which photos are in the
        // round — and whether the photo on screen is still one of them.
        else if (key === 'inkMode') resyncPool()
        // `dim` is deliberately absent: it moves photos between the pools, but it
        // also fires on every step of a drag, and re-dealing the carousel under a
        // moving finger is worse than being one slider-release behind. dockSlider
        // calls resyncPool on commit instead.
        syncDock()
        dockPending = Object.assign(dockPending || {}, { [key]: value })
        if (dockWriteTimer) clearTimeout(dockWriteTimer)
        dockWriteTimer = setTimeout(() => {
          dockWriteTimer = null
          const patch = dockPending
          dockPending = null
          updateSettings(patch).catch(() => { /* the dock keeps its own value */ })
        }, 180)
      }

      /**
       * A labelled row with a range plus an editable number, in display units.
       *
       * `opts.onCommit` runs when the value SETTLES — a pointer released, a typed
       * number finished — rather than on every step. The ink follows the drag (it
       * is one comparison), but the pool does not: re-dealing the round and
       * fetching a pool count on every pixel of a drag would make the slider stutter
       * and the count flicker, and the user is still choosing.
       */
      function dockSlider(label, key, opts) {
        const factor = opts.factor || 1
        const range = el('input', { type: 'range', min: opts.min, max: opts.max, step: opts.step })
        const num = el('input', { type: 'number', class: 'dshwxy-num', min: opts.min, max: opts.max, step: opts.step })
        const push = (display) => setSetting(key, display / factor)
        range.addEventListener('input', () => { num.value = range.value; push(Number(range.value)) })
        range.addEventListener('change', () => { if (opts.onCommit) opts.onCommit() })
        num.addEventListener('input', () => {
          if (num.value === '') return
          const raw = Number(num.value)
          if (Number.isNaN(raw)) return
          const clamped = Math.min(opts.max, Math.max(opts.min, raw))
          range.value = String(clamped)
          push(clamped)
        })
        num.addEventListener('change', () => { if (opts.onCommit) opts.onCommit() })
        dockControls.set(key, { range: range, num: num, factor: factor })
        return el('div', { class: 'dshwxy-dock-row' }, [
          el('label', { text: label }),
          el('div', { class: 'dshwxy-dock-ctl' }, [range, num, opts.unit ? el('span', { class: 'dshwxy-unit', text: opts.unit }) : null]),
        ])
      }

      function dockToggle(label, key) {
        const box = el('input', { type: 'checkbox' })
        box.addEventListener('change', () => setSetting(key, box.checked))
        dockControls.set(key, { check: box })
        return el('div', { class: 'dshwxy-dock-row' }, [el('label', { text: label }), el('div', { class: 'dshwxy-dock-ctl' }, [box])])
      }

      function dockSelect(label, key, options) {
        const select = el('select', {})
        for (const opt of options) select.appendChild(el('option', { value: opt.value, text: opt.text }))
        select.addEventListener('change', () => setSetting(key, select.value))
        dockControls.set(key, { select: select })
        return el('div', { class: 'dshwxy-dock-row' }, [el('label', { text: label }), el('div', { class: 'dshwxy-dock-ctl' }, [select])])
      }

      /**
       * The text-colour row: 自动 / 黑字 / 白字, decided per photo.
       *
       * The choice belongs to the photo on screen rather than to the session.
       * Picking 黑字 or 白字 records it against that file and outranks both the
       * automatic reading and whichever mode is in force from then on; 自动
       * deletes the record and hands the photo back. So there is no
       * `settings[key]` behind this control — syncDock asks textChoice() what to
       * show, and the record lives in the settings document as a map of file names.
       *
       * A pin is the strongest statement a user can make about a photo, so it also
       * decides which POOL the photo is in: pin a bright photo to white ink and it
       * joins 深色, which is what keeps it visible there. That is deliberate — the
       * alternative would take a photo the user had just corrected and hide it.
       *
       * Three buttons rather than a dropdown: switching is a single click, and the
       * choice that is in force is visible without opening anything.
       */
      function setTextChoice(value) {
        const entry = current
        const map = Object.assign({}, (settings && settings.textOverrides) || {})
        if (value === 'white' || value === 'black') { if (entry) map[entry.file] = value }
        else if (entry) delete map[entry.file]
        setSetting('textOverrides', map)
        // setSetting only stores the map; the polarity it implies is derived, so
        // ask for it again now rather than waiting for the next photo. The pool
        // moves with it, since a pin decides which side the photo is on.
        syncInk()
        resyncPool()
        syncDock()
      }

      /**
       * The mode row: 自动 / 深色 / 浅色 for the whole library.
       *
       * A separate row from the per-photo choice and deliberately not merged with
       * it: one acts on the library and one acts on the photo on screen, and a
       * single row of five buttons would read as five ways to set the same thing.
       *
       * The counts come from the host's manifest, which computes them from the
       * same rule the client filters by — so the number on a button cannot
       * disagree with what that mode actually shows.
       */
      function dockInkMode() {
        const group = el('div', { class: 'dshwxy-choice' })
        for (const option of [
          { value: 'auto', text: '正常', title: '所有壁纸都参与轮播' },
          { value: 'dark', text: '深色', title: '只轮播白字的壁纸（深色图）' },
          { value: 'light', text: '浅色', title: '只轮播黑字的壁纸（浅色图）' },
        ]) {
          const button = el('button', { type: 'button', text: option.text, title: option.title })
          button.addEventListener('click', () => setSetting('inkMode', option.value))
          dockInkButtons.set(option.value, button)
          group.appendChild(button)
        }
        return el('div', { class: 'dshwxy-dock-row' }, [
          el('label', { text: '壁纸明暗' }),
          el('div', { class: 'dshwxy-dock-ctl' }, [group]),
        ])
      }

      function dockTextMode() {
        const group = el('div', { class: 'dshwxy-choice' })
        for (const option of [
          { value: 'auto', text: '自动', title: '按这张壁纸的实测明暗决定' },
          { value: 'black', text: '黑字', title: '这张图固定用黑字' },
          { value: 'white', text: '白字', title: '这张图固定用白字' },
        ]) {
          const button = el('button', { type: 'button', text: option.text, title: option.title })
          button.addEventListener('click', () => setTextChoice(option.value))
          dockTextButtons.set(option.value, button)
          group.appendChild(button)
        }
        return el('div', { class: 'dshwxy-dock-row' }, [
          el('label', { text: '文字颜色' }),
          el('div', { class: 'dshwxy-dock-ctl' }, [group]),
        ])
      }

      /** Push the current settings and carousel state into the dock's controls. */
      function syncDock() {
        if (!dock || !settings) return
        for (const [key, control] of dockControls) {
          const value = settings[key]
          if (value === undefined) continue
          if (control.range) {
            const display = Math.round(value * control.factor * 100) / 100
            control.range.value = String(display)
            if (document.activeElement !== control.num) control.num.value = String(display)
          } else if (control.check) {
            control.check.checked = Boolean(value)
          } else if (control.select) {
            control.select.value = String(value)
          }
        }
        if (dockPauseBtn && dockPauseBtn.dataset.active !== (paused ? 'true' : 'false')) {
          // The button is the icon, so the state change is a swap rather than a
          // label: play shows while it is paused, since that is what a click does.
          // The ring says which state it is in, for anyone who reads the icon as a
          // status rather than as an action.
          //
          // Guarded on the state rather than written unconditionally: this runs on
          // every emit, and `replaceChildren` throws away and rebuilds nine SVG
          // nodes each time — including for the resize events that arrive
          // continuously while a window edge is dragged.
          dockPauseBtn.replaceChildren(icon(paused ? 'play' : 'pause'))
          dockPauseBtn.title = paused ? '继续' : '暂停'
          dockPauseBtn.dataset.active = paused ? 'true' : 'false'
        }
        if (dockPrevBtn) {
          // It is an undo in one order and a step in the others, and the tooltip is
          // the only place that can say which one is in force right now.
          const title = settings.order === 'shuffle' ? '上一张（回到刚才那张）' : '上一张'
          if (dockPrevBtn.title !== title) dockPrevBtn.title = title
        }
        if (dockTextButtons.size) {
          // The pinned value is what the button reflects. When nothing is pinned
          // the ink still has to be VISIBLE — it is what the text is actually
          // doing — so the button for the ink in force is marked as implied
          // rather than as chosen, and 自动 is not filled in: under a mode, 自动 is
          // not what is deciding.
          const pinned = pinnedChoice(current)
          const implied = textChoice(current)
          for (const [value, button] of dockTextButtons) {
            const active = value === 'auto' ? (pinned === null ? 'true' : 'false') : (value === pinned ? 'true' : 'false')
            const hint = value === 'auto' ? 'false' : (pinned === null && value === implied ? 'true' : 'false')
            if (button.dataset.active !== active) button.dataset.active = active
            if (button.dataset.implied !== hint) button.dataset.implied = hint
          }
        }
        if (dockInkButtons.size) {
          const active = (settings && settings.inkMode) || 'auto'
          // Counted here rather than taken from the manifest, so the number moves
          // the instant a photo is pinned, a mode is picked or the dim slider
          // settles — none of which reloads the manifest.
          const pools = livePoolCounts()
          const label = { auto: '正常', dark: '深色', light: '浅色' }
          for (const [value, button] of dockInkButtons) {
            if (button.dataset.active !== (value === active ? 'true' : 'false')) {
              button.dataset.active = value === active ? 'true' : 'false'
            }
            // The count of what this mode would show, so a small pool is visible
            // before entering it rather than after.
            const next = label[value] + ' · ' + pools[value]
            if (button.textContent !== next) button.textContent = next
          }
        }
        syncPeek()
        // The count and the position, and nothing else: what is paused, which ink
        // the wallpaper asked for, and what was just deleted all change on their
        // own schedule and would keep moving the number the jump box sits next to.
        if (dockCount) {
          // Same reasoning as the pause button: a textContent write is a DOM
          // mutation and a style invalidation even when the string is identical.
          //
          // Under a mode the number is the POOL's, not the library's: 1978 张 while
          // the carousel can only reach 743 of them is not a count, it is a lie
          // about what 下一张 will do. `order` is the round, so its length is the
          // honest number — and it already accounts for photos the pool cannot
          // place because the measurement has not reached them.
          const mode = (settings && settings.inkMode) || 'auto'
          const inPool = order.length
          const label = (mode === 'auto'
            ? manifest.items.length + ' 张'
            : (mode === 'dark' ? '深色' : '浅色') + ' ' + inPool + ' 张')
            + ' · 第 ' + (state.index + 1) + ' 张'
          if (dockCount.textContent !== label) dockCount.textContent = label
        }
        if (dockJump) {
          const max = String(Math.max(1, manifest.items.length))
          if (dockJump.max !== max) dockJump.max = max
          // Never while it is being typed into: the value there is the user's.
          const at = String(state.index + 1)
          if (document.activeElement !== dockJump && dockJump.value !== at) dockJump.value = at
        }
        if (dockMessage) {
          // Errors only. The paused flag, the ink the wallpaper asked for and the
          // last deletion are all readable where they are decided — from the
          // transport's own icon, the 自动/黑字/白字 row, and the photo being gone —
          // so repeating them here only added a line that kept changing on its own.
          const notes = []
          if (state.error) notes.push('⚠ ' + state.error)
          const text = notes.join(' · ')
          if (dockMessage.textContent !== text) dockMessage.textContent = text
          dockMessage.hidden = notes.length === 0
        }
      }

      /** The edges the dock snaps to. */
      const DOCK_EDGES = ['left', 'right', 'top', 'bottom']

      function validPose(pose) {
        return Boolean(pose) && DOCK_EDGES.indexOf(pose.edge) >= 0 &&
          typeof pose.along === 'number' && Number.isFinite(pose.along) && pose.along >= 0 && pose.along <= 1
      }

      /**
       * Where the dock was left.
       *
       * Two stores, the same arrangement as the photo position: the browser's own
       * is what actually puts it back on the next load, and the settings document
       * beside it is the durable record that survives a cleared cache or a
       * different browser. The browser's copy is read first, because it is the one
       * that certainly belongs to this window.
       */
      function readDockPose() {
        try {
          const raw = JSON.parse(localStorage.getItem(DOCK_STORAGE_KEY) || 'null')
          if (validPose(raw)) return raw
        } catch (err) { /* fall through to the settings copy */ }
        if (settings && validPose(settings.dockPose)) return settings.dockPose
        return { edge: 'right', along: 0.5 }
      }

      function writeDockPose(pose) {
        try { localStorage.setItem(DOCK_STORAGE_KEY, JSON.stringify(pose)) } catch (err) { /* not fatal */ }
        // …and into the settings document, so the position is a record rather
        // than a property of this browser profile.
        setSetting('dockPose', pose)
      }

      /**
       * Reserved strip at the top of the window, in CSS pixels.
       *
       * The Electron desktop client draws its own 40 DIP shell — the 「应用 / 编辑」
       * menu bar — in a view ABOVE this document, so a dock pinned to the top edge
       * sits underneath it: it is painted, `elementFromPoint()` still finds it, and
       * yet no pointer ever reaches it, because the shell's view takes the input
       * first. Nothing in this document can observe that view, so the only cure is
       * to keep the dock clear of the strip. The browser build has no such bar;
       * paying 48px there is cheaper than two divergent layouts.
       */
      const TOP_SHELL_INSET = 48

      /** Put the dock where its pose says, in pixels against the live window. */
      function placeDock(pose) {
        if (!dock) return
        const rect = dock.getBoundingClientRect()
        const w = rect.width || 22
        const h = rect.height || 96
        const margin = 10
        const along = Math.min(1, Math.max(0, pose.along))
        let left
        let top
        if (pose.edge === 'right' || pose.edge === 'left') {
          left = pose.edge === 'right' ? window.innerWidth - w - margin : margin
          // A full-height run for the side edges, starting below the shell too.
          top = TOP_SHELL_INSET + along * Math.max(0, window.innerHeight - h - TOP_SHELL_INSET)
        } else {
          top = pose.edge === 'bottom' ? window.innerHeight - h - margin : TOP_SHELL_INSET
          left = along * Math.max(0, window.innerWidth - w)
        }
        dock.dataset.edge = pose.edge
        dock.style.left = Math.round(left) + 'px'
        dock.style.top = Math.round(top) + 'px'
      }

      /** Fold the panel away now, if nothing is holding it open. */
      function collapseDock() {
        if (dockCollapseTimer) {
          clearTimeout(dockCollapseTimer)
          dockCollapseTimer = null
        }
        if (dock && !dockDragging && !peekDragging) dock.dataset.open = 'false'
      }

      /**
       * Fold it away after a moment.
       *
       * The delay is not a grace period for the user — it is the time a pointer
       * needs to cross the 6px between the tab and the panel, which fires a
       * `pointerleave` on the way even though the pointer never left the card.
       * Entering either box cancels it. Anything much longer than this reads as the
       * card refusing to leave, which is what it did at the old 900ms.
       */
      function scheduleCollapse() {
        if (dockCollapseTimer) clearTimeout(dockCollapseTimer)
        dockCollapseTimer = setTimeout(() => {
          dockCollapseTimer = null
          if (dock && !dockDragging && !peekDragging) dock.dataset.open = 'false'
        }, DOCK_COLLAPSE_MS)
      }

      /**
       * Whether a point is over the dock's tab or its panel.
       *
       * Their union, plus a little slack: they are two separate boxes with a gap
       * between them, and both are part of what the user sees as the card.
       */
      function overDock(x, y) {
        for (const part of [dockTab, dockPanel]) {
          if (!part) continue
          const r = part.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) continue
          if (x >= r.left - DOCK_HOVER_SLACK && x <= r.right + DOCK_HOVER_SLACK &&
            y >= r.top - DOCK_HOVER_SLACK && y <= r.bottom + DOCK_HOVER_SLACK) return true
        }
        return false
      }

      /**
       * Watch the pointer while the panel is open, and fold it the moment the
       * pointer is off the card.
       *
       * `pointerleave` alone cannot say this. It fires for the 6px gap between the
       * tab and the panel, and it does not fire at all when the pointer was already
       * outside at the moment the panel opened — which is where a drag leaves it,
       * since the dock stops following the pointer at the window edge. The card
       * then stayed open until the pointer happened to come back and leave again.
       */
      function onDockPointerMove(event) {
        if (!dock || dockDragging || peekDragging || dock.dataset.open !== 'true') return
        if (overDock(event.clientX, event.clientY)) {
          if (dockCollapseTimer) {
            clearTimeout(dockCollapseTimer)
            dockCollapseTimer = null
          }
          return
        }
        collapseDock()
      }

      /** Drag by the tab or the panel title; snap to the nearest edge on release. */
      function makeDraggable(handle) {
        handle.addEventListener('pointerdown', (event) => {
          if (event.button !== 0) return
          event.preventDefault()
          dockDragging = true
          if (dockCollapseTimer) clearTimeout(dockCollapseTimer)
          dock.dataset.open = 'true'
          const rect = dock.getBoundingClientRect()
          const grabX = event.clientX - rect.left
          const grabY = event.clientY - rect.top
          const onMove = (move) => {
            const left = Math.min(window.innerWidth - rect.width - 4, Math.max(4, move.clientX - grabX))
            const top = Math.min(window.innerHeight - rect.height - 4, Math.max(4, move.clientY - grabY))
            dock.style.left = Math.round(left) + 'px'
            dock.style.top = Math.round(top) + 'px'
          }
          const onUp = () => {
            window.removeEventListener('pointermove', onMove)
            window.removeEventListener('pointerup', onUp)
            dockDragging = false
            const box = dock.getBoundingClientRect()
            const cx = box.left + box.width / 2
            const cy = box.top + box.height / 2
            // Snap to whichever edge the dock's centre is nearest to.
            const edge = [
              { edge: 'left', d: cx },
              { edge: 'right', d: window.innerWidth - cx },
              { edge: 'top', d: cy },
              { edge: 'bottom', d: window.innerHeight - cy },
            ].sort((a, b) => a.d - b.d)[0].edge
            const vertical = edge === 'left' || edge === 'right'
            const span = vertical ? window.innerHeight - box.height : window.innerWidth - box.width
            const position = vertical ? box.top : box.left
            const pose = { edge: edge, along: span > 0 ? Math.min(1, Math.max(0, position / span)) : 0.5 }
            placeDock(pose)
            writeDockPose(pose)
            scheduleCollapse()
          }
          window.addEventListener('pointermove', onMove)
          window.addEventListener('pointerup', onUp)
        })
      }

      /**
       * Step back to the photo that was on screen before this one.
       *
       * Popped off the played stack, skipping files that have since been deleted.
       * Nothing is pushed: going back and then forward again has to land on the
       * photo the user came from, which it does because 「下一张」 remembers what
       * is on screen before it advances. When the stack is empty — the first
       * photo of the session — this does nothing at all rather than jumping
       * somewhere arbitrary.
       *
       * A manual step restarts the interval so the photo on screen gets its full
       * time; while paused it stays paused.
       */
      function prev() {
        if (!order.length) return
        // Shuffled: the last photo that was actually on screen, because in a
        // shuffled round the previous slot means nothing.
        if (settings && settings.order === 'shuffle') {
          let file = ''
          while (played.length) {
            const candidate = played.pop()
            if (exists(candidate)) { file = candidate; break }
          }
          if (file) {
            const itemAt = manifest.items.findIndex((item) => item.file === file)
            const slot = order.indexOf(itemAt)
            if (slot >= 0) cursor = slot
            show(manifest.items[itemAt], { fade: true })
            restartTimer()
            return
          }
          // Nothing left to undo — a fresh session has an empty stack. Fall through
          // to the step so the button is never dead.
        }
        // 顺序/倒序, or an undo with nothing to undo: one slot back, wrapping to the
        // end, which is what "the previous one" means in a sequence.
        cursor = (cursor - 1 + order.length) % order.length
        show(manifest.items[order[cursor]], { fade: true })
        restartTimer()
      }

      /**
       * Jump to the Nth photo of the running order.
       *
       * The number is the one the status line shows — a position in the CURRENT
       * order, not an index into the manifest — so typing back what is already on
       * screen is a no-op, and the same is true in shuffle mode.
       *
       * Out of range lands on the ends instead of being refused: below 1 is the
       * first photo, above the count is the last. A number naming a photo that has
       * since vanished slides on to the next live one, the way `next` steps over
       * one — the manifest only lists files that existed when it was built.
       */
      function jumpTo(value) {
        const total = order.length
        if (!total) return
        const wanted = Math.min(total, Math.max(1, Math.floor(Number(value)) || 1))
        for (let hop = 0; hop < total; hop++) {
          const slot = (wanted - 1 + hop) % total
          const item = manifest.items[order[slot]]
          if (!item || unreachable.has(item.file)) continue
          // Already on screen: the box is normalised below, nothing is repainted.
          if (current && current.file === item.file) break
          remember()
          cursor = slot
          show(item, { fade: true })
          restartTimer()
          break
        }
        syncDock()
      }

      /**
       * Whether the carousel was left paused.
       *
       * The browser's copy decides, because it is certainly this window's; the
       * settings document is the fallback that survives a cleared cache or a
       * different browser — the same precedence `readDockPose` uses, and for the
       * same reason. `settings` is null before the first load resolves, so the
       * browser's copy is answering at that point, which is exactly when it is
       * needed.
       */
      function isPaused() {
        try {
          const local = localStorage.getItem(PAUSE_KEY)
          if (local === 'true') return true
          if (local === 'false') return false
        } catch (err) { /* private mode: the settings copy below still answers */ }
        return Boolean(settings && settings.paused)
      }

      /**
       * Remember that the carousel was stopped or restarted.
       *
       * Written straight to the settings document rather than through
       * `updateSettings`, for the reason `savePosition` gives: that path re-applies
       * the whole settings object, and re-applying it here would feed the reply
       * back into the state that produced it. Nothing on screen depends on the
       * reply, so a failed POST is not worth reporting — the browser's copy has
       * already made the decision stick.
       */
      function persistPaused(value) {
        try { localStorage.setItem(PAUSE_KEY, value ? 'true' : 'false') } catch (err) { /* server copy only */ }
        fetch(ROUTE + '/settings.json', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paused: Boolean(value) }),
        }).catch(() => { /* the carousel keeps the state this session regardless */ })
      }

      /**
       * Take the stored pause state as the truth and make the session follow it.
       *
       * Called once the settings document arrives, because the two copies are read
       * at different moments: `paused` is seeded from localStorage before anything
       * has been fetched — which is what makes a reload of a paused session come up
       * paused — and the settings copy cannot be consulted until the GET resolves.
       * Without this the settings copy was dead weight: a cleared cache, a private
       * window or another browser would start playing against a document that says
       * the user stopped it.
       *
       * Copying into `paused` is only safe because unpausing writes BOTH copies
       * before the timer restarts, so the two cannot disagree in the interval
       * between the click and the reply.
       */
      function adoptStoredPause() {
        paused = isPaused()
        if (!paused) return
        if (timer) { clearInterval(timer); timer = null }
        syncDock()
      }

      function togglePause() {
        // Read before writing: the stored state is what the page came up in, so
        // the first click acts on what the user sees rather than on the literal
        // `false` a fresh closure starts with.
        paused = !isPaused()
        persistPaused(paused)
        if (!paused) restartTimer()
        else if (timer) { clearInterval(timer); timer = null }
        syncDock()
      }

      function buildDock() {
        if (document.getElementById(DOCK_ID)) return
        const title = el('div', { class: 'dshwxy-dock-title' }, [el('span', { text: '壁纸' }), el('span', { text: '⠿' })])
        dockCount = el('span', { class: 'dshwxy-dock-count', text: '' })
        dockJump = el('input', {
          class: 'dshwxy-jump',
          type: 'number',
          min: '1',
          step: '1',
          title: '跳到第几张（回车）',
          on: {
            keydown: (event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              jumpTo(dockJump.value)
              dockJump.blur()
            },
            // Fires on blur and on the arrow keys' commit, so a typed number does
            // not sit there unapplied because the user clicked somewhere else.
            change: () => jumpTo(dockJump.value),
          },
        })
        dockStatus = el('div', { class: 'dshwxy-dock-status' }, [dockCount, dockJump])
        dockMessage = el('div', { class: 'dshwxy-dock-message', hidden: 'hidden', text: '' })
        dockPauseBtn = iconButton('pause', '暂停', togglePause)
        dockPrevBtn = iconButton('prev', '上一张', prev)
        const rows = [
          el('div', { class: 'dshwxy-transport' }, [
            dockPrevBtn,
            dockPauseBtn,
            iconButton('next', '下一张', () => { next(); restartTimer() }),
            iconButton('trash', '删除当前这张', deleteCurrent, 'dshwxy-danger'),
          ]),
          dockPeekPanel(),
          dockSlider('面板不透明', 'panelOpacity', { min: 0, max: 100, step: 2, factor: 100, unit: '%' }),
          dockSlider('卡片不透明', 'cardOpacity', { min: 0, max: 100, step: 2, factor: 100, unit: '%' }),
          dockSlider('壁纸不透明', 'wallpaperOpacity', { min: 0, max: 100, step: 2, factor: 100, unit: '%' }),
          // The dim slider moves photos between the pools as it is dragged, so its
          // pool is re-derived when the value settles — see dockSlider's onCommit.
          dockSlider('压暗遮罩', 'dim', {
            min: 0, max: 80, step: 2, factor: 100, unit: '%',
            onCommit: () => { syncInk(); resyncPool() },
          }),
          dockSlider('切换间隔', 'intervalSeconds', { min: 5, max: 60, step: 5, unit: '秒' }),
          dockSelect('顺序', 'order', [
            { value: 'shuffle', text: '随机' },
            { value: 'name', text: '顺序-名称' },
            { value: 'name-reverse', text: '倒序-名称' },
            { value: 'time', text: '顺序-时间' },
            { value: 'time-reverse', text: '倒序-时间' },
          ]),
          dockTextMode(),
          dockInkMode(),
          dockToggle('启用壁纸', 'enabled'),
          el('div', { class: 'dshwxy-dock-btns' }, [
            el('button', { class: 'dshwxy-btn', text: '重新载入清单', on: { click: () => { state.error = null; load() } } })
          ]),
        ]
        const panel = el('div', { class: 'dshwxy-panel' }, [title, dockStatus, dockMessage].concat(rows))
        const tab = el('div', { class: 'dshwxy-tab', title: '壁纸控制（可拖动，贴边自动收起）', text: '壁纸' })
        dock = el('div', { id: DOCK_ID, 'data-edge': 'right', 'data-open': 'false' }, [panel, tab])
        dockPanel = panel
        dockTab = tab
        // Hover reveals the panel; the tab doubles as the drag handle, so it has
        // to stay where the pointer left it while the panel opens beside it.
        dock.addEventListener('pointerenter', () => {
          if (dockCollapseTimer) clearTimeout(dockCollapseTimer)
          dock.dataset.open = 'true'
        })
        dock.addEventListener('pointerleave', scheduleCollapse)
        // Leaving is judged from the pointer's own position, not from where the
        // boundary events happen to fire — see onDockPointerMove.
        window.addEventListener('pointermove', onDockPointerMove)
        makeDraggable(tab)
        makeDraggable(title)
        document.body.appendChild(dock)
        placeDock(readDockPose())
        syncDock()
      }

      // Built last: everything above is a `const`/`let` in this scope, and the
      // dock's builder reads them.
      buildDock()

      return () => { for (const d of disposers) { try { d() } catch (e) { /* teardown must not throw */ } } }
    }

    exports.name = 'dsh-face-wallpaper-client'
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})




