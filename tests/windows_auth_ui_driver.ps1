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
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName UIAutomationClientsideProviders
# PowerShell hosts do not always initialize the Framework Win32 proxies. Without
# them controls can appear as unnamed panes with no Value/Invoke patterns.
[System.Windows.Automation.ClientSettings]::RegisterClientSideProviders(
  [UIAutomationClientsideProviders.UIAutomationClientSideProviders]::ClientSideProviderDescriptionTable)
$thor_deadline = [DateTime]::UtcNow.AddSeconds(30)
$thor_window = $null
do {
  # gm-auth launches its real PowerShell helper directly. Never inspect unrelated windows.
  $thor_children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $AuthProcessId" | Where-Object { $_.Name -eq 'powershell.exe' })
  foreach ($thor_child in $thor_children) {
    $thor_pidCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$thor_child.ProcessId)
    $thor_titleCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'GrayMatter Sign In')
    $thor_condition = New-Object System.Windows.Automation.AndCondition($thor_pidCondition, $thor_titleCondition)
    $thor_window = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $thor_condition)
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
  @('GrayMatterUsername', 'GrayMatter username', [System.Windows.Automation.ControlType]::Edit),
  @('GrayMatterPassword', 'Password for the selected GrayMatter instance', [System.Windows.Automation.ControlType]::Edit),
  @('GrayMatterSubmit', 'Sign In', [System.Windows.Automation.ControlType]::Button),
  @('GrayMatterCancel', 'Cancel', [System.Windows.Automation.ControlType]::Button)
)
do {
  $thor_states = @()
  foreach ($thor_requiredControl in $thor_required) {
    $thor_id = $thor_requiredControl[0]
    $thor_condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $thor_id)
    $thor_element = $thor_window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $thor_condition)
    if (-not $thor_element) {
      # .NET Framework WinForms may expose numeric Win32 AutomationIds. Its
      # explicit AccessibleName + control type is the stable fallback.
      $thor_nameCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $thor_requiredControl[1])
      $thor_typeCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $thor_requiredControl[2])
      $thor_condition = New-Object System.Windows.Automation.AndCondition($thor_nameCondition, $thor_typeCondition)
      $thor_element = $thor_window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $thor_condition)
    }
    $thor_usableControl = $thor_element -and -not $thor_element.Current.IsOffscreen -and $thor_element.Current.IsEnabled -and $thor_element.Current.BoundingRectangle.Width -gt 0 -and $thor_element.Current.BoundingRectangle.Height -gt 0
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
    $thor_rect = $thor_window.Current.BoundingRectangle
    $thor_bitmap = New-Object System.Drawing.Bitmap([int]$thor_rect.Width, [int]$thor_rect.Height)
    $thor_graphics = [System.Drawing.Graphics]::FromImage($thor_bitmap)
    $thor_dc = $thor_graphics.GetHdc()
    try {
      $thor_capture = [GrayMatterTestDesktop]::PrintWindow([IntPtr]$thor_window.Current.NativeWindowHandle, $thor_dc, 2)
    } finally { $thor_graphics.ReleaseHdc($thor_dc); $thor_graphics.Dispose() }
    try {
      if ($thor_capture) {
        $thor_folder = Join-Path $env:RUNNER_TEMP 'graymatter-signin-evidence'
        [void][System.IO.Directory]::CreateDirectory($thor_folder)
        $thor_bitmap.Save((Join-Path $thor_folder "synthetic-dialog-$AuthProcessId.png"), [System.Drawing.Imaging.ImageFormat]::Png)
      }
    } finally { $thor_bitmap.Dispose() }
  }
  $thor_descendants = $thor_window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  # Pre-input synthetic UI labels/IDs only, never ValuePattern values.
  $thor_children = @($thor_descendants | ForEach-Object { @{ class = $_.Current.ClassName; automationId = $_.Current.AutomationId; label = $_.Current.Name; type = $_.Current.ControlType.ProgrammaticName } })
  @{ status = 'failed'; stage = 'control-readiness'; controls = $thor_states; windowClass = $thor_window.Current.ClassName; children = $thor_children; syntheticWindowCaptured = $thor_capture } | ConvertTo-Json -Depth 4 -Compress
  throw 'Required sign-in controls were not visible and usable within the readiness timeout.'
}
if (-not $thor_elements['GrayMatterPassword'].Current.IsPassword) { throw 'The password control is not masked.' }
if ($thor_elements['GrayMatterSubmit'].Current.Name -ne 'Sign In' -or $thor_elements['GrayMatterCancel'].Current.Name -ne 'Cancel') { throw 'Sign-in actions are mislabeled.' }
$thor_dpi = [GrayMatterTestDesktop]::GetDpiForWindow([IntPtr]$thor_window.Current.NativeWindowHandle)
if ($Mode -eq 'SignIn') {
  foreach ($thor_pair in @(@('GrayMatterUsername', $thor_fixture.username), @('GrayMatterPassword', $thor_fixture.password))) {
    $thor_pattern = $thor_elements[$thor_pair[0]].GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    $thor_pattern.SetValue([string]$thor_pair[1])
  }
}
$thor_action = if ($Mode -eq 'Cancel') { 'GrayMatterCancel' } else { 'GrayMatterSubmit' }
$thor_elements[$thor_action].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
@{ status = 'passed'; mode = $Mode; controlsVisible = $true; passwordMasked = $true; deviceDpi = $thor_dpi; processScoped = $true } | ConvertTo-Json -Compress
