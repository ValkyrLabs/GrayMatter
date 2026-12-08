param(
  [ValidateSet('Desktop', 'Cancel', 'SignIn')][string]$Mode = 'Desktop',
  [int]$AuthProcessId = 0
)
$ErrorActionPreference = 'Stop'
# Inputs are synthetic fixture values on private stdin, never command-line credentials.
$thor_fixture = if ($Mode -ne 'Desktop') { [Console]::In.ReadToEnd() | ConvertFrom-Json } else { $null }
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class GrayMatterTestDesktop {
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value, int size, out int needed);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
}
'@
$thor_desktop = [GrayMatterTestDesktop]::OpenInputDesktop(0, $false, 1)
$thor_name = New-Object System.Text.StringBuilder(256)
$thor_needed = 0
$thor_usable = [Environment]::UserInteractive -and $thor_desktop -ne [IntPtr]::Zero
if ($thor_usable) {
  $thor_usable = [GrayMatterTestDesktop]::GetUserObjectInformation($thor_desktop, 2, $thor_name, 512, [ref]$thor_needed) -and $thor_name.ToString() -eq 'Default'
}
if ($thor_desktop -ne [IntPtr]::Zero) { [void][GrayMatterTestDesktop]::CloseDesktop($thor_desktop) }
if (-not $thor_usable) {
  @{ status = 'unavailable'; reason = 'No accessible interactive Default desktop; rendered dialog not verified.' } | ConvertTo-Json -Compress
  exit 0
}
if ($Mode -eq 'Desktop') { '{"status":"available"}'; exit 0 }
# Use Windows' native UIA client, not the Framework compatibility proxy loader.
# Property IDs and pattern IDs are the documented UIAutomationClient.h constants.
# CUIAutomation has no required ProgID/IDispatch. Import the OS type library
# with the runner's existing Windows SDK so the real IUnknown interfaces are
# strongly typed; do not substitute a fake accessibility provider.
$thor_sdkRoot = Join-Path ${env:ProgramFiles(x86)} 'Microsoft SDKs\Windows'
$thor_tlbimp = Get-ChildItem $thor_sdkRoot -Filter TlbImp.exe -Recurse | Where-Object { $_.FullName -match '\\x64\\TlbImp.exe$' } | Select-Object -First 1
if (-not $thor_tlbimp) { throw 'Windows SDK x64 TlbImp is required for the native UI Automation regression.' }
$thor_interop = Join-Path ([System.IO.Path]::GetTempPath()) "GrayMatterWindowsUIA-$PID.dll"
& $thor_tlbimp.FullName (Join-Path $env:WINDIR 'System32\UIAutomationCore.dll') "/out:$thor_interop" /namespace:GrayMatterWindowsUIA /silent | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'The Windows UI Automation type library could not be imported.' }
Add-Type -Path $thor_interop
$thor_uia = [GrayMatterWindowsUIA.IUIAutomation](New-Object GrayMatterWindowsUIA.CUIAutomationClass)
$thor_deadline = [DateTime]::UtcNow.AddSeconds(30)
$thor_window = $null
do {
  # gm-auth launches its real PowerShell helper directly. Never inspect unrelated windows.
  $thor_children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $AuthProcessId" | Where-Object { $_.Name -eq 'powershell.exe' })
  foreach ($thor_child in $thor_children) {
    $thor_pidCondition = $thor_uia.CreatePropertyCondition(30002, [int]$thor_child.ProcessId)
    $thor_titleCondition = $thor_uia.CreatePropertyCondition(30005, 'GrayMatter Sign In')
    $thor_condition = $thor_uia.CreateAndCondition([GrayMatterWindowsUIA.IUIAutomationCondition]$thor_pidCondition, [GrayMatterWindowsUIA.IUIAutomationCondition]$thor_titleCondition)
    $thor_window = $thor_uia.GetRootElement().FindFirst(2, $thor_condition)
    if ($thor_window) { break }
  }
  if (-not $thor_window) { Start-Sleep -Milliseconds 150 }
} until ($thor_window -or [DateTime]::UtcNow -ge $thor_deadline)
if (-not $thor_window) {
  @{ status = 'failed'; stage = 'window-readiness'; helperChildren = $thor_children.Count; authRunning = [bool](Get-Process -Id $AuthProcessId -ErrorAction SilentlyContinue) } | ConvertTo-Json -Compress
  throw 'The shipped launcher did not show its sign-in window within 30 seconds.'
}
$thor_elements = @{}
$thor_required = @(
  @('GrayMatterUsername', 'GrayMatter username', 50004),
  @('GrayMatterPassword', 'Password for the selected GrayMatter instance', 50004),
  @('GrayMatterSubmit', 'Sign In', 50000),
  @('GrayMatterCancel', 'Cancel', 50000)
)
do {
  $thor_states = @()
  foreach ($thor_requiredControl in $thor_required) {
    $thor_id = $thor_requiredControl[0]
    $thor_condition = $thor_uia.CreatePropertyCondition(30011, $thor_id)
    $thor_element = $thor_window.FindFirst(4, $thor_condition)
    if (-not $thor_element) {
      # .NET Framework WinForms may expose numeric Win32 AutomationIds. Its
      # explicit AccessibleName + control type is the stable fallback.
      $thor_nameCondition = $thor_uia.CreatePropertyCondition(30005, $thor_requiredControl[1])
      $thor_typeCondition = $thor_uia.CreatePropertyCondition(30003, [int]$thor_requiredControl[2])
      $thor_condition = $thor_uia.CreateAndCondition([GrayMatterWindowsUIA.IUIAutomationCondition]$thor_nameCondition, [GrayMatterWindowsUIA.IUIAutomationCondition]$thor_typeCondition)
      $thor_element = $thor_window.FindFirst(4, $thor_condition)
    }
    $thor_rect = if ($thor_element) { @($thor_element.GetCurrentPropertyValue(30001)) } else { @(0, 0, 0, 0) }
    $thor_usableControl = $thor_element -and -not $thor_element.CurrentIsOffscreen -and $thor_element.CurrentIsEnabled -and $thor_rect[2] -gt 0 -and $thor_rect[3] -gt 0
    $thor_states += @{ control = $thor_id; found = [bool]$thor_element; usable = [bool]$thor_usableControl }
    if ($thor_usableControl) { $thor_elements[$thor_id] = $thor_element }
  }
  if ($thor_elements.Count -lt 4) { Start-Sleep -Milliseconds 150 }
} until ($thor_elements.Count -eq 4 -or [DateTime]::UtcNow -ge $thor_deadline)
if ($thor_elements.Count -ne 4) {
  # Capture only this synthetic, pre-input form, never the desktop or other apps.
  $thor_capture = $false
  if ($env:RUNNER_TEMP) {
    Add-Type -AssemblyName System.Drawing
    $thor_rect = @($thor_window.GetCurrentPropertyValue(30001))
    $thor_bitmap = New-Object System.Drawing.Bitmap([int]$thor_rect[2], [int]$thor_rect[3])
    $thor_graphics = [System.Drawing.Graphics]::FromImage($thor_bitmap)
    $thor_dc = $thor_graphics.GetHdc()
    try {
      $thor_capture = [GrayMatterTestDesktop]::PrintWindow([IntPtr]$thor_window.CurrentNativeWindowHandle, $thor_dc, 2)
    } finally { $thor_graphics.ReleaseHdc($thor_dc); $thor_graphics.Dispose() }
    try {
      if ($thor_capture) {
        $thor_folder = Join-Path $env:RUNNER_TEMP 'graymatter-signin-evidence'
        [void][System.IO.Directory]::CreateDirectory($thor_folder)
        $thor_bitmap.Save((Join-Path $thor_folder "synthetic-dialog-$AuthProcessId.png"), [System.Drawing.Imaging.ImageFormat]::Png)
      }
    } finally { $thor_bitmap.Dispose() }
  }
  $thor_descendants = $thor_window.FindAll(4, $thor_uia.CreateTrueCondition())
  # Pre-input synthetic UI labels/IDs only, never ValuePattern values.
  $thor_children = @(for ($thor_i = 0; $thor_i -lt $thor_descendants.Length; $thor_i++) { $thor_item = $thor_descendants.GetElement($thor_i); @{ class = $thor_item.CurrentClassName; automationId = $thor_item.CurrentAutomationId; label = $thor_item.CurrentName; type = $thor_item.CurrentControlType } })
  @{ status = 'failed'; stage = 'control-readiness'; controls = $thor_states; windowClass = $thor_window.CurrentClassName; children = $thor_children; syntheticWindowCaptured = $thor_capture } | ConvertTo-Json -Depth 4 -Compress
  throw 'Required sign-in controls were not visible and usable within the readiness timeout.'
}
if (-not $thor_elements['GrayMatterPassword'].CurrentIsPassword) { throw 'The password control is not masked.' }
if ($thor_elements['GrayMatterSubmit'].CurrentName -ne 'Sign In' -or $thor_elements['GrayMatterCancel'].CurrentName -ne 'Cancel') { throw 'Sign-in actions are mislabeled.' }
$thor_dpi = [GrayMatterTestDesktop]::GetDpiForWindow([IntPtr]$thor_window.CurrentNativeWindowHandle)
if ($Mode -eq 'SignIn') {
  foreach ($thor_pair in @(@('GrayMatterUsername', $thor_fixture.username), @('GrayMatterPassword', $thor_fixture.password))) {
    $thor_pattern = [GrayMatterWindowsUIA.IUIAutomationValuePattern]$thor_elements[$thor_pair[0]].GetCurrentPattern(10002)
    $thor_pattern.SetValue([string]$thor_pair[1])
  }
}
$thor_action = if ($Mode -eq 'Cancel') { 'GrayMatterCancel' } else { 'GrayMatterSubmit' }
$thor_invoke = [GrayMatterWindowsUIA.IUIAutomationInvokePattern]$thor_elements[$thor_action].GetCurrentPattern(10000)
$thor_invoke.Invoke()
@{ status = 'passed'; mode = $Mode; controlsVisible = $true; passwordMasked = $true; deviceDpi = $thor_dpi; processScoped = $true } | ConvertTo-Json -Compress
