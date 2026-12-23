import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// Bundled with the app: the window's security policy loads nothing from the web.
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import './index.css'
import App from './App.tsx'
import { ModeProvider } from './ModeProvider'

/**
 * The fonts, before the first text: swapped in later they moved everything
 * below it. They are on the disk, so this takes milliseconds; the limit is
 * for the window to open whatever happens to them.
 */
function fontsReady() {
  const fonts = ['Geist Variable', 'Geist Mono Variable'].map((f) => document.fonts.load(`16px "${f}"`))
  const limit = new Promise((resolve) => setTimeout(resolve, 500))
  return Promise.race([Promise.allSettled(fonts), limit])
}

async function start() {
  // `npm run dev` in a plain browser: a pretend backend with made-up jobs,
  // to see and design every screen. Also in the build that Lighthouse audits
  // (`--mode demo`). Dropped from the app's builds.
  if ((import.meta.env.DEV || import.meta.env.MODE === 'demo') && !('__TAURI_INTERNALS__' in window)) {
    const { installMockBackend } = await import('./dev/mockBackend')
    installMockBackend()
  }
  await fontsReady()
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ModeProvider>
        <App />
      </ModeProvider>
    </StrictMode>,
  )
}

void start()
