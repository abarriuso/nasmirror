/**
 * Audits the window with Lighthouse: builds it as for release but with the
 * pretend backend (`--mode demo`), serves it, and fails if a score is below
 * its minimum. The full reports are left in `lighthouse/`.
 *
 * No SEO category: this is a desktop app's window, not a page to be found.
 * Set CHROME_PATH to use a given browser (Edge works too).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import * as chromeLauncher from 'chrome-launcher'
import lighthouse, { desktopConfig } from 'lighthouse'
import { build, preview } from 'vite'

const MINIMUMS = { performance: 0.9, accessibility: 1, 'best-practices': 1 }
/** What moves while loading: past 0.1 it is noticed (Core Web Vitals). */
const MAX_LAYOUT_SHIFT = 0.1
const OUT = 'lighthouse'
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'

function browser() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  const chrome = chromeLauncher.Launcher.getInstallations()[0]
  return chrome ?? (existsSync(EDGE) ? EDGE : undefined)
}

const outDir = 'dist-demo'
await build({ mode: 'demo', logLevel: 'warn', build: { outDir } })
const server = await preview({ build: { outDir }, preview: { port: 4173 } })
const chrome = await chromeLauncher.launch({
  chromePath: browser(),
  chromeFlags: ['--headless=new'],
})
let failed = false
try {
  const { lhr, report } = await lighthouse(
    server.resolvedUrls.local[0],
    { port: chrome.port, output: ['html', 'json'], onlyCategories: Object.keys(MINIMUMS) },
    desktopConfig,
  )
  mkdirSync(OUT, { recursive: true })
  writeFileSync(`${OUT}/report.html`, report[0])
  writeFileSync(`${OUT}/report.json`, report[1])
  if (lhr.runtimeError) throw new Error(lhr.runtimeError.message)
  for (const [id, minimum] of Object.entries(MINIMUMS)) {
    const { score, auditRefs } = lhr.categories[id]
    const ok = score !== null && score >= minimum
    failed ||= !ok
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${id}: ${Math.round(score * 100)} (minimum ${minimum * 100})`)
    for (const { id: audit, weight } of auditRefs) {
      const a = lhr.audits[audit]
      if (weight > 0 && a.score !== null && a.score < 0.9) {
        console.log(`       ${audit}: ${a.title} ${a.displayValue ?? ''}`)
        for (const item of a.details?.items ?? []) {
          const what = item.node?.snippet ?? item.description
          if (what) console.log(`         ${what}${item.node?.explanation ? `\n           ${item.node.explanation}` : ''}`)
        }
      }
    }
  }
  const shift = lhr.audits['cumulative-layout-shift'].numericValue
  const still = shift <= MAX_LAYOUT_SHIFT
  failed ||= !still
  console.log(`${still ? 'ok  ' : 'FAIL'} layout shift: ${shift?.toFixed(3)} (maximum ${MAX_LAYOUT_SHIFT})`)
} finally {
  try {
    chrome.kill()
  } catch {
    // Windows can still hold the temporary profile: not a failed audit.
  }
  await server.close()
}
process.exit(failed ? 1 : 0)
