[CmdletBinding()]
param([switch]$Json)
$ErrorActionPreference = 'Stop'
$Root = [IO.Path]::GetFullPath((Split-Path $PSScriptRoot -Parent))
$Node = Join-Path $Root 'bin\node.exe'
$ServerFile = Join-Path $Root 'server.js'

function Get-Sha256($Path) {
    # 流式读：node.exe 有几十 MB，一次性 ReadAllBytes 会额外吃掉同样多的内存
    $h = [Security.Cryptography.SHA256]::Create()
    $stream = $null
    try {
        $stream = [IO.File]::OpenRead($Path)
        $buffer = New-Object byte[] 1048576
        while (($read = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) { $h.TransformBlock($buffer, 0, $read, $null, 0) | Out-Null }
        $h.TransformFinalBlock([byte[]]::new(0), 0, 0) | Out-Null
        return ([BitConverter]::ToString($h.Hash)).Replace('-', '').ToLowerInvariant()
    } catch {
        return ''
    } finally {
        if ($stream) { $stream.Dispose() }
        $h.Dispose()
    }
}

# 宿主可能用「模块内 bin\node.exe 的副本」启动（项目外的同一份二进制，浏览器类解析器需要），
# 因此这里按 dependencies.windows.json 里的哈希认进程，不按路径认：换个位置仍然是我们那颗
# node，换成别的东西照样拒绝。
$NodeSha = ''
try {
    $deps = Get-Content -LiteralPath (Join-Path $Root 'dependencies.windows.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $NodeSha = ([string]$deps.node.executableSha256).ToLowerInvariant()
} catch { $NodeSha = '' }
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $identity = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Root.ToLowerInvariant())))).Replace('-', '').ToLowerInvariant().Substring(0, 12)
} finally { $sha.Dispose() }

function Write-Result($Result) {
    if ($Json) { $Result | ConvertTo-Json -Compress }
    elseif ($Result.ok) { Write-Host $Result.message -ForegroundColor Green }
    else { Write-Host $Result.error -ForegroundColor Red }
}

try {
    foreach ($port in 3210..3219) {
        try { $config = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/config" -TimeoutSec 1 } catch { continue }
        if ($config.app -ne 'shinewood-video-downloader' -or $config.instance -ne $identity) { continue }
        $jobs = @(Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/jobs" -TimeoutSec 3)
        if (@($jobs | Where-Object { $_.status -eq 'running' }).Count) {
            throw '仍有下载任务正在运行，请等待完成后再停止。'
        }
        $ownProcess = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$config.pid)
        # 宿主（SelfServer）是以 `node.exe server.js` + cwd 模块目录的方式启动的，
        # 命令行里只有相对路径且不带引号，所以除绝对路径外也要接受裸 server.js。
        $cmd = if ($ownProcess) { [string]$ownProcess.CommandLine } else { '' }
        $cmdOk = $cmd.Contains($ServerFile) -or ($cmd -match '(?i)(^|[\s"])(server\.js)("|\s|$)')
        $image = if ($ownProcess) { [string]$ownProcess.ExecutablePath } else { '' }
        $imageOk = $false
        if ($image) {
            if ($Node -and $image -eq $Node) { $imageOk = $true }
            elseif ($NodeSha) { $imageOk = ((Get-Sha256 $image) -eq $NodeSha) }
        }
        if (-not $ownProcess -or -not $imageOk -or -not $cmdOk) {
            throw '进程与本目录不匹配，已拒绝停止。'
        }
        Stop-Process -Id $ownProcess.ProcessId -ErrorAction Stop
        Write-Result @{ ok = $true; stopped = $true; message = '本目录的视频下载器已停止，可以关闭浏览器页面。' }
        return
    }
    Write-Result @{ ok = $true; stopped = $false; message = '本目录的视频下载器当前没有运行。' }
} catch {
    Write-Result @{ ok = $false; error = $_.Exception.Message }
    exit 1
}
