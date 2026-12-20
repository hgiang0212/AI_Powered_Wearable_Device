# Start AIris Backend (port 8000) and Frontend (port 5173)
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$backendDir = Join-Path $root "backend"
$frontendDir = Join-Path $root "frontend"
$pythonExe = Join-Path $backendDir "venv\Scripts\python.exe"

Write-Host "Starting AIris Backend on http://localhost:8000 ..." -ForegroundColor Cyan
Start-Process -FilePath $pythonExe -ArgumentList "main.py" -WorkingDirectory $backendDir

Write-Host "Starting AIris Frontend on http://localhost:5173 ..." -ForegroundColor Cyan
Start-Process -FilePath "npm.cmd" -ArgumentList "run", "dev" -WorkingDirectory $frontendDir

Write-Host "Both services launched. Open http://localhost:5173 in your browser." -ForegroundColor Green
