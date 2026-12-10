import { useMode, type UiMode } from '../mode'

const MODES: { id: UiMode; label: string; hint: string }[] = [
  { id: 'easy', label: 'Easy', hint: 'What each job does, in plain words' },
  { id: 'advanced', label: 'Advanced', hint: 'Also the steps, commands, folders, sizes, logs and options' },
]

/** Easy or advanced, for the whole app; a line grows under the one chosen. */
export function ModeSwitch() {
  const { mode, setMode } = useMode()
  return (
    <div className="mode-switch" role="radiogroup" aria-label="How much to show">
      {MODES.map((m) => (
        <button
          key={m.id}
          type="button"
          role="radio"
          aria-checked={mode === m.id}
          className="mode-switch__option"
          title={m.hint}
          onClick={() => setMode(m.id)}
        >
          {m.label}
        </button>
      ))}
    </div>
  )
}
