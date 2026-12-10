import { createContext, useContext } from 'react'

/**
 * Easy shows what a job does in plain words; advanced adds the machinery:
 * steps and commands, files per second, folders and sizes, exit codes,
 * logs and the job's advanced options. Remembered on this computer.
 */
export type UiMode = 'easy' | 'advanced'

export const MODE_STORAGE_KEY = 'nasmirror.ui-mode'

export interface ModeState {
  mode: UiMode
  setMode: (mode: UiMode) => void
}

export const ModeContext = createContext<ModeState>({ mode: 'easy', setMode: () => {} })

export function useMode(): ModeState {
  return useContext(ModeContext)
}

/** Whether the machinery is on show. */
export function useAdvanced(): boolean {
  return useContext(ModeContext).mode === 'advanced'
}
