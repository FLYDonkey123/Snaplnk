# Run after a local unsigned NSIS build. Use 7-Zip 26.06+ for uninstaller cases.
param([string] $SevenZip = '7z.exe')
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$release = "$repo/src-tauri/target/release"
$version = (Get-Content -Raw "$repo/package.json" | ConvertFrom-Json).version
$package = "$repo/scripts/package-windows.ps1"
. "$repo/scripts/windows-pe.ps1"
# Import only the validator functions. No packaging or application startup here.
$ast = [Management.Automation.Language.Parser]::ParseFile($package, [ref]$null, [ref]$null)
foreach ($fn in $ast.EndBlock.Statements) {
    if ($fn -is [Management.Automation.Language.FunctionDefinitionAst]) {
        . ([scriptblock]::Create($fn.Extent.Text))
    }
}
function Assert-Rejected([string] $Case, [scriptblock] $Probe, [string] $Reason) {
    try { & $Probe } catch {
        if ($_.Exception.Message -notmatch $Reason) { throw }
        Write-Host "Rejected $Case"
        return
    }
    throw "Accepted $Case"
}
$dir = Join-Path ([IO.Path]::GetTempPath()) ('snapink-test-' + [guid]::NewGuid())
try {
    [void][IO.Directory]::CreateDirectory($dir)
    $exe = "$dir/probe.exe"
    $build = "$release/snapink.exe"
    $node = (Get-Command node.exe -CommandType Application).Source
    if ((Get-AuthenticodeSignature -LiteralPath $node).Status -eq 'Valid') {
        [void](Get-SnapInkPeInfo $node -X64 -RequireSigned)
        Write-Host 'Accepted valid signed x64 Node PE'
    }
    $app = Get-SnapInkBundleBytes $build
    [IO.File]::WriteAllBytes($exe, $app)
    Test-SnapInkApplication $exe $build
    Assert-Rejected 'missing signature' { Test-SnapInkApplication $exe $build -RequireSigned } 'Expected Authenticode'
    $app[4096] = $app[4096] -bxor 1
    [IO.File]::WriteAllBytes($exe, $app)
    Assert-Rejected 'altered app' { Test-SnapInkApplication $exe $build } 'differs from local build'
    $info = Get-SnapInkPeInfo $exe -X64
    [BitConverter]::GetBytes([int]($app.Length - 16)).CopyTo($app, $info.Table)
    [BitConverter]::GetBytes([int]16).CopyTo($app, $info.Table + 4)
    [IO.File]::WriteAllBytes($exe, $app)
    Assert-Rejected 'forged certificate table' { Get-SnapInkPeInfo $exe -X64 } 'Invalid Authenticode'
    foreach ($length in 0, 1024) {
        [IO.File]::WriteAllBytes($exe, [byte[]]::new($length))
        Assert-Rejected "invalid helper size/content $length" { Test-SnapInkUninstaller $exe } 'Invalid helper'
    }
    Copy-Item -LiteralPath "$release/bundle/nsis/SnapInk_$($version)_x64-setup.exe" -Destination $exe -Force
    Assert-Rejected 'installer posing as uninstaller' { Test-SnapInkUninstaller $exe } 'not an NSIS uninstaller'
    $files = @{ 'snapink.exe' = $build }
    Assert-Rejected 'extra ZIP entry' { Test-SnapInkFiles $dir } 'Unexpected application files'
    Rename-Item -LiteralPath $exe -NewName 'SnapInk.exe'
    Assert-Rejected 'wrong ordinal casing' { Test-SnapInkFiles $dir } 'Unexpected application files'
    $fixture = "$dir/fixture"
    $setup = "$release/bundle/nsis/SnapInk_$($version)_x64-setup.exe"
    & $SevenZip x '-bso0' "-o$fixture" $setup '-x!$PLUGINSDIR' '-x!uninstall.exe'
    if ($LASTEXITCODE) { throw 'Fixture extraction failed' }
    $files = @{}
    foreach ($name in 'LICENSE','README.md','THIRD_PARTY_LICENSES.md','THIRD_PARTY_NOTICES.txt','onnxruntime.dll','snapink.exe') {
        $files[$name] = "$fixture/$name"
    }
    if (@(Get-ChildItem -LiteralPath $fixture -Force).Count -ne 6) { throw 'Unexpected fixture' }
    Assert-Rejected 'six files posing as NSIS' { Test-SnapInkFiles $fixture -FromNsis } 'Missing NSIS helpers'
    & $SevenZip x '-bso0' "-o$fixture" $setup '$PLUGINSDIR\*'
    if ($LASTEXITCODE) { throw 'Plugin extraction failed' }
    if (Test-SnapInkUninstallerRequired) {
        Assert-Rejected 'missing root uninstaller' { Test-SnapInkFiles $fixture -FromNsis } 'Missing root NSIS uninstall.exe'
    } else {
        $originalActions = $env:GITHUB_ACTIONS
        try {
            $env:GITHUB_ACTIONS = 'true'
            Assert-Rejected 'legacy extractor on CI' { Test-SnapInkUninstallerRequired } 'requires 7-Zip 26.06'
        } finally { $env:GITHUB_ACTIONS = $originalActions }
    }
    & $SevenZip x '-bso0' "-o$dir" "$release/bundle/nsis/SnapInk_$($version)_x64-setup.exe" uninstall.exe
    if ($LASTEXITCODE) { throw 'Extraction failed' }
    $uninstall = "$dir/uninstall.exe"
    if (Test-Path -LiteralPath $uninstall) {
        Test-SnapInkUninstaller $uninstall
        $bytes = [IO.File]::ReadAllBytes($uninstall)
        $bytes[4096] = $bytes[4096] -bxor 1
        [IO.File]::WriteAllBytes($uninstall, $bytes)
        Assert-Rejected 'altered uninstaller code' { Test-SnapInkUninstaller $uninstall } 'stub code'
    } elseif (Test-SnapInkUninstallerRequired) { throw 'Missing expected uninstaller' }
} finally {
    if ((Split-Path -Leaf $dir) -cmatch '^snapink-test-[a-f0-9-]{36}$' -and
        (Split-Path -Parent $dir) -eq [IO.Path]::GetTempPath().TrimEnd('\')) {
        Remove-Item -LiteralPath $dir -Recurse -Force
    }
}
