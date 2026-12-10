import { memo, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import './ChangeBreakdown.css'
import type { Breakdown, FileKind, FolderNode, Tally } from '../types'
import {
  KIND,
  NO_TALLY,
  folderAt,
  kindOfFile,
  share,
  sizeClassLabel,
  smallFiles,
  squarify,
  unnamedRest,
} from '../breakdown'
import { formatBytes, formatCount, plural } from '../format'
import { useFlip } from '../motion'
import { useAdvanced } from '../mode'
import { AnimatedNumber } from './AnimatedNumber'

type Tab = 'kinds' | 'folders' | 'sizes'

const TABS: { id: Tab; label: string }[] = [
  { id: 'kinds', label: 'Types' },
  { id: 'folders', label: 'Folders' },
  { id: 'sizes', label: 'Sizes' },
]

interface Props {
  /** What the scan found to copy; while it scans, what it has found so far. */
  planned: Breakdown
  /** What the copy has copied, in the rows of `planned`; absent before the copy. */
  copied?: Breakdown | null
  /** Still changing: the scan or the copy is running. */
  live?: boolean
  /** The file the copy is on, to point at its kind. */
  currentFile?: string
  title: string
}

const formatPct = (n: number) => `${n < 10 && n > 0 ? n.toFixed(1) : Math.round(n)}%`

/**
 * What a job copies, by kind of file, by folder (a treemap) and by size,
 * live while the scan finds it and the copy works through it: the plan as
 * the track, what is done as the fill.
 */
export const ChangeBreakdown = memo(function ChangeBreakdown({ planned, copied, live, currentFile, title }: Props) {
  const advanced = useAdvanced()
  const [chosen, setTab] = useState<Tab>('kinds')
  const tab = advanced ? chosen : 'kinds'
  const selected = TABS.findIndex((t) => t.id === tab)
  return (
    <section className="breakdown" aria-label={title}>
      <header className="breakdown__header">
        <h3 className="breakdown__title">
          {title}
          {live && (
            <span className="live-badge">
              <span className="live-badge__dot" aria-hidden="true" />
              Live
            </span>
          )}
        </h3>
        {advanced && (
        <div
          className="segmented"
          role="tablist"
          aria-label="Break down by"
          style={{ '--tabs': TABS.length, '--selected': selected } as CSSProperties}
        >
          <span className="segmented__thumb" aria-hidden="true" />
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className="segmented__tab"
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        )}
      </header>
      <div className="breakdown__body" role="tabpanel" aria-label={TABS[selected].label}>
        {tab === 'kinds' && <KindsView planned={planned} copied={copied} currentFile={currentFile} />}
        {tab === 'folders' && <FoldersView planned={planned} copied={copied} />}
        {tab === 'sizes' && <SizesView planned={planned} copied={copied} />}
      </div>
    </section>
  )
})

/** "1.2 GB of 4.0 GB" with a copy, the planned size alone without. */
function Amount({ planned, done }: { planned: Tally; done: Tally | null }) {
  return (
    <>
      {done && (
        <>
          <AnimatedNumber value={done.bytes} format={formatBytes} />
          <span className="breakdown__of"> of </span>
        </>
      )}
      <AnimatedNumber value={planned.bytes} format={formatBytes} />
    </>
  )
}

// ── By kind ─────────────────────────────────────────────────────────

function KindsView({ planned, copied, currentFile }: Omit<Props, 'title' | 'live'>) {
  const listRef = useRef<HTMLUListElement>(null)
  useFlip(listRef)
  const [open, setOpen] = useState<FileKind | null>(null)
  const total = planned.folders.bytes
  const current = currentFile ? kindOfFile(currentFile, planned) : null
  const doneOf = (kind: FileKind): Tally | null =>
    copied ? (copied.kinds.find((k) => k.kind === kind) ?? NO_TALLY) : null

  return (
    <>
      <div className="stackbar" aria-hidden="true">
        {planned.kinds.map((k) => {
          const done = doneOf(k.kind)
          return (
            <span
              key={k.kind}
              className="stackbar__seg"
              style={{ flexGrow: k.bytes, '--c': KIND[k.kind].color } as CSSProperties}
              title={`${KIND[k.kind].label}: ${formatBytes(k.bytes)}`}
            >
              {done && (
                <span className="stackbar__done" style={{ transform: `scaleX(${share(done.bytes, k.bytes)})` }} />
              )}
            </span>
          )
        })}
      </div>
      <ul className="kind-list" ref={listRef}>
        {planned.kinds.map((k) => {
          const done = doneOf(k.kind)
          const fill = done ? share(done.bytes, k.bytes) : share(k.bytes, total)
          const expanded = open === k.kind
          const extensions = planned.extensions.filter((e) => e.kind === k.kind)
          return (
            <li
              key={k.kind}
              data-flip={k.kind}
              className={`kind-row${current === k.kind ? ' kind-row--active' : ''}`}
              style={{ '--c': KIND[k.kind].color } as CSSProperties}
            >
              <button
                type="button"
                className="kind-row__head"
                aria-expanded={expanded}
                disabled={extensions.length === 0}
                onClick={() => setOpen(expanded ? null : k.kind)}
              >
                <span className="kind-row__dot" aria-hidden="true" />
                <span className="kind-row__label">{KIND[k.kind].label}</span>
                <span className="kind-row__files">
                  {done && (
                    <>
                      <AnimatedNumber value={done.files} format={formatCount} /> of{' '}
                    </>
                  )}
                  <AnimatedNumber value={k.files} format={formatCount} /> {k.files === 1 ? 'file' : 'files'}
                </span>
                <span className="kind-row__bytes">
                  <Amount planned={k} done={done} />
                </span>
                <span className="kind-row__pct">
                  <AnimatedNumber value={share(k.bytes, total) * 100} format={formatPct} />
                </span>
              </button>
              <div className="meter" aria-hidden="true">
                <div className="meter__fill" style={{ transform: `scaleX(${fill})` }} />
              </div>
              <div className="collapse" data-open={expanded}>
                <div className="collapse__clip">
                  <ul className="ext-chips">
                    {extensions.map((e) => (
                      <li key={e.ext} className="ext-chip">
                        <code>{e.ext ? `.${e.ext}` : '(none)'}</code>
                        <span>
                          {formatCount(e.files)} · {formatBytes(e.bytes)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </li>
          )
        })}
      </ul>
    </>
  )
}

// ── By folder ───────────────────────────────────────────────────────

const TREEMAP_HEIGHT = 220
/** A tile has room for its name, and for its size under the name. */
const LABEL_MIN = { w: 64, h: 30 }
const DETAIL_MIN_H = 48

/** The width of `ref`'s element, followed as the window resizes. */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    setWidth(el.clientWidth)
    const ro = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return width
}

interface TileData {
  /** `null` for the rest: files right in the folder, and folders too small to name. */
  node: FolderNode | null
  tally: Tally
  /** What the copy has done of it; `null` before the copy, and for the rest. */
  done: Tally | null
}

function FoldersView({ planned, copied }: Omit<Props, 'title' | 'live' | 'currentFile'>) {
  const [path, setPath] = useState<string[]>([])
  const boxRef = useRef<HTMLDivElement>(null)
  const width = useWidth(boxRef)
  // While the scan runs the tree is re-ranked, and a folder drilled into can
  // drop out of it: fall back to the source rather than show nothing.
  const at = folderAt(planned.folders, path)
  const node = at ?? planned.folders
  const shownPath = at ? path : []
  const doneNode = copied ? folderAt(copied.folders, shownPath) : null

  const rest = unnamedRest(node)
  const items: { value: number; data: TileData }[] = node.children.map((child) => ({
    value: child.bytes,
    data: {
      node: child,
      tally: child,
      done: doneNode ? (doneNode.children.find((c) => c.name === child.name) ?? NO_TALLY) : null,
    },
  }))
  items.push({ value: rest.bytes, data: { node: null, tally: rest, done: null } })
  const tiles = squarify(items, { x: 0, y: 0, w: width, h: TREEMAP_HEIGHT })
  const largest = Math.max(1, ...node.children.map((c) => c.bytes))

  return (
    <>
      <nav className="crumbs" aria-label="Folder">
        {['', ...shownPath].map((name, i) => {
          const isLast = i === shownPath.length
          return (
            <span key={i} className="crumbs__item">
              {i > 0 && <span className="crumbs__sep" aria-hidden="true">›</span>}
              <button
                type="button"
                className="crumbs__link"
                disabled={isLast}
                aria-current={isLast ? 'location' : undefined}
                onClick={() => setPath(shownPath.slice(0, i))}
              >
                {name || 'Source'}
              </button>
            </span>
          )
        })}
        <span className="crumbs__total">
          {plural(node.files, 'file')} · {formatBytes(node.bytes)}
        </span>
      </nav>
      <div className="treemap" ref={boxRef} style={{ height: TREEMAP_HEIGHT }}>
        {tiles.map((t, i) => {
          const { node: folder, tally } = t.data
          const key = [...shownPath, folder?.name ?? '*'].join('\\')
          const name = folder?.name ?? 'Other files and folders'
          const done = t.data.done ? share(t.data.done.bytes, tally.bytes) : null
          const label = `${name}: ${plural(tally.files, 'file')}, ${formatBytes(tally.bytes)}`
          // Larger folders in a stronger tint: the eye reads weight before text.
          const weight = folder ? 0.3 + 0.5 * share(folder.bytes, largest) : 0
          const style = {
            transform: `translate(${t.x}px, ${t.y}px)`,
            width: t.w,
            height: t.h,
            '--weight': weight,
            '--done': done ?? 0,
            '--delay': `${Math.min(i, 12) * 25}ms`,
          } as CSSProperties
          const content = (
            <span className="tile__inner">
              {done !== null && <span className="tile__done" aria-hidden="true" />}
              {t.w >= LABEL_MIN.w && t.h >= LABEL_MIN.h && (
                <span className="tile__text">
                  <span className="tile__name">{name}</span>
                  {t.h >= DETAIL_MIN_H && (
                    <span className="tile__size">
                      {formatBytes(tally.bytes)}
                      {done !== null && ` · ${Math.round(done * 100)}%`}
                    </span>
                  )}
                </span>
              )}
            </span>
          )
          return folder && folder.children.length > 0 ? (
            <button
              key={key}
              type="button"
              className="tile tile--drill"
              style={style}
              title={`${label}. Click to open`}
              aria-label={label}
              onClick={() => setPath([...shownPath, folder.name])}
            >
              {content}
            </button>
          ) : (
            <div key={key} className={`tile${folder ? '' : ' tile--rest'}`} style={style} title={label}>
              {content}
            </div>
          )
        })}
      </div>
    </>
  )
}

// ── By size ─────────────────────────────────────────────────────────

function SizesView({ planned, copied }: Omit<Props, 'title' | 'live' | 'currentFile'>) {
  const total = planned.folders
  const small = smallFiles(planned)
  const smallShare = share(small.files, total.files)
  const largeData = planned.sizes.reduce(
    (sum, t, i) => (i > 0 && planned.size_bounds[i - 1] >= 256 << 20 ? sum + t.bytes : sum),
    0,
  )
  return (
    <>
      <div className="sizes" role="table" aria-label="Files by size">
        {planned.sizes.map((t, i) => {
          const done = copied?.sizes[i] ?? null
          return (
            <div key={i} className="size-row" role="row">
              <span className="size-row__label" role="rowheader">
                {sizeClassLabel(planned.size_bounds, i)}
              </span>
              <span className="size-row__bars" role="cell" aria-hidden="true">
                <span className="hbar hbar--files">
                  <span className="hbar__fill" style={{ transform: `scaleX(${share(t.files, total.files)})` }} />
                </span>
                <span className="hbar hbar--bytes">
                  <span className="hbar__fill" style={{ transform: `scaleX(${share(t.bytes, total.bytes)})` }} />
                  {done && (
                    <span className="hbar__done" style={{ transform: `scaleX(${share(done.bytes, total.bytes)})` }} />
                  )}
                </span>
              </span>
              <span className="size-row__nums" role="cell">
                <span>
                  <AnimatedNumber value={t.files} format={formatCount} />
                </span>
                <span>
                  <Amount planned={t} done={done} />
                </span>
              </span>
            </div>
          )
        })}
      </div>
      <p className="sizes__legend" aria-hidden="true">
        <span className="sizes__key sizes__key--files">Share of files</span>
        <span className="sizes__key sizes__key--bytes">Share of data</span>
      </p>
      {total.files >= 100 && smallShare >= 0.5 && (
        <p className="insight">
          <strong>{formatPct(smallShare * 100)} of the files are under 1 MB</strong> but hold only{' '}
          {formatPct(share(small.bytes, total.bytes) * 100)} of the data. Over the network each file costs
          round trips (open, write, set times, close) whatever its size, so these go by the number of files,
          not the bandwidth: expect the speed to dip while they go through. More threads (/MT) overlap those
          round trips.
        </p>
      )}
      {share(largeData, total.bytes) >= 0.5 && (
        <p className="insight">
          <strong>{formatPct(share(largeData, total.bytes) * 100)} of the data is in files of 256 MB or more</strong>
          : those stream at the full speed of the network or the disks, whichever is slower.
        </p>
      )}
    </>
  )
}
