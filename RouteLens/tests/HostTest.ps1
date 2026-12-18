# Run with a path to a built executable, e.g. .\tests\HostTest.ps1 .\RouteLens.exe
[CmdletBinding()]
param([Parameter(Mandatory, Position=0)][Alias('Exe','Path')][string]$ExePath)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Start-RouteLensTest([string]$Arguments) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $binary
    $info.Arguments = $Arguments
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    return [Diagnostics.Process]::Start($info)
}

function Read-RouteLensLine($Process) {
    $line = $Process.StandardOutput.ReadLineAsync()
    if (-not $line.Wait(15000) -or [string]::IsNullOrEmpty($line.Result)) { throw 'Empty output' }
    return $line.Result
}

function Assert-RouteLensSample($Sample) {
    if ($Sample.time -le 0 -or $Sample.apps.Count -ne 2 -or $Sample.nodes.Count -ne 2 -or
        $Sample.apps.key -notcontains 'codex' -or $Sample.apps.key -notcontains 'agy' -or
        $null -eq $Sample.rx -or $null -eq $Sample.tx) { throw 'Bad sample' }
}

function Invoke-RouteLensCheck([string]$Route, [int]$Status=200, [string]$Method='GET',
                               [switch]$ForeignOrigin, [switch]$WrongHost) {
    $request = [Net.HttpWebRequest]::Create([Uri]::new($root, $Route))
    $request.Proxy = $null
    $request.AllowAutoRedirect = $false
    $request.Timeout = $request.ReadWriteTimeout = 5000
    $request.KeepAlive = $false
    $request.Method = $Method
    if ($Method -eq 'POST') { $request.ContentLength = 0 }
    if ($ForeignOrigin) { $request.Headers['Origin'] = 'https://example.invalid' }
    if ($WrongHost) { $request.Host = 'example.invalid' }
    try { $response = $request.GetResponse() }
    catch [Net.WebException] {
        $response = $_.Exception.Response
        if ($null -eq $response) { throw }
    }
    try {
        if ([int]$response.StatusCode -ne $Status -or $response.Headers['Cache-Control'] -notmatch 'no-store' -or
            $response.Headers['Access-Control-Allow-Origin']) { throw 'Bad response' }
        $reader = New-Object IO.StreamReader($response.GetResponseStream(), [Text.Encoding]::UTF8)
        try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
        if ($Status -eq 200 -and $text.Length -eq 0) { throw 'Missing content' }
        if ($Status -ne 200 -and $text.Length -ne 0) { throw 'Unexpected content' }
        return $text
    } finally { $response.Dispose() }
}

$child = $null
try {
    $stage = 'executable'
    $binary = (Get-Item -LiteralPath $ExePath).FullName
    $stage = 'single sample'
    $child = Start-RouteLensTest '--sample'
    Assert-RouteLensSample ((Read-RouteLensLine $child) | ConvertFrom-Json)
    if (-not $child.WaitForExit(5000) -or $child.ExitCode -ne 0) { throw 'Sample exit' }
    $child.Dispose()
    $child = $null

    $stage = 'local startup'
    $child = Start-RouteLensTest '--headless 60'
    $address = Read-RouteLensLine $child
    if ($address -cnotmatch '^http://127\.0\.0\.1:[0-9]{1,5}/[a-f0-9]{48}/$') { throw 'Unexpected address' }
    $root = [Uri]$address
    $stage = 'assets'
    foreach ($route in @('', 'index.html', 'app.js', 'style.css', 'icon.svg')) {
        $null = Invoke-RouteLensCheck $route
    }
    $stage = 'history'
    $history = (Invoke-RouteLensCheck 'api/history' | ConvertFrom-Json).samples
    Assert-RouteLensSample $history[-1]
    $stamp = $history[-1].time
    $empty = Invoke-RouteLensCheck 'api/history?after=9223372036854775807' | ConvertFrom-Json
    if ($empty.samples.Count -ne 0) { throw 'Expected empty result' }
    $stage = 'incremental history'
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 300
        $delta = (Invoke-RouteLensCheck "api/history?after=$stamp" | ConvertFrom-Json).samples
    } while ($delta.Count -eq 0 -and $timer.ElapsedMilliseconds -lt 5000)
    if ($delta.Count -eq 0) { throw 'No update' }
    foreach ($sample in $delta) {
        Assert-RouteLensSample $sample
        if ($sample.time -le $stamp) { throw 'Stale data' }
        $stamp = $sample.time
    }

    $stage = 'access checks'
    foreach ($route in @('/', '/api/history', 'missing', 'api/history?after=bad')) {
        $null = Invoke-RouteLensCheck $route 404
    }
    $null = Invoke-RouteLensCheck 'api/history' 404 'POST'
    $null = Invoke-RouteLensCheck 'api/history' 404 'OPTIONS'
    $null = Invoke-RouteLensCheck 'api/history' 404 -ForeignOrigin
    $null = Invoke-RouteLensCheck 'api/history' 404 -WrongHost
} catch {
    # Suppress raw exceptions which can include local URLs or telemetry.
    throw "RouteLens host test failed during $stage."
} finally {
    if ($null -ne $child) {
        try {
            if (-not $child.HasExited) {
                $child.Kill()
                if (-not $child.WaitForExit(5000)) { throw 'Timeout' }
            }
        } catch { throw 'RouteLens test instance cleanup failed.' }
        finally { $child.Dispose() }
    }
}
Write-Output 'RouteLens host tests passed.'
