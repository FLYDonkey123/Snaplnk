# Run from the repository root after tauri build. Requires 7-Zip with NSIS support and LLVM.
param([string] $SevenZip = '7z.exe', [string] $ExpectedRepository = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -Raw -LiteralPath "$root/package.json" | ConvertFrom-Json).version
$target = (Resolve-Path -LiteralPath "$root/src-tauri/target").Path
$release = Join-Path $target 'release'
$installer = Get-Item -LiteralPath "$release/bundle/nsis/SnapInk_$($version)_x64-setup.exe"
if ($installer.Length -le 0 -or $installer.Length -gt 10MB) { throw 'NSIS must be 1 byte to 10 MiB' }
$portable = "$release/SnapInk_$($version)_x64-portable.zip"
$files = [ordered]@{
    'LICENSE' = "$root/LICENSE"
    'README.md' = "$root/README.md"
    'THIRD_PARTY_LICENSES.md' = "$root/THIRD_PARTY_LICENSES.md"
    'THIRD_PARTY_NOTICES.txt' = "$root/src-tauri/THIRD_PARTY_NOTICES.txt"
    'onnxruntime.dll' = "$target/ort-x64/onnxruntime.dll"
}
function Test-SnapInkRuntime([string] $Directory, [int] $Expected) {
    $p = Start-Process -FilePath "$Directory/snapink.exe" -ArgumentList '--check-runtime' -WindowStyle Hidden -PassThru
    if (!$p.WaitForExit(30000)) {
        Stop-Process -Id $p.Id
        throw 'Runtime check timed out'
    }
    if ($p.ExitCode -ne $Expected) {
        throw "Unexpected runtime check code $($p.ExitCode), expected $Expected. See README for prerequisites."
    }
}
function Test-SnapInkFiles([string] $Directory) {
    foreach ($entry in $files.GetEnumerator()) {
        $actual = Get-FileHash -LiteralPath "$Directory/$($entry.Key)" -Algorithm SHA256
        if ($actual.Hash -ne (Get-FileHash -LiteralPath $entry.Value -Algorithm SHA256).Hash) {
            throw "Packaged file differs from source: $($entry.Key)"
        }
    }
    $extra = Get-ChildItem -LiteralPath $Directory -File | Where-Object { $_.Name -notin $files.Keys }
    if ($extra) { throw "Unexpected application files: $($extra.Name -join ', ')" }
    if ($ExpectedRepository) {
        # Inspect the actual PE, never infer routing from the README or filenames.
        $endpoint = "https://github.com/$ExpectedRepository/releases/latest/download/latest.json"
        $pe = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes("$Directory/snapink.exe"))
        if (!$pe.Contains($endpoint)) { throw "Missing embedded updater endpoint $endpoint" }
        Write-Host "Verified embedded endpoint in $(Split-Path -Leaf $Directory): $endpoint"
    }
    Test-SnapInkRuntime $Directory 0
}

$work = Join-Path $target ('package-check-' + [guid]::NewGuid())
$nsis = Join-Path $work 'nsis'
$zip = Join-Path $work 'portable'
try {
    [void][IO.Directory]::CreateDirectory($nsis)
    & $SevenZip x '-bso0' "-o$nsis" $installer.FullName
    if ($LASTEXITCODE) { throw 'Cannot extract NSIS with 7-Zip' }
    # Tauri patches the bundle marker in the NSIS executable. Preserve these exact bytes
    # and any Authenticode signature in the portable distribution.
    $files['snapink.exe'] = "$nsis/snapink.exe"
    $imports = & llvm-readobj.exe --coff-imports "$nsis/snapink.exe"
    if ($LASTEXITCODE -or !($imports -match 'IMAGE_FILE_MACHINE_AMD64|Arch: x86_64') -or
        ($imports -match 'MSVCP140|VCRUNTIME140|DirectML|DMLCreateDevice|onnxruntime\.dll')) {
        throw 'Expected an x64 app with no mandatory VC++, DirectML or ONNX Runtime imports'
    }
    $ocr = & llvm-readobj.exe --coff-imports "$nsis/onnxruntime.dll"
    if ($LASTEXITCODE -or ($ocr -match 'DirectML|DMLCreateDevice')) { throw 'Expected CPU-only ONNX Runtime' }
    Test-SnapInkFiles $nsis
    $paths = @($files.Keys | ForEach-Object { Join-Path $nsis $_ })
    Compress-Archive -LiteralPath $paths -DestinationPath "$work/verified.zip" -CompressionLevel Optimal
    [IO.Compression.ZipFile]::ExtractToDirectory("$work/verified.zip", $zip)
    Test-SnapInkFiles $zip
    # Only damage the disposable extraction. Both failures must be detected before GUI startup.
    $broken = Join-Path $work 'broken'
    [void][IO.Directory]::CreateDirectory($broken)
    Copy-Item -LiteralPath "$zip/snapink.exe" -Destination $broken
    Test-SnapInkRuntime $broken 11
    [IO.File]::WriteAllText("$broken/onnxruntime.dll", 'corrupt')
    Test-SnapInkRuntime $broken 11
    Copy-Item -LiteralPath "$work/verified.zip" -Destination $portable -Force
    Write-Host "Verified $($installer.Length) byte installer and $((Get-Item -LiteralPath $portable).Length) byte ZIP with matching application files."
} finally {
    $resolved = [IO.Path]::GetFullPath($work)
    if ((Split-Path -Parent $resolved) -eq $target -and (Split-Path -Leaf $resolved) -match '^package-check-[a-f0-9-]{36}$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
