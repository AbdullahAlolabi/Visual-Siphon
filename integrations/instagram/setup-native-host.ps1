param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[a-p]{32}$')]
  [string]$ExtensionId,
  [switch]$Unregister
)
$ErrorActionPreference = 'Stop'
$nativeName = 'org.visualsiphon.instagram'
$stateDir = Join-Path $env:LOCALAPPDATA 'VisualSiphonInstagram'
$manifestPath = Join-Path $stateDir 'native-host.json'
$registryRoots = @('HKCU:\Software\Google\Chrome\NativeMessagingHosts', 'HKCU:\Software\Google\ChromeForTesting\NativeMessagingHosts', 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts')
if ($Unregister) {
  foreach ($registryRoot in $registryRoots) {
    $keyPath = Join-Path $registryRoot $nativeName
    if (Test-Path -LiteralPath $keyPath) {
      $current = (Get-Item -LiteralPath $keyPath).GetValue('')
      if ($current -eq $manifestPath) { Remove-Item -LiteralPath $keyPath }
    }
  }
  if (Test-Path -LiteralPath $manifestPath) { Remove-Item -LiteralPath $manifestPath }
  Write-Output 'Native host registration removed. Downloaded files are preserved.'
  exit
}
$nodePath = Get-Command node -CommandType Application | Select-Object -First 1 -ExpandProperty Source
if (!$nodePath -or !(Test-Path -LiteralPath $nodePath -PathType Leaf)) { throw 'A valid Node.js executable is required.' }
$nodeVersion = & $nodePath --version
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 22) { throw 'Node.js 22 or newer is required.' }
$hostScript = Join-Path $PSScriptRoot 'native-host.cjs'
if (!(Test-Path -LiteralPath $hostScript)) { throw 'Native host implementation is missing.' }
# Validate all registrations before modifying any installation files.
foreach ($registryRoot in $registryRoots) {
  $keyPath = Join-Path $registryRoot $nativeName
  if (Test-Path -LiteralPath $keyPath) {
    $existing = (Get-Item -LiteralPath $keyPath).GetValue('')
    if ($existing -and $existing -ne $manifestPath) { throw "An existing native host registration points elsewhere: $keyPath" }
  }
}
New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
if ((Get-Item -LiteralPath $stateDir).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'State directory cannot be a link.' }
$launcherPath = Join-Path $stateDir 'native-host.exe'
# Compile a direct Windows executable so no shell parses the native channel.
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler)) { throw 'The Windows .NET Framework C# compiler is required.' }
foreach ($fixedPath in @($nodePath,$hostScript)) { if ($fixedPath -match '["\r\n]') { throw 'Unsupported launcher path.' } }
& $compiler /nologo /target:exe /optimize+ "/out:$launcherPath" (Join-Path $PSScriptRoot 'NativeLauncher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Could not compile the native launcher. Existing registration was preserved.' }
[IO.File]::WriteAllLines((Join-Path $stateDir 'native-launcher.paths'), @($nodePath,$hostScript), [Text.UTF8Encoding]::new($false))
$manifest = [ordered]@{ name=$nativeName; description='Visual Siphon Instagram local profile archive bridge'; path=$launcherPath; type='stdio'; allowed_origins=@("chrome-extension://$ExtensionId/") }
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
foreach ($registryRoot in $registryRoots) {
  $keyPath = Join-Path $registryRoot $nativeName
  New-Item -Path $keyPath -Force | Out-Null
  Set-Item -LiteralPath $keyPath -Value $manifestPath
}
Write-Output "Registered native bridge for extension $ExtensionId. Registration alone does not verify a browser connection; check cli.cjs readiness. Reload the extension only when its source changed."
