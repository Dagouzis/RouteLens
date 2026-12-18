param([string]$Output = (Join-Path $PSScriptRoot 'RouteLens.exe'))
$ErrorActionPreference = 'Stop'
$Output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Output)
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler)) { $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
Push-Location -LiteralPath $PSScriptRoot
try {
  & $compiler /nologo /target:winexe /optimize+ /codepage:65001 /r:System.Web.Extensions.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll /resource:index.html,index.html /resource:style.css,style.css /resource:app.js,app.js /resource:icon.svg,icon.svg /win32icon:icon.ico "/out:$Output" Host.cs Collector.cs
  if ($LASTEXITCODE -ne 0) { throw 'Compilation failed' }
  Write-Host "Built $Output"
} finally { Pop-Location }
