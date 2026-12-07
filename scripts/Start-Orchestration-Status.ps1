#requires -Version 7.2
[CmdletBinding()]
param(
  [string]$RepositoryRoot = (Split-Path -Parent $PSScriptRoot),
  [string]$StateDirectory = 'H:\DEV\MTech-Orchestration-State',
  [string]$ReadTokenFile = '',
  [ValidateRange(1024,65535)][int]$Port = 4331,
  [ValidateRange(1024,65535)][int]$BridgePort = 4330,
  [string]$NodePath = '',
  [ValidateRange(2,30)][int]$ReadyTimeoutSeconds = 15,
  [switch]$CheckOnly
)

# Starts only the read-only companion. Never imports or restarts the Hub/native
# controller, never stops an occupied port, and never places a token in argv.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (!$IsWindows) { throw 'This detached launcher requires Windows PowerShell 7.' }
if ($Port -eq $BridgePort) { throw 'The companion and MCP ports must differ.' }

function Full-Path([string]$Value) {
  if (![IO.Path]::IsPathFullyQualified($Value)) { throw 'Configuration paths must be absolute.' }
  return [IO.Path]::GetFullPath($Value).TrimEnd('\','/')
}
function Is-Inside([string]$Candidate,[string]$Parent) {
  return $Candidate.Equals($Parent,[StringComparison]::OrdinalIgnoreCase) -or
    $Candidate.StartsWith($Parent + [IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)
}

$repositoryPath = Full-Path $RepositoryRoot
$statePath = Full-Path $StateDirectory
if (Is-Inside $statePath $repositoryPath) { throw 'Private companion state must be outside the repository.' }
if ([string]::IsNullOrWhiteSpace($ReadTokenFile)) { $ReadTokenFile = Join-Path $statePath 'read.token' }
$credentialPath = Full-Path $ReadTokenFile
if (Is-Inside $credentialPath $repositoryPath) { throw 'The read credential must be outside the repository.' }
if (!(Test-Path -LiteralPath $credentialPath -PathType Leaf)) { throw 'The external bridge read credential is unavailable.' }
$credentialMetadata = Get-Item -LiteralPath $credentialPath
if ($credentialMetadata.Length -lt 32 -or $credentialMetadata.Length -gt 4096) { throw 'The bridge read credential file has an invalid size.' }

if ([string]::IsNullOrWhiteSpace($NodePath)) {
  $NodePath = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
}
$nodeExecutable = Full-Path $NodePath
if (!(Test-Path -LiteralPath $nodeExecutable -PathType Leaf) -or [IO.Path]::GetExtension($nodeExecutable) -ne '.exe') { throw 'Choose an installed Node executable.' }
$entryPoint = Join-Path $repositoryPath 'scripts\orchestration-status.js'
$clientPackage = Join-Path $repositoryPath 'packages\orchestration-bridge\node_modules\@modelcontextprotocol\client\package.json'
if (!(Test-Path -LiteralPath $clientPackage -PathType Leaf)) { throw 'Install the official MCP client dependency in the orchestration bridge package first.' }
$sourceFiles = @(
  'scripts\orchestration-status.js',
  'src\orchestration-bridge.js',
  'public\orchestration.html',
  'public\orchestration.js',
  'public\orchestration.css'
)
$sourceDigests = foreach ($relative in $sourceFiles) {
  $file = Join-Path $repositoryPath $relative
  if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "A required companion source file is missing: $relative" }
  $relative + '=' + (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
}
$sourceBytes = [Text.Encoding]::UTF8.GetBytes(($sourceDigests -join [char]10))
$sourceHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($sourceBytes)).ToLowerInvariant()
$privateDirectory = Join-Path $statePath 'status-companion'
$receiptPath = Join-Path $privateDirectory 'companion.json'
$mcpUrl = "http://127.0.0.1:$BridgePort/mcp"
$statusUrl = "http://127.0.0.1:$Port/"

function Read-Receipt {
  if (!(Test-Path -LiteralPath $receiptPath -PathType Leaf)) { return $null }
  try { return Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json -AsHashtable }
  catch { throw 'The private companion receipt is unreadable; no process was changed.' }
}

function Process-Identity([int]$ProcessId) {
  $native = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop
  if (!$native) { return $null }
  $process = Get-Process -Id $ProcessId -ErrorAction Stop
  $quotedNode = [regex]::Escape($nodeExecutable)
  $quotedEntry = [regex]::Escape($entryPoint)
  $expected = '^\s*(?:"' + $quotedNode + '"|' + $quotedNode + ')\s+(?:"' + $quotedEntry + '"|' + $quotedEntry + ')\s*$'
  $recognized = $native.ExecutablePath -and
    ([string]$native.ExecutablePath).Equals($nodeExecutable,[StringComparison]::OrdinalIgnoreCase) -and
    ([string]$native.CommandLine -match $expected)
  return @{
    pid = $ProcessId
    startTimeUtc = $process.StartTime.ToUniversalTime().ToString('o')
    recognized = [bool]$recognized
  }
}

function Read-Listener {
  $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
  if (!$listeners.Count) { return $null }
  $owners = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)
  if ($owners.Count -ne 1 -or @($listeners | Where-Object LocalAddress -ne '127.0.0.1').Count) {
    throw 'The status port is occupied by an unexpected listener; no process was changed.'
  }
  $identity = Process-Identity ([int]$owners[0])
  if (!$identity -or !$identity.recognized) {
    throw 'The status port belongs to another process; no process was changed.'
  }
  return $identity
}

function Test-Page {
  try {
    $response = Invoke-WebRequest -Uri $statusUrl -TimeoutSec 1 -MaximumRedirection 0 -UseBasicParsing -ErrorAction Stop
    return $response.StatusCode -eq 200 -and
      [string]$response.Headers['X-MTech-Orchestration-Status'] -eq 'read-only-v1' -and
      $response.Content -match '<title>Orchestration bridge'
  } catch { return $false }
}

function Same-Receipt($Receipt,$Identity) {
  return $Receipt -and $Receipt.schemaVersion -eq 1 -and
    $Receipt.service -eq 'mtech-orchestration-status' -and
    $Receipt.pid -eq $Identity.pid -and $Receipt.startTimeUtc -eq $Identity.startTimeUtc -and
    $Receipt.entryPoint -eq $entryPoint -and $Receipt.nodeExecutable -eq $nodeExecutable -and
    $Receipt.sourceSha256 -eq $sourceHash -and $Receipt.port -eq $Port -and
    $Receipt.mcpUrl -eq $mcpUrl -and $Receipt.readTokenFile -eq $credentialPath
}

function Inspect-Existing {
  $receipt = Read-Receipt
  $listener = Read-Listener
  if ($listener) {
    if (!(Same-Receipt $receipt $listener)) { throw 'A companion is running, but its configuration/source receipt does not match; no restart or replacement was attempted.' }
    if (!(Test-Page)) { throw 'The matching companion has not become ready; its existing process was preserved.' }
    return @{running = $true; identity = $listener; receipt = $receipt}
  }
  if ($receipt -and $receipt.pid -and $receipt.startTimeUtc) {
    try { $previous = Process-Identity ([int]$receipt.pid) } catch { $previous = $null }
    if ($previous -and $previous.startTimeUtc -eq $receipt.startTimeUtc) {
      throw 'A previously recorded companion process is still alive without a verified listener; no duplicate was started.'
    }
  }
  return @{running = $false; identity = $null; receipt = $receipt}
}

function Private-Directory {
  $null = [IO.Directory]::CreateDirectory($privateDirectory)
  $item = Get-Item -LiteralPath $privateDirectory -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Private companion storage must not be redirected.' }
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true,$false)
  $current = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl.SetOwner($current)
  foreach ($sid in @($current.Value,'S-1-5-18','S-1-5-32-544') | Select-Object -Unique) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
      [Security.Principal.SecurityIdentifier]::new($sid),
      [Security.AccessControl.FileSystemRights]::FullControl,
      [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit',
      [Security.AccessControl.PropagationFlags]::None,
      [Security.AccessControl.AccessControlType]::Allow
    )
    $null = $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $privateDirectory -AclObject $acl
}

function Write-Receipt($Receipt) {
  $temporary = Join-Path $privateDirectory ('receipt-' + [Guid]::NewGuid().ToString('N') + '.tmp')
  try {
    [IO.File]::WriteAllText($temporary,($Receipt | ConvertTo-Json -Depth 6),[Text.UTF8Encoding]::new($false))
    [IO.File]::Move($temporary,$receiptPath,$true)
  } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
}

function Result($Identity,[string]$Action,[bool]$Ready) {
  @{
    service = 'mtech-orchestration-status'
    action = $Action
    ready = $Ready
    url = $statusUrl
    pid = $(if ($Identity) { $Identity.pid } else { $null })
    sourceSha256 = $sourceHash
    receiptPath = $receiptPath
    telemetryReadPerformed = $false
    nativeControllerImported = $false
    existingProcessesStopped = 0
  } | ConvertTo-Json -Depth 4 -Compress
}

$existing = Inspect-Existing
if ($CheckOnly) {
  Result $existing.identity $(if ($existing.running) { 'would-reuse' } else { 'would-start' }) $existing.running
  exit 0
}
if ($existing.running) { Result $existing.identity 'reused' $true; exit 0 }

Private-Directory
$launchLock = $null
try {
  try { $launchLock = [IO.File]::Open((Join-Path $privateDirectory 'launch.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None) }
  catch { throw 'Another companion launcher owns the launch lock; no duplicate was started.' }
  $existing = Inspect-Existing
  if ($existing.running) { Result $existing.identity 'reused' $true; exit 0 }
  if (Test-Path -LiteralPath $receiptPath) {
    Copy-Item -LiteralPath $receiptPath -Destination (Join-Path $privateDirectory ('previous-' + [Guid]::NewGuid().ToString('N') + '.json')) -ErrorAction Stop
  }
  $logId = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ') + '-' + [Guid]::NewGuid().ToString('N').Substring(0,8)
  $stdout = Join-Path $privateDirectory ($logId + '.stdout.log')
  $stderr = Join-Path $privateDirectory ($logId + '.stderr.log')
  $settings = @{
    MTECH_BRIDGE_READ_TOKEN_FILE = $credentialPath
    MTECH_BRIDGE_MCP_URL = $mcpUrl
    MTECH_BRIDGE_STATUS_PORT = [string]$Port
  }
  $previousEnvironment = @{}
  try {
    foreach ($name in $settings.Keys) {
      $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name,'Process')
      [Environment]::SetEnvironmentVariable($name,$settings[$name],'Process')
    }
    $child = Start-Process -FilePath $nodeExecutable -ArgumentList @(('"' + $entryPoint + '"')) -WorkingDirectory $repositoryPath -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
  } finally {
    foreach ($name in $previousEnvironment.Keys) { [Environment]::SetEnvironmentVariable($name,$previousEnvironment[$name],'Process') }
  }
  $identity = @{pid = $child.Id; startTimeUtc = $child.StartTime.ToUniversalTime().ToString('o')}
  $receipt = @{
    schemaVersion = 1; service = 'mtech-orchestration-status'; phase = 'starting'
    pid = $identity.pid; startTimeUtc = $identity.startTimeUtc; entryPoint = $entryPoint
    nodeExecutable = $nodeExecutable; sourceSha256 = $sourceHash; port = $Port
    mcpUrl = $mcpUrl; readTokenFile = $credentialPath; stdout = $stdout; stderr = $stderr
    createdAt = [DateTime]::UtcNow.ToString('o')
  }
  Write-Receipt $receipt
  $watch = [Diagnostics.Stopwatch]::StartNew()
  while ($watch.Elapsed.TotalSeconds -lt $ReadyTimeoutSeconds) {
    $child.Refresh()
    if ($child.HasExited) {
      $receipt.phase = 'exited-before-ready'; $receipt.exitCode = $child.ExitCode
      Write-Receipt $receipt
      throw 'The companion exited before readiness; inspect its private logs. No existing service was changed.'
    }
    if (Test-Page) {
      $listener = Read-Listener
      if (!$listener -or $listener.pid -ne $child.Id -or $listener.startTimeUtc -ne $identity.startTimeUtc) {
        throw 'Readiness belonged to a different process; no existing process was changed.'
      }
      $receipt.phase = 'ready'; $receipt.readyAt = [DateTime]::UtcNow.ToString('o')
      Write-Receipt $receipt
      Result $identity 'started' $true
      exit 0
    }
    Start-Sleep -Milliseconds 250
  }
  $receipt.phase = 'readiness-timeout'
  Write-Receipt $receipt
  throw 'The companion did not become ready in time; its PID and private logs were preserved for inspection. No retry or restart was attempted.'
} finally {
  if ($launchLock) { $launchLock.Dispose() }
}
