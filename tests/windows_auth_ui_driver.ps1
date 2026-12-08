param(
  [ValidateSet('Desktop', 'Cancel', 'SignIn')][string]$Mode = 'Desktop',
  [int]$AuthProcessId = 0
)
$ErrorActionPreference = 'Stop'
# Only the known test-owned helper and its children are inspected. The input
# payload is synthetic, received on private stdin and never echoed or captured.
$gm_fixture = if ($Mode -ne 'Desktop') { [Console]::In.ReadToEnd() | ConvertFrom-Json } else { $null }
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class GrayMatterFixtureWindow {
  [StructLayout(LayoutKind.Sequential)]
  public struct Bounds {
    public int Left, Top, Right, Bottom;
    public int Width { get { return Right - Left; } }
    public int Height { get { return Bottom - Top; } }
  }
  [StructLayout(LayoutKind.Sequential)] struct Point { public int X, Y; }
  public sealed class Field {
    public IntPtr Handle;
    public Bounds Rect;
    public string Kind;
  }

  delegate bool Visitor(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visitor visitor, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr root, Visitor visitor, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Bounds bounds);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr window, out Bounds bounds);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window, ref Point point);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr window, int index);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value, int size, out int needed);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, string text, uint flags, uint milliseconds, out IntPtr result);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageTimeoutW")]
  static extern IntPtr ReadButtonText(IntPtr window, uint message, IntPtr capacity, StringBuilder text, uint flags, uint milliseconds, out IntPtr result);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

  public static bool UsableDesktop() {
    if (!Environment.UserInteractive) return false;
    IntPtr desktop = OpenInputDesktop(0, false, 1);
    if (desktop == IntPtr.Zero) return false;
    try {
      int needed;
      var name = new StringBuilder(64);
      return GetUserObjectInformation(desktop, 2, name, name.Capacity * 2, out needed) &&
        name.ToString() == "Default";
    } finally { CloseDesktop(desktop); }
  }
  static uint Owner(IntPtr window) { uint owner; GetWindowThreadProcessId(window, out owner); return owner; }
  static string Title(IntPtr window) {
    var title = new StringBuilder(128);
    GetWindowText(window, title, title.Capacity);
    return title.ToString();
  }
  public static IntPtr FindForm(uint helperPid) {
    IntPtr match = IntPtr.Zero;
    EnumWindows(delegate(IntPtr window, IntPtr unused) {
      if (Owner(window) != helperPid || !IsWindowVisible(window) || Title(window) != "GrayMatter Sign In") return true;
      match = window;
      return false;
    }, IntPtr.Zero);
    return match;
  }
  public static Field[] FindFields(IntPtr form) {
    var fields = new List<Field>();
    var formOwner = Owner(form);
    Bounds body;
    Point origin = new Point();
    if (!GetClientRect(form, out body) || !ClientToScreen(form, ref origin)) return fields.ToArray();
    EnumChildWindows(form, delegate(IntPtr child, IntPtr unused) {
      if (Owner(child) != formOwner || !IsWindowVisible(child) || !IsWindowEnabled(child)) return true;
      Bounds box;
      if (!GetWindowRect(child, out box) || box.Width < 12 || box.Height < 12 ||
          box.Left < origin.X || box.Top < origin.Y ||
          box.Right > origin.X + body.Width || box.Bottom > origin.Y + body.Height) return true;
      var name = new StringBuilder(128);
      GetClassName(child, name, name.Capacity);
      string kind = null;
      if (name.ToString().StartsWith("WindowsForms10.EDIT", StringComparison.OrdinalIgnoreCase)) {
        // Check ES_PASSWORD without reading the textbox's contents.
        kind = (GetWindowLong(child, -16) & 0x20) != 0 ? "masked" : "edit";
      } else if (name.ToString().StartsWith("WindowsForms10.BUTTON", StringComparison.OrdinalIgnoreCase)) {
        // Button labels are the only child text this driver ever reads.
        var label = new StringBuilder(128);
        IntPtr result;
        if (ReadButtonText(child, 0x000D, (IntPtr) label.Capacity, label, 2, 1000, out result) != IntPtr.Zero) {
          var text = label.ToString();
          if (text == "Sign In" || text == "Cancel") kind = text;
        }
      }
      if (kind != null) fields.Add(new Field { Handle = child, Rect = box, Kind = kind });
      return true;
    }, IntPtr.Zero);
    return fields.ToArray();
  }
  public static void SetFixtureText(IntPtr form, IntPtr field, string text) {
    IntPtr result;
    if (Owner(field) != Owner(form) || SendMessageTimeout(field, 0x000C, IntPtr.Zero, text, 2, 2000, out result) == IntPtr.Zero ||
        result == IntPtr.Zero) throw new InvalidOperationException("Could not set the synthetic edit control.");
  }
  public static void ClickFixtureButton(IntPtr form, IntPtr button) {
    if (Owner(button) != Owner(form)) throw new InvalidOperationException("Button no longer belongs to the fixture.");
    SetForegroundWindow(form);
    if (!PostMessage(button, 0x00F5, IntPtr.Zero, IntPtr.Zero)) throw new InvalidOperationException("Could not invoke the synthetic button.");
  }
}
'@
if (-not [GrayMatterFixtureWindow]::UsableDesktop()) {
  @{ status = 'unavailable'; reason = 'No accessible interactive Default desktop; rendered dialog not verified.' } | ConvertTo-Json -Compress
  exit 0
}
if ($Mode -eq 'Desktop') { '{"status":"available"}'; exit 0 }
if ($AuthProcessId -le 0) { throw 'Expected the PID of the test-owned gm-auth process.' }

$gm_deadline = [DateTime]::UtcNow.AddSeconds(30)
$gm_form = [IntPtr]::Zero
$gm_fields = @()
do {
  $gm_helpers = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $AuthProcessId" | Where-Object { $_.Name -eq 'powershell.exe' })
  foreach ($gm_helper in $gm_helpers) {
    $gm_form = [GrayMatterFixtureWindow]::FindForm([uint32]$gm_helper.ProcessId)
    if ($gm_form -ne [IntPtr]::Zero) { break }
  }
  $gm_fields = if ($gm_form -ne [IntPtr]::Zero) { @([GrayMatterFixtureWindow]::FindFields($gm_form)) } else { @() }
  if (@($gm_fields).Count -ne 5) { Start-Sleep -Milliseconds 150 }
} until (@($gm_fields).Count -eq 5 -or [DateTime]::UtcNow -ge $gm_deadline)
$gm_edits = @($gm_fields | Where-Object Kind -eq 'edit' | Sort-Object { $_.Rect.Top })
$gm_password = @($gm_fields | Where-Object Kind -eq 'masked')
$gm_signIn = @($gm_fields | Where-Object Kind -eq 'Sign In')
$gm_cancel = @($gm_fields | Where-Object Kind -eq 'Cancel')
if ($gm_form -eq [IntPtr]::Zero -or $gm_edits.Count -ne 2 -or $gm_password.Count -ne 1 -or
    $gm_cancel.Count -ne 1 -or $gm_signIn.Count -ne 1 -or $gm_password[0].Rect.Top -le $gm_edits[1].Rect.Top) {
  @{ status = 'failed'; stage = 'control-readiness'; helperChildren = $gm_helpers.Count;
     fields = @($gm_fields | ForEach-Object { $_.Kind }) } | ConvertTo-Json -Compress
  throw 'The packaged sign-in window did not show its expected visible, usable controls.'
}
# Verify that the actual rendered test window is not blank before typing anything.
# Keep the bitmap entirely in memory, never save any desktop or credential screenshot.
$gm_bounds = New-Object 'GrayMatterFixtureWindow+Bounds'
if (-not [GrayMatterFixtureWindow]::GetWindowRect($gm_form, [ref]$gm_bounds)) { throw 'Could not obtain rendered form bounds.' }
$gm_bitmap = New-Object System.Drawing.Bitmap -ArgumentList $gm_bounds.Width, $gm_bounds.Height
$gm_graphics = [Drawing.Graphics]::FromImage($gm_bitmap)
$gm_dc = $gm_graphics.GetHdc()
try { $gm_rendered = [GrayMatterFixtureWindow]::PrintWindow($gm_form, $gm_dc, 2) }
finally { $gm_graphics.ReleaseHdc($gm_dc); $gm_graphics.Dispose() }
try {
  $gm_colors = New-Object 'System.Collections.Generic.HashSet[int]'
  for ($gm_y = 35; $gm_y -lt $gm_bitmap.Height - 12; $gm_y += 4) {
    for ($gm_x = 12; $gm_x -lt $gm_bitmap.Width - 12; $gm_x += 4) {
      [void]$gm_colors.Add($gm_bitmap.GetPixel($gm_x, $gm_y).ToArgb())
    }
  }
  if (-not $gm_rendered -or $gm_colors.Count -lt 4) { throw 'The actual pre-input credential dialog rendered blank.' }
} finally { $gm_bitmap.Dispose() }

$gm_dpi = [GrayMatterFixtureWindow]::GetDpiForWindow($gm_form)
if ($Mode -eq 'SignIn') {
  [GrayMatterFixtureWindow]::SetFixtureText($gm_form, $gm_edits[1].Handle, [string]$gm_fixture.username)
  [GrayMatterFixtureWindow]::SetFixtureText($gm_form, $gm_password[0].Handle, [string]$gm_fixture.password)
}
$gm_button = if ($Mode -eq 'Cancel') { $gm_cancel[0] } else { $gm_signIn[0] }
[GrayMatterFixtureWindow]::ClickFixtureButton($gm_form, $gm_button.Handle)
@{ status = 'passed'; mode = $Mode; controlsVisible = $true; passwordMasked = $true; rendered = $true;
   deviceDpi = $gm_dpi; processScoped = $true } | ConvertTo-Json -Compress
