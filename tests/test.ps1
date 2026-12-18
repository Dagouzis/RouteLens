# Windows PowerShell 5.1 or PowerShell 7. No downloads or live telemetry.
$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) {
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
$collector = Join-Path (Split-Path -Parent $PSScriptRoot) 'Collector.cs'
$tests = Join-Path $PSScriptRoot 'CollectorTests.cs'
$temp = [System.IO.Path]::GetTempPath()
$testDir = Join-Path $temp ('RouteLensTests-' + [Guid]::NewGuid().ToString('N'))
$binary = Join-Path $testDir 'CollectorTests.exe'
New-Item -ItemType Directory -Path $testDir | Out-Null
try {
    & $compiler /nologo /codepage:65001 /optimize+ /r:System.Web.Extensions.dll "/out:$binary" $collector $tests
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile the collector tests.' }
    & $binary
    if ($LASTEXITCODE -ne 0) { throw 'Collector tests failed.' }
}
finally {
    # Remove only the generated executable and its empty directory.
    [System.IO.File]::Delete($binary)
    [System.IO.Directory]::Delete($testDir, $false)
}
