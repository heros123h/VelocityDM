<#
.SYNOPSIS
    Parameterized Windows PE metadata, execution-level, packer hygiene, checksum,
    Authenticode status, and read-only Defender status audit for VelocityDM v1.0 artifacts.

.DESCRIPTION
    Audits actual built VelocityDM Windows release artifacts without elevation,
    without modifying any Windows Security/Defender settings, and without uploading
    any binary to external services.

    Exit codes:
      0 = PASS    (All required actual product artifacts exist and passed every audit)
      1 = FAIL    (One or more audited artifacts failed metadata, manifest, or packer checks)
      2 = BLOCKED (Required actual product artifacts are missing; never fabricates fake artifacts)
#>

[CmdletBinding()]
param(
    [string]$ArtifactDir,
    [string]$AppExePath,
    [string]$NmhExePath,
    [string]$InstallerExePath,
    [string]$YtDlpExePath,
    [string]$FfmpegExePath,
    [string]$ExpectedVersion,
    [string]$ExpectedProductName = "VelocityDM",
    [string]$ExpectedCopyrightContains = "MIT",
    [double]$MaxExecSectionEntropy = 7.4,
    [string]$OutputDir,
    [switch]$RequireSidecars,
    [switch]$SkipDefenderStatus,
    [switch]$RunLocalDefenderScan
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$PackerSectionNames = @(
    "upx0", "upx1", "upx2", "upx!", ".upx", ".upx0", ".upx1",
    ".aspack", ".adata", ".nsp0", ".nsp1", ".nsp2",
    ".mpress1", ".mpress2", ".packed", ".petite",
    ".themida", ".vmp0", ".vmp1", ".vmp2",
    ".enigma1", ".enigma2", "mew", ".fsg",
    ".pecompact", "pec1", "pec2", ".rlpack",
    ".y0da", ".kkrunchy", ".boom", ".shrink"
)

function Resolve-OptionalArtifactPath {
    param(
        [string]$ExplicitPath,
        [string]$SearchDir,
        [string[]]$CandidatePatterns
    )
    if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
        return $ExplicitPath
    }
    if ([string]::IsNullOrWhiteSpace($SearchDir) -or -not (Test-Path -LiteralPath $SearchDir -PathType Container)) {
        return $null
    }
    foreach ($pattern in $CandidatePatterns) {
        $found = Get-ChildItem -LiteralPath $SearchDir -Filter $pattern -File -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $found) {
            return $found.FullName
        }
    }
    return $null
}

function Get-ByteShannonEntropy {
    param([byte[]]$Data)
    if ($null -eq $Data -or $Data.Length -eq 0) {
        return 0.0
    }
    $counts = New-Object int[] 256
    # Cap interpreted PowerShell sampling to <= 262,144 evenly strided bytes so
    # large binaries (e.g. ffmpeg.exe) finish quickly without Add-Type temp DLLs.
    $maxSamples = 262144
    $step = 1
    if ($Data.Length -gt $maxSamples) {
        $step = [Math]::Max(1, [int][Math]::Floor($Data.Length / $maxSamples))
    }
    $sampled = 0
    for ($i = 0; $i -lt $Data.Length; $i += $step) {
        $counts[$Data[$i]]++
        $sampled++
    }
    $entropy = 0.0
    $len = [double]$sampled
    for ($i = 0; $i -lt 256; $i++) {
        if ($counts[$i] -gt 0) {
            $p = $counts[$i] / $len
            $entropy -= $p * ([Math]::Log($p) / [Math]::Log(2.0))
        }
    }
    return [Math]::Round($entropy, 4)
}

function Test-VersionMatch {
    param([string]$Actual, [string]$Expected)
    if ([string]::IsNullOrWhiteSpace($Actual) -or [string]::IsNullOrWhiteSpace($Expected)) {
        return $false
    }
    $normActual = ($Actual.Trim() -replace ",", "." -replace "\s+", "")
    $normExpected = ($Expected.Trim() -replace ",", "." -replace "\s+", "")
    if ($normActual -eq $normExpected) { return $true }
    if (($normExpected.Split(".").Length -eq 3) -and ($normActual -eq "$normExpected.0")) { return $true }
    return $false
}

function Parse-PeBinary {
    param([byte[]]$Bytes)

    if ($Bytes.Length -lt 64 -or ([BitConverter]::ToUInt16($Bytes, 0) -ne 0x5A4D)) {
        return @{ ValidPe = $false; Error = "Missing MZ DOS header." }
    }

    $peOffset = [BitConverter]::ToUInt32($Bytes, 0x3C)
    if (($peOffset + 24) -gt $Bytes.Length -or ([BitConverter]::ToUInt32($Bytes, $peOffset) -ne 0x00004550)) {
        return @{ ValidPe = $false; Error = "Missing PE\0\0 signature." }
    }

    $coffOffset = $peOffset + 4
    $machineCode = [BitConverter]::ToUInt16($Bytes, $coffOffset)
    $numSections = [BitConverter]::ToUInt16($Bytes, $coffOffset + 2)
    $sizeOptHeader = [BitConverter]::ToUInt16($Bytes, $coffOffset + 16)
    $optOffset = $coffOffset + 20

    if (($optOffset + $sizeOptHeader) -gt $Bytes.Length -or $sizeOptHeader -lt 96) {
        return @{ ValidPe = $false; Error = "Truncated Optional Header." }
    }

    $magic = [BitConverter]::ToUInt16($Bytes, $optOffset)
    if ($magic -eq 0x010B) {
        $numDataDirs = [BitConverter]::ToUInt32($Bytes, $optOffset + 92)
        $dataDirOffset = $optOffset + 96
    } elseif ($magic -eq 0x020B) {
        $numDataDirs = [BitConverter]::ToUInt32($Bytes, $optOffset + 108)
        $dataDirOffset = $optOffset + 112
    } else {
        return @{ ValidPe = $false; Error = ("Unsupported PE magic 0x{0:X4}" -f $magic) }
    }

    $sectionTableOffset = $optOffset + $sizeOptHeader
    if (($sectionTableOffset + ($numSections * 40)) -gt $Bytes.Length) {
        return @{ ValidPe = $false; Error = "Truncated PE Section Table." }
    }

    $sections = New-Object System.Collections.ArrayList
    for ($i = 0; $i -lt $numSections; $i++) {
        $off = $sectionTableOffset + ($i * 40)
        $nameBytes = New-Object byte[] 8
        [Array]::Copy($Bytes, $off, $nameBytes, 0, 8)
        $secName = ([System.Text.Encoding]::ASCII.GetString($nameBytes)).TrimEnd([char]0).Trim()
        $virtSize = [BitConverter]::ToUInt32($Bytes, $off + 8)
        $virtAddr = [BitConverter]::ToUInt32($Bytes, $off + 12)
        $rawSize = [BitConverter]::ToUInt32($Bytes, $off + 16)
        $rawPtr = [BitConverter]::ToUInt32($Bytes, $off + 20)
        $chars = [BitConverter]::ToUInt32($Bytes, $off + 36)

        $entropy = 0.0
        if ($rawSize -gt 0 -and $rawPtr -lt $Bytes.Length) {
            $copyLen = [Math]::Min([int]$rawSize, $Bytes.Length - [int]$rawPtr)
            $slice = New-Object byte[] $copyLen
            [Array]::Copy($Bytes, [int]$rawPtr, $slice, 0, $copyLen)
            $entropy = Get-ByteShannonEntropy -Data $slice
        }

        [void]$sections.Add([ordered]@{
            name = $secName
            virtualSize = $virtSize
            virtualAddress = $virtAddr
            sizeOfRawData = $rawSize
            pointerToRawData = $rawPtr
            characteristics = ("0x{0:X8}" -f $chars)
            isExecutable = (($chars -band 0x20000000) -ne 0)
            isWritable = (($chars -band 0x80000000) -ne 0)
            entropy = $entropy
        })
    }

    # Fast chunked scan for raw UPX! signature without allocating full binary string
    $hasUpxMagic = $false
    $latin1 = [System.Text.Encoding]::GetEncoding(28591)
    $chunkSize = 1048576
    $offset = 0
    while ($offset -lt $Bytes.Length) {
        $len = [Math]::Min($chunkSize, $Bytes.Length - $offset)
        $chunkStr = $latin1.GetString($Bytes, $offset, $len)
        if ($chunkStr.IndexOf("UPX!", [System.StringComparison]::Ordinal) -ge 0) {
            $hasUpxMagic = $true
            break
        }
        if (($offset + $len) -ge $Bytes.Length) { break }
        $offset += ($chunkSize - 3)
    }

    # Extract RT_MANIFEST (type 24) from .rsrc directory tree
    $manifests = New-Object System.Collections.ArrayList
    $rvaToOffset = {
        param([uint32]$Rva)
        foreach ($sec in $sections) {
            $span = [Math]::Max([uint32]$sec.virtualSize, [uint32]$sec.sizeOfRawData)
            if ($Rva -ge [uint32]$sec.virtualAddress -and $Rva -lt ([uint32]$sec.virtualAddress + $span)) {
                $fo = [uint32]$sec.pointerToRawData + ($Rva - [uint32]$sec.virtualAddress)
                if ($fo -lt $Bytes.Length) {
                    return [int]$fo
                }
            }
        }
        return -1
    }

    if ($numDataDirs -gt 2 -and ($dataDirOffset + 24) -le ($optOffset + $sizeOptHeader)) {
        $rsrcRva = [BitConverter]::ToUInt32($Bytes, $dataDirOffset + 16)
        $rsrcSize = [BitConverter]::ToUInt32($Bytes, $dataDirOffset + 20)
        if ($rsrcRva -gt 0 -and $rsrcSize -gt 0) {
            $rsrcRoot = & $rvaToOffset $rsrcRva
            if ($rsrcRoot -ge 0) {
                $walkDir = $null
                $walkDir = {
                    param([int]$DirOff, [int]$Depth, [int]$RootType)
                    if ($Depth -gt 4 -or ($DirOff + 16) -gt $Bytes.Length) { return }
                    $named = [BitConverter]::ToUInt16($Bytes, $DirOff + 12)
                    $ids = [BitConverter]::ToUInt16($Bytes, $DirOff + 14)
                    $total = $named + $ids
                    $entryOff = $DirOff + 16
                    for ($k = 0; $k -lt $total; $k++) {
                        if (($entryOff + 8) -gt $Bytes.Length) { break }
                        $nameOrId = [BitConverter]::ToUInt32($Bytes, $entryOff)
                        $dataOrSub = [BitConverter]::ToUInt32($Bytes, $entryOff + 4)
                        $entryOff += 8

                        $isNamed = (($nameOrId -band 0x80000000) -ne 0)
                        $nextType = if ($Depth -eq 0) { if ($isNamed) { -1 } else { [int]$nameOrId } } else { $RootType }
                        if ($Depth -eq 0 -and $nextType -ne 24) { continue }

                        if (($dataOrSub -band 0x80000000) -ne 0) {
                            $subOff = $rsrcRoot + [int]($dataOrSub -band 0x7FFFFFFF)
                            & $walkDir $subOff ($Depth + 1) $nextType
                        } else {
                            $dataEntryOff = $rsrcRoot + [int]$dataOrSub
                            if (($dataEntryOff + 16) -le $Bytes.Length) {
                                $dRva = [BitConverter]::ToUInt32($Bytes, $dataEntryOff)
                                $dSize = [BitConverter]::ToUInt32($Bytes, $dataEntryOff + 4)
                                $dFileOff = & $rvaToOffset $dRva
                                if ($dFileOff -ge 0 -and $dSize -gt 0 -and ($dFileOff + $dSize) -le $Bytes.Length) {
                                    $rawManifest = [System.Text.Encoding]::UTF8.GetString($Bytes, $dFileOff, [int]$dSize)
                                    [void]$manifests.Add($rawManifest.TrimStart([char]0xFEFF).TrimEnd([char]0))
                                }
                            }
                        }
                    }
                }
                & $walkDir $rsrcRoot 0 -1
            }
        }
    }

    $machineName = switch ($machineCode) {
        0x014C { "x86" }
        0x8664 { "x64" }
        0xAA64 { "arm64" }
        default { ("0x{0:X4}" -f $machineCode) }
    }

    return @{
        ValidPe = $true
        Machine = $machineName
        Sections = @($sections)
        HasUpxSignature = $hasUpxMagic
        Manifests = @($manifests)
    }
}

function Audit-SinglePeArtifact {
    param(
        [string]$FilePath,
        [string]$Role,
        [bool]$EnforceProductMetadata,
        [string]$ExpectedOrigName
    )

    $resolved = (Resolve-Path -LiteralPath $FilePath).Path
    $fileInfo = Get-Item -LiteralPath $resolved
    $sha256 = (Get-FileHash -LiteralPath $resolved -Algorithm SHA256).Hash.ToLowerInvariant()
    $bytes = [System.IO.File]::ReadAllBytes($resolved)
    $pe = Parse-PeBinary -Bytes $bytes
    $fvi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($resolved)
    $sig = Get-AuthenticodeSignature -LiteralPath $resolved

    $failures = New-Object System.Collections.ArrayList

    if (-not $pe.ValidPe) {
        [void]$failures.Add("Invalid PE header: $($pe.Error)")
    } else {
        if ($pe.HasUpxSignature) {
            [void]$failures.Add("Detected raw UPX! packer signature inside binary.")
        }
        foreach ($sec in $pe.Sections) {
            $lower = $sec.name.ToLowerInvariant()
            if ($PackerSectionNames -contains $lower) {
                [void]$failures.Add("Detected packed/protector section name '$($sec.name)'.")
            }
            if ($sec.isExecutable -and $sec.isWritable) {
                [void]$failures.Add("Detected RWX writable+executable section '$($sec.name)'.")
            }
            if ($sec.isExecutable -and $sec.sizeOfRawData -eq 0 -and $sec.virtualSize -gt 0) {
                [void]$failures.Add("Detected zero-raw-size executable section '$($sec.name)'.")
            }
            if ($sec.isExecutable -and $sec.sizeOfRawData -ge 512 -and $sec.entropy -ge $MaxExecSectionEntropy) {
                [void]$failures.Add("Detected high-entropy executable section '$($sec.name)' (entropy=$($sec.entropy) >= $MaxExecSectionEntropy).")
            }
        }

        # Manifest execution level verification (asInvoker required)
        if ($pe.Manifests.Count -eq 0) {
            if ($EnforceProductMetadata) {
                [void]$failures.Add("Missing embedded RT_MANIFEST resource; cannot verify requestedExecutionLevel=asInvoker.")
            }
        } else {
            $foundLevels = New-Object System.Collections.ArrayList
            foreach ($xmlText in $pe.Manifests) {
                $matches = [regex]::Matches($xmlText, '<(?:[A-Za-z0-9_.-]+:)?requestedExecutionLevel\b([^>]*)/?>', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
                foreach ($m in $matches) {
                    $attrs = $m.Groups[1].Value
                    $lvlMatch = [regex]::Match($attrs, '\blevel\s*=\s*(?:"([^"]*)"|''([^'']*)'')', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
                    $uiMatch = [regex]::Match($attrs, '\buiAccess\s*=\s*(?:"([^"]*)"|''([^'']*)'')', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
                    $lvl = if ($lvlMatch.Success) { if ($lvlMatch.Groups[1].Success) { $lvlMatch.Groups[1].Value } else { $lvlMatch.Groups[2].Value } } else { "" }
                    $ui = if ($uiMatch.Success) { if ($uiMatch.Groups[1].Success) { $uiMatch.Groups[1].Value } else { $uiMatch.Groups[2].Value } } else { "" }
                    [void]$foundLevels.Add($lvl)
                    if ($lvl -ne "asInvoker") {
                        [void]$failures.Add("Unexpected requestedExecutionLevel='$lvl' (required: 'asInvoker').")
                    }
                    if ($ui.ToLowerInvariant() -eq "true") {
                        [void]$failures.Add("Forbidden manifest attribute uiAccess='true'.")
                    }
                }
            }
            if ($foundLevels.Count -eq 0) {
                [void]$failures.Add("Embedded RT_MANIFEST does not declare <requestedExecutionLevel>.")
            }
        }
    }

    # VersionInfo verification
    if ($EnforceProductMetadata) {
        if ([string]::IsNullOrWhiteSpace($fvi.ProductName)) {
            [void]$failures.Add("Missing VersionInfo ProductName.")
        } elseif ($fvi.ProductName.Trim() -ne $ExpectedProductName) {
            [void]$failures.Add("Unexpected VersionInfo ProductName='$($fvi.ProductName)' (expected '$ExpectedProductName').")
        }

        if ([string]::IsNullOrWhiteSpace($fvi.FileDescription)) {
            [void]$failures.Add("Missing VersionInfo FileDescription.")
        }

        if ([string]::IsNullOrWhiteSpace($fvi.LegalCopyright)) {
            [void]$failures.Add("Missing VersionInfo LegalCopyright.")
        } elseif (-not [string]::IsNullOrWhiteSpace($ExpectedCopyrightContains) -and ($fvi.LegalCopyright.IndexOf($ExpectedCopyrightContains, [System.StringComparison]::OrdinalIgnoreCase) -lt 0)) {
            [void]$failures.Add("Unexpected VersionInfo LegalCopyright='$($fvi.LegalCopyright)' (expected to contain '$ExpectedCopyrightContains').")
        }

        if ([string]::IsNullOrWhiteSpace($fvi.FileVersion) -or $fvi.FileVersion.Trim() -eq "0.0.0.0") {
            [void]$failures.Add("Missing or zero VersionInfo FileVersion.")
        }
        if ([string]::IsNullOrWhiteSpace($fvi.ProductVersion) -or $fvi.ProductVersion.Trim() -eq "0.0.0.0") {
            [void]$failures.Add("Missing or zero VersionInfo ProductVersion.")
        }

        if ([string]::IsNullOrWhiteSpace($fvi.OriginalFilename)) {
            [void]$failures.Add("Missing VersionInfo OriginalFilename.")
        } elseif (-not [string]::IsNullOrWhiteSpace($ExpectedOrigName) -and ($fvi.OriginalFilename.Trim().ToLowerInvariant() -ne $ExpectedOrigName.Trim().ToLowerInvariant())) {
            [void]$failures.Add("Unexpected VersionInfo OriginalFilename='$($fvi.OriginalFilename)' (expected '$ExpectedOrigName').")
        }

        if (-not [string]::IsNullOrWhiteSpace($ExpectedVersion)) {
            if (-not (Test-VersionMatch -Actual $fvi.FileVersion -Expected $ExpectedVersion)) {
                [void]$failures.Add("Unexpected VersionInfo FileVersion='$($fvi.FileVersion)' (expected '$ExpectedVersion').")
            }
            if (-not (Test-VersionMatch -Actual $fvi.ProductVersion -Expected $ExpectedVersion)) {
                [void]$failures.Add("Unexpected VersionInfo ProductVersion='$($fvi.ProductVersion)' (expected '$ExpectedVersion').")
            }
        }
    }

    $sigStatus = if ($null -ne $sig) { [string]$sig.Status } else { "Unknown" }
    $signerSubject = if ($null -ne $sig -and $null -ne $sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { $null }

    return [ordered]@{
        artifactName = $fileInfo.Name
        role = $Role
        filePath = $resolved
        sizeBytes = $fileInfo.Length
        sha256 = $sha256
        machine = if ($pe.ValidPe) { $pe.Machine } else { $null }
        passed = ($failures.Count -eq 0)
        failures = @($failures)
        versionInfo = [ordered]@{
            productName = $fvi.ProductName
            fileDescription = $fvi.FileDescription
            legalCopyright = $fvi.LegalCopyright
            fileVersion = $fvi.FileVersion
            productVersion = $fvi.ProductVersion
            originalFilename = $fvi.OriginalFilename
            companyName = $fvi.CompanyName
        }
        authenticode = [ordered]@{
            status = $sigStatus
            isTrustedSigned = ($sigStatus -eq "Valid")
            signerSubject = $signerSubject
            timestampSigner = if ($null -ne $sig -and $null -ne $sig.TimeStamperCertificate) { $sig.TimeStamperCertificate.Subject } else { $null }
        }
        sections = if ($pe.ValidPe) { $pe.Sections } else { @() }
    }
}

function Get-ReadOnlyDefenderStatus {
    param(
        [string[]]$ScanPaths,
        [bool]$DoLocalScan
    )
    $result = [ordered]@{
        mode = "read-only-no-uploads"
        securitySettingsModified = $false
        uploadsPerformed = $false
        computerStatus = $null
        localCustomScan = $null
        error = $null
    }

    try {
        if (Get-Command Get-MpComputerStatus -ErrorAction SilentlyContinue) {
            $mp = Get-MpComputerStatus
            $result.computerStatus = [ordered]@{
                amServiceEnabled = $mp.AMServiceEnabled
                antivirusEnabled = $mp.AntivirusEnabled
                realTimeProtectionEnabled = $mp.RealTimeProtectionEnabled
                behaviorMonitorEnabled = $mp.BehaviorMonitorEnabled
                antivirusSignatureVersion = $mp.AntivirusSignatureVersion
                antivirusSignatureLastUpdated = if ($null -ne $mp.AntivirusSignatureLastUpdated) { $mp.AntivirusSignatureLastUpdated.ToString("o") } else { $null }
                nisEnabled = $mp.NISEnabled
            }
        } else {
            $result.error = "Get-MpComputerStatus cmdlet not available on this host."
        }
    } catch {
        $result.error = "Read-only Defender query restricted or unavailable: $($_.Exception.Message)"
    }

    if ($DoLocalScan -and $ScanPaths.Count -gt 0) {
        $scanResults = New-Object System.Collections.ArrayList
        foreach ($scanTarget in $ScanPaths) {
            if (Get-Command Start-MpScan -ErrorAction SilentlyContinue) {
                try {
                    Start-MpScan -ScanType CustomScan -ScanPath $scanTarget
                    [void]$scanResults.Add([ordered]@{ path = $scanTarget; status = "completed_no_error" })
                } catch {
                    [void]$scanResults.Add([ordered]@{ path = $scanTarget; status = "error"; message = $_.Exception.Message })
                }
            } else {
                [void]$scanResults.Add([ordered]@{ path = $scanTarget; status = "unavailable" })
            }
        }
        $result.localCustomScan = @($scanResults)
    }

    return $result
}

# Resolve candidate product paths
$resolvedApp = Resolve-OptionalArtifactPath -ExplicitPath $AppExePath -SearchDir $ArtifactDir -CandidatePatterns @("VelocityDM.exe", "velocitydm.exe")
$resolvedNmh = Resolve-OptionalArtifactPath -ExplicitPath $NmhExePath -SearchDir $ArtifactDir -CandidatePatterns @("velocity-nmh.exe")
$resolvedInstaller = Resolve-OptionalArtifactPath -ExplicitPath $InstallerExePath -SearchDir $ArtifactDir -CandidatePatterns @("*setup*.exe", "*installer*.exe")
$resolvedYtDlp = Resolve-OptionalArtifactPath -ExplicitPath $YtDlpExePath -SearchDir $ArtifactDir -CandidatePatterns @("yt-dlp.exe", "yt-dlp-*.exe")
$resolvedFfmpeg = Resolve-OptionalArtifactPath -ExplicitPath $FfmpegExePath -SearchDir $ArtifactDir -CandidatePatterns @("ffmpeg.exe", "ffmpeg-*.exe")

$missingPrerequisites = New-Object System.Collections.ArrayList
if ([string]::IsNullOrWhiteSpace($resolvedApp) -or -not (Test-Path -LiteralPath $resolvedApp -PathType Leaf)) {
    [void]$missingPrerequisites.Add("Missing actual product binary: VelocityDM.exe (pass -AppExePath or -ArtifactDir)")
}
if ([string]::IsNullOrWhiteSpace($resolvedNmh) -or -not (Test-Path -LiteralPath $resolvedNmh -PathType Leaf)) {
    [void]$missingPrerequisites.Add("Missing actual Native Messaging Host binary: velocity-nmh.exe (pass -NmhExePath or -ArtifactDir)")
}
if ([string]::IsNullOrWhiteSpace($resolvedInstaller) -or -not (Test-Path -LiteralPath $resolvedInstaller -PathType Leaf)) {
    [void]$missingPrerequisites.Add("Missing actual per-user NSIS installer binary (pass -InstallerExePath or -ArtifactDir)")
}
if ($RequireSidecars) {
    if ([string]::IsNullOrWhiteSpace($resolvedYtDlp) -or -not (Test-Path -LiteralPath $resolvedYtDlp -PathType Leaf)) {
        [void]$missingPrerequisites.Add("Missing Core-supplied sidecar: yt-dlp.exe (pass -YtDlpExePath)")
    }
    if ([string]::IsNullOrWhiteSpace($resolvedFfmpeg) -or -not (Test-Path -LiteralPath $resolvedFfmpeg -PathType Leaf)) {
        [void]$missingPrerequisites.Add("Missing Core-supplied sidecar: ffmpeg.exe (pass -FfmpegExePath)")
    }
}

$defenderInfo = if ($SkipDefenderStatus) {
    [ordered]@{ mode = "skipped_by_flag"; securitySettingsModified = $false; uploadsPerformed = $false }
} else {
    Get-ReadOnlyDefenderStatus -ScanPaths @() -DoLocalScan:$false
}

if ($missingPrerequisites.Count -gt 0) {
    $blockedReport = [ordered]@{
        status = "BLOCKED"
        timestampUtc = (Get-Date).ToUniversalTime().ToString("o")
        missingPrerequisites = @($missingPrerequisites)
        defender = $defenderInfo
        artifacts = @()
    }
    $json = $blockedReport | ConvertTo-Json -Depth 8
    if (-not [string]::IsNullOrWhiteSpace($OutputDir)) {
        New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $OutputDir "artifact-audit-report.json"), $json, [System.Text.UTF8Encoding]::new($false))
    }
    Write-Output $json
    exit 2
}

$auditTargets = @(
    @{ Path = $resolvedApp; Role = "app"; ProductMeta = $true; OrigName = "VelocityDM.exe" },
    @{ Path = $resolvedNmh; Role = "nmh"; ProductMeta = $true; OrigName = "velocity-nmh.exe" },
    @{ Path = $resolvedInstaller; Role = "installer"; ProductMeta = $true; OrigName = $null }
)

if (-not [string]::IsNullOrWhiteSpace($resolvedYtDlp) -and (Test-Path -LiteralPath $resolvedYtDlp -PathType Leaf)) {
    $auditTargets += @{ Path = $resolvedYtDlp; Role = "sidecar-ytdlp"; ProductMeta = $false; OrigName = $null }
}
if (-not [string]::IsNullOrWhiteSpace($resolvedFfmpeg) -and (Test-Path -LiteralPath $resolvedFfmpeg -PathType Leaf)) {
    $auditTargets += @{ Path = $resolvedFfmpeg; Role = "sidecar-ffmpeg"; ProductMeta = $false; OrigName = $null }
}

$auditedResults = New-Object System.Collections.ArrayList
$checksumLines = New-Object System.Collections.ArrayList
$allPassed = $true
$scanTargets = New-Object System.Collections.ArrayList

foreach ($t in $auditTargets) {
    $res = Audit-SinglePeArtifact -FilePath $t.Path -Role $t.Role -EnforceProductMetadata:$t.ProductMeta -ExpectedOrigName $t.OrigName
    [void]$auditedResults.Add($res)
    [void]$checksumLines.Add("$($res.sha256) *$($res.artifactName)")
    [void]$scanTargets.Add($res.filePath)
    if (-not $res.passed) {
        $allPassed = $false
    }
}

if (-not $SkipDefenderStatus -and $RunLocalDefenderScan) {
    $defenderInfo = Get-ReadOnlyDefenderStatus -ScanPaths @($scanTargets) -DoLocalScan:$true
}

$finalStatus = if ($allPassed) { "PASS" } else { "FAIL" }
$report = [ordered]@{
    status = $finalStatus
    timestampUtc = (Get-Date).ToUniversalTime().ToString("o")
    expectedVersion = $ExpectedVersion
    expectedProductName = $ExpectedProductName
    defender = $defenderInfo
    artifacts = @($auditedResults)
}

$reportJson = $report | ConvertTo-Json -Depth 10
if (-not [string]::IsNullOrWhiteSpace($OutputDir)) {
    New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    [System.IO.File]::WriteAllText((Join-Path $OutputDir "artifact-audit-report.json"), $reportJson, $utf8NoBom)
    [System.IO.File]::WriteAllText((Join-Path $OutputDir "SHA256SUMS.txt"), (($checksumLines -join "`n") + "`n"), $utf8NoBom)
}

Write-Output $reportJson
if ($allPassed) { exit 0 } else { exit 1 }
