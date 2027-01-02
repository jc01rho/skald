import '@/config'
import { createRoot } from 'react-dom/client'
import App from '@/App'
import '@/styles/global.scss'
import { PostHogProvider } from 'posthog-js/react'
import * as Sentry from '@sentry/react'
import { ThemeProvider } from '@/components/ThemeProvider'
import { Toaster } from '@/components/ui/sonner'
import { isSelfHostedDeploy } from '@/config'

const isLocalhost = window.location.hostname === 'localhost'

const CHUNK_RELOAD_KEY = 'skald:chunk-reload-at'
// Reload once when a lazy chunk fails to load (missing old asset after a deploy, transient network),
// and ignore repeats within 10s so a persistently failing chunk cannot loop.
window.addEventListener('vite:preloadError', (event) => {
    const lastReloadAt = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || 0)
    if (Date.now() - lastReloadAt < 10000) {
        return
    }
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
    event.preventDefault()
    window.location.reload()
})

if (!isLocalhost && !isSelfHostedDeploy) {
    Sentry.init({
        dsn: 'https://7354207998ee26186ca556d398da8f0a@o4509092419076096.ingest.de.sentry.io/4510255948496976',
    })
}

const posthogOptions = {
    api_host: 'https://us.i.posthog.com',
    autocapture: !isLocalhost && !isSelfHostedDeploy,
    disable_session_recording: isLocalhost || isSelfHostedDeploy,
    session_recording: {
        maskAllInputs: false,
        maskInputOptions: {
            password: true,
            textarea: false,
        },
    },
}

// we don't track self-hosted instance with posthog
createRoot(document.getElementById('root')!).render(
    <ThemeProvider>
        {isSelfHostedDeploy ? (
            <>
                <Toaster />
                <App />
            </>
        ) : (
            <PostHogProvider
                // this is a public key that can be leaked
                apiKey="phc_B77mcYC1EycR6bKLgSNzjM9aaeiWXhoeizyriFIxWf2"
                options={posthogOptions}
            >
                <Toaster />
                <App />
            </PostHogProvider>
        )}
    </ThemeProvider>
)
