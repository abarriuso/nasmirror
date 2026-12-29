import { useState } from 'react'
import type { CopyMode, Engine, Profile } from '../types'
import { emptyRestic, newProfile } from '../types'
import { formatList, isFullPath, isRootPath, isValidMac, parseList } from '../format'
import { open } from '@tauri-apps/plugin-dialog'
import { useMode } from '../mode'

interface Props {
  initial?: Profile
  onCancel: () => void
  onSave: (profile: Profile) => void
}

const MODE_INFO: Record<CopyMode, { label: string; result: string; tone: 'safe' | 'danger' }> = {
  accumulate: {
    label: 'Add only',
    result: 'Adds and updates. Never deletes anything in the destination, even if you delete it in the source.',
    tone: 'safe',
  },
  mirror: {
    label: 'Mirror',
    result:
      'Leaves the destination IDENTICAL to the source: whatever you delete in the source is deleted in the destination too.',
    tone: 'danger',
  },
}

const ENGINE_INFO: Record<Engine, { label: string; result: string }> = {
  robocopy: {
    label: 'Direct copy (fast)',
    result: 'Copies files as they are. Fast and with no extra dependencies, but with no history: each copy replaces the previous one.',
  },
  restic: {
    label: 'Versioned (encrypted snapshots)',
    result:
      'Every copy is kept as its own version, encrypted and compressed. Needs "restic" installed (winget install restic.restic) and a password, which is asked for on every run — it is never stored.',
  },
}

/**
 * A number field's value as a whole number within [min, max]. The backend
 * takes unsigned integers (anything else fails the save), and robocopy
 * rejects /MT above 128.
 */
function wholeNumber(value: string, min: number, max = 1_000_000): number {
  const n = Math.round(Number(value))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min
}

export function ProfileForm({ initial, onCancel, onSave }: Props) {
  const [profile, setProfile] = useState<Profile>(initial ?? newProfile())
  const [needsCreds, setNeedsCreds] = useState(!!initial?.credentials)
  const [needsWol, setNeedsWol] = useState(!!initial?.wake_on_lan)
  const { mode, setMode } = useMode()
  const [showAdvanced, setShowAdvanced] = useState(false)
  const advancedOpen = mode === 'advanced' && showAdvanced
  // The exclusion fields keep the text as typed: rebuilding it from the
  // parsed list on every keystroke would swallow the space between entries.
  const [excludeDirsText, setExcludeDirsText] = useState(() =>
    formatList(profile.advanced.exclude_dirs),
  )
  const [excludeFilesText, setExcludeFilesText] = useState(() =>
    formatList(profile.advanced.exclude_files),
  )

  // An empty user or MAC would only fail later, on every run.
  const credsMissing = needsCreds && !profile.credentials?.user.trim()
  const macInvalid = needsWol && !isValidMac(profile.wake_on_lan?.mac ?? '')
  const isNetwork = (p: string) => /^(\\\\|\/\/)/.test(p.trim())
  // The first thing that stops the job from saving, said where the Save
  // button is; the backend checks the same and more before every run.
  const problem = !profile.name.trim()
    ? 'Give the job a name.'
    : !profile.source.trim()
      ? 'Choose the source folder.'
      : !profile.destination.trim()
        ? 'Choose the destination folder.'
        : !isFullPath(profile.source)
          ? 'The source needs a full path, like D:\\Photos or \\\\nas\\share\\Photos.'
          : !isFullPath(profile.destination)
            ? 'The destination needs a full path, like D:\\Backups or \\\\nas\\share (two backslashes).'
            : credsMissing
              ? 'Enter the network user name, or untick the user name and password option.'
              : needsCreds && !isNetwork(profile.source) && !isNetwork(profile.destination)
                ? 'The user name and password are only used for a network path (\\\\nas\\share): untick that option.'
                : macInvalid
                  ? 'Enter the MAC address of the NAS to wake (12 hex digits, e.g. AA:BB:CC:DD:EE:FF).'
                  : null

  const pickFolder = async (which: 'source' | 'destination') => {
    const picked = await open({ directory: true, multiple: false })
    if (typeof picked === 'string') {
      setProfile((p) => ({ ...p, [which]: picked }))
    }
  }

  const setAdv = <K extends keyof Profile['advanced']>(key: K, value: Profile['advanced'][K]) =>
    setProfile((p) => ({ ...p, advanced: { ...p.advanced, [key]: value } }))

  const submit = () => {
    if (problem) return
    const wol = profile.wake_on_lan
    const toSave: Profile = {
      ...profile,
      name: profile.name.trim(),
      source: profile.source.trim(),
      destination: profile.destination.trim(),
      credentials: needsCreds ? { user: profile.credentials?.user.trim() ?? '', password: '' } : null,
      wake_on_lan:
        needsWol && wol
          ? { mac: wol.mac.trim(), host: wol.host.trim(), timeout_secs: wol.timeout_secs }
          : null,
    }
    onSave(toSave)
  }

  return (
    <div className="profile-form">
      <p className="screen-context">{initial ? 'Edit job' : 'New job'}</p>
      <h1 className="headline">{profile.name.trim() || (initial ? initial.name : 'Untitled job')}</h1>

      <label className="field">
        <span>Job name</span>
        <input
          value={profile.name}
          placeholder="e.g. Photos to the NAS"
          onChange={(e) => setProfile((p) => ({ ...p, name: e.target.value }))}
        />
      </label>

      <label className="field">
        <span>Source</span>
        <div className="field-row">
          <input
            value={profile.source}
            placeholder="C:\Users\you\Documents"
            onChange={(e) => setProfile((p) => ({ ...p, source: e.target.value }))}
          />
          <button type="button" aria-label="Browse for the source folder" onClick={() => pickFolder('source')}>
            Browse
          </button>
        </div>
      </label>

      <label className="field">
        <span>Destination</span>
        <div className="field-row">
          <input
            value={profile.destination}
            placeholder="\\nas\backup\Documents"
            onChange={(e) => setProfile((p) => ({ ...p, destination: e.target.value }))}
          />
          <button type="button" aria-label="Browse for the destination folder" onClick={() => pickFolder('destination')}>
            Browse
          </button>
        </div>
      </label>

      <fieldset className="mode-picker">
        <legend>Copy method</legend>
        {(Object.keys(ENGINE_INFO) as Engine[]).map((engine) => (
          <label key={engine} className="mode-option mode-option--safe">
            <input
              type="radio"
              name="engine"
              checked={profile.engine === engine}
              onChange={() =>
                setProfile((p) => ({
                  ...p,
                  engine,
                  restic: p.restic ?? emptyRestic(),
                }))
              }
            />
            <div>
              <strong>{ENGINE_INFO[engine].label}</strong>
              <p>{ENGINE_INFO[engine].result}</p>
            </div>
          </label>
        ))}
      </fieldset>

      {profile.engine === 'restic' && (
        <div className="advanced-grid indent">
          <label>
            Daily versions to keep
            <input
              type="number"
              min={0}
              value={profile.restic.keep_daily}
              onChange={(e) =>
                setProfile((p) => ({
                  ...p,
                  restic: { ...p.restic, keep_daily: wholeNumber(e.target.value, 0) },
                }))
              }
            />
          </label>
          <label>
            Weekly versions to keep
            <input
              type="number"
              min={0}
              value={profile.restic.keep_weekly}
              onChange={(e) =>
                setProfile((p) => ({
                  ...p,
                  restic: { ...p.restic, keep_weekly: wholeNumber(e.target.value, 0) },
                }))
              }
            />
          </label>
          <label>
            Monthly versions to keep
            <input
              type="number"
              min={0}
              value={profile.restic.keep_monthly}
              onChange={(e) =>
                setProfile((p) => ({
                  ...p,
                  restic: { ...p.restic, keep_monthly: wholeNumber(e.target.value, 0) },
                }))
              }
            />
          </label>
        </div>
      )}

      {/* Restic keeps every version and never deletes from the repository
            on its own, so the copy mode does not apply to it. */}
      {profile.engine === 'robocopy' && (
        <fieldset className="mode-picker">
          <legend>Copy mode</legend>
          {(Object.keys(MODE_INFO) as CopyMode[]).map((mode) => (
            <label key={mode} className={`mode-option mode-option--${MODE_INFO[mode].tone}`}>
              <input
                type="radio"
                name="mode"
                checked={profile.mode === mode}
                onChange={() => setProfile((p) => ({ ...p, mode }))}
              />
              <div>
                <strong>{MODE_INFO[mode].label}</strong>
                <p>{MODE_INFO[mode].result}</p>
              </div>
            </label>
          ))}
          {profile.mode === 'mirror' && isRootPath(profile.destination) && (
            <p className="preview-panel__danger">
              ⚠ The destination is the root of {profile.destination.trim()}: mirror mode deletes
              everything else stored there. Give the copy a folder of its own, like{' '}
              <code>
                {profile.destination.trim().replace(/[\\/]+$/, '')}\
                {profile.source.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'Backup'}
              </code>
              .
            </p>
          )}
        </fieldset>
      )}

      <label className="field field--checkbox">
        <input type="checkbox" checked={needsCreds} onChange={(e) => setNeedsCreds(e.target.checked)} />
        <span>The network destination asks for a user name and password</span>
      </label>
      {needsCreds && (
        <div className="field-row indent">
          <input
            placeholder="User name"
            value={profile.credentials?.user ?? ''}
            onChange={(e) =>
              setProfile((p) => ({
                ...p,
                credentials: { user: e.target.value, password: '' },
              }))
            }
          />
          <span className="field-hint">
            {credsMissing
              ? 'Enter the user name for the network share.'
              : 'The password is asked for on every run: it is never stored.'}
          </span>
        </div>
      )}

      {/^[a-z]:/i.test(profile.destination.trim()) && (
        <label className="field field--checkbox">
          <input
            type="checkbox"
            checked={!!profile.eject_after}
            onChange={(e) => setProfile((p) => ({ ...p, eject_after: e.target.checked }))}
          />
          <span>Eject the destination drive when the copy is done, so it can be unplugged safely</span>
        </label>
      )}

      <label className="field field--checkbox">
        <input type="checkbox" checked={needsWol} onChange={(e) => setNeedsWol(e.target.checked)} />
        <span>Wake the NAS over the network (Wake-on-LAN) if it is off, whether it is the source or the destination</span>
      </label>
      {needsWol && (
        <div className="field-row indent">
          <input
            placeholder="MAC: AA:BB:CC:DD:EE:FF"
            value={profile.wake_on_lan?.mac ?? ''}
            onChange={(e) =>
              setProfile((p) => ({
                ...p,
                wake_on_lan: {
                  mac: e.target.value,
                  host: p.wake_on_lan?.host ?? '',
                  timeout_secs: p.wake_on_lan?.timeout_secs ?? 120,
                },
              }))
            }
          />
          <input
            placeholder="Host/IP to check it woke up (optional)"
            value={profile.wake_on_lan?.host ?? ''}
            onChange={(e) =>
              setProfile((p) => ({
                ...p,
                wake_on_lan: {
                  mac: p.wake_on_lan?.mac ?? '',
                  host: e.target.value,
                  timeout_secs: p.wake_on_lan?.timeout_secs ?? 120,
                },
              }))
            }
          />
          {macInvalid && (
            <span className="field-hint">Enter the MAC address of the device to wake, e.g. AA:BB:CC:DD:EE:FF.</span>
          )}
        </div>
      )}

      <button
        type="button"
        className="link-btn"
        aria-expanded={advancedOpen}
        aria-controls="advanced-options"
        onClick={() => {
          // From easy mode, the options are a step into advanced.
          if (mode !== 'advanced') {
            setMode('advanced')
            setShowAdvanced(true)
          } else setShowAdvanced((v) => !v)
        }}
      >
        <span className="caret" aria-hidden="true">
          ▸
        </span>{' '}
        {mode === 'advanced' ? 'Advanced options' : 'Advanced options (switches to Advanced mode)'}
      </button>
      {/* Always kept in the DOM so the expansion can be animated; `inert`
          removes it from the tab order and from screen readers while
          collapsed. */}
      <div className="collapse" id="advanced-options" data-open={advancedOpen} inert={!advancedOpen}>
        <div className="collapse__clip">
          <div className="advanced-grid">
              <label>
                Copy speed (threads)
                <input
                  type="number"
                  min={1}
                  max={128}
                  value={profile.advanced.threads}
                  onChange={(e) => setAdv('threads', wholeNumber(e.target.value, 1, 128))}
                />
              </label>
              <label>
                Retries on failure
                <input
                  type="number"
                  min={0}
                  value={profile.advanced.retries}
                  onChange={(e) => setAdv('retries', wholeNumber(e.target.value, 0))}
                />
              </label>
              <label>
                Wait between retries (seconds)
                <input
                  type="number"
                  min={0}
                  value={profile.advanced.wait_secs}
                  onChange={(e) => setAdv('wait_secs', wholeNumber(e.target.value, 0))}
                />
              </label>
              <label className="field--checkbox">
                <input
                  type="checkbox"
                  checked={profile.advanced.unbuffered_io}
                  onChange={(e) => setAdv('unbuffered_io', e.target.checked)}
                />
                Fast mode for large files
              </label>
              <label className="field--checkbox">
                <input
                  type="checkbox"
                  checked={profile.advanced.fat_time_tolerance}
                  onChange={(e) => setAdv('fat_time_tolerance', e.target.checked)}
                />
                Avoid recopying on network drives (recommended for NAS)
              </label>
              <label
                className="field--checkbox"
                title="Off: folders that are links (junctions, symbolic links) are skipped. Followed, they can loop forever in user folders, or fail on links Windows cannot open, such as those made under WSL. A copy the destination already has of a skipped link is kept."
              >
                <input
                  type="checkbox"
                  checked={profile.advanced.follow_links}
                  onChange={(e) => setAdv('follow_links', e.target.checked)}
                />
                Copy what folder links point to (junctions, symbolic links)
              </label>
              {!/^(\\\\|\/\/)/.test(profile.source.trim()) && (
                <label
                  className="field--checkbox"
                  title="Reads the source from a shadow copy of its drive (VSS), so files other programs have open, such as an Outlook .pst or a database, are copied too, each as it was at one instant. Windows only allows it when NASMirror runs as administrator: for a scheduled job, tick “Run with highest privileges” in Task Scheduler."
                >
                  <input
                    type="checkbox"
                    checked={!!profile.advanced.shadow_copy}
                    onChange={(e) => setAdv('shadow_copy', e.target.checked)}
                  />
                  Copy files that are open in other programs (shadow copy; needs administrator)
                </label>
              )}
              <label>
                Exclude folders
                <input
                  placeholder='.git node_modules "System Volume Information"'
                  value={excludeDirsText}
                  onChange={(e) => {
                    setExcludeDirsText(e.target.value)
                    setAdv('exclude_dirs', parseList(e.target.value))
                  }}
                />
              </label>
              <label>
                Exclude files
                <input
                  placeholder="*.tmp *.log desktop.ini Thumbs.db"
                  value={excludeFilesText}
                  onChange={(e) => {
                    setExcludeFilesText(e.target.value)
                    setAdv('exclude_files', parseList(e.target.value))
                  }}
                />
              </label>
          </div>
        </div>
      </div>

      <div className="form-actions">
        {problem && <span className="field-hint">{problem}</span>}
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="primary" disabled={!!problem} onClick={submit}>
          Save job
        </button>
      </div>
    </div>
  )
}
