param([Parameter(Mandatory)][string]$Destination)

$ErrorActionPreference = 'Stop'
$version = '12.4.3'
$sha256 = 'ca71e0cf021ba87613d791ac4c5ce735c10b6e21aee3ed1dae40a87f48cb7e30'
$name = "qpdf-${version}-msvc64"
$temp = Join-Path ([IO.Path]::GetTempPath()) ("desktools-qpdf-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $temp | Out-Null
try {
    $archive = Join-Path $temp "$name.zip"
    Invoke-WebRequest "https://github.com/qpdf/qpdf/releases/download/v$version/$name.zip" -OutFile $archive
    if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $sha256) {
        throw 'qpdf archive SHA-256 mismatch'
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $temp
    $bin = Join-Path $temp "$name/bin"
    New-Item -ItemType Directory -Force -Path $Destination | Out-Null
    Copy-Item -LiteralPath (Join-Path $bin 'qpdf.exe') -Destination $Destination
    Copy-Item -Path (Join-Path $bin '*.dll') -Destination $Destination
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'qpdf-LICENSE.txt') -Destination $Destination
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'qpdf-NOTICE.md') -Destination $Destination
} finally {
    Remove-Item -LiteralPath $temp -Force -Recurse
}
