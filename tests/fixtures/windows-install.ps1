#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
$options = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
$saved = $key.GetValue('Path', $null, $options)
if ($null -ne $saved) { $kind = $key.GetValueKind('Path') }
try {
    $node = (Get-Command node.exe).Source
    $bin = Join-Path $env:LOCALAPPDATA 'ai-pier\bin'
    $shim = Join-Path $bin 'pier.cmd'
    foreach ($round in 1, 2) {
        & .\packages\setup\install.ps1 --hub https://hub.example.com --pair CODE --name 'Office PC' --upgrade --json
        $calls = Get-Content -LiteralPath $env:REPORT -Raw -Encoding UTF8 | ConvertFrom-Json
        if (($calls -join '|') -ne "$node|connect|--hub|https://hub.example.com|--pair|CODE|--name|Office PC|--restart") {
            throw "Incorrect connect arguments: $calls"
        }
        $path = $key.GetValue('Path', $null, $options)
        if (@(($path -split ';') -eq $bin).Count -ne 1) {
            throw "Expected one user PATH entry for '$bin', got '$path'"
        }
        if ($saved -and !$path.StartsWith($saved.TrimEnd(';'))) { throw 'User PATH was overwritten' }
        & $shim --version
        if ($LASTEXITCODE -ne 0) { throw 'pier.cmd failed' }
        $calls = Get-Content -LiteralPath $env:REPORT -Raw -Encoding UTF8 | ConvertFrom-Json
        if (($calls -join '|') -ne "$node|--version") { throw 'pier.cmd used the wrong runtime' }
    }
} finally {
    if ($null -ne $saved) { $key.SetValue('Path', $saved, $kind) }
    else { $key.DeleteValue('Path', $false) }
    $key.Dispose()
}
