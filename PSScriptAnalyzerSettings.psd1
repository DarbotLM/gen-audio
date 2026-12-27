# PSScriptAnalyzer settings for every PowerShell file in this repo.
# Used by the windows-scripts CI job and local runs (PSScriptAnalyzer 1.25.0).
# Default rule set, Error and Warning severity; any finding fails the run.
@{
    Severity = @('Error', 'Warning')
    Rules    = @{
        PSUseCompatibleSyntax = @{
            Enable         = $true
            TargetVersions = @('5.1', '7.0')
        }
    }
}
