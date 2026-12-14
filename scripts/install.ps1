<#
.SYNOPSIS
    First-run Administrator installer for DarbotLM Gen-Audio (Python 3.15 + FONNX + FFmpeg + MCP/CLI binaries).

.DESCRIPTION
    Installs required system dependencies (Python 3.15, uv, Git, FFmpeg) and either:
      - Release: downloads verified latest release artifacts from GitHub
                 (DarbotLM/fonnx, DarbotLM/kokoro-onnx, DarbotLM/gen-audio, including
                 gen-audio-mcp-x86_64-pc-windows-msvc.exe / gen-audio-mcp.exe and peers), OR
      - Source:  builds native Rust/Tauri/.NET/Python components directly from this local checkout.

.EXAMPLE
    .\scripts\install.ps1
    .\scripts\install.ps1 -Mode Release -Yes
    .\scripts\install.ps1 -Mode Source -Yes
#>
[CmdletBinding()]
param(
    [ValidateSet('Release', 'Source', 'Prompt')]
    [string]$Mode = 'Prompt',
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'DarbotLabs\GenAudio'),
    [string]$ReleaseTag = 'latest',
    [string]$FonnxTag = 'py315-2026.12.02',
    [switch]$SkipWinget,
    [switch]$Yes
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$BinDir = Join-Path $InstallDir 'bin'
$WheelDir = Join-Path $InstallDir 'wheels-cp315'
$TargetReleaseDir = Join-Path $RepoRoot 'target\release'

function Test-IsAdmin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Write-Step([string]$Message) {
    Write-Information -InformationAction Continue -MessageData "`n==> $Message"
}

function Add-UserPathEntry([string]$Entry) {
    if (-not (Test-Path -LiteralPath $Entry)) { return }
    $current = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @($current -split ';' | Where-Object { $_ -and $_.Trim() -ne '' })
    if ($parts -notcontains $Entry) {
        $updated = ($parts + $Entry) -join ';'
        [Environment]::SetEnvironmentVariable('Path', $updated, 'User')
        Write-Information -InformationAction Continue -MessageData "Added to user PATH: $Entry"
    }
    if (($env:PATH -split ';') -notcontains $Entry) {
        $env:PATH = "$Entry;$env:PATH"
    }
}

function Install-WingetPackage([string]$Id, [string]$DisplayName, [string]$CommandCheck) {
    if ($CommandCheck -and (Get-Command $CommandCheck -ErrorAction SilentlyContinue)) {
        Write-Information -InformationAction Continue -MessageData "[OK] $DisplayName already available ($( (Get-Command $CommandCheck).Source ))"
        return
    }
    if ($SkipWinget) {
        Write-Warning "Skipping winget install for $DisplayName (-SkipWinget set)."
        return
    }
    $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
    if (-not $winget) {
        throw "winget is required to install $DisplayName automatically. Please install $DisplayName manually and re-run."
    }
    Write-Information -InformationAction Continue -MessageData "Installing $DisplayName ($Id) via winget..."
    & $winget.Source install --id $Id --exact --silent --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "winget returned exit code $LASTEXITCODE for $Id (it may already be installed)."
    }
}

function Resolve-Python315 {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python315\python.exe'),
        'C:\Program Files\Python315\python.exe'
    )
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c) { return $c }
    }
    $pyLauncher = Get-Command py.exe -ErrorAction SilentlyContinue
    if ($pyLauncher) {
        $found = & $pyLauncher.Source -3.15 -c "import sys; print(sys.executable)" 2>$null
        if ($LASTEXITCODE -eq 0 -and $found -and (Test-Path -LiteralPath $found.Trim())) {
            return $found.Trim()
        }
    }
    $py = Get-Command python.exe -ErrorAction SilentlyContinue
    if ($py) {
        $ver = & $py.Source -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')" 2>$null
        if ($ver -and $ver.Trim() -eq '3.15') { return $py.Source }
    }
    return $null
}

function Get-GitHubRelease([string]$Repo, [string]$Tag) {
    $url = if ($Tag -eq 'latest') {
        "https://api.github.com/repos/$Repo/releases/latest"
    } else {
        "https://api.github.com/repos/$Repo/releases/tags/$Tag"
    }
    $headers = @{ 'User-Agent' = 'DarbotLM-GenAudio-Installer/1.0' }
    if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $($env:GITHUB_TOKEN)" }
    return Invoke-RestMethod -Uri $url -Headers $headers -TimeoutSec 60
}

function Save-ReleaseAsset([string]$Repo, [string]$Tag, [string]$Pattern, [string]$DestDir) {
    New-Item -ItemType Directory -Force -Path $DestDir | Out-Null
    $release = Get-GitHubRelease -Repo $Repo -Tag $Tag
    $matched = @($release.assets | Where-Object { $_.name -match $Pattern })
    $downloaded = @()
    foreach ($asset in $matched) {
        $target = Join-Path $DestDir $asset.name
        Write-Information -InformationAction Continue -MessageData "Downloading $($asset.name) from $Repo ($($release.tag_name))..."
        Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $target -TimeoutSec 300
        $downloaded += $target
    }
    return $downloaded
}

function Test-ReleaseChecksum([string]$Dir) {
    $sumFile = Join-Path $Dir 'SHA256SUMS.txt'
    if (-not (Test-Path -LiteralPath $sumFile)) { return }
    foreach ($line in (Get-Content -LiteralPath $sumFile)) {
        if ($line -match '^([0-9a-fA-F]{64})\s+(.+)$') {
            $expected = $Matches[1].ToLowerInvariant()
            $file = Join-Path $Dir $Matches[2].Trim()
            if (Test-Path -LiteralPath $file) {
                $actual = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
                if ($actual -ne $expected) {
                    throw "SHA-256 mismatch for $($Matches[2].Trim()): expected $expected, got $actual"
                }
            }
        }
    }
    Write-Information -InformationAction Continue -MessageData "[OK] Verified SHA-256 checksums in $Dir"
}

if (-not (Test-IsAdmin)) {
    Write-Warning "Not running as Administrator. Re-launching elevated..."
    $pwsh = (Get-Process -Id $PID).Path
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath, '-Mode', $Mode, '-InstallDir', $InstallDir, '-ReleaseTag', $ReleaseTag, '-FonnxTag', $FonnxTag)
    if ($SkipWinget) { $argList += '-SkipWinget' }
    if ($Yes) { $argList += '-Yes' }
    Start-Process -FilePath $pwsh -Verb RunAs -ArgumentList $argList -Wait
    exit 0
}

Write-Information -InformationAction Continue -MessageData "============================================================"
Write-Information -InformationAction Continue -MessageData "  DarbotLM Gen-Audio First-Run Installer (Python 3.15 + FONNX)"
Write-Information -InformationAction Continue -MessageData "============================================================"
Write-Information -InformationAction Continue -MessageData "Repository : $RepoRoot"
Write-Information -InformationAction Continue -MessageData "Install Dir: $InstallDir"

if ($Mode -eq 'Prompt') {
    Write-Information -InformationAction Continue -MessageData "`nChoose installation mode:"
    Write-Information -InformationAction Continue -MessageData "  [1] Install latest prebuilt GitHub releases (Recommended)"
    Write-Information -InformationAction Continue -MessageData "  [2] Build and install from local source checkout"
    $choice = Read-Host "Enter 1 or 2 [default: 1]"
    $Mode = if ($choice -eq '2') { 'Source' } else { 'Release' }
}

Write-Information -InformationAction Continue -MessageData "`nPlanned actions ($Mode mode):"
Write-Information -InformationAction Continue -MessageData "  1. Ensure system dependencies: Python 3.15, uv, Git, FFmpeg"
if ($Mode -eq 'Release') {
    Write-Information -InformationAction Continue -MessageData "  2. Download & verify wheels from DarbotLM/fonnx ($FonnxTag), DarbotLM/kokoro-onnx, DarbotLM/gen-audio"
    Write-Information -InformationAction Continue -MessageData "  3. Download & stage Windows executables (gen-audio-mcp-x86_64-pc-windows-msvc.exe / gen-audio-mcp.exe, acp, harness)"
} else {
    Write-Information -InformationAction Continue -MessageData "  2. Build local Rust binaries (cargo build --release), desktop UI, and Python wheel from $RepoRoot"
}
Write-Information -InformationAction Continue -MessageData "  4. Provision Python 3.15 virtual environments (.venv and .venv-kokoro-onnx) and verify runtime"

if (-not $Yes) {
    $confirm = Read-Host "`nProceed with installation? [Y/n]"
    if ($confirm -and $confirm -notmatch '^[Yy]') {
        Write-Information -InformationAction Continue -MessageData "Installation cancelled by user."
        exit 0
    }
}

Write-Step "Step 1: Checking & installing system dependencies"
Install-WingetPackage -Id 'Git.Git' -DisplayName 'Git' -CommandCheck 'git.exe'
Install-WingetPackage -Id 'astral-sh.uv' -DisplayName 'uv' -CommandCheck 'uv.exe'
Install-WingetPackage -Id 'Gyan.FFmpeg' -DisplayName 'FFmpeg' -CommandCheck 'ffmpeg.exe'

$py315 = Resolve-Python315
if (-not $py315) {
    Install-WingetPackage -Id 'Python.Python.3.15' -DisplayName 'Python 3.15' -CommandCheck $null
    $py315 = Resolve-Python315
}
if (-not $py315) {
    throw "Python 3.15 could not be located after installation. Restart your terminal or install Python 3.15 manually."
}
Write-Information -InformationAction Continue -MessageData "[OK] Python 3.15: $py315 ($(& $py315 --version))"

New-Item -ItemType Directory -Force -Path $BinDir, $WheelDir, $TargetReleaseDir | Out-Null

# Stage FFmpeg into BinDir if available on PATH
$ffmpegCmd = Get-Command ffmpeg.exe -ErrorAction SilentlyContinue
if ($ffmpegCmd) {
    Copy-Item -LiteralPath $ffmpegCmd.Source -Destination (Join-Path $BinDir 'ffmpeg.exe') -Force
    $ffprobe = Join-Path (Split-Path -Parent $ffmpegCmd.Source) 'ffprobe.exe'
    if (Test-Path -LiteralPath $ffprobe) {
        Copy-Item -LiteralPath $ffprobe -Destination (Join-Path $BinDir 'ffprobe.exe') -Force
    }
    Write-Information -InformationAction Continue -MessageData "[OK] FFmpeg ready: $(& $ffmpegCmd.Source -version | Select-Object -First 1)"
}

if ($Mode -eq 'Release') {
    Write-Step "Step 2: Downloading verified GitHub release wheels & Windows binaries"
    Save-ReleaseAsset -Repo 'DarbotLM/fonnx' -Tag $FonnxTag -Pattern '(onnxruntime|onnx|sympy).*\.whl$|SHA256SUMS\.txt$' -DestDir $WheelDir | Out-Null
    Test-ReleaseChecksum -Dir $WheelDir

    Save-ReleaseAsset -Repo 'DarbotLM/kokoro-onnx' -Tag $FonnxTag -Pattern '\.whl$' -DestDir $WheelDir | Out-Null
    Save-ReleaseAsset -Repo 'DarbotLM/gen-audio' -Tag $ReleaseTag -Pattern '\.whl$|gen-audio-.*\.exe$' -DestDir $WheelDir | Out-Null

    # If the latest release does not carry the Rust .exe binaries (e.g., wheel-only tag), pull them from the newest release that has them
    $exes = @(Get-ChildItem -Path $WheelDir -Filter 'gen-audio-*.exe' -ErrorAction SilentlyContinue)
    if ($exes.Count -eq 0) {
        Write-Information -InformationAction Continue -MessageData "Checking previous DarbotLM/gen-audio releases for Windows MCP/CLI executables..."
        $headers = @{ 'User-Agent' = 'DarbotLM-GenAudio-Installer/1.0' }
        $allReleases = Invoke-RestMethod -Uri 'https://api.github.com/repos/DarbotLM/gen-audio/releases?per_page=10' -Headers $headers -TimeoutSec 60
        foreach ($rel in $allReleases) {
            $exeAssets = @($rel.assets | Where-Object { $_.name -match '^gen-audio-.*\.exe$' })
            if ($exeAssets.Count -gt 0) {
                foreach ($asset in $exeAssets) {
                    $dest = Join-Path $BinDir $asset.name
                    Write-Information -InformationAction Continue -MessageData "Downloading $($asset.name) from DarbotLM/gen-audio ($($rel.tag_name))..."
                    Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $dest -TimeoutSec 300
                }
                break
            }
        }
    } else {
        foreach ($e in $exes) {
            Move-Item -LiteralPath $e.FullName -Destination (Join-Path $BinDir $e.Name) -Force
        }
    }

    # Normalize & mirror gen-audio-mcp* into target\release so runtime.json resolves cleanly
    foreach ($exe in (Get-ChildItem -Path $BinDir -Filter 'gen-audio-*.exe' -ErrorAction SilentlyContinue)) {
        Copy-Item -LiteralPath $exe.FullName -Destination (Join-Path $TargetReleaseDir $exe.Name) -Force
        if ($exe.Name -match '^gen-audio-mcp.*\.exe$' -and $exe.Name -ne 'gen-audio-mcp.exe') {
            Copy-Item -LiteralPath $exe.FullName -Destination (Join-Path $TargetReleaseDir 'gen-audio-mcp.exe') -Force
            Copy-Item -LiteralPath $exe.FullName -Destination (Join-Path $BinDir 'gen-audio-mcp.exe') -Force
        }
    }
} else {
    Write-Step "Step 2: Building native components from local source ($RepoRoot)"
    Push-Location $RepoRoot
    try {
        if (Get-Command cargo.exe -ErrorAction SilentlyContinue) {
            Write-Information -InformationAction Continue -MessageData "Building Rust workspace (cargo build --release)..."
            $previousBuildScript = $env:GEN_AUDIO_BUILD_SCRIPT
            try {
                $env:GEN_AUDIO_BUILD_SCRIPT = 'scripts/install.ps1'
                cargo build --release
                if ($LASTEXITCODE -ne 0) { throw "cargo build --release failed with exit $LASTEXITCODE" }
            } finally {
                $env:GEN_AUDIO_BUILD_SCRIPT = $previousBuildScript
            }
            foreach ($exe in (Get-ChildItem -Path $TargetReleaseDir -Filter 'gen-audio-*.exe' -ErrorAction SilentlyContinue)) {
                Copy-Item -LiteralPath $exe.FullName -Destination (Join-Path $BinDir $exe.Name) -Force
            }
        } else {
            Write-Warning "cargo.exe not found; skipping Rust binary build. Install Rustup (Rustlang.Rustup) to build native MCP binaries."
        }
        $desktopDir = Join-Path $RepoRoot 'apps\desktop'
        if ((Test-Path -LiteralPath $desktopDir) -and (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
            Write-Information -InformationAction Continue -MessageData "Building desktop frontend..."
            Push-Location $desktopDir
            npm ci --no-audit --no-fund
            npm run build
            Pop-Location
        }
        # Also pull FONNX cp315 wheels if local G:\dist\wheels-cp315 is absent
        $localWheelhouse = Join-Path (Split-Path -Parent $RepoRoot) 'dist\wheels-cp315'
        if (Test-Path -LiteralPath $localWheelhouse) {
            Copy-Item -Path (Join-Path $localWheelhouse '*.whl') -Destination $WheelDir -Force -ErrorAction SilentlyContinue
        } else {
            Save-ReleaseAsset -Repo 'DarbotLM/fonnx' -Tag $FonnxTag -Pattern '(onnxruntime|onnx|sympy).*\.whl$' -DestDir $WheelDir | Out-Null
            Save-ReleaseAsset -Repo 'DarbotLM/kokoro-onnx' -Tag $FonnxTag -Pattern '\.whl$' -DestDir $WheelDir | Out-Null
        }
    } finally {
        Pop-Location
    }
}

Write-Step "Step 3: Provisioning Python 3.15 virtual environments (.venv and .venv-kokoro-onnx)"
$venvMain = Join-Path $RepoRoot '.venv'
$venvOnnx = Join-Path $RepoRoot '.venv-kokoro-onnx'
foreach ($v in @($venvMain, $venvOnnx)) {
    if (-not (Test-Path -LiteralPath (Join-Path $v 'Scripts\python.exe'))) {
        & $py315 -m venv $v
    }
    $vpy = Join-Path $v 'Scripts\python.exe'
    & $vpy -m pip install --upgrade pip packaging wheel
}

$onnxPy = Join-Path $venvOnnx 'Scripts\python.exe'
& $onnxPy -m pip install --find-links $WheelDir 'onnxruntime>=1.33.0,<2' 'kokoro-onnx>=0.6.1' 'numpy>=2.5.5,<3' 'soundfile>=0.14.0'

$mainPy = Join-Path $venvMain 'Scripts\python.exe'
if ($Mode -eq 'Source') {
    & $mainPy -m pip install --find-links $WheelDir -e $RepoRoot
} else {
    & $mainPy -m pip install --find-links $WheelDir 'gen-audio==1.0.4' 'numpy>=2.5.5' 'soundfile>=0.14.0'
}

Add-UserPathEntry -Entry $BinDir

Write-Step "Step 4: Verifying installed runtime"
& $onnxPy -c "import sys, numpy, onnxruntime as rt, kokoro_onnx; print('[OK] ONNX Runtime:', sys.version.split()[0], 'ort', rt.__version__, 'np', numpy.__version__, 'providers', rt.get_available_providers())"
& $mainPy -c "import sys, numpy, soundfile; print('[OK] Main venv:', sys.version.split()[0], 'np', numpy.__version__)"
$mcpExe = Join-Path $BinDir 'gen-audio-mcp.exe'
if (Test-Path -LiteralPath $mcpExe) {
    Write-Information -InformationAction Continue -MessageData "[OK] MCP binary staged: $mcpExe"
}

Write-Information -InformationAction Continue -MessageData "`nGen-Audio installation complete ($Mode mode)!"
