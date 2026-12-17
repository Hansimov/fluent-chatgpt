<#
.SYNOPSIS
Read anonymous timing snapshots of ChatGPT homepages in desktop Chrome on Windows.
.DESCRIPTION
Requires Windows PowerShell 5.1+ and Chrome's remote debugging permission. When
several eligible pages are open, mark just one homepage with #fluent-history-timing.
Navigation and resource event times are offsets in milliseconds. timeOriginMs
uses the Unix epoch, and the server timing fields are durations. Resource counts cover entries still
retained by Chrome. A zero resource count cannot establish that no request was
made. cachedScriptStyleCount counts same-origin entries with decoded data and
zero transfer bytes. Null marks an unavailable observation. The asset fields cover
completed JS and CSS requests under /cdn/assets/ started before the earliest
retained backend request, or all such assets when firstBackendStartMs is null.
Their last response may therefore finish after that backend request started.
.PARAMETER AllHomepages
Read all eligible homepages in one connection. The result includes eligibleCount,
skippedCount and samples. A page may close or navigate away during sampling.
.EXAMPLE
powershell.exe -NoProfile -File .\scripts\read-chatgpt-timing.ps1
#>
param([switch]$AllHomepages)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Invoke-TimingCdp($Method, $Parameters, $Session = $null) {
    $script:sequence++
    $request = @{ id = $script:sequence; method = $Method; params = $Parameters }
    if ($Session) { $request.sessionId = $Session }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($request | ConvertTo-Json -Depth 8 -Compress))
    $frame = [ArraySegment[byte]]::new($bytes)
    [void]$socket.SendAsync($frame, [Net.WebSockets.WebSocketMessageType]::Text, $true, $deadline.Token).GetAwaiter().GetResult()
    while ($true) {
        $message = [IO.MemoryStream]::new()
        try {
            do {
                $part = $socket.ReceiveAsync($receive, $deadline.Token).GetAwaiter().GetResult()
                if ($part.MessageType -ne 'Text' -or $message.Length + $part.Count -gt 2097152) { throw 'protocol' }
                $message.Write($receive.Array, $receive.Offset, $part.Count)
            } until ($part.EndOfMessage)
            $reply = [Text.Encoding]::UTF8.GetString($message.ToArray()) | ConvertFrom-Json
        } finally { $message.Dispose() }
        if ($reply.id -ne $script:sequence) { continue }
        if ($reply.error -or $reply.sessionId -cne $Session) { throw 'protocol' }
        return $reply.result
    }
}

# Keep the in-page expression fixed. Only numeric metrics leave the page.
$snapshot = @'
(() => {
  if (!/^https:\/\/chatgpt\.com\/(?:chat)?(?:#fluent-(?:history|startup)-timing)?$/.test(location.href)) return null;
  const [nav] = performance.getEntriesByType('navigation');
  if (!nav) return null;
  const ms = n => Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  const sample = {
    timeOriginMs: ms(performance.timeOrigin), ageMs: ms(performance.now()), visible: Number(!document.hidden),
    sidebarRowCount: 0, firstBackendStartMs: null,
    assetCount: 0, assetCachedCount: 0, assetTransferBytes: 0, assetStartMs: null, assetEndMs: null,
    gizmoSidebarCount: 0, gizmoSidebarStartMs: null, gizmoSidebarRequestMs: null,
    gizmoSidebarHeadersMs: null, gizmoSidebarEndMs: null, gizmoSidebarStatus: null,
    fetchStartMs: ms(nav.fetchStart), dnsEndMs: ms(nav.domainLookupEnd),
    connectStartMs: ms(nav.connectStart), tlsStartMs: ms(nav.secureConnectionStart),
    connectEndMs: ms(nav.connectEnd), workerStartMs: ms(nav.workerStart),
    requestStartMs: ms(nav.requestStart), finalResponseHeadersStartMs: ms(nav.finalResponseHeadersStart),
    responseStartMs: ms(nav.responseStart), responseEndMs: ms(nav.responseEnd),
    loadEventEndMs: ms(nav.loadEventEnd), htmlEncodedBytes: ms(nav.encodedBodySize),
    fcpMs: ms(performance.getEntriesByName('first-contentful-paint','paint')[0]?.startTime),
    resourceCount: 0, earliestRetainedResourceMs: null, startedByLoadCount: nav.loadEventEnd > 0 ? 0 : null,
    sameOriginScriptStyleCount: 0, cachedScriptStyleCount: 0, backendCount: 0, listCount: 0,
    listStartMs: null, listRequestMs: null, listHeadersMs: null, listEndMs: null, listStatus: null,
    serverAuthMs: null, serverStatsigMs: null, serverBootstrapMs: null, serverShellMs: null
  };
  const historyPath = /^\/(?:g\/[^/]+\/)?c\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/?$/i;
  const links = document.querySelectorAll(':is(aside,nav,[role="navigation"],#stage-slideover-sidebar) a[href*="/c/"]');
  for (const link of links) {
    if (link.origin === location.origin && historyPath.test(link.pathname)) sample.sidebarRowCount++;
  }
  const assets = [];
  let firstBackend = Infinity;
  const earliest = { list: Infinity, gizmoSidebar: Infinity };
  for (const [name, key] of [['page_load_auth','serverAuthMs'], ['page_load_statsig','serverStatsigMs'],
      ['page_load_bootstrap','serverBootstrapMs'], ['page_load_ssr_shell','serverShellMs']]) {
    sample[key] = ms(nav.serverTiming?.find(entry => entry.name === name)?.duration);
  }
  for (const r of performance.getEntriesByType('resource')) {
    sample.resourceCount++;
    if (sample.earliestRetainedResourceMs === null || r.startTime < sample.earliestRetainedResourceMs) {
      sample.earliestRetainedResourceMs = ms(r.startTime);
    }
    if (nav.loadEventEnd > 0 && r.startTime <= nav.loadEventEnd) sample.startedByLoadCount++;
    let u;
    try { u = new URL(r.name); } catch { continue; }
    if (u.origin !== 'https://chatgpt.com') continue;
    if (r.initiatorType === 'script' || /\.(?:m?js|css)$/i.test(u.pathname)) {
      sample.sameOriginScriptStyleCount++;
      if (r.transferSize === 0 && r.decodedBodySize > 0) sample.cachedScriptStyleCount++;
    }
    if (!(r.responseEnd > 0)) continue;
    if (u.pathname.startsWith('/cdn/assets/') && /\.(?:m?js|css)$/i.test(u.pathname)) assets.push(r);
    if (!/^\/(?:backend-api|__codex-api)\//.test(u.pathname)) continue;
    sample.backendCount++;
    firstBackend = Math.min(firstBackend, r.startTime);
    let kind;
    if (/^\/backend-api\/gizmos\/[^/]+\/sidebar\/?$/.test(u.pathname)) kind = 'gizmoSidebar';
    else if (/^\/(?:backend-api|__codex-api)\/conversations(?:\/sidebar)?\/?$/.test(u.pathname)) kind = 'list';
    else continue;
    sample[kind + 'Count']++;
    if (r.startTime < earliest[kind]) {
      earliest[kind] = r.startTime;
      sample[kind + 'StartMs'] = ms(r.startTime);
      sample[kind + 'RequestMs'] = ms(r.requestStart);
      sample[kind + 'HeadersMs'] = ms(r.finalResponseHeadersStart || r.responseStart);
      sample[kind + 'EndMs'] = ms(r.responseEnd);
      sample[kind + 'Status'] = ms(r.responseStatus);
    }
  }
  sample.firstBackendStartMs = ms(firstBackend);
  for (const asset of assets) {
    if (asset.startTime >= firstBackend) continue;
    sample.assetCount++;
    if (asset.transferSize === 0 && asset.decodedBodySize > 0) sample.assetCachedCount++;
    sample.assetTransferBytes += asset.transferSize;
    sample.assetStartMs = Math.min(sample.assetStartMs ?? Infinity, ms(asset.startTime));
    sample.assetEndMs = Math.max(sample.assetEndMs ?? 0, ms(asset.responseEnd));
  }
  return sample;
})()
'@

$keys = ('timeOriginMs ageMs fetchStartMs dnsEndMs connectStartMs tlsStartMs connectEndMs workerStartMs ' +
    'visible sidebarRowCount firstBackendStartMs assetCount assetCachedCount assetTransferBytes assetStartMs assetEndMs ' +
    'gizmoSidebarCount gizmoSidebarStartMs gizmoSidebarRequestMs gizmoSidebarHeadersMs gizmoSidebarEndMs gizmoSidebarStatus ' +
    'requestStartMs finalResponseHeadersStartMs responseStartMs responseEndMs loadEventEndMs htmlEncodedBytes fcpMs ' +
    'resourceCount earliestRetainedResourceMs startedByLoadCount sameOriginScriptStyleCount cachedScriptStyleCount backendCount listCount ' +
    'listStartMs listRequestMs listHeadersMs listEndMs listStatus ' +
    'serverAuthMs serverStatsigMs serverBootstrapMs serverShellMs').Split(' ')
$hint = 'Chrome timing access is unavailable. In Chrome open chrome://inspect/#remote-debugging, enable remote debugging if desired, and approve Chrome''s connection prompt.'
$socket = $null
$deadline = $null
$failed = $false
try {
    if ($args.Count) { $hint = 'Usage: read-chatgpt-timing.ps1 (no arguments or -AllHomepages).'; throw 'usage' }
    $file = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data\DevToolsActivePort'
    if (!(Test-Path -LiteralPath $file -PathType Leaf) -or (Get-Item -LiteralPath $file).Length -gt 512) { throw 'discovery' }
    $lines = [IO.File]::ReadAllLines($file)
    if ($lines.Count -ne 2 -or $lines[0] -cnotmatch '^[0-9]{1,5}$' -or
        $lines[1] -cnotmatch '^/devtools/browser/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') { throw 'discovery' }
    $port = [int]$lines[0]
    if ($port -lt 1 -or $port -gt 65535) { throw 'discovery' }
    $socket = [Net.WebSockets.ClientWebSocket]::new()
    $socket.Options.Proxy = $null
    $deadline = [Threading.CancellationTokenSource]::new(30000)
    $endpoint = [uri]("ws://127.0.0.1:" + $port + $lines[1])
    [void]$socket.ConnectAsync($endpoint, $deadline.Token).GetAwaiter().GetResult()
    $script:sequence = 0
    $receive = [ArraySegment[byte]]::new([byte[]]::new(32768))
    $targets = Invoke-TimingCdp 'Target.getTargets' @{ filter = @(@{ type = 'page' }, @{ exclude = $true }) }
    # Compare literal URLs, including the delimiters; even an empty query or a
    # trailing slash after /chat falls outside the supported homepages.
    $pages = @($targets.targetInfos | Where-Object {
        $_.type -ceq 'page' -and $_.url -cmatch '\Ahttps://chatgpt\.com/(?:chat)?(?:#fluent-(?:history|startup)-timing)?\z'
    })
    if (!$AllHomepages) {
        $preferred = @($pages | Where-Object { $_.url.EndsWith('#fluent-history-timing') })
        if ($preferred.Count) { $pages = $preferred }
    }
    if (!$pages.Count) { $hint = 'No eligible ChatGPT homepage. Open a plain homepage or a homepage with #fluent-history-timing.'; throw 'selection' }
    if (!$AllHomepages -and $pages.Count -ne 1) { $hint = 'Multiple eligible pages. Use #fluent-history-timing on just one homepage.'; throw 'selection' }
    $hint = 'The page or connection changed, or Chrome could not supply navigation timing. Try again on the same eligible homepage.'
    $samples = foreach ($page in $pages) {
        try {
            $attached = Invoke-TimingCdp 'Target.attachToTarget' @{ targetId = $page.targetId; flatten = $true }
            if (!$attached.sessionId) { throw 'session' }
            $evaluation = Invoke-TimingCdp 'Runtime.evaluate' @{
                expression = $snapshot; returnByValue = $true; silent = $true; timeout = 4000
            } $attached.sessionId
            $sample = $evaluation.result.value
            if ($evaluation.exceptionDetails -or !$sample) { throw 'sample' }
            $safe = [ordered]@{}
            foreach ($key in $keys) {
                $field = $sample.PSObject.Properties[$key]
                if (!$field) { throw 'sample' }
                $n = $field.Value
                if ($null -ne $n -and !(($n -is [long] -or $n -is [int] -or $n -is [double]) -and
                    $n -ge 0 -and $n -le 9007199254740991 -and [math]::Truncate($n) -eq $n)) { throw 'sample' }
                $safe[$key] = $n
            }
            $safe
        } catch {
            if (!$AllHomepages) { throw }
        }
    }
    if (!$samples) { throw 'sample' }
    if ($AllHomepages) {
        $samples = @($samples)
        $samples = [ordered]@{ eligibleCount = $pages.Count; skippedCount = $pages.Count - $samples.Count; samples = $samples }
    }
    [Console]::WriteLine(($samples | ConvertTo-Json -Compress -Depth 4))
} catch {
    [Console]::Error.WriteLine($hint)
    $failed = $true
} finally {
    # Disconnecting this client automatically detaches its own target session.
    if ($socket) { $socket.Dispose() }
    if ($deadline) { $deadline.Dispose() }
}
if ($failed) { exit 1 }
