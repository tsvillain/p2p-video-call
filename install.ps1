# Installs HostCall and cloudflared on Windows 10 or later, for this user only. No admin rights.
#   HOSTCALL_DIR  where to install (default %LOCALAPPDATA%\Programs\HostCall)
#   HOSTCALL_URL  where to download from (default the latest GitHub release)
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # the progress bar makes downloads very slow
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $url = if ($env:HOSTCALL_URL) { $env:HOSTCALL_URL } else { 'https://github.com/tsvillain/p2p-video-call/releases/latest/download' }
  $dir = if ($env:HOSTCALL_DIR) { $env:HOSTCALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\HostCall' }
  $arch = if ('ARM64' -in $env:PROCESSOR_ARCHITECTURE, $env:PROCESSOR_ARCHITEW6432) { 'arm64' } else { 'amd64' }
  $file = "hostcall_windows_$arch.tar.gz"
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid())
  New-Item -ItemType Directory -Force $tmp, $dir | Out-Null
  try {
    Write-Host 'Downloading HostCall...'
    Invoke-WebRequest -UseBasicParsing "$url/$file" -OutFile "$tmp\$file"
    Invoke-WebRequest -UseBasicParsing "$url/checksums.txt" -OutFile "$tmp\checksums.txt"
    $line = Get-Content "$tmp\checksums.txt" | Where-Object { $_.EndsWith(" $file") }
    if (-not $line -or (Get-FileHash "$tmp\$file" -Algorithm SHA256).Hash -ne ($line -split ' ')[0]) {
      throw 'The download is damaged. Try again.'
    }
    & "$env:SystemRoot\System32\tar.exe" -xzf "$tmp\$file" -C $tmp
    if ($LASTEXITCODE) { throw 'Could not unpack the download.' }
    Copy-Item "$tmp\hostcall.exe" $dir -Force

    if (-not (Get-Command cloudflared -ErrorAction SilentlyContinue) -and -not (Test-Path "$dir\cloudflared.exe")) {
      Write-Host 'Downloading cloudflared from Cloudflare...'
      # Cloudflare has no ARM build for Windows; Windows runs this one through emulation.
      Invoke-WebRequest -UseBasicParsing 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile "$tmp\cloudflared.exe"
      Copy-Item "$tmp\cloudflared.exe" $dir
    }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue # leftovers must not fail the install
  }

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (($userPath -split ';') -notcontains $dir) {
    [Environment]::SetEnvironmentVariable('Path', (@($userPath, $dir) | Where-Object { $_ }) -join ';', 'User')
  }
  if (($env:Path -split ';') -notcontains $dir) { $env:Path += ";$dir" }
  Write-Host "Installed $(& "$dir\hostcall.exe" -version). Start it with: hostcall"
}
