import { STROKE_ICON_ATTRS } from '../shared/icons'

/*
  [FORK] Server-side renderer for the stroked icon vocabulary in
  `shared/icons.ts`.

  It exists so that no view can render an icon at the wrong weight: the
  presentation attributes come from one exported constant rather than being
  retyped per `<svg>`, which is how upstream's inline glyphs drifted into three
  different sizes and two different fill styles.
*/

interface IconProps {
  /** Path data, from one of the `ICON_*` exports in `shared/icons.ts`. */
  paths: readonly string[]
  /** Optional class for sizing; the stroke presentation is never overridable. */
  class?: string
}

export function StrokeIcon ({ paths, class: className }: IconProps) {
  return (
    <svg {...STROKE_ICON_ATTRS} class={className} aria-hidden="true">
      {paths.map(d => <path d={d}/>)}
    </svg>
  )
}
