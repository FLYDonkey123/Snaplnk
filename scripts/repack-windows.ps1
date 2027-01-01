param([Parameter(Mandatory)] [string] $Application, [Parameter(Mandatory)] [string] $OutputDirectory)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$release = (Resolve-Path "$root/src-tauri/target/release").Path
$inputFile = (Get-Item -LiteralPath $Application).FullName
if ((Split-Path -Leaf $inputFile) -cne 'snapink.exe') { throw 'Unexpected application name' }
$version = (Get-Content -Raw "$root/package.json" | ConvertFrom-Json).version
$nsis = "$env:LOCALAPPDATA/tauri/NSIS-3.13"
$dir = "$release/nsis/x64"
$source = [IO.File]::ReadAllText("$dir/installer.nsi")
$original = Join-Path $release 'snapink.exe'
if (!$source.Contains($original) -or !$source.Contains('!define OUTFILE "nsis-output.exe"')) {
    throw 'Unexpected Tauri NSIS template'
}
[IO.File]::WriteAllText("$dir/repack.nsi", $source.Replace($original, $inputFile), [Text.UTF8Encoding]::new($true))
[void][IO.Directory]::CreateDirectory("$dir/empty-plugins")
Push-Location $dir
try {
    & "$nsis/makensis.exe" /V2 "/DADDITIONALPLUGINSPATH=$dir/empty-plugins" repack.nsi
    if ($LASTEXITCODE) { throw 'NSIS repack failed' }
} finally { Pop-Location }
[void][IO.Directory]::CreateDirectory($OutputDirectory)
Copy-Item -LiteralPath "$dir/nsis-output.exe" -Destination "$OutputDirectory/SnapInk_$($version)_x64-setup.exe"
