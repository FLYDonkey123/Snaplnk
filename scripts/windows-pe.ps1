# Tauri restores UNK in target/release after packing NSS into the installer.
function Get-SnapInkBundleBytes([string] $Path) {
    $bytes = [IO.File]::ReadAllBytes($Path)
    $text = [Text.Encoding]::ASCII.GetString($bytes)
    $tag = 'BUNDLE_TYPE_VAR_UNK'
    $pos = $text.IndexOf($tag, [StringComparison]::Ordinal)
    if ($pos -lt 0 -or $pos -ne $text.LastIndexOf($tag, [StringComparison]::Ordinal)) {
        throw 'Missing or ambiguous Tauri bundle marker'
    }
    [Text.Encoding]::ASCII.GetBytes('NSS').CopyTo($bytes, $pos + $tag.Length - 3)
    return ,$bytes
}

# Never treat an invalid or truncated certificate table as an unsigned file.
function Get-SnapInkPeInfo([string] $Path, [switch] $X64, [switch] $RequireSigned) {
    $data = [IO.File]::ReadAllBytes($Path)
    if ($data.Length -lt 512) { throw "Truncated executable: $Path" }
    $pe = [BitConverter]::ToInt32($data, 60)
    $machine, $magic, $optional = if ($X64) { 0x8664, 0x20b, 240 } else { 0x14c, 0x10b, 224 }
    if ($pe -lt 64 -or $pe -gt $data.Length - 24 - $optional -or
        [BitConverter]::ToUInt16($data, 0) -ne 0x5a4d -or [BitConverter]::ToUInt32($data, $pe) -ne 0x4550 -or
        [BitConverter]::ToUInt16($data, $pe + 4) -ne $machine -or
        [BitConverter]::ToUInt16($data, $pe + 20) -ne $optional -or
        [BitConverter]::ToUInt16($data, $pe + 24) -ne $magic -or
        ([BitConverter]::ToUInt16($data, $pe + 22) -band 0x2002) -ne 2) { throw "Invalid executable PE: $Path" }
    $table = $pe + 24 + $optional - 96
    $offset = [BitConverter]::ToUInt32($data, $table)
    $size = [BitConverter]::ToUInt32($data, $table + 4)
    if ($offset -or $size) {
        if (!$offset -or $offset % 8 -or $size -lt 8 -or $offset + $size -ne $data.Length -or
            [BitConverter]::ToUInt32($data, $offset) -gt $size -or
            (Get-AuthenticodeSignature -LiteralPath $Path).Status -ne 'Valid') {
            throw "Invalid Authenticode signature: $Path"
        }
    } elseif ($RequireSigned) {
        throw "Expected Authenticode signature: $Path"
    }
    return @{ Offset = $offset; Table = $table; Checksum = $pe + 88; Data = $data }
}

function Test-SnapInkApplication([string] $Path, [string] $Build, [switch] $RequireSigned) {
    $info = Get-SnapInkPeInfo $Path -X64 -RequireSigned:$RequireSigned
    $expected = Get-SnapInkBundleBytes $Build
    $length = $info.Data.Length
    if ($info.Offset) {
        $length = $info.Offset
        # Only Authenticode's checksum and certificate directory may change.
        [Array]::Copy($expected, $info.Checksum, $info.Data, $info.Checksum, 4)
        [Array]::Copy($expected, $info.Table, $info.Data, $info.Table, 8)
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        if ($length -ne $expected.Length -or
            [BitConverter]::ToString($sha.ComputeHash($info.Data, 0, $length)) -ne
            [BitConverter]::ToString($sha.ComputeHash($expected))) { throw 'Application differs from local build' }
    } finally { $sha.Dispose() }
}
