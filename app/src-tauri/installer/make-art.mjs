// Draws the installer's artwork: the sidebar of the welcome and finish pages
// (164×314) and the header of the other pages (150×57), as the 24-bit BMPs
// NSIS takes. The sidebar's ring is the app's own shader, rendered by Edge
// without a window; Windows' System.Drawing turns the screenshots into BMPs.
//
//   node src-tauri/installer/make-art.mjs     (from app/, on Windows)

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const app = resolve(here, '../..')
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const work = mkdtempSync(join(tmpdir(), 'nasmirror-art-'))

const shaderSource = readFileSync(join(app, 'src/components/ring/ringShader.ts'), 'utf8')
const shader = /RING_SHADER = \/\* glsl \*\/ `([\s\S]*?)`/.exec(shaderSource)?.[1]
if (!shader) throw new Error('ring shader not found')
const font = (pkg, file) =>
  pathToFileURL(join(app, 'node_modules/@fontsource-variable', pkg, 'files', file)).href

const fonts = `
@font-face { font-family: Geist; src: url(${font('geist', 'geist-latin-wght-normal.woff2')}) format('woff2'); font-weight: 100 900; }
@font-face { font-family: GeistMono; src: url(${font('geist-mono', 'geist-mono-latin-wght-normal.woff2')}) format('woff2'); font-weight: 100 900; }
* { margin: 0; box-sizing: border-box; }
body { overflow: hidden; -webkit-font-smoothing: antialiased; }
.brand { position: absolute; display: flex; align-items: center; gap: 2px; font: 500 13px/1 Geist; letter-spacing: -0.01em; }
.brand i { width: 7px; height: 7px; background: currentColor; }
.brand i + i { background: none; box-shadow: inset 0 0 0 1.3px currentColor; margin-right: 7px; }
`

// A minute that rises and dips, as a real copy does, two thirds done.
const ring = `
<canvas id="c" width="660" height="560"></canvas>
<script>
const cv = document.getElementById('c')
const gl = cv.getContext('webgl', { antialias: false, alpha: false, preserveDrawingBuffer: true })
const sh = (t, s) => { const x = gl.createShader(t); gl.shaderSource(x, s); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) document.title = 'ERR ' + gl.getShaderInfoLog(x); return x }
const p = gl.createProgram()
gl.attachShader(p, sh(gl.VERTEX_SHADER, 'attribute vec2 p;void main(){gl_Position=vec4(p,0.0,1.0);}'))
gl.attachShader(p, sh(gl.FRAGMENT_SHADER, ${JSON.stringify(shader)}))
gl.linkProgram(p); gl.useProgram(p)
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]), gl.STATIC_DRAW)
gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
const data = new Uint8Array(256)
for (let i = 0; i < 256; i++) {
  const u = i / 255
  const dip = Math.exp(-((u - 0.38) ** 2) / 0.004) * 0.55 + Math.exp(-((u - 0.74) ** 2) / 0.002) * 0.35
  data[i] = Math.round(255 * Math.min(1, Math.max(0, 0.78 + 0.08 * Math.sin(u * 19) - dip)))
}
gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, 256, 1, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, data)
const U = (n) => gl.getUniformLocation(p, n)
gl.uniform1i(U('uData'), 0)
gl.uniform2f(U('uRes'), cv.width, cv.height)
gl.uniform2f(U('uCam'), -0.42, 0.06)
gl.uniform1f(U('uProg'), 0.66)
gl.uniform1f(U('uNow'), 0.8)
gl.uniform1f(U('uHover'), -1)
gl.uniform1f(U('uTime'), 0)
gl.viewport(0, 0, cv.width, cv.height)
gl.drawArrays(gl.TRIANGLES, 0, 6)
</script>`

const sidebar = `<!doctype html><html><head><meta charset="utf-8"><style>${fonts}
body { width: 164px; height: 314px; background: #0c0c0b; color: #ece9e1; position: relative; }
.brand { left: 16px; top: 22px; }
.tag { position: absolute; left: 16px; top: 44px; font: 400 8.5px/1.6 GeistMono; letter-spacing: 0.08em; text-transform: uppercase; color: #858279; }
canvas { position: absolute; left: -24px; bottom: 6px; width: 220px; height: 187px; }
.rule { position: absolute; left: 16px; right: 16px; top: 82px; height: 1px; background: #1f1e1c; }
</style></head><body>
<div class="brand"><i></i><i></i>NASMirror</div>
<div class="tag">Mirror folders<br>to NAS and drives</div>
<div class="rule"></div>
${ring}
</body></html>`

const header = `<!doctype html><html><head><meta charset="utf-8"><style>${fonts}
body { width: 150px; height: 57px; background: #ffffff; color: #0c0c0b; position: relative; }
.brand { right: 18px; top: 22px; }
.line { position: absolute; right: 18px; top: 39px; width: 24px; height: 2px; background: #ff6a2b; }
</style></head><body><div class="brand"><i></i><i></i>NASMirror</div><div class="line"></div></body></html>`

function shoot(name, html, width, height) {
  const page = join(work, `${name}.html`)
  const png = join(work, `${name}.png`)
  writeFileSync(page, html)
  const args = [
    '--headless',
    // Its own profile: otherwise an Edge already open takes the command and returns at once.
    `--user-data-dir=${join(work, 'profile')}`,
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--enable-unsafe-swiftshader',
    '--allow-file-access-from-files',
    '--virtual-time-budget=4000',
    `--window-size=${width},${height}`,
    `--screenshot=${png}`,
    pathToFileURL(page).href,
    ]
  // msedge.exe hands the work to a child and returns: wait for the whole tree.
  const quoted = args.map((x) => `'${x.replace(/'/g, "''")}'`).join(',')
  execFileSync('powershell.exe', ['-NoProfile', '-Command', `Start-Process -FilePath '${edge}' -ArgumentList @(${quoted}) -Wait`])
  const bmp = join(here, `${name}.bmp`)
  // Cropped to the exact size, as 24-bit colour: NSIS stretches anything else.
  const ps = `Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile('${png}')
$out = New-Object System.Drawing.Bitmap ${width}, ${height}, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
$g = [System.Drawing.Graphics]::FromImage($out)
$g.DrawImage($src, (New-Object System.Drawing.Rectangle 0, 0, ${width}, ${height}), (New-Object System.Drawing.Rectangle 0, 0, ${width}, ${height}), [System.Drawing.GraphicsUnit]::Pixel)
$g.Dispose(); $src.Dispose()
$out.Save('${bmp}', [System.Drawing.Imaging.ImageFormat]::Bmp); $out.Dispose()`
  execFileSync('powershell.exe', ['-NoProfile', '-Command', ps])
  console.log(`${name}: ${bmp} (preview ${png})`)
}

shoot('sidebar', sidebar, 164, 314)
shoot('header', header, 150, 57)
