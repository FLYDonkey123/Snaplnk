# Run from the repository root after tauri build. Requires 7-Zip with NSIS support and LLVM.
param([string] $SevenZip = '7z.exe', [string] $ExpectedRepository = '', [switch] $RequireSigned)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/windows-pe.ps1"
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -Raw -LiteralPath "$root/package.json" | ConvertFrom-Json).version
$target = (Resolve-Path -LiteralPath "$root/src-tauri/target").Path
$release = Join-Path $target 'release'
$installer = Get-Item -LiteralPath "$release/bundle/nsis/SnapInk_$($version)_x64-setup.exe"
if ($installer.Length -le 0 -or $installer.Length -gt 10MB) { throw 'NSIS must be 1 byte to 10 MiB' }
[void](Get-SnapInkPeInfo $installer.FullName -RequireSigned:$RequireSigned)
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
function Test-SnapInkHelperPe([string] $Path, [bool] $Dll) {
    $length = (Get-Item -LiteralPath $Path).Length
    if ($length -lt 512 -or $length -gt 10MB) { throw "Invalid helper size: $Path" }
    $bytes = [IO.File]::ReadAllBytes($Path)
    $pe = [BitConverter]::ToInt32($bytes, 0x3c)
    # The NSIS stub and its plugins are x86 PE32 even for an x64 application.
    if ([BitConverter]::ToUInt16($bytes, 0) -ne 0x5a4d -or
        $pe -lt 64 -or $pe -gt $length - 248 -or
        [BitConverter]::ToUInt32($bytes, $pe) -ne 0x4550 -or
        [BitConverter]::ToUInt16($bytes, $pe + 4) -ne 0x14c -or
        [BitConverter]::ToUInt16($bytes, $pe + 24) -ne 0x10b) {
        throw "Invalid helper PE: $Path"
    }
    $flags = [BitConverter]::ToUInt16($bytes, $pe + 22)
    if (!($flags -band 2) -or [bool]($flags -band 0x2000) -ne $Dll) {
        throw "Incorrect helper PE type: $Path"
    }
    if (!$Dll) {
        # 7-Zip tests the archive, not the executable stub. Check the entry point
        # and first section (.text) of NSIS 3.13 Stubs\lzma_solid-x86-unicode.
        # Resources and the uninstall payload vary between releases.
        $section = $pe + 248
        if ($section + 40 -gt $length -or [BitConverter]::ToUInt16($bytes, $pe + 20) -ne 224 -or
            [BitConverter]::ToUInt32($bytes, $pe + 40) -ne 0x369f -or
            [BitConverter]::ToUInt32($bytes, $section + 12) -ne 0x1000) {
            throw 'Unexpected NSIS stub layout'
        }
        $offset = [BitConverter]::ToUInt32($bytes, $section + 20)
        $count = [BitConverter]::ToUInt32($bytes, $section + 16)
        if (!$count -or $offset -gt $length - $count) { throw 'Invalid NSIS code bounds' }
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $hash = [BitConverter]::ToString($sha.ComputeHash($bytes, $offset, $count)).Replace('-', '') }
        finally { $sha.Dispose() }
        if ($hash -ne 'D87FF7D8BD1E93A341B9858454DF95BF3DDE0F6F92702C668DE2425AC69EEA7C') {
            throw 'Unexpected NSIS stub code'
        }
    }
}
function Test-SnapInkUninstaller([string] $Path) {
    # 7-Zip 26.06 reconstructs WriteUninstaller from the NSIS stub and patch.
    # 25.01 may omit it. Never run it or trust an executable by name alone.
    Test-SnapInkHelperPe $Path $false
    $peInfo = Get-SnapInkPeInfo $Path
    $size = $peInfo.Data.Length
    $info = & $SevenZip l -slt -tNsis $Path
    if ($LASTEXITCODE) { throw 'Cannot inspect NSIS uninstaller' }
    if ($peInfo.Offset) {
        # NSIS reports the payload size without WIN_CERTIFICATE and alignment.
        $physical = @($info -cmatch '^Physical Size = [0-9]+$')
        if ($physical.Count -ne 1) { throw 'Ambiguous NSIS size' }
        $size = [int]($physical[0] -replace '^Physical Size = ', '')
        if ($size -gt $peInfo.Offset -or $size -lt $peInfo.Offset - 7) { throw 'Unexpected signed NSIS overlay' }
        for ($i = $size; $i -lt $peInfo.Offset; $i++) {
            if ($peInfo.Data[$i]) { throw 'Unexpected NSIS alignment bytes' }
        }
    }
    if (!($info -cmatch '^Type = Nsis$') -or
        !($info -cmatch "^Physical Size = $size$") -or
        !($info -cmatch '^Embedded Stub Size = [1-9]\d*$') -or
        !($info -cmatch '^SubType = NSIS-3 Unicode \(Uninstall\)$')) {
        throw 'Unexpected application files: uninstall.exe is not an NSIS uninstaller'
    }
    & $SevenZip t -tNsis '-bso0' $Path
    if ($LASTEXITCODE) { throw 'Corrupt NSIS uninstaller' }
    Write-Host 'Verified NSIS-only uninstall.exe (excluded from portable ZIP).'
}
function Test-SnapInkUninstallerRequired {
    $exe = (Get-Command $SevenZip -CommandType Application -ErrorAction Stop).Source
    $info = (Get-Item -LiteralPath $exe).VersionInfo
    if ($info.FileMajorPart -le 0) { throw 'Cannot determine 7-Zip version' }
    $version = [version]::new($info.FileMajorPart, $info.FileMinorPart)
    if ($env:GITHUB_ACTIONS -eq 'true' -and $version -lt [version]'26.6') {
        throw 'GitHub Actions requires 7-Zip 26.06 or newer for NSIS verification'
    }
    Write-Host "Checking NSIS structure with 7-Zip $($info.ProductVersion)"
    return $version -ge [version]'26.6'
}

function Test-SnapInkFiles([string] $Directory, [switch] $FromNsis) {
    # Installer helpers are not app resources. Permit only the known files in
    # NSIS's temporary plugin directory, never arbitrary subtrees or ZIP extras.
    $remaining = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    foreach ($name in $files.Keys) { [void]$remaining.Add($name) }
    # SHA-256 of Tauri CLI 2.13.1's NSIS 3.13 and nsis_tauri_utils 0.6.1
    # Plugins\x86-unicode originals, plus Contrib\Graphics\Wizard\win.bmp.
    # Refresh from those sources on toolchain upgrades, independent of cache location.
    $plugins = [System.Collections.Generic.Dictionary[string,string]]::new([System.StringComparer]::Ordinal)
    $plugins['$PLUGINSDIR\System.dll'] = 'AFE032F942E2ED0BF7494EC08BA813F5739FB522C640BDE81D30ECAF9F894432'
    $plugins['$PLUGINSDIR\modern-wizard.bmp'] = '3AD2DC318056D0A2024AF1804EA741146CFC18CC404649A44610CBF8B2056CF2'
    $plugins['$PLUGINSDIR\nsDialogs.dll'] = '9C76F4D53CEEE2A471C936E0899688405E1009CE962D140E9ACB49ED68D114CB'
    $plugins['$PLUGINSDIR\nsis_tauri_utils.dll'] = 'FC918620B9B0CF5166BF2D341E961C60A10B27161F668225E6BFF41E5371A8B9'
    $plugins['$PLUGINSDIR\StartMenu.dll'] = '39870682E7D1C026CD2B33CA25591DB28250DDE17DE7EB1FEEC404222D534FFC'
    $plugins['$PLUGINSDIR\LangDLL.dll'] = '3C8B2629048C118E4FCF80188CBCDAAD3A668270E49FD95D2809FECCC98FE220'
    $plugins['$PLUGINSDIR\NSISdl.dll'] = 'D3E61C4DF837625AC0503CEA5B6765A04D37FC35399899A5503B53A3108BFBF6'
    $verifiedUninstaller = $false
    foreach ($item in Get-ChildItem -LiteralPath $Directory -Force -Recurse) {
        $relative = $item.FullName.Substring($Directory.Length + 1)
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Unexpected link: $relative"
        }
        if ($item.PSIsContainer) {
            if ($FromNsis -and [string]::Equals($relative, '$PLUGINSDIR', [System.StringComparison]::Ordinal)) { continue }
        } elseif ($remaining.Remove($relative)) {
            continue
        } elseif ($FromNsis -and [string]::Equals($relative, 'uninstall.exe', [System.StringComparison]::Ordinal)) {
            Test-SnapInkUninstaller $item.FullName
            $verifiedUninstaller = $true
            continue
        } elseif ($FromNsis -and $plugins.ContainsKey($relative)) {
            if ($relative.EndsWith('.dll', [System.StringComparison]::Ordinal)) {
                Test-SnapInkHelperPe $item.FullName $true
            }
            if ((Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash -ne $plugins[$relative]) {
                throw "Unexpected NSIS helper hash: $relative"
            }
            [void]$plugins.Remove($relative)
            continue
        }
        throw "Unexpected application files: $relative"
    }
    if ($remaining.Count) { throw "Missing application files: $($remaining -join ', ')" }
    if ($FromNsis) {
        if ($plugins.Count) { throw "Missing NSIS helpers: $($plugins.Keys -join ', ')" }
        if ((Test-SnapInkUninstallerRequired) -and !$verifiedUninstaller) {
            throw 'Missing root NSIS uninstall.exe'
        }
    }
    foreach ($entry in $files.GetEnumerator()) {
        $actual = Get-FileHash -LiteralPath "$Directory/$($entry.Key)" -Algorithm SHA256
        if ($actual.Hash -ne (Get-FileHash -LiteralPath $entry.Value -Algorithm SHA256).Hash) {
            throw "Packaged file differs from source: $($entry.Key)"
        }
    }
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
    Test-SnapInkHelperPe $installer.FullName $false
    & $SevenZip x '-bso0' "-o$nsis" $installer.FullName
    if ($LASTEXITCODE) { throw 'Cannot extract NSIS with 7-Zip' }
    # Tauri patches the bundle marker in the NSIS executable. Preserve these exact bytes
    # and any Authenticode signature in the portable distribution.
    $files['snapink.exe'] = "$nsis/snapink.exe"
    Test-SnapInkApplication "$nsis/snapink.exe" "$release/snapink.exe" -RequireSigned:$RequireSigned
    $imports = & llvm-readobj.exe --coff-imports "$nsis/snapink.exe"
    if ($LASTEXITCODE -or !($imports -match 'IMAGE_FILE_MACHINE_AMD64|Arch: x86_64') -or
        ($imports -match 'MSVCP140|VCRUNTIME140|DirectML|DMLCreateDevice|onnxruntime\.dll')) {
        throw 'Expected an x64 app with no mandatory VC++, DirectML or ONNX Runtime imports'
    }
    $ocr = & llvm-readobj.exe --coff-imports "$nsis/onnxruntime.dll"
    if ($LASTEXITCODE -or ($ocr -match 'DirectML|DMLCreateDevice')) { throw 'Expected CPU-only ONNX Runtime' }
    Test-SnapInkFiles $nsis -FromNsis
    # Positive list only: never pass the NSIS directory or its helpers to ZIP.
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
    if ((Get-Item -LiteralPath "$work/verified.zip").Length -gt 10MB) { throw 'Portable ZIP exceeds 10 MiB' }
    Copy-Item -LiteralPath "$work/verified.zip" -Destination $portable -Force
    Write-Host "Verified $($installer.Length) byte installer and $((Get-Item -LiteralPath $portable).Length) byte ZIP with matching application files."
} finally {
    $resolved = [IO.Path]::GetFullPath($work)
    if ([string]::Equals((Split-Path -Parent $resolved), $target, [System.StringComparison]::Ordinal) -and
        (Split-Path -Leaf $resolved) -cmatch '^package-check-[a-f0-9-]{36}$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
