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
foreach ($thor_id in @('GrayMatterUsername', 'GrayMatterPassword', 'GrayMatterSubmit', 'GrayMatterCancel')) {
  $thor_condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $thor_id)
  $thor_element = $thor_window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $thor_condition)
  if (-not $thor_element -or $thor_element.Current.IsOffscreen -or -not $thor_element.Current.IsEnabled -or $thor_element.Current.BoundingRectangle.Width -le 0 -or $thor_element.Current.BoundingRectangle.Height -le 0) {
    throw "Required sign-in control is not visible and usable: $thor_id"
  }
  $thor_elements[$thor_id] = $thor_element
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
