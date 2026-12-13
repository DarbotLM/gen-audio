<#
.SYNOPSIS
Release-build Gen-Audio for Windows. This is the only supported build path.

.DESCRIPTION
-Mode Full (default): NSIS and MSI installers that contain gen-audio.exe (tray
app), the gen-audio-mcp sidecar and the gen-audio-acp agent, plus an MSIX and
a tools NuGet package of the same verified binaries
(scripts\pack-windows-msix-nuget.ps1). Packages stay unsigned unless
-CertificateThumbprint names an existing code-signing certificate.
-Mode NoBundle: `tauri build --no-bundle`. Same release exe with the embedded
frontendDist, no installers. Faster, for local checks.

Both modes go through the tauri CLI (pinned), so the release exe always has
the custom-protocol feature and loads the embedded UI, never devUrl.
Pass -NoRestore to reuse installed frontend and cached native dependencies.
-Version major.minor.patch updates the release manifests and workspace lock.
-Uprev uses the version already set in tauri.conf.json.
Missing dependencies then fail rather than triggering a restore.
Every native step is exit-code checked. Before any build step, every library
WAV named in schemas/asset-object/media.lock.json must be staged with the
locked SHA-256 and size. Git LFS stores the WAVs embedded in the release. The script prints exactly one BUILD_OK line, and only after the
outputs are verified by content (sha256, never mtime). Every run, failed ones included,
saves its full transcript to target/logs/build-<sha>-<timestamp>.log; the
first output line (BUILD_LOG) and BUILD_OK (log=) name it.

Works on Windows PowerShell 5.1 and PowerShell 7.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-tauri-windows.ps1 -Mode Full
pwsh -NoProfile -File scripts/build-tauri-windows.ps1 -Mode NoBundle
pwsh -NoProfile -File scripts/build-tauri-windows.ps1 -WavSource \\node\share\gen-audio-library
#>
[CmdletBinding()]
param(
    [ValidateSet('Full', 'NoBundle')]
    [string]$Mode = 'Full',
    [string]$CertificateThumbprint,
    # Folder holding verified copies of the media.lock.json WAVs (another
    # node, a share, SMAX D:\gen-audio\artifacts\library). Only files with the
    # locked sha256 are staged; the gate below still refuses anything missing.
    [string]$WavSource,
    [string]$PreviewPython,
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string]$Version,
    [switch]$Uprev,
    [string]$VoiceProfileSource = $env:GEN_AUDIO_VOICE_PROFILES,
    [switch]$NoRestore,
    [switch]$AllowMissingLibraryWavs
)

$ErrorActionPreference = 'Stop'
$previousVoiceProfileSource = $env:GEN_AUDIO_VOICE_PROFILES
$previousCargoOffline = $env:CARGO_NET_OFFLINE
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'lib\devenv.ps1')

# The CLI is installed by npm ci from the exact devDependency in apps/desktop.
$TauriCli = 'tauri'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'lib\runtime-config.ps1')
$runtimeConfig = Read-GenAudioRuntimeConfig -RepoRoot $root
$desktop = Join-Path $root 'apps\desktop'
$srcTauri = Join-Path $desktop 'src-tauri'
$releaseDir = Join-Path $root 'target\release'
Set-Location $root

function Get-FreeLoopbackPort {
    $listener = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback), 0
    $listener.Start()
    try { return $listener.LocalEndpoint.Port } finally { $listener.Stop() }
}

function Invoke-Checked {
    # Simple function on purpose. A param() block with [Parameter()] is an
    # advanced function, so PowerShell binds a single-dash token itself:
    # -p is -PipelineVariable on Windows PowerShell 5.1 (cargo never sees the
    # package) and is ambiguous with -ProgressAction on PowerShell 7.4+
    # (the call throws before cargo starts). $args forwards every token.
    if ($args.Count -lt 1) { throw "Invoke-Checked requires a command" }
    $file = [string]$args[0]
    $commandArgs = [string[]]@($args | Select-Object -Skip 1)
    & $file @commandArgs
    if ($LASTEXITCODE -ne 0) {
        throw "$file $($commandArgs -join ' ') failed with exit $LASTEXITCODE"
    }
}

# The whole run, native tool output included (Invoke-Checked and
# Invoke-CargoBinBuild send it through the host), is saved to
# target/logs/build-<HEAD sha>-<timestamp>.log for the stamp trail. The
# transcript stops in finally, so a failed build leaves its log too.
$buildLog = Get-BuildLogPath -Root $root
$wingenPublish = $null
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $buildLog) | Out-Null
Start-Transcript -LiteralPath $buildLog -Force | Out-Null
Write-Output "BUILD_LOG $buildLog"
try {
    Write-Step "build-tauri-windows.ps1 -Mode $Mode (PowerShell $($PSVersionTable.PSVersion))"
    if ($Mode -eq 'Full') {
        $sevenZip = Get-SevenZip
        if (-not $sevenZip) { throw '7-Zip (7z.exe) is required to verify the NSIS and MSI installer payloads' }
    }
    if (-not (Test-IsWindowsHost)) { throw 'build-tauri-windows.ps1 builds Windows installers; run it on Windows.' }
    foreach ($tool in 'cargo', 'rustc', 'npm', 'npx', 'node') {
        if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool is required on PATH" }
    }
    Assert-NodeMajor -Major 26
    # Check the MSVC tools before any npm or cargo work so a machine without
    # them fails in seconds with the install command, not at the first link.
    if (-not (Test-MsvcBuildTool)) {
        throw ("Visual Studio 2022 Build Tools with the C++ workload are required to link the Tauri app and the MCP sidecar. " +
            "From an elevated prompt run: $(Get-MsvcBuildToolsInstallCommand)")
    }
    Import-VsDevEnv

    # Preflight: every file tauri.conf.json points at must exist before cargo
    # runs. A missing icon must fail here, before cargo starts.
    $conf = Get-Content -LiteralPath (Join-Path $srcTauri 'tauri.conf.json') -Raw | ConvertFrom-Json
    if ($Version) { $Uprev = [switch]$true }
    $cargoToml = Join-Path $root 'Cargo.toml'
    $cargoLock = Join-Path $root 'Cargo.lock'
    $baseVersion = if ($Version) { $Version } else { [string]$conf.version }
    if ([version]$baseVersion -lt [version]'1.0.4') { throw "Minimum supported desktop version is 1.0.4. Bring the changes forward before building." }
    if ($baseVersion -notmatch '^\d+\.\d+\.\d+$') { throw "tauri.conf.json version '$baseVersion' is not major.minor.patch; pass -Version" }
    $jsonVersion = '(?m)^(\s*"version"\s*:\s*")([^"]*)(")'
    $workspaceVersionPattern = '(?ms)(^\[workspace\.package\][ \t]*\r?$(?:(?!^\[).)*?^version\s*=\s*")([^"]*)(")'
    $versionFiles = @(
        @{ Name = 'docs/_config.yml'; Path = (Join-Path $root 'docs/_config.yml'); Pattern = '(?m)^(release:\s*")([^"]*)(")'; Count = 1 },
        @{ Name = 'src/gen_audio/__init__.py'; Path = (Join-Path $root 'src/gen_audio/__init__.py'); Pattern = '(?m)^(__version__\s*=\s*")([^"]*)(")'; Count = 1 },
        @{ Name = 'uv.lock (editable gen-audio)'; Path = (Join-Path $root 'uv.lock'); Pattern = '(?m)^(name = "gen-audio"\r?\nversion = ")([^"]*)("\r?\nsource = \{ editable = "\." \})'; Count = 1 },
        @{ Name = 'apps/desktop/src-tauri/tauri.conf.json'; Path = (Join-Path $srcTauri 'tauri.conf.json'); Pattern = $jsonVersion; Count = 1 },
        @{ Name = 'Cargo.toml [workspace.package]'; Path = $cargoToml; Pattern = $workspaceVersionPattern; Count = 1 },
        @{ Name = 'apps/desktop/package.json'; Path = (Join-Path $desktop 'package.json'); Pattern = $jsonVersion; Count = 1 },
        # The root entry and packages[""], both ahead of the first dependency.
        @{ Name = 'apps/desktop/package-lock.json (root)'; Path = (Join-Path $desktop 'package-lock.json'); Pattern = $jsonVersion; Count = 2; Before = '"node_modules/' },
        @{ Name = 'pyproject.toml [project]'; Path = (Join-Path $root 'pyproject.toml'); Pattern = '(?ms)(^\[project\][ \t]*\r?$(?:(?!^\[).)*?^version\s*=\s*")([^"]*)(")'; Count = 1 }
    )
    foreach ($file in $versionFiles) {
        if (-not (Test-Path -LiteralPath $file.Path -PathType Leaf)) {
            if ($Uprev) { throw "-Uprev: $($file.Name) is missing at $($file.Path)" }
            Write-Output "VERSION_SKIP $($file.Name) (no file)"
            continue
        }
        $text = [IO.File]::ReadAllText($file.Path)
        $limit = $text.Length
        if ($file.ContainsKey('Before') -and $text.IndexOf($file.Before) -ge 0) { $limit = $text.IndexOf($file.Before) }
        $found = @([regex]::Matches($text, $file.Pattern) | Where-Object { $_.Index -lt $limit } | Select-Object -First $file.Count)
        if ($found.Count -ne $file.Count) {
            if ($Uprev) { throw "-Uprev: $($file.Name) has no version field to set" }
            Write-Output "VERSION_SKIP $($file.Name) (no version field)"
            continue
        }
        $current = @($found | ForEach-Object { $_.Groups[2].Value } | Select-Object -Unique)
        if ($current.Count -eq 1 -and $current[0] -ceq $baseVersion) {
            Write-Output "VERSION_OK $($file.Name) $baseVersion"
            continue
        }
        if (-not $Uprev) {
            throw "VERSION_DRIFT $($file.Name) has $($current -join ', '), expected $baseVersion. Run the build with -Uprev."
        }
        # Replace from the last match back, so earlier offsets stay valid.
        foreach ($match in @($found | Sort-Object Index -Descending)) {
            $group = $match.Groups[2]
            $text = $text.Substring(0, $group.Index) + $baseVersion + $text.Substring($group.Index + $group.Length)
        }
        [IO.File]::WriteAllText($file.Path, $text, (New-Object Text.UTF8Encoding($false)))
        Write-Output "VERSION_SET $($file.Name) $($current -join ', ') -> $baseVersion"
    }
    if ($Uprev) {
        $conf = Get-Content -LiteralPath (Join-Path $srcTauri 'tauri.conf.json') -Raw | ConvertFrom-Json
        if ($conf.version -ne $baseVersion) { throw "tauri.conf.json version is $($conf.version) after -Uprev, expected $baseVersion" }
    }

    # cargo update --workspace --offline touches only our own crate versions.
    # It runs with -Uprev, or whenever Cargo.lock's workspace entries lag
    # Cargo.toml; any other lock change restores the lock and fails the build.
    if ((Test-Path -LiteralPath $cargoToml -PathType Leaf) -and (Test-Path -LiteralPath $cargoLock -PathType Leaf)) {
        $workspaceVersion = $null
        if ([IO.File]::ReadAllText($cargoToml) -match $workspaceVersionPattern) { $workspaceVersion = $Matches[2] }
        if (-not $workspaceVersion) { throw 'Cargo.toml has no [workspace.package] version' }
        $stalePattern = '(?m)^\[\[package\]\]\r?\nname = "([^"]+)"\r?\nversion = "([^"]+)"(?:\r?\n(?!source = )|\r?\n?\z)'
        $lockBefore = [IO.File]::ReadAllText($cargoLock)
        $stale = @([regex]::Matches($lockBefore, $stalePattern) | Where-Object { $_.Groups[2].Value -cne $workspaceVersion } |
                ForEach-Object { "$($_.Groups[1].Value) $($_.Groups[2].Value)" })
        if ($stale.Count -gt 0) { Write-Output "LOCK_STALE Cargo.lock workspace entries $($stale -join ', '); Cargo.toml says $workspaceVersion" }
        if ($Uprev -or $stale.Count -gt 0) {
            Write-Step 'cargo update --workspace --offline (workspace crate versions only)'
            Invoke-Checked cargo update --workspace --offline
            $lockAfter = [IO.File]::ReadAllText($cargoLock)
            $sides = @{}
            foreach ($side in @(@('before', $lockBefore), @('after', $lockAfter))) {
                $entries = @{}
                foreach ($block in (($side[1] -replace "`r`n", "`n") -split '(?m)^(?=\[\[package\]\]$)')) {
                    if ($block -notmatch '(?m)^name = "([^"]+)"$') { $entries['(lock header)'] = $block; continue }
                    $name = $Matches[1]
                    if ($block -match '(?m)^source = "([^"]+)"$') {
                        $entries["$name $([regex]::Match($block, '(?m)^version = "([^"]+)"$').Groups[1].Value) $($Matches[1])"] = $block
                    } else {
                        $entries["$name (workspace)"] = $block -replace '(?m)^version = "[^"]*"$', 'version = (workspace)'
                    }
                }
                $sides[$side[0]] = $entries
            }
            $foreign = New-Object System.Collections.Generic.List[string]
            foreach ($key in @(@($sides['before'].Keys) + @($sides['after'].Keys) | Sort-Object -Unique)) {
                if (-not $sides['before'].ContainsKey($key)) { $foreign.Add("LOCK_ADDED $key") }
                elseif (-not $sides['after'].ContainsKey($key)) { $foreign.Add("LOCK_REMOVED $key") }
                elseif ($sides['before'][$key] -cne $sides['after'][$key]) { $foreign.Add("LOCK_CHANGED $key") }
            }
            if ($foreign.Count -gt 0) {
                $foreign | ForEach-Object { Write-Output $_ }
                [IO.File]::WriteAllText($cargoLock, $lockBefore, (New-Object Text.UTF8Encoding($false)))
                throw "cargo update --workspace --offline changed $($foreign.Count) Cargo.lock entries outside the workspace crates; Cargo.lock was restored. Fix the lock by hand, then rebuild."
            }
            $left = @([regex]::Matches($lockAfter, $stalePattern) | Where-Object { $_.Groups[2].Value -cne $workspaceVersion })
            if ($left.Count -gt 0) { throw "Cargo.lock still has workspace entries other than $workspaceVersion after cargo update --workspace --offline" }
            Write-Output "LOCK_REFRESHED workspace crates at $workspaceVersion ($(if ($lockAfter -ceq $lockBefore) { 'Cargo.lock unchanged' } else { 'only workspace crate versions changed' }))"
        }
    }
    foreach ($icon in @($conf.bundle.icon)) {
        if (-not (Test-Path -LiteralPath (Join-Path $srcTauri $icon))) { throw "tauri.conf.json bundle.icon $icon is missing under $srcTauri" }
    }
    $hooks = $conf.bundle.windows.nsis.installerHooks
    if ($hooks -and -not (Test-Path -LiteralPath (Join-Path $srcTauri $hooks))) { throw "NSIS installerHooks $hooks is missing" }
    if ($conf.build.beforeBuildCommand -ne 'npm run build') {
        throw "tauri.conf.json build.beforeBuildCommand must be 'npm run build' (it runs in apps/desktop); found '$($conf.build.beforeBuildCommand)'"
    }

    # The desktop embeds apps/desktop/public/library through frontendDist.
    # A checkout without hydrated Git LFS objects contains pointer files instead of audio.
    if ($WavSource) {
        Write-Step "stage library WAVs from $WavSource (locked sha256 only)"
        Import-LibraryWav -Root $root -From $WavSource | ForEach-Object { Write-Output $_ }
    }
    $wavProblems = @(Get-LibraryWavProblem -Root $root)
    if ($wavProblems.Count -gt 0) {
        $wavProblems | ForEach-Object { Write-Output $_ }
        if ($AllowMissingLibraryWavs) {
            Write-Warning "$($wavProblems.Count) locked library WAV(s) are not staged locally; continuing with locked cube JSON/PNG assets (-AllowMissingLibraryWavs)."
        } else {
            throw ("$($wavProblems.Count) library WAV(s) missing or not the media.lock.json bytes. Run git lfs pull to hydrate the locked files. " +
                "Alternatively, pass -WavSource <folder with verified copies>.")
        }
    } else {
        Write-Step 'library WAVs match media.lock.json (sha256, bytes)'
    }

    $triple = ((& rustc -vV) | Select-String -Pattern '^host: ').ToString().Split(':', 2)[1].Trim()
    if ($LASTEXITCODE -ne 0 -or -not $triple) { throw 'could not read the rustc host triple' }
    Write-Step "host triple $triple"
    $cargoBuildArgs = @('--release', '--locked')
    $dotnetRestoreArgs = @()
    if ($NoRestore) {
        $env:CARGO_NET_OFFLINE = 'true'
        $cargoBuildArgs += '--offline'
        $dotnetRestoreArgs += '--no-restore'
    }

    # Sidecar freshness is cargo's fingerprint verdict plus a content hash, never
    # the file mtime: a no-op rebuild does not rewrite gen-audio-mcp.exe, so the
    # old mtime check called an up-to-date binary stale (SMAX had to run a scoped
    # clean of the two crates to get past it).
    Write-Step 'build gen-audio-mcp sidecar'
    $artifact = Invoke-CargoBinBuild -Package gen-audio-mcp -Bin gen-audio-mcp -ExtraArgs $cargoBuildArgs
    $sidecar = Get-Item -LiteralPath $artifact.Executable
    $sidecarHash = Get-Sha256 -LiteralPath $sidecar.FullName
    Write-Step "sidecar $($sidecar.FullName) $($sidecar.Length) bytes sha256 $sidecarHash; cargo: $(if ($artifact.Fresh) { 'up to date (fingerprint fresh)' } else { 'rebuilt' })"

    # Handshake on a free loopback port. 8765 may belong to an installed app.
    $port = Get-FreeLoopbackPort
    $addr = "127.0.0.1:$port"
    Write-Step "mcp initialize handshake on $addr"
    $descriptor = Join-Path ([IO.Path]::GetTempPath()) ("ga-build-" + [guid]::NewGuid().ToString('N') + '.addr')
    $previousDescriptor = $env:GEN_AUDIO_MCP_ADDR_FILE
    try {
        $env:GEN_AUDIO_MCP_ADDR_FILE = $descriptor
        $proc = Start-Process -FilePath $sidecar.FullName -ArgumentList @('--http', $addr) -PassThru -WindowStyle Hidden
    } finally {
        $env:GEN_AUDIO_MCP_ADDR_FILE = $previousDescriptor
    }
    try {
        $healthy = $false
        foreach ($attempt in 1..40) {
            try {
                $health = Invoke-WebRequest -Uri "http://$addr/health" -UseBasicParsing -TimeoutSec 2 |
                    Select-Object -ExpandProperty Content | ConvertFrom-Json
                if ($health.service -ne 'gen-audio-mcp' -or $health.role -ne 'mcp' -or -not $health.stateless) {
                    throw 'HTTP listener answered /health but is not the Gen-Audio stateless MCP service'
                }
                if ([int]$health.pid -ne $proc.Id) {
                    throw "MCP health PID $($health.pid) does not match launched sidecar $($proc.Id)"
                }
                $healthy = $true
                break
            } catch {
                if ($proc.HasExited) { throw "gen-audio-mcp exited with $($proc.ExitCode) before /health answered" }
                Start-Sleep -Milliseconds 250
            }
        }
        if (-not $healthy) { throw "gen-audio-mcp did not answer http://$addr/health" }
        $body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"build-tauri-windows","version":"0.1.0"}}}'
        $response = Invoke-WebRequest -Uri "http://$addr/mcp" -Method POST -ContentType 'application/json' -Body $body -UseBasicParsing
        $init = $response.Content | ConvertFrom-Json
        if ($init.result.protocolVersion -ne '2025-03-26') { throw "initialize negotiated '$($init.result.protocolVersion)', expected 2025-03-26" }
        if ($init.result.serverInfo.name -ne 'gen-audio') { throw "initialize serverInfo.name was '$($init.result.serverInfo.name)', expected gen-audio" }
        Write-Step 'mcp handshake ok (2025-03-26, gen-audio)'
    } finally {
        if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction Stop }
        if (Test-Path -LiteralPath $descriptor) {
            $lines = [IO.File]::ReadAllLines($descriptor)
            if ($lines.Count -ge 2 -and $lines[1] -eq "$($proc.Id)") {
                Remove-Item -LiteralPath $descriptor -Force -ErrorAction Stop
            }
        }
    }

    Write-Step 'build gen-audio-acp agent'
    $acpArtifact = Invoke-CargoBinBuild -Package gen-audio-acp -Bin gen-audio-acp -ExtraArgs $cargoBuildArgs
    $acp = Get-Item -LiteralPath $acpArtifact.Executable
    $acpHash = Get-Sha256 -LiteralPath $acp.FullName
    Write-Step "acp $($acp.FullName) $($acp.Length) bytes sha256 $acpHash; cargo: $(if ($acpArtifact.Fresh) { 'up to date (fingerprint fresh)' } else { 'rebuilt' })"

    # ACP uses stdio JSON-RPC, not MCP's HTTP listener. Prove the built binary
    # negotiates protocol 1 before allowing Tauri to package it as externalBin.
    $psi = New-Object System.Diagnostics.ProcessStartInfo $acp.FullName
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.WorkingDirectory = $root
    $acpProc = [System.Diagnostics.Process]::Start($psi)
    try {
        $acpProc.StandardInput.WriteLine('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}')
        $acpProc.StandardInput.Flush()
        $line = $acpProc.StandardOutput.ReadLineAsync()
        if (-not $line.Wait(15000) -or [string]::IsNullOrWhiteSpace($line.Result)) {
            throw 'gen-audio-acp did not answer initialize within 15 s'
        }
        $acpInit = $line.Result | ConvertFrom-Json
        if ($acpInit.result.protocolVersion -ne 1) {
            throw "gen-audio-acp negotiated protocolVersion '$($acpInit.result.protocolVersion)', expected 1"
        }
        if ($acpInit.result.agentInfo.name -ne 'gen-audio') {
            throw "gen-audio-acp agentInfo.name was '$($acpInit.result.agentInfo.name)', expected gen-audio"
        }
        $acpProc.StandardInput.Close()
        if (-not $acpProc.WaitForExit(5000)) { throw 'gen-audio-acp did not exit when stdin closed' }
        if ($acpProc.ExitCode -ne 0) {
            throw "gen-audio-acp exited with $($acpProc.ExitCode): $($acpProc.StandardError.ReadToEnd())"
        }
    } finally {
        if ($acpProc -and -not $acpProc.HasExited) { Stop-Process -Id $acpProc.Id -Force -ErrorAction Stop }
        if ($acpProc) { $acpProc.Dispose() }
    }
    Write-Step 'acp handshake ok (protocol 1, gen-audio)'

    Write-Step 'build wingen.audio Windows-native execution host'
    $desktopVersion = (Get-Content -LiteralPath (Join-Path $desktop 'package.json') -Raw | ConvertFrom-Json).version
    $wingenProject = Join-Path $root 'src\wingen.audio\wingen.audio.csproj'
    $wingenPublish = Join-Path $root ("target\wingen.audio\publish-" + [guid]::NewGuid().ToString('N'))
    Invoke-Checked dotnet publish $wingenProject '-c' 'Release' '-r' 'win-x64' '--self-contained' 'true' '-o' $wingenPublish @dotnetRestoreArgs `
        "-p:WingenHostVersion=$desktopVersion" '-p:EnforceCodeStyleInBuild=false' '-p:TreatWarningsAsErrors=false'
    $wingen = Get-Item -LiteralPath (Join-Path $wingenPublish 'wingen.audio.exe')
    $wingenHash = Get-Sha256 -LiteralPath $wingen.FullName
    $wingenVersion = & $wingen.FullName version 2>&1
    if ($LASTEXITCODE -ne 0) { throw "wingen.audio version failed with exit ${LASTEXITCODE}: $wingenVersion" }
    $wingenIdentity = $wingenVersion | Select-Object -Last 1 | ConvertFrom-Json
    if ($wingenIdentity.ok -ne $true -or $wingenIdentity.product -ne 'wingen.audio' -or
        $wingenIdentity.version -ne "${desktopVersion}.0") {
        throw "wingen.audio identity probe failed: $wingenVersion"
    }
    $wingenMxc = & $wingen.FullName mxc probe 2>&1
    if ($LASTEXITCODE -ne 0) { throw "wingen.audio MXC probe failed with exit ${LASTEXITCODE}: $wingenMxc" }
    $mxcIdentity = $wingenMxc | Select-Object -Last 1 | ConvertFrom-Json
    if ($mxcIdentity.ok -ne $true -or $mxcIdentity.supported -ne $true) {
        throw "wingen.audio requires a supported MXC host: $wingenMxc"
    }
    $wingenPowerTorch = & $wingen.FullName powertorch probe 2>&1
    if ($LASTEXITCODE -ne 0) { throw "wingen.audio PowerTorch probe failed with exit ${LASTEXITCODE}: $wingenPowerTorch" }
    $powerTorchIdentity = $wingenPowerTorch | Select-Object -Last 1 | ConvertFrom-Json
    $powerTorchPin = Get-Content -LiteralPath (Join-Path $root 'runtimes\powertorch.version.json') -Raw | ConvertFrom-Json
    if ($powerTorchIdentity.ok -ne $true -or $powerTorchIdentity.pin -ne $powerTorchPin.commit) {
        throw "wingen.audio PowerTorch pin/probe failed: $wingenPowerTorch"
    }
    Write-Step "wingen.audio $($wingen.FullName) $($wingen.Length) bytes sha256 $wingenHash; MXC $($mxcIdentity.nativeVersion); PowerTorch $($powerTorchIdentity.pin)"

    # Stage the sidecar where tauri externalBin expects it. Never copy a file
    # onto itself (the old script copied target\release\gen-audio-mcp.exe onto
    # the same path and failed).
    $binDir = Join-Path $srcTauri 'binaries'
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    $staged = Join-Path $binDir "gen-audio-mcp-$triple.exe"
    $stagedAcp = Join-Path $binDir "gen-audio-acp-$triple.exe"
    $stagedWingen = Join-Path $binDir "wingen.audio-$triple.exe"
    # Verify each fresh copy before replacing the destination, then verify the installed bytes.
    foreach ($binary in @(
        @{ Source = $sidecar.FullName; Target = $staged; Hash = $sidecarHash }
        @{ Source = $acp.FullName; Target = $stagedAcp; Hash = $acpHash }
        @{ Source = $wingen.FullName; Target = $stagedWingen; Hash = $wingenHash }
    )) {
        if ([IO.Path]::GetFullPath($binary.Target) -eq [IO.Path]::GetFullPath($binary.Source)) {
            throw "Refusing to copy $($binary.Target) onto itself"
        }
        $incoming = Join-Path $binDir ([IO.Path]::GetRandomFileName())
        [IO.File]::Copy($binary.Source, $incoming)
        try {
            if ((Get-Sha256 -LiteralPath $incoming) -ne $binary.Hash) { throw "Copy digest mismatch for $($binary.Source)" }
            if ([IO.File]::Exists($binary.Target)) {
                [IO.File]::Replace($incoming, $binary.Target, [System.Management.Automation.Language.NullString]::Value)
            } else {
                [IO.File]::Move($incoming, $binary.Target)
            }
        } finally {
            if ([IO.File]::Exists($incoming)) { [IO.File]::Delete($incoming) }
        }
        $actual = Get-Sha256 -LiteralPath $binary.Target
        if ($actual -ne $binary.Hash) { throw "Staged $($binary.Target) has sha256 $actual, expected $($binary.Hash)" }
        Write-Step "staged $($binary.Target) (sha256 $actual)"
    }

    Write-Step 'stage AgentVoice spectrogram previews for the desktop audio library'
    if (-not $VoiceProfileSource) {
        $outputDirectory = & $stagedWingen output-dir
        if ($LASTEXITCODE -ne 0) { throw 'Could not resolve the Wingen Audio output directory' }
        $defaultProfiles = Join-Path $outputDirectory 'persona-voice-casting\profiles'
        if (Test-Path -LiteralPath (Join-Path $defaultProfiles 'casting.json')) { $VoiceProfileSource = $defaultProfiles }
    }
    if ($VoiceProfileSource) { $env:GEN_AUDIO_VOICE_PROFILES = (Resolve-Path -LiteralPath $VoiceProfileSource).ProviderPath }
    $library = Join-Path $desktop 'public\library'
    $previewScript = Join-Path $root 'scripts\spectrogram_preview.py'
    $previewOutput = Join-Path $library 'agentvoice\previews'
    $repoPython = Join-Path $root '.venv\Scripts\python.exe'
    if ($PreviewPython) {
        Invoke-Checked $PreviewPython $previewScript $library $previewOutput --bitdot-host $stagedWingen
    } elseif (Test-Path -LiteralPath $repoPython -PathType Leaf) {
        Invoke-Checked $repoPython $previewScript $library $previewOutput --bitdot-host $stagedWingen
    } elseif ($NoRestore) {
        throw 'A configured Python environment with NumPy and Pillow is required with -NoRestore.'
    } elseif (Get-Command uv -ErrorAction SilentlyContinue) {
        Invoke-Checked uv run --no-project --with numpy --with pillow --with soundfile python $previewScript $library $previewOutput --bitdot-host $stagedWingen
    } else {
        Invoke-Checked python $previewScript $library $previewOutput --bitdot-host $stagedWingen
    }

    if ($NoRestore) {
        Write-Step 'reuse existing frontend dependencies (-NoRestore)'
    } else {
        Write-Step 'frontend dependencies (npm ci)'
        Push-Location $desktop
        try {
            Invoke-Checked npm ci
        } finally {
            Pop-Location
        }
    }

    # A release build never carries the dev fixture cards.
    if (Test-Path Env:VITE_GEN_AUDIO_FIXTURES) {
        Write-Step 'clearing VITE_GEN_AUDIO_FIXTURES for the release build'
        Remove-Item Env:VITE_GEN_AUDIO_FIXTURES
    }

    # Outputs are judged by content, never mtime: a no-op rebuild leaves an
    # up-to-date gen-audio.exe with its old mtime, which the old mtime check
    # called stale. Fingerprint them before the build, compare after.
    # Installers are this build's version (tauri.conf.json), not the newest file.
    $installerGlob = @{ nsis = "*_$($conf.version)_*-setup.exe"; msi = "*_$($conf.version)_*.msi" }
    $indexPath = Join-Path $desktop 'dist\index.html'
    $exePath = Join-Path $releaseDir 'gen-audio.exe'
    $before = @{ index = Get-OutputFingerprint -LiteralPath $indexPath; exe = Get-OutputFingerprint -LiteralPath $exePath }
    foreach ($kind in 'nsis', 'msi') {
        foreach ($old in @(Get-ChildItem -Path (Join-Path $releaseDir "bundle\$kind") -Filter $installerGlob[$kind] -ErrorAction SilentlyContinue)) {
            $before[$old.FullName] = Get-OutputFingerprint -LiteralPath $old.FullName
        }
    }

    # Legacy Windows Cargo bins share one deps executable. Only a fresh bin
    # fingerprint can identify which unit produced the executable in this build.
    $legacyBins = @(Get-CargoUnit -ProfileDir $releaseDir -Package 'gen-audio-desktop' | Where-Object {
        $_.Layout -eq 'legacy' -and @($_.FingerprintFiles -match '^bin-gen[-_]audio[-_]desktop$').Count -gt 0
    })
    if ($legacyBins.Count -gt 0) {
        $targetDir = Get-Item -LiteralPath (Join-Path $root 'target')
        $releaseProfile = Get-Item -LiteralPath (Join-Path $targetDir.FullName 'release')
        $fingerprints = Get-Item -LiteralPath (Join-Path $releaseProfile.FullName '.fingerprint')
        foreach ($dir in @($targetDir, $releaseProfile, $fingerprints)) {
            if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unexpected Cargo directory link: $($dir.FullName)" }
        }
        foreach ($unit in $legacyBins) {
            $dir = Get-Item -LiteralPath $unit.Fingerprint
            if ($dir.Parent.FullName -ne $fingerprints.FullName -or $dir.Name -ne "gen-audio-desktop-$($unit.Hash)" -or
                ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Unexpected desktop fingerprint directory: $dir" }
            foreach ($name in @($unit.FingerprintFiles -match '^bin-gen[-_]audio[-_]desktop$')) {
                $marker = Get-Item -LiteralPath (Join-Path $dir.FullName $name)
                if ($marker.PSIsContainer -or ($marker.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Unexpected Cargo fingerprint: $marker" }
                Remove-Item -LiteralPath $marker.FullName -ErrorAction Stop
            }
        }
        Write-Step "invalidated $($legacyBins.Count) legacy desktop bin unit(s) for relinking"
    }

    # tauri build runs beforeBuildCommand (npm run build) in apps/desktop, so
    # dist is rebuilt before cargo compiles the WebView.
    $tauriArgs = @('--no', '--', $TauriCli, 'build')
    if ($Mode -eq 'Full') { $tauriArgs += @('--bundles', 'nsis,msi') } else { $tauriArgs += '--no-bundle' }
    $tauriArgs += @('--', '--locked')
    if ($NoRestore) { $tauriArgs += '--offline' }
    Write-Step "npx $($tauriArgs -join ' ')"
    Push-Location $srcTauri
    try {
        Invoke-Checked npx @tauriArgs
    } finally {
        Pop-Location
    }

    # The exe embeds dist, so dist must hold this tree's public files byte for
    # byte, and an index.html with the header whose script and style assets exist.
    $index = Assert-BuildOutput -LiteralPath $indexPath -What 'apps/desktop/dist/index.html' -Before $before.index
    $drift = @(Get-DistCopyDrift -Source (Join-Path $desktop 'public') -Dist (Join-Path $desktop 'dist'))
    if ($drift.Count -gt 0) {
        $drift | ForEach-Object { Write-Output $_ }
        throw "dist does not hold this tree's apps/desktop/public ($($drift.Count) file(s)); the embedded UI would be stale"
    }
    $html = Get-Content -LiteralPath $index.Path -Raw
    foreach ($ref in @([regex]::Matches($html, '(?:src|href)="/(assets/[^"]+)"') | ForEach-Object { $_.Groups[1].Value })) {
        if (-not (Test-Path -LiteralPath (Join-Path (Join-Path $desktop 'dist') $ref) -PathType Leaf)) { throw "dist/index.html references /$ref, which is not in dist" }
    }
    foreach ($marker in "<title>$($conf.productName)</title>", 'id="layer-switch"', 'id="board"') {
        if ($html -notmatch [regex]::Escape($marker)) { throw "dist/index.html has no '$marker'; rebuild the $($conf.productName) desktop UI" }
    }
    if ($html -match '/src/main\.ts') { throw 'dist/index.html references /src/main.ts; that is the Vite dev page, not a production build' }
    # Release ships the Library deck only: no dev fixture assets, no example deck chunk.
    $distAssets = Get-Content -Raw -LiteralPath (Join-Path $desktop 'dist\library\assets.json')
    foreach ($claim in 'fixture_tone', 'reference_only') {
        if ($distAssets -match [regex]::Escape("`"$claim`"")) { throw "dist/library/assets.json carries a dev fixture ($claim); release must not ship spec-fixture, cube-fixture or bench-ref" }
    }
    $exampleChunk = @(Get-ChildItem -LiteralPath (Join-Path $desktop 'dist\assets') -Filter 'viewport.example-*.js' -ErrorAction SilentlyContinue)
    if ($exampleChunk.Count -gt 0) { throw "dist has $($exampleChunk[0].Name); VITE_GEN_AUDIO_FIXTURES leaked into a release build" }
    Write-Step "frontend dist ok $($index.Path) sha256 $($index.Sha256) ($($index.State); public files match; no dev fixtures)"

    $exe = Assert-BuildOutput -LiteralPath $exePath -What 'target\release\gen-audio.exe' -Before $before.exe
    # Provenance: tauri copies cargo's gen-audio-desktop binary to
    # target\release\gen-audio.exe and bundles that file. Exactly one cargo
    # unit must hold a bin with the same sha256: that proves the exe is this
    # build's compile output, not a leftover copy, and picks the cargo layout
    # (Get-CargoUnit) the checks below read. cargo 1.100 writes no
    # .fingerprint dir, so the old .fingerprint-only gate found 0 and failed.
    # Units an older cargo left in the other layout are listed and ignored.
    $desktopUnits = @(Get-CargoUnit -ProfileDir $releaseDir -Package 'gen-audio-desktop')
    # Where the unit's binary is: current layout build\<pkg>\<hash>\out\
    # gen_audio_desktop.exe (cargo 1.100); legacy layout deps\gen_audio_desktop.exe
    # (cargo 1.90 on Windows: bins carry no hash suffix, so the pdb name stays
    # stable) or deps\gen_audio_desktop-<hash>.exe. tauri copies it to
    # gen-audio.exe and may leave its bundle-type marker set there, so a
    # match is byte-equal except those three letters (Compare-TauriBundleExe).
    $binMatches = @(foreach ($unit in $desktopUnits) {
            if (@($unit.FingerprintFiles | Where-Object { $_ -match '^bin-gen[-_]audio[-_]desktop$' }).Count -eq 0) { continue }
            $candidates = if ($unit.Layout -eq 'current') { @(Join-Path $unit.Out 'gen_audio_desktop.exe') } else { @((Join-Path $unit.Out "gen_audio_desktop-$($unit.Hash).exe"), (Join-Path $unit.Out 'gen_audio_desktop.exe')) }
            foreach ($binPath in $candidates) {
                if (-not (Test-Path -LiteralPath $binPath -PathType Leaf)) { continue }
                $same = (Get-Sha256 -LiteralPath $binPath) -eq $exe.Sha256
                if (-not $same) {
                    try { $null = Compare-TauriBundleExe -Built $binPath -Payload $exe.Path; $same = $true } catch { $same = $false }
                }
                if ($same) { [pscustomobject]@{ Unit = $unit; Path = $binPath }; break }
            }
        })
    if ($binMatches.Count -ne 1) {
        throw ("expected exactly one cargo gen-audio-desktop bin unit under $releaseDir whose binary matches gen-audio.exe (sha256 $($exe.Sha256), or equal but for the tauri bundle-type marker), " +
            "found $($binMatches.Count) ($($desktopUnits.Count) desktop unit(s) seen); the exe is not provably this build's")
    }
    $layout = $binMatches[0].Unit.Layout
    $units = @($desktopUnits | Where-Object { $_.Layout -eq $layout })
    $ignored = @($desktopUnits | Where-Object { $_.Layout -ne $layout })
    Write-Step "exe provenance: cargo unit $($binMatches[0].Unit.Hash) ($layout layout) $($binMatches[0].Path) matches gen-audio.exe$(if ($ignored.Count) { "; ignoring $($ignored.Count) unit(s) in the $($ignored[0].Layout) layout" })"

    # No localhost: a dev build (no custom-protocol) makes tauri-build emit
    # cargo:rustc-cfg=dev, and that exe loads devUrl http://localhost:1420.
    # Every gen-audio-desktop build-script output is checked, whatever its
    # mtime (a no-op rebuild does not rewrite it; the fingerprint gate below
    # allows only one desktop configuration). None found is a failure: a
    # check over zero outputs proves nothing.
    $outputs = @($units | Where-Object { Test-Path -LiteralPath $_.BuildScriptOutput -PathType Leaf } |
            ForEach-Object { Get-Item -LiteralPath $_.BuildScriptOutput })
    if ($outputs.Count -eq 0) { throw "no gen-audio-desktop build-script output in cargo's $layout layout under $releaseDir; cannot rule out a dev (devUrl) build" }
    foreach ($output in $outputs) {
        if (Select-String -LiteralPath $output.FullName -Pattern 'cargo:rustc-cfg=dev' -SimpleMatch -Quiet) {
            throw "dev build detected ($($output.FullName) has cargo:rustc-cfg=dev); this exe would load http://localhost:1420"
        }
    }
    Write-Step "no dev cfg in gen-audio-desktop build-script output ($($outputs.Count) checked)"
    # Fingerprint gate: the desktop lib unit this exe was linked against.
    # The matched bin unit's fingerprint JSON lists each dependency as
    # [pkg, crate, public, u64]; a lib unit's fingerprint file holds that u64
    # as 16 hex digits, little-endian. A lib unit left by an earlier build of
    # another commit (other dependencies, version or features) keeps its own
    # hash in target\; it is listed and ignored, never counted as this build.
    # Exactly one lib unit must carry the fingerprint the bin links.
    $libUnits = @($units | Where-Object { @($_.FingerprintFiles | Where-Object { $_ -eq 'lib-gen_audio_desktop_lib' }).Count -gt 0 })
    $binUnit = $binMatches[0].Unit
    $binJsonName = @($binUnit.FingerprintFiles | Where-Object { $_ -match '^bin-gen[-_]audio[-_]desktop\.json$' })
    if ($binJsonName.Count -ne 1) { throw "cargo bin unit $($binUnit.Hash) has $($binJsonName.Count) bin-gen-audio-desktop.json fingerprint files; cannot tell which desktop lib it links" }
    $binJson = Get-Content -Raw -LiteralPath (Join-Path $binUnit.Fingerprint $binJsonName[0])
    $libDep = [regex]::Matches($binJson, '\[\s*(?:\d+|"[^"]*")\s*,\s*"gen_audio_desktop_lib"\s*,\s*(?:true|false)\s*,\s*(\d+)\s*\]')
    if ($libDep.Count -ne 1) { throw "cargo bin unit $($binUnit.Hash) lists $($libDep.Count) gen_audio_desktop_lib dependencies in $($binJsonName[0]), expected 1" }
    $linked = ([BitConverter]::GetBytes([UInt64]::Parse($libDep[0].Groups[1].Value)) | ForEach-Object { $_.ToString('x2') }) -join ''
    $fingerprints = @($libUnits | Where-Object {
            $libFile = Join-Path $_.Fingerprint 'lib-gen_audio_desktop_lib'
            (Test-Path -LiteralPath $libFile -PathType Leaf) -and ((Get-Content -Raw -LiteralPath $libFile).Trim() -eq $linked)
        })
    $staleLibs = @($libUnits | Where-Object { $fingerprints -notcontains $_ })
    Write-Step "gen-audio-desktop lib fingerprints: $($libUnits.Count) ($layout layout: $(($libUnits | ForEach-Object { $_.Hash }) -join ', ')); bin links $linked in $(($fingerprints | ForEach-Object { $_.Hash }) -join ', ')$(if ($staleLibs.Count) { "; ignoring stale unit(s) $(($staleLibs | ForEach-Object { $_.Hash }) -join ', ')" })"
    if ($fingerprints.Count -ne 1) {
        throw "expected exactly one gen-audio-desktop lib unit in cargo's $layout layout under $releaseDir with the fingerprint $linked that gen-audio.exe's bin unit links, found $($fingerprints.Count) of $($libUnits.Count)"
    }
    Write-Step "exe $($exe.Path) sha256 $($exe.Sha256) ($($exe.State))"

    if ($Mode -eq 'Full') {
        $bundleDir = Join-Path $releaseDir 'bundle'
        foreach ($kind in 'nsis', 'msi') {
            $found = @(Get-ChildItem -Path (Join-Path $bundleDir $kind) -Filter $installerGlob[$kind] -ErrorAction SilentlyContinue)
            if ($found.Count -ne 1) { throw "expected one $kind installer $($installerGlob[$kind]) (version $($conf.version)) under $bundleDir\$kind, found $($found.Count): $(($found | ForEach-Object { $_.Name }) -join ', ')" }
            $installer = $found[0].FullName
            $built = Assert-BuildOutput -LiteralPath $installer -What "$kind installer" -Before $before[$installer]
            Write-Output "INSTALLER path=$($built.Path) size=$($built.Length) sha256=$($built.Sha256) state=$($built.State)"
            # The exe the installer actually carries (NSIS: gen-audio.exe; MSI cab: Path).
            $payloadDir = Join-Path $releaseDir "payload-check\$kind"
            if (Test-Path -LiteralPath $payloadDir) { Remove-Item -LiteralPath $payloadDir -Recurse -Force }
            New-Item -ItemType Directory -Force -Path $payloadDir | Out-Null
            try {
                $member = if ($kind -eq 'nsis') { 'gen-audio.exe' } else { 'Path' }
                Invoke-Checked $sevenZip e $installer $member "-o$payloadDir" -y | Out-Null
                $payloadExe = Join-Path $payloadDir $member
                if (-not (Test-Path -LiteralPath $payloadExe -PathType Leaf)) { throw "$kind installer has no $member payload" }
                $match = Compare-TauriBundleExe -Built $exe.Path -Payload $payloadExe
                Write-Output "INSTALLER_PAYLOAD kind=$kind sha256=$($match.PayloadSha256) bundle_type=$($match.PayloadType) built_bundle_type=$($match.BuiltType) marker_offset=$($match.Offset) other_bytes=identical"
            } finally {
                Remove-Item -LiteralPath (Join-Path $releaseDir 'payload-check') -Recurse -Force -ErrorAction SilentlyContinue
            }
        }

        # Run only after the NSIS and MSI outputs (including the app payload)
        # have passed their content/provenance gates. Pass those exact hashes so
        # MSIX and NuGet cannot silently package different release binaries.
        $packArgs = @{
            ExpectedExeSha256 = $exe.Sha256
            ExpectedMcpSha256 = $sidecarHash
            ExpectedAcpSha256 = $acpHash
            ExpectedWingenSha256 = $wingenHash
        }
        if ($CertificateThumbprint) { $packArgs.CertificateThumbprint = $CertificateThumbprint }
        & (Join-Path $PSScriptRoot 'pack-windows-msix-nuget.ps1') @packArgs
    }

    # The two sidecars share a desktop. Credentials stay in the runtime descriptor.
    $pluginId = $conf.productName.ToLowerInvariant().Replace(' ', '-')
    $pluginEnv = @{ GEN_AUDIO_REPO = $root }
    $manifest = [ordered]@{
        '$schema' = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
        name = $pluginId
        version = $conf.version
        description = "Control the running $($conf.productName) desktop, inspect voice models and recordings, and run audio pipelines."
        extensions = @{ 'labs.darbot.acp' = @{ command = './gen-audio-acp.exe'; env = $pluginEnv } }
    }
    $mcp = [ordered]@{
        '$schema' = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json'
        mcpServers = @{ $pluginId = @{ type = 'stdio'; command = './gen-audio-mcp.exe'; args = @('--desktop'); env = $pluginEnv } }
    }
    [IO.File]::WriteAllText((Join-Path $releaseDir 'plugin.json'), ($manifest | ConvertTo-Json -Depth 8))
    [IO.File]::WriteAllText((Join-Path $releaseDir 'mcp.json'), ($mcp | ConvertTo-Json -Depth 8))
    Write-Output "BUILD_OK mode=$Mode exe=$($exe.Path) size=$($exe.Length) sha256=$($exe.Sha256) state=$($exe.State) log=$buildLog"
} catch {
    # Record the failure inside the transcript before it closes, then rethrow.
    Write-Output "BUILD_FAIL log=$buildLog $($_.Exception.Message)"
    throw
} finally {
    $env:GEN_AUDIO_VOICE_PROFILES = $previousVoiceProfileSource
    $env:CARGO_NET_OFFLINE = $previousCargoOffline
    if ($wingenPublish) {
        Remove-Item -LiteralPath $wingenPublish -Recurse -Force -ErrorAction SilentlyContinue
    }
    Stop-Transcript | Out-Null
}
