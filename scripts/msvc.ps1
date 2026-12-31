# Optional session setup for a user-local Microsoft toolchain.
param([string]$Root = "$HOME\snapink-msvc")
$vc = "$Root\Contents\VC\Tools\MSVC\14.44.35207"
$sdk = "$Root\Windows Kits\10"
$ver = '10.0.26100.0'
$env:Path = "$HOME\.cargo\bin;$vc\bin\Hostx64\x64;$sdk\bin\$ver\x64;$env:Path"
$env:LIB = "$vc\lib\x64;$sdk\Lib\$ver\um\x64;$sdk\Lib\$ver\ucrt\x64"
$env:INCLUDE = "$vc\include;$sdk\Include\$ver\ucrt;$sdk\Include\$ver\shared;$sdk\Include\$ver\um"
