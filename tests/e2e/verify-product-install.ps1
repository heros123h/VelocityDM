<#
.SYNOPSIS
    Real Windows per-user install/uninstall acceptance harness for VelocityDM v1.0
    on scoped host .14 (actual product artifacts only; never fakes artifacts).

.DESCRIPTION
    1. Fails closed with exit code 2 (BLOCKED) if the actual product NSIS installer
       is missing.
    2. Fails closed with exit code 1 (FAIL) if explicit stable Chromium ([a-p]{32})
       or Firefox Gecko ID inputs are missing/invalid for requested browsers.
    3. Audits the actual installer and installed binaries via installer/verify-artifacts.ps1
       (VersionInfo, requestedExecutionLevel == asInvoker, no packed sections, SHA-256,
       Authenticode factual status, and read-only Windows Defender status with NO uploads
       and NO security setting modifications).
    4. Runs the real per-user NSIS installer silently without elevation into a scoped
       per-user directory, verifies exact local org.velocitydm.nmh JSON manifests
       (with properly escaped absolute velocity-nmh.exe path), verifies exact HKCU
       keys ONLY for requested browsers, verifies unrelated sibling registrations
       are preserved, then runs silent uninstall and verifies clean removal of
       owned keys and exact files while preserving unrelated registrations.

    Exit codes:
      0 = PASS
      1 = FAIL
      2 = BLOCKED
#>

[CmdletBinding()]
param(
    [string]$InstallerExePath,
    [string]$AppExePath,
    [string]$NmhExePath,
    [string]$YtDlpExePath,
    [string]$FfmpegExePath,
    [string]$ExpectedVersion,
    [string]$Browsers = "chrome,edge,coccoc,brave,firefox",
    [string]$ChromiumExtensionIds,
    [string]$FirefoxExtensionId,
    [string]$ScopedInstallDir = (Join-Path $env:LOCALAPPDATA "Programs\VelocityDM-E2E-Verify"),
    [string]$OutputDir,
    [switch]$VerifyCanaryPreservation,
    [switch]$RunLocalDefenderScan
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$VerifyArtifactsScript = Join-Path $RepoRoot "installer\verify-artifacts.ps1"

$BrowserRegMap = [ordered]@{
    chrome  = @{ Family = "chromium"; Parent = "HKCU:\Software\Google\Chrome\NativeMessagingHosts"; Manifest = "org.velocitydm.nmh.chromium.json" }
    edge    = @{ Family = "chromium"; Parent = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts"; Manifest = "org.velocitydm.nmh.chromium.json" }
    coccoc  = @{ Family = "chromium"; Parent = "HKCU:\Software\CocCoc\Browser\NativeMessagingHosts"; Manifest = "org.velocitydm.nmh.chromium.json" }
    brave   = @{ Family = "chromium"; Parent = "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts"; Manifest = "org.velocitydm.nmh.chromium.json" }
    firefox = @{ Family = "firefox";  Parent = "HKCU:\Software\Mozilla\NativeMessagingHosts"; Manifest = "org.velocitydm.nmh.firefox.json" }
}

function Write-GateReport {
    param([hashtable]$ReportObj, [int]$ExitCode)
    $json = $ReportObj | ConvertTo-Json -Depth 10
    if (-not [string]::IsNullOrWhiteSpace($OutputDir)) {
        New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $OutputDir "e2e-install-verify-report.json"), $json, [System.Text.UTF8Encoding]::new($false))
    }
    Write-Output $json
    exit $ExitCode
}

function Get-ReadOnlyDefenderSnapshot {
    $snap = [ordered]@{
        mode = "read-only-no-uploads"
        securitySettingsModified = $false
        uploadsPerformed = $false
        status = $null
        threatDetectionCount = $null
        error = $null
    }
    try {
        if (Get-Command Get-MpComputerStatus -ErrorAction SilentlyContinue) {
            $mp = Get-MpComputerStatus
            $snap.status = [ordered]@{
                amServiceEnabled = $mp.AMServiceEnabled
                antivirusEnabled = $mp.AntivirusEnabled
                realTimeProtectionEnabled = $mp.RealTimeProtectionEnabled
                antivirusSignatureVersion = $mp.AntivirusSignatureVersion
            }
        }
        if (Get-Command Get-MpThreatDetection -ErrorAction SilentlyContinue) {
            $threats = @(Get-MpThreatDetection -ErrorAction SilentlyContinue)
            $snap.threatDetectionCount = $threats.Count
        }
    } catch {
        $snap.error = $_.Exception.Message
    }
    return $snap
}

function Get-RegistryDefaultValue {
    param([string]$KeyPath)
    if (-not (Test-Path -LiteralPath $KeyPath)) {
        return $null
    }
    $item = Get-Item -LiteralPath $KeyPath -ErrorAction SilentlyContinue
    if ($null -eq $item) {
        return $null
    }
    return $item.GetValue("")
}

function Get-SiblingRegistrySnapshot {
    param([string]$ParentKeyPath)
    $siblings = @{}
    if (-not (Test-Path -LiteralPath $ParentKeyPath)) {
        return $siblings
    }
    $children = Get-ChildItem -LiteralPath $ParentKeyPath -ErrorAction SilentlyContinue
    foreach ($child in $children) {
        if ($child.PSChildName -ieq "org.velocitydm.nmh") {
            continue
        }
        $siblings[$child.PSChildName] = $child.GetValue("")
    }
    return $siblings
}

# 1. Fail closed (BLOCKED) if actual installer artifact is missing
if ([string]::IsNullOrWhiteSpace($InstallerExePath) -or -not (Test-Path -LiteralPath $InstallerExePath -PathType Leaf)) {
    Write-GateReport -ExitCode 2 -ReportObj ([ordered]@{
        status = "BLOCKED"
        timestampUtc = (Get-Date).ToUniversalTime().ToString("o")
        reason = "Actual product per-user NSIS installer binary not provided or not found."
        missingPrerequisites = @(
            "Supply -InstallerExePath pointing to the actual built VelocityDM per-user NSIS installer.",
            "Supply explicit -ChromiumExtensionIds (32-char [a-p]) and -FirefoxExtensionId (e.g. velocitydm@velocitydm.org)."
        )
        defenderBefore = Get-ReadOnlyDefenderSnapshot
    })
}

# 2. Validate requested browsers and explicit stable extension IDs (fail closed)
$requestedBrowsers = @($Browsers.Split(",") | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_.Length -gt 0 } | Select-Object -Unique)
if ($requestedBrowsers.Count -eq 0) {
    Write-GateReport -ExitCode 1 -ReportObj ([ordered]@{ status = "FAIL"; error = "Explicit -Browsers list is required." })
}
foreach ($b in $requestedBrowsers) {
    if (-not $BrowserRegMap.Contains($b)) {
        Write-GateReport -ExitCode 1 -ReportObj ([ordered]@{ status = "FAIL"; error = "Unsupported browser '$b'." })
    }
}

$wantChromium = @($requestedBrowsers | Where-Object { $BrowserRegMap[$_].Family -eq "chromium" }).Count -gt 0
$wantFirefox = $requestedBrowsers -contains "firefox"

$validChromiumIds = @()
if ($wantChromium) {
    if ([string]::IsNullOrWhiteSpace($ChromiumExtensionIds)) {
        Write-GateReport -ExitCode 1 -ReportObj ([ordered]@{ status = "FAIL"; error = "Chromium browsers requested without explicit -ChromiumExtensionIds (^[a-p]{32}$)." })
    }
    $validChromiumIds = @($ChromiumExtensionIds.Split(",") | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 } | Select-Object -Unique)
    foreach ($cid in $validChromiumIds) {
        if ($cid -cnotmatch "^[a-p]{32}$") {
            Write-GateReport -ExitCode 1 -ReportObj ([ordered]@{ status = "FAIL"; error = "Invalid Chromium extension ID '$cid' (must match ^[a-p]{32}$)." })
        }
    }
}

if ($wantFirefox) {
    if ([string]::IsNullOrWhiteSpace($FirefoxExtensionId)) {
        Write-GateReport -ExitCode 1 -ReportObj ([ordered]@{ status = "FAIL"; error = "Firefox requested without explicit -FirefoxExtensionId." })
    }
    $fid = $FirefoxExtensionId.Trim()
    $isEmailId = ($fid -match "^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$")
    $isGuidId = ($fid -match "^\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}$")
    if (-not ($isEmailId -or $isGuidId)) {
        Write-GateReport -ExitCode 1 -ReportObj ([ordered]@{ status = "FAIL"; error = "Invalid Firefox add-on ID '$fid'." })
    }
}

$defenderBefore = Get-ReadOnlyDefenderSnapshot
$failures = New-Object System.Collections.ArrayList
$checks = New-Object System.Collections.ArrayList
$canaryKeysCreated = New-Object System.Collections.ArrayList
$preSiblingSnapshots = @{}

try {
    # 3. Refuse to clobber any pre-existing org.velocitydm.nmh registration on host
    foreach ($b in $requestedBrowsers) {
        $parentKey = $BrowserRegMap[$b].Parent
        $hostKey = Join-Path $parentKey "org.velocitydm.nmh"
        if (Test-Path -LiteralPath $hostKey) {
            $existingVal = Get-RegistryDefaultValue -KeyPath $hostKey
            if (-not [string]::IsNullOrWhiteSpace($existingVal)) {
                Write-GateReport -ExitCode 2 -ReportObj ([ordered]@{
                    status = "BLOCKED"
                    reason = "Pre-existing HKCU Native Messaging registration exists at $hostKey ($existingVal). Refusing to overwrite existing host registration."
                    defenderBefore = $defenderBefore
                })
            }
        }
    }

    # Optional synthetic sibling canary (cleaned up in finally)
    if ($VerifyCanaryPreservation) {
        foreach ($b in $requestedBrowsers) {
            $parentKey = $BrowserRegMap[$b].Parent
            $canaryKey = Join-Path $parentKey "org.velocitydm.e2e-canary"
            if (-not (Test-Path -LiteralPath $canaryKey)) {
                New-Item -Path $canaryKey -Force | Out-Null
                Set-ItemProperty -LiteralPath $canaryKey -Name "(default)" -Value "C:\Canary\unrelated-host.json"
                [void]$canaryKeysCreated.Add($canaryKey)
            }
        }
    }

    foreach ($b in $BrowserRegMap.Keys) {
        $preSiblingSnapshots[$b] = Get-SiblingRegistrySnapshot -ParentKeyPath $BrowserRegMap[$b].Parent
    }

    # 4. Run actual per-user silent installer (NO elevation, /D= MUST be last & unquoted)
    $installerArgs = @("/S", "/BROWSERS=$($requestedBrowsers -join ',')")
    if ($wantChromium) {
        $installerArgs += "/CHROMIUM_EXT_IDS=$($validChromiumIds -join ',')"
    }
    if ($wantFirefox) {
        $installerArgs += "/FIREFOX_EXT_ID=$($FirefoxExtensionId.Trim())"
    }
    $installerArgs += "/D=$ScopedInstallDir"

    $installProc = Start-Process -FilePath $InstallerExePath -ArgumentList $installerArgs -Wait -PassThru
    if ($installProc.ExitCode -ne 0) {
        [void]$failures.Add("Per-user NSIS installer exited with non-zero code $($installProc.ExitCode).")
    } else {
        [void]$checks.Add("installer_silent_exit_zero")
    }

    # 5. Verify installed product files and run PE metadata + checksum + Defender audit
    $installedApp = Join-Path $ScopedInstallDir "VelocityDM.exe"
    $installedNmh = Join-Path $ScopedInstallDir "velocity-nmh.exe"
    $uninstallerExe = Join-Path $ScopedInstallDir "uninstall.exe"

    foreach ($reqFile in @($installedApp, $installedNmh, $uninstallerExe)) {
        if (-not (Test-Path -LiteralPath $reqFile -PathType Leaf)) {
            [void]$failures.Add("Missing expected installed file: $reqFile")
        }
    }

    $auditArgs = @{
        AppExePath = if (Test-Path -LiteralPath $installedApp) { $installedApp } else { $AppExePath }
        NmhExePath = if (Test-Path -LiteralPath $installedNmh) { $installedNmh } else { $NmhExePath }
        InstallerExePath = $InstallerExePath
    }
    if (-not [string]::IsNullOrWhiteSpace($ExpectedVersion)) { $auditArgs.ExpectedVersion = $ExpectedVersion }
    if (-not [string]::IsNullOrWhiteSpace($YtDlpExePath)) { $auditArgs.YtDlpExePath = $YtDlpExePath }
    if (-not [string]::IsNullOrWhiteSpace($FfmpegExePath)) { $auditArgs.FfmpegExePath = $FfmpegExePath }
    if (-not [string]::IsNullOrWhiteSpace($OutputDir)) { $auditArgs.OutputDir = $OutputDir }
    if ($RunLocalDefenderScan) { $auditArgs.RunLocalDefenderScan = $true }

    $global:LASTEXITCODE = 0
    $auditOutput = & $VerifyArtifactsScript @auditArgs
    $auditExit = $LASTEXITCODE
    if ($auditExit -ne 0) {
        [void]$failures.Add("PE metadata/checksum audit failed with exit code $auditExit.")
    } else {
        [void]$checks.Add("pe_metadata_and_checksum_audit_passed")
    }

    # 6. Verify exact local org.velocitydm.nmh JSON manifests & escaped velocity-nmh.exe path
    $nmhDir = Join-Path $ScopedInstallDir "nmh"
    $expectedEscapedPath = $installedNmh.Replace("\", "\\")

    if ($wantChromium) {
        $chromManifestPath = Join-Path $nmhDir "org.velocitydm.nmh.chromium.json"
        if (-not (Test-Path -LiteralPath $chromManifestPath -PathType Leaf)) {
            [void]$failures.Add("Missing Chromium NMH manifest: $chromManifestPath")
        } else {
            $raw = [System.IO.File]::ReadAllText($chromManifestPath)
            if ($raw.IndexOf($expectedEscapedPath, [System.StringComparison]::Ordinal) -lt 0) {
                [void]$failures.Add("Chromium NMH manifest raw JSON does not contain properly escaped absolute path '$expectedEscapedPath'.")
            }
            $parsed = $raw | ConvertFrom-Json
            if ($parsed.name -ne "org.velocitydm.nmh" -or $parsed.type -ne "stdio" -or $parsed.path -ne $installedNmh) {
                [void]$failures.Add("Chromium NMH manifest fields mismatch (name=$($parsed.name), type=$($parsed.type), path=$($parsed.path)).")
            }
            $expectedOrigins = @($validChromiumIds | ForEach-Object { "chrome-extension://$_/" })
            $actualOrigins = @($parsed.allowed_origins)
            if (($expectedOrigins -join ",") -ne ($actualOrigins -join ",")) {
                [void]$failures.Add("Chromium NMH allowed_origins mismatch: got '$($actualOrigins -join ',')', expected '$($expectedOrigins -join ',')'.")
            }
        }
    }

    if ($wantFirefox) {
        $ffManifestPath = Join-Path $nmhDir "org.velocitydm.nmh.firefox.json"
        if (-not (Test-Path -LiteralPath $ffManifestPath -PathType Leaf)) {
            [void]$failures.Add("Missing Firefox NMH manifest: $ffManifestPath")
        } else {
            $raw = [System.IO.File]::ReadAllText($ffManifestPath)
            if ($raw.IndexOf($expectedEscapedPath, [System.StringComparison]::Ordinal) -lt 0) {
                [void]$failures.Add("Firefox NMH manifest raw JSON does not contain properly escaped absolute path '$expectedEscapedPath'.")
            }
            $parsed = $raw | ConvertFrom-Json
            if ($parsed.name -ne "org.velocitydm.nmh" -or $parsed.type -ne "stdio" -or $parsed.path -ne $installedNmh) {
                [void]$failures.Add("Firefox NMH manifest fields mismatch (name=$($parsed.name), type=$($parsed.type), path=$($parsed.path)).")
            }
            $actualExts = @($parsed.allowed_extensions)
            if (($actualExts -join ",") -ne $FirefoxExtensionId.Trim()) {
                [void]$failures.Add("Firefox NMH allowed_extensions mismatch: got '$($actualExts -join ',')', expected '$($FirefoxExtensionId.Trim())'.")
            }
        }
    }

    # 7. Verify exact HKCU keys ONLY for requested browsers
    foreach ($b in $BrowserRegMap.Keys) {
        $hostKey = Join-Path $BrowserRegMap[$b].Parent "org.velocitydm.nmh"
        $expectedManifest = Join-Path $nmhDir $BrowserRegMap[$b].Manifest
        if ($requestedBrowsers -contains $b) {
            if (-not (Test-Path -LiteralPath $hostKey)) {
                [void]$failures.Add("Missing expected HKCU key for requested browser '$b': $hostKey")
            } else {
                $actualRegVal = Get-RegistryDefaultValue -KeyPath $hostKey
                if ($actualRegVal -ne $expectedManifest) {
                    [void]$failures.Add("HKCU key '$hostKey' points to '$actualRegVal', expected '$expectedManifest'.")
                }
            }
        }
    }

    # 8. Run actual silent per-user uninstaller and verify clean removal
    if (Test-Path -LiteralPath $uninstallerExe -PathType Leaf) {
        $uninstProc = Start-Process -FilePath $uninstallerExe -ArgumentList "/S" -Wait -PassThru
        if ($uninstProc.ExitCode -ne 0) {
            [void]$failures.Add("Uninstaller exited with non-zero code $($uninstProc.ExitCode).")
        }
        # NSIS uninstaller spawns a temp copy so wait up to 15s for uninstall.exe removal
        $deadline = (Get-Date).AddSeconds(15)
        while ((Test-Path -LiteralPath $uninstallerExe) -and ((Get-Date) -lt $deadline)) {
            Start-Sleep -Milliseconds 300
        }

        foreach ($b in $requestedBrowsers) {
            $hostKey = Join-Path $BrowserRegMap[$b].Parent "org.velocitydm.nmh"
            if (Test-Path -LiteralPath $hostKey) {
                [void]$failures.Add("Uninstall left behind owned HKCU key: $hostKey")
            }
        }

        foreach ($leftover in @(
            (Join-Path $nmhDir "org.velocitydm.nmh.chromium.json"),
            (Join-Path $nmhDir "org.velocitydm.nmh.firefox.json"),
            $installedApp,
            $installedNmh
        )) {
            if (Test-Path -LiteralPath $leftover) {
                [void]$failures.Add("Uninstall left behind installed file: $leftover")
            }
        }
    }

    # 9. Verify all unrelated sibling registrations survived install & uninstall intact
    foreach ($b in $BrowserRegMap.Keys) {
        $afterSiblings = Get-SiblingRegistrySnapshot -ParentKeyPath $BrowserRegMap[$b].Parent
        $beforeSiblings = $preSiblingSnapshots[$b]
        foreach ($sibName in $beforeSiblings.Keys) {
            if (-not $afterSiblings.ContainsKey($sibName) -or ($afterSiblings[$sibName] -ne $beforeSiblings[$sibName])) {
                [void]$failures.Add("Unrelated sibling registration '$sibName' under $($BrowserRegMap[$b].Parent) was modified or removed!")
            }
        }
    }
} finally {
    # Clean up ONLY synthetic canary keys created by this harness
    foreach ($ck in $canaryKeysCreated) {
        if (Test-Path -LiteralPath $ck) {
            Remove-Item -LiteralPath $ck -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

$defenderAfter = Get-ReadOnlyDefenderSnapshot
$passed = ($failures.Count -eq 0)

Write-GateReport -ExitCode $(if ($passed) { 0 } else { 1 }) -ReportObj ([ordered]@{
    status = if ($passed) { "PASS" } else { "FAIL" }
    timestampUtc = (Get-Date).ToUniversalTime().ToString("o")
    scopedInstallDir = $ScopedInstallDir
    browsers = $requestedBrowsers
    checksPassed = @($checks)
    failures = @($failures)
    defenderBefore = $defenderBefore
    defenderAfter = $defenderAfter
})
