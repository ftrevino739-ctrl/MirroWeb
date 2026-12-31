[CmdletBinding()]
param(
    [switch]$ValidateOnly
)

$ErrorActionPreference = "Stop"

function Show-DriverMessage {
    param(
        [string]$Message,
        [string]$Title = "MirroWeb virtual display driver"
    )

    try {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show(
            $Message,
            $Title,
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Warning
        ) | Out-Null
    }
    catch {
        Write-Warning $Message
    }
}

$packageRoot = Split-Path -Parent $PSCommandPath
$infPath = Join-Path $packageRoot "MirroWebDisplayDriver.inf"
$driverPath = Join-Path $packageRoot "MirroWebDisplayDriver.dll"
$catalogs = @(Get-ChildItem -LiteralPath $packageRoot -Filter "*.cat" -File -ErrorAction SilentlyContinue)

foreach ($requiredPath in @($infPath, $driverPath)) {
    if (-not (Test-Path -LiteralPath $requiredPath -PathType Leaf)) {
        Write-Error "The MirroWeb driver package is incomplete. Missing: $requiredPath"
        exit 10
    }
}

if ($catalogs.Count -ne 1) {
    Write-Error "Expected exactly one MirroWeb driver catalog (.cat); found $($catalogs.Count)."
    exit 11
}

$catalog = $catalogs[0]
$catalogValidation = Test-FileCatalog -CatalogFilePath $catalog.FullName -Path @($infPath, $driverPath)
if ($catalogValidation.ToString() -ne "Valid") {
    Write-Error "The MirroWeb driver catalog does not match the INF and driver DLL. Rebuild or re-sign the complete package."
    exit 12
}
$signature = Get-AuthenticodeSignature -FilePath $catalog.FullName
$signerSubject = if ($signature.SignerCertificate) {
    $signature.SignerCertificate.Subject
} else {
    "(no signing certificate)"
}
$isMicrosoftDriverSignature = (
    $signature.Status -eq [System.Management.Automation.SignatureStatus]::Valid -and
    $signerSubject -match "Microsoft Windows Hardware Compatibility Publisher"
)

if ($ValidateOnly) {
    Write-Host "MirroWeb driver package structure: valid"
    Write-Host "Catalog: $($catalog.Name)"
    Write-Host "Catalog file integrity: $($catalogValidation.ToString())"
    Write-Host "Catalog signature: $($signature.Status)"
    Write-Host "Signer: $signerSubject"
    if (-not $isMicrosoftDriverSignature) {
        Write-Warning "This is a build-only package. It cannot be installed on a normal Windows system until Microsoft signs the catalog."
    }
    exit 0
}

if (-not $isMicrosoftDriverSignature) {
    $message = @"
MirroWeb cannot activate its extended display because this driver package does not have a valid Microsoft Windows Hardware Compatibility Publisher signature.

Catalog status: $($signature.Status)
Signer: $signerSubject

This build is unsigned and cannot be installed on a normal Windows installation. Do not enable test-signing mode or weaken Windows security. A Microsoft-signed driver package is required.
"@
    Show-DriverMessage -Message $message
    exit 20
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    try {
        $argumentLine = '-NoLogo -NoProfile -File "' + $PSCommandPath + '"'
        $currentPowerShell = (Get-Process -Id $PID).Path
        if ([string]::IsNullOrWhiteSpace($currentPowerShell) -or -not (Test-Path -LiteralPath $currentPowerShell -PathType Leaf)) {
            throw "Could not locate the current PowerShell executable for the elevated installation step."
        }
        $elevated = Start-Process -FilePath $currentPowerShell -Verb RunAs -ArgumentList $argumentLine -Wait -PassThru
        exit $elevated.ExitCode
    }
    catch {
        Show-DriverMessage -Message "Administrator approval was not granted. The MirroWeb virtual display driver was not installed. $($_.Exception.Message)"
        exit 21
    }
}

$pnputil = Join-Path $env:SystemRoot "System32\pnputil.exe"
if (-not (Test-Path -LiteralPath $pnputil -PathType Leaf)) {
    Write-Error "Windows Driver Store utility was not found: $pnputil"
    exit 22
}

& $pnputil /add-driver $infPath /install
$installExitCode = $LASTEXITCODE
if ($installExitCode -ne 0) {
    Show-DriverMessage -Message "Windows could not stage the MirroWeb driver package (pnputil exit code $installExitCode). The virtual display was not activated."
    exit $installExitCode
}

Write-Host "The Microsoft-signed MirroWeb driver package was staged successfully."
exit 0
