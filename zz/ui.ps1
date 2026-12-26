param([string]$name)
Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition @'
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public class U { public delegate bool P(IntPtr h, IntPtr l);
[DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l); [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n); [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetDlgItemText(IntPtr h, int id, StringBuilder s, int n);
[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
public static string Text(IntPtr h) { var s = new StringBuilder(900); GetDlgItemText(h, 0xFFFF, s, 900); return s.ToString(); }
public static IntPtr Find() { IntPtr r = IntPtr.Zero; EnumWindows((h, l) => { var c = new StringBuilder(64); GetClassName(h, c, 64); var t = new StringBuilder(200); GetWindowText(h, t, 200); if (IsWindowVisible(h) && c.ToString() == "#32770" && t.ToString() == "still.fail") { r = h; return false; } return true; }, IntPtr.Zero); return r; } }
'@
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Start-Process "$env:LOCALAPPDATA\Programs\zzapp\Uninstall still.fail.exe" -ArgumentList '--uninstall'
$n = 0; $quiet = 0
while ($quiet -lt 240 -and $n -lt 3) {
  $h = [U]::Find(); if ($h -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 250; $quiet++
    if ($n -ge 1 -and -not (Get-Process 'stillfail-uninstall-*' -ErrorAction SilentlyContinue)) { break }; continue }
  $n++; $quiet = 0; Start-Sleep -Milliseconds 700; "dialog $n : $([U]::Text($h))"
  try { $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $m = New-Object Drawing.Bitmap $b.Width, $b.Height; $g = [Drawing.Graphics]::FromImage($m); $g.CopyFromScreen(0, 0, 0, 0, $m.Size); $m.Save("C:\zz\$name-$n.png") } catch { "no picture: $_" }
  [U]::PostMessage($h, 0x111, [IntPtr]$(if ([U]::Text($h) -like "Remove *") { 1 } else { 2 }), [IntPtr]::Zero) | Out-Null; Start-Sleep -Milliseconds 500
}
"dialogs: $n"
