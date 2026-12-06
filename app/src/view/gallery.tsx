import { AssetType } from '../types'
import { ThemeScript } from './theme'
import { GalleryItem, LightboxConfig, MetadataConfig, GroupByDateMode, UploadConfig } from '../shared/types'
import { ASSET_VERSION } from '../version'
import { jsonForInlineScript } from '../utils/text'
import { StrokeIcon } from './icon'
import { ICON_CLOSE, ICON_DOWNLOAD, ICON_EMPTY, ICON_SELECT } from '../shared/icons'
import { itemDateRange } from './dateRange'

export type { GalleryItem, LightboxConfig, MetadataConfig, GroupByDateMode, UploadConfig }

export interface GalleryProps {
  items: GalleryItem[]
  title: string
  description: string
  publicBaseUrl: string
  path: string
  showDownloadZip: boolean
  showTitle: boolean
  // Formatted "available until" date shown in the subtitle, or undefined when
  // ipp.gallery.showExpiryDate is off or the share never expires.
  expiryDate?: string
  openItem?: number
  ogImageItem?: GalleryItem
  lightboxConfig: LightboxConfig
  metadataConfig: MetadataConfig
  groupByDate: GroupByDateMode | false
  metaBase?: string
  // [FORK] Mount the timeline scrubber. See `ipp.gallery.timeline`.
  timeline?: boolean
  // [FORK] Present only when this share accepts uploads.
  upload?: UploadConfig
}

export function Gallery (props: GalleryProps) {
  const initJson = jsonForInlineScript({
    items: props.items,
    openItem: props.openItem,
    lightboxConfig: props.lightboxConfig,
    metadataConfig: props.metadataConfig,
    groupByDate: props.groupByDate,
    metaBase: props.metaBase,
    timeline: props.timeline,
    upload: props.upload
  })
  const firstItem = props.items[0]
  // og:image prefers the album cover (passed via props); for videos, previewUrl
  // points to the .mp4, so use thumbnailUrl to keep og:image a still JPEG.
  const ogItem = props.ogImageItem || firstItem
  const ogImageAsset = ogItem
    ? (ogItem.type === AssetType.video ? ogItem.thumbnailUrl : ogItem.previewUrl)
    : ''
  const ogImageUrl = ogItem ? props.publicBaseUrl + ogImageAsset : ''
  // The title block also carries the subtitle (item count + optional expiry),
  // so it renders when a title is wanted OR there's an expiry date to show.
  const showHeaderText = props.showTitle || !!props.expiryDate
  /*
    [FORK] "May 15 - Sep 9, 2026" ahead of the item count, the way Immich and
    Photos label an album. Derived here from the items already passed to the
    view rather than threaded through as another prop, so no caller has to be
    updated and a share that somehow has no dates simply renders without it.
  */
  const dateRange = itemDateRange(props.items)

  return (
    <html lang="en">
      <head>
        <ThemeScript/>
        <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
        <title>{props.title}</title>
        <meta property="og:title" content={props.title}/>
        <meta name="twitter:title" content={props.title}/>
        {props.description && <>
          <meta name="description" content={props.description}/>
          <meta property="og:description" content={props.description}/>
          <meta property="twitter:description" content={props.description}/>
        </>}
        {firstItem && <>
          <meta property="og:image" content={ogImageUrl}/>
          <meta name="twitter:image" content={ogImageUrl}/>
          <meta name="twitter:card" content="summary_large_image"/>
        </>}
        <link rel="icon" href="/share/static/favicon.ico" type="image/x-icon"/>
        <link type="text/css" rel="stylesheet" href={`/share/static/${ASSET_VERSION}/style.css`}/>
        <link type="text/css" rel="stylesheet" href="/share/static/photoswipe/photoswipe.css"/>
        <link type="text/css" rel="stylesheet" href={`/share/static/${ASSET_VERSION}/photoswipe-overrides.css`}/>
        {props.upload && (
          <link type="text/css" rel="stylesheet" href={`/share/static/${ASSET_VERSION}/upload.css`}/>
        )}
      </head>
      <body>
        {/* [FORK] Header restructured into an action bar above the title block,
            mirroring Immich's album view: a floating pill of icon actions
            pinned to the top-right, then the album identity beneath it.

            The `.header-actions` group is rendered HERE even when it would be
            empty, because `client/upload/init.ts` looks it up to mount the
            upload button and would otherwise build its own competing one. */}
        <header id="header">
          <div class="header-bar">
            <div class="header-actions">
              {props.showDownloadZip && (
                <button id="select-mode" class="header-action" type="button"
                  title="Select photos" aria-label="Select photos" aria-pressed="false">
                  <StrokeIcon paths={ICON_SELECT}/>
                </button>
              )}
              {props.showDownloadZip && (
                <a id="download-all" class="header-action" href={props.path + '/download'}
                  title="Download all" aria-label="Download all">
                  <StrokeIcon paths={ICON_DOWNLOAD}/>
                </a>
              )}
            </div>
          </div>
          {showHeaderText && (
            <div class="header-text">
              {props.showTitle && <h1>{props.title || 'Gallery'}</h1>}
              <p class="subtitle">
                {dateRange && <>{dateRange}{' · '}</>}
                {props.items.length}{' '}
                {props.items.length === 1 ? 'item' : 'items'}
                {props.expiryDate && (
                  <>{' · available until '}{props.expiryDate}</>
                )}
              </p>
            </div>
          )}
        </header>
        {props.description && (
          <p id="album-description">{props.description}</p>
        )}
{/* Container is intentionally empty - web.js's virtualisation manager
            populates it with only the tiles within the viewport buffer. */}
        <div id="gallery"></div>
        {/* [FORK] Empty state. An album with no visible items renders a blank
            page upstream; with uploads enabled that is the state the first
            visitor arrives in, so it needs to say something. Rendered here
            rather than by the client so it is present without JavaScript. */}
        {props.items.length === 0 && (
          <div id="gallery-empty">
            <StrokeIcon paths={ICON_EMPTY}/>
            <p>{props.upload ? 'No photos yet - drop some in to get started.' : 'There are no photos in this album.'}</p>
          </div>
        )}
        {props.showDownloadZip && (
          <div id="select-toolbar" hidden>
            <button id="select-cancel" class="toolbar-btn" type="button" aria-label="Exit selection mode">
              <StrokeIcon paths={ICON_CLOSE}/>
            </button>
            <span id="select-count">0 selected</span>
            <button id="select-all" class="toolbar-btn-text" type="button">Select all</button>
            <button id="select-download" class="toolbar-btn" type="button" aria-label="Download selected">
              <StrokeIcon paths={ICON_DOWNLOAD}/>
            </button>
          </div>
        )}
        {/* Init params for web.js (read at module load). Using a JSON script
            block avoids the cross-script-type coordination problems that come
            with mixing classic and module scripts. */}
        <script
          type="application/json"
          id="ipp-init"
          dangerouslySetInnerHTML={{ __html: initJson }}
        />
        <script type="module" src={`/share/static/${ASSET_VERSION}/js/client/init.js`}></script>
        {/* [FORK] Upload client, loaded only when this share accepts uploads.
            It builds its own UI from the `upload` block of the init JSON, so
            no other markup on this page has to know about the feature. */}
        {props.upload && (
          <script type="module" src={`/share/static/${ASSET_VERSION}/js/client/upload/init.js`}></script>
        )}
      </body>
    </html>
  )
}
