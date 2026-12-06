import { describe, expect, it } from 'vitest'
import { h } from 'preact'
import { renderPage } from '../src/view/render'
import { Gallery, GalleryProps } from '../src/view/gallery'
import { Password } from '../src/view/password'
import { GalleryItem } from '../src/shared/types'
import { STROKE_ICON_ATTRS } from '../src/shared/icons'

/*
  [FORK] Server-rendered page chrome.

  These are regression tests for the redesign, and each one pins a decision
  that is easy to undo by accident:

    - the action group is rendered even when EMPTY, because the upload client
      mounts into it. Drop it when there are no server-side actions and the
      upload button silently builds a second, differently-styled group.
    - the password page must not reference pico.min.css. That second CSS
      framework is exactly what made it look like a different product.
    - icons must carry the shared stroke presentation, not a bare fill.
*/

function item (id: string, date?: string): GalleryItem {
  return {
    id,
    type: 'IMAGE',
    previewUrl: '/p/' + id,
    thumbnailUrl: '/t/' + id,
    downloadFilename: id + '.jpg',
    localDateTime: date
  } as GalleryItem
}

function gallery (overrides: Partial<GalleryProps> = {}): string {
  const props: GalleryProps = {
    items: [item('a', '2026-05-15T10:00:00'), item('b', '2026-09-09T10:00:00')],
    title: 'Graduation',
    description: '',
    publicBaseUrl: 'https://example.com',
    path: '/share/abc',
    showDownloadZip: true,
    showTitle: true,
    lightboxConfig: {},
    metadataConfig: {
      descriptionInCaption: false,
      descriptionInSidebar: false,
      sidebarHasContent: false,
      locationWebLink: false
    },
    groupByDate: false,
    ...overrides
  } as GalleryProps
  return renderPage(h(Gallery, props))
}

describe('gallery header', () => {
  it('renders the action pill inside the header bar', () => {
    const html = gallery()
    expect(html).toContain('class="header-bar"')
    expect(html).toContain('class="header-actions"')
  })

  it('renders a select-mode button when downloads are allowed', () => {
    const html = gallery()
    expect(html).toContain('id="select-mode"')
    expect(html).toContain('aria-label="Select photos"')
    // Starts un-pressed; the client flips it when selection mode activates.
    expect(html).toContain('aria-pressed="false"')
  })

  it('renders the action group even when it would be empty', () => {
    // The upload client looks this up to mount its button. Without it the
    // upload control builds a competing group and the two stop lining up.
    const html = gallery({ showDownloadZip: false, showTitle: false })
    expect(html).toContain('class="header-actions"')
    expect(html).not.toContain('id="select-mode"')
    expect(html).not.toContain('id="download-all"')
  })

  it('puts the date range ahead of the item count in the subtitle', () => {
    const html = gallery()
    expect(html).toContain('May 15 – Sep 9, 2026 · 2 items')
  })

  it('still renders the count when no item has a date', () => {
    const html = gallery({ items: [item('a'), item('b')] })
    expect(html).toContain('2 items')
    expect(html).not.toContain('·  ')
  })

  it('keeps the expiry date after the count', () => {
    const html = gallery({ expiryDate: '2026-12-01' })
    expect(html).toContain('· available until 2026-12-01')
  })

  it('draws chrome icons with the shared stroke presentation', () => {
    const html = gallery()
    expect(html).toContain('stroke-width="' + STROKE_ICON_ATTRS['stroke-width'] + '"')
    expect(html).toContain('stroke="currentColor"')
    // The old filled Material glyph for "download all" is gone.
    expect(html).not.toContain('M5,20H19V18H5M19,9H15V3H9V9H5L12,16L19,9Z')
  })

  it('renders the empty state with a stroked icon', () => {
    const html = gallery({ items: [] })
    expect(html).toContain('id="gallery-empty"')
    expect(html).toContain('There are no photos in this album.')
  })

  it('invites an upload in the empty state when the share accepts them', () => {
    const html = gallery({
      items: [],
      upload: {
        endpoint: '/share/abc/upload',
        pinEndpoint: '/share/abc/upload/pin',
        token: 't',
        maxFileSizeMb: 10,
        maxFiles: 5,
        pinRequired: false,
        allowedExtensions: ['jpg']
      }
    } as Partial<GalleryProps>)
    expect(html).toContain('drop some in to get started')
  })
})

describe('password page', () => {
  const rendered = (invalid = false) =>
    renderPage(h(Password, { shareKey: 'abc', notifyInvalidPassword: invalid }))

  it('no longer loads pico.min.css', () => {
    // A second CSS framework, used by nothing else, was why this page looked
    // like a different product to the gallery it guards.
    expect(rendered()).not.toContain('pico')
  })

  it('loads the gallery stylesheet instead', () => {
    expect(rendered()).toContain('style.css')
  })

  it('runs the theme script so dark mode applies before first paint', () => {
    // Without this a visitor in dark mode got a white flash and a white page.
    expect(rendered()).toContain('classList.add')
  })

  it('keeps a working no-JS form post', () => {
    const html = rendered()
    expect(html).toContain('method="post"')
    expect(html).toContain('action="/share/unlock"')
    expect(html).toContain('name="key" value="abc"')
  })

  /*
    Both assertions below must look at the MARKUP only. The same strings
    ("That password is not correct.", "has-error") also appear inside the
    inline enhancement script, which sets them at runtime - so a naive
    `toContain` over the whole document passes no matter what was rendered.
  */
  const errorParagraph = (html: string) =>
    html.match(/<p id="unlock-error"[^>]*>(.*?)<\/p>/)?.[1] ?? null
  const formTag = (html: string) => html.match(/<form id="unlock"[^>]*>/)?.[0] ?? null

  it('renders an empty live region on a first visit', () => {
    const html = rendered(false)
    expect(errorParagraph(html)).toBe('')
    expect(formTag(html)).not.toContain('has-error')
  })

  it('reports a rejected password in the live region and marks the form', () => {
    const html = rendered(true)
    expect(errorParagraph(html)).toBe('That password is not correct.')
    expect(formTag(html)).toContain('has-error')
    expect(html).toContain('aria-live="assertive"')
  })

  it('asks robots not to index a locked share', () => {
    expect(rendered()).toContain('noindex')
  })
})

describe('timeline scrubber flag', () => {
  it('reaches the client as a resolved boolean in the init JSON', () => {
    expect(gallery({ timeline: true } as Partial<GalleryProps>)).toContain('"timeline":true')
    expect(gallery({ timeline: false } as Partial<GalleryProps>)).toContain('"timeline":false')
  })

  it('is absent rather than guessed when the caller did not set it', () => {
    // The client treats "absent" as on, so an older cached page still gets a
    // rail - only an explicit false suppresses it.
    expect(gallery()).not.toContain('"timeline"')
  })
})
