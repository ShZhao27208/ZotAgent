// Only bundled command-line backends are candidates. A GUI executable alone
// cannot implement exec/run JSON protocols, even when its name matches an Agent.
export function desktopInventoryScript() {
  return String.raw`
$desktopRoots = @()
$registryRoots = @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')
foreach ($entry in (Get-ItemProperty $registryRoots -ErrorAction SilentlyContinue)) {
  if ($entry.DisplayName -match '(?i)Codex|Claude|OpenCode|DeepSeek.*Harness') {
    if ($entry.InstallLocation) { $desktopRoots += [string]$entry.InstallLocation }
    elseif ($entry.DisplayIcon) { $desktopRoots += Split-Path -Parent (($entry.DisplayIcon -replace ',\d+$','').Trim('"')) }
  }
}
foreach ($app in (Get-AppxPackage -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '(?i)Codex|Claude|OpenCode|DeepSeek' })) { $desktopRoots += $app.InstallLocation }
$desktopRoots += @("$env:LOCALAPPDATA\Programs\Codex", "$env:LOCALAPPDATA\Programs\Claude", "$env:LOCALAPPDATA\Programs\OpenCode", "$env:LOCALAPPDATA\OpenCode", "$env:LOCALAPPDATA\AnthropicClaude")
$desktopFiles = @()
foreach ($root in ($desktopRoots | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Select-Object -Unique)) {
  $desktopFiles += Get-ChildItem -LiteralPath $root -File -Recurse -Depth 4 -ErrorAction SilentlyContinue | Where-Object {
    $_.Name -in @('codex.exe','claude.exe','opencode-cli.exe','dsh.exe') -and
    ($_.FullName -match '(?i)[\\/]resources[\\/]|[\\/]vendor[\\/]|[\\/]cli[\\/]' -or $_.Name -eq 'opencode-cli.exe')
  }
}
foreach ($agent in @('codex','claude','opencode','dsh')) {
  $binary = if ($agent -eq 'opencode') { 'opencode-cli.exe' } else { "$agent.exe" }
  $candidate = $desktopFiles | Where-Object { $_.Name -eq $binary } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($candidate) { '__DESKTOP_' + $agent + '__' + $candidate.FullName }
}
`;
}
