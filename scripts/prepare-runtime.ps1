# Only Microsoft's x64 CPU library is redistributed. Never copy VC runtime DLLs from the host.
$ErrorActionPreference = 'Stop'
$target = Join-Path $PSScriptRoot '../src-tauri/target/ort-x64'
$library = Join-Path $target 'onnxruntime.dll'
$expected = '114947D633E6844CE3C4B51EF6678F776628571D08A5763859C61642C8DCCA9C'
function Get-RuntimeDigest([string] $Path) {
    $hash = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($Path)
    try { return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '') }
    finally { $stream.Dispose(); $hash.Dispose() }
}
if ([IO.File]::Exists($library) -and (Get-RuntimeDigest $library) -eq $expected) { return }

Add-Type -AssemblyName System.IO.Compression.FileSystem
[void][IO.Directory]::CreateDirectory($target)
$archive = Join-Path $target 'onnxruntime-win-x64-1.24.2.zip'
$zipHash = '8E3E9C826375352E29CB2614FE44F3D7A4B0FF7B8028AD7A456AF9D949A7E8B0'
if (![IO.File]::Exists($archive) -or (Get-RuntimeDigest $archive) -ne $zipHash) {
    curl.exe --fail --location --proto '=https' --retry 3 --max-time 300 --silent --show-error --output $archive 'https://github.com/microsoft/onnxruntime/releases/download/v1.24.2/onnxruntime-win-x64-1.24.2.zip'
    if ($LASTEXITCODE -or (Get-RuntimeDigest $archive) -ne $zipHash) {
        throw 'Failed to obtain the pinned ONNX Runtime x64 CPU archive'
    }
}
$zip = [IO.Compression.ZipFile]::OpenRead($archive)
try {
    $entry = $zip.GetEntry('onnxruntime-win-x64-1.24.2/lib/onnxruntime.dll')
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $library, $true)
} finally {
    $zip.Dispose()
}
if ((Get-RuntimeDigest $library) -ne $expected) { throw 'Unexpected ONNX Runtime DLL digest' }
