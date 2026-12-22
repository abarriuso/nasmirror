import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// Bundled with the app: the window's security policy loads nothing from the web.
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import './index.css'
import App from './App.tsx'
import { ModeProvider } from './ModeProvider'

async function start() {
  // `npm run dev` in a plain browser: a pretend backend with made-up jobs,
  // to see and design every screen. Also in the build that Lighthouse audits
  // (`--mode demo`). Dropped from the app's builds.
  if ((import.meta.env.DEV || import.meta.env.MODE === 'demo') && !('__TAURI_INTERNALS__' in window)) {
    const { installMockBackend } = await import('./dev/mockBackend')
    installMockBackend()
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ModeProvider>
        <App />
      </ModeProvider>
    </StrictMode>,
  )
}

void start()
