#Requires -Version 5.1
# Windows PowerShell reads scripts without a BOM using the local code page.
# Keep this file ASCII, including when executed via irm ... | iex.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $forward = @($args)
    $nodeVersion = '24.17.0'
    $checksums = @{
        x64   = 'f2aa33b35b75aca5f3f7b85675a6f6423201053e9381911e64961f3bda2528ab'
        arm64 = '4957712f67fce55779cc794d9b4df9e0e802a18c841ad5a4e42f17be490e634d'
    }

    function Get-SetupOption([string]$Flag, [string]$Default) {
        $value = $Default
        for ($i = 0; $i -lt $forward.Count; $i++) {
            $item = [string]$forward[$i]
            if ($item -eq '--') { break }
            if ($item -eq $Flag) {
                $value = $forward[$i + 1]
            } elseif ($item.StartsWith("$Flag=")) {
                $value = $item.Substring($Flag.Length + 1)
            } else {
                continue
            }
            if ([string]::IsNullOrWhiteSpace($value) -or $value.StartsWith('-')) {
                throw "Missing value for $Flag"
            }
        }
        return $value
    }

    if ($forward -contains '--help' -or $forward -contains '-h') {
        Write-Output 'install.ps1 [--hub URL --pair CODE] [--name NAME] [--registry URL] [--node-mirror URL] [--cli-version VERSION] [--upgrade] [--install-only] [--no-open] [--json]'
        return
    }
    if ((Get-SetupOption '--pair' '') -and !(Get-SetupOption '--hub' '')) {
        throw '--pair requires --hub'
    }
    $registry = Get-SetupOption '--registry' $env:PIER_NPM_REGISTRY
    if (!$registry) { $registry = 'https://registry.npmjs.org' }
    $mirror = Get-SetupOption '--node-mirror' $env:PIER_NODE_MIRROR
    if (!$mirror) { $mirror = 'https://nodejs.org/dist' }
    $version = Get-SetupOption '--cli-version' $env:PIER_CLI_VERSION
    if (!$version) { $version = 'latest' }
    $arch = $env:PROCESSOR_ARCHITEW6432
    if (!$arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
    if ($arch -eq 'AMD64') { $arch = 'x64' }
    elseif ($arch -eq 'ARM64') { $arch = 'arm64' }
    else { throw "Unsupported Windows architecture: $arch. Use x64 or arm64." }

    $root = $env:PIER_INSTALL_DIR
    if (!$root) { $root = Join-Path $env:LOCALAPPDATA 'ai-pier' }
    if (![IO.Path]::IsPathRooted($root) -or $root.Contains(';')) {
        throw 'Use an absolute installation directory without semicolons.'
    }
    $root = [IO.Path]::GetFullPath($root)
    $portable = Join-Path $root 'node'
    $bin = Join-Path $root 'bin'
    $utf8 = New-Object Text.UTF8Encoding($false)

    function Get-Sha256Hex([string]$Path) {
        # Pure .NET SHA-256 works even when PSModulePath lacks WindowsPowerShell utility modules.
        $sha = [System.Security.Cryptography.SHA256]::Create()
        $stream = [System.IO.File]::OpenRead($Path)
        try {
            return ([System.BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
        } finally {
            $stream.Dispose()
            $sha.Dispose()
        }
    }

    function Expand-ZipArchive([string]$ZipPath, [string]$Destination) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $Destination)
    }

    function Test-NodeRuntime([string]$File) {
        if (!$File -or !(Test-Path -LiteralPath $File -PathType Leaf)) { return $false }
        $dir = Split-Path -Parent $File
        if (!(Test-Path -LiteralPath (Join-Path $dir 'npm.cmd') -PathType Leaf)) { return $false }
        if (!(Test-Path -LiteralPath (Join-Path $dir 'node_modules\npm\bin\npm-cli.js'))) { return $false }
        & $File --no-warnings -e "const [major,minor]=process.versions.node.split('.').map(Number); if(major<24) process.exit(1); if(major===24) { if(minor<12) process.exit(1); } if(process.arch!=='$arch') process.exit(1); require('node:sqlite')" 2>$null
        return ($LASTEXITCODE -eq 0)
    }

    function Get-PierNode {
        $node = $env:PIER_SETUP_NODE
        if (!$node) {
            $found = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($found) { $node = $found.Source }
        }
        if (Test-NodeRuntime $node) { return $node }
        $node = Join-Path $portable 'node.exe'
        if (Test-NodeRuntime $node) { return $node }
        if (Test-Path -LiteralPath $portable) { throw "Invalid private Node installation: $portable" }
        if (([uri]$mirror).Scheme -ne 'https') { throw 'The Node mirror must use HTTPS.' }
        $asset = "node-v$nodeVersion-win-$arch"
        $url = $mirror.TrimEnd('/') + "/v$nodeVersion"
        $archive = Join-Path $stage "$asset.zip"
        $sums = Join-Path $stage 'SHASUMS256.txt'
        [Console]::Error.WriteLine("Downloading private Node.js $nodeVersion for Windows $arch...")
        $tls = [Net.ServicePointManager]::SecurityProtocol
        try {
            [Net.ServicePointManager]::SecurityProtocol = $tls -bor [Net.SecurityProtocolType]::Tls12
            Invoke-WebRequest -UseBasicParsing -Uri "$url/SHASUMS256.txt" -OutFile $sums -TimeoutSec 60
            $expected = $checksums[$arch]
            $pattern = '^' + $expected + '\s+\*?' + [regex]::Escape("$asset.zip") + '$'
            $matched = $false
            foreach ($line in [IO.File]::ReadAllLines($sums)) {
                if ($line -match $pattern) { $matched = $true; break }
            }
            if (!$matched) {
                throw 'Unexpected Node.js release checksum.'
            }
            Invoke-WebRequest -UseBasicParsing -Uri "$url/$asset.zip" -OutFile $archive -TimeoutSec 300
        } finally {
            [Net.ServicePointManager]::SecurityProtocol = $tls
        }
        if ((Get-Sha256Hex $archive) -ne $expected) {
            throw 'Node.js SHA-256 verification failed.'
        }
        Expand-ZipArchive $archive $stage
        $unpacked = Join-Path $stage $asset
        if (!(Test-NodeRuntime (Join-Path $unpacked 'node.exe'))) { throw 'Invalid portable Node.js.' }
        [IO.Directory]::Move($unpacked, $portable)
        return $node
    }

    function Add-PierPath([string]$PathValue) {
        foreach ($entry in ($PathValue -split ';')) {
            if ([Environment]::ExpandEnvironmentVariables($entry.Trim().Trim('"')).TrimEnd('\') -eq $bin) {
                return $PathValue
            }
        }
        if (!$PathValue) { return $bin }
        return $PathValue.TrimEnd(';') + ';' + $bin
    }

    function Set-PierUserPath {
        # Preserve expandable entries, registry type and ordering. Never use setx
        # or persist the merged machine/process PATH into the user profile.
        $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
        try {
            $old = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $next = Add-PierPath $old
            if ($next -eq $old) { return }
            $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
            if ($null -ne $old) { $kind = $key.GetValueKind('Path') }
            $key.SetValue('Path', $next, $kind)
        } finally {
            $key.Dispose()
        }
        if (!('Pier.EnvironmentChange' -as [type])) {
            Add-Type -Namespace Pier -Name EnvironmentChange -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr hwnd, uint msg, System.UIntPtr wParam, string lParam, uint flags, uint timeout, out System.UIntPtr result);
'@
        }
        $result = [UIntPtr]::Zero
        [void][Pier.EnvironmentChange]::SendMessageTimeout([IntPtr]65535, 26, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
    }

    function Install-PierCli {
        $source = $env:PIER_CLI_PACKAGE
        if (!$source -and $PSScriptRoot) {
            $archive = Get-ChildItem -LiteralPath $PSScriptRoot -Filter 'ai-pier-cli-*.tgz' -File | Select-Object -First 1
            if ($archive) { $source = $archive.FullName }
        }
        if ($source) {
            $source = (Get-Item -LiteralPath $source).FullName
        } else {
            $source = "@ai-pier/cli@$version"
        }
        $build = Join-Path $stage 'cli'
        [void][IO.Directory]::CreateDirectory($build)
        [IO.File]::WriteAllText((Join-Path $build 'package.json'), '{"private":true}', $utf8)
        # Execute the JS behind npm.cmd directly for arbitrary paths and registry URLs.
        $npmCli = Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js'
        & $nodeBin $npmCli install --prefix $build --cache (Join-Path $root 'cache') --registry $registry --package-lock=true --omit=dev --no-audit --no-fund --no-progress --loglevel=error -- $source
        if ($LASTEXITCODE -ne 0) { throw 'AI Pier CLI installation failed.' }
        $entry = 'node_modules\@ai-pier\cli\apps\daemon\src\cli.js'
        if (!(Test-Path -LiteralPath (Join-Path $build $entry) -PathType Leaf)) {
            throw 'Missing AI Pier CLI entry point.'
        }
        # Keep running daemons on their immutable release until connect --restart.
        $digest = Get-Sha256Hex (Join-Path $build 'package-lock.json')
        $releaseName = 'pier-' + $digest.Substring(0, 24)
        $release = Join-Path $root $releaseName
        $cliBin = Join-Path $release $entry
        if (!(Test-Path -LiteralPath $cliBin -PathType Leaf)) { [IO.Directory]::Move($build, $release) }

        [void][IO.Directory]::CreateDirectory($bin)
        $shim = Join-Path $bin 'pier.cmd'
        $nodePath = $nodeBin.Replace('%', '%%')
        $pathLine = $null
        if ($nodeDir -eq $portable) {
            $nodePath = '%~dp0..\node\node.exe'
            $pathLine = 'set "PATH=%~dp0..\node;%PATH%"'
        }
        $command = '"{0}" "%~dp0..\{1}\{2}" %*' -f $nodePath, $releaseName, $entry
        $lines = @('@echo off', 'rem ai-pier-managed-shim', 'setlocal DisableDelayedExpansion')
        if ($pathLine) { $lines += $pathLine }
        $lines += @($command, 'exit /b %errorlevel%')
        $temp = Join-Path $stage 'pier.cmd'
        [IO.File]::WriteAllLines($temp, $lines, $utf8)
        if ([IO.File]::Exists($shim)) { [IO.File]::Replace($temp, $shim, (Join-Path $stage 'old.cmd')) }
        else { [IO.File]::Move($temp, $shim) }
        Set-PierUserPath
        if ($env:PIER_SETUP_META_FILE) {
            $meta = @{ nodeBin = $nodeBin; cliBin = $cliBin; installRoot = $root; releaseDir = $release }
            [IO.File]::WriteAllText($env:PIER_SETUP_META_FILE, ($meta | ConvertTo-Json -Compress), $utf8)
        }
    }

    $stage = Join-Path $root ('.setup-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($stage)
    $originalPath = $env:Path
    $originalRegistry = $env:npm_config_registry
    try {
        $nodeBin = Get-PierNode
        $nodeDir = Split-Path -Parent $nodeBin
        $env:Path = $nodeDir + ';' + $originalPath
        if ($forward -contains '--install-only') {
            Install-PierCli
        } else {
            # A downloaded script and the npm entry point share the same planner.
            # Never put pairing codes or invitations on an npm command line.
            $setup = $null
            if ($PSScriptRoot) { $setup = Join-Path $PSScriptRoot 'bin\pier-setup.mjs' }
            if (!$setup -or !(Test-Path -LiteralPath $setup -PathType Leaf)) {
                $env:npm_config_registry = $registry
                [IO.File]::WriteAllText((Join-Path $stage 'package.json'), '{"private":true}', $utf8)
                Push-Location -LiteralPath $stage
                try {
                    & (Join-Path $nodeDir 'npm.cmd') install --prefix . --no-fund --no-audit --ignore-scripts --silent '@ai-pier/setup@latest'
                    if ($LASTEXITCODE -ne 0) { throw 'Could not download @ai-pier/setup.' }
                } finally {
                    Pop-Location
                }
                $setup = Join-Path $stage 'node_modules\@ai-pier\setup\bin\pier-setup.mjs'
            }
            & $nodeBin $setup @forward
            if ($LASTEXITCODE -ne 0) { throw "AI Pier setup failed (exit $LASTEXITCODE)." }
        }
        if (Test-Path -LiteralPath (Join-Path $bin 'pier.cmd')) { $originalPath = Add-PierPath $originalPath }
    } finally {
        $env:Path = $originalPath
        $env:npm_config_registry = $originalRegistry
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
} @args
