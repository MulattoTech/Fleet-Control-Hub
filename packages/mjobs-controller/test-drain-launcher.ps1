param([string]$WorkerPath=(Join-Path $PSScriptRoot 'Start-Orchestrator-Requested.ps1'))
$ErrorActionPreference='Stop'
. $WorkerPath -LoadFunctionsOnly
# Production native adapters are never used by this qualification.
function Initialize-FleetStandardToken { throw 'UNEXPECTED_NATIVE_TOKEN_CALL' }
function Start-Process { throw 'UNEXPECTED_PROCESS_CALL' }
function Invoke-WebRequest { throw 'UNEXPECTED_NETWORK_CALL' }
function Invoke-RestMethod { throw 'UNEXPECTED_NETWORK_CALL' }
function Get-CimInstance { throw 'UNEXPECTED_NATIVE_PROCESS_CALL' }
$base=Join-Path ([IO.Path]::GetTempPath()) ('fleet-drain-launch-test-'+[Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($base)
$generation='12345678-1234-4234-8234-123456789abc'
$held='{"enabled":true,"phase":"completed","generation":"'+$generation+'","processed":{},"inflight":{},"errors":[],"history":[]}'
$paused='{"enabled":false,"phase":"paused","generation":"'+$generation+'","processed":{},"inflight":{},"errors":[],"history":[]}'
$marker='{"version":1,"initialized":true}'
$rows=[Collections.Generic.List[object]]::new()
function Write-DrainFixture([string]$Name,[string]$Value) { [IO.File]::WriteAllText((Join-Path $script:FleetRequestedRoot $Name),$Value) }
function Invoke-DrainFixture {
    param([string]$Name,[scriptblock]$Setup,[string]$Expected,[string]$Mode='daemon')
    $root=Join-Path $base $Name
    [void][IO.Directory]::CreateDirectory($root)
    $script:FleetRequestedRoot=$root
    Write-DrainFixture 'emergency-latch.json' '{"enabled":false}'
    $script:stubStarts=0;$script:heldStream=$null;$script:lateHold=$false;$script:checks=0
    try {
        & $Setup
        $request=[pscustomobject]@{version=1;nonce=[Guid]::NewGuid().ToString();mode=$Mode;requestedAt=[DateTimeOffset]::UtcNow.ToString('o')}
        $adapters=@{
            Now={ [DateTimeOffset]::UtcNow }
            Token={ [pscustomobject]@{pid=1;isElevated=$false;integrityRid=8192;sessionId=1} }
            GetDaemon={
                if ($script:lateHold) { Write-DrainFixture 'drain-state.json' $held;$script:lateHold=$false }
                if ($script:stubStarts -gt 0) { return [pscustomobject]@{verified=$true;present=$true;healthy=$true;pid=2;isElevated=$false;integrityRid=8192;sessionId=1} }
                return [pscustomobject]@{verified=$true;present=$false;healthy=$false}
            }
            GetUi={ [pscustomobject]@{verified=$true;running=($script:stubStarts -gt 0);pid=3;isElevated=$false;integrityRid=8192;sessionId=1} }
            StartDaemon={ $script:stubStarts++;return [pscustomobject]@{pid=2} }
            StartUi={ $script:stubStarts++;return [pscustomobject]@{pid=3} }
            Sleep={param($Milliseconds) throw 'UNEXPECTED_FIXTURE_WAIT'}
            Cancelled={param($Request) $script:checks++;Test-FleetLaunchCancelled $Request}
        }
        $result=Invoke-FleetOrchestratorRequest $request $adapters
        $ok=if($Expected -eq 'ok'){$result.status -eq 'ok' -and $script:stubStarts -eq 1}else{$result.status -eq 'error' -and $result.error -eq $Expected -and $result.safeToRetry -and $script:stubStarts -eq 0}
        $rows.Add([pscustomobject]@{name=$Name;passed=$ok;expected=$Expected;actual=$result.error;status=$result.status;stubStarts=$script:stubStarts;cancelChecks=$script:checks;realNativeCalls=0})
    } finally { if($null -ne $script:heldStream){$script:heldStream.Dispose();$script:heldStream=$null} }
}
Invoke-DrainFixture 'fresh-root' {} 'ok'
Invoke-DrainFixture 'released-valid' {Write-DrainFixture 'drain-state.json' $paused;Write-DrainFixture 'drain-state.json.initialized' $marker} 'ok'
Invoke-DrainFixture 'completed-hold' {Write-DrainFixture 'drain-state.json' $held} 'DRAIN_HOLD_ACTIVE'
Invoke-DrainFixture 'legacy-completed' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":"completed","processed":{},"errors":[]}'} 'DRAIN_HOLD_ACTIVE'
Invoke-DrainFixture 'pending-intent' {Write-DrainFixture 'drain-state.json' $paused;Write-DrainFixture 'drain-state.json.initialized' ('{"version":1,"initialized":true,"holdGeneration":"'+$generation+'"}')} 'DRAIN_HOLD_ACTIVE'
Invoke-DrainFixture 'missing-initialized' {Write-DrainFixture 'drain-state.json.initialized' $marker} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'string-version-marker' {Write-DrainFixture 'drain-state.json.initialized' '{"version":"1","initialized":true}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'array-version-marker' {Write-DrainFixture 'drain-state.json.initialized' '{"version":[1],"initialized":true}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'capitalized-marker' {Write-DrainFixture 'drain-state.json.initialized' '{"Version":1,"Initialized":true}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'capitalized-state' {Write-DrainFixture 'drain-state.json' '{"Enabled":false,"Phase":"paused"}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'scalar-root' {Write-DrainFixture 'drain-state.json' 'false'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'scalar-processed' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":"paused","processed":true}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'scalar-inflight' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":"paused","inflight":"bad"}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'object-errors' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":"paused","errors":{}}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'phase-array' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":["paused"]}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'json-trailing-comma' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":"paused",}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'json-comment' {Write-DrainFixture 'drain-state.json' '{/* comment */"enabled":false,"phase":"paused"}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'utf16-state' {[IO.File]::WriteAllText((Join-Path $script:FleetRequestedRoot 'drain-state.json'),$paused,[Text.Encoding]::Unicode)} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'utf16-marker' {[IO.File]::WriteAllText((Join-Path $script:FleetRequestedRoot 'drain-state.json.initialized'),$marker,[Text.Encoding]::Unicode)} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'utf8-bom-state' {[IO.File]::WriteAllText((Join-Path $script:FleetRequestedRoot 'drain-state.json'),$paused,[Text.UTF8Encoding]::new($true))} 'ok'
Invoke-DrainFixture 'utf8-bom-marker' {[IO.File]::WriteAllText((Join-Path $script:FleetRequestedRoot 'drain-state.json.initialized'),$marker,[Text.UTF8Encoding]::new($true))} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'root-array-state' {Write-DrainFixture 'drain-state.json' '[{"enabled":false,"phase":"paused"}]'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'root-array-marker' {Write-DrainFixture 'drain-state.json.initialized' '[{"version":1,"initialized":true}]'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'malformed-json' {Write-DrainFixture 'drain-state.json' '{'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'invalid-generation' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":"paused","generation":"bad"}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'invalid-processed' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":"paused","processed":[]}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'invalid-errors' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":"paused","errors":"bad"}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'invalid-inflight' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":"paused","inflight":[]}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'invalid-history' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":"paused","history":{}}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'invalid-marker' {Write-DrainFixture 'drain-state.json.initialized' '{"version":1,"initialized":true,"holdGeneration":"bad"}'} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'directory-state' {[void][IO.Directory]::CreateDirectory((Join-Path $script:FleetRequestedRoot 'drain-state.json'))} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'directory-marker' {[void][IO.Directory]::CreateDirectory((Join-Path $script:FleetRequestedRoot 'drain-state.json.initialized'))} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'unreadable-state' {Write-DrainFixture 'drain-state.json' $paused;$script:heldStream=[IO.File]::Open((Join-Path $script:FleetRequestedRoot 'drain-state.json'),[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'unreadable-marker' {Write-DrainFixture 'drain-state.json.initialized' $marker;$script:heldStream=[IO.File]::Open((Join-Path $script:FleetRequestedRoot 'drain-state.json.initialized'),[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)} 'DRAIN_STATE_UNVERIFIED'
Invoke-DrainFixture 'pending-native-exit' {Write-DrainFixture 'drain-state.json' '{"enabled":false,"phase":"paused","inflight":{"mjobs-2":{"operation":"exit-agent"}}}'} 'DRAIN_HOLD_ACTIVE'
Invoke-DrainFixture 'late-daemon-hold' {$script:lateHold=$true} 'DRAIN_HOLD_ACTIVE'
Invoke-DrainFixture 'late-ui-hold' {$script:lateHold=$true} 'DRAIN_HOLD_ACTIVE' 'ui'
Invoke-DrainFixture 'independent-emergency' {Write-DrainFixture 'emergency-latch.json' '{"enabled":true}'} 'EMERGENCY_LOCKOUT'
$failed=@($rows|Where-Object {-not $_.passed}).Count
[ordered]@{version=1;tests=$rows.Count;passed=$rows.Count-$failed;failed=$failed;realNativeCalls=0;fixtureRoot=$base;results=$rows.ToArray()}|ConvertTo-Json -Depth 8 -Compress
if($failed -gt 0){exit 1}
