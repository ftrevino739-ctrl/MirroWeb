[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$OutputDirectory
)

$ErrorActionPreference = "Stop"

$driverOutput = Join-Path $PSScriptRoot "out"
$packageDirectory = Join-Path $driverOutput "MirroWebDisplayDriver"
$infPath = Join-Path $packageDirectory "MirroWebDisplayDriver.inf"
$driverPath = Join-Path $packageDirectory "MirroWebDisplayDriver.dll"
$pdbPath = Join-Path $driverOutput "MirroWebDisplayDriver.pdb"
$catalogs = @(Get-ChildItem -LiteralPath $packageDirectory -Filter "*.cat" -File -ErrorAction SilentlyContinue)

foreach ($requiredPath in @($infPath, $driverPath, $pdbPath)) {
    if (-not (Test-Path -LiteralPath $requiredPath -PathType Leaf)) {
        throw "The Microsoft driver submission package is incomplete. Missing: $requiredPath"
    }
}

if ($catalogs.Count -ne 1) {
    throw "Expected exactly one MirroWeb driver catalog (.cat); found $($catalogs.Count)."
}

$infText = Get-Content -LiteralPath $infPath -Raw
$catalogDeclaration = [regex]::Match(
    $infText,
    '(?im)^\s*CatalogFile(?:\.NTAMD64)?\s*=\s*([^\r\n;]+)'
)
if (-not $catalogDeclaration.Success) {
    throw "The MirroWeb INF does not declare a CatalogFile entry."
}

$declaredCatalog = $catalogDeclaration.Groups[1].Value.Trim().Trim('"')
if (-not [string]::Equals(
    $declaredCatalog,
    $catalogs[0].Name,
    [System.StringComparison]::OrdinalIgnoreCase
)) {
    throw "The INF declares catalog '$declaredCatalog', but the package contains '$($catalogs[0].Name)'."
}

$makeCab = Get-Command "makecab.exe" -ErrorAction Stop
$expand = Join-Path $env:SystemRoot "System32\expand.exe"
if (-not (Test-Path -LiteralPath $expand -PathType Leaf)) {
    throw "Windows Cabinet Expansion utility was not found: $expand"
}

if (-not (Test-Path -LiteralPath $OutputDirectory -PathType Container)) {
    New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
}
$OutputDirectory = (Resolve-Path -LiteralPath $OutputDirectory).Path
$cabPath = Join-Path $OutputDirectory "MirroWeb-Driver-Attestation.cab"
if (Test-Path -LiteralPath $cabPath) {
    Remove-Item -LiteralPath $cabPath -Force
}

$stagingRoot = Join-Path ([System.IO.Path]::GetTempPath()) (
    "MirroWeb-attestation-" + [guid]::NewGuid().ToString("N")
)
$stagingPackage = Join-Path $stagingRoot "MirroWebDisplayDriver"
$verificationRoot = Join-Path $stagingRoot "verify"
$ddfPath = Join-Path $stagingRoot "MirroWeb-Driver-Attestation.ddf"

try {
    New-Item -ItemType Directory -Force -Path $stagingPackage, $verificationRoot | Out-Null

    Copy-Item -LiteralPath $infPath -Destination $stagingPackage
    Copy-Item -LiteralPath $driverPath -Destination $stagingPackage
    Copy-Item -LiteralPath $pdbPath -Destination $stagingPackage
    Copy-Item -LiteralPath $catalogs[0].FullName -Destination $stagingPackage

    $ddfLines = @(
        "; MirroWeb x64 IddCx driver attestation submission",
        ".OPTION EXPLICIT",
        ".Set CabinetFileCountThreshold=0",
        ".Set FolderFileCountThreshold=0",
        ".Set FolderSizeThreshold=0",
        ".Set MaxCabinetSize=0",
        ".Set MaxDiskFileCount=0",
        ".Set MaxDiskSize=0",
        ".Set CompressionType=MSZIP",
        ".Set Cabinet=on",
        ".Set Compress=on",
        ".Set CabinetNameTemplate=MirroWeb-Driver-Attestation.cab",
        ".Set DiskDirectoryTemplate=.",
        ".Set DestinationDir=MirroWebDisplayDriver",
        ('"' + (Join-Path $stagingPackage "MirroWebDisplayDriver.inf") + '"'),
        ('"' + (Join-Path $stagingPackage "MirroWebDisplayDriver.dll") + '"'),
        ('"' + (Join-Path $stagingPackage "MirroWebDisplayDriver.pdb") + '"'),
        ('"' + (Join-Path $stagingPackage $catalogs[0].Name) + '"')
    )
    [System.IO.File]::WriteAllLines($ddfPath, $ddfLines, [System.Text.Encoding]::ASCII)

    # /L is not an option in MakeCab's DDF (/F) syntax. The DDF writes to ".",
    # so run MakeCab from the requested output directory and use absolute sources.
    Push-Location $OutputDirectory
    try {
        & $makeCab.Source /F $ddfPath
        if ($LASTEXITCODE -ne 0) {
            throw "MakeCab failed with exit code $LASTEXITCODE."
        }
    }
    finally {
        Pop-Location
    }

    if (-not (Test-Path -LiteralPath $cabPath -PathType Leaf)) {
        throw "MakeCab completed without producing the expected CAB: $cabPath"
    }

    & $expand /F:* $cabPath $verificationRoot | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "The generated attestation CAB could not be expanded for verification (exit code $LASTEXITCODE)."
    }

    $verifiedPackage = Join-Path $verificationRoot "MirroWebDisplayDriver"
    $expectedFiles = @(
        "MirroWebDisplayDriver.inf",
        "MirroWebDisplayDriver.dll",
        "MirroWebDisplayDriver.pdb",
        $catalogs[0].Name
    )
    foreach ($fileName in $expectedFiles) {
        $sourceFile = Join-Path $stagingPackage $fileName
        $expandedFile = Join-Path $verifiedPackage $fileName
        if (-not (Test-Path -LiteralPath $expandedFile -PathType Leaf)) {
            throw "The attestation CAB is missing its expected file: $fileName"
        }

        $sourceHash = (Get-FileHash -LiteralPath $sourceFile -Algorithm SHA256).Hash
        $expandedHash = (Get-FileHash -LiteralPath $expandedFile -Algorithm SHA256).Hash
        if ($sourceHash -ne $expandedHash) {
            throw "The attestation CAB changed file contents during packaging: $fileName"
        }
    }

    Write-Host "Verified Microsoft attestation submission CAB: $cabPath"
    Write-Host "Included: $($expectedFiles -join ', ')"
    Write-Host "CAB SHA256: $((Get-FileHash -LiteralPath $cabPath -Algorithm SHA256).Hash)"
}
finally {
    if (Test-Path -LiteralPath $stagingRoot) {
        Remove-Item -LiteralPath $stagingRoot -Recurse -Force
    }
}
