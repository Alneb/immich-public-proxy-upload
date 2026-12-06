/*
  [FORK] Icon vocabulary for the page chrome (header actions, selection
  toolbar, empty state, password page).

  WHY THIS FILE EXISTS, AND WHY THE ICONS ARE STROKED
  ---------------------------------------------------
  Upstream's chrome icons are filled Material Design glyphs pasted inline at
  each use site: one in `view/gallery.tsx`, one in `client/upload/ui.ts`, more
  in `client/icons.ts`. Nothing held them to a common weight or size, and a
  filled glyph at 22px next to a thin Inter subtitle reads as heavy and, in the
  user's words, boring - it is the visual language of an Android app from 2014.

  Immich's own share view and the Photos-style album header it descends from
  use OUTLINE icons on a 24px grid with a ~1.75px stroke, which sits at the
  same optical weight as the text beside it. These are drawn to that spec.

  Declared as arrays of path data rather than finished SVG markup because the
  two consumers need different representations and must not drift apart:

    - `view/gallery.tsx` and `view/password.tsx` render them as JSX at
      request time.
    - `client/upload/ui.ts` builds them through the DOM, since that module is
      forbidden from touching innerHTML (filenames and server messages are
      attacker-controlled there - see CONTRIBUTING).

  `STROKE_ICON_ATTRS` carries the presentation both consumers must apply, so a
  new icon cannot be added at the wrong weight by copying the wrong example.

  Source shapes follow Lucide's geometry (ISC licence, same 24x24 grid as the
  Material set already vendored), redrawn here as bare path data.
*/

/**
 * Presentation shared by every stroked icon. Spread onto the `<svg>` element
 * (JSX) or applied attribute-by-attribute (DOM). Stroke width is deliberately
 * 1.75 rather than Lucide's default 2: at the 22px render size used in the
 * header, 2px reads heavier than Inter's text stems next to it.
 */
export const STROKE_ICON_ATTRS = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.75',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round'
} as const

/** Enter/leave selection mode: a frame with a check lifting out of it. */
export const ICON_SELECT = [
  'M21 11.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h10',
  'M9 11.5l3 3L22 4.5'
]

/** Download: arrow descending into a tray. Used for "download all" and the toolbar. */
export const ICON_DOWNLOAD = [
  'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4',
  'M7 10l5 5 5-5',
  'M12 15V3'
]

/** Add photos: the picture frame with a plus, matching Immich's own add-to-album. */
export const ICON_ADD_PHOTOS = [
  'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7',
  'M16 5h6',
  'M19 2v6',
  'M8.5 8.5m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0',
  'M21 15l-4.5-4.5L5 21'
]

/** Close / cancel. */
export const ICON_CLOSE = ['M18 6 6 18', 'M6 6l12 12']

/** Empty gallery placeholder: a picture frame with a horizon. */
export const ICON_EMPTY = [
  'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  'M8.5 8.5m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0',
  'M21 15l-4.5-4.5L5 21'
]

/** An open padlock, for the password page's unlock action. */
export const ICON_UNLOCK = [
  'M5 11a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z',
  'M8 9V7a4 4 0 0 1 7.9-.9'
]

/** A closed padlock, for the password page's heading badge. */
export const ICON_LOCK = [
  'M5 11a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z',
  'M8 9V7a4 4 0 0 1 8 0v2'
]

/** Warning triangle, for the upload confirmation dialog. */
export const ICON_WARNING = [
  'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  'M12 9v4',
  'M12 17h.01'
]
