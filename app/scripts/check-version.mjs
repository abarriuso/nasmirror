/**
 * Fails unless package.json, tauri.conf.json and Cargo.toml have the same
 * version and, given a tag (`node scripts/check-version.mjs v0.10.0`), that
 * version is the tag's: an installer named after another version is only
 * noticed once people have it.
 */
import { readFileSync } from 'node:fs'

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const versions = {
  'package.json': JSON.parse(read('package.json')).version,
  'src-tauri/tauri.conf.json': JSON.parse(read('src-tauri/tauri.conf.json')).version,
  'src-tauri/Cargo.toml': read('src-tauri/Cargo.toml').match(/^version\s*=\s*"([^"]+)"/m)?.[1],
}
const tag = process.argv[2]
const expected = tag ? tag.replace(/^v/, '') : versions['package.json']
const wrong = Object.entries(versions).filter(([, version]) => version !== expected)
for (const [file, version] of wrong) console.error(`${file} says ${version}, expected ${expected}`)
if (!wrong.length) console.log(`version ${expected} everywhere`)
process.exit(wrong.length ? 1 : 0)
