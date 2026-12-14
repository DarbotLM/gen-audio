#Requires -Version 5.1
<#
.SYNOPSIS
Bootstrap, configure, build, test, launch, and verify a Gen-Audio Windows node.

.DESCRIPTION
Run this entry point from a checkout or download it directly from GitHub. A Node
run preserves an existing checkout, installs the complete locked Python, Rust,
and npm framework, stages checksum-verified Kokoro assets, persists local
checkout-scoped runtime configuration, and launches the node, MCP, and UI
preview services. Overlapping runs of the same checkout are rejected by a named
lease. Skipped validation or best-effort warnings produce a degraded exit code.

The Speech step reuses or clones the DarbotLM misaki, kokoro and kokoro-onnx
existing sibling checkouts, falling back to adaptive_framework, and preserves local WIP. It installs
Misaki/Kokoro into a Python 3.15.2 venv and provisions kokoro-onnx in an
isolated Python 3.15.2 venv using the DarbotLM/fonnx cp315 ONNX Runtime wheel,
verifies imports, and renders a real ONNX WAV. The MSVC check accepts only a Visual Studio whose
toolset has both the x64 compiler and the x64 libraries, so a VS 2026 Build Tools
install without them falls back to VS 2022 (or prompts for it).

.EXAMPLE
pwsh -NoProfile -File .\scripts\toolbox.ps1 -Step Node -RepoRoot G:\gen-audio
.EXAMPLE
pwsh -NoProfile -File $env:TEMP\gen-audio-toolbox.ps1 -Step Node -RepoRoot G:\gen-audio
.PARAMETER AcceptPackageAgreement
WinGet package ids whose package license the operator has reviewed and accepts
for this run, for example 'Rustlang.Rustup'. A missing dependency whose id is
not listed stops the run with the exact install command instead of accepting
its agreement automatically.
#>
[CmdletBinding()]
param(
    [ValidateSet('All', 'Node', 'Deps', 'Models', 'Build', 'Adaptive', 'Speech', 'Test', 'Start', 'Verify')]
    [string[]]$Step = @('All'),
    [string]$RepoRoot,
    [string]$CheckoutPath,
    [string]$RepoUrl = 'https://github.com/DarbotLM/gen-audio.git',
    [string]$RepoRef = 'main',
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string]$NodeVersion = '26.13.1',
    [ValidateRange(0, 65535)][int]$NodePort = 0,
    [ValidateRange(0, 65535)][int]$McpPort = 0,
    [ValidateRange(0, 65535)][int]$PreviewPort = 0,
    [string]$LogRoot = (Join-Path $env:LOCALAPPDATA 'gen-audio\toolbox\logs'),
    [string[]]$AcceptPackageAgreement = @(),
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string]$UvMinimumVersion = '0.9.0',
    [ValidatePattern('^\d+\.\d+(\.\d+)?$')]
    [string]$PythonVersion = '3.15.2',
    [string]$SpeechSourceRoot,
    [ValidatePattern('^[A-Za-z0-9-]+$')]
    [string]$SpeechSourceOwner = 'DarbotLM',
    [switch]$SkipTests,
    [switch]$NoBrowser,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$PSNativeCommandUseErrorActionPreference = $false
if ($Help) {
    Get-Help $PSCommandPath -Detailed
    return
}

# The nested implementation functions read these parameters through script scope;
# the snapshot is also logged so a run records the options it was invoked with.
$script:ToolboxOptions = [ordered]@{
    Step = $Step; RepoRoot = $RepoRoot; CheckoutPath = $CheckoutPath; RepoUrl = $RepoUrl; RepoRef = $RepoRef
    NodeVersion = $NodeVersion; NodePort = $NodePort; McpPort = $McpPort; PreviewPort = $PreviewPort
    LogRoot = $LogRoot; AcceptPackageAgreement = $AcceptPackageAgreement; UvMinimumVersion = $UvMinimumVersion
    PythonVersion = $PythonVersion; SpeechSourceRoot = $SpeechSourceRoot; SpeechSourceOwner = $SpeechSourceOwner
    SkipTests = [bool]$SkipTests; NoBrowser = [bool]$NoBrowser
}
$script:RunStartedAt = Get-Date
$script:PathPrefix = @()
$script:OriginalPath = $env:Path
$script:LogPath = $null
$script:TranscriptPath = $null
$script:RuntimeDir = $null
$script:RuntimeConfig = $null
$script:LeaseMutex = $null
$script:LeaseDigest = ''
$script:LeaseOwned = $false
$script:BestEffortWarnings = New-Object System.Collections.Generic.List[string]
$script:ValidationSkipped = $false
$script:MsvcInstall = $null
$script:SpeechSources = @(
    @{ Name = 'misaki'; Module = 'misaki' },
    @{ Name = 'kokoro'; Module = 'kokoro' },
    @{ Name = 'kokoro-onnx'; Module = 'kokoro_onnx' }
)
# APPINSTALLER_CLI_ERROR_NO_APPLICABLE_INSTALLER (0x8A150010)
$script:WingetNoApplicableInstaller = -1978335216
# ERROR_INSTALL_USEREXIT (1602) and ERROR_CANCELLED (1223): a declined, timed-out
# or unattended UAC prompt for a machine-scope installer.
$script:InstallerCancelledCodes = @(1602, 1223)

function Resolve-SessionPath {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $paths = @($script:PathPrefix) + ($script:OriginalPath -split ';') + ($machine -split ';') + ($user -split ';')
    $env:Path = ($paths | Where-Object { $_ } | Select-Object -Unique) -join ';'
}

function Add-PathPrefix {
    param([Parameter(Mandatory = $true)][string]$Directory)
    if ((Test-Path -LiteralPath $Directory) -and $script:PathPrefix -notcontains $Directory) {
        $script:PathPrefix = @($Directory) + $script:PathPrefix
        Resolve-SessionPath
    }
}

function Resolve-ToolboxCheckoutRoot {
    param([Parameter(Mandatory = $true)][string]$Path)
    $trimmed = $Path.Trim()
    if ($trimmed.Length -ge 2 -and
        (($trimmed[0] -eq '"' -and $trimmed[-1] -eq '"') -or
         ($trimmed[0] -eq "'" -and $trimmed[-1] -eq "'"))) {
        $trimmed = $trimmed.Substring(1, $trimmed.Length - 2).Trim()
    }
    if (-not $trimmed) { throw 'Checkout root is empty.' }
    $full = [IO.Path]::GetFullPath($trimmed)
    $root = [IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) {
        $full = $full.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
    }
    if (Test-Path -LiteralPath $full) {
        $resolved = (Resolve-Path -LiteralPath $full -ErrorAction Stop).ProviderPath
        $full = if ($resolved.Length -gt [IO.Path]::GetPathRoot($resolved).Length) {
            $resolved.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
        } else { $resolved }
    }
    return $full
}

function Resolve-ToolboxRepositoryTarget {
    $candidate = $null
    if ($RepoRoot) { $candidate = $RepoRoot }
    elseif ($CheckoutPath) { $candidate = $CheckoutPath }
    else {
        $adjacent = Join-Path $PSScriptRoot '..'
        if ((Test-Path -LiteralPath (Join-Path $adjacent 'pyproject.toml') -PathType Leaf) -and
            (Select-String -LiteralPath (Join-Path $adjacent 'pyproject.toml') -SimpleMatch 'name = "gen-audio"' -Quiet)) {
            $candidate = $adjacent
        }
    }
    if (-not $candidate) {
        throw 'No gen-audio checkout was detected. Pass -RepoRoot, for example -RepoRoot G:\gen-audio.'
    }
    if (-not [IO.Path]::IsPathRooted($candidate.Trim())) {
        $candidate = Join-Path ([IO.Directory]::GetCurrentDirectory()) $candidate.Trim()
    }
    $script:RepoRoot = Resolve-ToolboxCheckoutRoot $candidate
    $RepoRoot = $script:RepoRoot
}

function Request-ToolboxLease {
    $canonical = Resolve-ToolboxCheckoutRoot $RepoRoot
    $bytes = [Text.Encoding]::UTF8.GetBytes($canonical.ToUpperInvariant())
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = (($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) -join '').Substring(0, 16) }
    finally { $sha.Dispose() }
    $name = "Local\gen-audio-toolbox-$digest"
    $script:LeaseMutex = New-Object Threading.Mutex($false, $name)
    if (-not $script:LeaseMutex.WaitOne(0)) {
        $script:LeaseMutex.Dispose()
        $script:LeaseMutex = $null
        throw "Another toolbox run owns the checkout lease for $RepoRoot"
    }
    $script:LeaseOwned = $true
    $script:LeaseDigest = $digest
    Write-ToolboxLog 'INFO' "Acquired checkout lease for $RepoRoot ($digest)."
}

function Complete-ToolboxLease {
    if ($script:LeaseOwned -and $script:LeaseMutex) {
        $script:LeaseMutex.ReleaseMutex()
        $script:LeaseOwned = $false
    }
    if ($script:LeaseMutex) {
        $script:LeaseMutex.Dispose()
        $script:LeaseMutex = $null
    }
}

function Add-BestEffortWarning {
    param([Parameter(Mandatory = $true)][string]$Message)
    $script:BestEffortWarnings.Add($Message)
    Write-ToolboxLog 'WARN' $Message
}

function Get-Tool {
    param([Parameter(Mandatory = $true)][string[]]$Names)
    foreach ($name in $Names) {
        $command = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($command) { return $command.Source }
    }
    return $null
}

function Get-FileSha256 {
    param([Parameter(Mandatory = $true)][string]$LiteralPath)
    $stream = [IO.File]::Open((Resolve-Path -LiteralPath $LiteralPath).ProviderPath,
        [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash($stream)
    } finally {
        $sha.Dispose()
        $stream.Dispose()
    }
    return (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Write-ToolboxLog {
    param(
        [ValidateSet('INFO', 'WARN', 'ERROR', 'STEP', 'OK', 'CMD')]
        [string]$Level,
        [Parameter(Mandatory = $true)][string]$Message
    )
    $clean = ($Message -replace "`r?`n", ' ')
    $line = '{0} {1,-5} {2}' -f (Get-Date).ToString('o'), $Level, $clean
    if ($script:LogPath) {
        [IO.File]::AppendAllText($script:LogPath, $line + [Environment]::NewLine,
            (New-Object Text.UTF8Encoding($false)))
    }
    Write-Output $line
}

function Initialize-Logging {
    New-Item -ItemType Directory -Force -Path $LogRoot | Out-Null
    $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss-fff') + "-$PID"
    $script:LogPath = Join-Path $LogRoot "toolbox-$stamp.log"
    $script:TranscriptPath = Join-Path $LogRoot "toolbox-$stamp.transcript.log"
    try { Start-Transcript -LiteralPath $script:TranscriptPath -Force | Out-Null }
    catch { Add-BestEffortWarning "Transcript not started: $($_.Exception.Message)" }
}

function Complete-Logging {
    try { Stop-Transcript | Out-Null }
    catch { Add-BestEffortWarning "Transcript stop failed: $($_.Exception.Message)" }
}

function Invoke-External {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [string]$WorkingDirectory = $RepoRoot
    )
    if (-not (Test-Path -LiteralPath $WorkingDirectory)) {
        $WorkingDirectory = [IO.Directory]::GetCurrentDirectory()
    }
    Write-ToolboxLog 'CMD' "$FilePath $($Arguments -join ' ') (cwd: $WorkingDirectory)"
    $originalDirectory = [IO.Directory]::GetCurrentDirectory()
    Set-Location -LiteralPath $WorkingDirectory
    # Windows PowerShell 5.1 turns any native stderr line into a terminating
    # NativeCommandError under ErrorActionPreference=Stop (uv writes download
    # progress to stderr). The exit code is the failure signal, so log stderr.
    $previousPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $global:LASTEXITCODE = 0
        & $FilePath @Arguments 2>&1 | ForEach-Object {
            $line = if ($_ -is [Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" }
            if ($line) { Write-ToolboxLog 'CMD' $line }
        }
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousPreference
        Set-Location -LiteralPath $originalDirectory
    }
    if ($code -ne 0) {
        throw "$FilePath exited with ${code}: $($Arguments -join ' ')"
    }
}

function Install-WingetPackage {
    param(
        [Parameter(Mandatory = $true)][string]$Id,
        [string[]]$Extra = @(),
        [switch]$Machine
    )
    $winget = Get-Tool @('winget.exe')
    if (-not $winget) { throw 'WinGet is required to install system dependencies.' }
    $scope = if ($Machine) { 'machine' } else { 'user' }
    if ($AcceptPackageAgreement -notcontains $Id) {
        throw ("$Id is required but not installed, and its package agreement has not been accepted for this run. " +
            "Review the license (winget show --id $Id --exact --source winget), then either install it yourself " +
            "(winget install --id $Id --exact --source winget --scope $scope) or rerun this toolbox with " +
            "-AcceptPackageAgreement $Id.")
    }
    $arguments = @(
        'install', '--id', $Id, '--exact', '--source', 'winget',
        '--silent', '--disable-interactivity',
        '--accept-source-agreements', '--accept-package-agreements'
    )
    try {
        try { Invoke-External $winget ($arguments + @('--scope', $scope) + $Extra) $RepoRoot }
        catch {
            # Some manifests (Rustlang.Rustup) publish no installer for an explicit
            # user scope. Retry once with the manifest's own default scope.
            if ($script:InstallerCancelledCodes -contains $global:LASTEXITCODE) {
                throw ("$Id was not installed: the installer was cancelled (exit $global:LASTEXITCODE), usually a declined " +
                    "or unattended UAC prompt. Run from an elevated prompt: winget install --id $Id --exact --source winget --scope $scope")
            }
            if ($Machine -or $global:LASTEXITCODE -ne $script:WingetNoApplicableInstaller) { throw }
            Write-ToolboxLog 'INFO' "$Id has no $scope-scope installer; retrying with the manifest default scope."
            Invoke-External $winget ($arguments + $Extra) $RepoRoot
        }
    }
    catch {
        if (-not (Get-Tool @($Id.Split('.')[-1]))) { throw }
        Add-BestEffortWarning "$Id reported an installation error, but its tool is now available; continuing in degraded mode."
    }
    Resolve-SessionPath
}

function Test-Checkout {
    $manifest = Join-Path $RepoRoot 'pyproject.toml'
    return (Test-Path -LiteralPath $manifest -PathType Leaf) -and
        (Select-String -LiteralPath $manifest -SimpleMatch 'name = "gen-audio"' -Quiet)
}

function Initialize-Repository {
    $script:RepoRoot = Resolve-ToolboxCheckoutRoot $RepoRoot
    $RepoRoot = $script:RepoRoot
    if (Test-Checkout) {
        if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot '.git'))) {
            throw "A Gen-Audio tree exists at $RepoRoot but it is not a Git checkout."
        }
        Write-ToolboxLog 'OK' "Using existing checkout: $RepoRoot"
    } else {
        if ((Test-Path -LiteralPath $RepoRoot) -and
            @(Get-ChildItem -LiteralPath $RepoRoot -Force -ErrorAction SilentlyContinue).Count) {
            throw "Refusing to overwrite non-empty checkout path: $RepoRoot"
        }
        $git = Get-Tool @('git.exe')
        if (-not $git) { Install-WingetPackage -Id 'Git.Git'; $git = Get-Tool @('git.exe') }
        if (-not $git) { throw 'git was not found after installation.' }
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $RepoRoot) | Out-Null
        Invoke-External $git @('clone', '--branch', $RepoRef, '--single-branch', $RepoUrl, $RepoRoot) (Split-Path -Parent $RepoRoot)
        if (-not (Test-Checkout)) { throw "The cloned repository is not Gen-Audio: $RepoRoot" }
        Write-ToolboxLog 'OK' "Cloned $RepoUrl at $RepoRef to $RepoRoot"
    }
    $runtimeLibrary = Join-Path $RepoRoot 'scripts\lib\runtime-config.ps1'
    . $runtimeLibrary
    # Dot-sourcing inside this function scopes the library's functions to it, so
    # later steps (Write-RuntimeDescriptor) could not call them. Promote every
    # function the library defines to script scope.
    $libraryAst = [Management.Automation.Language.Parser]::ParseFile($runtimeLibrary, [ref]$null, [ref]$null)
    foreach ($definition in $libraryAst.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
        Set-Item -Path "function:script:$($definition.Name)" -Value (Get-Item -LiteralPath "function:$($definition.Name)").ScriptBlock
    }
    $script:RuntimeConfig = Read-GenAudioRuntimeConfig -RepoRoot $RepoRoot -NodePort $NodePort -McpPort $McpPort -PreviewPort $PreviewPort
    $script:NodePort = [int]$script:RuntimeConfig.ports.Node
    $script:McpPort = [int]$script:RuntimeConfig.ports.Mcp
    $script:PreviewPort = [int]$script:RuntimeConfig.ports.Preview
    $script:RuntimeDir = $script:RuntimeConfig.runtime
}

function Initialize-PackageNetwork {
    # Index precedence: GEN_AUDIO_PIP_INDEX_URL, then pip's own global.index-url,
    # then pip's default. Some managed networks refuse TLS to files.pythonhosted.org
    # while an internal mirror is reachable; point the toolbox at that mirror with
    # GEN_AUDIO_PIP_INDEX_URL instead of disabling certificate checks.
    $index = $null
    $source = $null
    if ($env:GEN_AUDIO_PIP_INDEX_URL) {
        $index = "$env:GEN_AUDIO_PIP_INDEX_URL"
        $source = 'GEN_AUDIO_PIP_INDEX_URL'
    } else {
        $python = Get-Tool @('python.exe')
        if ($python) {
            $indexLine = & $python -m pip config list 2>$null | Where-Object { $_ -match '^global\.index-url=' } | Select-Object -Last 1
            if ($indexLine -match "^global\.index-url=(?:'([^']+)'|`"([^`"]+)`"|(\S+))$") {
                $index = @($Matches[1], $Matches[2], $Matches[3] | Where-Object { $_ })[0]
                $source = 'pip config global.index-url'
            }
        }
    }
    if ($index) {
        $env:PIP_INDEX_URL = "$index"
        $env:UV_DEFAULT_INDEX = "$index"
        $env:UV_INDEX_URL = "$index"
        Write-ToolboxLog 'INFO' "Python package index: $index (from $source)"
    } else {
        Write-ToolboxLog 'INFO' 'Python package index: pip default (set GEN_AUDIO_PIP_INDEX_URL to use a mirror)'
    }
    $script:TorchIndexUrl = if ($env:GEN_AUDIO_TORCH_INDEX_URL) { "$env:GEN_AUDIO_TORCH_INDEX_URL" } else { 'https://download.pytorch.org/whl/cpu' }
    Write-ToolboxLog 'INFO' "Torch wheel index: $($script:TorchIndexUrl)"
    $env:UV_SYSTEM_CERTS = 'true'
    $env:UV_HTTP_TIMEOUT = '300'
    $env:UV_RETRIES = '8'
}

function Install-Node {
    $node = Get-Tool @('node.exe')
    if ($node) {
        $actual = ((& $node --version) -replace '^v', '').Trim()
        $major = ([version]$NodeVersion).Major
        if ($actual -match "^$major\.\d+\.\d+$" -and [version]$actual -ge [version]$NodeVersion) {
            Write-ToolboxLog 'OK' "Node $actual -> $node"
            return $node
        }
        Write-ToolboxLog 'INFO' "Node $actual at $node is not Node $major >= $NodeVersion; using a user-level Node $NodeVersion."
    }
    $name = "node-v$NodeVersion-win-x64"
    $installDir = Join-Path $env:LOCALAPPDATA "gen-audio\toolbox\tools\$name"
    if (-not (Test-Path -LiteralPath (Join-Path $installDir 'node.exe') -PathType Leaf)) {
        $cache = Join-Path $script:RuntimeDir ("cache-node-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Force -Path $cache | Out-Null
        try {
            $baseUrl = "https://nodejs.org/dist/v$NodeVersion"
            $checksums = (Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/SHASUMS256.txt" -TimeoutSec 60).Content
            $entry = [regex]::Match($checksums, "(?m)^([a-f0-9]{64}) +$([regex]::Escape("$name.zip"))\r?$")
            if (-not $entry.Success) { throw "Node checksum is missing for $name.zip." }
            $archive = Join-Path $cache "$name.zip"
            Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/$name.zip" -OutFile $archive -TimeoutSec 180
            if ((Get-FileSha256 $archive) -ne $entry.Groups[1].Value) {
                throw 'Node archive checksum mismatch.'
            }
            # Expand-Archive from Microsoft.PowerShell.Archive 1.0.1.0 on Windows
            # PowerShell 5.1 can fail with a missing 3-argument ExtractToDirectory
            # overload. The 2-argument ZipFile call exists on .NET Framework and
            # .NET, and $cache is a fresh directory so nothing needs overwriting.
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [System.IO.Compression.ZipFile]::ExtractToDirectory($archive, (Join-Path $cache 'extract'))
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $installDir) | Out-Null
            Move-Item -LiteralPath (Join-Path (Join-Path $cache 'extract') $name) -Destination $installDir
        } finally {
            try { Remove-Item -LiteralPath $cache -Recurse -Force -ErrorAction Stop }
            catch { Add-BestEffortWarning "Node cache cleanup failed for $cache`: $($_.Exception.Message)" }
        }
    }
    Add-PathPrefix $installDir
    $node = Join-Path $installDir 'node.exe'
    Write-ToolboxLog 'OK' "Node $NodeVersion -> $node"
    return $node
}

function Install-Uv {
    # uv is MIT/Apache-2.0 on PyPI and installs without a package agreement, so a
    # missing uv comes from pip before WinGet is considered.
    if (-not (Get-Tool @('uv.exe'))) {
        $python = Get-Tool @('python.exe')
        if ($python) {
            Invoke-External $python @('-m', 'pip', 'install', '--user', '--disable-pip-version-check', "uv>=$UvMinimumVersion") $RepoRoot
            $scripts = & $python -c "import sysconfig; print(sysconfig.get_path('scripts', 'nt_user'))"
            if ($scripts) { Add-PathPrefix "$scripts".Trim() }
        }
    }
    if (-not (Get-Tool @('uv.exe'))) { Install-WingetPackage -Id 'astral-sh.uv' }
    $uv = Get-Tool @('uv.exe')
    $actual = ((& $uv --version) -replace '^uv\s+(\d+\.\d+\.\d+).*$', '$1').Trim()
    if ([version]$actual -lt [version]$UvMinimumVersion) {
        # Ensure the requested final Python 3.15.2 interpreter is selected deterministically.
        Write-ToolboxLog 'INFO' "uv $actual is older than $UvMinimumVersion; updating it."
        try { Invoke-External $uv @('self', 'update') $RepoRoot }
        catch {
            $python = Get-Tool @('python.exe')
            if (-not $python) { throw "uv $actual is older than $UvMinimumVersion and could not update itself. Update uv, then rerun." }
            Invoke-External $python @('-m', 'pip', 'install', '--user', '--upgrade', '--disable-pip-version-check', "uv>=$UvMinimumVersion") $RepoRoot
        }
        $actual = ((& (Get-Tool @('uv.exe')) --version) -replace '^uv\s+(\d+\.\d+\.\d+).*$', '$1').Trim()
        if ([version]$actual -lt [version]$UvMinimumVersion) { throw "uv $actual on PATH is still older than $UvMinimumVersion." }
    }
    Write-ToolboxLog 'OK' "uv $actual"
}

# This entry point runs standalone (downloaded to %TEMP%) before a checkout
# exists, so it carries its own copy of the check in scripts\lib\devenv.ps1.
$script:MsvcBuildToolsInstallCommand = 'winget install --id Microsoft.VisualStudio.2022.BuildTools --exact --source winget --override "--quiet --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"'

function Resolve-MsvcToolchain {
    # Newest Visual Studio whose MSVC toolset has the x64 compiler and the x64
    # libraries. VS 2026 Build Tools can be installed without them (or without any
    # MSVC toolset), and Rust then fails at link time, so fall back to VS 2022.
    # Importing the toolset environment stays in scripts/lib/devenv.ps1.
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) { return $false }
    $json = & $vswhere -all -products '*' -format json 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $json) { return $false }
    $installs = @(@(($json -join "`n") | ConvertFrom-Json) | Sort-Object { [version]$_.installationVersion } -Descending)
    foreach ($install in $installs) {
        $toolset = Get-ChildItem -LiteralPath (Join-Path $install.installationPath 'VC\Tools\MSVC') -Directory -ErrorAction SilentlyContinue |
            Where-Object {
                (Test-Path -LiteralPath (Join-Path $_.FullName 'bin\Hostx64\x64\cl.exe') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $_.FullName 'lib\x64\msvcrt.lib') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $_.FullName 'lib\x64\libcmt.lib') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $_.FullName 'include\vcruntime.h') -PathType Leaf)
            } | Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
        if ($toolset) {
            if ($install.installationPath -ne $installs[0].installationPath) {
                Write-ToolboxLog 'INFO' "$($installs[0].displayName) has no MSVC x64 compiler/libraries; falling back to $($install.displayName)."
            }
            $script:MsvcInstall = [pscustomobject]@{
                Name = $install.displayName
                Path = $install.installationPath
                Toolset = $toolset.Name
            }
            return $true
        }
    }
    return $false
}


function Test-ToolboxMsvc {
    # A Visual Studio counts only when its MSVC toolset has the x64 compiler and the
    # x64 libraries; the VC.Tools component flag alone accepts a VS 2026 Build Tools
    # install that cannot link x64.
    return (Resolve-MsvcToolchain)
}

function Test-ToolboxElevated {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-MsvcBuildToolsAvailable {
    # VS 2022 Build Tools are a machine-scope install that needs UAC. Check first,
    # before Node, uv or Rust are fetched, so an unelevated run without them stops
    # in seconds with the exact command instead of failing at the first link.
    if (Test-ToolboxMsvc) { return }
    $command = $script:MsvcBuildToolsInstallCommand
    if ($AcceptPackageAgreement -notcontains 'Microsoft.VisualStudio.2022.BuildTools') {
        throw ("Visual Studio 2022 Build Tools (C++ workload) are not installed; the Rust and Tauri builds need them. " +
            "From an elevated prompt run: $command, or rerun this toolbox elevated with -AcceptPackageAgreement Microsoft.VisualStudio.2022.BuildTools.")
    }
    if (-not (Test-ToolboxElevated)) {
        throw ("Visual Studio 2022 Build Tools need an elevated (UAC) install and this session is not elevated. " +
            "From an elevated prompt run: $command, then rerun the toolbox.")
    }
}

function Install-DependencySet {
    Write-ToolboxLog 'STEP' 'Installing system dependencies.'
    Assert-MsvcBuildToolsAvailable
    $git = Get-Tool @('git.exe')
    if (-not $git) { Install-WingetPackage -Id 'Git.Git' }
    if (-not (Get-Tool @('gh.exe'))) {
        Install-WingetPackage -Id 'GitHub.cli'
    }
    if (-not (Get-Tool @('gh.exe'))) { throw 'GitHub CLI is required to install the private DarbotLM speech wheels.' }
    $node = Install-Node
    if (-not (Get-Tool @('npm.cmd'))) { throw "npm was not found beside $node." }
    Install-Uv
    $uvExe = Get-Tool @('uv.exe')
    $foundPython = & $uvExe python find $PythonVersion 2>$null
    if ($LASTEXITCODE -eq 0 -and $foundPython) { Write-ToolboxLog 'OK' "Python $PythonVersion already available: $foundPython" }
    else { Invoke-External $uvExe @('python', 'install', $PythonVersion) $RepoRoot }
    if (-not (Get-Tool @('ffmpeg.exe')) -or -not (Get-Tool @('ffprobe.exe'))) {
        Install-WingetPackage -Id 'Gyan.FFmpeg'
        Add-PathPrefix (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links')
    }
    if (-not (Get-Tool @('cargo.exe'))) {
        Install-WingetPackage -Id 'Rustlang.Rustup'
        Add-PathPrefix (Join-Path $env:USERPROFILE '.cargo\bin')
        Invoke-External (Get-Tool @('rustup.exe')) @('default', 'stable') $RepoRoot
    }
    if (-not (Test-ToolboxMsvc)) {
        Install-WingetPackage -Id 'Microsoft.VisualStudio.2022.BuildTools' -Machine -Extra @(
            '--override', '--quiet --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended'
        )
        if (-not (Test-ToolboxMsvc)) {
            throw "No Visual Studio install has the MSVC x64 compiler and libraries. From an elevated prompt run: $script:MsvcBuildToolsInstallCommand"
        }
    }
    Write-ToolboxLog 'OK' "MSVC $($script:MsvcInstall.Toolset) x64 from $($script:MsvcInstall.Name) ($($script:MsvcInstall.Path))"
    $edgeClients = @(
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients',
        'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients',
        'HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients'
    )
    $webview = Get-ItemProperty -Path ($edgeClients | ForEach-Object { "$_\*" }) -ErrorAction SilentlyContinue |
        Where-Object { $_.PSObject.Properties['name'] -and $_.name -eq 'Microsoft Edge WebView2 Runtime' } |
        Select-Object -First 1
    if (-not $webview) { Install-WingetPackage -Id 'Microsoft.EdgeWebView2Runtime' -Machine }
    Initialize-PackageNetwork
    Write-ToolboxLog 'OK' "git=$(& git --version); gh=$(& gh --version | Select-Object -First 1); node=$(& node --version); npm=$(& npm.cmd --version)"
    Write-ToolboxLog 'OK' "uv=$(& uv --version); cargo=$(& cargo --version); ffmpeg=$((& ffmpeg -version)[0])"
}

function Install-ModelSet {
    Write-ToolboxLog 'STEP' 'Staging checkout-local Kokoro model assets.'
    $models = Join-Path $RepoRoot 'models'
    New-Item -ItemType Directory -Force -Path $models | Out-Null
    # Downloads stage under the runtime directory, which a fresh checkout
    # running -Step Models alone has not created yet.
    New-Item -ItemType Directory -Force -Path $script:RuntimeDir | Out-Null
    $targets = @(
        @{
            Name = 'kokoro-v1.0.onnx'
            Uri = 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx'
            Preferred = Join-Path $env:USERPROFILE 'Downloads\kokoro-onnx\kokoro-v1.0.onnx'
            PreferredHash = '38d9b475042451924cfc9313cdf1e996da27228ab51ffa96a69e7ac7c6942bfa'
            Hash = '7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5'
        },
        @{
            Name = 'voices-v1.0.bin'
            Uri = 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin'
            Preferred = Join-Path $env:USERPROFILE 'Downloads\kokoro-onnx\voices-v1.0.bin'
            PreferredHash = 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d'
            Hash = 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d'
        }
    )
    foreach ($asset in $targets) {
        $destination = Join-Path $models $asset.Name
        $preferredValid = (Test-Path -LiteralPath $asset.Preferred -PathType Leaf) -and
            ((Get-FileSha256 $asset.Preferred) -eq $asset.PreferredHash)
        $currentValid = (Test-Path -LiteralPath $destination -PathType Leaf) -and
            ((Get-FileSha256 $destination) -in @($asset.Hash, $asset.PreferredHash))
        if ($preferredValid) {
            Copy-Item -LiteralPath $asset.Preferred -Destination $destination -Force
            Write-ToolboxLog 'OK' "Using normalized $($asset.Name) from the a2swe model registry."
        } elseif (-not $currentValid) {
            $download = Join-Path $script:RuntimeDir ("cache-" + [guid]::NewGuid().ToString('N') + "-" + $asset.Name)
            try {
                Write-ToolboxLog 'INFO' "Downloading $($asset.Name)"
                Invoke-WebRequest -UseBasicParsing -Uri $asset.Uri -OutFile $download -TimeoutSec 600
                if ((Get-FileSha256 $download) -ne $asset.Hash) {
                    throw "$($asset.Name) checksum mismatch."
                }
                Copy-Item -LiteralPath $download -Destination $destination -Force
            } finally {
                try { Remove-Item -LiteralPath $download -Force -ErrorAction Stop }
                catch { Add-BestEffortWarning "Model download cleanup failed for $download`: $($_.Exception.Message)" }
            }
        }
        if ((Get-Item -LiteralPath $destination).Length -lt 1) {
            throw "$($asset.Name) is empty."
        }
        Write-ToolboxLog 'OK' "$($asset.Name) bytes=$((Get-Item $destination).Length) sha256=$(Get-FileSha256 $destination)"
    }
}

function Install-DarbotSpeechWheelSet {
    param([Parameter(Mandatory = $true)][string]$RequirementsPath)
    $wheelRoot = Join-Path $script:RuntimeDir 'speech-wheels'
    New-Item -ItemType Directory -Force -Path $wheelRoot | Out-Null
    $targets = @(
        @{
            Repository = 'DarbotLM/misaki'
            Tag = 'py315-2026.12.02'
            Name = 'misaki-0.9.4+py315.2-py3-none-any.whl'
            Requirement = 'misaki[en,zh,vi]'
            Hash = 'b9687b99632c64adbf8c8b9938bd365b8883cdd5ef41135edbbbc93bc8db06af'
            Url = 'https://github.com/DarbotLM/misaki/releases/download/py315-2026.12.02/misaki-0.9.4%2Bpy315.2-py3-none-any.whl'
        },
        @{
            Repository = 'DarbotLM/kokoro'
            Tag = 'py315-2026.12.02'
            Name = 'kokoro-0.9.4-py3-none-any.whl'
            Requirement = 'kokoro'
            Hash = '0178a1b52848c5110860b2e41a7e4ee0c89e1c33ee6c8a5caa17960d04967af6'
            Url = 'https://github.com/DarbotLM/kokoro/releases/download/py315-2026.12.02/kokoro-0.9.4-py3-none-any.whl'
        }
    )
    $requirements = [IO.File]::ReadAllText($RequirementsPath)
    $targets = @($targets | Where-Object { $requirements.Contains($_.Url) })
    if (-not $targets.Count) { return }
    $gh = Get-Tool @('gh.exe')
    if (-not $gh) { throw 'GitHub CLI is required for the private DarbotLM wheel set.' }
    # --active: a second, expired account in the gh keyring makes a plain `gh auth status`
    # exit 1 even when the active account can download the wheels.
    & $gh auth status --hostname github.com --active *> $null
    if ($LASTEXITCODE -ne 0) {
        throw 'GitHub CLI is not authenticated for github.com.'
    }
    foreach ($target in $targets) {
        $destination = Join-Path $wheelRoot $target.Name
        $valid = (Test-Path -LiteralPath $destination -PathType Leaf) -and
            ((Get-FileSha256 $destination) -eq $target.Hash)
        if (-not $valid) {
            Invoke-External $gh @(
                'release', 'download', $target.Tag,
                '--repo', $target.Repository,
                '--pattern', $target.Name,
                '--dir', $wheelRoot,
                '--clobber'
            ) $RepoRoot
        }
        if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) {
            throw "DarbotLM wheel was not downloaded: $($target.Name)"
        }
        if ((Get-FileSha256 $destination) -ne $target.Hash) {
            throw "DarbotLM wheel checksum mismatch: $($target.Name)"
        }
        $count = [regex]::Matches($requirements, [regex]::Escape($target.Url)).Count
        $fileUri = ([Uri]::new((Get-Item -LiteralPath $destination).FullName)).AbsoluteUri
        if ($count -gt 0) {
            $requirements = $requirements.Replace($target.Url, $fileUri)
        }
        Write-ToolboxLog 'OK' "$($target.Name) bytes=$((Get-Item -LiteralPath $destination).Length) sha256=$($target.Hash)"
    }
    [IO.File]::WriteAllText(
        $RequirementsPath,
        $requirements,
        (New-Object Text.UTF8Encoding($false))
    )
}

function Invoke-FrameworkBuild {
    Install-DependencySet
    Write-ToolboxLog 'STEP' 'Installing and building the full Gen-Audio framework.'
    Initialize-PackageNetwork
    $uv = Get-Tool @('uv.exe')
    $venv = Join-Path $RepoRoot '.venv'
    $python = Join-Path $venv 'Scripts\python.exe'
    if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
        Invoke-External $uv @('venv', '--python', $PythonVersion, '--seed', $venv) $RepoRoot
    }
    $release = (& $python -c "import sys; print(sys.version_info.releaselevel, sys.version.split()[0])") -join ' '
    if ($release -notmatch '^final ') {
        throw "The checkout venv uses a pre-release Python ($release). Remove $venv and the pre-release interpreter (uv python uninstall <version>), then rerun."
    }
    & $python -m pip --version *> $null
    if ($LASTEXITCODE -ne 0) {
        Invoke-External $python @('-m', 'ensurepip', '--upgrade') $RepoRoot
    }
    New-Item -ItemType Directory -Force -Path $script:RuntimeDir | Out-Null
    $requirements = Join-Path $script:RuntimeDir 'python-requirements.lock.txt'
    $torchRequirements = Join-Path $script:RuntimeDir 'torch-requirements.lock.txt'
    $gpuRuntimeRequirements = Join-Path $script:RuntimeDir 'onnxruntime-gpu-requirements.lock.txt'
    $fullRequirements = Join-Path $script:RuntimeDir 'python-requirements-full.lock.txt'
    Invoke-External $uv @(
        'export', '--locked', '--all-extras',
        '--format', 'requirements-txt', '--no-emit-project',
        '--output-file', $fullRequirements
    ) $RepoRoot
    Install-DarbotSpeechWheelSet -RequirementsPath $fullRequirements
    $requirementLines = [IO.File]::ReadAllLines($fullRequirements)
    $torchLines = @($requirementLines | Where-Object { $_ -match '^torch==' })
    if ($torchLines.Count -ne 1) { throw 'Locked requirements must contain exactly one torch entry.' }
    $torchStart = [array]::IndexOf($requirementLines, $torchLines[0])
    $torchEnd = $torchStart + 1
    while ($torchEnd -lt $requirementLines.Count -and $requirementLines[$torchEnd] -notmatch '^[A-Za-z0-9_.-]+==') {
        $torchEnd++
    }
    [IO.File]::WriteAllLines($torchRequirements, $requirementLines[$torchStart..($torchEnd - 1)], (New-Object Text.UTF8Encoding($false)))
    $mainLines = @()
    if ($torchStart -gt 0) { $mainLines += $requirementLines[0..($torchStart - 1)] }
    if ($torchEnd -lt $requirementLines.Count) { $mainLines += $requirementLines[$torchEnd..($requirementLines.Count - 1)] }
    [IO.File]::WriteAllLines($requirements, $mainLines, (New-Object Text.UTF8Encoding($false)))
    Invoke-External $python @(
        '-m', 'pip', 'install', '--disable-pip-version-check',
        '--only-binary=:all:', '--require-hashes', '--no-deps',
        '--index-url', $script:TorchIndexUrl,
        '-r', $torchRequirements
    ) $RepoRoot
    # Allow hash-pinned source distributions when a package has no wheel.
    $pipArguments = @(
        '-m', 'pip', 'install', '--disable-pip-version-check',
        '--prefer-binary', '--require-hashes',
        '-r', $requirements
    )
    if ($env:PIP_INDEX_URL) {
        $pipArguments += @('--index-url', $env:PIP_INDEX_URL)
    }
    Invoke-External $python $pipArguments $RepoRoot
    $gpuLines = @($requirementLines | Where-Object { $_ -match '^onnxruntime-gpu' })
    $gpuStart = if ($gpuLines.Count) { [array]::IndexOf($requirementLines, $gpuLines[0]) } else { -1 }
    if ($gpuStart -ge 0) {
        $gpuEnd = $gpuStart + 1
        while ($gpuEnd -lt $requirementLines.Count -and $requirementLines[$gpuEnd] -notmatch '^[A-Za-z0-9_.-]+(?:\[.*\])?==') {
            $gpuEnd++
        }
        [IO.File]::WriteAllLines(
            $gpuRuntimeRequirements,
            $requirementLines[$gpuStart..($gpuEnd - 1)],
            (New-Object Text.UTF8Encoding($false))
        )
        $gpuArguments = @(
            '-m', 'pip', 'install', '--disable-pip-version-check',
            '--force-reinstall', '--only-binary=:all:', '--require-hashes',
            '--no-deps', '-r', $gpuRuntimeRequirements
        )
        if ($env:PIP_INDEX_URL) {
            $gpuArguments += @('--index-url', $env:PIP_INDEX_URL)
        }
        Invoke-External $python $gpuArguments $RepoRoot
    }
    Invoke-External $python @('-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', '-e', '.') $RepoRoot
    Invoke-External $uv @('lock', '--check', '--offline') $RepoRoot
    Invoke-External $python @('-m', 'pip', 'check') $RepoRoot
    Invoke-External (Get-Tool @('npm.cmd')) @('ci') (Join-Path $RepoRoot 'apps\desktop')
    Invoke-External (Get-Tool @('npm.cmd')) @('run', 'build') (Join-Path $RepoRoot 'apps\desktop')
    $previousBuildScript = $env:GEN_AUDIO_BUILD_SCRIPT
    try {
        $env:GEN_AUDIO_BUILD_SCRIPT = 'scripts/toolbox.ps1'
        Invoke-External (Get-Tool @('cargo.exe')) @(
            'build', '--locked', '--release',
            '-p', 'gen-audio-mcp', '-p', 'gen-audio-acp', '-p', 'gen-audio-harness'
        ) $RepoRoot
    } finally {
        $env:GEN_AUDIO_BUILD_SCRIPT = $previousBuildScript
    }
    Write-ToolboxLog 'OK' 'Python, npm, MCP, ACP, and harness builds completed.'
}

function Get-FilteredRequirementLine {
    # Remove one `name==version` entry (and its hash continuation lines) from a
    # uv-exported requirements file.
    param([string[]]$Lines, [Parameter(Mandatory = $true)][string]$Name)
    $pattern = '^' + [regex]::Escape($Name) + '=='
    $out = New-Object System.Collections.Generic.List[string]
    $skipping = $false
    foreach ($line in $Lines) {
        if ($line -match $pattern) { $skipping = $true; continue }
        if ($skipping -and $line -match '^\s+') { continue }
        $skipping = $false
        $out.Add($line)
    }
    return $out.ToArray()
}

function Get-SpeechSourceRoot {
    if ($SpeechSourceRoot) { return [IO.Path]::GetFullPath($SpeechSourceRoot) }
    $parent = Split-Path -Parent $RepoRoot
    $missing = @($script:SpeechSources | Where-Object {
        -not (Test-Path -LiteralPath (Join-Path $parent ($_.Name + '\pyproject.toml')) -PathType Leaf)
    })
    if (-not $missing.Count) { return $parent }
    return Join-Path $RepoRoot 'adaptive_framework'
}

function Initialize-AdaptiveFrameworkCheckout {
    param(
        [string]$Root = (Join-Path $RepoRoot 'adaptive_framework'),
        [ValidatePattern('^[A-Za-z0-9-]+$')]
        [string]$Owner = 'DarbotLM'
    )
    New-Item -ItemType Directory -Force -Path $root | Out-Null
    $git = Get-Tool @('git.exe')
    if (-not $git) { throw 'git is required to initialize the adaptive framework speech sources.' }
    $paths = @{}
    foreach ($source in $script:SpeechSources) {
        $path = Join-Path $root $source.Name
        $manifest = Join-Path $path 'pyproject.toml'
        if (Test-Path -LiteralPath $manifest -PathType Leaf) {
            $inside = "$(& $git -C $path rev-parse --is-inside-work-tree 2>$null)".Trim()
            if ($LASTEXITCODE -ne 0 -or $inside -ne 'true') {
                throw "$path contains a $($source.Name) manifest but is not a Git checkout."
            }
            if (-not (Select-String -LiteralPath $manifest -SimpleMatch "name = `"$($source.Name)`"" -Quiet)) {
                throw "$path exists but is not a $($source.Name) checkout."
            }
            $branch = "$(& $git -C $path symbolic-ref --quiet --short HEAD 2>$null)".Trim()
            if ($LASTEXITCODE -ne 0 -or -not $branch) {
                throw "$path is on a detached HEAD; attach a branch before updating the adaptive framework checkout."
            }
            $head = "$(& $git -C $path rev-parse HEAD 2>$null)".Trim()
            $remoteLine = @(& $git -C $path ls-remote --exit-code origin "refs/heads/$branch" 2>$null)
            if ($LASTEXITCODE -ne 0 -or $remoteLine.Count -ne 1) {
                throw "Could not resolve origin/$branch for $path."
            }
            $remoteHead = ("$($remoteLine[0])" -split '\s+')[0]
            if ($head -eq $remoteHead) {
                Write-ToolboxLog 'OK' "Using $($source.Name) checkout $path at $(& $git -C $path rev-parse --short HEAD); origin/$branch is unchanged." | Out-Host
            } else {
                $changes = @(& $git -C $path status --porcelain --untracked-files=normal)
                if ($changes.Count -gt 0) {
                    Add-BestEffortWarning "$path has local changes and will not be pulled; preserving local WIP at $head." | Out-Host
                } else {
                    & $git -C $path cat-file -e "$remoteHead^{commit}" 2>$null
                    $remoteCommitAvailable = $LASTEXITCODE -eq 0
                    if ($remoteCommitAvailable) {
                        & $git -C $path merge-base --is-ancestor $remoteHead $head 2>$null
                        $remoteAlreadyIncluded = $LASTEXITCODE -eq 0
                    } else {
                        $remoteAlreadyIncluded = $false
                    }
                    if ($remoteAlreadyIncluded) {
                        Write-ToolboxLog 'OK' "Using $($source.Name) checkout $path at $(& $git -C $path rev-parse --short HEAD); origin/$branch has no unmerged changes." | Out-Host
                    } else {
                        Write-ToolboxLog 'INFO' "Updating $($source.Name) checkout $path from origin/$branch." | Out-Host
                        Invoke-External $git @('pull', '--ff-only', '--no-rebase', 'origin', $branch) $path | Out-Host
                        Write-ToolboxLog 'OK' "Updated $($source.Name) checkout $path at $(& $git -C $path rev-parse --short HEAD)." | Out-Host
                    }
                }
            }
        } else {
            if ((Test-Path -LiteralPath $path) -and @(Get-ChildItem -LiteralPath $path -Force).Count) {
                throw "Refusing to overwrite non-empty path $path"
            }
            $url = "https://github.com/$Owner/$($source.Name).git"
            # Out-Host keeps log lines out of the returned path table.
            Invoke-External $git @('clone', $url, $path) $root | Out-Host
            Write-ToolboxLog 'OK' "Cloned $url to $path" | Out-Host
        }
        $paths[$source.Name] = (Resolve-Path -LiteralPath $path).ProviderPath
    }
    return $paths
}

function Initialize-SpeechSourceCheckout {
    return Initialize-AdaptiveFrameworkCheckout -Root (Get-SpeechSourceRoot) -Owner $SpeechSourceOwner
}

function Test-SpeechImport {
    # Fail unless every module imports from its adaptive framework checkout (an editable
    # install), never from a PyPI wheel in site-packages.
    param([Parameter(Mandatory = $true)][string]$Python, [Parameter(Mandatory = $true)][hashtable]$Expected)
    foreach ($name in $Expected.Keys) {
        $module = ($script:SpeechSources | Where-Object { $_.Name -eq $name }).Module
        $location = @(& $Python -c "import importlib.metadata as m, $module; print($module.__file__); print(m.version('$name'))" 2>$null)
        if ($LASTEXITCODE -ne 0 -or $location.Count -lt 2) { throw "$module failed to import with $Python (exit $LASTEXITCODE)" }
        $file = [IO.Path]::GetFullPath("$($location[0])".Trim())
        $checkout = $Expected[$name].TrimEnd('\') + '\'
        if (-not $file.StartsWith($checkout, [StringComparison]::OrdinalIgnoreCase)) {
            throw "$module resolves to $file, not the adaptive framework checkout $checkout"
        }
        Write-ToolboxLog 'OK' "$name $("$($location[1])".Trim()) imports from $file"
    }
}

function Install-SpeechSourceSet {
    Write-ToolboxLog 'STEP' 'Installing the existing Misaki, Kokoro, and Kokoro-ONNX sources.'
    Initialize-PackageNetwork
    $speech = Initialize-SpeechSourceCheckout
    $python = Join-Path $RepoRoot '.venv\Scripts\python.exe'
    if (-not (Test-Path -LiteralPath $python -PathType Leaf)) { throw "Missing Python executable: $python" }
    # kokoro-onnx runs in an isolated Python 3.15.2 environment with DarbotLM/fonnx cp315 wheels.
    $uv = Get-Tool @('uv.exe')
    $onnxPython = Join-Path $RepoRoot '.venv-kokoro-onnx\Scripts\python.exe'
    if (-not (Test-Path -LiteralPath $onnxPython -PathType Leaf)) {
        Invoke-External $uv @('venv', '--python', $PythonVersion, '--seed', (Join-Path $RepoRoot '.venv-kokoro-onnx')) $RepoRoot
    }
    $localWheelhouse = Join-Path (Split-Path -Parent $RepoRoot) 'dist\wheels-cp315'
    $onnxPipArgs = @('pip', 'install', '--python', $onnxPython)
    if (Test-Path -LiteralPath $localWheelhouse -PathType Container) {
        $onnxPipArgs += @('--find-links', $localWheelhouse)
    }
    $onnxPipArgs += @('-e', $speech['kokoro-onnx'])
    Invoke-External $uv $onnxPipArgs $RepoRoot
    Invoke-External $onnxPython @('-m', 'pip', 'install', '--disable-pip-version-check', 'soundfile>=0.14', 'scipy>=1.18') $RepoRoot
    Test-SpeechImport -Python $onnxPython -Expected @{ 'kokoro-onnx' = $speech['kokoro-onnx'] }

    # Keep the speech environment tied to Kokoro's own lockfile.
    $kokoro = $speech['kokoro']
    $kokoroPython = Join-Path $kokoro '.venv\Scripts\python.exe'
    if (-not (Test-Path -LiteralPath $kokoroPython -PathType Leaf)) {
        Invoke-External $uv @('venv', '--python', $PythonVersion, '--seed', (Join-Path $kokoro '.venv')) $kokoro
    }
    New-Item -ItemType Directory -Force -Path $script:RuntimeDir | Out-Null
    $kokoroRequirements = Join-Path $script:RuntimeDir 'kokoro-requirements.lock.txt'
    Invoke-External $uv @(
        'export', '--locked', '--format', 'requirements-txt', '--no-emit-project',
        '--no-emit-package', 'misaki', '--no-dev', '--output-file', $kokoroRequirements
    ) $kokoro
    # kokoro's lock includes sdist-only packages (docopt), so source builds are allowed
    # here; every artifact is still hash-pinned by kokoro's uv.lock.
    $pipArguments = @('-m', 'pip', 'install', '--disable-pip-version-check', '--require-hashes', '--no-deps', '-r', $kokoroRequirements)
    if ($env:PIP_INDEX_URL) { $pipArguments += @('--index-url', $env:PIP_INDEX_URL) }
    Invoke-External $kokoroPython $pipArguments $kokoro
    Invoke-External $kokoroPython @('-m', 'pip', 'install', '--disable-pip-version-check', '--no-deps', '-e', "$($speech['misaki'])[en]", '-e', $kokoro) $kokoro
    Invoke-External $kokoroPython @('-m', 'pip', 'check') $kokoro
    Test-SpeechImport -Python $kokoroPython -Expected @{ 'misaki' = $speech['misaki']; 'kokoro' = $kokoro }

    # A real kokoro-onnx render through the Gen-Audio CLI, checked as a RIFF WAV.
    $configuration = Get-GenAudioRuntimeEnvironment $script:RuntimeConfig
    $scriptPath = Join-Path $script:RuntimeDir 'kokoro-onnx-smoke.txt'
    $wav = Join-Path $script:RuntimeDir 'kokoro-onnx-smoke.wav'
    [IO.File]::WriteAllLines($scriptPath, @('Speaker 1: Gen-Audio is running Kokoro from the DarbotLM sources.', 'Speaker 2: This line was rendered by the isolated Kokoro ONNX runtime.'), (New-Object Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $wav) { Remove-Item -LiteralPath $wav -Force }
    $savedPythonPath = $env:PYTHONPATH
    $env:PYTHONPATH = Join-Path $RepoRoot 'src'
    try {
        Invoke-External $onnxPython @(
            '-m', 'gen_audio.cli.synth', $scriptPath,
            '--cast-map', (Join-Path $RepoRoot 'voices\cast_map.example.json'),
            '--model', $configuration['GEN_AUDIO_KOKORO_MODEL'],
            '--voices', $configuration['GEN_AUDIO_KOKORO_VOICES'],
            '-o', $wav
        ) $RepoRoot
    } finally {
        $env:PYTHONPATH = $savedPythonPath
    }
    $header = New-Object byte[] 12
    $stream = [IO.File]::OpenRead($wav)
    try { [void]$stream.Read($header, 0, 12); $length = $stream.Length } finally { $stream.Dispose() }
    if ([Text.Encoding]::ASCII.GetString($header, 0, 4) -ne 'RIFF' -or [Text.Encoding]::ASCII.GetString($header, 8, 4) -ne 'WAVE' -or $length -lt 48000) {
        throw "kokoro-onnx smoke output is not a usable WAV: $wav ($length bytes)"
    }
    Write-ToolboxLog 'OK' "kokoro-onnx rendered $wav ($length bytes, sha256 $(Get-FileSha256 $wav))"
}

function Write-NodeConfiguration {
    $configuration = Get-GenAudioRuntimeEnvironment $script:RuntimeConfig
    New-Item -ItemType Directory -Force -Path $script:RuntimeDir | Out-Null
    foreach ($entry in $configuration.GetEnumerator()) {
        Set-GenAudioProcessVariable -Name $entry.Key -Value "$($entry.Value)"
    }
    $legacyEnvironment = Join-Path $script:RuntimeDir 'node-environment.ps1'
    if (Test-Path -LiteralPath $legacyEnvironment) {
        Remove-Item -LiteralPath $legacyEnvironment -Force -ErrorAction Stop
    }
    $legacyText = Join-Path $script:RuntimeDir 'node-environment.txt'
    $descriptor = [ordered]@{
        checkout = $RepoRoot
        ports = $script:RuntimeConfig.ports
        paths = [ordered]@{
            runtime = $script:RuntimeDir
            models = $script:RuntimeConfig.models
            python = $script:RuntimeConfig.python
            mcpAddress = $script:RuntimeConfig.mcpAddressFile
        }
        environment = $configuration
        generatedAt = (Get-Date).ToUniversalTime().ToString('o')
    }
    $descriptorPath = $script:RuntimeConfig.descriptor
    $temporary = "$descriptorPath.$PID.tmp"
    try {
        [IO.File]::WriteAllText($temporary, ($descriptor | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
        if (Test-Path -LiteralPath $descriptorPath) {
            Remove-Item -LiteralPath $descriptorPath -Force -ErrorAction Stop
        }
        Move-Item -LiteralPath $temporary -Destination $descriptorPath
    } finally {
        if (Test-Path -LiteralPath $temporary) {
            try { Remove-Item -LiteralPath $temporary -Force -ErrorAction Stop }
            catch { Add-BestEffortWarning "Descriptor temporary-file cleanup failed for $temporary`: $($_.Exception.Message)" }
        }
    }
    if (Test-Path -LiteralPath $legacyText) {
        Remove-Item -LiteralPath $legacyText -Force -ErrorAction Stop
    }
    $lines = @($configuration.GetEnumerator() | ForEach-Object {
        '$env:{0} = {1}' -f $_.Key, ([System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent("$($_.Value)") -replace '^', "'" -replace '$', "'")
    })
    [IO.File]::WriteAllLines($legacyText, $lines, (New-Object Text.UTF8Encoding($false)))
    Write-ToolboxLog 'OK' "Persisted checkout-scoped Gen-Audio descriptor: $descriptorPath"
}

function Get-CheckoutRevision {
    # The source revision a checkout-launched service runs: HEAD, plus a
    # digest of the tracked diff when the tree is dirty. Node imports the
    # editable src/gen_audio and Mcp runs the checkout's binary, so a service
    # left running across a pull keeps serving the code it started with.
    # $null when git cannot say (then a healthy service is reused as before).
    $git = Get-Tool @('git.exe')
    if (-not $git) { return $null }
    $head = "$(& $git -C $RepoRoot rev-parse HEAD 2>$null)".Trim()
    if ($LASTEXITCODE -ne 0 -or -not $head) { return $null }
    $diff = (@(& $git -C $RepoRoot diff HEAD --no-ext-diff 2>$null) -join "`n")
    if ($LASTEXITCODE -ne 0) { return $null }
    if (-not $diff) { return $head }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($diff))[0..5] | ForEach-Object { $_.ToString('x2') }) }
    finally { $sha.Dispose() }
    return "$head+dirty.$digest"
}

function Test-ServiceIdentity {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('Node', 'Mcp', 'Preview')][string]$Service,
        [Parameter(Mandatory = $true)][string]$Uri
    )
    try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri $Uri -TimeoutSec 2
        if ($response.StatusCode -ne 200) { return $false }
        if ($Service -eq 'Preview') { return "$($response.Content)" -match '<title>Gen-Audio</title>' }
        $body = $response.Content | ConvertFrom-Json
        $expected = if ($Service -eq 'Node') { 'genaid-audio' } else { 'gen-audio-mcp' }
        return $body.service -eq $expected
    } catch {
        return $false
    }
}

function Test-LauncherOwnership {
    param([Parameter(Mandatory = $true)][string]$PidPath, [Parameter(Mandatory = $true)][string]$ExpectedService)
    if (-not (Test-Path -LiteralPath $PidPath -PathType Leaf)) { return $false }
    $recorded = 0
    if (-not [int]::TryParse((Get-Content -LiteralPath $PidPath -Raw).Trim(), [ref]$recorded)) { return $false }
    $record = Get-CimInstance Win32_Process -Filter "ProcessId=$recorded" -ErrorAction SilentlyContinue
    if (-not $record) { return $false }
    $expectedRun = Join-Path $RepoRoot 'scripts\run.ps1'
    return $record.CommandLine -like "*$expectedRun*" -and $record.CommandLine -like "*$ExpectedService*"
}

function Test-HealthOwnership {
    param(
        [Parameter(Mandatory = $true)][string]$PidPath,
        [Parameter(Mandatory = $true)][string]$Uri
    )
    $launcherPid = 0
    if (-not (Test-Path -LiteralPath $PidPath) -or
        -not [int]::TryParse((Get-Content -LiteralPath $PidPath -Raw).Trim(), [ref]$launcherPid)) { return $false }
    try {
        $body = Invoke-WebRequest -UseBasicParsing -Uri $Uri -TimeoutSec 2 |
            Select-Object -ExpandProperty Content | ConvertFrom-Json
        $reportedPid = [int]$body.pid
        if ($reportedPid -lt 1) { return $false }
        $current = $reportedPid
        for ($depth = 0; $depth -lt 8; $depth++) {
            if ($current -eq $launcherPid) { return $true }
            $record = Get-CimInstance Win32_Process -Filter "ProcessId=$current" -ErrorAction SilentlyContinue
            if (-not $record -or -not $record.ParentProcessId) { break }
            $current = [int]$record.ParentProcessId
        }
    } catch {
        return $false
    }
    return $false
}

function Get-ToolboxProcessTreeId {
    param([Parameter(Mandatory = $true)][int]$RootProcessId)
    $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    $depths = @{}
    $depths[$RootProcessId] = 0
    $changed = $true
    while ($changed) {
        $changed = $false
        foreach ($record in $processes) {
            $parent = [int]$record.ParentProcessId
            $processId = [int]$record.ProcessId
            if ($depths.ContainsKey($parent) -and -not $depths.ContainsKey($processId)) {
                $depths[$processId] = $depths[$parent] + 1
                $changed = $true
            }
        }
    }
    return @($depths.Keys | Sort-Object { $depths[$_] } -Descending)
}

function Complete-ToolboxProcessTree {
    param(
        [Parameter(Mandatory = $true)][int]$RootProcessId,
        [int[]]$AdditionalProcessIds = @()
    )
    $ids = @(Get-ToolboxProcessTreeId -RootProcessId $RootProcessId)
    foreach ($processId in $AdditionalProcessIds) {
        if ($processId -gt 0 -and $ids -notcontains $processId) { $ids += $processId }
    }
    $errors = New-Object System.Collections.Generic.List[string]
    foreach ($processId in ($ids | Select-Object -Unique)) {
        if (Get-Process -Id $processId -ErrorAction SilentlyContinue) {
            try { Stop-Process -Id $processId -Force -ErrorAction Stop }
            catch { $errors.Add("failed to stop PID $processId`: $($_.Exception.Message)") }
        }
    }
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Date) -lt $deadline) {
        $alive = @($ids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
        if ($alive.Count -eq 0) { break }
        Start-Sleep -Milliseconds 100
    }
    $alive = @($ids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
    foreach ($processId in $alive) { $errors.Add("PID $processId survived full process-tree termination") }
    if ($errors.Count) { throw ($errors -join '; ') }
}

function Test-ToolboxPortReleased {
    param([Parameter(Mandatory = $true)][ValidateRange(1, 65535)][int]$Port)
    $listener = $null
    try {
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $Port)
        $listener.Server.ExclusiveAddressUse = $true
        $listener.Start()
        return $true
    } catch {
        return $false
    } finally {
        if ($listener) {
            try { $listener.Stop() }
            catch { $null = $_ }
        }
    }
}

function Wait-ToolboxPortReleased {
    param(
        [Parameter(Mandatory = $true)][ValidateRange(1, 65535)][int]$Port,
        [int]$TimeoutSeconds = 10
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    do {
        if (Test-ToolboxPortReleased -Port $Port) { return }
        Start-Sleep -Milliseconds 100
    } while ((Get-Date) -lt $deadline)
    throw "port 127.0.0.1:$Port is still owned after launcher process-tree termination"
}

function Invoke-NodeService {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('Node', 'Mcp', 'Preview')][string]$Service,
        [Parameter(Mandatory = $true)][int]$Port,
        [Parameter(Mandatory = $true)][string]$HealthUrl
    )
    $serviceName = $Service.ToLowerInvariant()
    $pidPath = Join-Path $script:RuntimeDir "$serviceName.pid"
    # The revision each launch started from. A healthy, owned Node or Mcp
    # whose revision is not the checkout's is restarted below (the same
    # process-tree stop as a stale PID file); Preview is Vite and reloads
    # source itself.
    $revisionPath = Join-Path $script:RuntimeDir "$serviceName.revision"
    $revision = Get-CheckoutRevision
    if (Test-ServiceIdentity -Service $Service -Uri $HealthUrl) {
        if (-not (Test-LauncherOwnership -PidPath $pidPath -ExpectedService $Service)) {
            throw "$Service identity matched at $HealthUrl, but no live toolbox-owned launcher PID is recorded; refusing to adopt an unknown process."
        }
        if ($Service -in @('Node', 'Mcp') -and -not (Test-HealthOwnership -PidPath $pidPath -Uri $HealthUrl)) {
            throw "$Service identity matched at $HealthUrl, but its reported PID is not owned by the recorded launcher."
        }
        $running = if (Test-Path -LiteralPath $revisionPath -PathType Leaf) { (Get-Content -LiteralPath $revisionPath -Raw).Trim() } else { '' }
        if ($Service -eq 'Preview' -or -not $revision -or $running -eq $revision) {
            Write-ToolboxLog 'OK' "$Service is healthy at $HealthUrl and owned by this checkout$(if ($running) { " (revision $running)" })."
            return
        }
        Write-ToolboxLog 'INFO' "$Service at $HealthUrl started from revision '$(if ($running) { $running } else { 'unrecorded' })', the checkout is at '$revision'; restarting it on the current code."
    }
    if (Test-Path -LiteralPath $pidPath) {
        $recorded = [int](Get-Content -LiteralPath $pidPath -Raw)
        $existing = Get-Process -Id $recorded -ErrorAction SilentlyContinue
        if ($existing) {
            $record = Get-CimInstance Win32_Process -Filter "ProcessId=$recorded" -ErrorAction SilentlyContinue
            $expectedRun = Join-Path $RepoRoot 'scripts\run.ps1'
            if ($record -and $record.CommandLine -like "*$expectedRun*" -and $record.CommandLine -like "*$Service*") {
                Complete-ToolboxProcessTree -RootProcessId $existing.Id
                Wait-ToolboxPortReleased -Port $Port
            } else {
                Add-BestEffortWarning "PID $recorded was reused by another process; stale $serviceName PID file will be replaced."
            }
        }
        Remove-Item -LiteralPath $pidPath -Force -ErrorAction Stop
    }
    if (Test-Path -LiteralPath $revisionPath) { Remove-Item -LiteralPath $revisionPath -Force -ErrorAction Stop }
    $powershell = Get-Tool @('pwsh.exe', 'powershell.exe')
    $run = Join-Path $RepoRoot 'scripts\run.ps1'
    $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$run`"", '-Service', $Service, '-Port', "$Port")
    $process = Start-Process -FilePath $powershell -ArgumentList $arguments -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru
    [IO.File]::WriteAllText($pidPath, "$($process.Id)", (New-Object Text.UTF8Encoding($false)))
    if ($revision) { [IO.File]::WriteAllText($revisionPath, $revision, (New-Object Text.UTF8Encoding($false))) }
    $trackedChildIds = New-Object System.Collections.Generic.HashSet[int]
    try {
        $deadline = (Get-Date).AddSeconds(60)
        while ((Get-Date) -lt $deadline) {
            try {
                foreach ($processId in (Get-ToolboxProcessTreeId -RootProcessId $process.Id)) {
                    if ($processId -ne $process.Id) { $trackedChildIds.Add($processId) | Out-Null }
                }
            } catch {
                Add-BestEffortWarning "Could not snapshot launcher descendants for PID $($process.Id): $($_.Exception.Message)"
            }
            if ($process.HasExited) {
                throw "$Service exited with $($process.ExitCode). See $script:RuntimeDir."
            }
            if (Test-ServiceIdentity -Service $Service -Uri $HealthUrl) {
                if ($Service -in @('Node', 'Mcp') -and -not (Test-HealthOwnership -PidPath $pidPath -Uri $HealthUrl)) {
                    throw "$Service at $HealthUrl reports a PID outside launcher $($process.Id)'s process tree."
                }
                Write-ToolboxLog 'OK' "$Service healthy at $HealthUrl (launcher PID $($process.Id))."
                return
            }
            Start-Sleep -Milliseconds 500
        }
        throw "$Service did not become healthy at $HealthUrl."
    } catch {
        $startupError = $_.Exception.Message
        $cleanupErrors = New-Object System.Collections.Generic.List[string]
        try {
            Complete-ToolboxProcessTree -RootProcessId $process.Id `
                -AdditionalProcessIds @($trackedChildIds)
        }
        catch { $cleanupErrors.Add("failed to stop launcher process tree $($process.Id): $($_.Exception.Message)") }
        try { Wait-ToolboxPortReleased -Port $Port }
        catch { $cleanupErrors.Add($_.Exception.Message) }
        if (Test-Path -LiteralPath $pidPath) {
            try { Remove-Item -LiteralPath $pidPath -Force -ErrorAction Stop }
            catch { $cleanupErrors.Add("failed to remove $pidPath`: $($_.Exception.Message)") }
        }
        if (Test-Path -LiteralPath $revisionPath) {
            try { Remove-Item -LiteralPath $revisionPath -Force -ErrorAction Stop }
            catch { $cleanupErrors.Add("failed to remove $revisionPath`: $($_.Exception.Message)") }
        }
        if ($cleanupErrors.Count) { $startupError += '; cleanup errors: ' + ($cleanupErrors -join '; ') }
        throw $startupError
    }

}

function Invoke-ServiceSuite {
    Write-ToolboxLog 'STEP' 'Launching Gen-Audio services.'
    Invoke-NodeService -Service Node -Port $NodePort -HealthUrl "http://127.0.0.1:$NodePort/genaid-audio/health"
    Invoke-NodeService -Service Mcp -Port $McpPort -HealthUrl "http://127.0.0.1:$McpPort/health"
    Invoke-NodeService -Service Preview -Port $PreviewPort -HealthUrl "http://127.0.0.1:$PreviewPort/"
    if (-not $NoBrowser) {
        Start-Process "http://127.0.0.1:$PreviewPort/"
    }
}

function Test-ServiceSuite {
    Write-ToolboxLog 'STEP' 'Verifying Gen-Audio services.'
    $health = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$NodePort/genaid-audio/health" -TimeoutSec 5 |
        Select-Object -ExpandProperty Content | ConvertFrom-Json
    if ($health.service -ne 'genaid-audio') { throw 'Node health response is not Gen-Audio.' }
    $ready = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$NodePort/genaid-audio/ready" -TimeoutSec 5 |
        Select-Object -ExpandProperty Content | ConvertFrom-Json
    if (-not $ready.ready -or $ready.service -ne 'genaid-audio') { throw 'Node readiness check failed or returned the wrong service.' }
    $mcpHealth = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$McpPort/health" -TimeoutSec 5 |
        Select-Object -ExpandProperty Content | ConvertFrom-Json
    if ($mcpHealth.service -ne 'gen-audio-mcp') { throw 'MCP health response is not Gen-Audio.' }
    $body = @{
        jsonrpc = '2.0'
        id = 1
        method = 'initialize'
        params = @{
            protocolVersion = '2025-03-26'
            capabilities = @{}
            clientInfo = @{ name = 'gen-audio-toolbox'; version = '1.0.0' }
        }
    } | ConvertTo-Json -Depth 8 -Compress
    $initialize = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$McpPort/mcp" `
        -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 5 |
        Select-Object -ExpandProperty Content | ConvertFrom-Json
    if ($initialize.result.serverInfo.name -ne 'gen-audio') { throw 'MCP initialize returned the wrong server.' }
    if (-not (Test-ServiceIdentity -Service Preview -Uri "http://127.0.0.1:$PreviewPort/")) { throw 'Preview is not reachable or is not the Gen-Audio UI.' }
    foreach ($item in @(@('Node', $NodePort), @('Mcp', $McpPort), @('Preview', $PreviewPort))) {
        $pidPath = Join-Path $script:RuntimeDir "$($item[0].ToLowerInvariant()).pid"
        if (-not (Test-LauncherOwnership -PidPath $pidPath -ExpectedService $item[0])) {
            throw "$($item[0]) on port $($item[1]) is healthy but is not owned by a current toolbox launcher."
        }
    }
    $nodePid = Join-Path $script:RuntimeDir 'node.pid'
    $mcpPid = Join-Path $script:RuntimeDir 'mcp.pid'
    if (-not (Test-HealthOwnership -PidPath $nodePid -Uri "http://127.0.0.1:$NodePort/genaid-audio/health")) {
        throw 'Node health PID is not in the checkout launcher process tree.'
    }
    if (-not (Test-HealthOwnership -PidPath $mcpPid -Uri "http://127.0.0.1:$McpPort/health")) {
        throw 'MCP health PID is not in the checkout launcher process tree.'
    }
    Write-ToolboxLog 'OK' "Node=$NodePort MCP=$McpPort Preview=$PreviewPort; all health checks passed."
}

function Test-Framework {
    if ($SkipTests) {
        $script:ValidationSkipped = $true
        Add-BestEffortWarning 'Framework validation was explicitly skipped by -SkipTests; toolbox result is degraded.'
        return
    }
    Write-ToolboxLog 'STEP' 'Running the locked Gen-Audio validation checks.'
    $powershell = Get-Tool @('pwsh.exe', 'powershell.exe')
    $npm = Get-Tool @('npm.cmd')
    $git = Get-Tool @('git.exe')
    $python = Join-Path $RepoRoot '.venv\Scripts\python.exe'
    $shellArguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command')
    $analyzer = 'Import-Module PSScriptAnalyzer -RequiredVersion 1.25.0; $root = (Get-Location).Path; $settings = Join-Path $root ''PSScriptAnalyzerSettings.psd1''; ' +
        '$paths = (Import-PowerShellDataFile -LiteralPath (Join-Path $root ''runtimes\powershell\PowerShellFiles.psd1'')).Files; ' +
        '$found = @($paths | ForEach-Object { Invoke-ScriptAnalyzer -Path (Join-Path $root $_) -Settings $settings }); ' +
        '$found | ForEach-Object { ''{0}:{1} {2} {3}'' -f $_.ScriptName, $_.Line, $_.RuleName, $_.Message }; ' +
        'Write-Output (''PSSA findings='' + $found.Count); if ($found.Count -gt 0) { exit 1 }'
    $pester = 'Import-Module Pester -MinimumVersion 5.7.1 -MaximumVersion 6.99.99; $configuration = New-PesterConfiguration; ' +
        '$configuration.Run.Path = ''runtimes/powershell''; $configuration.Run.Exit = $true; $configuration.Output.Verbosity = ''Detailed''; ' +
        'Invoke-Pester -Configuration $configuration'
    $library = 'apps/desktop/public/library'
    $generated = @(
        "$library/assets.json", "$library/manifest.json", 'schemas/asset-object/fixtures/assets.dev.json',
        'schemas/asset-object/media.lock.json', 'schemas/asset-object/vectors/fixtures_v1.json',
        'schemas/asset-object/vectors/v1.json', 'schemas/examples/viewport.example.json',
        'schemas/examples/viewport.release.json', "$library/*.synth.json"
    )
    $names = @(
        'GEN_AUDIO_REPO', 'GEN_AUDIO_PYTHON', 'GEN_AUDIO_MODEL_DIR',
        'GEN_AUDIO_KOKORO_MODEL', 'GEN_AUDIO_KOKORO_VOICES',
        'GEN_AUDIO_KOKORO_TORCH_CONFIG', 'GEN_AUDIO_KOKORO_TORCH_WEIGHTS',
        'GEN_AUDIO_KOKORO_DEVICE', 'GEN_AUDIO_KOKORO_REPO',
        'GEN_AUDIO_KOKORO_TRIM', 'GEN_AUDIO_KOKORO_USE_MISAKI',
        'GEN_AUDIO_KOKORO_CONTINUOUS', 'GEN_AUDIO_KOKORO_SENTENCE_PAUSE',
        'GEN_AUDIO_KOKORO_CLAUSE_PAUSE', 'GEN_AUDIO_ALLOW_HF_DOWNLOAD',
        'GEN_AUDIO_KOKORO_VOCAB', 'GEN_AUDIO_KOKORO_ESPEAK_LIB',
        'GEN_AUDIO_KOKORO_ESPEAK_DATA', 'GEN_AUDIO_KOKORO_DISABLE_COMPLEX',
        'ONNX_PROVIDER', 'GENAID_VOICES_DIR', 'GEN_AUDIO_VOICE_CATALOG',
        'GENAID_MODEL_BASE', 'GEN_AUDIO_MCP_ADDR', 'GEN_AUDIO_MCP_ADDR_FILE',
        'GEN_AUDIO_WORK_DIR'
    )
    $saved = @{}
    foreach ($name in $names) {
        $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        Set-GenAudioProcessVariable -Name $name -Value $null
    }
    # The checks run while this toolbox holds the checkout lease; tell the lease
    # test so it checks against this holder instead of starting its own.
    $savedLease = [Environment]::GetEnvironmentVariable('GEN_AUDIO_TOOLBOX_LEASE', 'Process')
    Set-GenAudioProcessVariable -Name 'GEN_AUDIO_TOOLBOX_LEASE' -Value $script:LeaseDigest
    $desktop = Join-Path $RepoRoot 'apps\desktop'
    try {
        Invoke-External $powershell ($shellArguments + $analyzer) $RepoRoot
        Invoke-External $powershell ($shellArguments + $pester) $RepoRoot
        # build_assets names any missing or mismatched locked media and fails; there is no skip path.
        $cargoGeneration = '. (Join-Path (Get-Location) ''scripts\lib\devenv.ps1''); ' +
            'Import-VsDevEnv; cargo run --locked -q -p gen-audio-core --example build_assets -- --from-lock; ' +
            'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; ' +
            'cargo run --locked -q -p gen-audio-core --example asset_vectors; exit $LASTEXITCODE'
        Invoke-External $powershell ($shellArguments + $cargoGeneration) $RepoRoot
        Invoke-External $python @('scripts/cube_revision.py', 'manifest') $RepoRoot
        Invoke-External $git (@('diff', '--exit-code', '--stat', '--') + $generated) $RepoRoot
        # The desktop crate links CEF through cmake and Ninja, so the tests run inside the
        # MSVC environment, and tauri-build needs every externalBin sidecar staged first.
        $triple = ((& rustc -vV) | Select-String -Pattern '^host: ').ToString().Split(':', 2)[1].Trim()
        $sidecars = @('gen-audio-mcp', 'gen-audio-acp', 'wingen.audio') | ForEach-Object {
            Join-Path $RepoRoot "apps\desktop\src-tauri\binaries\$_-$triple.exe"
        }
        $cargoTest = 'cargo test --locked --workspace'
        if (@($sidecars | Where-Object { -not (Test-Path -LiteralPath $_ -PathType Leaf) }).Count -gt 0) {
            $cargoTest += ' --exclude gen-audio-desktop'
            Add-BestEffortWarning 'The desktop crate tests were skipped because the externalBin sidecars are not staged.'
        }
        Invoke-External $powershell ($shellArguments + ('. (Join-Path (Get-Location) ''scripts\lib\devenv.ps1''); Import-VsDevEnv; ' + $cargoTest + '; exit $LASTEXITCODE')) $RepoRoot
        Invoke-External $npm @('test') $desktop
        Invoke-External $powershell @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $RepoRoot 'scripts\lib\release-gate.ps1'), '-Dist', (Join-Path $desktop 'dist')) $RepoRoot
    } finally {
        Set-GenAudioProcessVariable -Name 'GEN_AUDIO_TOOLBOX_LEASE' -Value $savedLease
        foreach ($name in $names) {
            Set-GenAudioProcessVariable -Name $name -Value $saved[$name]
        }
    }
}

function Invoke-Toolbox {
    $exitCode = 0
    $loggingStarted = $false
    try {
        if ($env:OS -ne 'Windows_NT') { throw 'The Windows node toolbox requires Windows.' }
        Resolve-ToolboxRepositoryTarget
        Request-ToolboxLease
        Initialize-Logging
        $loggingStarted = $true
        Initialize-Repository
        $steps = if ($Step -contains 'All' -or $Step -contains 'Node') {
            @('Deps', 'Models', 'Build', 'Speech', 'Test', 'Start', 'Verify')
        } else {
            $Step
        }
        Write-ToolboxLog 'INFO' ('Options ' + (($script:ToolboxOptions.GetEnumerator() | ForEach-Object { "$($_.Key)=$(@($_.Value) -join ',')" }) -join ' '))
        Write-ToolboxLog 'INFO' "RepoRoot=$RepoRoot Steps=$($steps -join ',') Log=$script:LogPath"
        Write-ToolboxLog 'INFO' "git HEAD $((git -C $RepoRoot rev-parse --short HEAD)); branch $((git -C $RepoRoot branch --show-current))"
        foreach ($current in $steps) {
            switch ($current) {
                'Deps' { Install-DependencySet }
                'Models' { Install-ModelSet }
                'Build' { Invoke-FrameworkBuild; Write-NodeConfiguration }
                'Adaptive' { Initialize-AdaptiveFrameworkCheckout | Out-Null }
                'Speech' { Install-SpeechSourceSet }
                'Test' { Test-Framework }
                'Start' { Invoke-ServiceSuite }
                'Verify' { Test-ServiceSuite }
            }
        }
        if ($script:ValidationSkipped -or $script:BestEffortWarnings.Count -gt 0) {
            $exitCode = 2
            Write-ToolboxLog 'WARN' "Gen-Audio toolbox ended DEGRADED ($($script:BestEffortWarnings.Count) warning(s)); this is not a full success."
        } else {
            Write-ToolboxLog 'OK' "Gen-Audio toolbox completed in $([math]::Round(((Get-Date) - $script:RunStartedAt).TotalMinutes, 1)) minutes."
        }
    } catch {
        $exitCode = 1
        Write-ToolboxLog 'ERROR' "$($_.Exception.Message)"
        Write-ToolboxLog 'ERROR' "Bootstrap failed; inspect $script:LogPath and $script:RuntimeDir."
    } finally {
        try { Complete-ToolboxLease }
        catch {
            $exitCode = 1
            Write-ToolboxLog 'ERROR' "Checkout lease cleanup failed: $($_.Exception.Message)"
        }
        if ($loggingStarted) { Complete-Logging }
        if ($exitCode -eq 0 -and $script:BestEffortWarnings.Count -gt 0) { $exitCode = 2 }
        Write-Output "TOOLBOX_EXIT $exitCode"
        if ($script:LogPath) { Write-Output "Log: $script:LogPath" }
    }
    exit $exitCode
}

Invoke-Toolbox
