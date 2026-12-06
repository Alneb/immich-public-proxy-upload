import { ThemeScript } from './theme'
import { ASSET_VERSION } from '../version'

/*
  [FORK] The landing page shown at the site root when `ipp.showHomePage` is on.

  Upstream hardcoded `background: #262626` in an inline <style> block, so this
  was the one page in the app that ignored the theme entirely: a permanent
  dark-grey slab regardless of the visitor's preference, and visibly a
  different product from the gallery and the password gate.

  It now uses the same tokens and the same pre-paint `ThemeScript` as every
  other page. The logo keeps its deliberate low opacity - this page is a
  "nothing to see here" placeholder, not a destination - but it now sits on
  the right background in both themes.
*/
export function Home () {
  return (
    <html lang="en">
      <head>
        <ThemeScript/>
        <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
        <title>Immich Public Proxy</title>
        {/* Nothing here is worth indexing, and the root should not advertise
            that an Immich instance sits behind it. */}
        <meta name="robots" content="noindex, nofollow"/>
        <link rel="icon" href="/share/static/favicon.ico" type="image/x-icon"/>
        <link type="text/css" rel="stylesheet" href={`/share/static/${ASSET_VERSION}/style.css`}/>
      </head>
      <body class="centered-page">
        <a class="home-mark" href="https://github.com/alangrainger/immich-public-proxy">
          <img src="/share/static/images/ipp.svg" alt="Immich Public Proxy"/>
        </a>
      </body>
    </html>
  )
}
