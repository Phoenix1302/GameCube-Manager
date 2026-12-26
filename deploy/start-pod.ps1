# PowerShell Script to start GameCube-Manager Podman Pod
$ErrorActionPreference = "Stop"

function Invoke-Podman {
    & podman @args
    if ($LASTEXITCODE -ne 0) { throw "Podman failed: $($args[0]) (exit $LASTEXITCODE)" }
}
foreach ($image in 'manager','torrent','proxy') {
    & podman image exists "localhost/gamecube-${image}:1.2.5"
    if ($LASTEXITCODE -ne 0) {
        $context = switch ($image) { 'manager' { Join-Path $PSScriptRoot '..' }; 'proxy' { Join-Path $PSScriptRoot 'nginx' }; 'torrent' { Join-Path $PSScriptRoot 'qbittorrent' } }
        Invoke-Podman build -t "localhost/gamecube-${image}:1.2.5" $context
    }
}

$podName = "gamecube-pod"
$dataVolume = 'gamecube-data'
$configVolume = 'gamecube-torrent-config'
$downloadsVolume = 'gamecube-downloads'
$certVolume = 'gamecube-certs'
$credentialVolume = 'gamecube-credentials'
$rollbackPod = $null
$httpPort = if ($env:HTTP_PORT) { $env:HTTP_PORT } else { "80" }
$httpsPort = if ($env:HTTPS_PORT) { $env:HTTPS_PORT } else { "443" }

Write-Host "==> Checking existing pod '$podName'..." -ForegroundColor Cyan
$existing = Invoke-Podman pod ls --format "{{.Name}}" | Where-Object { $_ -eq $podName }
if ($existing) {
    $state = @(
        @('gamecube-web','/app/backend/data','dataVolume'),
        @('gamecube-torrent','/downloads','downloadsVolume'),
        @('gamecube-torrent','/config','configVolume'),
        @('gamecube-proxy','/etc/nginx/certs','certVolume'),
        @('gamecube-web','/run/gamecube','credentialVolume')
    )
    $backup = Join-Path $HOME ('gamecube-backup-' + [Guid]::NewGuid())
    New-Item -ItemType Directory -Path $backup | Out-Null
    Invoke-Podman pod stop $podName
    try {
        foreach ($entry in $state) {
            $container, $path, $variable = $entry
            $volume = Get-Variable $variable -ValueOnly
            $info = (Invoke-Podman container inspect $container | ConvertFrom-Json)[0]
            $mount = $info.Mounts | Where-Object Destination -eq $path
            if ($mount -and -not $mount.Name) { throw "Unexpected mount for ${container}:${path}; existing pod retained" }
            if ($mount -and $variable -eq 'downloadsVolume') { $downloadsVolume = $mount.Name; continue }
            $volume += '-' + (Split-Path -Leaf $backup)
            Set-Variable $variable $volume
            Invoke-Podman volume create $volume
            if ($mount) {
                Invoke-Podman run --rm -v "$($mount.Name):/saved:ro" -v "${volume}:/restore" localhost/gamecube-manager:1.2.5 cp -a /saved/. /restore/
            } elseif ($variable -ne 'credentialVolume') {
                # Keep the old writable layer for rollback, and migrate its data.
                $dir = Join-Path $backup $variable
                New-Item -ItemType Directory -Path $dir | Out-Null
                Invoke-Podman cp "${container}:${path}/." $dir
                Invoke-Podman run --rm -v "${dir}:/saved:ro" -v "${volume}:/restore" localhost/gamecube-manager:1.2.5 cp -a /saved/. /restore/
            }
        }
        $rollbackPod = 'gamecube-rollback-' + [Guid]::NewGuid()
        $previous = @{}
        $previousImages = @{}
        $oldPod = (Invoke-Podman pod inspect $podName | ConvertFrom-Json)
        $ports = @()
        foreach ($mapping in $oldPod.InfraConfig.PortBindings.psobject.Properties) {
            foreach ($binding in $mapping.Value) {
                $address = if ($binding.HostIp) { "$($binding.HostIp):" } else { '' }
                $ports += @('-p', "${address}$($binding.HostPort):$($mapping.Name)")
            }
        }
        foreach ($container in 'gamecube-web','gamecube-torrent','gamecube-proxy') {
            $info = (Invoke-Podman container inspect $container | ConvertFrom-Json)[0]
            $previous[$container] = $info
            $previousImages[$container] = $info.Image
            $hasLayerData = $state | Where-Object { $_[0] -eq $container -and (Test-Path (Join-Path $backup $_[2])) }
            if ($hasLayerData) {
                $previousImages[$container] = "localhost/${container}:${rollbackPod}"
                Invoke-Podman commit $container $previousImages[$container]
            }
        }
        Invoke-Podman pod rm $podName | Out-Null
    } catch {
        Invoke-Podman pod start $podName
        throw
    }
}

try {
Write-Host "==> Creating Podman Pod '$podName' (HTTP: $httpPort, HTTPS: $httpsPort)..." -ForegroundColor Cyan
Invoke-Podman pod create --name $podName -p "${httpPort}:80" -p "${httpsPort}:443" -p 6882:6882 -p 6882:6882/udp

Write-Host "==> Starting Web Application on internal localhost:3000..." -ForegroundColor Cyan
Invoke-Podman run -d `
    --name gamecube-web `
    -v "${dataVolume}:/app/backend/data" -v "${downloadsVolume}:/downloads" -v "${credentialVolume}:/run/gamecube:ro" `
    --pod $podName `
    --restart=always `
    -e PORT=3000 `
    -e HOST=127.0.0.1 `
    -e NODE_ENV=production `
    -e HOST_ROOT=/host_root `
    -e QBITTORRENT_URL=http://127.0.0.1:8085 `
    localhost/gamecube-manager:1.2.5

Write-Host "==> Starting Headless qBittorrent Container (Internal WebUI 8085 / Peer 6882)..." -ForegroundColor Cyan
Invoke-Podman run -d `
    --name gamecube-torrent `
    -v "${configVolume}:/config" -v "${downloadsVolume}:/downloads" -v "${credentialVolume}:/run/gamecube" `
    --pod $podName `
    --restart=always `
    localhost/gamecube-torrent:1.2.5

Write-Host "==> Starting Nginx SSL Proxy..." -ForegroundColor Cyan
Invoke-Podman run -d `
    --name gamecube-proxy `
    -v "${certVolume}:/etc/nginx/certs" `
    --pod $podName `
    --restart=always `
    localhost/gamecube-proxy:1.2.5

$health = Invoke-Podman exec gamecube-web curl --retry 12 --retry-all-errors --retry-delay 1 -fsS http://127.0.0.1/api/health | ConvertFrom-Json
if ($health.version -ne '1.2.5') { throw 'Unexpected version from proxy' }
} catch {
    if ($rollbackPod) {
        & podman pod exists $podName
        if ($LASTEXITCODE -eq 0) { Invoke-Podman pod rm -f $podName }
        Invoke-Podman pod create --name $podName @ports
        foreach ($container in 'gamecube-web','gamecube-torrent','gamecube-proxy') {
            $mounts = @()
            foreach ($mount in $previous[$container].Mounts) {
                $source = if ($mount.Name) { $mount.Name } else { $mount.Source }
                $mode = if ($mount.RW) { 'rw' } else { 'ro' }
                $mounts += @('-v', "${source}:$($mount.Destination):$mode")
            }
            $environment = @()
            foreach ($value in $previous[$container].Config.Env) { $environment += @('-e', $value) }
            Invoke-Podman run -d --restart=always --name $container --pod $podName @mounts @environment $previousImages[$container]
        }
    }
    throw
}

Write-Host ""
Write-Host "==========================================================================" -ForegroundColor Green
Write-Host "  🎮 GameCube-Manager Pod successfully started!" -ForegroundColor Green
Write-Host "==========================================================================" -ForegroundColor Green
Write-Host "  HTTPS: https://localhost:$httpsPort" -ForegroundColor Yellow
Write-Host "  HTTP:  http://localhost:$httpPort (LAN)" -ForegroundColor Yellow
Write-Host ""
Write-Host "  Architecture:" -ForegroundColor White
Write-Host "    - Outside Network   --> Nginx Proxy (Port $httpsPort SSL / Port $httpPort)" -ForegroundColor Gray
Write-Host "    - Inside Podman Pod --> Web Application (127.0.0.1:3000 strictly)" -ForegroundColor Gray
Write-Host "==========================================================================" -ForegroundColor Green
