import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** The motion curve of the app: quick to start, long and soft to settle (--ease-out in CSS). */
export const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)'

export const easeOutCubic = (t: number) => 1 - (1 - t) ** 3

/** Whether the system asks for less motion; follows the setting live. */
export function useReducedMotion(): boolean {
  const query = '(prefers-reduced-motion: reduce)'
  const [reduced, setReduced] = useState(() => window.matchMedia?.(query).matches ?? false)
  useEffect(() => {
    const mq = window.matchMedia?.(query)
    if (!mq) return
    const onChange = () => setReduced(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return reduced
}

/**
 * FLIP for lists that reorder as their numbers change (Paul Lewis' First,
 * Last, Invert, Play): after a render that changed the order of the
 * children with a `data-flip` key, each one that moved is put back where it
 * was and slid to its new place, so a row overtaking another glides past it
 * instead of teleporting. Positions are taken within the container, so
 * scrolling the page moves nothing; and only a new order animates, not a
 * row pushed down by another one opening.
 */
export function useFlip(container: RefObject<HTMLElement | null>, durationMs = 450): void {
  const last = useRef({ order: '', tops: new Map<string, number>() })
  const reduced = useReducedMotion()
  useLayoutEffect(() => {
    const el = container.current
    if (!el) return
    const origin = el.getBoundingClientRect().top
    const children = Array.from(el.querySelectorAll<HTMLElement>('[data-flip]'))
    const tops = new Map<string, number>()
    for (const child of children) tops.set(child.dataset.flip!, child.getBoundingClientRect().top - origin)
    const order = children.map((c) => c.dataset.flip).join('\n')
    if (!reduced && order !== last.current.order) {
      for (const child of children) {
        const before = last.current.tops.get(child.dataset.flip!)
        const delta = before === undefined ? 0 : before - tops.get(child.dataset.flip!)!
        if (Math.abs(delta) < 0.5) continue
        child.animate([{ transform: `translateY(${delta}px)` }, { transform: 'translateY(0)' }], {
          duration: durationMs,
          easing: EASE_OUT,
        })
      }
    }
    last.current = { order, tops }
  })
}
