import { memo, useMemo } from 'react'
import type { HistoryEntry, Profile } from '../types'
import { OUTCOME } from '../outcomes'
import { ACTIVITY_DAYS, activity, formatAgo, overview, parseStamp, type JobHealth } from '../home'
import { formatBytes, plural } from '../format'

interface Props {
  profiles: Profile[]
  /** Newest first. */
  history: HistoryEntry[]
  now: number
}

const dayLabel = (ms: number) =>
  new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })

/**
 * The top of the home screen: where the backups stand in one sentence, the
 * numbers behind it, and what was copied each day of the last month.
 */
export const HomeOverview = memo(function HomeOverview({ profiles, history, now }: Props) {
  const o = useMemo(() => overview(profiles, history, now), [profiles, history, now])
  const days = useMemo(() => activity(history, now), [history, now])
  // Square root: a day of a few MB still shows next to a day of 50 GB.
  const top = Math.max(1, ...days.map((d) => Math.sqrt(d.bytes)))
  // One job in trouble: what happened goes under the headline that names it.
  // Several: a line each.
  const only = o.attention.length === 1 ? o.attention[0].health : null
  const sub = only
    ? [only.status, only.detail].filter(Boolean).join(' · ')
    : o.lastBackup
      ? `Last backup ${formatAgo(now - parseStamp(o.lastBackup.finished_at))}, ${o.lastBackup.profile_name}`
      : 'Nothing backed up yet'

  return (
    <section className="home" aria-label="Overview">
      <p className={`home__state home__state--${o.tone}`}>
        <i aria-hidden="true" />
        {o.tone === 'idle' ? 'No runs yet' : o.attention.length === 0 ? `${profiles.length} of ${profiles.length} jobs backed up` : `${profiles.length - o.attention.length} of ${profiles.length} jobs fine`}
      </p>
      <h1 className="home__headline">{o.headline}</h1>
      <p className={`home__sub${only ? ` home__sub--${only.tone}` : ''}`}>{sub}</p>

      {o.attention.length > 1 && (
        <ul className="home__attention" role="list">
          {o.attention.map(({ profile, health }) => (
            <li key={profile.id} className={`home__issue home__issue--${health.tone}`}>
              <b>{profile.name}</b> · {health.status}
              {health.detail && <span> · {health.detail}</span>}
            </li>
          ))}
        </ul>
      )}

      <div className="home__body">
        <dl className="home__stats">
          <div>
            <dt>Copied, last 7 days</dt>
            <dd>{formatBytes(o.bytesWeek)}</dd>
          </div>
          <div>
            <dt>Runs, last {ACTIVITY_DAYS} days</dt>
            <dd>
              {o.runsMonth}
              {o.runsMonth > 0 && <span> {Math.round((o.goodMonth / o.runsMonth) * 100)}% clean</span>}
            </dd>
          </div>
          <div>
            <dt>Last backup</dt>
            <dd>{o.lastBackup ? formatAgo(now - parseStamp(o.lastBackup.finished_at)) : '—'}</dd>
          </div>
        </dl>

        <figure className="activity" aria-label={`Data copied each day, last ${ACTIVITY_DAYS} days`}>
          <div className="activity__bars">
            {days.map((d) => {
              const h = d.bytes > 0 ? Math.max(0.06, Math.sqrt(d.bytes) / top) : 0
              const title = `${dayLabel(d.start)}: ${
                d.runs === 0
                  ? 'no runs'
                  : `${formatBytes(d.bytes)}, ${plural(d.runs, 'run')}${d.failed ? `, ${d.failed} failed` : ''}`
              }`
              return (
                <div key={d.start} className={`activity__day activity__day--${d.tone}`} title={title}>
                  <span className="activity__bar" style={{ height: `${h * 100}%` }} />
                  <span className="activity__mark" />
                </div>
              )
            })}
          </div>
          <figcaption className="activity__axis">
            <span>{ACTIVITY_DAYS} days ago</span>
            <span>Today</span>
          </figcaption>
        </figure>
      </div>
    </section>
  )
})

/** A job's last runs, oldest to newest: height for what was copied, colour for how it went. */
export function RunStrip({ health }: { health: JobHealth }) {
  if (health.strip.length === 0) return null
  const top = Math.max(1, ...health.strip.map((e) => Math.sqrt(e.bytes_copied)))
  return (
    <div className="run-strip" aria-hidden="true">
      {health.strip.map((e) => {
        const badge = e.outcome ? OUTCOME[e.outcome] : null
        const h = e.bytes_copied > 0 ? Math.max(0.14, Math.sqrt(e.bytes_copied) / top) : 0.08
        return (
          <span
            key={e.id}
            className={`run-strip__run run-strip__run--${badge?.tone ?? 'idle'}`}
            style={{ height: `${h * 100}%` }}
            title={`${e.finished_at.slice(0, 16)} · ${badge?.label ?? ''}${e.bytes_copied ? ` · ${formatBytes(e.bytes_copied)}` : ''}`}
          />
        )
      })}
    </div>
  )
}
