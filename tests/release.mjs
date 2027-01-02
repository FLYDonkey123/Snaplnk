import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
`])
console.log('Release YAML, PowerShell syntax, signing order and three negative cases passed')

// Execute the real workflow block with a fake signature and an offline gh stub.
const prepare = steps.find(s => s.name === 'Prepare release notes and latest.json').run
const repo = 'https://github.com/example/SnapInk'
const policy = '[Code signing policy](' + repo + '/blob/v1.1.0/SECURITY.md)'
const compare = '[Full Changelog](' + repo + '/compare/v1.0.0...v1.1.0)'
const fixture = mkdtempSync(join(tmpdir(), 'snapink-notes-'))
const output = join(fixture, 'src-tauri/target/release')
try {
  mkdirSync(join(output, 'bundle/nsis'), { recursive: true })
  const installer = join(output, 'bundle/nsis/SnapInk_1.1.0_x64-setup.exe')
  writeFileSync(installer, '')
  writeFileSync(installer + '.sig', 'dGVzdA==')
  writeFileSync(join(fixture, 'blocks.json'), JSON.stringify(blocks))
  const log = readFileSync('CHANGELOG.md', 'utf8')
  const current = log.split(/^## /m)[1]
  assert.match(current, /^\[1\.1\.0\]/)
  const notes = current.slice(current.indexOf('\n')).trim()
  assert.ok(notes.includes('工具栏') && notes.includes('数字键'))
  const cases = [
    [log, notes + '\n\n' + compare],
    ['## [1.1.0] GA\r\n正式版\r\n### More\r\n内容\r\n## [v1.0.0]\r\nold', '正式版\r\n### More\r\n内容\n\n' + compare],
    ['## [1.1.01]\nwrong\n## [v1.1.0]\nGA\n## [1.0.0]\nold', 'GA\n\n' + compare],
    ['## [1.1.0]\nfirst', 'first\n\n[Full Changelog](' + repo + '/commits/v1.1.0)'],
    ['## [1.1.0-rc.1]\nwrong', 'generated'],
    ['## [1.1.0]\n\n## [1.0.0]\nold', 'generated'],
    [null, 'SnapInk v1.1.0'],
  ]
  writeFileSync(join(fixture, 'cases.json'), JSON.stringify(cases))
  const script = `
    $ErrorActionPreference = 'Stop'
    function gh { $global:LASTEXITCODE = 0; if ($null -ne $case[0]) { 'generated' } }
    foreach ($block in ([IO.File]::ReadAllText("$PWD/blocks.json") | ConvertFrom-Json)) {
      [void][scriptblock]::Create($block)
    }
    foreach ($case in ([IO.File]::ReadAllText("$PWD/cases.json") | ConvertFrom-Json)) {
      if ($null -eq $case[0]) { Remove-Item -LiteralPath CHANGELOG.md }
      else { [IO.File]::WriteAllText("$PWD/CHANGELOG.md", $case[0]) }
      ${prepare}
      $body = [IO.File]::ReadAllText("$PWD/$release/notes.md")
      $json = [IO.File]::ReadAllText("$PWD/$release/latest.json") | ConvertFrom-Json
      if ($body -cne ($case[1] + "\`n\`n${policy}") -or $json.notes -cne $body) { throw "Wrong notes: $body" }
    }
    Write-Output "PowerShell $($PSVersionTable.PSVersion) workflow syntax and seven offline notes cases including the current CHANGELOG passed"
  `
  for (const shell of ['powershell.exe', 'pwsh.exe']) {
    const result = execFileSync(shell, ['-NoProfile', '-Command', script], {
      cwd: fixture, encoding: 'utf8',
      env: { ...process.env, VERSION: '1.1.0', GITHUB_REF_NAME: 'v1.1.0', GITHUB_REPOSITORY: 'example/SnapInk' },
    })
    console.log(result.trim())
  }
} finally {
  rmSync(fixture, { recursive: true, force: true })
}
