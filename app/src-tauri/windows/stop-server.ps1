# Before the installer replaces or removes files: a server without its app locks its own file (hooks.nsh packs this file).
# While the app runs, its server is left alone: Tauri's installer closes the app next, and the app ends its server in order.
# Get-CimInstance, because the installer starts the 32-bit PowerShell, and there Get-Process has no path of a 64-bit program.
param([Parameter(Mandatory = $true)][string]$Dir)
$ours = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$Dir\", "OrdinalIgnoreCase") }
$servers = @($ours | Where-Object { "vibeops-server.exe", "node.exe" -contains $_.Name } | ForEach-Object { $_.ProcessId })
if ($servers -and $ours.Name -notcontains "VibeOps.exe") {
  # Closing the database can take a server 30 s (src/api/shutdown.ts).
  Wait-Process -Id $servers -Timeout 40 -ErrorAction SilentlyContinue
  Stop-Process -Id $servers -Force -ErrorAction SilentlyContinue
}
