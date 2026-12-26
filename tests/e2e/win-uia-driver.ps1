<#
.SYNOPSIS
    Real Windows UI Automation (UIA) driver for VelocityDM shipping Fluent app.

.DESCRIPTION
    Drives ONLY the real shipping VelocityDM.exe main window belonging to the
    exact started ProcessId (-TargetPid) using .NET UIAutomationClient on
    Windows PowerShell 5.1. Never modifies registry keys, personal profiles,
    databases, or unrelated processes.

    Production AddDownloadWindow flow:
      - Modal URL input: `Download address (URL)` / `Địa chỉ tải xuống (URL)` (ControlType.Edit)
      - Probe button: `Check link` / `Kiểm tra liên kết` (ControlType.Button)
      - HTML <select>: `When added` / `Khi thêm` -> `Start now` / `Tải ngay` (ControlType.ComboBox, no default)
      - HTML <select>: `Connections` / `Số kết nối` -> `8` (ControlType.ComboBox)
      - Read-only metadata: `Save to` / `Lưu vào` (<dt>/<dd> text, never edited)
      - Modal submit button: `Add to download list` / `Thêm vào danh sách tải` (ControlType.Button)

    On ANY selector lookup failure, captures structured, sanitized UIA control
    tree evidence (bounded depth/count, zero secrets) and optional window
    screenshot before exiting with code 1 (FAIL).

    Exit codes:
      0 = OK
      1 = FAIL (selector not found, assertion failed, or action failed, with sanitized UIA evidence)
      2 = BLOCKED (non-interactive desktop session, UIA unavailable, unapproved Save to path, or pre-existing target file)
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("preflight", "wait-window", "dump-tree", "add-download", "open-media-url", "confirm-add-dialog", "read-status", "resume-download", "watch-add-dialog", "select-quality-and-start", "stop-pid")]
    [string]$Action,

    [int]$TargetPid = 0,
    [string]$SelectorsJsonPath,
    [string]$Url,
    [string]$SaveDir,
    [string]$AllowedSaveDirs = "",
    [string]$ExpectedFileName = "",
    [string]$ConnectionsValue = "8",
    [string]$QualityAction = "1080p_mp4",
    [int]$TimeoutMs = 20000,
    [int]$PollIntervalMs = 10,
    [string]$EvidenceDir,
    [string]$EvidenceTag = "uia"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Write-JsonExit {
    param([System.Collections.IDictionary]$Payload, [int]$ExitCode)
    $json = $Payload | ConvertTo-Json -Depth 10
    Write-Output $json
    exit $ExitCode
}

function Get-UtcEpochMs {
    return [long][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}

# Load Windows UI Automation & Forms assemblies (PowerShell 5.1 compatible)
try {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
} catch {
    Write-JsonExit -ExitCode 2 -Payload ([ordered]@{
        ok = $false
        status = "BLOCKED"
        action = $Action
        reason = "Windows UI Automation assemblies could not be loaded: $($_.Exception.Message)"
    })
}

# Win32 SendInput mouse click helper for WebView2 controls that do not implement InvokePattern
$Win32HelperCode = @"
using System;
using System.Runtime.InteropServices;

public static class VelocityUiaNative {
    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);

    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;

    public static void ScrollWheelAt(int X, int Y, int wheelDelta) {
        SetCursorPos(X, Y);
        mouse_event(MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)wheelDelta), UIntPtr.Zero);
    }
}
"@

if (-not ([System.Management.Automation.PSTypeName]"VelocityUiaNative").Type) {
    Add-Type -TypeDefinition $Win32HelperCode -Language CSharp
}

function Get-DefaultSelectors {
    return @{
        windowTitlePatterns = @("VelocityDM")
        addButton = @("Add download", "Add", "New download", "Thêm tải xuống", "Thêm", "Tải mới")
        urlInput = @("Download address (URL)", "Địa chỉ tải xuống (URL)")
        checkLinkButton = @("Check link", "Kiểm tra liên kết", "Kiểm tra link")
        whenAddedSelect = @("When added", "Khi thêm")
        whenAddedStartOption = @("Start now", "Tải ngay")
        connectionsSelect = @("Connections", "Số kết nối")
        connectionsOption8 = @("8")
        modalSubmitButton = @("Add to download list", "Thêm vào danh sách tải")
        modalSubmitAcceptedStatus = @("Added to the download list. Follow its progress there.", "Đã thêm vào danh sách tải xuống. Theo dõi tiến trình ở đó.")
        modalSubmitFailedStatus = @("Couldn$([char]0x2019)t add this download. Try again.", "Couldn't add this download. Try again.", "Không thêm được tải xuống này. Hãy thử lại.")
        modalSubmitSubmittingStatus = @("Adding download$([char]0x2026)", "Adding download...", "Đang thêm tải xuống$([char]0x2026)", "Đang thêm tải xuống...")
        modalCancelButton = @("Cancel", "Hủy")
        downloadNowButton = @("Add to download list", "Thêm vào danh sách tải", "Download now", "Start download", "Bắt đầu tải")
        excludedModalSubmitLabels = @("Add", "Add download", "New download", "Thêm", "Thêm tải xuống", "Tải mới")
        saveToMetadataLabel = @("Save to", "Lưu vào")
        pauseButton = @("Pause", "Tạm dừng")
        resumeButton = @("Resume", "Tiếp tục", "Tải tiếp")
        addDialogTitleOrMarker = @("Download address (URL)", "Địa chỉ tải xuống (URL)", "Add to download list", "Thêm vào danh sách tải", "Check link", "Kiểm tra liên kết", "When added", "Khi thêm", "Download now")
        quality1080pMp4 = @("1080p MP4", "1080p60 MP4", "1080p", "1920x1080", "MP4 1080p", "Full HD 1080p")
        qualityMp3 = @("MP3", "MP3 320kbps", "MP3 Audio", "Audio Only (MP3)", "Audio Only", "Âm thanh MP3", "Chỉ âm thanh")
        segmentIndicator = @("Segment", "Segments", "Connections", "Phân đoạn", "Kết nối", "Chunk")
        progressIndicator = @("%", "Downloading", "Paused", "Completed", "Đang tải", "Tạm dừng", "Hoàn tất", "Hoàn thành")
        saveDirInput = @("Save to", "Save folder", "Download folder", "Save directory", "Lưu vào", "Thư mục lưu")
        fileNameField = @("File name", "Filename", "Name", "Tên tệp", "Tên file")
        fileSizeField = @("Size", "File size", "Total size", "Dung lượng", "Kích thước")
    }
}

function Load-Selectors {
    $sel = Get-DefaultSelectors
    if (-not [string]::IsNullOrWhiteSpace($SelectorsJsonPath) -and (Test-Path -LiteralPath $SelectorsJsonPath -PathType Leaf)) {
        $raw = Get-Content -LiteralPath $SelectorsJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($prop in $raw.PSObject.Properties) {
            if ($sel.ContainsKey($prop.Name)) {
                $sel[$prop.Name] = @($prop.Value)
            }
        }
    }
    return $sel
}

function Sanitize-EvidenceText {
    param(
        [string]$Text,
        [int]$MaxLength = 240
    )
    if ([string]::IsNullOrEmpty($Text)) { return "" }
    $s = $Text
    $s = [regex]::Replace($s, '(?i)(https?://)([^:@/\s]+):([^@/\s]+)@', '$1[REDACTED]@')
    $s = [regex]::Replace($s, '(?i)\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/=]+', '$1 [REDACTED]')
    $s = [regex]::Replace($s, '(?i)\b(cookie|set-cookie|authorization|token|access_token|refresh_token|password|passwd|secret|api_key|apikey|session|sid)\s*([=:])\s*[^\s&;,"''}]+', '$1$2[REDACTED]')
    $s = [regex]::Replace($s, '[\x00-\x1F\x7F]', ' ')
    $s = $s.Trim()
    if ($s.Length -gt $MaxLength) {
        return ($s.Substring(0, $MaxLength) + "...")
    }
    return $s
}

function Get-NormalizedLabel {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return "" }
    return ([regex]::Replace($Text.Trim(), '\s+', ' '))
}

function Test-ExactLabelMatch {
    param(
        [string]$Candidate,
        [string[]]$AllowedLabels
    )
    $norm = Get-NormalizedLabel -Text $Candidate
    if ([string]::IsNullOrEmpty($norm)) { return $false }
    foreach ($lbl in @($AllowedLabels)) {
        $normLbl = Get-NormalizedLabel -Text ([string]$lbl)
        if ([string]::IsNullOrEmpty($normLbl)) { continue }
        if ($norm.Equals($normLbl, [System.StringComparison]::OrdinalIgnoreCase)) {
            return $true
        }
    }
    return $false
}

function Test-OptionLabelMatch {
    param(
        [string]$Candidate,
        [string[]]$AllowedLabels,
        [string]$ExactIntegerValue = ""
    )
    if (Test-ExactLabelMatch -Candidate $Candidate -AllowedLabels $AllowedLabels) {
        return $true
    }
    # Quality options append localized audio-only and estimated-size annotations.
    # Strip only those known display annotations; the complete format identity still must match.
    $allowedMedia = @($AllowedLabels | Where-Object { $_ -match '^(?:1080p(?:60)? MP4 \(Video \+ Audio\)|MP3 \(Audio only\))$' })
    if ($allowedMedia.Count -gt 0 -and $Candidate) {
        $parts = @($Candidate -split '\s*\u00B7\s*')
        if ($parts.Count -gt 1 -and (Test-ExactLabelMatch -Candidate $parts[0] -AllowedLabels $allowedMedia)) {
            $other = @($parts[1..($parts.Count-1)] | Where-Object { $_ -notmatch '^(?:audio only|chỉ âm thanh|(?:about|khoảng) [0-9][0-9.,\s]*(?:B|byte|KB|KiB|MB|MiB|GB|GiB))$' })
            if ($other.Count -eq 0) { return $true }
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($ExactIntegerValue)) {
        $norm = Get-NormalizedLabel -Text $Candidate
        if ([string]::IsNullOrEmpty($norm)) { return $false }
        $escapedNum = [regex]::Escape($ExactIntegerValue.Trim())
        $pattern = '^' + $escapedNum + '(?:\s+(?:connections?|kết nối|luồng|threads?)|\s*\([^\)]*\))?$'
        if ([regex]::IsMatch($norm, $pattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)) {
            return $true
        }
    }
    return $false
}

function Test-ElementInControlTypes {
    param(
        [string]$ControlTypeName,
        [string[]]$RequiredControlTypes
    )
    if ($null -eq $RequiredControlTypes -or @($RequiredControlTypes).Count -eq 0) {
        return $true
    }
    foreach ($rct in @($RequiredControlTypes)) {
        if ($ControlTypeName -ieq [string]$rct) {
            return $true
        }
    }
    return $false
}

function Get-ElementRuntimeIdKey {
    param([System.Windows.Automation.AutomationElement]$Element)
    if ($null -eq $Element) { return "" }
    try {
        $rid = $Element.GetRuntimeId()
        if ($null -ne $rid -and $rid.Length -gt 0) {
            return ($rid -join '.')
        }
    } catch {}
    return ""
}

function Escape-SendKeysText {
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return "" }
    $sb = New-Object System.Text.StringBuilder
    foreach ($ch in $Text.ToCharArray()) {
        switch ($ch) {
            '+' { [void]$sb.Append('{+}') }
            '^' { [void]$sb.Append('{^}') }
            '%' { [void]$sb.Append('{%}') }
            '~' { [void]$sb.Append('{~}') }
            '(' { [void]$sb.Append('{(}') }
            ')' { [void]$sb.Append('{)}') }
            '{' { [void]$sb.Append('{{}') }
            '}' { [void]$sb.Append('{}}') }
            '[' { [void]$sb.Append('{[}') }
            ']' { [void]$sb.Append('{]}') }
            default { [void]$sb.Append($ch) }
        }
    }
    return $sb.ToString()
}

function Bring-WindowToForeground {
    param([System.Windows.Automation.AutomationElement]$WindowElement)
    if ($null -eq $WindowElement) { return }
    try {
        $hwnd = [IntPtr]$WindowElement.Current.NativeWindowHandle
        if ($hwnd -ne [IntPtr]::Zero) {
            [void][VelocityUiaNative]::ShowWindow($hwnd, 9)
            [void][VelocityUiaNative]::SetForegroundWindow($hwnd)
        }
    } catch {}
}

function Click-ElementCenter {
    param([System.Windows.Automation.AutomationElement]$Element)
    $rect = $Element.Current.BoundingRectangle
    if ($rect.IsEmpty -or $rect.Width -le 0 -or $rect.Height -le 0) {
        throw "Element has no clickable BoundingRectangle."
    }
    $cx = [int]($rect.X + ($rect.Width / 2.0))
    $cy = [int]($rect.Y + ($rect.Height / 2.0))
    [void][VelocityUiaNative]::SetCursorPos($cx, $cy)
    Start-Sleep -Milliseconds 40
    [VelocityUiaNative]::mouse_event([VelocityUiaNative]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 30
    [VelocityUiaNative]::mouse_event([VelocityUiaNative]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
    return "MouseClick($cx,$cy)"
}

function Get-ChildProcessIds {
    param([int]$RootPid)
    $pids = New-Object System.Collections.Generic.HashSet[int]
    if ($RootPid -le 0) { return $pids }
    [void]$pids.Add($RootPid)
    try {
        $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
        if ($null -ne $procs) {
            $changed = $true
            while ($changed) {
                $changed = $false
                foreach ($p in $procs) {
                    if ($pids.Contains([int]$p.ParentProcessId) -and (-not $pids.Contains([int]$p.ProcessId))) {
                        [void]$pids.Add([int]$p.ProcessId)
                        $changed = $true
                    }
                }
            }
        }
    } catch {
        # Fallback to root PID only
    }
    return $pids
}

function Find-TargetAppWindow {
    param(
        [int]$PidFilter,
        [string[]]$TitlePatterns
    )
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    if ($null -eq $root) { return $null }

    $pidSet = Get-ChildProcessIds -RootPid $PidFilter
    $winCondition = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Window
    )
    $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCondition)
    for ($i = 0; $i -lt $windows.Count; $i++) {
        $w = $windows.Item($i)
        try {
            $wPid = $w.Current.ProcessId
            if ($PidFilter -gt 0 -and (-not $pidSet.Contains($wPid))) {
                continue
            }
            $wName = [string]$w.Current.Name
            $rect = $w.Current.BoundingRectangle
            if ($rect.IsEmpty -or $rect.Width -le 0 -or $rect.Height -le 0) {
                continue
            }
            $titleOk = $false
            if ($null -eq $TitlePatterns -or @($TitlePatterns).Count -eq 0) {
                $titleOk = $true
            } else {
                foreach ($pat in @($TitlePatterns)) {
                    if ($wName.IndexOf($pat, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                        $titleOk = $true
                        break
                    }
                }
            }
            if ($titleOk -or $PidFilter -gt 0) {
                return $w
            }
        } catch {
            continue
        }
    }
    return $null
}

function Get-ElementTextValue {
    param([System.Windows.Automation.AutomationElement]$Element)
    $val = ""
    try {
        $vpObj = $null
        if ($Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vpObj)) {
            $val = [string]$vpObj.Current.Value
        }
    } catch {
        $val = ""
    }
    return $val
}

function Get-UiaComboBoxSelectedText {
    param([System.Windows.Automation.AutomationElement]$ComboBox)
    if ($null -eq $ComboBox) { return "" }

    try {
        $vpObj = $null
        if ($ComboBox.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vpObj)) {
            $v = Get-NormalizedLabel -Text ([string]$vpObj.Current.Value)
            if (-not [string]::IsNullOrEmpty($v)) { return $v }
        }
    } catch {}

    try {
        $spObj = $null
        if ($ComboBox.TryGetCurrentPattern([System.Windows.Automation.SelectionPattern]::Pattern, [ref]$spObj)) {
            $sel = $spObj.Current.GetSelection()
            if ($null -ne $sel -and $sel.Length -gt 0) {
                $v = Get-NormalizedLabel -Text ([string]$sel[0].Current.Name)
                if (-not [string]::IsNullOrEmpty($v)) { return $v }
            }
        }
    } catch {}

    try {
        $liCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::ListItem
        )
        $items = $ComboBox.FindAll([System.Windows.Automation.TreeScope]::Descendants, $liCond)
        for ($i = 0; $i -lt $items.Count; $i++) {
            $li = $items.Item($i)
            $sipObj = $null
            if ($li.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sipObj)) {
                if ($sipObj.Current.IsSelected) {
                    $v = Get-NormalizedLabel -Text ([string]$li.Current.Name)
                    if (-not [string]::IsNullOrEmpty($v)) { return $v }
                }
            }
        }
    } catch {}

    return ""
}

function Get-BoundedUiaTreeSnapshot {
    param(
        [System.Windows.Automation.AutomationElement]$RootElement,
        [int]$MaxElements = 250
    )
    $items = New-Object System.Collections.ArrayList
    if ($null -eq $RootElement) { return @() }
    try {
        $all = $RootElement.FindAll(
            [System.Windows.Automation.TreeScope]::Descendants,
            [System.Windows.Automation.Condition]::TrueCondition
        )
        $limit = [Math]::Min($all.Count, $MaxElements)
        for ($i = 0; $i -lt $limit; $i++) {
            $el = $all.Item($i)
            try {
                $cur = $el.Current
                $r = $cur.BoundingRectangle
                $rectObj = if ($r.IsEmpty) {
                    $null
                } else {
                    [ordered]@{
                        x = [Math]::Round($r.X, 1)
                        y = [Math]::Round($r.Y, 1)
                        w = [Math]::Round($r.Width, 1)
                        h = [Math]::Round($r.Height, 1)
                    }
                }
                $ctName = $cur.ControlType.ProgrammaticName
                $selectedVal = $null
                if ($ctName -ieq "ControlType.ComboBox") {
                    $selectedVal = Sanitize-EvidenceText -Text (Get-UiaComboBoxSelectedText -ComboBox $el)
                }
                [void]$items.Add([pscustomobject][ordered]@{
                    controlType = $ctName
                    localizedControlType = Sanitize-EvidenceText -Text ([string]$cur.LocalizedControlType)
                    name = Sanitize-EvidenceText -Text ([string]$cur.Name)
                    automationId = Sanitize-EvidenceText -Text ([string]$cur.AutomationId)
                    className = Sanitize-EvidenceText -Text ([string]$cur.ClassName)
                    isEnabled = [bool]$cur.IsEnabled
                    isOffscreen = [bool]$cur.IsOffscreen
                    selectedValue = $selectedVal
                    rect = $rectObj
                })
            } catch {
                continue
            }
        }
    } catch {
        # Return partial snapshot
    }
    return @($items)
}

function Save-FailureEvidence {
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [string]$Reason,
        [System.Windows.Automation.AutomationElement]$ModalElement = $null,
        [System.Collections.IDictionary]$Diagnostics = $null
    )
    $safeReason = Sanitize-EvidenceText -Text $Reason -MaxLength 500
    $tree = @(Get-BoundedUiaTreeSnapshot -RootElement $WindowElement -MaxElements 250)
    $modalTree = if ($null -ne $ModalElement) { @(Get-BoundedUiaTreeSnapshot -RootElement $ModalElement -MaxElements 80) } else { @() }

    $comboBoxes = @($tree | Where-Object { ($_.controlType -ieq "ControlType.ComboBox") -and (-not $_.isOffscreen) } | ForEach-Object {
        [ordered]@{
            name = $_.name
            isEnabled = $_.isEnabled
            selectedValue = $_.selectedValue
        }
    })
    $buttons = @($tree | Where-Object { ($_.controlType -ieq "ControlType.Button") -and (-not $_.isOffscreen) } | Select-Object -First 30 | ForEach-Object {
        [ordered]@{
            name = $_.name
            isEnabled = $_.isEnabled
        }
    })

    $treePath = $null
    $screenshotPath = $null

    if (-not [string]::IsNullOrWhiteSpace($EvidenceDir)) {
        try {
            New-Item -ItemType Directory -Path $EvidenceDir -Force | Out-Null
            $ts = Get-UtcEpochMs
            $treePath = Join-Path $EvidenceDir ("{0}-uia-tree-{1}.json" -f $EvidenceTag, $ts)
            $payload = [ordered]@{
                timestampMs = $ts
                action = $Action
                targetPid = $TargetPid
                reason = $safeReason
                comboBoxes = $comboBoxes
                buttons = $buttons
                diagnostics = $Diagnostics
                modalElementCount = @($modalTree).Count
                modalElements = $modalTree
                elements = $tree
            } | ConvertTo-Json -Depth 9
            [System.IO.File]::WriteAllText($treePath, $payload, (New-Object System.Text.UTF8Encoding($false)))

            if ($null -ne $WindowElement) {
                $r = $WindowElement.Current.BoundingRectangle
                if (-not $r.IsEmpty -and $r.Width -ge 10 -and $r.Height -ge 10) {
                    $wInt = [int][Math]::Ceiling($r.Width)
                    $hInt = [int][Math]::Ceiling($r.Height)
                    $bmp = New-Object System.Drawing.Bitmap($wInt, $hInt)
                    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
                    try {
                        $gfx.CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $bmp.Size)
                        $screenshotPath = Join-Path $EvidenceDir ("{0}-window-{1}.png" -f $EvidenceTag, $ts)
                        $bmp.Save($screenshotPath, [System.Drawing.Imaging.ImageFormat]::Png)
                    } finally {
                        $gfx.Dispose()
                        $bmp.Dispose()
                    }
                }
            }
        } catch {
            # Evidence capture is best-effort; never mask original failure
        }
    }

    return [ordered]@{
        treePath = $treePath
        screenshotPath = $screenshotPath
        elementCount = @($tree).Count
        modalElementCount = @($modalTree).Count
        comboBoxes = $comboBoxes
        buttons = $buttons
        diagnostics = $Diagnostics
        sampleNames = @($tree | Where-Object { -not [string]::IsNullOrWhiteSpace($_.name) } | Select-Object -First 40 -ExpandProperty name)
    }
}

function Get-UiaElementDiagnosticData {
    param([System.Windows.Automation.AutomationElement]$Element)
    if ($null -eq $Element) { return $null }
    try {
        $cur = $Element.Current
        $r = $cur.BoundingRectangle
        $hasValidRect = (-not $r.IsEmpty) -and ($r.Width -gt 0) -and ($r.Height -gt 0)
        $rectObj = if ($r.IsEmpty) {
            $null
        } else {
            [ordered]@{
                x = [Math]::Round($r.X, 1)
                y = [Math]::Round($r.Y, 1)
                w = [Math]::Round($r.Width, 1)
                h = [Math]::Round($r.Height, 1)
            }
        }

        $supportsScrollItem = $false
        $siObj = $null
        try {
            $supportsScrollItem = [bool]$Element.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$siObj)
        } catch {}

        $supportsScroll = $false
        $scrollInfo = $null
        $spObj = $null
        try {
            if ($Element.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$spObj)) {
                $supportsScroll = $true
                $scrollInfo = [ordered]@{
                    verticallyScrollable = [bool]$spObj.Current.VerticallyScrollable
                    verticalScrollPercent = [Math]::Round([double]$spObj.Current.VerticalScrollPercent, 2)
                    verticalViewSize = [Math]::Round([double]$spObj.Current.VerticalViewSize, 2)
                    horizontallyScrollable = [bool]$spObj.Current.HorizontallyScrollable
                    horizontalScrollPercent = [Math]::Round([double]$spObj.Current.HorizontalScrollPercent, 2)
                    horizontalViewSize = [Math]::Round([double]$spObj.Current.HorizontalViewSize, 2)
                }
            }
        } catch {}

        $supportsInvoke = $false
        $invObj = $null
        try {
            $supportsInvoke = [bool]$Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invObj)
        } catch {}

        $patternNames = New-Object System.Collections.ArrayList
        try {
            $pats = $Element.GetSupportedPatterns()
            if ($null -ne $pats) {
                foreach ($pat in $pats) {
                    if ($null -ne $pat -and (-not [string]::IsNullOrWhiteSpace($pat.ProgrammaticName))) {
                        [void]$patternNames.Add((Sanitize-EvidenceText -Text ([string]$pat.ProgrammaticName) -MaxLength 80))
                    }
                }
            }
        } catch {}

        return [ordered]@{
            name = Sanitize-EvidenceText -Text ([string]$cur.Name)
            automationId = Sanitize-EvidenceText -Text ([string]$cur.AutomationId)
            controlType = [string]$cur.ControlType.ProgrammaticName
            localizedControlType = Sanitize-EvidenceText -Text ([string]$cur.LocalizedControlType)
            className = Sanitize-EvidenceText -Text ([string]$cur.ClassName)
            runtimeId = (Get-ElementRuntimeIdKey -Element $Element)
            isEnabled = [bool]$cur.IsEnabled
            isOffscreen = [bool]$cur.IsOffscreen
            isKeyboardFocusable = [bool]$cur.IsKeyboardFocusable
            hasKeyboardFocus = [bool]$cur.HasKeyboardFocus
            hasValidRect = $hasValidRect
            rect = $rectObj
            supportsScrollItemPattern = $supportsScrollItem
            supportsScrollPattern = $supportsScroll
            supportsInvokePattern = $supportsInvoke
            scrollInfo = $scrollInfo
            supportedPatterns = @($patternNames | Select-Object -First 20)
        }
    } catch {
        return [ordered]@{
            error = Sanitize-EvidenceText -Text $_.Exception.Message -MaxLength 200
        }
    }
}

function Test-ControlVisibleInModal {
    param(
        [System.Windows.Automation.AutomationElement]$ControlElement,
        [System.Windows.Automation.AutomationElement]$ModalScopeElement,
        [System.Windows.Automation.AutomationElement]$WindowElement
    )
    if ($null -eq $ControlElement) {
        return [pscustomobject]@{
            Visible = $false
            Reason = "control_null"
            IsOffscreen = $true
            HasValidRect = $false
            CenterX = $null
            CenterY = $null
        }
    }

    try {
        $cur = $ControlElement.Current
        $isOffscreen = [bool]$cur.IsOffscreen
        $rect = $cur.BoundingRectangle
        $hasValidRect = (-not $rect.IsEmpty) -and ($rect.Width -gt 0) -and ($rect.Height -gt 0)
        if ($isOffscreen) {
            return [pscustomobject]@{
                Visible = $false
                Reason = "is_offscreen"
                IsOffscreen = $true
                HasValidRect = $hasValidRect
                CenterX = $null
                CenterY = $null
            }
        }
        if (-not $hasValidRect) {
            return [pscustomobject]@{
                Visible = $false
                Reason = "empty_rect"
                IsOffscreen = $false
                HasValidRect = $false
                CenterX = $null
                CenterY = $null
            }
        }

        $cx = [double]($rect.X + ($rect.Width / 2.0))
        $cy = [double]($rect.Y + ($rect.Height / 2.0))

        if ($null -ne $WindowElement) {
            try {
                $wRect = $WindowElement.Current.BoundingRectangle
                if ((-not $wRect.IsEmpty) -and $wRect.Width -gt 0 -and $wRect.Height -gt 0) {
                    if (($cx -lt ($wRect.Left - 2)) -or ($cx -gt ($wRect.Right + 2)) -or ($cy -lt ($wRect.Top - 2)) -or ($cy -gt ($wRect.Bottom + 2))) {
                        return [pscustomobject]@{
                            Visible = $false
                            Reason = "outside_window_rect"
                            IsOffscreen = $false
                            HasValidRect = $true
                            CenterX = [Math]::Round($cx, 1)
                            CenterY = [Math]::Round($cy, 1)
                        }
                    }
                }
            } catch {}
        }

        if ($null -ne $ModalScopeElement) {
            try {
                $mRect = $ModalScopeElement.Current.BoundingRectangle
                if ((-not $mRect.IsEmpty) -and $mRect.Width -gt 0 -and $mRect.Height -gt 0) {
                    if (($cx -lt ($mRect.Left - 2)) -or ($cx -gt ($mRect.Right + 2)) -or ($cy -lt ($mRect.Top - 2)) -or ($cy -gt ($mRect.Bottom + 2))) {
                        return [pscustomobject]@{
                            Visible = $false
                            Reason = "outside_modal_rect"
                            IsOffscreen = $false
                            HasValidRect = $true
                            CenterX = [Math]::Round($cx, 1)
                            CenterY = [Math]::Round($cy, 1)
                        }
                    }
                }
            } catch {}
        }

        return [pscustomobject]@{
            Visible = $true
            Reason = "visible"
            IsOffscreen = $false
            HasValidRect = $true
            CenterX = [Math]::Round($cx, 1)
            CenterY = [Math]::Round($cy, 1)
        }
    } catch {
        return [pscustomobject]@{
            Visible = $false
            Reason = ("exception:" + (Sanitize-EvidenceText -Text $_.Exception.Message -MaxLength 120))
            IsOffscreen = $true
            HasValidRect = $false
            CenterX = $null
            CenterY = $null
        }
    }
}

function Find-ModalScrollableContainer {
    param(
        [System.Windows.Automation.AutomationElement]$ControlElement,
        [System.Windows.Automation.AutomationElement]$ModalScopeElement
    )
    $ancestorChain = New-Object System.Collections.ArrayList
    if ($null -eq $ModalScopeElement) {
        return [pscustomobject]@{
            Found = $false
            Container = $null
            ContainerData = $null
            AncestorChain = @()
        }
    }

    $modalRid = Get-ElementRuntimeIdKey -Element $ModalScopeElement
    $foundContainer = $null
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

    if ($null -ne $ControlElement) {
        $curr = $ControlElement
        for ($depth = 0; $depth -lt 16; $depth++) {
            $parent = $null
            try { $parent = $walker.GetParent($curr) } catch { break }
            if ($null -eq $parent) { break }

            $pData = Get-UiaElementDiagnosticData -Element $parent
            [void]$ancestorChain.Add($pData)

            if ($null -eq $foundContainer) {
                try {
                    $spObj = $null
                    if ($parent.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$spObj)) {
                        if ($spObj.Current.VerticallyScrollable) {
                            $foundContainer = $parent
                        }
                    }
                } catch {}
            }

            $pRid = Get-ElementRuntimeIdKey -Element $parent
            if ((-not [string]::IsNullOrEmpty($modalRid)) -and ($pRid -eq $modalRid)) {
                break
            }
            $curr = $parent
        }
    }

    if ($null -eq $foundContainer) {
        try {
            $spModal = $null
            if ($ModalScopeElement.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$spModal)) {
                if ($spModal.Current.VerticallyScrollable) {
                    $foundContainer = $ModalScopeElement
                }
            }
        } catch {}
    }

    if ($null -eq $foundContainer) {
        try {
            $desc = $ModalScopeElement.FindAll(
                [System.Windows.Automation.TreeScope]::Descendants,
                [System.Windows.Automation.Condition]::TrueCondition
            )
            $limit = [Math]::Min($desc.Count, 120)
            for ($i = 0; $i -lt $limit; $i++) {
                $el = $desc.Item($i)
                try {
                    $ct = $el.Current.ControlType.ProgrammaticName
                    if ($ct -ieq "ControlType.ComboBox" -or $ct -ieq "ControlType.Edit" -or $ct -ieq "ControlType.Button") {
                        continue
                    }
                    $spDesc = $null
                    if ($el.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$spDesc)) {
                        if ($spDesc.Current.VerticallyScrollable) {
                            $foundContainer = $el
                            break
                        }
                    }
                } catch {}
            }
        } catch {}
    }

    return [pscustomobject]@{
        Found = ($null -ne $foundContainer)
        Container = $foundContainer
        ContainerData = if ($null -ne $foundContainer) { Get-UiaElementDiagnosticData -Element $foundContainer } else { $null }
        AncestorChain = @($ancestorChain)
    }
}

function Find-ExactControlsInScope {
    param(
        [System.Windows.Automation.AutomationElement]$ScopeElement,
        [string[]]$Labels,
        [string[]]$RequiredControlTypes,
        [string[]]$ExcludedLabels = @(),
        [string[]]$ExcludedRuntimeIds = @(),
        [bool]$RequireEnabled = $false,
        [bool]$RequireWritableEdit = $false,
        [bool]$AllowOffscreen = $false
    )
    $matched = New-Object System.Collections.ArrayList
    $excluded = New-Object System.Collections.ArrayList
    if ($null -eq $ScopeElement) {
        return [pscustomobject]@{ Matches = @(); Excluded = @() }
    }

    $all = $null
    try {
        $all = $ScopeElement.FindAll(
            [System.Windows.Automation.TreeScope]::Descendants,
            [System.Windows.Automation.Condition]::TrueCondition
        )
    } catch {
        return [pscustomobject]@{ Matches = @(); Excluded = @() }
    }

    for ($i = 0; $i -lt $all.Count; $i++) {
        $el = $all.Item($i)
        try {
            $cur = $el.Current
            $ct = $cur.ControlType.ProgrammaticName
            $name = Get-NormalizedLabel -Text ([string]$cur.Name)
            $aid = Get-NormalizedLabel -Text ([string]$cur.AutomationId)
            $rid = Get-ElementRuntimeIdKey -Element $el

            $labelMatches = (Test-ExactLabelMatch -Candidate $name -AllowedLabels $Labels) -or (Test-ExactLabelMatch -Candidate $aid -AllowedLabels $Labels)
            if (-not $labelMatches) {
                continue
            }

            if ((-not $AllowOffscreen) -and $cur.IsOffscreen) {
                [void]$excluded.Add([pscustomobject][ordered]@{
                    name = Sanitize-EvidenceText -Text $name
                    controlType = $ct
                    isEnabled = [bool]$cur.IsEnabled
                    isOffscreen = $true
                    reason = "offscreen"
                })
                continue
            }

            if (-not (Test-ElementInControlTypes -ControlTypeName $ct -RequiredControlTypes $RequiredControlTypes)) {
                [void]$excluded.Add([pscustomobject][ordered]@{
                    name = Sanitize-EvidenceText -Text $name
                    controlType = $ct
                    reason = "control_type_mismatch"
                })
                continue
            }

            if (@($ExcludedLabels).Count -gt 0 -and (Test-ExactLabelMatch -Candidate $name -AllowedLabels $ExcludedLabels)) {
                [void]$excluded.Add([pscustomobject][ordered]@{
                    name = Sanitize-EvidenceText -Text $name
                    controlType = $ct
                    reason = "excluded_label"
                })
                continue
            }

            if (@($ExcludedRuntimeIds).Count -gt 0 -and (-not [string]::IsNullOrEmpty($rid)) -and ($ExcludedRuntimeIds -contains $rid)) {
                [void]$excluded.Add([pscustomobject][ordered]@{
                    name = Sanitize-EvidenceText -Text $name
                    controlType = $ct
                    reason = "excluded_runtime_id"
                })
                continue
            }

            if ($RequireEnabled -and (-not $cur.IsEnabled)) {
                [void]$excluded.Add([pscustomobject][ordered]@{
                    name = Sanitize-EvidenceText -Text $name
                    controlType = $ct
                    isEnabled = $false
                    isOffscreen = [bool]$cur.IsOffscreen
                    reason = "disabled"
                })
                continue
            }

            if ($RequireWritableEdit) {
                $vpObj = $null
                if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vpObj)) {
                    if ($vpObj.Current.IsReadOnly) {
                        [void]$excluded.Add([pscustomobject][ordered]@{
                            name = Sanitize-EvidenceText -Text $name
                            controlType = $ct
                            reason = "readonly_edit"
                        })
                        continue
                    }
                }
            }

            $rect = $cur.BoundingRectangle
            $hasValidRect = (-not $rect.IsEmpty) -and ($rect.Width -gt 0) -and ($rect.Height -gt 0)
            if ((-not $AllowOffscreen) -and (-not $hasValidRect)) {
                [void]$excluded.Add([pscustomobject][ordered]@{
                    name = Sanitize-EvidenceText -Text $name
                    controlType = $ct
                    isEnabled = [bool]$cur.IsEnabled
                    isOffscreen = [bool]$cur.IsOffscreen
                    reason = "empty_rect"
                })
                continue
            }

            [void]$matched.Add([pscustomobject]@{
                Element = $el
                Name = $name
                AutomationId = $aid
                ControlType = $ct
                RuntimeId = $rid
                IsEnabled = [bool]$cur.IsEnabled
                IsOffscreen = [bool]$cur.IsOffscreen
                IsKeyboardFocusable = [bool]$cur.IsKeyboardFocusable
                HasValidRect = $hasValidRect
                BoundingRectangle = $rect
            })
        } catch {
            continue
        }
    }

    return [pscustomobject]@{
        Matches = @($matched)
        Excluded = @($excluded)
    }
}

function Bring-ModalControlIntoView {
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [hashtable]$Selectors,
        [string[]]$DashboardButtonRuntimeIds,
        [string[]]$TargetLabels,
        [string[]]$TargetControlTypes = @("ControlType.Button"),
        [string[]]$ExcludedLabels = @(),
        [bool]$AllowFocusAttempt = $true,
        [bool]$AllowBoundedWheelScroll = $true,
        [ValidateSet("down", "up")]
        [string]$ScrollDirection = "down"
    )

    $attempts = New-Object System.Collections.ArrayList

    $modal = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
    if ((-not $modal.Found) -or (-not $modal.IsDedicatedModalContainer)) {
        return [pscustomobject]@{
            ok = $false
            visible = $false
            ambiguousCount = 0
            method = "none"
            wasInitiallyOffscreen = $false
            match = $null
            modal = $modal
            reason = "Dedicated AddDownloadWindow modal container not found while bringing control into view."
            diagnostics = [ordered]@{
                modalFound = [bool]$modal.Found
                modalScopeDedicated = [bool]$modal.IsDedicatedModalContainer
                scrollAttempts = @()
            }
        }
    }

    $search = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $TargetLabels -RequiredControlTypes $TargetControlTypes -ExcludedLabels $ExcludedLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -RequireEnabled $false -AllowOffscreen $true
    if (@($search.Matches).Count -gt 1) {
        return [pscustomobject]@{
            ok = $false
            visible = $false
            ambiguousCount = @($search.Matches).Count
            method = "none"
            wasInitiallyOffscreen = $false
            match = $null
            modal = $modal
            reason = "Ambiguous modal control: found $(@($search.Matches).Count) matching controls inside dedicated modal."
            diagnostics = [ordered]@{
                modalScopeControlData = (Get-UiaElementDiagnosticData -Element $modal.ScopeElement)
                excludedMatches = $search.Excluded
                scrollAttempts = @()
            }
        }
    }
    if (@($search.Matches).Count -eq 0) {
        return [pscustomobject]@{
            ok = $false
            visible = $false
            ambiguousCount = 0
            method = "none"
            wasInitiallyOffscreen = $false
            match = $null
            modal = $modal
            reason = "Exact modal control not found inside dedicated modal while bringing into view."
            diagnostics = [ordered]@{
                modalScopeControlData = (Get-UiaElementDiagnosticData -Element $modal.ScopeElement)
                excludedMatches = $search.Excluded
                scrollAttempts = @()
            }
        }
    }

    $targetMatch = $search.Matches[0]
    $visCheck = Test-ControlVisibleInModal -ControlElement $targetMatch.Element -ModalScopeElement $modal.ScopeElement -WindowElement $WindowElement
    $initialControlData = Get-UiaElementDiagnosticData -Element $targetMatch.Element
    $modalScopeData = Get-UiaElementDiagnosticData -Element $modal.ScopeElement

    if ($visCheck.Visible) {
        return [pscustomobject]@{
            ok = $true
            visible = $true
            ambiguousCount = 0
            method = "AlreadyVisible"
            wasInitiallyOffscreen = $false
            match = $targetMatch
            modal = $modal
            reason = $null
            diagnostics = [ordered]@{
                modalScopeControlData = $modalScopeData
                submitControlData = $initialControlData
                buttonSupportsScrollItemPattern = (($null -ne $initialControlData) -and $initialControlData.Contains("supportsScrollItemPattern") -and [bool]$initialControlData["supportsScrollItemPattern"])
                scrollableModalContainerFound = $false
                scrollingUnsupported = $false
                scrollAttempts = @()
            }
        }
    }

    $scrollContainerInfo = Find-ModalScrollableContainer -ControlElement $targetMatch.Element -ModalScopeElement $modal.ScopeElement
    $btnSupportsScrollItem = ($null -ne $initialControlData) -and $initialControlData.Contains("supportsScrollItemPattern") -and [bool]$initialControlData["supportsScrollItemPattern"]
    $scrollableContainerFound = [bool]$scrollContainerInfo.Found

    # Strategy 1: UIA ScrollItemPattern on the exact button (preferred)
    if ($btnSupportsScrollItem) {
        $siAttempt = [ordered]@{
            strategy = "ScrollItemPattern"
            supported = $true
            performed = $false
            error = $null
            visibleAfter = $false
        }
        try {
            $siObj = $null
            if ($targetMatch.Element.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$siObj)) {
                Bring-WindowToForeground -WindowElement $WindowElement
                $siObj.ScrollIntoView()
                $siAttempt.performed = $true
                Start-Sleep -Milliseconds 180
            }
        } catch {
            $siAttempt.error = Sanitize-EvidenceText -Text $_.Exception.Message -MaxLength 200
        }

        $modalRe = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
        if ($modalRe.Found -and $modalRe.IsDedicatedModalContainer) {
            $reSearch = Find-ExactControlsInScope -ScopeElement $modalRe.ScopeElement -Labels $TargetLabels -RequiredControlTypes $TargetControlTypes -ExcludedLabels $ExcludedLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -RequireEnabled $false -AllowOffscreen $true
            if (@($reSearch.Matches).Count -eq 1) {
                $targetMatch = $reSearch.Matches[0]
                $modal = $modalRe
                $visAfter = Test-ControlVisibleInModal -ControlElement $targetMatch.Element -ModalScopeElement $modal.ScopeElement -WindowElement $WindowElement
                $siAttempt.visibleAfter = [bool]$visAfter.Visible
                $siAttempt.visibilityReasonAfter = $visAfter.Reason
                [void]$attempts.Add($siAttempt)
                if ($visAfter.Visible) {
                    return [pscustomobject]@{
                        ok = $true
                        visible = $true
                        ambiguousCount = 0
                        method = "ScrollItemPattern"
                        wasInitiallyOffscreen = $true
                        match = $targetMatch
                        modal = $modal
                        reason = $null
                        diagnostics = [ordered]@{
                            modalScopeControlData = (Get-UiaElementDiagnosticData -Element $modal.ScopeElement)
                            submitControlData = (Get-UiaElementDiagnosticData -Element $targetMatch.Element)
                            buttonSupportsScrollItemPattern = $btnSupportsScrollItem
                            scrollableModalContainerFound = $scrollableContainerFound
                            scrollableContainerData = $scrollContainerInfo.ContainerData
                            scrollingUnsupported = $false
                            scrollAttempts = @($attempts)
                        }
                    }
                }
            } else {
                [void]$attempts.Add($siAttempt)
            }
        } else {
            [void]$attempts.Add($siAttempt)
        }
    } else {
        [void]$attempts.Add([ordered]@{
            strategy = "ScrollItemPattern"
            supported = $false
            performed = $false
            reason = "Control does not expose UIA ScrollItemPattern."
        })
    }

    # Strategy 2: Bounded UIA ScrollPattern strictly on a scrollable container inside the dedicated modal
    if ($scrollableContainerFound -and $null -ne $scrollContainerInfo.Container) {
        $spAttempt = [ordered]@{
            strategy = "ModalScrollPattern"
            supported = $true
            performed = $false
            stepsTaken = 0
            beforePercent = $null
            afterPercent = $null
            error = $null
            visibleAfter = $false
        }
        try {
            $spObj = $null
            if ($scrollContainerInfo.Container.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$spObj)) {
                $spAttempt.beforePercent = [Math]::Round([double]$spObj.Current.VerticalScrollPercent, 2)
                $prevPct = [double]$spObj.Current.VerticalScrollPercent
                $triedPercentSet = $false
                $scrollAmount = if ($ScrollDirection -eq "up") { [System.Windows.Automation.ScrollAmount]::LargeDecrement } else { [System.Windows.Automation.ScrollAmount]::LargeIncrement }
                $targetEdgePercent = if ($ScrollDirection -eq "up") { 0.0 } else { 100.0 }
                for ($step = 1; $step -le 6; $step++) {
                    if (-not $spObj.Current.VerticallyScrollable) { break }
                    $spObj.ScrollVertical($scrollAmount)
                    $spAttempt.performed = $true
                    $spAttempt.stepsTaken = $step
                    Start-Sleep -Milliseconds 150

                    $curPct = [double]$spObj.Current.VerticalScrollPercent
                    $spAttempt.afterPercent = [Math]::Round($curPct, 2)

                    $modalRe = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
                    if ($modalRe.Found -and $modalRe.IsDedicatedModalContainer) {
                        $reSearch = Find-ExactControlsInScope -ScopeElement $modalRe.ScopeElement -Labels $TargetLabels -RequiredControlTypes $TargetControlTypes -ExcludedLabels $ExcludedLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -RequireEnabled $false -AllowOffscreen $true
                        if (@($reSearch.Matches).Count -eq 1) {
                            $targetMatch = $reSearch.Matches[0]
                            $modal = $modalRe
                            $visAfter = Test-ControlVisibleInModal -ControlElement $targetMatch.Element -ModalScopeElement $modal.ScopeElement -WindowElement $WindowElement
                            if ($visAfter.Visible) {
                                $spAttempt.visibleAfter = $true
                                [void]$attempts.Add($spAttempt)
                                return [pscustomobject]@{
                                    ok = $true
                                    visible = $true
                                    ambiguousCount = 0
                                    method = "ModalScrollPattern"
                                    wasInitiallyOffscreen = $true
                                    match = $targetMatch
                                    modal = $modal
                                    reason = $null
                                    diagnostics = [ordered]@{
                                        modalScopeControlData = (Get-UiaElementDiagnosticData -Element $modal.ScopeElement)
                                        submitControlData = (Get-UiaElementDiagnosticData -Element $targetMatch.Element)
                                        buttonSupportsScrollItemPattern = $btnSupportsScrollItem
                                        scrollableModalContainerFound = $scrollableContainerFound
                                        scrollableContainerData = $scrollContainerInfo.ContainerData
                                        scrollingUnsupported = $false
                                        scrollAttempts = @($attempts)
                                    }
                                }
                            }
                        }
                    }

                    if (($ScrollDirection -eq "down" -and $curPct -ge 99.5) -or ($ScrollDirection -eq "up" -and $curPct -le 0.5)) { break }
                    if ([Math]::Abs($curPct - $prevPct) -lt 0.5) {
                        if (-not $triedPercentSet) {
                            $triedPercentSet = $true
                            try {
                                $spObj.SetScrollPercent([System.Windows.Automation.ScrollPattern]::NoScroll, $targetEdgePercent)
                                Start-Sleep -Milliseconds 150
                                $curPct = [double]$spObj.Current.VerticalScrollPercent
                                $spAttempt.afterPercent = [Math]::Round($curPct, 2)
                                $modalRe2 = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
                                if ($modalRe2.Found -and $modalRe2.IsDedicatedModalContainer) {
                                    $reSearch2 = Find-ExactControlsInScope -ScopeElement $modalRe2.ScopeElement -Labels $TargetLabels -RequiredControlTypes $TargetControlTypes -ExcludedLabels $ExcludedLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -RequireEnabled $false -AllowOffscreen $true
                                    if (@($reSearch2.Matches).Count -eq 1) {
                                        $targetMatch = $reSearch2.Matches[0]
                                        $modal = $modalRe2
                                        $visAfter2 = Test-ControlVisibleInModal -ControlElement $targetMatch.Element -ModalScopeElement $modal.ScopeElement -WindowElement $WindowElement
                                        if ($visAfter2.Visible) {
                                            $spAttempt.visibleAfter = $true
                                            [void]$attempts.Add($spAttempt)
                                            return [pscustomobject]@{
                                                ok = $true
                                                visible = $true
                                                ambiguousCount = 0
                                                method = "ModalScrollPattern"
                                                wasInitiallyOffscreen = $true
                                                match = $targetMatch
                                                modal = $modal
                                                reason = $null
                                                diagnostics = [ordered]@{
                                                    modalScopeControlData = (Get-UiaElementDiagnosticData -Element $modal.ScopeElement)
                                                    submitControlData = (Get-UiaElementDiagnosticData -Element $targetMatch.Element)
                                                    buttonSupportsScrollItemPattern = $btnSupportsScrollItem
                                                    scrollableModalContainerFound = $scrollableContainerFound
                                                    scrollableContainerData = $scrollContainerInfo.ContainerData
                                                    scrollingUnsupported = $false
                                                    scrollAttempts = @($attempts)
                                                }
                                            }
                                        }
                                    }
                                }
                            } catch {}
                        }
                        break
                    }
                    $prevPct = $curPct
                }
            }
        } catch {
            $spAttempt.error = Sanitize-EvidenceText -Text $_.Exception.Message -MaxLength 200
        }
        [void]$attempts.Add($spAttempt)
    } else {
        [void]$attempts.Add([ordered]@{
            strategy = "ModalScrollPattern"
            supported = $false
            performed = $false
            reason = "No vertically scrollable UIA ScrollPattern container found within dedicated modal scope."
        })
    }

    # Strategy 3: Safe focus on the exact button (only when enabled and keyboard-focusable; never clicks)
    if ($AllowFocusAttempt) {
        $focusAttempt = [ordered]@{
            strategy = "SetFocus"
            supported = ($targetMatch.IsEnabled -and $targetMatch.IsKeyboardFocusable)
            performed = $false
            isEnabled = [bool]$targetMatch.IsEnabled
            isKeyboardFocusable = [bool]$targetMatch.IsKeyboardFocusable
            error = $null
            visibleAfter = $false
        }
        if ($targetMatch.IsEnabled -and $targetMatch.IsKeyboardFocusable) {
            try {
                Bring-WindowToForeground -WindowElement $WindowElement
                $targetMatch.Element.SetFocus()
                $focusAttempt.performed = $true
                Start-Sleep -Milliseconds 180
            } catch {
                $focusAttempt.error = Sanitize-EvidenceText -Text $_.Exception.Message -MaxLength 200
            }

            $modalRe = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
            if ($modalRe.Found -and $modalRe.IsDedicatedModalContainer) {
                $reSearch = Find-ExactControlsInScope -ScopeElement $modalRe.ScopeElement -Labels $TargetLabels -RequiredControlTypes $TargetControlTypes -ExcludedLabels $ExcludedLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -RequireEnabled $false -AllowOffscreen $true
                if (@($reSearch.Matches).Count -eq 1) {
                    $targetMatch = $reSearch.Matches[0]
                    $modal = $modalRe
                    $visAfter = Test-ControlVisibleInModal -ControlElement $targetMatch.Element -ModalScopeElement $modal.ScopeElement -WindowElement $WindowElement
                    $focusAttempt.visibleAfter = [bool]$visAfter.Visible
                    $focusAttempt.visibilityReasonAfter = $visAfter.Reason
                    [void]$attempts.Add($focusAttempt)
                    if ($visAfter.Visible) {
                        return [pscustomobject]@{
                            ok = $true
                            visible = $true
                            ambiguousCount = 0
                            method = "SetFocus"
                            wasInitiallyOffscreen = $true
                            match = $targetMatch
                            modal = $modal
                            reason = $null
                            diagnostics = [ordered]@{
                                modalScopeControlData = (Get-UiaElementDiagnosticData -Element $modal.ScopeElement)
                                submitControlData = (Get-UiaElementDiagnosticData -Element $targetMatch.Element)
                                buttonSupportsScrollItemPattern = $btnSupportsScrollItem
                                scrollableModalContainerFound = $scrollableContainerFound
                                scrollableContainerData = $scrollContainerInfo.ContainerData
                                scrollingUnsupported = ((-not $btnSupportsScrollItem) -and (-not $scrollableContainerFound))
                                scrollAttempts = @($attempts)
                            }
                        }
                    }
                } else {
                    [void]$attempts.Add($focusAttempt)
                }
            } else {
                [void]$attempts.Add($focusAttempt)
            }
        } else {
            [void]$attempts.Add($focusAttempt)
        }
    }

    # Strategy 4: Bounded wheel scroll strictly within dedicated modal viewport (never clicks, never guesses coordinates)
    if ($AllowBoundedWheelScroll) {
        $wheelAttempt = [ordered]@{
            strategy = "BoundedModalWheelScroll"
            supported = $false
            performed = $false
            stepsTaken = 0
            scrollPoint = $null
            unchangedRectSteps = 0
            error = $null
            visibleAfter = $false
        }
        try {
            $mRect = $modal.ScopeElement.Current.BoundingRectangle
            $wRect = $WindowElement.Current.BoundingRectangle
            if ((-not $mRect.IsEmpty) -and $mRect.Width -ge 20 -and $mRect.Height -ge 20 -and (-not $wRect.IsEmpty) -and $wRect.Width -ge 20 -and $wRect.Height -ge 20) {
                $interLeft = [Math]::Max($mRect.Left, $wRect.Left)
                $interTop = [Math]::Max($mRect.Top, $wRect.Top)
                $interRight = [Math]::Min($mRect.Right, $wRect.Right)
                $interBottom = [Math]::Min($mRect.Bottom, $wRect.Bottom)
                $interW = $interRight - $interLeft
                $interH = $interBottom - $interTop

                if ($interW -ge 20 -and $interH -ge 20) {
                    $wheelAttempt.supported = $true
                    # Position cursor strictly inside right inner padding of scoped modal (away from ComboBoxes; never clicks)
                    $sx = [int][Math]::Round($interRight - [Math]::Min(18.0, [Math]::Max(8.0, $interW * 0.08)))
                    $sy = [int][Math]::Round($interTop + ($interH * 0.6))
                    if ($sx -lt ($interLeft + 4)) { $sx = [int]($interLeft + ($interW / 2.0)) }
                    if ($sx -gt ($interRight - 4)) { $sx = [int]($interRight - 4) }
                    if ($sy -lt ($interTop + 4)) { $sy = [int]($interTop + 4) }
                    if ($sy -gt ($interBottom - 4)) { $sy = [int]($interBottom - 4) }
                    $wheelAttempt.scrollPoint = [ordered]@{ x = $sx; y = $sy }

                    Bring-WindowToForeground -WindowElement $WindowElement
                    $prevBtnY = if ($targetMatch.HasValidRect) { [double]$targetMatch.BoundingRectangle.Y } else { [double]::NaN }
                    $unchangedSteps = 0

                    $wheelDelta = if ($ScrollDirection -eq "up") { 360 } else { -360 }
                    for ($step = 1; $step -le 6; $step++) {
                        [VelocityUiaNative]::ScrollWheelAt($sx, $sy, $wheelDelta)
                        $wheelAttempt.performed = $true
                        $wheelAttempt.stepsTaken = $step
                        Start-Sleep -Milliseconds 160

                        $modalRe = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
                        if ((-not $modalRe.Found) -or (-not $modalRe.IsDedicatedModalContainer)) {
                            break
                        }
                        $reSearch = Find-ExactControlsInScope -ScopeElement $modalRe.ScopeElement -Labels $TargetLabels -RequiredControlTypes $TargetControlTypes -ExcludedLabels $ExcludedLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -RequireEnabled $false -AllowOffscreen $true
                        if (@($reSearch.Matches).Count -ne 1) {
                            break
                        }
                        $targetMatch = $reSearch.Matches[0]
                        $modal = $modalRe
                        $visAfter = Test-ControlVisibleInModal -ControlElement $targetMatch.Element -ModalScopeElement $modal.ScopeElement -WindowElement $WindowElement
                        if ($visAfter.Visible) {
                            $wheelAttempt.visibleAfter = $true
                            [void]$attempts.Add($wheelAttempt)
                            return [pscustomobject]@{
                                ok = $true
                                visible = $true
                                ambiguousCount = 0
                                method = "BoundedModalWheelScroll"
                                wasInitiallyOffscreen = $true
                                match = $targetMatch
                                modal = $modal
                                reason = $null
                                diagnostics = [ordered]@{
                                    modalScopeControlData = (Get-UiaElementDiagnosticData -Element $modal.ScopeElement)
                                    submitControlData = (Get-UiaElementDiagnosticData -Element $targetMatch.Element)
                                    buttonSupportsScrollItemPattern = $btnSupportsScrollItem
                                    scrollableModalContainerFound = $scrollableContainerFound
                                    scrollableContainerData = $scrollContainerInfo.ContainerData
                                    scrollingUnsupported = ((-not $btnSupportsScrollItem) -and (-not $scrollableContainerFound))
                                    scrollAttempts = @($attempts)
                                }
                            }
                        }

                        $curBtnY = if ($targetMatch.HasValidRect) { [double]$targetMatch.BoundingRectangle.Y } else { [double]::NaN }
                        if ((-not [double]::IsNaN($prevBtnY)) -and (-not [double]::IsNaN($curBtnY)) -and ([Math]::Abs($curBtnY - $prevBtnY) -lt 1.0)) {
                            $unchangedSteps++
                            $wheelAttempt.unchangedRectSteps = $unchangedSteps
                            if ($unchangedSteps -ge 2) {
                                break
                            }
                        } else {
                            $unchangedSteps = 0
                        }
                        $prevBtnY = $curBtnY
                    }
                }
            }
        } catch {
            $wheelAttempt.error = Sanitize-EvidenceText -Text $_.Exception.Message -MaxLength 200
        }
        [void]$attempts.Add($wheelAttempt)
    }

    $finalControlData = Get-UiaElementDiagnosticData -Element $targetMatch.Element
    $finalModalData = Get-UiaElementDiagnosticData -Element $modal.ScopeElement
    $scrollingUnsupported = ((-not $btnSupportsScrollItem) -and (-not $scrollableContainerFound))
    $failReason = if ($scrollingUnsupported) {
        "Exact modal submit button '$($targetMatch.Name)' remained offscreen in dedicated modal and UIA scrolling is unsupported (ScrollItemPattern=False, modal ScrollPattern=False; focus and bounded modal scroll did not bring it into view)."
    } else {
        "Exact modal submit button '$($targetMatch.Name)' remained offscreen in dedicated modal after UIA scroll/focus attempts."
    }

    return [pscustomobject]@{
        ok = $false
        visible = $false
        ambiguousCount = 0
        method = "failed"
        wasInitiallyOffscreen = $true
        match = $targetMatch
        modal = $modal
        reason = $failReason
        diagnostics = [ordered]@{
            scrollingUnsupported = $scrollingUnsupported
            buttonSupportsScrollItemPattern = $btnSupportsScrollItem
            scrollableModalContainerFound = $scrollableContainerFound
            scrollableContainerData = $scrollContainerInfo.ContainerData
            modalScopeControlData = $finalModalData
            modalAncestorChain = $scrollContainerInfo.AncestorChain
            submitControlData = $finalControlData
            scrollAttempts = @($attempts)
        }
    }
}

function Resolve-AddModalScope {
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [hashtable]$Selectors,
        [string[]]$DashboardButtonRuntimeIds = @()
    )
    if ($null -eq $WindowElement) {
        return [pscustomobject]@{
            Found = $false
            ScopeElement = $null
            IsDedicatedModalContainer = $false
            AnchorControl = ""
            ScopeControlType = ""
            ScopeName = ""
        }
    }

    $anchor = $null
    $anchorKind = ""

    $urlSearch = Find-ExactControlsInScope -ScopeElement $WindowElement -Labels $Selectors.urlInput -RequiredControlTypes @("ControlType.Edit") -RequireWritableEdit $true
    if (@($urlSearch.Matches).Count -ge 1) {
        $anchor = $urlSearch.Matches[0].Element
        $anchorKind = "urlInput"
    }
    if ($null -eq $anchor) {
        $whenSearch = Find-ExactControlsInScope -ScopeElement $WindowElement -Labels $Selectors.whenAddedSelect -RequiredControlTypes @("ControlType.ComboBox")
        if (@($whenSearch.Matches).Count -ge 1) {
            $anchor = $whenSearch.Matches[0].Element
            $anchorKind = "whenAddedSelect"
        }
    }
    if ($null -eq $anchor) {
        $subSearch = Find-ExactControlsInScope -ScopeElement $WindowElement -Labels $Selectors.modalSubmitButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds
        if (@($subSearch.Matches).Count -ge 1) {
            $anchor = $subSearch.Matches[0].Element
            $anchorKind = "modalSubmitButton"
        }
    }
    if ($null -eq $anchor) {
        $chkSearch = Find-ExactControlsInScope -ScopeElement $WindowElement -Labels $Selectors.checkLinkButton -RequiredControlTypes @("ControlType.Button")
        if (@($chkSearch.Matches).Count -ge 1) {
            $anchor = $chkSearch.Matches[0].Element
            $anchorKind = "checkLinkButton"
        }
    }
    if ($null -eq $anchor) {
        $subOffSearch = Find-ExactControlsInScope -ScopeElement $WindowElement -Labels $Selectors.modalSubmitButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -RequireEnabled $false -AllowOffscreen $true
        if (@($subOffSearch.Matches).Count -ge 1) {
            $anchor = $subOffSearch.Matches[0].Element
            $anchorKind = "modalSubmitButtonOffscreen"
        }
    }
    if ($null -eq $anchor) {
        $urlOffSearch = Find-ExactControlsInScope -ScopeElement $WindowElement -Labels $Selectors.urlInput -RequiredControlTypes @("ControlType.Edit") -RequireWritableEdit $true -AllowOffscreen $true
        if (@($urlOffSearch.Matches).Count -ge 1) {
            $anchor = $urlOffSearch.Matches[0].Element
            $anchorKind = "urlInputOffscreen"
        }
    }

    if ($null -eq $anchor) {
        return [pscustomobject]@{
            Found = $false
            ScopeElement = $null
            IsDedicatedModalContainer = $false
            AnchorControl = ""
            ScopeControlType = ""
            ScopeName = ""
        }
    }

    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $winRid = Get-ElementRuntimeIdKey -Element $WindowElement
    $curr = $anchor
    $bestDialog = $null
    $bestMultiControlContainer = $null

    for ($depth = 0; $depth -lt 16; $depth++) {
        $parent = $null
        try { $parent = $walker.GetParent($curr) } catch { break }
        if ($null -eq $parent) { break }

        $pRid = Get-ElementRuntimeIdKey -Element $parent
        if ((-not [string]::IsNullOrEmpty($winRid)) -and ($pRid -eq $winRid)) {
            break
        }

        $pCt = ""
        $pLocCt = ""
        $pAid = ""
        $pCls = ""
        try {
            $pCur = $parent.Current
            $pCt = $pCur.ControlType.ProgrammaticName
            $pLocCt = [string]$pCur.LocalizedControlType
            $pAid = [string]$pCur.AutomationId
            $pCls = [string]$pCur.ClassName
        } catch {
            break
        }

        if ($pCt -ieq "ControlType.Document") {
            break
        }

        $isDialogRole = ($pLocCt -imatch 'dialog|hộp thoại') -or ($pAid -imatch 'modal|dialog|add-download') -or ($pCls -imatch 'modal|dialog') -or ($pCt -ieq 'ControlType.Window')
        if ($isDialogRole) {
            $bestDialog = $parent
            break
        }

        $hasDashboardAdd = $false
        if (@($DashboardButtonRuntimeIds).Count -gt 0) {
            try {
                $btns = $parent.FindAll(
                    [System.Windows.Automation.TreeScope]::Descendants,
                    (New-Object System.Windows.Automation.PropertyCondition(
                        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                        [System.Windows.Automation.ControlType]::Button
                    ))
                )
                for ($b = 0; $b -lt $btns.Count; $b++) {
                    $bRid = Get-ElementRuntimeIdKey -Element $btns.Item($b)
                    if ($DashboardButtonRuntimeIds -contains $bRid) {
                        $hasDashboardAdd = $true
                        break
                    }
                }
            } catch {}
        }

        if (-not $hasDashboardAdd) {
            $modalCtrlCount = 0
            $uChk = Find-ExactControlsInScope -ScopeElement $parent -Labels $Selectors.urlInput -RequiredControlTypes @("ControlType.Edit")
            if (@($uChk.Matches).Count -ge 1) { $modalCtrlCount++ }
            $cChk = Find-ExactControlsInScope -ScopeElement $parent -Labels $Selectors.checkLinkButton -RequiredControlTypes @("ControlType.Button")
            if (@($cChk.Matches).Count -ge 1) { $modalCtrlCount++ }
            $wChk = Find-ExactControlsInScope -ScopeElement $parent -Labels $Selectors.whenAddedSelect -RequiredControlTypes @("ControlType.ComboBox")
            if (@($wChk.Matches).Count -ge 1) { $modalCtrlCount++ }
            $sChk = Find-ExactControlsInScope -ScopeElement $parent -Labels $Selectors.modalSubmitButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -AllowOffscreen $true
            if (@($sChk.Matches).Count -ge 1) { $modalCtrlCount++ }

            if ($modalCtrlCount -ge 2) {
                $bestMultiControlContainer = $parent
            }
        }

        $curr = $parent
    }

    $chosen = if ($null -ne $bestDialog) { $bestDialog } elseif ($null -ne $bestMultiControlContainer) { $bestMultiControlContainer } else { $WindowElement }
    $isDedicated = ($null -ne $bestDialog) -or ($null -ne $bestMultiControlContainer)
    $chosenCt = ""
    $chosenName = ""
    try {
        $chosenCt = $chosen.Current.ControlType.ProgrammaticName
        $chosenName = Sanitize-EvidenceText -Text ([string]$chosen.Current.Name)
    } catch {}

    return [pscustomobject]@{
        Found = $true
        ScopeElement = $chosen
        IsDedicatedModalContainer = $isDedicated
        AnchorControl = $anchorKind
        ScopeControlType = $chosenCt
        ScopeName = $chosenName
    }
}

function Find-ModalExactStatusText {
    param(
        [System.Windows.Automation.AutomationElement]$ModalScopeElement,
        [string[]]$StatusLabels
    )
    if ($null -eq $ModalScopeElement -or $null -eq $StatusLabels -or @($StatusLabels).Count -eq 0) {
        return [pscustomobject]@{
            Found = $false
            MatchCount = 0
            MatchedText = ""
            ControlTypes = @()
        }
    }

    $res = Find-ExactControlsInScope -ScopeElement $ModalScopeElement -Labels $StatusLabels -RequiredControlTypes @("ControlType.Text", "ControlType.StatusBar", "ControlType.Group") -RequireEnabled $false -AllowOffscreen $true
    $matches = @($res.Matches)
    if ($matches.Count -eq 0) {
        return [pscustomobject]@{
            Found = $false
            MatchCount = 0
            MatchedText = ""
            ControlTypes = @()
        }
    }

    $cts = @($matches | ForEach-Object { $_.ControlType } | Select-Object -Unique)
    return [pscustomobject]@{
        Found = $true
        MatchCount = $matches.Count
        MatchedText = (Sanitize-EvidenceText -Text ([string]$matches[0].Name))
        ControlTypes = $cts
    }
}

function Test-TargetMainWindowAlive {
    param(
        [int]$PidFilter,
        [string[]]$TitlePatterns
    )
    if ($PidFilter -gt 0) {
        $proc = Get-Process -Id $PidFilter -ErrorAction SilentlyContinue
        if ($null -eq $proc) {
            return $false
        }
    }
    $win = Find-TargetAppWindow -PidFilter $PidFilter -TitlePatterns $TitlePatterns
    return ($null -ne $win)
}

function Test-AddModalStillOpen {
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [hashtable]$Selectors,
        [string[]]$DashboardButtonRuntimeIds
    )
    $mCheck = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
    if (-not $mCheck.Found) {
        return [pscustomobject]@{
            Open = $false
            Modal = $mCheck
        }
    }
    $stillSubmit = Find-ExactControlsInScope -ScopeElement $mCheck.ScopeElement -Labels $Selectors.modalSubmitButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -RequireEnabled $false -AllowOffscreen $true
    $stillUrl = Find-ExactControlsInScope -ScopeElement $mCheck.ScopeElement -Labels $Selectors.urlInput -RequiredControlTypes @("ControlType.Edit") -AllowOffscreen $true
    if ((@($stillSubmit.Matches).Count -eq 0) -and (@($stillUrl.Matches).Count -eq 0)) {
        return [pscustomobject]@{
            Open = $false
            Modal = $mCheck
        }
    }
    return [pscustomobject]@{
        Open = $true
        Modal = $mCheck
    }
}

function Close-ConfirmedAddModal {
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [hashtable]$Selectors,
        [int]$PidFilter,
        [string[]]$DashboardButtonRuntimeIds,
        [string]$ExpectedModalRuntimeId = "",
        [System.Collections.ArrayList]$Steps = $null
    )

    $closeDiag = [ordered]@{
        cancelFound = $false
        cancelBringIntoViewMethod = "none"
        cancelInvokeMethod = "none"
        escapeAttempted = $false
        mainWindowAliveAfterClose = $false
        sameModalMatched = $false
    }

    $openState = Test-AddModalStillOpen -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
    if (-not $openState.Open) {
        $alive = Test-TargetMainWindowAlive -PidFilter $PidFilter -TitlePatterns $Selectors.windowTitlePatterns
        $closeDiag.mainWindowAliveAfterClose = $alive
        return [pscustomobject]@{
            Closed = $alive
            Method = "AlreadyClosed"
            Reason = if ($alive) { $null } else { "VelocityDM main window disappeared while verifying modal closure." }
            Diagnostics = $closeDiag
        }
    }

    $modalCur = $openState.Modal
    if (-not $modalCur.IsDedicatedModalContainer) {
        return [pscustomobject]@{
            Closed = $false
            Method = "none"
            Reason = "Refusing to close modal because dedicated AddDownloadWindow modal container could not be resolved."
            Diagnostics = $closeDiag
        }
    }

    $curModalRid = Get-ElementRuntimeIdKey -Element $modalCur.ScopeElement
    $sameModal = $true
    if ((-not [string]::IsNullOrEmpty($ExpectedModalRuntimeId)) -and (-not [string]::IsNullOrEmpty($curModalRid))) {
        $sameModal = ($curModalRid -eq $ExpectedModalRuntimeId)
    }
    $closeDiag.sameModalMatched = $sameModal
    if (-not $sameModal) {
        return [pscustomobject]@{
            Closed = $false
            Method = "none"
            Reason = "Refusing to close modal because open modal RuntimeId ('$curModalRid') did not match confirmed submit modal ('$ExpectedModalRuntimeId')."
            Diagnostics = $closeDiag
        }
    }

    # Primary normal UI close: invoke exact enabled Cancel / Hủy button inside that same dedicated modal
    $cancelAny = Find-ExactControlsInScope -ScopeElement $modalCur.ScopeElement -Labels $Selectors.modalCancelButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -RequireEnabled $true -AllowOffscreen $true
    $cancelAnyMatches = @($cancelAny.Matches)
    if ($cancelAnyMatches.Count -eq 1) {
        $closeDiag.cancelFound = $true
        $cancelMatch = $cancelAnyMatches[0]
        $cancelVis = Test-ControlVisibleInModal -ControlElement $cancelMatch.Element -ModalScopeElement $modalCur.ScopeElement -WindowElement $WindowElement

        if (-not $cancelVis.Visible) {
            $bringCancel = Bring-ModalControlIntoView -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds -TargetLabels $Selectors.modalCancelButton -TargetControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -AllowFocusAttempt $true -AllowBoundedWheelScroll $true -ScrollDirection "up"
            $closeDiag.cancelBringIntoViewMethod = $bringCancel.method
            if ($null -ne $Steps) {
                [void]$Steps.Add("bring_modal_cancel_into_view:$($cancelMatch.Name):$($bringCancel.method)")
            }
            if ($bringCancel.ok -and $null -ne $bringCancel.match) {
                $cancelMatch = $bringCancel.match
                $modalCur = $bringCancel.modal
                $cancelVis = Test-ControlVisibleInModal -ControlElement $cancelMatch.Element -ModalScopeElement $modalCur.ScopeElement -WindowElement $WindowElement
            }
        } else {
            $closeDiag.cancelBringIntoViewMethod = "AlreadyVisible"
        }

        $reOpen = Test-AddModalStillOpen -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
        if ($reOpen.Open -and $reOpen.Modal.IsDedicatedModalContainer) {
            $reModalRid = Get-ElementRuntimeIdKey -Element $reOpen.Modal.ScopeElement
            $reSameModal = $true
            if ((-not [string]::IsNullOrEmpty($ExpectedModalRuntimeId)) -and (-not [string]::IsNullOrEmpty($reModalRid))) {
                $reSameModal = ($reModalRid -eq $ExpectedModalRuntimeId)
            }
            if ($reSameModal) {
                $cancelVisRes = Find-ExactControlsInScope -ScopeElement $reOpen.Modal.ScopeElement -Labels $Selectors.modalCancelButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -RequireEnabled $true -AllowOffscreen $false
                $cancelVisMatches = @($cancelVisRes.Matches)
                if ($cancelVisMatches.Count -eq 1) {
                    $cancelBtn = $cancelVisMatches[0]
                    $finalCancelVis = Test-ControlVisibleInModal -ControlElement $cancelBtn.Element -ModalScopeElement $reOpen.Modal.ScopeElement -WindowElement $WindowElement
                    if ($finalCancelVis.Visible) {
                        $mCancel = Invoke-UiaElement -WindowElement $WindowElement -Element $cancelBtn.Element
                        $closeDiag.cancelInvokeMethod = $mCancel
                        if ($null -ne $Steps) {
                            [void]$Steps.Add("close_confirmed_modal_cancel:$($cancelBtn.Name):$mCancel")
                        }

                        $swCloseWait = [System.Diagnostics.Stopwatch]::StartNew()
                        $retriedCancelClick = $false
                        while ($swCloseWait.ElapsedMilliseconds -lt 3000) {
                            Start-Sleep -Milliseconds 150
                            $st = Test-AddModalStillOpen -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
                            if (-not $st.Open) {
                                $alive = Test-TargetMainWindowAlive -PidFilter $PidFilter -TitlePatterns $Selectors.windowTitlePatterns
                                $closeDiag.mainWindowAliveAfterClose = $alive
                                return [pscustomobject]@{
                                    Closed = $alive
                                    Method = ("CancelButton:" + $mCancel)
                                    Reason = if ($alive) { $null } else { "VelocityDM main window closed unexpectedly when dismissing AddDownloadWindow." }
                                    Diagnostics = $closeDiag
                                }
                            }
                            if ((-not $retriedCancelClick) -and ($swCloseWait.ElapsedMilliseconds -ge 1000) -and ($mCancel -eq "InvokePattern") -and $st.Modal.IsDedicatedModalContainer) {
                                $cRetryRes = Find-ExactControlsInScope -ScopeElement $st.Modal.ScopeElement -Labels $Selectors.modalCancelButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $DashboardButtonRuntimeIds -RequireEnabled $true -AllowOffscreen $false
                                $cRetryMatches = @($cRetryRes.Matches)
                                if ($cRetryMatches.Count -eq 1) {
                                    $cRetryVis = Test-ControlVisibleInModal -ControlElement $cRetryMatches[0].Element -ModalScopeElement $st.Modal.ScopeElement -WindowElement $WindowElement
                                    if ($cRetryVis.Visible) {
                                        $retriedCancelClick = $true
                                        Bring-WindowToForeground -WindowElement $WindowElement
                                        $mCancelClick = Click-ElementCenter -Element $cRetryMatches[0].Element
                                        $closeDiag.cancelInvokeMethod = $mCancelClick
                                        if ($null -ne $Steps) {
                                            [void]$Steps.Add("close_confirmed_modal_cancel_retry:$($cRetryMatches[0].Name):$mCancelClick")
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    # Secondary normal UI close fallback: Escape key on focused native HTML <dialog> (App.tsx closes only the modal on Esc)
    $escOpen = Test-AddModalStillOpen -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
    if ($escOpen.Open -and $escOpen.Modal.IsDedicatedModalContainer) {
        $escModalRid = Get-ElementRuntimeIdKey -Element $escOpen.Modal.ScopeElement
        $escSameModal = $true
        if ((-not [string]::IsNullOrEmpty($ExpectedModalRuntimeId)) -and (-not [string]::IsNullOrEmpty($escModalRid))) {
            $escSameModal = ($escModalRid -eq $ExpectedModalRuntimeId)
        }
        if ($escSameModal) {
            $closeDiag.escapeAttempted = $true
            Bring-WindowToForeground -WindowElement $WindowElement
            try { $escOpen.Modal.ScopeElement.SetFocus() } catch {}
            Start-Sleep -Milliseconds 80
            [System.Windows.Forms.SendKeys]::SendWait("{ESC}")
            if ($null -ne $Steps) {
                [void]$Steps.Add("close_confirmed_modal_escape:ESC")
            }

            $swEscWait = [System.Diagnostics.Stopwatch]::StartNew()
            while ($swEscWait.ElapsedMilliseconds -lt 2500) {
                Start-Sleep -Milliseconds 150
                $stEsc = Test-AddModalStillOpen -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
                if (-not $stEsc.Open) {
                    $alive = Test-TargetMainWindowAlive -PidFilter $PidFilter -TitlePatterns $Selectors.windowTitlePatterns
                    $closeDiag.mainWindowAliveAfterClose = $alive
                    return [pscustomobject]@{
                        Closed = $alive
                        Method = "EscapeKey"
                        Reason = if ($alive) { $null } else { "VelocityDM main window closed unexpectedly after Escape key." }
                        Diagnostics = $closeDiag
                    }
                }
            }
        }
    }

    $aliveFinal = Test-TargetMainWindowAlive -PidFilter $PidFilter -TitlePatterns $Selectors.windowTitlePatterns
    $closeDiag.mainWindowAliveAfterClose = $aliveFinal
    return [pscustomobject]@{
        Closed = $false
        Method = "failed"
        Reason = "Confirmed AddDownloadWindow modal remained open after attempting normal UI dismissal (Cancel / Escape)."
        Diagnostics = $closeDiag
    }
}

function Find-MatchingDescendant {
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [string[]]$Labels,
        [string[]]$PreferredControlTypes = @(),
        [string[]]$RequiredControlTypes = @(),
        [string[]]$ExcludedLabels = @()
    )
    if ($null -eq $WindowElement) { return $null }
    $all = $WindowElement.FindAll(
        [System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.Condition]::TrueCondition
    )

    $candidates = New-Object System.Collections.ArrayList
    for ($i = 0; $i -lt $all.Count; $i++) {
        $el = $all.Item($i)
        try {
            $cur = $el.Current
            if ($cur.IsOffscreen) { continue }
            $name = [string]$cur.Name
            $aid = [string]$cur.AutomationId
            $help = [string]$cur.HelpText
            $ct = $cur.ControlType.ProgrammaticName

            if (@($RequiredControlTypes).Count -gt 0 -and (-not (Test-ElementInControlTypes -ControlTypeName $ct -RequiredControlTypes $RequiredControlTypes))) {
                continue
            }
            if (@($ExcludedLabels).Count -gt 0 -and (Test-ExactLabelMatch -Candidate $name -AllowedLabels $ExcludedLabels)) {
                continue
            }

            $matchedScore = 0
            foreach ($lbl in @($Labels)) {
                if ([string]::IsNullOrWhiteSpace($lbl)) { continue }
                if ($name.Equals($lbl, [System.StringComparison]::OrdinalIgnoreCase) -or $aid.Equals($lbl, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $matchedScore = [Math]::Max($matchedScore, 100)
                } elseif ($name.IndexOf($lbl, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or $aid.IndexOf($lbl, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or $help.IndexOf($lbl, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                    $matchedScore = [Math]::Max($matchedScore, 50)
                }
            }

            if ($matchedScore -gt 0) {
                if (@($PreferredControlTypes).Count -gt 0) {
                    $ctMatch = $false
                    foreach ($pct in @($PreferredControlTypes)) {
                        if ($ct -ieq $pct) { $ctMatch = $true; break }
                    }
                    if ($ctMatch) {
                        $matchedScore += 30
                    }
                }
                [void]$candidates.Add([pscustomobject]@{ Element = $el; Score = $matchedScore; Name = $name; ControlType = $ct })
            }
        } catch {
            continue
        }
    }

    if ($candidates.Count -eq 0) { return $null }
    $best = $candidates | Sort-Object -Property Score -Descending | Select-Object -First 1
    return $best.Element
}

function Wait-ForMatchingDescendant {
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [string[]]$Labels,
        [string[]]$PreferredControlTypes = @(),
        [string[]]$RequiredControlTypes = @(),
        [string[]]$ExcludedLabels = @(),
        [int]$WaitMs = 10000
    )
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $WaitMs) {
        $el = Find-MatchingDescendant -WindowElement $WindowElement -Labels $Labels -PreferredControlTypes $PreferredControlTypes -RequiredControlTypes $RequiredControlTypes -ExcludedLabels $ExcludedLabels
        if ($null -ne $el) { return $el }
        Start-Sleep -Milliseconds 150
    }
    return $null
}

function Invoke-UiaElement {
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [System.Windows.Automation.AutomationElement]$Element
    )
    Bring-WindowToForeground -WindowElement $WindowElement

    $invObj = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invObj)) {
        $invObj.Invoke()
        return "InvokePattern"
    }

    $selObj = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selObj)) {
        $selObj.Select()
        return "SelectionItemPattern"
    }

    return (Click-ElementCenter -Element $Element)
}

function Set-UiaEditText {
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [System.Windows.Automation.AutomationElement]$Element,
        [string]$TextValue
    )
    Bring-WindowToForeground -WindowElement $WindowElement

    try { $Element.SetFocus() } catch {}
    Start-Sleep -Milliseconds 80

    # Click center of edit box to guarantee WebView2 focus
    try {
        [void](Click-ElementCenter -Element $Element)
        Start-Sleep -Milliseconds 80
    } catch {}

    $vpObj = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vpObj)) {
        try {
            if (-not $vpObj.Current.IsReadOnly) {
                $vpObj.SetValue($TextValue)
                Start-Sleep -Milliseconds 80
                if ([string]$vpObj.Current.Value -eq $TextValue) {
                    return "ValuePattern"
                }
            }
        } catch {}
    }

    [System.Windows.Forms.SendKeys]::SendWait("^a")
    Start-Sleep -Milliseconds 40
    [System.Windows.Forms.SendKeys]::SendWait("{BACKSPACE}")
    Start-Sleep -Milliseconds 40
    $escaped = Escape-SendKeysText -Text $TextValue
    [System.Windows.Forms.SendKeys]::SendWait($escaped)
    return "SendKeys"
}

function Find-ComboBoxOptionListItem {
    param(
        [System.Windows.Automation.AutomationElement]$ComboBox,
        [System.Windows.Automation.AutomationElement]$ModalScope,
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [int]$PidFilter,
        [string[]]$OptionLabels,
        [string]$ExactIntegerValue = ""
    )
    $liCond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::ListItem
    )

    $searchRoots = New-Object System.Collections.ArrayList
    if ($null -ne $ComboBox) { [void]$searchRoots.Add($ComboBox) }
    if ($null -ne $ModalScope) { [void]$searchRoots.Add($ModalScope) }
    if ($null -ne $WindowElement) { [void]$searchRoots.Add($WindowElement) }

    # Chromium/WebView2 native HTML <select> popups may render in a separate same-PID popup window
    try {
        $pidSet = Get-ChildProcessIds -RootPid $PidFilter
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        if ($null -ne $root) {
            $topChildren = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
            for ($t = 0; $t -lt $topChildren.Count; $t++) {
                $tw = $topChildren.Item($t)
                try {
                    if ($PidFilter -gt 0 -and (-not $pidSet.Contains($tw.Current.ProcessId))) { continue }
                    [void]$searchRoots.Add($tw)
                } catch {}
            }
        }
    } catch {}

    foreach ($sr in $searchRoots) {
        try {
            $items = $sr.FindAll([System.Windows.Automation.TreeScope]::Descendants, $liCond)
            for ($i = 0; $i -lt $items.Count; $i++) {
                $li = $items.Item($i)
                try {
                    $nm = Get-NormalizedLabel -Text ([string]$li.Current.Name)
                    if (Test-OptionLabelMatch -Candidate $nm -AllowedLabels $OptionLabels -ExactIntegerValue $ExactIntegerValue) {
                        return $li
                    }
                } catch {}
            }
        } catch {}
    }
    return $null
}

function Select-AndVerifyModalComboBox {
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [hashtable]$Selectors,
        [int]$PidFilter,
        [string[]]$DashboardButtonRuntimeIds,
        [string[]]$SelectLabels,
        [string[]]$OptionLabels,
        [string]$ExactIntegerValue = ""
    )

    $modal = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
    if (-not $modal.Found) {
        return [pscustomobject]@{
            ok = $false
            reason = "AddDownloadWindow modal not found while locating ComboBox."
            selectedValue = ""
            beforeValue = ""
            method = "none"
            excluded = @()
        }
    }

    $cbSearch = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $SelectLabels -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $true
    if (@($cbSearch.Matches).Count -ne 1) {
        $reason = if (@($cbSearch.Matches).Count -gt 1) {
            "Ambiguous ComboBox selector: found $(@($cbSearch.Matches).Count) enabled ComboBoxes."
        } else {
            "Exact enabled ComboBox control not found in AddDownloadWindow modal."
        }
        return [pscustomobject]@{
            ok = $false
            reason = $reason
            selectedValue = ""
            beforeValue = ""
            method = "none"
            excluded = $cbSearch.Excluded
        }
    }

    $cb = $cbSearch.Matches[0].Element
    $cbName = $cbSearch.Matches[0].Name
    $beforeVal = Get-UiaComboBoxSelectedText -ComboBox $cb

    if (Test-OptionLabelMatch -Candidate $beforeVal -AllowedLabels $OptionLabels -ExactIntegerValue $ExactIntegerValue) {
        return [pscustomobject]@{
            ok = $true
            reason = $null
            comboBoxName = $cbName
            selectedValue = $beforeVal
            beforeValue = $beforeVal
            method = "AlreadySelected"
            excluded = $cbSearch.Excluded
        }
    }

    Bring-WindowToForeground -WindowElement $WindowElement

    # Strategy 1: Expand native <select> popup and select exact ListItem
    $expanded = $false
    $ecObj = $null
    try {
        if ($cb.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$ecObj)) {
            $ecObj.Expand()
            $expanded = $true
        }
    } catch {}
    if (-not $expanded) {
        try {
            [void](Click-ElementCenter -Element $cb)
            $expanded = $true
        } catch {}
    }
    Start-Sleep -Milliseconds 180

    $optItem = Find-ComboBoxOptionListItem -ComboBox $cb -ModalScope $modal.ScopeElement -WindowElement $WindowElement -PidFilter $PidFilter -OptionLabels $OptionLabels -ExactIntegerValue $ExactIntegerValue
    if ($null -ne $optItem) {
        $attemptMethod = ""
        try {
            $optRect = $optItem.Current.BoundingRectangle
            if ((-not $optItem.Current.IsOffscreen) -and (-not $optRect.IsEmpty) -and $optRect.Width -gt 0 -and $optRect.Height -gt 0) {
                $attemptMethod = Click-ElementCenter -Element $optItem
            } else {
                $attemptMethod = Invoke-UiaElement -WindowElement $WindowElement -Element $optItem
            }
        } catch {
            try {
                $attemptMethod = Invoke-UiaElement -WindowElement $WindowElement -Element $optItem
            } catch {}
        }
        Start-Sleep -Milliseconds 220

        # Reacquire ComboBox fresh after React state change and assert actual selected value
        $modalCheck = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
        if ($modalCheck.Found) {
            $reSearch = Find-ExactControlsInScope -ScopeElement $modalCheck.ScopeElement -Labels $SelectLabels -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $true
            if (@($reSearch.Matches).Count -eq 1) {
                $cbFresh = $reSearch.Matches[0].Element
                $afterVal = Get-UiaComboBoxSelectedText -ComboBox $cbFresh
                if (Test-OptionLabelMatch -Candidate $afterVal -AllowedLabels $OptionLabels -ExactIntegerValue $ExactIntegerValue) {
                    return [pscustomobject]@{
                        ok = $true
                        reason = $null
                        comboBoxName = $cbName
                        selectedValue = $afterVal
                        beforeValue = $beforeVal
                        method = ("ListItem:" + $attemptMethod)
                        excluded = $cbSearch.Excluded
                    }
                }
                # If ListItem was selected via SelectionItemPattern but dropdown remained open, commit with Enter
                try {
                    $sipObj = $null
                    if ($optItem.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sipObj)) {
                        $sipObj.Select()
                        Start-Sleep -Milliseconds 80
                        [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
                        Start-Sleep -Milliseconds 220
                    }
                } catch {}
            }
        }
    }

    # Ensure any open popup is collapsed before keyboard fallback
    try {
        $modalClean = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
        if ($modalClean.Found) {
            $cleanSearch = Find-ExactControlsInScope -ScopeElement $modalClean.ScopeElement -Labels $SelectLabels -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $true
            if (@($cleanSearch.Matches).Count -eq 1) {
                $cbClean = $cleanSearch.Matches[0].Element
                $ecClean = $null
                if ($cbClean.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$ecClean)) {
                    if ($ecClean.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) {
                        $ecClean.Collapse()
                        Start-Sleep -Milliseconds 120
                    }
                }
                $checkVal = Get-UiaComboBoxSelectedText -ComboBox $cbClean
                if (Test-OptionLabelMatch -Candidate $checkVal -AllowedLabels $OptionLabels -ExactIntegerValue $ExactIntegerValue) {
                    return [pscustomobject]@{
                        ok = $true
                        reason = $null
                        comboBoxName = $cbName
                        selectedValue = $checkVal
                        beforeValue = $beforeVal
                        method = "ListItem+Enter"
                        excluded = $cbSearch.Excluded
                    }
                }
            }
        }
    } catch {}

    # Strategy 2: Keyboard step navigation on focused native <select>
    $modalKb = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
    if ($modalKb.Found) {
        $kbSearch = Find-ExactControlsInScope -ScopeElement $modalKb.ScopeElement -Labels $SelectLabels -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $true
        if (@($kbSearch.Matches).Count -eq 1) {
            $cbKb = $kbSearch.Matches[0].Element
            try { $cbKb.SetFocus() } catch {}
            Start-Sleep -Milliseconds 100
            [System.Windows.Forms.SendKeys]::SendWait("{HOME}")
            Start-Sleep -Milliseconds 100

            for ($step = 0; $step -lt 20; $step++) {
                $curVal = Get-UiaComboBoxSelectedText -ComboBox $cbKb
                if (Test-OptionLabelMatch -Candidate $curVal -AllowedLabels $OptionLabels -ExactIntegerValue $ExactIntegerValue) {
                    [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
                    Start-Sleep -Milliseconds 220
                    break
                }
                [System.Windows.Forms.SendKeys]::SendWait("{DOWN}")
                Start-Sleep -Milliseconds 80
            }
        }
    }

    # Final mandatory reacquisition + assertion of actual selected value
    Start-Sleep -Milliseconds 150
    $finalVal = ""
    $modalFinal = Resolve-AddModalScope -WindowElement $WindowElement -Selectors $Selectors -DashboardButtonRuntimeIds $DashboardButtonRuntimeIds
    if ($modalFinal.Found) {
        $finalSearch = Find-ExactControlsInScope -ScopeElement $modalFinal.ScopeElement -Labels $SelectLabels -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $true
        if (@($finalSearch.Matches).Count -eq 1) {
            $finalVal = Get-UiaComboBoxSelectedText -ComboBox $finalSearch.Matches[0].Element
            if (Test-OptionLabelMatch -Candidate $finalVal -AllowedLabels $OptionLabels -ExactIntegerValue $ExactIntegerValue) {
                return [pscustomobject]@{
                    ok = $true
                    reason = $null
                    comboBoxName = $cbName
                    selectedValue = $finalVal
                    beforeValue = $beforeVal
                    method = "KeyboardNavigation"
                    excluded = $cbSearch.Excluded
                }
            }
        }
    }

    return [pscustomobject]@{
        ok = $false
        reason = "ComboBox '$cbName' actual selected option '$(Sanitize-EvidenceText -Text $finalVal)' did not match expected option."
        comboBoxName = $cbName
        selectedValue = $finalVal
        beforeValue = $beforeVal
        method = "failed"
        excluded = $cbSearch.Excluded
    }
}

function Get-ModalSaveToMetadata {
    param(
        [System.Windows.Automation.AutomationElement]$ScopeElement,
        [string[]]$SaveToLabels
    )
    if ($null -eq $ScopeElement) { return $null }
    try {
        $all = $ScopeElement.FindAll(
            [System.Windows.Automation.TreeScope]::Descendants,
            [System.Windows.Automation.Condition]::TrueCondition
        )
        for ($i = 0; $i -lt $all.Count; $i++) {
            $el = $all.Item($i)
            try {
                $cur = $el.Current
                if ($cur.IsOffscreen) { continue }
                $ct = $cur.ControlType.ProgrammaticName
                if ($ct -ine "ControlType.Text" -and $ct -ine "ControlType.Group" -and $ct -ine "ControlType.Custom") {
                    continue
                }
                $nm = Get-NormalizedLabel -Text ([string]$cur.Name)
                if (Test-ExactLabelMatch -Candidate $nm -AllowedLabels $SaveToLabels) {
                    for ($j = $i + 1; $j -lt [Math]::Min($all.Count, $i + 6); $j++) {
                        $nextEl = $all.Item($j)
                        try {
                            $nCur = $nextEl.Current
                            if ($nCur.IsOffscreen) { continue }
                            $nCt = $nCur.ControlType.ProgrammaticName
                            $nNm = Get-NormalizedLabel -Text ([string]$nCur.Name)
                            if ([string]::IsNullOrWhiteSpace($nNm)) { continue }
                            if (Test-ExactLabelMatch -Candidate $nNm -AllowedLabels $SaveToLabels) { continue }
                            if ($nCt -ieq "ControlType.Text" -or $nCt -ieq "ControlType.Group" -or $nCt -ieq "ControlType.Custom") {
                                return $nNm
                            }
                            break
                        } catch {}
                    }
                }
            } catch {}
        }
    } catch {}
    return $null
}

function Normalize-FsPath {
    param([string]$PathValue)
    if ([string]::IsNullOrWhiteSpace($PathValue)) { return "" }
    try {
        $full = [System.IO.Path]::GetFullPath($PathValue.Trim())
        return $full.TrimEnd('\', '/')
    } catch {
        return $PathValue.Trim().TrimEnd('\', '/')
    }
}

function Test-SavePathApproved {
    param(
        [string]$ReportedSaveTo,
        [string[]]$AllowedDirList
    )
    if ([string]::IsNullOrWhiteSpace($ReportedSaveTo)) {
        return [pscustomobject]@{ Approved = $true; ResolvedDir = $null; Reason = $null }
    }
    if ($null -eq $AllowedDirList -or @($AllowedDirList).Count -eq 0) {
        return [pscustomobject]@{ Approved = $true; ResolvedDir = $ReportedSaveTo.Trim(); Reason = $null }
    }

    $trimmed = $ReportedSaveTo.Trim()
    $isRooted = $false
    try { $isRooted = [System.IO.Path]::IsPathRooted($trimmed) } catch { $isRooted = $false }

    if ($isRooted) {
        $normReported = Normalize-FsPath -PathValue $trimmed
        foreach ($allowed in @($AllowedDirList)) {
            if ([string]::IsNullOrWhiteSpace($allowed)) { continue }
            $normAllowed = Normalize-FsPath -PathValue $allowed
            if ($normReported.Equals($normAllowed, [System.StringComparison]::OrdinalIgnoreCase)) {
                return [pscustomobject]@{ Approved = $true; ResolvedDir = $normReported; Reason = $null }
            }
        }
        return [pscustomobject]@{
            Approved = $false
            ResolvedDir = $normReported
            Reason = "AddDownloadWindow reported Save to path '$normReported' outside approved directories."
        }
    }

    foreach ($allowed in @($AllowedDirList)) {
        if ([string]::IsNullOrWhiteSpace($allowed)) { continue }
        $normAllowed = Normalize-FsPath -PathValue $allowed
        $leaf = Split-Path -Path $normAllowed -Leaf
        if ($trimmed.Equals($leaf, [System.StringComparison]::OrdinalIgnoreCase)) {
            return [pscustomobject]@{ Approved = $true; ResolvedDir = $normAllowed; Reason = $null }
        }
    }

    return [pscustomobject]@{
        Approved = $false
        ResolvedDir = $null
        Reason = "AddDownloadWindow reported Save to metadata '$trimmed' does not match any approved directory."
    }
}

function Test-TargetFileAbsent {
    param(
        [string]$TargetDir,
        [string]$FileName
    )
    if ([string]::IsNullOrWhiteSpace($TargetDir) -or [string]::IsNullOrWhiteSpace($FileName)) {
        return [pscustomobject]@{ Absent = $true; ExistingFiles = @() }
    }
    $cleanName = $FileName.Trim()
    $targetPath = Join-Path $TargetDir $cleanName
    $candidates = @(
        $targetPath,
        ($targetPath + ".part"),
        ($targetPath + ".vdm"),
        ($targetPath + ".tmp"),
        ($targetPath + ".download")
    )
    $existing = New-Object System.Collections.ArrayList
    foreach ($p in $candidates) {
        if (Test-Path -LiteralPath $p) {
            [void]$existing.Add($p)
        }
    }
    return [pscustomobject]@{
        Absent = ($existing.Count -eq 0)
        ExistingFiles = @($existing)
    }
}

function Get-UiaToggleStateText {
    param([System.Windows.Automation.AutomationElement]$Element)
    if ($null -eq $Element) { return $null }
    try {
        $tgObj = $null
        if ($Element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tgObj)) {
            return [string]$tgObj.Current.ToggleState
        }
    } catch {}
    return $null
}

function Test-ElementInPidList {
    param(
        [System.Windows.Automation.AutomationElement]$Element,
        [int[]]$PidList
    )
    if ($null -eq $Element) { return $false }
    try {
        return (@($PidList) -contains [int]$Element.Current.ProcessId)
    } catch {
        return $false
    }
}

function Get-ResumeUiState {
    # Reacquires fresh UIA elements on every call: React re-renders replace WebView2 nodes,
    # so cached AutomationElements can go stale or keep reporting a disabled state.
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [string[]]$ResumeLabels,
        [string]$FileName,
        [int[]]$PidList
    )
    $resumeAll = @()
    $resRes = Find-ExactControlsInScope -ScopeElement $WindowElement -Labels $ResumeLabels -RequiredControlTypes @("ControlType.Button") -RequireEnabled $false
    foreach ($m in @($resRes.Matches)) {
        if (Test-ElementInPidList -Element $m.Element -PidList $PidList) { $resumeAll += $m }
    }
    $resumeEnabled = @($resumeAll | Where-Object { $_.IsEnabled })

    $fileButtons = @()
    if (-not [string]::IsNullOrWhiteSpace($FileName)) {
        # DownloadList exposes the selectable filename as a <button aria-pressed> => ControlType.Button only
        $fileRes = Find-ExactControlsInScope -ScopeElement $WindowElement -Labels @($FileName) -RequiredControlTypes @("ControlType.Button") -RequireEnabled $false
        foreach ($m in @($fileRes.Matches)) {
            if (Test-ElementInPidList -Element $m.Element -PidList $PidList) { $fileButtons += $m }
        }
    }

    return [pscustomobject]@{
        ResumeAll = @($resumeAll)
        ResumeEnabled = @($resumeEnabled)
        FileButtons = @($fileButtons)
    }
}

function ConvertTo-ResumeStateEvidence {
    param($State)
    if ($null -eq $State) { return $null }
    return [ordered]@{
        resumeButtonCount = @($State.ResumeAll).Count
        enabledResumeCount = @($State.ResumeEnabled).Count
        resumeButtons = @(@($State.ResumeAll) | Select-Object -First 10 | ForEach-Object {
            [ordered]@{
                name = Sanitize-EvidenceText -Text ([string]$_.Name)
                isEnabled = [bool]$_.IsEnabled
                runtimeId = [string]$_.RuntimeId
            }
        })
        fileNameButtonCount = @($State.FileButtons).Count
        fileNameButtons = @(@($State.FileButtons) | Select-Object -First 10 | ForEach-Object {
            [ordered]@{
                name = Sanitize-EvidenceText -Text ([string]$_.Name)
                isEnabled = [bool]$_.IsEnabled
                runtimeId = [string]$_.RuntimeId
                toggleState = (Get-UiaToggleStateText -Element $_.Element)
            }
        })
    }
}

function Select-ExactFileNameButton {
    # Selects the exact, enabled filename button via UIA patterns or keyboard only (no coordinate clicks).
    param(
        [System.Windows.Automation.AutomationElement]$WindowElement,
        [System.Windows.Automation.AutomationElement]$Element
    )
    Bring-WindowToForeground -WindowElement $WindowElement
    if (-not [bool]$Element.Current.IsEnabled) {
        throw "Exact filename button is disabled; refusing to select it."
    }

    $invObj = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invObj)) {
        $invObj.Invoke()
        return "InvokePattern"
    }

    $tgObj = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tgObj)) {
        $tgObj.Toggle()
        return "TogglePattern"
    }

    if ([bool]$Element.Current.IsKeyboardFocusable) {
        $Element.SetFocus()
        Start-Sleep -Milliseconds 80
        if ([bool]$Element.Current.HasKeyboardFocus) {
            [System.Windows.Forms.SendKeys]::SendWait(" ")
            return "KeyboardFocusSpace"
        }
    }

    throw "Exact filename button exposes no Invoke/Toggle pattern and could not take keyboard focus."
}

$Selectors = Load-Selectors

# ============================================================================
# ACTION: preflight
# ============================================================================
if ($Action -eq "preflight") {
    $interactive = [Environment]::UserInteractive
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    if (-not $interactive -or $null -eq $root) {
        Write-JsonExit -ExitCode 2 -Payload ([ordered]@{
            ok = $false
            status = "BLOCKED"
            action = "preflight"
            userInteractive = $interactive
            hasDesktopRoot = ($null -ne $root)
            reason = "Interactive Windows desktop session with UI Automation root is required."
        })
    }
    Write-JsonExit -ExitCode 0 -Payload ([ordered]@{
        ok = $true
        status = "OK"
        action = "preflight"
        userInteractive = $interactive
        desktopRootName = [string]$root.Current.Name
        timestampMs = (Get-UtcEpochMs)
    })
}

# ============================================================================
# ACTION: stop-pid (stops ONLY the exact started VelocityDM PID & its children)
# ============================================================================
if ($Action -eq "stop-pid") {
    if ($TargetPid -le 0) {
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false
            status = "FAIL"
            action = "stop-pid"
            reason = "Explicit -TargetPid > 0 is required (never stops processes globally by name)."
        })
    }
    $stoppedPids = New-Object System.Collections.ArrayList
    $proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
    if ($null -eq $proc) {
        Write-JsonExit -ExitCode 0 -Payload ([ordered]@{
            ok = $true
            action = "stop-pid"
            targetPid = $TargetPid
            alreadyExited = $true
            exited = $true
            stoppedPids = @()
            remainingPids = @()
            timestampMs = (Get-UtcEpochMs)
        })
    }
    if ($proc.ProcessName -inotmatch "velocitydm") {
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false
            status = "FAIL"
            action = "stop-pid"
            targetPid = $TargetPid
            processName = $proc.ProcessName
            reason = "Refusing to stop PID $TargetPid because ProcessName '$($proc.ProcessName)' is not VelocityDM."
        })
    }

    $treePids = Get-ChildProcessIds -RootPid $TargetPid
    Stop-Process -Id $TargetPid -Force -ErrorAction SilentlyContinue
    [void]$stoppedPids.Add($TargetPid)
    foreach ($cpid in $treePids) {
        if ($cpid -eq $TargetPid) { continue }
        $childProc = Get-Process -Id $cpid -ErrorAction SilentlyContinue
        if ($null -ne $childProc) {
            Stop-Process -Id $cpid -Force -ErrorAction SilentlyContinue
            [void]$stoppedPids.Add($cpid)
        }
    }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $remainingPids = @()
    while ($sw.ElapsedMilliseconds -lt 10000) {
        $alive = New-Object System.Collections.ArrayList
        foreach ($spid in $stoppedPids) {
            if ($null -ne (Get-Process -Id $spid -ErrorAction SilentlyContinue)) {
                [void]$alive.Add($spid)
            }
        }
        $remainingPids = @($alive)
        if ($remainingPids.Count -eq 0) { break }
        $targetStill = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
        if ($null -ne $targetStill -and $targetStill.ProcessName -imatch "velocitydm") {
            Stop-Process -Id $TargetPid -Force -ErrorAction SilentlyContinue
        }
        Start-Sleep -Milliseconds 100
    }
    $targetExited = ($null -eq (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue))
    $exited = $targetExited -and ($remainingPids.Count -eq 0)

    Write-JsonExit -ExitCode $(if ($exited) { 0 } else { 1 }) -Payload ([ordered]@{
        ok = $exited
        action = "stop-pid"
        targetPid = $TargetPid
        alreadyExited = $false
        stoppedPids = @($stoppedPids)
        remainingPids = @($remainingPids)
        targetExited = $targetExited
        exited = $exited
        timestampMs = (Get-UtcEpochMs)
    })
}

# ============================================================================
# Wait for target VelocityDM window (shared by all UIA window actions)
# ============================================================================
$swWin = [System.Diagnostics.Stopwatch]::StartNew()
$MainWin = $null
while ($swWin.ElapsedMilliseconds -lt $TimeoutMs) {
    $MainWin = Find-TargetAppWindow -PidFilter $TargetPid -TitlePatterns $Selectors.windowTitlePatterns
    if ($null -ne $MainWin) { break }
    Start-Sleep -Milliseconds 150
}

if ($null -eq $MainWin) {
    $ev = Save-FailureEvidence -WindowElement $null -Reason "VelocityDM main window not found for PID $TargetPid within $TimeoutMs ms."
    Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
        ok = $false
        status = "FAIL"
        action = $Action
        targetPid = $TargetPid
        reason = "VelocityDM main window not found for PID $TargetPid within $TimeoutMs ms."
        evidence = $ev
    })
}

# ============================================================================
# ACTION: wait-window
# ============================================================================
if ($Action -eq "wait-window") {
    $r = $MainWin.Current.BoundingRectangle
    Write-JsonExit -ExitCode 0 -Payload ([ordered]@{
        ok = $true
        action = "wait-window"
        targetPid = $TargetPid
        windowPid = $MainWin.Current.ProcessId
        title = Sanitize-EvidenceText -Text ([string]$MainWin.Current.Name)
        hwnd = $MainWin.Current.NativeWindowHandle
        rect = [ordered]@{ x = $r.X; y = $r.Y; w = $r.Width; h = $r.Height }
        timestampMs = (Get-UtcEpochMs)
    })
}

# ============================================================================
# ACTION: dump-tree
# ============================================================================
if ($Action -eq "dump-tree") {
    $ev = Save-FailureEvidence -WindowElement $MainWin -Reason "Requested UIA snapshot"
    Write-JsonExit -ExitCode 0 -Payload ([ordered]@{
        ok = $true
        action = "dump-tree"
        targetPid = $TargetPid
        title = Sanitize-EvidenceText -Text ([string]$MainWin.Current.Name)
        evidence = $ev
        timestampMs = (Get-UtcEpochMs)
    })
}

# ============================================================================
# ACTION: add-download (exact production AddDownloadWindow workflow)
# ============================================================================
if ($Action -in @("add-download", "open-media-url")) {
    if ([string]::IsNullOrWhiteSpace($Url)) {
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{ ok = $false; status = "FAIL"; reason = "-Url is required for add-download." })
    }

    $steps = New-Object System.Collections.ArrayList
    $allowedDirList = @()
    if (-not [string]::IsNullOrWhiteSpace($AllowedSaveDirs)) {
        $allowedDirList = @($AllowedSaveDirs.Split([System.IO.Path]::PathSeparator) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | ForEach-Object { $_.Trim() })
    }

    # Record dashboard Add button runtime IDs BEFORE opening modal so they can NEVER be clicked as modal submit
    $dashboardAddRidsList = New-Object System.Collections.ArrayList
    $preDashBtns = Find-ExactControlsInScope -ScopeElement $MainWin -Labels $Selectors.excludedModalSubmitLabels -RequiredControlTypes @("ControlType.Button")
    foreach ($db in @($preDashBtns.Matches)) {
        if (-not [string]::IsNullOrEmpty($db.RuntimeId)) {
            [void]$dashboardAddRidsList.Add($db.RuntimeId)
        }
    }
    $dashboardAddRids = @($dashboardAddRidsList)

    # 1. Open AddDownloadWindow modal if URL Edit is not already visible
    $urlSearch = Find-ExactControlsInScope -ScopeElement $MainWin -Labels $Selectors.urlInput -RequiredControlTypes @("ControlType.Edit") -RequireEnabled $true -RequireWritableEdit $true
    if (@($urlSearch.Matches).Count -eq 0) {
        $addBtnMatch = $null
        $swOpen = [System.Diagnostics.Stopwatch]::StartNew()
        while ($swOpen.ElapsedMilliseconds -lt 8000) {
            $addSearch = Find-ExactControlsInScope -ScopeElement $MainWin -Labels $Selectors.addButton -RequiredControlTypes @("ControlType.Button") -RequireEnabled $true
            if (@($addSearch.Matches).Count -ge 1) {
                $addBtnMatch = $addSearch.Matches[0]
                break
            }
            Start-Sleep -Milliseconds 150
        }
        if ($null -eq $addBtnMatch) {
            $ev = Save-FailureEvidence -WindowElement $MainWin -Reason "Dashboard Add download button selector not found." -Diagnostics ([ordered]@{ steps = @($steps) })
            Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
                ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "addButton"; selectorsTried = $Selectors.addButton; steps = @($steps); evidence = $ev
            })
        }
        if (-not [string]::IsNullOrEmpty($addBtnMatch.RuntimeId) -and (-not ($dashboardAddRids -contains $addBtnMatch.RuntimeId))) {
            $dashboardAddRids = @($dashboardAddRids + @($addBtnMatch.RuntimeId))
        }
        $mAdd = Invoke-UiaElement -WindowElement $MainWin -Element $addBtnMatch.Element
        [void]$steps.Add("click_dashboard_add:$($addBtnMatch.Name):$mAdd")
        Start-Sleep -Milliseconds 300
    }

    # Wait for modal & exact writable URL Edit (`Download address (URL)`)
    $modal = $null
    $urlEditMatch = $null
    $urlExcluded = @()
    $swUrl = [System.Diagnostics.Stopwatch]::StartNew()
    while ($swUrl.ElapsedMilliseconds -lt 8000) {
        $modal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
        if ($modal.Found) {
            $uRes = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $Selectors.urlInput -RequiredControlTypes @("ControlType.Edit") -RequireEnabled $true -RequireWritableEdit $true
            $urlExcluded = $uRes.Excluded
            if (@($uRes.Matches).Count -eq 1) {
                $urlEditMatch = $uRes.Matches[0]
                break
            }
        }
        Start-Sleep -Milliseconds 150
    }

    if ($null -eq $urlEditMatch) {
        $modalEl = if ($null -ne $modal -and $modal.Found) { $modal.ScopeElement } else { $null }
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalEl -Reason "Exact writable modal URL Edit ('Download address (URL)') not found." -Diagnostics ([ordered]@{ steps = @($steps); excludedMatches = $urlExcluded })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "urlInput"; selectorsTried = $Selectors.urlInput; steps = @($steps); evidence = $ev
        })
    }

    # 2. Enter URL and verify value was accepted by React input
    $setMethod = Set-UiaEditText -WindowElement $MainWin -Element $urlEditMatch.Element -TextValue $Url
    [void]$steps.Add("enter_url:$($urlEditMatch.Name):$setMethod")
    Start-Sleep -Milliseconds 200

    $modalAfterUrl = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
    if ($modalAfterUrl.Found) {
        $uVerify = Find-ExactControlsInScope -ScopeElement $modalAfterUrl.ScopeElement -Labels $Selectors.urlInput -RequiredControlTypes @("ControlType.Edit") -RequireEnabled $true -RequireWritableEdit $true
        if (@($uVerify.Matches).Count -eq 1) {
            $readBackUrl = Get-ElementTextValue -Element $uVerify.Matches[0].Element
            if ($readBackUrl -ne $Url) {
                Bring-WindowToForeground -WindowElement $MainWin
                try { $uVerify.Matches[0].Element.SetFocus() } catch {}
                try { [void](Click-ElementCenter -Element $uVerify.Matches[0].Element) } catch {}
                Start-Sleep -Milliseconds 60
                [System.Windows.Forms.SendKeys]::SendWait("^a")
                Start-Sleep -Milliseconds 40
                [System.Windows.Forms.SendKeys]::SendWait("{BACKSPACE}")
                Start-Sleep -Milliseconds 40
                [System.Windows.Forms.SendKeys]::SendWait((Escape-SendKeysText -Text $Url))
                [void]$steps.Add("enter_url_retry:SendKeys")
                Start-Sleep -Milliseconds 200
            }
        }
    }

    if ($Action -eq "open-media-url") {
        $mediaModal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
        if ($mediaModal.Found -and $mediaModal.IsDedicatedModalContainer) {
            $verifiedUrl = Find-ExactControlsInScope -ScopeElement $mediaModal.ScopeElement -Labels $Selectors.urlInput -RequiredControlTypes @("ControlType.Edit") -RequireEnabled $true -RequireWritableEdit $true
            if (@($verifiedUrl.Matches).Count -eq 1 -and (Get-ElementTextValue -Element $verifiedUrl.Matches[0].Element) -ceq $Url) {
                Write-JsonExit -ExitCode 0 -Payload ([ordered]@{ ok=$true; action=$Action; urlReadBackVerified=$true; steps=@($steps) })
            }
        }
        $ev=Save-FailureEvidence -WindowElement $MainWin -Reason 'Exact media URL readback in dedicated Add modal failed.' -Diagnostics ([ordered]@{ steps=@($steps) })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{ ok=$false; action=$Action; failedSelector='mediaUrlReadBack'; evidence=$ev; steps=@($steps) })
    }

    # 3. Reacquire modal & click exact `Check link` Button
    $checkBtnMatch = $null
    $checkExcluded = @()
    $swCheck = [System.Diagnostics.Stopwatch]::StartNew()
    while ($swCheck.ElapsedMilliseconds -lt 6000) {
        $modal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
        if ($modal.Found) {
            $cRes = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $Selectors.checkLinkButton -RequiredControlTypes @("ControlType.Button") -RequireEnabled $true
            $checkExcluded = $cRes.Excluded
            if (@($cRes.Matches).Count -eq 1) {
                $checkBtnMatch = $cRes.Matches[0]
                break
            }
        }
        Start-Sleep -Milliseconds 150
    }

    if ($null -eq $checkBtnMatch) {
        $modalEl = if ($null -ne $modal -and $modal.Found) { $modal.ScopeElement } else { $null }
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalEl -Reason "Exact modal Check link button not found." -Diagnostics ([ordered]@{ steps = @($steps); excludedMatches = $checkExcluded })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "checkLinkButton"; selectorsTried = $Selectors.checkLinkButton; steps = @($steps); evidence = $ev
        })
    }
    $mCheck = Invoke-UiaElement -WindowElement $MainWin -Element $checkBtnMatch.Element
    [void]$steps.Add("click_check_link:$($checkBtnMatch.Name):$mCheck")
    Start-Sleep -Milliseconds 250

    # 4. Wait for dedicated modal & stable completed probe (When added, Connections, and real submit identity even if off-screen; NOT dashboard match or enabled commit yet)
    $probeReady = $false
    $probeWaitDiag = $null
    $stableProbePolls = 0
    $swProbe = [System.Diagnostics.Stopwatch]::StartNew()
    while ($swProbe.ElapsedMilliseconds -lt $TimeoutMs) {
        $modal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
        if ($modal.Found) {
            $wRes = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $Selectors.whenAddedSelect -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $true
            $kRes = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $Selectors.connectionsSelect -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $true
            # Post-probe readiness accepts real modal submit identity even when off-screen or disabled before choosing Start now
            $sIdentityRes = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $Selectors.modalSubmitButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $dashboardAddRids -RequireEnabled $false -AllowOffscreen $true
            $chkBusyRes = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $Selectors.checkLinkButton -RequiredControlTypes @("ControlType.Button") -RequireEnabled $false
            $saveMetaProbe = Get-ModalSaveToMetadata -ScopeElement $modal.ScopeElement -SaveToLabels $Selectors.saveToMetadataLabel

            $checkStillProbing = $false
            if (@($chkBusyRes.Matches).Count -ge 1 -and (-not $chkBusyRes.Matches[0].IsEnabled)) {
                $checkStillProbing = $true
            }

            $submitIdentityFound = (@($sIdentityRes.Matches).Count -eq 1)
            $submitIdentityMatch = if ($submitIdentityFound) { $sIdentityRes.Matches[0] } else { $null }
            $submitIsOffscreen = if ($null -ne $submitIdentityMatch) { [bool]$submitIdentityMatch.IsOffscreen } else { $null }
            $submitIsEnabled = if ($null -ne $submitIdentityMatch) { [bool]$submitIdentityMatch.IsEnabled } else { $null }

            $probeCompleted = (-not $checkStillProbing) -or ($swProbe.ElapsedMilliseconds -ge 12000 -and (-not [string]::IsNullOrWhiteSpace($saveMetaProbe)))
            $controlsReadyThisPoll = $modal.IsDedicatedModalContainer -and (@($wRes.Matches).Count -eq 1) -and (@($kRes.Matches).Count -eq 1) -and $submitIdentityFound -and $probeCompleted

            if ($controlsReadyThisPoll) {
                $stableProbePolls++
            } else {
                $stableProbePolls = 0
            }

            $probeWaitDiag = [ordered]@{
                modalScopeDedicated = [bool]$modal.IsDedicatedModalContainer
                modalScopeControlType = $modal.ScopeControlType
                whenAddedFound = (@($wRes.Matches).Count -eq 1)
                connectionsFound = (@($kRes.Matches).Count -eq 1)
                modalSubmitIdentityFound = $submitIdentityFound
                modalSubmitMatchCount = @($sIdentityRes.Matches).Count
                modalSubmitIsOffscreen = $submitIsOffscreen
                modalSubmitIsEnabled = $submitIsEnabled
                checkStillProbing = $checkStillProbing
                hasSaveToMetadata = (-not [string]::IsNullOrWhiteSpace($saveMetaProbe))
                stableProbePolls = $stableProbePolls
                submitExcluded = $sIdentityRes.Excluded
                submitControlData = if ($null -ne $submitIdentityMatch) { Get-UiaElementDiagnosticData -Element $submitIdentityMatch.Element } else { $null }
            }

            if ($stableProbePolls -ge 2) {
                $probeReady = $true
                [void]$steps.Add("post_probe_ready:dedicated_modal=True:submit_offscreen=$submitIsOffscreen:submit_enabled=$submitIsEnabled")
                break
            }
        } else {
            $stableProbePolls = 0
        }
        Start-Sleep -Milliseconds 200
    }

    if (-not $probeReady) {
        $modalEl = if ($null -ne $modal -and $modal.Found) { $modal.ScopeElement } else { $null }
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalEl -Reason "Production AddDownloadWindow dedicated modal controls (When added, Connections, and real Add to download list submit identity) did not stabilize after Check link." -Diagnostics ([ordered]@{ steps = @($steps); probeWait = $probeWaitDiag })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "postProbeModalControls"; steps = @($steps); probeWait = $probeWaitDiag; evidence = $ev
        })
    }

    # 5. Select `Start now` / `Tải ngay` in `When added` / `Khi thêm` (no default!) and ASSERT actual selected option
    $whenSelRes = Select-AndVerifyModalComboBox -WindowElement $MainWin -Selectors $Selectors -PidFilter $TargetPid -DashboardButtonRuntimeIds $dashboardAddRids -SelectLabels $Selectors.whenAddedSelect -OptionLabels $Selectors.whenAddedStartOption
    if (-not $whenSelRes.ok) {
        $modal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
        $modalEl = if ($modal.Found) { $modal.ScopeElement } else { $null }
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalEl -Reason $whenSelRes.reason -Diagnostics ([ordered]@{ steps = @($steps); whenAddedBefore = $whenSelRes.beforeValue; whenAddedActual = $whenSelRes.selectedValue; excludedMatches = $whenSelRes.excluded })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "whenAddedSelect"; selectorsTried = $Selectors.whenAddedSelect; expectedOptions = $Selectors.whenAddedStartOption; actualSelectedValue = $whenSelRes.selectedValue; steps = @($steps); evidence = $ev
        })
    }
    [void]$steps.Add("select_when_added:$($whenSelRes.comboBoxName)=$($whenSelRes.selectedValue):$($whenSelRes.method)")

    # 6. Select `8` in `Connections` / `Số kết nối` and ASSERT actual selected option
    $connOptions = New-Object System.Collections.ArrayList
    if (-not [string]::IsNullOrWhiteSpace($ConnectionsValue)) { [void]$connOptions.Add($ConnectionsValue.Trim()) }
    foreach ($co in @($Selectors.connectionsOption8)) {
        if (-not [string]::IsNullOrWhiteSpace([string]$co) -and (-not ($connOptions -contains [string]$co))) {
            [void]$connOptions.Add([string]$co)
        }
    }
    $connSelRes = Select-AndVerifyModalComboBox -WindowElement $MainWin -Selectors $Selectors -PidFilter $TargetPid -DashboardButtonRuntimeIds $dashboardAddRids -SelectLabels $Selectors.connectionsSelect -OptionLabels @($connOptions) -ExactIntegerValue $ConnectionsValue
    if (-not $connSelRes.ok) {
        $modal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
        $modalEl = if ($modal.Found) { $modal.ScopeElement } else { $null }
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalEl -Reason $connSelRes.reason -Diagnostics ([ordered]@{ steps = @($steps); connectionsBefore = $connSelRes.beforeValue; connectionsActual = $connSelRes.selectedValue; excludedMatches = $connSelRes.excluded })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "connectionsSelect"; selectorsTried = $Selectors.connectionsSelect; expectedOptions = @($connOptions); actualSelectedValue = $connSelRes.selectedValue; steps = @($steps); evidence = $ev
        })
    }
    [void]$steps.Add("select_connections:$($connSelRes.comboBoxName)=$($connSelRes.selectedValue):$($connSelRes.method)")

    # 7. Read read-only `Save to` metadata (<dt>/<dd>, NEVER edited) and enforce approved path / absent target
    $modal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
    $reportedSaveTo = if ($modal.Found) { Get-ModalSaveToMetadata -ScopeElement $modal.ScopeElement -SaveToLabels $Selectors.saveToMetadataLabel } else { $null }
    if (-not [string]::IsNullOrWhiteSpace($reportedSaveTo)) {
        [void]$steps.Add("read_save_to_metadata:$(Sanitize-EvidenceText -Text $reportedSaveTo)")
    }

    if (@($allowedDirList).Count -gt 0) {
        $saveApproval = Test-SavePathApproved -ReportedSaveTo $reportedSaveTo -AllowedDirList $allowedDirList
        if (-not $saveApproval.Approved) {
            $modalEl = if ($modal.Found) { $modal.ScopeElement } else { $null }
            $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalEl -Reason $saveApproval.Reason -Diagnostics ([ordered]@{ steps = @($steps); reportedSaveTo = $reportedSaveTo; allowedSaveDirs = $allowedDirList })
            Write-JsonExit -ExitCode 2 -Payload ([ordered]@{
                ok = $false; status = "BLOCKED"; action = "add-download"; reason = $saveApproval.Reason; reportedSaveTo = $reportedSaveTo; allowedSaveDirs = $allowedDirList; steps = @($steps); evidence = $ev
            })
        }
        $targetCheckDir = if (-not [string]::IsNullOrWhiteSpace($saveApproval.ResolvedDir)) { $saveApproval.ResolvedDir } else { $allowedDirList[0] }
        if (-not [string]::IsNullOrWhiteSpace($ExpectedFileName)) {
            $absentCheck = Test-TargetFileAbsent -TargetDir $targetCheckDir -FileName $ExpectedFileName
            if (-not $absentCheck.Absent) {
                $blockReason = "Pre-existing target file detected in Save to directory ($($absentCheck.ExistingFiles -join ', ')). Refusing to overwrite or remove existing files."
                $modalEl = if ($modal.Found) { $modal.ScopeElement } else { $null }
                $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalEl -Reason $blockReason -Diagnostics ([ordered]@{ steps = @($steps); existingFiles = $absentCheck.ExistingFiles })
                Write-JsonExit -ExitCode 2 -Payload ([ordered]@{
                    ok = $false; status = "BLOCKED"; action = "add-download"; reason = $blockReason; reportedSaveTo = $reportedSaveTo; existingFiles = $absentCheck.ExistingFiles; steps = @($steps); evidence = $ev
                })
            }
        }
    }

    # Only edit saveDirInput if explicitly requested AND an actual writable ControlType.Edit exists inside modal (never <dt>/<dd>)
    if (-not [string]::IsNullOrWhiteSpace($SaveDir) -and $modal.Found) {
        $saveEditRes = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $Selectors.saveDirInput -RequiredControlTypes @("ControlType.Edit") -RequireEnabled $true -RequireWritableEdit $true
        if (@($saveEditRes.Matches).Count -eq 1) {
            $mSave = Set-UiaEditText -WindowElement $MainWin -Element $saveEditRes.Matches[0].Element -TextValue $SaveDir
            [void]$steps.Add("set_save_dir:$($saveEditRes.Matches[0].Name):$mSave")
            Start-Sleep -Milliseconds 150
        }
    }

    # 8. Reacquire exact modal submit button (`Add to download list` / `Thêm vào danh sách tải`), bring it into view inside dedicated modal, and confirm visible + enabled
    $submitBtnMatch = $null
    $submitExcluded = @()
    $ambiguousSubmitCount = 0
    $bringIntoViewDiag = $null
    $bringIntoViewMethod = "none"
    $wasSubmitInitiallyOffscreen = $false
    $initialScrollAttempted = $false
    $focusRetryWhenEnabledAttempted = $false
    $lastSubmitControlData = $null
    $lastSubmitVisibilityReason = "not_found"
    $swSubmit = [System.Diagnostics.Stopwatch]::StartNew()

    while ($swSubmit.ElapsedMilliseconds -lt 10000) {
        $modal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
        if ($modal.Found -and $modal.IsDedicatedModalContainer) {
            $subAnyRes = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $Selectors.modalSubmitButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $dashboardAddRids -RequireEnabled $false -AllowOffscreen $true
            $submitExcluded = $subAnyRes.Excluded

            if (@($subAnyRes.Matches).Count -gt 1) {
                $ambiguousSubmitCount = @($subAnyRes.Matches).Count
                break
            }

            if (@($subAnyRes.Matches).Count -eq 1) {
                $cand = $subAnyRes.Matches[0]
                $visCheck = Test-ControlVisibleInModal -ControlElement $cand.Element -ModalScopeElement $modal.ScopeElement -WindowElement $MainWin
                $lastSubmitVisibilityReason = $visCheck.Reason
                $lastSubmitControlData = Get-UiaElementDiagnosticData -Element $cand.Element

                if (-not $visCheck.Visible) {
                    $wasSubmitInitiallyOffscreen = $true
                    if (-not $initialScrollAttempted) {
                        $initialScrollAttempted = $true
                        $bringRes = Bring-ModalControlIntoView -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids -TargetLabels $Selectors.modalSubmitButton -TargetControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -AllowFocusAttempt $true -AllowBoundedWheelScroll $true
                        $bringIntoViewDiag = $bringRes.diagnostics
                        $bringIntoViewMethod = $bringRes.method
                        if ($bringRes.ambiguousCount -gt 1) {
                            $ambiguousSubmitCount = $bringRes.ambiguousCount
                            break
                        }
                        if ($bringRes.ok -and $null -ne $bringRes.match) {
                            $cand = $bringRes.match
                            $modal = $bringRes.modal
                            $visCheck = Test-ControlVisibleInModal -ControlElement $cand.Element -ModalScopeElement $modal.ScopeElement -WindowElement $MainWin
                            $lastSubmitVisibilityReason = $visCheck.Reason
                            $lastSubmitControlData = Get-UiaElementDiagnosticData -Element $cand.Element
                            [void]$steps.Add("bring_submit_into_view:$($cand.Name):$bringIntoViewMethod")
                        } else {
                            [void]$steps.Add("bring_submit_into_view_failed:$($cand.Name):$bringIntoViewMethod")
                            if ($null -ne $bringRes.match) {
                                $cand = $bringRes.match
                                $modal = $bringRes.modal
                                $lastSubmitControlData = Get-UiaElementDiagnosticData -Element $cand.Element
                            }
                        }
                    } elseif ($cand.IsEnabled -and $cand.IsKeyboardFocusable -and (-not $focusRetryWhenEnabledAttempted)) {
                        # If button became enabled after initial attempt, allow one safe focus retry without clicking
                        $focusRetryWhenEnabledAttempted = $true
                        $bringRes2 = Bring-ModalControlIntoView -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids -TargetLabels $Selectors.modalSubmitButton -TargetControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -AllowFocusAttempt $true -AllowBoundedWheelScroll $false
                        $bringIntoViewDiag = $bringRes2.diagnostics
                        $bringIntoViewMethod = $bringRes2.method
                        if ($bringRes2.ok -and $null -ne $bringRes2.match) {
                            $cand = $bringRes2.match
                            $modal = $bringRes2.modal
                            $visCheck = Test-ControlVisibleInModal -ControlElement $cand.Element -ModalScopeElement $modal.ScopeElement -WindowElement $MainWin
                            $lastSubmitVisibilityReason = $visCheck.Reason
                            $lastSubmitControlData = Get-UiaElementDiagnosticData -Element $cand.Element
                            [void]$steps.Add("bring_submit_into_view:$($cand.Name):$bringIntoViewMethod")
                        }
                    }
                } elseif ($bringIntoViewMethod -eq "none") {
                    $bringIntoViewMethod = "AlreadyVisible"
                }

                # Confirm freshly visible inside dedicated modal AND enabled before accepting submit control
                if ($visCheck.Visible -and $cand.IsEnabled) {
                    $submitBtnMatch = $cand
                    break
                }
            }
        }
        Start-Sleep -Milliseconds 150
    }

    if ($ambiguousSubmitCount -gt 1) {
        $modalEl = if ($null -ne $modal -and $modal.Found) { $modal.ScopeElement } else { $null }
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalEl -Reason "Ambiguous modal submit button: found $ambiguousSubmitCount matching buttons inside dedicated modal." -Diagnostics ([ordered]@{ steps = @($steps); excludedMatches = $submitExcluded; scrollSupport = $bringIntoViewDiag })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "modalSubmitButton"; reason = "Ambiguous modal submit button ($ambiguousSubmitCount matches)."; steps = @($steps); evidence = $ev
        })
    }

    if ($null -eq $submitBtnMatch) {
        $modalEl = if ($null -ne $modal -and $modal.Found) { $modal.ScopeElement } else { $null }
        $modalScopeDiag = if ($null -ne $modalEl) { Get-UiaElementDiagnosticData -Element $modalEl } else { $null }
        $failDetail = if ($null -ne $bringIntoViewDiag -and $bringIntoViewDiag.Contains("scrollingUnsupported") -and $bringIntoViewDiag["scrollingUnsupported"] -and $lastSubmitVisibilityReason -ne "visible") {
            "Exact modal submit button ('Add to download list' / 'Thêm vào danh sách tải') existed in dedicated modal, remained offscreen ($lastSubmitVisibilityReason), and UIA scrolling was unsupported (ScrollItemPattern=False, modal ScrollPattern=False)."
        } elseif ($null -ne $lastSubmitControlData -and $lastSubmitVisibilityReason -ne "visible") {
            "Exact modal submit button ('Add to download list' / 'Thêm vào danh sách tải') existed in dedicated modal but remained offscreen/not visible ($lastSubmitVisibilityReason); refusing to click hidden button."
        } elseif ($null -ne $lastSubmitControlData -and $lastSubmitControlData.Contains("isEnabled") -and (-not $lastSubmitControlData["isEnabled"])) {
            "Exact modal submit button ('Add to download list' / 'Thêm vào danh sách tải') was visible in dedicated modal but remained disabled."
        } else {
            "Real modal submit button ('Add to download list' / 'Thêm vào danh sách tải') not found in dedicated modal."
        }

        $submitDiag = [ordered]@{
            steps = @($steps)
            excludedMatches = $submitExcluded
            whenAddedSelected = $whenSelRes.selectedValue
            connectionsSelected = $connSelRes.selectedValue
            visibilityReason = $lastSubmitVisibilityReason
            bringIntoViewMethod = $bringIntoViewMethod
            submitControlData = $lastSubmitControlData
            modalScopeControlData = $modalScopeDiag
            scrollSupport = $bringIntoViewDiag
        }
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalEl -Reason $failDetail -Diagnostics $submitDiag
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "modalSubmitButton"; reason = $failDetail; selectorsTried = $Selectors.modalSubmitButton; submitControlData = $lastSubmitControlData; scrollSupport = $bringIntoViewDiag; steps = @($steps); evidence = $ev
        })
    }

    # Final pre-submit re-assertion of both <select> controls and visible/enabled real submit button inside dedicated modal
    $finalWhenVal = $whenSelRes.selectedValue
    $finalConnVal = $connSelRes.selectedValue
    $modalPreSubmit = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
    if ((-not $modalPreSubmit.Found) -or (-not $modalPreSubmit.IsDedicatedModalContainer)) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -Reason "Dedicated AddDownloadWindow modal lost immediately before submit." -Diagnostics ([ordered]@{ steps = @($steps) })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "modalSubmitButton"; reason = "Dedicated modal lost before submit."; steps = @($steps); evidence = $ev
        })
    }

    $wFinalCheck = Find-ExactControlsInScope -ScopeElement $modalPreSubmit.ScopeElement -Labels $Selectors.whenAddedSelect -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $true
    if (@($wFinalCheck.Matches).Count -eq 1) {
        $finalWhenVal = Get-UiaComboBoxSelectedText -ComboBox $wFinalCheck.Matches[0].Element
        if (-not (Test-OptionLabelMatch -Candidate $finalWhenVal -AllowedLabels $Selectors.whenAddedStartOption)) {
            $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalPreSubmit.ScopeElement -Reason "When added selection reverted before submit (observed '$finalWhenVal')." -Diagnostics ([ordered]@{ steps = @($steps) })
            Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
                ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "whenAddedStartOption"; actualSelectedValue = $finalWhenVal; steps = @($steps); evidence = $ev
            })
        }
    }
    $kFinalCheck = Find-ExactControlsInScope -ScopeElement $modalPreSubmit.ScopeElement -Labels $Selectors.connectionsSelect -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $true
    if (@($kFinalCheck.Matches).Count -eq 1) {
        $finalConnVal = Get-UiaComboBoxSelectedText -ComboBox $kFinalCheck.Matches[0].Element
        if (-not (Test-OptionLabelMatch -Candidate $finalConnVal -AllowedLabels @($connOptions) -ExactIntegerValue $ConnectionsValue)) {
            $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalPreSubmit.ScopeElement -Reason "Connections selection reverted before submit (observed '$finalConnVal')." -Diagnostics ([ordered]@{ steps = @($steps) })
            Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
                ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "connectionsOption8"; actualSelectedValue = $finalConnVal; steps = @($steps); evidence = $ev
            })
        }
    }

    # Reacquire submit button one final time and strictly verify visible + enabled before invoking
    $subFinalRes = Find-ExactControlsInScope -ScopeElement $modalPreSubmit.ScopeElement -Labels $Selectors.modalSubmitButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $dashboardAddRids -RequireEnabled $true -AllowOffscreen $false
    if (@($subFinalRes.Matches).Count -ne 1) {
        $subFinalAny = Find-ExactControlsInScope -ScopeElement $modalPreSubmit.ScopeElement -Labels $Selectors.modalSubmitButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $dashboardAddRids -RequireEnabled $false -AllowOffscreen $true
        $finalBtnData = if (@($subFinalAny.Matches).Count -ge 1) { Get-UiaElementDiagnosticData -Element $subFinalAny.Matches[0].Element } else { $null }
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalPreSubmit.ScopeElement -Reason "Real modal submit button was not uniquely visible and enabled upon final pre-submit reacquisition." -Diagnostics ([ordered]@{ steps = @($steps); excludedMatches = $subFinalRes.Excluded; submitControlData = $finalBtnData; scrollSupport = $bringIntoViewDiag })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "modalSubmitButton"; reason = "Real modal submit button not visible and enabled upon final reacquisition."; submitControlData = $finalBtnData; scrollSupport = $bringIntoViewDiag; steps = @($steps); evidence = $ev
        })
    }
    $submitBtnMatch = $subFinalRes.Matches[0]
    $finalVis = Test-ControlVisibleInModal -ControlElement $submitBtnMatch.Element -ModalScopeElement $modalPreSubmit.ScopeElement -WindowElement $MainWin
    if (-not $finalVis.Visible) {
        $finalBtnData = Get-UiaElementDiagnosticData -Element $submitBtnMatch.Element
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalPreSubmit.ScopeElement -Reason "Real modal submit button failed final modal viewport visibility check ($($finalVis.Reason)); refusing to click hidden button." -Diagnostics ([ordered]@{ steps = @($steps); visibilityReason = $finalVis.Reason; submitControlData = $finalBtnData; scrollSupport = $bringIntoViewDiag })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "modalSubmitButton"; reason = "Real modal submit button failed final visibility check ($($finalVis.Reason))."; submitControlData = $finalBtnData; scrollSupport = $bringIntoViewDiag; steps = @($steps); evidence = $ev
        })
    }

    # 9. Verify clean pre-submit status, click real modal submit button ONCE (no repeat click),
    #    and confirm explicit localized acceptance status in that SAME dedicated modal (or natural modal close)
    $preSubmitModalRid = Get-ElementRuntimeIdKey -Element $modalPreSubmit.ScopeElement
    $preClickAccepted = Find-ModalExactStatusText -ModalScopeElement $modalPreSubmit.ScopeElement -StatusLabels $Selectors.modalSubmitAcceptedStatus
    if ($preClickAccepted.Found) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalPreSubmit.ScopeElement -Reason "Refusing to submit: AddDownloadWindow modal already displayed accepted status '$($preClickAccepted.MatchedText)' before submit click." -Diagnostics ([ordered]@{ steps = @($steps); preSubmitModalRuntimeId = $preSubmitModalRid })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "modalSubmitConfirmation"; reason = "Accepted status was already present in modal before submit click."; steps = @($steps); evidence = $ev
        })
    }

    $mSubmit = Invoke-UiaElement -WindowElement $MainWin -Element $submitBtnMatch.Element
    [void]$steps.Add("click_modal_submit:$($submitBtnMatch.Name):$mSubmit")

    $submitConfirmed = $false
    $submitConfirmationMode = "none"
    $submitAcceptedStatusText = $null
    $submitFailedStatusText = $null
    $sawSubmittingStatus = $false
    $controlsLockedAfterSuccess = $false
    $submitBtnDisabledObserved = $false
    $whenDisabledObserved = $false
    $connDisabledObserved = $false
    $modalClosed = $false
    $modalCloseMethod = "none"
    $modalCloseDiag = $null
    $mainWindowLostDuringConfirm = $false
    $sameModalMismatchObserved = $false

    $swConfirm = [System.Diagnostics.Stopwatch]::StartNew()
    while ($swConfirm.ElapsedMilliseconds -lt 10000) {
        Start-Sleep -Milliseconds 150

        $openCheck = Test-AddModalStillOpen -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
        if (-not $openCheck.Open) {
            if (Test-TargetMainWindowAlive -PidFilter $TargetPid -TitlePatterns $Selectors.windowTitlePatterns) {
                $submitConfirmed = $true
                $submitConfirmationMode = "modal_closed"
                $modalClosed = $true
                $modalCloseMethod = "ClosedAutomatically"
                [void]$steps.Add("modal_submit_confirmed:modal_closed")
            } else {
                $mainWindowLostDuringConfirm = $true
                [void]$steps.Add("modal_submit_failed:main_window_lost")
            }
            break
        }

        $mCheckOpen = $openCheck.Modal
        if (-not $mCheckOpen.IsDedicatedModalContainer) {
            continue
        }

        $curModalRid = Get-ElementRuntimeIdKey -Element $mCheckOpen.ScopeElement
        $isSameModal = $true
        if ((-not [string]::IsNullOrEmpty($preSubmitModalRid)) -and (-not [string]::IsNullOrEmpty($curModalRid))) {
            $isSameModal = ($curModalRid -eq $preSubmitModalRid)
        }
        if (-not $isSameModal) {
            $sameModalMismatchObserved = $true
            continue
        }

        # Fail fast if production AddDownloadWindow explicitly reports create failure (never repeat-click or synthesize acceptance)
        $failStatus = Find-ModalExactStatusText -ModalScopeElement $mCheckOpen.ScopeElement -StatusLabels $Selectors.modalSubmitFailedStatus
        if ($failStatus.Found) {
            $submitFailedStatusText = $failStatus.MatchedText
            [void]$steps.Add("modal_submit_failed_status:$submitFailedStatusText")
            break
        }

        # Track transient submitting state for diagnostics only (never counts as confirmed acceptance)
        if (-not $sawSubmittingStatus) {
            $submittingStatus = Find-ModalExactStatusText -ModalScopeElement $mCheckOpen.ScopeElement -StatusLabels $Selectors.modalSubmitSubmittingStatus
            if ($submittingStatus.Found) {
                $sawSubmittingStatus = $true
                [void]$steps.Add("modal_submit_in_progress:$($submittingStatus.MatchedText)")
            }
        }

        # Observe disabled state of submit button and selected draft controls inside this same modal
        $postSubRes = Find-ExactControlsInScope -ScopeElement $mCheckOpen.ScopeElement -Labels $Selectors.modalSubmitButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -ExcludedRuntimeIds $dashboardAddRids -RequireEnabled $false -AllowOffscreen $true
        $postWhenRes = Find-ExactControlsInScope -ScopeElement $mCheckOpen.ScopeElement -Labels $Selectors.whenAddedSelect -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $false -AllowOffscreen $true
        $postConnRes = Find-ExactControlsInScope -ScopeElement $mCheckOpen.ScopeElement -Labels $Selectors.connectionsSelect -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $false -AllowOffscreen $true

        $postSubMatches = @($postSubRes.Matches)
        $postWhenMatches = @($postWhenRes.Matches)
        $postConnMatches = @($postConnRes.Matches)

        $submitBtnDisabledObserved = ($postSubMatches.Count -eq 1) -and (-not $postSubMatches[0].IsEnabled)
        $whenDisabledObserved = ($postWhenMatches.Count -eq 0) -or (-not $postWhenMatches[0].IsEnabled)
        $connDisabledObserved = ($postConnMatches.Count -eq 0) -or (-not $postConnMatches[0].IsEnabled)
        $controlsLockedNow = $submitBtnDisabledObserved -and $whenDisabledObserved -and $connDisabledObserved

        # Recognize ONLY exact localized explicit accepted status belonging to this same modal after click,
        # preserving disabled-state protections (never accept disabled controls alone without explicit success status)
        $acceptedStatus = Find-ModalExactStatusText -ModalScopeElement $mCheckOpen.ScopeElement -StatusLabels $Selectors.modalSubmitAcceptedStatus
        if ($acceptedStatus.Found -and $controlsLockedNow) {
            $submitConfirmed = $true
            $submitConfirmationMode = "modal_accepted_status"
            $submitAcceptedStatusText = $acceptedStatus.MatchedText
            $controlsLockedAfterSuccess = $true
            [void]$steps.Add("modal_submit_confirmed:accepted_status:$submitAcceptedStatusText")
            break
        }
    }

    if (-not $submitConfirmed) {
        $modalStill = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
        $modalEl = if ($modalStill.Found) { $modalStill.ScopeElement } else { $null }
        $failReason = if (-not [string]::IsNullOrWhiteSpace($submitFailedStatusText)) {
            "AddDownloadWindow reported explicit submit failure status '$submitFailedStatusText' after clicking '$($submitBtnMatch.Name)'."
        } elseif ($mainWindowLostDuringConfirm) {
            "VelocityDM main window disappeared unexpectedly while waiting for submit confirmation after clicking '$($submitBtnMatch.Name)'."
        } elseif ($sameModalMismatchObserved) {
            "Open modal identity changed after clicking '$($submitBtnMatch.Name)'; refusing to accept status from a different modal."
        } elseif ($sawSubmittingStatus) {
            "AddDownloadWindow remained in submitting state after clicking '$($submitBtnMatch.Name)' without displaying exact localized accepted status or closing."
        } else {
            "AddDownloadWindow remained open after clicking '$($submitBtnMatch.Name)' without displaying exact localized accepted status ('Added to the download list. Follow its progress there.' / 'Đã thêm vào danh sách tải xuống. Theo dõi tiến trình ở đó.') with locked controls."
        }

        $confirmDiag = [ordered]@{
            steps = @($steps)
            whenAddedSelected = $finalWhenVal
            connectionsSelected = $finalConnVal
            reportedSaveTo = $reportedSaveTo
            bringIntoViewMethod = $bringIntoViewMethod
            scrollSupport = $bringIntoViewDiag
            preSubmitModalRuntimeId = $preSubmitModalRid
            sawSubmittingStatus = $sawSubmittingStatus
            submitFailedStatusText = $submitFailedStatusText
            submitBtnDisabledObserved = $submitBtnDisabledObserved
            whenDisabledObserved = $whenDisabledObserved
            connDisabledObserved = $connDisabledObserved
            sameModalMismatchObserved = $sameModalMismatchObserved
            mainWindowLostDuringConfirm = $mainWindowLostDuringConfirm
        }
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalEl -Reason $failReason -Diagnostics $confirmDiag
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "add-download"; failedSelector = "modalSubmitConfirmation"; reason = $failReason; clickedSubmitButton = $submitBtnMatch.Name; whenAddedSelected = $finalWhenVal; connectionsSelected = $finalConnVal; reportedSaveTo = $reportedSaveTo; submitFailedStatusText = $submitFailedStatusText; steps = @($steps); evidence = $ev
        })
    }

    # 10. On confirmed success, if the production modal remains open, close ONLY that actual modal via its normal UI
    if (-not $modalClosed) {
        $closeRes = Close-ConfirmedAddModal -WindowElement $MainWin -Selectors $Selectors -PidFilter $TargetPid -DashboardButtonRuntimeIds $dashboardAddRids -ExpectedModalRuntimeId $preSubmitModalRid -Steps $steps
        $modalClosed = [bool]$closeRes.Closed
        $modalCloseMethod = $closeRes.Method
        $modalCloseDiag = $closeRes.Diagnostics

        if (-not $modalClosed) {
            $modalStillAfterClose = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds $dashboardAddRids
            $modalElAfterClose = if ($modalStillAfterClose.Found) { $modalStillAfterClose.ScopeElement } else { $null }
            $closeFailReason = if (-not [string]::IsNullOrWhiteSpace($closeRes.Reason)) { $closeRes.Reason } else { "Confirmed AddDownloadWindow modal failed to close via normal UI." }
            $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modalElAfterClose -Reason $closeFailReason -Diagnostics ([ordered]@{
                steps = @($steps)
                submitConfirmationMode = $submitConfirmationMode
                submitAcceptedStatusText = $submitAcceptedStatusText
                controlsLockedAfterSuccess = $controlsLockedAfterSuccess
                modalClose = $modalCloseDiag
            })
            Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
                ok = $false
                status = "FAIL"
                action = "add-download"
                failedSelector = "modalCloseAfterSubmit"
                reason = $closeFailReason
                clickedSubmitButton = $submitBtnMatch.Name
                whenAddedSelected = $finalWhenVal
                connectionsSelected = $finalConnVal
                reportedSaveTo = $reportedSaveTo
                submitConfirmed = $true
                submitConfirmationMode = $submitConfirmationMode
                submitAcceptedStatusText = $submitAcceptedStatusText
                modalClosedAfterSubmit = $false
                steps = @($steps)
                evidence = $ev
            })
        }
    }

    Write-JsonExit -ExitCode 0 -Payload ([ordered]@{
        ok = $true
        action = "add-download"
        modalScope = [ordered]@{
            isDedicatedModalContainer = $modal.IsDedicatedModalContainer
            controlType = $modal.ScopeControlType
            name = $modal.ScopeName
        }
        clickedSubmitButton = $submitBtnMatch.Name
        whenAddedSelected = $finalWhenVal
        connectionsSelected = $finalConnVal
        reportedSaveTo = $reportedSaveTo
        submitConfirmed = $submitConfirmed
        submitConfirmationMode = $submitConfirmationMode
        submitAcceptedStatusText = $submitAcceptedStatusText
        submitControlsLockedAfterSuccess = $controlsLockedAfterSuccess
        modalClosedAfterSubmit = $modalClosed
        modalCloseMethod = $modalCloseMethod
        submitBringIntoView = [ordered]@{
            wasInitiallyOffscreen = $wasSubmitInitiallyOffscreen
            method = $bringIntoViewMethod
        }
        steps = @($steps)
        timestampMs = (Get-UtcEpochMs)
    })
}

# ============================================================================
# ACTION: read-status (progress percent + visible UI segments evidence)
# ============================================================================
if ($Action -eq "read-status") {
    $tree = @(Get-BoundedUiaTreeSnapshot -RootElement $MainWin -MaxElements 300)
    $percentValues = New-Object System.Collections.ArrayList
    $segmentTexts = New-Object System.Collections.ArrayList
    $statusTexts = New-Object System.Collections.ArrayList

    foreach ($node in $tree) {
        $txt = [string]$node.name
        if ([string]::IsNullOrWhiteSpace($txt)) { continue }

        $pm = [regex]::Matches($txt, '(\d{1,3}(?:\.\d+)?)\s*%')
        foreach ($m in $pm) {
            $num = [double]$m.Groups[1].Value
            if ($num -ge 0 -and $num -le 100) {
                [void]$percentValues.Add($num)
            }
        }
        foreach ($segLbl in @($Selectors.segmentIndicator)) {
            if ($txt.IndexOf($segLbl, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                [void]$segmentTexts.Add($txt)
                break
            }
        }
        foreach ($progLbl in @($Selectors.progressIndicator)) {
            if ($txt.IndexOf($progLbl, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                [void]$statusTexts.Add($txt)
                break
            }
        }
    }

    $maxPercent = if ($percentValues.Count -gt 0) { ($percentValues | Measure-Object -Maximum).Maximum } else { $null }
    Write-JsonExit -ExitCode 0 -Payload ([ordered]@{
        ok = $true
        action = "read-status"
        targetPid = $TargetPid
        maxPercent = $maxPercent
        percentSamples = @($percentValues)
        segmentTexts = @($segmentTexts | Select-Object -Unique)
        statusTexts = @($statusTexts | Select-Object -Unique | Select-Object -First 30)
        timestampMs = (Get-UtcEpochMs)
    })
}

# ============================================================================
# ACTION: resume-download (capture UI segments + click real Resume button)
# ============================================================================
if ($Action -eq "resume-download") {
    $beforeTree = @(Get-BoundedUiaTreeSnapshot -RootElement $MainWin -MaxElements 300)
    $segmentTexts = @($beforeTree | Where-Object {
        $n = [string]$_.name
        $matched = $false
        foreach ($sl in @($Selectors.segmentIndicator)) {
            if ($n.IndexOf($sl, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $matched = $true; break }
        }
        $matched
    } | Select-Object -ExpandProperty name -Unique)

    # Resume flow contract (QA-01 Session 2):
    #  - Only the exact target PID window and elements from its own process tree are considered.
    #  - Resume is matched by exact label + ControlType.Button only (never substring, never disabled).
    #  - If Resume is not uniquely enabled, the exact -ExpectedFileName <button aria-pressed> in the
    #    DownloadList is selected via UIA/keyboard; never a random ListItem/DataItem row.
    #  - Every poll and the final invoke reacquire fresh elements (React replaces WebView2 nodes).
    #  - Stale/disabled transitions are caught and recorded as local UI evidence. No direct IPC.
    $resumeTransitions = New-Object System.Collections.ArrayList
    $swResume = [System.Diagnostics.Stopwatch]::StartNew()
    $resumeBudgetMs = [Math]::Max([int]$TimeoutMs, 3000)
    $initialResumeWaitMs = [Math]::Min(5000, $resumeBudgetMs)
    $resumeSelection = [ordered]@{
        required = $false
        expectedFileName = (Sanitize-EvidenceText -Text $ExpectedFileName)
        method = $null
        attempts = 0
        toggleStateBefore = $null
        toggleStateAfter = $null
    }

    function Add-ResumeTransition {
        param([string]$Phase, [string]$EventName, [string]$Detail = "")
        [void]$resumeTransitions.Add([ordered]@{
            tMs = [long]$swResume.ElapsedMilliseconds
            phase = $Phase
            event = $EventName
            detail = (Sanitize-EvidenceText -Text $Detail -MaxLength 300)
        })
    }

    function Exit-ResumeFailure {
        param([string]$FailedSelector, [string]$Reason, $UiState = $null)
        $stateEv = ConvertTo-ResumeStateEvidence -State $UiState
        $ev = Save-FailureEvidence -WindowElement $MainWin -Reason $Reason -Diagnostics ([ordered]@{
            resumeSelection = $resumeSelection
            transitions = @($resumeTransitions)
            uiState = $stateEv
        })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false
            status = "FAIL"
            action = "resume-download"
            failedSelector = $FailedSelector
            reason = (Sanitize-EvidenceText -Text $Reason -MaxLength 500)
            selectorsTried = $Selectors.resumeButton
            resumeSelection = $resumeSelection
            transitions = @($resumeTransitions)
            uiState = $stateEv
            segmentTexts = $segmentTexts
            evidence = $ev
        })
    }

    # 1. Exact target PID window only
    $mainWinPid = -1
    try { $mainWinPid = [int]$MainWin.Current.ProcessId } catch {}
    if ($TargetPid -le 0 -or $mainWinPid -ne $TargetPid) {
        Exit-ResumeFailure -FailedSelector "targetWindow" -Reason "Resolved window PID $mainWinPid is not the exact TargetPid $TargetPid; refusing to drive Resume."
    }
    $resumePidList = @(@(Get-ChildProcessIds -RootPid $TargetPid) | ForEach-Object { [int]$_ })
    if (-not ($resumePidList -contains $TargetPid)) { $resumePidList += $TargetPid }

    # 2. Bounded initial discovery of exact Resume buttons (enabled or disabled; recorded, never clicked if disabled)
    $resumeState = $null
    $swInit = [System.Diagnostics.Stopwatch]::StartNew()
    $initialUnique = $false
    while ($true) {
        $resumeState = Get-ResumeUiState -WindowElement $MainWin -ResumeLabels $Selectors.resumeButton -FileName $ExpectedFileName -PidList $resumePidList
        $enabledCount = @($resumeState.ResumeEnabled).Count
        $totalCount = @($resumeState.ResumeAll).Count
        if ($enabledCount -eq 1) {
            $initialUnique = $true
            Add-ResumeTransition -Phase "initial" -EventName "resume_enabled_unique" -Detail "total=$totalCount"
            break
        }
        if ($totalCount -gt 0) {
            Add-ResumeTransition -Phase "initial" -EventName "resume_not_uniquely_enabled" -Detail "enabled=$enabledCount total=$totalCount"
            break
        }
        if ($swInit.ElapsedMilliseconds -ge $initialResumeWaitMs) {
            Add-ResumeTransition -Phase "initial" -EventName "resume_absent" -Detail "waitedMs=$($swInit.ElapsedMilliseconds)"
            break
        }
        Start-Sleep -Milliseconds 150
    }

    # 3. Resume not uniquely enabled: select the exact filename button, then wait for unique enabled Resume
    if (-not $initialUnique) {
        $resumeSelection.required = $true
        if ([string]::IsNullOrWhiteSpace($ExpectedFileName)) {
            Exit-ResumeFailure -FailedSelector "expectedFileName" -Reason "Resume is not uniquely enabled and -ExpectedFileName was not supplied; refusing to select any row." -UiState $resumeState
        }

        $selected = $false
        while (-not $selected) {
            # Reacquire the exact filename button within the remaining bounded budget
            $fileBtn = $null
            while ($swResume.ElapsedMilliseconds -lt $resumeBudgetMs) {
                $resumeState = Get-ResumeUiState -WindowElement $MainWin -ResumeLabels $Selectors.resumeButton -FileName $ExpectedFileName -PidList $resumePidList
                $fileCount = @($resumeState.FileButtons).Count
                if ($fileCount -eq 1) { $fileBtn = $resumeState.FileButtons[0]; break }
                if ($fileCount -gt 1) {
                    Exit-ResumeFailure -FailedSelector "fileNameButton" -Reason "Ambiguous: $fileCount exact filename buttons in target PID window; refusing to guess." -UiState $resumeState
                }
                Start-Sleep -Milliseconds 150
            }
            if ($null -eq $fileBtn) {
                Exit-ResumeFailure -FailedSelector "fileNameButton" -Reason "Exact filename button was not found in the target PID window within ${resumeBudgetMs}ms." -UiState $resumeState
            }
            if (-not $fileBtn.IsEnabled) {
                Add-ResumeTransition -Phase "select" -EventName "filename_button_disabled" -Detail ([string]$fileBtn.RuntimeId)
                Exit-ResumeFailure -FailedSelector "fileNameButton" -Reason "Exact filename button is disabled; refusing to click a disabled row." -UiState $resumeState
            }

            $toggleNow = Get-UiaToggleStateText -Element $fileBtn.Element
            if ($null -eq $resumeSelection.toggleStateBefore) { $resumeSelection.toggleStateBefore = $toggleNow }
            if ($toggleNow -eq "On") {
                # Already pressed (selected): toggling again would deselect it
                Add-ResumeTransition -Phase "select" -EventName "filename_already_pressed" -Detail ([string]$fileBtn.RuntimeId)
                if ($null -eq $resumeSelection.method) { $resumeSelection.method = "AlreadyPressed" }
                $selected = $true
                break
            }

            $resumeSelection.attempts = [int]$resumeSelection.attempts + 1
            try {
                $resumeSelection.method = Select-ExactFileNameButton -WindowElement $MainWin -Element $fileBtn.Element
                Add-ResumeTransition -Phase "select" -EventName "filename_selected" -Detail ([string]$resumeSelection.method)
                $selected = $true
            } catch [System.Windows.Automation.ElementNotEnabledException] {
                Add-ResumeTransition -Phase "select" -EventName "filename_not_enabled" -Detail $_.Exception.Message
            } catch [System.Windows.Automation.ElementNotAvailableException] {
                Add-ResumeTransition -Phase "select" -EventName "filename_stale" -Detail $_.Exception.Message
            } catch {
                Add-ResumeTransition -Phase "select" -EventName "filename_select_error" -Detail $_.Exception.Message
            }
            if (-not $selected) {
                if ($resumeSelection.attempts -ge 3 -or $swResume.ElapsedMilliseconds -ge $resumeBudgetMs) {
                    Exit-ResumeFailure -FailedSelector "fileNameButton" -Reason "Exact filename button could not be selected after $($resumeSelection.attempts) attempt(s)." -UiState $resumeState
                }
                Start-Sleep -Milliseconds 200
            }
        }

        # Bounded wait for exactly one enabled exact Resume, reacquiring each poll after React updates
        $lastEnabledCount = -1
        $resumeUniqueAfterSelect = $false
        while ($swResume.ElapsedMilliseconds -lt $resumeBudgetMs) {
            $resumeState = Get-ResumeUiState -WindowElement $MainWin -ResumeLabels $Selectors.resumeButton -FileName $ExpectedFileName -PidList $resumePidList
            $ec = @($resumeState.ResumeEnabled).Count
            if ($ec -ne $lastEnabledCount) {
                Add-ResumeTransition -Phase "wait-enabled" -EventName "enabled_count_changed" -Detail "enabled=$ec total=$(@($resumeState.ResumeAll).Count)"
                $lastEnabledCount = $ec
            }
            if ($ec -eq 1) { $resumeUniqueAfterSelect = $true; break }
            Start-Sleep -Milliseconds 150
        }
        if (@($resumeState.FileButtons).Count -eq 1) {
            $resumeSelection.toggleStateAfter = Get-UiaToggleStateText -Element $resumeState.FileButtons[0].Element
        }
        if (-not $resumeUniqueAfterSelect) {
            $why = if ($lastEnabledCount -gt 1) { "multiple ($lastEnabledCount) exact Resume buttons enabled (ambiguous)" } else { "exact Resume stayed disabled/absent" }
            Exit-ResumeFailure -FailedSelector "resumeButton" -Reason "After selecting exact filename button, $why within ${resumeBudgetMs}ms." -UiState $resumeState
        }
    }

    # 4. Reacquire immediately before invoke and catch stale/disabled transitions
    $mRes = $null
    $clickedName = ""
    $invokeAttempts = 0
    while ($null -eq $mRes) {
        $invokeAttempts++
        if ($invokeAttempts -gt 1) {
            $resumeState = Get-ResumeUiState -WindowElement $MainWin -ResumeLabels $Selectors.resumeButton -FileName $ExpectedFileName -PidList $resumePidList
        }
        $enabledNow = @($resumeState.ResumeEnabled)
        if ($enabledNow.Count -eq 1) {
            $resumeBtn = $enabledNow[0].Element
            try {
                if (-not [bool]$resumeBtn.Current.IsEnabled) {
                    throw (New-Object System.Windows.Automation.ElementNotEnabledException)
                }
                $clickedName = [string]$resumeBtn.Current.Name
                $mRes = Invoke-UiaElement -WindowElement $MainWin -Element $resumeBtn
                Add-ResumeTransition -Phase "invoke" -EventName "resume_invoked" -Detail ([string]$mRes)
            } catch [System.Windows.Automation.ElementNotEnabledException] {
                $mRes = $null
                Add-ResumeTransition -Phase "invoke" -EventName "resume_not_enabled" -Detail $_.Exception.Message
            } catch [System.Windows.Automation.ElementNotAvailableException] {
                $mRes = $null
                Add-ResumeTransition -Phase "invoke" -EventName "resume_stale" -Detail $_.Exception.Message
            } catch {
                $mRes = $null
                Add-ResumeTransition -Phase "invoke" -EventName "resume_invoke_error" -Detail $_.Exception.Message
            }
        } else {
            Add-ResumeTransition -Phase "invoke" -EventName "resume_not_uniquely_enabled" -Detail "enabled=$($enabledNow.Count) total=$(@($resumeState.ResumeAll).Count)"
        }
        if ($null -eq $mRes) {
            if ($invokeAttempts -ge 5 -or $swResume.ElapsedMilliseconds -ge $resumeBudgetMs) {
                Exit-ResumeFailure -FailedSelector "resumeButton" -Reason "Exact Resume could not be invoked while uniquely enabled after $invokeAttempts attempt(s)." -UiState $resumeState
            }
            Start-Sleep -Milliseconds 200
        }
    }

    # 5. Capture local UI state only (best-effort; never fails the action)
    $uiStateAfter = $null
    try {
        Start-Sleep -Milliseconds 400
        $postState = Get-ResumeUiState -WindowElement $MainWin -ResumeLabels $Selectors.resumeButton -FileName $ExpectedFileName -PidList $resumePidList
        $uiStateAfter = ConvertTo-ResumeStateEvidence -State $postState
        $pauseRes = Find-ExactControlsInScope -ScopeElement $MainWin -Labels $Selectors.pauseButton -RequiredControlTypes @("ControlType.Button") -RequireEnabled $false
        $uiStateAfter["pauseButtons"] = @(@($pauseRes.Matches) | Where-Object { Test-ElementInPidList -Element $_.Element -PidList $resumePidList } | Select-Object -First 10 | ForEach-Object {
            [ordered]@{ name = Sanitize-EvidenceText -Text ([string]$_.Name); isEnabled = [bool]$_.IsEnabled }
        })
    } catch {
        Add-ResumeTransition -Phase "post" -EventName "ui_state_capture_error" -Detail $_.Exception.Message
    }

    Write-JsonExit -ExitCode 0 -Payload ([ordered]@{
        ok = $true
        action = "resume-download"
        clickedButton = Sanitize-EvidenceText -Text $clickedName
        invokeMethod = $mRes
        resumeSelection = $resumeSelection
        transitions = @($resumeTransitions)
        uiStateAfter = $uiStateAfter
        segmentTexts = $segmentTexts
        timestampMs = (Get-UtcEpochMs)
    })
}

# ============================================================================
# ACTION: confirm-add-dialog (QA-02: confirm an already-open Add dialog)
# ============================================================================
if ($Action -eq "confirm-add-dialog") {
    $steps = New-Object System.Collections.ArrayList
    $modal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @()
    $scopeEl = if ($modal.Found) { $modal.ScopeElement } else { $MainWin }

    # A browser handoff makes the real modal visible before any authenticated probe.
    # Timing is measured before this action; do not treat probing or clicking as acceptance.
    $probeClicked = $false
    $ready = $false
    $waitProbe = [Diagnostics.Stopwatch]::StartNew()
    while ($waitProbe.ElapsedMilliseconds -lt $TimeoutMs) {
        $modal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @()
        if ($modal.Found -and $modal.IsDedicatedModalContainer) {
            $scopeEl = $modal.ScopeElement
            $draft = Find-ExactControlsInScope -ScopeElement $scopeEl -Labels $Selectors.whenAddedSelect -RequiredControlTypes @('ControlType.ComboBox') -RequireEnabled $true -AllowOffscreen $true
            # This draft ComboBox can exist even BEFORE a browser-handoff URL is probed.
            # Only the real post-probe result's exact Link details heading certifies readiness.
            $probeResult = Find-ModalExactStatusText -ModalScopeElement $scopeEl -StatusLabels @('Link details', 'Chi tiết liên kết')
            if ($probeResult.Found -and @($draft.Matches).Count -eq 1) { $ready = $true; break }
            if (-not $probeClicked) {
                $check = Find-ExactControlsInScope -ScopeElement $scopeEl -Labels $Selectors.checkLinkButton -RequiredControlTypes @('ControlType.Button') -RequireEnabled $true
                if (@($check.Matches).Count -eq 1) {
                    $vis = Test-ControlVisibleInModal -ControlElement $check.Matches[0].Element -ModalScopeElement $scopeEl -WindowElement $MainWin
                    if ($vis.Visible) {
                        $mProbe = Invoke-UiaElement -WindowElement $MainWin -Element $check.Matches[0].Element
                        [void]$steps.Add("click_check_link:$mProbe")
                        $probeClicked = $true
                    }
                }
            }
        }
        Start-Sleep -Milliseconds 100
    }
    if (-not $ready) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $scopeEl -Reason 'Exact Add URL modal did not expose the draft controls after Check link.' -Diagnostics ([ordered]@{ steps = @($steps); probeClicked = $probeClicked })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{ok=$false;status='FAIL';action='confirm-add-dialog';failedSelector='authenticatedProbeDraft';steps=@($steps);evidence=$ev})
    }
    $whenVisible = Bring-ModalControlIntoView -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @() -TargetLabels $Selectors.whenAddedSelect -TargetControlTypes @('ControlType.ComboBox')
    if (-not $whenVisible.ok) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $scopeEl -Reason 'When added control could not be brought into view.'
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{ok=$false;status='FAIL';action='confirm-add-dialog';failedSelector='visibleWhenAddedSelect';steps=@($steps);evidence=$ev})
    }
    $scopeEl = $whenVisible.modal.ScopeElement

    $reportedSaveTo = Get-ModalSaveToMetadata -ScopeElement $scopeEl -SaveToLabels $Selectors.saveToMetadataLabel

    # Only edit saveDirInput if explicitly supplied AND a real writable ControlType.Edit exists (never <dt>/<dd>)
    if (-not [string]::IsNullOrWhiteSpace($SaveDir)) {
        $saveEditRes = Find-ExactControlsInScope -ScopeElement $scopeEl -Labels $Selectors.saveDirInput -RequiredControlTypes @("ControlType.Edit") -RequireEnabled $true -RequireWritableEdit $true
        if (@($saveEditRes.Matches).Count -eq 1) {
            $mSave = Set-UiaEditText -WindowElement $MainWin -Element $saveEditRes.Matches[0].Element -TextValue $SaveDir
            [void]$steps.Add("set_save_dir:$($saveEditRes.Matches[0].Name):$mSave")
            Start-Sleep -Milliseconds 150
        }
    }

    # If production When added <select> is present in open AddDownloadWindow, ensure Start now / Tải ngay is selected
    $whenCheck = Find-ExactControlsInScope -ScopeElement $scopeEl -Labels $Selectors.whenAddedSelect -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $true
    $whenSelectedVal = $null
    if (@($whenCheck.Matches).Count -eq 1) {
        $whenRes = Select-AndVerifyModalComboBox -WindowElement $MainWin -Selectors $Selectors -PidFilter $TargetPid -DashboardButtonRuntimeIds @() -SelectLabels $Selectors.whenAddedSelect -OptionLabels $Selectors.whenAddedStartOption
        if (-not $whenRes.ok) {
            $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $scopeEl -Reason $whenRes.reason -Diagnostics ([ordered]@{ steps = @($steps); actualSelectedValue = $whenRes.selectedValue })
            Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
                ok = $false; status = "FAIL"; action = "confirm-add-dialog"; failedSelector = "whenAddedSelect"; actualSelectedValue = $whenRes.selectedValue; steps = @($steps); evidence = $ev
            })
        }
        $whenSelectedVal = $whenRes.selectedValue
        [void]$steps.Add("select_when_added:$($whenRes.comboBoxName)=$($whenRes.selectedValue):$($whenRes.method)")
    }

    # Wait for enabled modal submit button (prefer exact modalSubmitButton, fallback to downloadNowButton; strictly exclude dashboard Add buttons)
    $dlBtn = $null
    $dlBtnName = ""
    $confirmExcluded = @()
    $swConfirm = [System.Diagnostics.Stopwatch]::StartNew()
    while ($swConfirm.ElapsedMilliseconds -lt $TimeoutMs) {
        $modalCur = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @()
        if (-not ($modalCur.Found -and $modalCur.IsDedicatedModalContainer)) { Start-Sleep -Milliseconds 100; continue }; $curScope = $modalCur.ScopeElement

        $subRes = Find-ExactControlsInScope -ScopeElement $curScope -Labels $Selectors.modalSubmitButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -RequireEnabled $true
        if (@($subRes.Matches).Count -eq 1) {
            $dlBtn = $subRes.Matches[0].Element
            $dlBtnName = $subRes.Matches[0].Name
            break
        }
        $dnRes = Find-ExactControlsInScope -ScopeElement $curScope -Labels $Selectors.downloadNowButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -RequireEnabled $true
        $confirmExcluded = @($subRes.Excluded + $dnRes.Excluded)
        if (@($dnRes.Matches).Count -eq 1) {
            $dlBtn = $dnRes.Matches[0].Element
            $dlBtnName = $dnRes.Matches[0].Name
            break
        }
        Start-Sleep -Milliseconds 150
    }

    if ($null -eq $dlBtn) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $scopeEl -Reason "Modal submit button ('Add to download list' / 'Download now') not found or disabled in open Add dialog." -Diagnostics ([ordered]@{ steps = @($steps); excludedMatches = $confirmExcluded })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false; status = "FAIL"; action = "confirm-add-dialog"; failedSelector = "downloadNowButton"; selectorsTried = $Selectors.downloadNowButton; steps = @($steps); evidence = $ev
        })
    }

    $submitVisible = Bring-ModalControlIntoView -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @() -TargetLabels @($dlBtnName) -TargetControlTypes @('ControlType.Button') -ExcludedLabels $Selectors.excludedModalSubmitLabels
    if (-not $submitVisible.ok -or $null -eq $submitVisible.match) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $scopeEl -Reason 'Exact submit control could not be brought into view.'
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{ok=$false;status='FAIL';action='confirm-add-dialog';failedSelector='visibleSubmit';steps=@($steps);evidence=$ev})
    }
    $mDl = Invoke-UiaElement -WindowElement $MainWin -Element $submitVisible.match.Element
    [void]$steps.Add("click_download_now:$($dlBtnName):$mDl")

    Write-JsonExit -ExitCode 0 -Payload ([ordered]@{
        ok = $true
        action = "confirm-add-dialog"
        clickedSubmitButton = $dlBtnName
        whenAddedSelected = $whenSelectedVal
        reportedSaveTo = $reportedSaveTo
        steps = @($steps)
        timestampMs = (Get-UtcEpochMs)
    })
}

# ============================================================================
# ACTION: watch-add-dialog (QA-02: high-precision visible Add dialog latency watcher)
# ============================================================================
if ($Action -eq "watch-add-dialog") {
    # Signal readiness on stderr AFTER MainWin is located so caller can click
    # the browser link with zero PowerShell startup skew.
    # Filter in the accessibility provider, not via cross-process property reads
    # on every element. The URL Edit has no dashboard equivalent in this app.
    $names = [System.Windows.Automation.Condition[]]@(foreach ($label in $Selectors.urlInput) {
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $label, [System.Windows.Automation.PropertyConditionFlags]::IgnoreCase)
    })
    if ($names.Count -lt 2) { throw 'Missing exact Add URL labels' }
    $visibleUrlCondition = [System.Windows.Automation.AndCondition]::new([System.Windows.Automation.Condition[]]@(
        [System.Windows.Automation.OrCondition]::new($names),
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit),
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false)
    ))
    $desc = [System.Windows.Automation.TreeScope]::Descendants
    if ($MainWin.FindAll($desc, $visibleUrlCondition).Count -ne 0) { throw 'Add URL field was already visible before the browser click' }
    $watcherReadyEpochMs = Get-UtcEpochMs
    [Console]::Error.WriteLine("WATCHER_READY " + $watcherReadyEpochMs)
    [Console]::Error.Flush()

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $detectedMarker = $null
    $dialogVisibleEpochMs = $null
    $pollCount = 0
    $lastPollStartEpochMs = $null
    $lastPollDurationMs = $null
    $maxPollDurationMs = [long]0
    $totalPollDurationMs = [long]0

    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        $pollCount++
        $pollStartMs = Get-UtcEpochMs
        $found = $MainWin.FindAll($desc, $visibleUrlCondition)
        $el = if ($found.Count -eq 1) { $found.Item(0) } else { $null }
        $pollEndMs = Get-UtcEpochMs
        $pollDurMs = [long]([Math]::Max([long]0, ($pollEndMs - $pollStartMs)))
        $totalPollDurationMs += $pollDurMs
        if ($pollDurMs -gt $maxPollDurationMs) { $maxPollDurationMs = $pollDurMs }
        $lastPollStartEpochMs = $pollStartMs
        $lastPollDurationMs = $pollDurMs
        if ($null -ne $el) {
            try {
                $cur = $el.Current
                $r = $cur.BoundingRectangle
                $ct = $cur.ControlType.ProgrammaticName
                $nm = Get-NormalizedLabel -Text ([string]$cur.Name)
                $isExcludedDashBtn = ($ct -ieq "ControlType.Button") -and (Test-ExactLabelMatch -Candidate $nm -AllowedLabels $Selectors.excludedModalSubmitLabels)
                if ((-not $isExcludedDashBtn) -and (-not $r.IsEmpty) -and $r.Width -gt 0 -and $r.Height -gt 0 -and (-not $cur.IsOffscreen)) {
                    $dialogVisibleEpochMs = Get-UtcEpochMs
                    $detectedMarker = Sanitize-EvidenceText -Text $nm
                    break
                }
            } catch {}
        }
        Start-Sleep -Milliseconds $PollIntervalMs
    }

    $watcherObservation = [ordered]@{
        watcherReadyEpochMs = $watcherReadyEpochMs
        pollIntervalMs = $PollIntervalMs
        pollCount = $pollCount
        lastPollStartEpochMs = $lastPollStartEpochMs
        lastPollDurationMs = $lastPollDurationMs
        maxPollDurationMs = $maxPollDurationMs
        avgPollDurationMs = if ($pollCount -gt 0) { [Math]::Round(($totalPollDurationMs / [double]$pollCount), 1) } else { $null }
    }

    if ($null -eq $dialogVisibleEpochMs) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -Reason "VelocityDM visible Add dialog did not appear within $TimeoutMs ms."
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false
            status = "FAIL"
            action = "watch-add-dialog"
            dialogVisible = $false
            dialogVisibleEpochMs = $null
            watcherObservation = $watcherObservation
            selectorsTried = $Selectors.urlInput
            evidence = $ev
        })
    }

    # Capture dialog visible strings to independently inspect filename & size
    Start-Sleep -Milliseconds 150
    $tree = @(Get-BoundedUiaTreeSnapshot -RootElement $MainWin -MaxElements 250)
    $visibleTexts = @($tree | Where-Object { (-not $_.isOffscreen) -and (-not [string]::IsNullOrWhiteSpace($_.name)) } | Select-Object -ExpandProperty name -Unique)

    $editValues = New-Object System.Collections.ArrayList
    $editCond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Edit
    )
    $edits = $MainWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
    for ($i = 0; $i -lt $edits.Count; $i++) {
        $ed = $edits.Item($i)
        try {
            if ($ed.Current.IsOffscreen) { continue }
            $v = Sanitize-EvidenceText -Text (Get-ElementTextValue -Element $ed)
            [void]$editValues.Add([pscustomobject][ordered]@{
                name = Sanitize-EvidenceText -Text ([string]$ed.Current.Name)
                value = $v
            })
        } catch {}
    }

    Write-JsonExit -ExitCode 0 -Payload ([ordered]@{
        ok = $true
        action = "watch-add-dialog"
        dialogVisible = $true
        dialogVisibleEpochMs = $dialogVisibleEpochMs
        detectedMarker = $detectedMarker
        watcherObservation = $watcherObservation
        visibleTexts = $visibleTexts
        editValues = @($editValues)
    })
}

# ============================================================================
# ACTION: select-quality-and-start (QA-03: 1080p MP4 or MP3 + Modal Submit)
# ============================================================================
if ($Action -eq "select-quality-and-start") {
    $steps = New-Object System.Collections.ArrayList
    $qualityComboLabels = @('Quality', ('Ch' + [char]7845 + 't l' + [char]432 + [char]7907 + 'ng'))
    $middleDot = [char]183
    $qualityLabels = if ($QualityAction -eq 'mp3') {
        @('MP3 (Audio only)', ('MP3 (Audio only) ' + $middleDot + ' audio only'), ('MP3 (Audio only) ' + $middleDot + ' ch' + [char]7881 + ' âm thanh'))
    } else {
        @('1080p MP4 (Video + Audio)', '1080p60 MP4 (Video + Audio)', ('1080p MP4 (Video + Audio) ' + $middleDot + ' about 3 MB'))
    }
    $modal = $null
    $qualityCombined = $false
    if (-not [string]::IsNullOrWhiteSpace($Url)) {
        $expectedModal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @()
        $urlOk = $false
        if ($expectedModal.Found -and $expectedModal.IsDedicatedModalContainer) {
            $expectedEdit = Find-ExactControlsInScope -ScopeElement $expectedModal.ScopeElement -Labels $Selectors.urlInput -RequiredControlTypes @('ControlType.Edit') -RequireEnabled $true
            $urlOk = @($expectedEdit.Matches).Count -eq 1 -and (Get-ElementTextValue -Element $expectedEdit.Matches[0].Element) -ceq $Url
        }
        if (-not $urlOk) {
            $ev = Save-FailureEvidence -WindowElement $MainWin -Reason 'The active media dialog did not contain the exact expected URL.'
            Write-JsonExit -ExitCode 1 -Payload ([ordered]@{ok=$false;status='FAIL';action=$Action;failedSelector='exactMediaUrl';evidence=$ev})
        }
        [void]$steps.Add('exact_media_url_verified')
    }
    $probeClicked = $false
    $swQuality = [Diagnostics.Stopwatch]::StartNew()
    while ($swQuality.ElapsedMilliseconds -lt $TimeoutMs) {
        $modal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @()
        if ($modal.Found -and $modal.IsDedicatedModalContainer) {
            $q = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $qualityComboLabels -RequiredControlTypes @('ControlType.ComboBox') -RequireEnabled $true -AllowOffscreen $true
            if (@($q.Matches).Count -eq 1) {
                $qualityCombined = $true
                break
            }
            if (-not $probeClicked) {
                $check = Find-ExactControlsInScope -ScopeElement $modal.ScopeElement -Labels $Selectors.checkLinkButton -RequiredControlTypes @('ControlType.Button') -RequireEnabled $true
                if (@($check.Matches).Count -eq 1) {
                    $visible = Test-ControlVisibleInModal -ControlElement $check.Matches[0].Element -ModalScopeElement $modal.ScopeElement -WindowElement $MainWin
                    if ($visible.Visible) {
                        $method = Invoke-UiaElement -WindowElement $MainWin -Element $check.Matches[0].Element
                        [void]$steps.Add("check_link:$method")
                        $probeClicked = $true
                    }
                }
            }
        }
        Start-Sleep -Milliseconds 125
    }
    if (-not $qualityCombined) {
        $scope = if ($modal -and $modal.Found) { $modal.ScopeElement } else { $null }
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $scope -Reason 'Exact Quality ComboBox not available after the real Check link action.' -Diagnostics ([ordered]@{ steps = @($steps); probeClicked = $probeClicked })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{ ok = $false; status = 'FAIL'; action = 'select-quality-and-start'; failedSelector = 'qualityComboBox'; qualityAction = $QualityAction; steps = @($steps); evidence = $ev })
    }
    $qVisible = Bring-ModalControlIntoView -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @() -TargetLabels $qualityComboLabels -TargetControlTypes @('ControlType.ComboBox')
    if (-not $qVisible.ok) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modal.ScopeElement -Reason 'Quality ComboBox is not visibly reachable.' -Diagnostics ([ordered]@{ steps = @($steps) })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{ ok = $false; status = 'FAIL'; action = 'select-quality-and-start'; failedSelector = 'visibleQualityComboBox'; evidence = $ev })
    }
    $qualityRes = Select-AndVerifyModalComboBox -WindowElement $MainWin -Selectors $Selectors -PidFilter $TargetPid -DashboardButtonRuntimeIds @() -SelectLabels $qualityComboLabels -OptionLabels $qualityLabels
    if (-not $qualityRes.ok) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $modal.ScopeElement -Reason $qualityRes.reason -Diagnostics ([ordered]@{ steps = @($steps); actualSelectedValue = $qualityRes.selectedValue })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{ ok = $false; status = 'FAIL'; action = 'select-quality-and-start'; failedSelector = 'qualityOption'; qualityAction = $QualityAction; selectorsTried = $qualityLabels; evidence = $ev })
    }
    $selectedQuality = $qualityRes.selectedValue
    [void]$steps.Add("select_quality:$($selectedQuality):$($qualityRes.method)")
    $modal = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @()
    $scopeEl = $modal.ScopeElement

    # Only edit saveDirInput if explicitly supplied AND a real writable ControlType.Edit exists (never <dt>/<dd>)
    if (-not [string]::IsNullOrWhiteSpace($SaveDir)) {
        $saveEditRes = Find-ExactControlsInScope -ScopeElement $scopeEl -Labels $Selectors.saveDirInput -RequiredControlTypes @("ControlType.Edit") -RequireEnabled $true -RequireWritableEdit $true
        if (@($saveEditRes.Matches).Count -eq 1) {
            $mSave = Set-UiaEditText -WindowElement $MainWin -Element $saveEditRes.Matches[0].Element -TextValue $SaveDir
            [void]$steps.Add("set_save_dir:$($saveEditRes.Matches[0].Name):$mSave")
            Start-Sleep -Milliseconds 150
        }
    }

    # If When added <select> is present in the dialog, ensure Start now / Tải ngay is selected
    $whenCheck = Find-ExactControlsInScope -ScopeElement $scopeEl -Labels $Selectors.whenAddedSelect -RequiredControlTypes @("ControlType.ComboBox") -RequireEnabled $true
    if (@($whenCheck.Matches).Count -eq 1) {
        $whenRes = Select-AndVerifyModalComboBox -WindowElement $MainWin -Selectors $Selectors -PidFilter $TargetPid -DashboardButtonRuntimeIds @() -SelectLabels $Selectors.whenAddedSelect -OptionLabels $Selectors.whenAddedStartOption
        if (-not $whenRes.ok) {
            $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $scopeEl -Reason $whenRes.reason -Diagnostics ([ordered]@{ steps = @($steps); actualSelectedValue = $whenRes.selectedValue })
            Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
                ok = $false; status = "FAIL"; action = "select-quality-and-start"; qualityAction = $QualityAction; failedSelector = "whenAddedSelect"; steps = @($steps); evidence = $ev
            })
        }
        [void]$steps.Add("select_when_added:$($whenRes.comboBoxName)=$($whenRes.selectedValue):$($whenRes.method)")
    }

    # Strictly match enabled ControlType.Button submit excluding dashboard Add download buttons
    $dlBtn = $null
    $dlBtnName = ""
    $swQualDl = [System.Diagnostics.Stopwatch]::StartNew()
    while ($swQualDl.ElapsedMilliseconds -lt 8000) {
        $modalCur = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @()
        $curScope = if ($modalCur.Found) { $modalCur.ScopeElement } else { $MainWin }

        $subRes = Find-ExactControlsInScope -ScopeElement $curScope -Labels $Selectors.modalSubmitButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -RequireEnabled $true
        if (@($subRes.Matches).Count -eq 1) {
            $dlBtn = $subRes.Matches[0].Element
            $dlBtnName = $subRes.Matches[0].Name
            break
        }
        $dnRes = Find-ExactControlsInScope -ScopeElement $curScope -Labels $Selectors.downloadNowButton -RequiredControlTypes @("ControlType.Button") -ExcludedLabels $Selectors.excludedModalSubmitLabels -RequireEnabled $true
        if (@($dnRes.Matches).Count -eq 1) {
            $dlBtn = $dnRes.Matches[0].Element
            $dlBtnName = $dnRes.Matches[0].Name
            break
        }
        Start-Sleep -Milliseconds 150
    }

    if ($null -eq $dlBtn) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $scopeEl -Reason "Download/Submit button not found after selecting quality '$QualityAction'." -Diagnostics ([ordered]@{ steps = @($steps) })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{
            ok = $false
            status = "FAIL"
            action = "select-quality-and-start"
            qualityAction = $QualityAction
            failedSelector = "downloadNowButton"
            selectorsTried = $Selectors.downloadNowButton
            steps = @($steps)
            evidence = $ev
        })
    }

    $visibleSubmit = Bring-ModalControlIntoView -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @() -TargetLabels @($dlBtnName) -TargetControlTypes @('ControlType.Button') -ExcludedLabels $Selectors.excludedModalSubmitLabels
    if (-not $visibleSubmit.ok -or $null -eq $visibleSubmit.match) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -ModalElement $scopeEl -Reason 'Exact media submit button is not visibly reachable.'
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{ ok = $false; status = 'FAIL'; action = 'select-quality-and-start'; failedSelector = 'visibleSubmit'; evidence = $ev })
    }
    $submittedRid = Get-ElementRuntimeIdKey -Element $visibleSubmit.modal.ScopeElement
    $mDl = Invoke-UiaElement -WindowElement $MainWin -Element $visibleSubmit.match.Element
    [void]$steps.Add("click_download_now:$($dlBtnName):$mDl")
    # The accepted MP4 modal remains visible and locks its controls. Close only
    # that exact accepted modal so the subsequent MP3 panel click opens a new draft.
    $closedAfterAccepted = $false
    $closeReason = 'The exact submitted media dialog never reported acceptance.'
    $swClose = [Diagnostics.Stopwatch]::StartNew()
    while ($swClose.ElapsedMilliseconds -lt 10000) {
        $post = Resolve-AddModalScope -WindowElement $MainWin -Selectors $Selectors -DashboardButtonRuntimeIds @()
        if ($post.Found -and $post.IsDedicatedModalContainer) {
            $postRid = Get-ElementRuntimeIdKey -Element $post.ScopeElement
            if ([string]::IsNullOrWhiteSpace($submittedRid) -or $submittedRid -cne $postRid) {
                $closeReason = 'Media dialog identity changed before acceptance.'; break
            }
            $failed = Find-ModalExactStatusText -ModalScopeElement $post.ScopeElement -StatusLabels $Selectors.modalSubmitFailedStatus
            if ($failed.Found) { $closeReason = $failed.MatchedText; break }
            $accepted = Find-ModalExactStatusText -ModalScopeElement $post.ScopeElement -StatusLabels $Selectors.modalSubmitAcceptedStatus
            $locked = Find-ExactControlsInScope -ScopeElement $post.ScopeElement -Labels $Selectors.modalSubmitButton -RequiredControlTypes @('ControlType.Button') -RequireEnabled $false -AllowOffscreen $true
            if ($accepted.Found -and @($locked.Matches).Count -eq 1 -and !$locked.Matches[0].IsEnabled) {
                $close = Close-ConfirmedAddModal -WindowElement $MainWin -Selectors $Selectors -PidFilter $TargetPid -DashboardButtonRuntimeIds @() -ExpectedModalRuntimeId $submittedRid -Steps $steps
                $closedAfterAccepted = [bool]$close.Closed
                $closeReason = $close.Reason
                break
            }
        }
        Start-Sleep -Milliseconds 125
    }
    if (-not $closedAfterAccepted) {
        $ev = Save-FailureEvidence -WindowElement $MainWin -Reason $closeReason -Diagnostics ([ordered]@{ steps = @($steps) })
        Write-JsonExit -ExitCode 1 -Payload ([ordered]@{ok=$false;status='FAIL';action='select-quality-and-start';qualityAction=$QualityAction;failedSelector='confirmedModalClose';steps=@($steps);evidence=$ev})
    }

    Write-JsonExit -ExitCode 0 -Payload ([ordered]@{
        ok = $true
        action = "select-quality-and-start"
        qualityAction = $QualityAction
        selectedLabel = Sanitize-EvidenceText -Text $selectedQuality
        clickedSubmitButton = $dlBtnName
        steps = @($steps)
        timestampMs = (Get-UtcEpochMs)
    })
}
