import { useCallback, useState, type ReactNode } from 'react'
import { MODE_STORAGE_KEY, ModeContext, type UiMode } from './mode'

function storedMode(): UiMode {
  try {
    return localStorage.getItem(MODE_STORAGE_KEY) === 'advanced' ? 'advanced' : 'easy'
  } catch {
    return 'easy'
  }
}

/** Holds the mode for the whole app, starting from the one last chosen. */
export function ModeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<UiMode>(storedMode)
  const setMode = useCallback((next: UiMode) => {
    setModeState(next)
    try {
      localStorage.setItem(MODE_STORAGE_KEY, next)
    } catch {
      // Private storage off: the choice lasts until the window closes.
    }
  }, [])
  return <ModeContext.Provider value={{ mode, setMode }}>{children}</ModeContext.Provider>
}
