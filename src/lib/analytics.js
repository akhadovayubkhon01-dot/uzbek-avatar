import posthog from 'posthog-js'

// PostHog usage analytics (EU region).
// The project token is public by design: it can only send events, not read them.
const TOKEN =
  import.meta.env.VITE_PUBLIC_POSTHOG_TOKEN || 'phc_nBPVNUByYBp4bdpGYGs6dHBdikFXF8SbYzJgdiDLEgEg'
const HOST = import.meta.env.VITE_PUBLIC_POSTHOG_HOST || 'https://eu.i.posthog.com'

// Only the live site is tracked, so local testing doesn't mix into real usage.
// Set VITE_POSTHOG_IN_DEV=true in .env to test tracking locally.
const ENABLED = import.meta.env.PROD || import.meta.env.VITE_POSTHOG_IN_DEV === 'true'

let started = false
let identifiedId = null

export function initAnalytics() {
  if (started || !ENABLED || !TOKEN) return

  try {
    posthog.init(TOKEN, {
      api_host: HOST,
      defaults: '2026-01-30',
      // Anonymous visitors are counted without creating a profile;
      // signed-in users get one, keyed by their account id (never their email).
      person_profiles: 'identified_only',
      session_recording: {
        // Recordings hide everything people type and the text of the chat,
        // so questions and answers can't be read in a replay.
        maskAllInputs: true,
        maskTextSelector: '.message p, .chat-sidebar',
      },
    })
    started = true
    markTestBrowserFromLink()
  } catch (err) {
    console.warn('Analytics could not start:', err)
  }
}

// Opening the site once with ?internal=1 marks this browser as a test user,
// so the owner's own testing is left out of the research numbers.
// The flag is removed from the address bar afterwards.
function markTestBrowserFromLink() {
  try {
    const url = new URL(window.location.href)
    if (url.searchParams.get('internal') !== '1') return
    posthog.setInternalOrTestUser()
    url.searchParams.delete('internal')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  } catch {
    // ignore
  }
}

// Sends one event. Analytics must never break the app, so errors are swallowed.
export function track(event, properties = {}) {
  if (!started) return
  try {
    posthog.capture(event, properties)
  } catch {
    // ignore
  }
}

// Links events to a signed-in account (by id only), or forgets it on sign-out.
export function identifyUser(user) {
  if (!started) return
  try {
    if (user?.id && user.id !== identifiedId) {
      posthog.identify(user.id)
      identifiedId = user.id
    } else if (!user && identifiedId) {
      posthog.reset()
      identifiedId = null
    }
  } catch {
    // ignore
  }
}
