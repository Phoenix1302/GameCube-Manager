# PowerShell Script to stop GameCube-Manager Podman Pod
$podName = "gamecube-pod"

$existing = podman pod ls --format "{{.Name}}" | Where-Object { $_ -eq $podName }
if ($existing) {
    Write-Host "Stopping and removing pod '$podName'..." -ForegroundColor Yellow
    podman pod stop $podName
    if ($LASTEXITCODE -ne 0) { throw 'Could not stop pod' }
    Write-Host "Pod '$podName' stopped; data retained." -ForegroundColor Green
} else {
    Write-Host "Pod '$podName' is not running." -ForegroundColor Gray
}
