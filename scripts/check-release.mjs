// Read locked x64 Windows cargo metadata from stdin. Run after npm ci.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createServer } from 'vite'

const read = path => readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
const json = path => JSON.parse(read(path))
const { packages, resolve } = json(0)
const manifest = json('package.json')
const lock = json('package-lock.json')
const config = json('src-tauri/tauri.conf.json')
const app = packages.find(p => p.id === resolve.root)
// Check the actual exports used by Settings and About, even before dist exists.
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, watch: null, hmr: false },
  optimizeDeps: { noDiscovery: true },
})
try {
  const ui = await vite.ssrLoadModule('/src/engine/updaterSession.ts')
  assert.equal(ui.SNAPINK_VERSION, manifest.version, 'Frontend version mismatch')
  assert.equal(ui.SNAPINK_NAME, `SnapInk（瞬墨）v${manifest.version}`, 'Frontend display name mismatch')
} finally {
  await vite.close()
}
for (const [source, version] of Object.entries({
  'package-lock.json': lock.version,
  'package-lock.json packages[""]': lock.packages[''].version,
  'tauri.conf.json': config.version,
  'tauri.unsigned.conf.json': json('src-tauri/tauri.unsigned.conf.json').version,
  'Cargo.toml (locked)': app.version,
})) assert.equal(version, manifest.version, 'Version mismatch in ' + source)

const notices = read('src-tauri/THIRD_PARTY_NOTICES.txt')
const index = new Set()
for (const section of notices.split('\n=== SnapInk notice ' + '='.repeat(59) + '\n').slice(1)) {
  const [labels, body] = section.split('\n' + '-'.repeat(78) + '\n', 2)
  assert.ok(body?.trim(), 'Missing license body for ' + labels)
  for (const label of labels.split('\n')) index.add(label.split(' ', 2).join(' '))
}
function fullText(path) {
  const body = read(path).split('\n').map(line => line.trimEnd()).join('\n').trim()
  assert.ok(body && notices.includes(body), 'License text differs from ' + path)
}
for (const p of packages) {
  if (p.id === resolve.root) continue
  assert.ok(p.license && !/(?:^|[^A-Za-z])A?GPL\b/i.test(p.license), 'Review license for ' + p.name)
  const key = 'crate ' + p.name + '@' + p.version
  assert.ok(index.has(key), 'Missing notice for ' + key)
  if (p.name === 'minisign-verify') fullText(join(dirname(p.manifest_path), 'LICENSE'))
}
for (const [key, p] of Object.entries(lock.packages)) {
  if (!key || p.dev) continue
  assert.ok(p.license && !/(?:^|[^A-Za-z])A?GPL\b/i.test(p.license), 'Review license for ' + key)
  const label = 'npm ' + key.replace(/^node_modules\//, '') + '@' + p.version
  assert.ok(index.has(label), 'Missing notice for ' + label)
  fullText(join(key, key.endsWith('/@tauri-apps/api') ? 'LICENSE-MIT' : 'LICENSE'))
}
for (const label of ['Microsoft ONNX Runtime CPU 1.24.2 | LICENSE', 'Microsoft ONNX Runtime CPU 1.24.2 | ThirdPartyNotices.txt',
  'Microsoft WebView2Loader 1.0.3800.47 | NOTICE.txt', 'Rust standard library | COPYRIGHT-library.html',
  'NSIS 3.13 (installer only)', 'nsis_tauri_utils 0.6.1 (installer only)']) {
  assert.ok(notices.includes('\n' + label + '\n'), 'Missing notice for ' + label)
}
console.log('Verified version ' + app.version + ' and Windows license coverage for ' + (packages.length - 1) + ' crates.')
