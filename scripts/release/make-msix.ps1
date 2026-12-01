# The MSIX package of the store build (plan D-85, the way the D-105 probe made it): podlite.exe of a build with the
# feature store (no updater, no single instance) under the Store identity of the Electron app, so a Store copy of
# Electron updates to it as one installation. The release workflow leaves it unsigned (the Store signs it); a local
# check signs it with a certificate trusted only in its VM.
# Usage: make-msix.ps1 -Exe <podlite.exe> -Icon <icon.png> -Version <a.b.c.0> -Arch <x64|arm64> -Layout <empty dir>
#                      -Out <file.msix> [-Pfx <cert.pfx> -PfxPassword <password>] [-Break appid]
#   -Break appid: a control, the manifest gets an Application Id that MakeAppx must refuse
param([Parameter(Mandatory)][string]$Exe, [Parameter(Mandatory)][string]$Icon, [Parameter(Mandatory)][string]$Version,
      [Parameter(Mandatory)][ValidateSet('x64', 'arm64')][string]$Arch, [Parameter(Mandatory)][string]$Layout,
      [Parameter(Mandatory)][string]$Out, [string]$Pfx = '', [string]$PfxPassword = '', [string]$Break = '')
$ErrorActionPreference = 'Stop'
# full paths: .NET (System.Drawing, File) resolves a relative one against the process's folder, not PowerShell's
$full = { param($p) $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($p) }
$Exe = & $full $Exe; $Icon = & $full $Icon; $Layout = & $full $Layout; $Out = & $full $Out
if ($Pfx) { $Pfx = & $full $Pfx }
# a Store version is four numbers with the last one 0: an alpha (0.10.0-alpha.1) has none, so alphas make no MSIX
if ($Version -notmatch '^\d+\.\d+\.\d+\.0$') { throw "version a.b.c.0, got $Version" }
$publisher = 'CN=5968156C-353D-4283-B776-80E86403C833'

# the newest Windows SDK of this machine's own architecture
$host_arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
$sdk = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin' -Directory |
  Where-Object { $_.Name -match '^10\.' -and (Test-Path (Join-Path $_.FullName "$host_arch\makeappx.exe")) } |
  Sort-Object { [version]$_.Name } | Select-Object -Last 1
if (-not $sdk) { throw "no Windows SDK with makeappx.exe for $host_arch" }
$tools = Join-Path $sdk.FullName $host_arch

if ((Test-Path $Layout) -and (Get-ChildItem $Layout -Force | Select-Object -First 1)) { throw "$Layout is not empty" }
if (Test-Path $Out) { throw "$Out already exists" }
New-Item -ItemType Directory -Force $Layout, "$Layout\Assets" | Out-Null

# the manifest names an architecture: the exe must be of it (PE machine), or the package lies about itself
$pe = [IO.File]::ReadAllBytes($Exe)
if ($pe.Length -lt 0x40 -or $pe[0] -ne 0x4D -or $pe[1] -ne 0x5A) { throw 'podlite.exe is not a PE file (no MZ)' }
$at = [BitConverter]::ToInt32($pe, 0x3C)
if ($at -lt 0x40 -or $at + 6 -gt $pe.Length -or [BitConverter]::ToUInt32($pe, $at) -ne 0x4550) { throw 'podlite.exe is not a PE file (no PE header)' }
$machine = [BitConverter]::ToUInt16($pe, $at + 4)
$want = if ($Arch -eq 'arm64') { 0xAA64 } else { 0x8664 }
if ($machine -ne $want) { throw ('podlite.exe is not {0}: PE machine 0x{1:X4}' -f $Arch, $machine) }
Copy-Item $Exe "$Layout\podlite.exe"

# the logo sizes a desktop package needs, from the app icon
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile($Icon)
foreach ($l in @(@('Square44x44Logo', 44, 44), @('Square150x150Logo', 150, 150), @('StoreLogo', 50, 50), @('Wide310x150Logo', 310, 150))) {
  $bmp = New-Object System.Drawing.Bitmap $l[1], $l[2]
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $side = [Math]::Min($l[1], $l[2]); $x = [int](($l[1] - $side) / 2); $y = [int](($l[2] - $side) / 2)
  $g.DrawImage($src, $x, $y, $side, $side); $g.Dispose()
  $bmp.Save("$Layout\Assets\$($l[0]).png", [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
}
$src.Dispose()

$appId = if ($Break -eq 'appid') { 'Podlite editor' } else { 'Podliteeditor' }
@"
<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
  IgnorableNamespaces="uap rescap">
  <Identity Name="47729AliaksandrZahatski.Podliteeditor" Publisher="$publisher" Version="$Version" ProcessorArchitecture="$Arch" />
  <Properties>
    <DisplayName>Podlite editor</DisplayName>
    <PublisherDisplayName>Aliaksandr Zahatski</PublisherDisplayName>
    <Logo>Assets\StoreLogo.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.17763.0" MaxVersionTested="10.0.26100.0" />
  </Dependencies>
  <Resources>
    <Resource Language="en-us" />
  </Resources>
  <Applications>
    <Application Id="$appId" Executable="podlite.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="Podlite editor" Description="Podlite editor" BackgroundColor="#6b479c"
        Square150x150Logo="Assets\Square150x150Logo.png" Square44x44Logo="Assets\Square44x44Logo.png">
        <uap:DefaultTile Wide310x150Logo="Assets\Wide310x150Logo.png" />
      </uap:VisualElements>
      <Extensions>
        <uap:Extension Category="windows.fileTypeAssociation">
          <uap:FileTypeAssociation Name="podlite">
            <uap:DisplayName>Podlite document</uap:DisplayName>
            <uap:SupportedFileTypes>
              <uap:FileType>.podlite</uap:FileType>
              <uap:FileType>.pod6</uap:FileType>
              <uap:FileType>.rakudoc</uap:FileType>
            </uap:SupportedFileTypes>
          </uap:FileTypeAssociation>
        </uap:Extension>
        <uap:Extension Category="windows.fileTypeAssociation">
          <uap:FileTypeAssociation Name="markdown">
            <uap:DisplayName>Markdown document</uap:DisplayName>
            <uap:SupportedFileTypes>
              <uap:FileType>.md</uap:FileType>
              <uap:FileType>.markdown</uap:FileType>
              <uap:FileType>.mkdn</uap:FileType>
              <uap:FileType>.mkd</uap:FileType>
              <uap:FileType>.mdown</uap:FileType>
            </uap:SupportedFileTypes>
          </uap:FileTypeAssociation>
        </uap:Extension>
      </Extensions>
    </Application>
  </Applications>
  <Capabilities>
    <rescap:Capability Name="runFullTrust" />
  </Capabilities>
</Package>
"@ | Set-Content -Encoding utf8 "$Layout\AppxManifest.xml"

Push-Location $Layout
& "$tools\makepri.exe" createconfig /cf priconfig.xml /dq en-US /o | Out-Null
if ($LASTEXITCODE) { throw "makepri createconfig failed: $LASTEXITCODE" }
& "$tools\makepri.exe" new /pr . /cf priconfig.xml /of resources.pri /o | Out-Null
if ($LASTEXITCODE) { throw "makepri new failed: $LASTEXITCODE" }
Remove-Item -LiteralPath (Join-Path $Layout 'priconfig.xml') -Force
Pop-Location

& "$tools\makeappx.exe" pack /d $Layout /p $Out /o
if ($LASTEXITCODE) { throw "makeappx pack failed: $LASTEXITCODE" }
if ($Pfx) {
  & "$tools\signtool.exe" sign /fd SHA256 /a /f $Pfx /p $PfxPassword $Out
  if ($LASTEXITCODE) { throw "signtool sign failed: $LASTEXITCODE" }
  & "$tools\signtool.exe" verify /pa $Out
  if ($LASTEXITCODE) { throw "signtool verify failed: $LASTEXITCODE" }
}
# back out again: the program in the package is the one given
$check = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
& "$tools\makeappx.exe" unpack /p $Out /d $check /o | Out-Null
if ($LASTEXITCODE) { throw "makeappx unpack failed: $LASTEXITCODE" }
$inside = (Get-FileHash -Algorithm SHA256 (Join-Path $check 'podlite.exe')).Hash
Remove-Item -LiteralPath $check -Recurse -Force
if ($inside -ne (Get-FileHash -Algorithm SHA256 $Exe).Hash) { throw 'the podlite.exe in the package is not the one given' }
(Get-FileHash -Algorithm SHA256 $Out).Hash.ToLower() + '  ' + (Split-Path $Out -Leaf)
