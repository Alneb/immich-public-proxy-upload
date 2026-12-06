import { ThemeScript } from './theme'
import { StrokeIcon } from './icon'
import { ICON_LOCK, ICON_UNLOCK } from '../shared/icons'
import { ASSET_VERSION } from '../version'

/*
  [FORK] Rebuilt on the gallery's own stylesheet.

  This page used to load `pico.min.css` - a whole second CSS framework, used
  by nothing else in the app. That is why it read as a different product to
  the gallery it guards: different type, different controls, no dark mode
  (Pico's auto theme was never wired to `ThemeScript`, so a visitor in dark
  mode got a white flash and a white page), and the form was centred by an
  empty three-column `<div class="grid">` with the outer cells left blank.

  It now uses `style.css`, the same Immich-derived tokens as the gallery, and
  the same `ThemeScript` that sets `html.dark` before first paint. Pico is no
  longer referenced by any view.
*/

interface PasswordProps {
  shareKey: string
  notifyInvalidPassword: boolean
}

/*
  Progressive enhancement, unchanged in substance from upstream: the form is a
  real POST target, and this script upgrades it to fetch + reload so a wrong
  password doesn't cost a full navigation.

  [FORK] Two additions. A failed attempt now reports itself instead of
  appearing to do nothing - upstream's version silently ignored any non-200,
  so a wrong password looked identical to a dead server. And the submit button
  is disabled while the request is in flight, so a double-press cannot fire two
  unlock attempts against the PIN-style rate limiting.
*/
const submitScript = `
  (function () {
    var form = document.getElementById('unlock')
    var error = document.getElementById('unlock-error')
    var button = form.querySelector('button[type=submit]')
    var input = form.querySelector('input[name=password]')

    function fail (message) {
      error.textContent = message
      form.classList.add('has-error')
      input.focus()
      input.select()
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault()
      error.textContent = ''
      form.classList.remove('has-error')
      button.disabled = true
      var data = Object.fromEntries(new FormData(form).entries())
      fetch('/share/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
      }).then(function (res) {
        if (res.status === 200) {
          window.location.reload()
          return
        }
        button.disabled = false
        fail(res.status === 429
          ? 'Too many attempts. Please wait a moment and try again.'
          : 'That password is not correct.')
      }).catch(function () {
        button.disabled = false
        fail('Could not reach the server. Check your connection and try again.')
      })
    })
  })()
`

export function Password ({ shareKey, notifyInvalidPassword }: PasswordProps) {
  return (
    <html lang="en">
      <head>
        <ThemeScript/>
        <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
        <title>Password required</title>
        {/* A locked share should never be indexed or previewed. */}
        <meta name="robots" content="noindex, nofollow"/>
        <link rel="icon" href="/share/static/favicon.ico" type="image/x-icon"/>
        <link type="text/css" rel="stylesheet" href={`/share/static/${ASSET_VERSION}/style.css`}/>
      </head>
      <body class="centered-page">
        <main class="auth-card">
          <div class="auth-badge" aria-hidden="true">
            <StrokeIcon paths={ICON_LOCK}/>
          </div>
          <h1>This album is private</h1>
          <p class="auth-lede">Enter the password you were given to view the photos.</p>

          <form id="unlock" method="post" action="/share/unlock"
            class={notifyInvalidPassword ? 'has-error' : ''}>
            <label class="auth-label" for="share-password">Password</label>
            <input
              id="share-password"
              type="password"
              name="password"
              autoComplete="current-password"
              aria-label="Password"
              required
              autoFocus
            />
            {/*
              One live region for both the server-rendered failure (no-JS
              path) and the client-side one, so a screen reader announces
              whichever arrives without the two competing.
            */}
            <p id="unlock-error" class="auth-error" role="alert" aria-live="assertive">
              {notifyInvalidPassword ? 'That password is not correct.' : ''}
            </p>
            <input type="hidden" name="key" value={shareKey}/>
            <button type="submit" class="auth-submit">
              <StrokeIcon paths={ICON_UNLOCK}/>
              Unlock
            </button>
          </form>
        </main>
        <script dangerouslySetInnerHTML={{ __html: submitScript }}/>
      </body>
    </html>
  )
}
