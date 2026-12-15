# 一键发布：先判断改动能否热更新；整包的版本号取 CHANGELOG.md 最上面的小节，说明见 docs/UPDATE.md
param([switch]$SkipTests)

$ErrorActionPreference = "Stop"
$desktop = Split-Path -Parent $PSScriptRoot
$repo = Split-Path -Parent $desktop
$utf8 = [Text.UTF8Encoding]::new($false)
$liveManifest = "https://cloudfile.nonoka.online/desktop-updates/latest.json"
$liveHot = "https://cloudfile.nonoka.online/desktop-updates/hot.json"

function Invoke-Checked {
    param([string]$Name, [scriptblock]$Command)
    Write-Host "`n==> $Name" -ForegroundColor Cyan
    & $Command
    if ($LASTEXITCODE -ne 0) { throw "$Name 失败" }
}

function Set-VersionInFile {
    param([string]$RelativePath, [string]$Pattern, [int]$ExpectedMatches = 1)
    $path = Join-Path $repo $RelativePath
    $text = [IO.File]::ReadAllText($path)
    $count = [regex]::Matches($text, $Pattern).Count
    if ($count -ne $ExpectedMatches) { throw "$RelativePath 里有 $count 处版本号，应为 $ExpectedMatches 处" }
    [IO.File]::WriteAllText($path, [regex]::Replace($text, $Pattern, "`${1}$version`${2}"), $utf8)
}

function Get-ActiveRun {
    param([string]$Commit, [int]$Attempts, [string]$Workflow = "release.yml")
    for ($i = 0; $i -lt $Attempts; $i++) {
        $json = gh run list --workflow $Workflow --commit $Commit --json "databaseId,status"
        if ($LASTEXITCODE -ne 0) { throw "查询 GitHub Actions 失败" }
        $runs = $json | ConvertFrom-Json
        $active = $runs | Where-Object { $_.status -ne "completed" } | Select-Object -First 1
        if ($active) { return $active.databaseId }
        Start-Sleep -Seconds 5
    }
}

function Get-Count {
    param($Items)
    @($Items | Where-Object { $_ }).Count
}

function Assert-CleanMain {
    if ((git branch --show-current) -ne "main") { throw "请先切到 main 分支" }
    $dirty = @(git status --porcelain | Where-Object { $_ -notmatch '^.. CHANGELOG\.md$' })
    if ($dirty) { throw "还有没提交的改动，请先处理：`n$($dirty -join "`n")" }
    git fetch --quiet origin main
    if ($LASTEXITCODE -ne 0) { throw "git fetch 失败" }
    git merge-base --is-ancestor origin/main HEAD
    if ($LASTEXITCODE -ne 0) { throw "本地 main 落后于远端，请先 git pull" }
}

function Read-Platforms {
    param([string]$Prompt)
    do {
        $answer = (Read-Host $Prompt).Trim()
    } until ($answer -in "", "1", "2")
    switch ($answer) { "1" { "windows" } "2" { "darwin" } default { "windows", "darwin" } }
}

function Get-LiveHot {
    try { Invoke-RestMethod $liveHot -Headers @{ "Cache-Control" = "no-cache" } } catch { $null }
}

# 热更新：只发前端和 Python，启动后下载、再下一次启动才生效（多数用户是下下次）。不看 CHANGELOG
function Publish-Hotfix {
    param([string]$Base, [bool]$AllowSoft, [bool]$PythonChanged)
    Assert-CleanMain

    # 补丁号：线上的加一；HEAD 上已有没发布完的补丁就沿用它的号
    $live = Get-LiveHot
    $published = if ($live -and $live.base -eq $Base) { [int]$live.patch } else { 0 }
    $pending = @(git tag --points-at HEAD -l "hotfix/$Base-*" | ForEach-Object { [int]($_ -replace "^hotfix/$([regex]::Escape($Base))-", "") } | Where-Object { $_ -gt $published } | Sort-Object)
    $patch = if ($pending) { $pending[-1] } else { $published + 1 }
    $tag = "hotfix/$Base-$patch"
    Write-Host "`n发布热更新：$Base 热修复 $patch" -ForegroundColor Green
    $platforms = Read-Platforms "`n热更新发哪些平台？[回车] 全平台  [1] 仅 Windows  [2] 仅 macOS"

    if (-not (Test-Path "scripts/node_modules")) {
        Invoke-Checked "安装发布脚本依赖" { npm.cmd --prefix scripts ci }
    }
    if (-not $SkipTests) {
        Invoke-Checked "前端类型检查" { npm.cmd --prefix frontend run typecheck }
        Invoke-Checked "前端测试" { npm.cmd --prefix frontend test }
        Invoke-Checked "发布脚本测试" { node --test scripts/release-scope.test.mjs scripts/publish-hotfix.test.mjs scripts/winget-manifest.test.mjs }
        if ($PythonChanged) {
            Push-Location $repo
            try {
                Invoke-Checked "Python 测试" { python -m pytest -q tests/test_vendor_contract.py tests/test_finesub_quality_lock.py tests/test_provision.py }
            } finally {
                Pop-Location
            }
        }
    }

    if (-not (git tag -l $tag)) {
        Invoke-Checked "打标签 $tag" { git tag $tag }
    }
    Invoke-Checked "推送 main 和标签" { git push origin main "refs/tags/$tag" }

    Write-Host "`n==> 等待 GitHub Actions 打包补丁（约 5 分钟）" -ForegroundColor Cyan
    $commit = git rev-parse HEAD
    $allow = if ($AllowSoft) { "true" } else { "false" }
    Invoke-Checked "启动打包" { gh workflow run hotfix.yml --ref $tag -f "base=$Base" -f "patch=$patch" -f "allow_soft=$allow" }
    $run = Get-ActiveRun $commit 12 "hotfix.yml"
    if (-not $run) { throw "没有找到打包任务，请到 GitHub Actions 页面查看" }
    Invoke-Checked "打包补丁" { gh run watch $run --exit-status --interval 10 }

    $output = Join-Path $desktop "bin/hotfix/$Base-$patch"
    if (Test-Path -LiteralPath $output) { Remove-Item -LiteralPath $output -Recurse -Force }
    New-Item -ItemType Directory -Path $output | Out-Null
    Invoke-Checked "下载补丁" { gh run download $run --dir $output --pattern "hotfix-*" } | Out-Host
    foreach ($platform in $platforms) {
        $name = "nonoka-hot-$Base-$patch-$platform.zip"
        $file = Get-ChildItem -LiteralPath $output -Recurse -Filter $name | Select-Object -First 1
        if (-not $file) { throw "打包产物里没有 $name" }
        Move-Item -LiteralPath $file.FullName -Destination (Join-Path $output $name)
    }
    Get-ChildItem -LiteralPath $output -Directory | Remove-Item -Recurse -Force

    Invoke-Checked "上传热更新" { node scripts/publish-hotfix.mjs --dir $output --base $Base --patch $patch }

    # 确认用户实际能拿到的清单
    $live = Get-LiveHot
    $missing = @($platforms | Where-Object { @($live.artifacts.platform) -notcontains $_ })
    if (-not $live -or $live.base -ne $Base -or [int]$live.patch -ne $patch -or $missing) { throw "已上传，但线上清单还不是这次的内容：$liveHot" }
    Write-Host "`n$Base 热修复 $patch 发布完成，用户下下次启动生效" -ForegroundColor Green
}

Push-Location $desktop
try {
    if (-not (Test-Path ".env.release")) { throw "缺少 desktop/.env.release，配置方法见 docs/UPDATE.md" }

    # 判断自上次正式发版以来的改动能不能热更新
    $base = [regex]::Match([IO.File]::ReadAllText((Join-Path $desktop "internal/selfupdate/service.go")), '(?m)^const Version = "([^"]+)"').Groups[1].Value
    git fetch --quiet --tags origin
    if ($LASTEXITCODE -ne 0) { throw "git fetch 失败" }
    if (-not (Test-Path "scripts/node_modules")) {
        Invoke-Checked "安装发布脚本依赖" { npm.cmd --prefix scripts ci }
    }
    $mode = "full"
    $allowSoft = $false
    # 没有标签说明版本号已提交、上次整包没发完（比如推送失败），直接接着整包发
    $scope = [pscustomobject]@{ hard = @(); soft = @(); hot = @() }
    if (git tag -l "v$base") {
        $scopeJson = node scripts/release-scope.mjs --base "v$base"
        if ($LASTEXITCODE -ne 0) { throw "判断改动范围失败" }
        $scope = ($scopeJson -join "`n") | ConvertFrom-Json
    } else {
        Write-Host "`nv$base 的版本号已提交但还没发布，继续整包发布" -ForegroundColor Yellow
    }
    if (Get-Count $scope.hard) {
        Write-Host "`n这些改动只能整包更新：" -ForegroundColor Yellow
        $scope.hard | ForEach-Object { Write-Host "  $_" }
    } elseif (Get-Count $scope.soft) {
        Write-Host "`n这些文件没法自动判断能否热更新：" -ForegroundColor Yellow
        $scope.soft | ForEach-Object { Write-Host "  $_" }
        do {
            $answer = (Read-Host "`n[回车] 整包更新  [h] 仍然热更新").Trim().ToLowerInvariant()
        } until ($answer -in "", "h")
        if ($answer -eq "h") { $mode = "hot"; $allowSoft = $true }
    } elseif (Get-Count $scope.hot) {
        Write-Host "`n自 v$base 以来的改动可以热更新：" -ForegroundColor Green
        $scope.hot | ForEach-Object { Write-Host "  $_" }
        do {
            $answer = (Read-Host "`n[回车] 热更新  [f] 整包更新").Trim().ToLowerInvariant()
        } until ($answer -in "", "f")
        if ($answer -eq "") { $mode = "hot" }
    }
    if ($mode -eq "hot") {
        $pythonChanged = [bool](@($scope.hot) | Where-Object { $_ -notmatch '^desktop/frontend/' })
        Publish-Hotfix $base $allowSoft $pythonChanged
        return
    }

    # 版本号和更新说明
    $changelog = [IO.File]::ReadAllText((Join-Path $repo "CHANGELOG.md"))
    $section = [regex]::Match($changelog, '(?ms)^##[ \t]+([^\r\n]*?)[ \t]*\r?$(.*?)(?=^##[ \t]|\z)')
    $version = $section.Groups[1].Value -replace '^v', ''
    $notes = $section.Groups[2].Value.Trim()
    if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "CHANGELOG.md 最上面的标题不是版本号：$version" }
    if (-not $notes) { throw "CHANGELOG.md 的 $version 小节是空的" }

    # 缺什么先报，别等编译完才发现
    $tags = gh release list --limit 100 --exclude-drafts --json tagName --jq ".[].tagName"
    if ($LASTEXITCODE -ne 0) { throw "读取 GitHub Releases 失败，请先运行 gh auth login" }
    $released = @($tags) -contains "v$version"

    Write-Host "`n发布 v$version" -ForegroundColor Green
    Write-Host $notes
    if ($released) {
        Write-Host "`nv$version 已在 GitHub 发布过，这次只重发应用内更新，新代码不会进去。" -ForegroundColor Yellow
    } else {
        Assert-CleanMain
        Write-Host "`n会推送 main 上的 $(git rev-list --count origin/main..HEAD) 个本地提交，外加版本号提交。"
    }

    # 两个选项，直接回车就是默认值
    $platforms = Read-Platforms "`n应用内更新发哪些平台？[回车] 全平台  [1] 仅 Windows  [2] 仅 macOS"

    do {
        $answer = (Read-Host "强制更新？[回车] 不强制  [y] 所有旧版本  [x.y.z] 低于该版本的").Trim()
        $minVersion = if ($answer -eq "y") { $version } elseif ($answer -eq "n") { "" } else { $answer }
        # 高于本次版本的话，更新完仍会被要求强制更新
        $valid = -not $minVersion -or ($minVersion -match '^\d+\.\d+\.\d+$' -and [version]$minVersion -le [version]$version)
        if (-not $valid) { Write-Host "请填不高于 $version 的版本号" -ForegroundColor Yellow }
    } until ($valid)

    if (-not $released) {
        if (-not $SkipTests) {
            Invoke-Checked "Go 测试" { go test ./... }
            Invoke-Checked "前端类型检查" { npm.cmd --prefix frontend run typecheck }
            Invoke-Checked "前端测试" { npm.cmd --prefix frontend test }
            Invoke-Checked "发布脚本测试" { node --test scripts/publish-update.test.mjs scripts/publish-hotfix.test.mjs scripts/release-scope.test.mjs scripts/winget-manifest.test.mjs }
        }

        $jsonVersion = '(?m)^(  "version": ")[^"]+(")'
        $plistVersion = '(<key>CFBundle(?:ShortVersionString|Version)</key>\s*<string>)[^<]+(</string>)'
        Set-VersionInFile "desktop/frontend/package.json" $jsonVersion
        Set-VersionInFile "desktop/frontend/package-lock.json" $jsonVersion
        Set-VersionInFile "desktop/frontend/package-lock.json" '("":\s*\{\s*"name":\s*"[^"]+",\s*"version":\s*")[^"]+(")'
        Set-VersionInFile "desktop/internal/selfupdate/service.go" '(?m)^(const Version = ")[^"]+(")'
        Set-VersionInFile "desktop/build/config.yml" '(?m)^(  version: ")[^"]+(")'
        Set-VersionInFile "desktop/build/windows/info.json" '("(?:file_version|product_version|FileVersion|ProductVersion)"\s*:\s*")[^"]+(")' 4
        Set-VersionInFile "desktop/build/windows/wails.exe.manifest" '(<assemblyIdentity\s+type="win32"\s+name="app\.nonoka\.desktop"\s+version=")[^"]+(")'
        Set-VersionInFile "desktop/build/darwin/Info.plist" $plistVersion 2
        Set-VersionInFile "desktop/build/darwin/Info.dev.plist" $plistVersion 2
        Set-VersionInFile "pyproject.toml" '(?m)^(version\s*=\s*")[^"]+(")'

        # 只提交发布相关的文件；重跑时没有变化就跳过
        $files = @("CHANGELOG.md", "pyproject.toml") + @(
            "frontend/package.json", "frontend/package-lock.json", "internal/selfupdate/service.go", "build/config.yml",
            "build/windows/info.json", "build/windows/wails.exe.manifest", "build/darwin/Info.plist", "build/darwin/Info.dev.plist"
        ).ForEach({ "desktop/$_" })
        if (git -C $repo status --porcelain -- $files) {
            Invoke-Checked "提交版本号" { git -C $repo commit -m "release v$version" -- $files }
        }
        Invoke-Checked "推送 main" { git push origin main }

        # 推送会自动触发编译；重跑时没有新的触发，就手动启动一次
        Write-Host "`n==> 等待 GitHub Actions 编译（约 5 分钟）" -ForegroundColor Cyan
        $commit = git rev-parse HEAD
        $run = Get-ActiveRun $commit 6
        if (-not $run) {
            Invoke-Checked "手动启动编译" { gh workflow run release.yml --ref main }
            $run = Get-ActiveRun $commit 12
        }
        if (-not $run) { throw "没有找到编译任务，请到 GitHub Actions 页面查看" }
        Invoke-Checked "编译并发布 GitHub Release" { gh run watch $run --exit-status --interval 10 }
    }

    # 应用内更新和 GitHub Release 用同一份产物
    $output = Join-Path $desktop "bin/update/$version"
    if (Test-Path -LiteralPath $output) { Remove-Item -LiteralPath $output -Recurse -Force }
    New-Item -ItemType Directory -Path $output | Out-Null
    $artifacts = foreach ($platform in $platforms) {
        $asset, $name, $extension = if ($platform -eq "windows") {
            "Nonoka-Sub-X-$version-windows-amd64.exe", "Nonoka-Sub-X-$version-windows-amd64", ".exe"
        } else {
            "Nonoka-Sub-X-$version-macOS.zip", "Nonoka-Sub-X-$version-darwin-universal", ".zip"
        }
        Invoke-Checked "下载 $asset" { gh release download "v$version" --pattern $asset --dir $output } | Out-Host
        # 安装包在 CDN 上缓存一年，文件名带哈希，重新编译后不会撞上旧缓存
        $downloaded = Join-Path $output $asset
        $hash = (Get-FileHash -LiteralPath $downloaded -Algorithm SHA256).Hash.Substring(0, 4).ToLowerInvariant()
        $artifact = Join-Path $output "$name-$hash$extension"
        Move-Item -LiteralPath $downloaded -Destination $artifact
        $artifact
    }

    $manifest = Join-Path $output "latest.json"
    $notesFile = [IO.Path]::GetTempFileName()
    try {
        [IO.File]::WriteAllText($notesFile, $notes, $utf8)
        Invoke-Checked "生成更新清单" {
            go tool wails3 updater manifest -version $version -channel stable -name "Nonoka Sub X $version" -notes-file $notesFile -output $manifest $artifacts
        }
    } finally {
        Remove-Item -LiteralPath $notesFile -Force
    }
    if ($minVersion) {
        $data = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
        $data | Add-Member -NotePropertyName metadata -NotePropertyValue @{ minVersion = $minVersion } -Force
        [IO.File]::WriteAllText($manifest, ($data | ConvertTo-Json -Depth 10), $utf8)
    }
    Invoke-Checked "校验更新清单" { go tool wails3 updater verify -manifest $manifest -dir $output }
    Invoke-Checked "上传应用内更新" { node scripts/publish-update.mjs --dir $output }

    # 确认用户实际能拿到的清单
    $live = Invoke-RestMethod $liveManifest
    $missing = @($artifacts | Split-Path -Leaf | Where-Object { @($live.artifacts.url) -notcontains $_ })
    if ($live.version -ne $version -or $missing) { throw "已上传，但线上清单还不是这次的内容：$liveManifest" }
    Write-Host "`nv$version 发布完成" -ForegroundColor Green
} finally {
    Pop-Location
}
