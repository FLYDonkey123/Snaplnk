import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { parse } from 'yaml'

const release = readFileSync('.github/workflows/release.yml', 'utf8')
function verify(source) {
  const steps = parse(source).jobs.windows.steps
  const requests = steps.filter(step => step.uses?.startsWith('signpath/github-action-submit-signing-request@'))
  assert.equal(requests.length, 2)
  for (const [i, name] of ['app', 'installer'].entries()) {
    const step = requests[i]
    assert.equal(step.if, "steps.signing.outputs.enabled == 'true'")
    assert.ok(step.with['api-token'].includes('secrets.SIGNPATH_API_TOKEN'))
    assert.equal(step.with['wait-for-completion'], true)
    assert.ok(step.with['github-artifact-id'].includes('steps.upload-' + name + '.outputs.artifact-id'))
  }
  const fallback = steps.find(step => step.uses?.startsWith('tauri-apps/tauri-action@'))
  assert.equal(fallback.if, "steps.signing.outputs.enabled != 'true'")
  const order = [requests[0], steps.find(step => step.run?.includes('repack-windows.ps1')), requests[1],
    steps.find(step => step.run?.includes('tauri signer sign --app-version')),
    steps.find(step => step.run?.includes('package-windows.ps1')),
    steps.find(step => step.run?.includes('ConvertTo-Json -Depth 5')),
    steps.find(step => step.run?.includes('verify_signed_release'))].map(step => steps.indexOf(step))
  assert.ok(order.every((n, i) => n >= 0 && (!i || n > order[i - 1])))
  return steps
}
const steps = verify(release)
assert.throws(() => verify(release.replace('tauri signer sign --app-version', 'tauri signer sign')))
assert.throws(() => verify(release.replace("enabled != 'true'", "enabled == 'true'")))
assert.throws(() => verify(release.replace('signpath/github-action', 'wrong/github-action')))
const blocks = steps.filter(s => s.run).map(s => s.run.replace(/\$\{\{[^}]+\}\}/g, 'true'))
execFileSync('pwsh', ['-NoProfile', '-Command', `
  $ErrorActionPreference = 'Stop'
  foreach ($script in (Get-ChildItem scripts/*.ps1)) {
    [void][scriptblock]::Create([IO.File]::ReadAllText($script.FullName))
  }
  foreach ($block in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) {
    [void][scriptblock]::Create($block)
  }
`], { input: JSON.stringify(blocks) })
console.log('Release YAML, PowerShell syntax, signing order and three negative cases passed')
