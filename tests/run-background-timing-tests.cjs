// Windows integration test. Uses a disposable Chrome profile and loopback-only
// HTTPS fixtures. Requires Chrome, PowerShell 5.1+ and openssl on PATH.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const run = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const script = path.join(__dirname, '../scripts/read-chatgpt-timing.ps1');

function testSnapshot() {
  const source = fs.readFileSync(script, 'utf8');
  const code = source.match(/\$snapshot = @'\r?\n([\s\S]*?)\r?\n'@/)[1];
  const location = new URL('https://chatgpt.com/');
  const id = '12345678-1234-1234-1234-123456789abc';
  const links = ['/c/' + id, '/g/fixture/c/' + id, '/c/not-a-row', 'https://other.invalid/c/' + id]
    .map(url => new URL(url, location));
  const resource = (path, start, end, bytes = 0) => ({
    name: new URL(path, location).href, startTime: start, requestStart: start + 1,
    responseStart: start + 2, responseEnd: end, responseStatus: 200, transferSize: bytes, decodedBodySize: 100,
  });
  const resources = [resource('/cdn/assets/build/private-marker.js', 2, 42, 101),
    resource('/cdn/assets/theme.css', 3, 15), resource('/cdn/assets/sub/module.mjs', 70, 80, 55),
    resource('https://other.invalid/cdn/assets/build.js', 1, 10), resource('/cdn/assets/module.js.map', 2, 3)];
  const context = { location, URL, document: { hidden: true, querySelectorAll: () => links },
    performance: { timeOrigin: 1000, now: () => 200, getEntriesByName: () => [],
      getEntriesByType: type => type === 'resource' ? resources : [{ loadEventEnd: 40 }] } };
  const early = vm.runInNewContext(code, context);
  assert.equal(early.firstBackendStartMs, null);
  assert.equal(early.assetCount, 3);
  assert.equal(early.assetTransferBytes, 156);
  resources.push(resource('/backend-api/gizmos/private-marker/sidebar/', 40, 95),
    resource('/backend-api/conversations', 65, 90), resource('/backend-api/conversation/init', 20, 35),
    resource('/backend-api/gizmos/private-marker/sidebar?private-marker', 30, 80),
    resource('/backend-api/gizmos/private-marker/sidebar/wrong', 45, 60),
    resource('/backend-api/gizmos/private-marker/wrong/sidebar', 44, 50));
  const sample = vm.runInNewContext(code, context);
  assert.equal(sample.visible, 0); assert.equal(sample.sidebarRowCount, 2);
  assert.equal(sample.gizmoSidebarCount, 2); assert.equal(sample.gizmoSidebarStartMs, 30);
  assert.equal(sample.gizmoSidebarHeadersMs, 32); assert.equal(sample.gizmoSidebarEndMs, 80);
  assert.equal(sample.listCount, 1); assert.equal(sample.firstBackendStartMs, 20);
  assert.equal(sample.assetCount, 2); assert.equal(sample.assetCachedCount, 1);
  assert.equal(sample.assetTransferBytes, 101); assert.equal(sample.assetStartMs, 2); assert.equal(sample.assetEndMs, 42);
  assert.doesNotMatch(JSON.stringify(sample), /private-marker|https?:/);
  location.pathname = '/c/' + id;
  assert.equal(vm.runInNewContext(code, context), null, 'Navigation during attachment must skip the tab.');
  console.log('PASS: retained assets, sidebar endpoints, same-origin rows, partial navigation.');
}

async function main() {
  const chrome = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].filter(Boolean).find(fs.existsSync);
  assert.ok(chrome, 'Chrome is required.');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fluent-background-test-'));
  const profile = path.join(tmp, 'Google/Chrome/User Data');
  const activePort = path.join(profile, 'DevToolsActivePort');
  const pageActivity = [];
  let server, child, debugPort;
  const visited = new Set();
  async function read(...args) {
    try {
      const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy',
        'Bypass', '-File', script, ...args], { env: { ...process.env, LOCALAPPDATA: tmp }, windowsHide: true, timeout: 38000 });
      return { code: 0, text: result.stdout.trim() };
    } catch (error) {
      assert.equal(error.code, 1);
      return { code: 1, text: error.stderr.trim() };
    }
  }
  async function open(url) {
    const response = await fetch('http://127.0.0.1:' + debugPort + '/json/new?' + encodeURIComponent(url), {method: 'PUT'});
    assert.equal(response.status, 200);
    // The fixture server receives this signal after the synthetic list request
    // and paint. Hashes never leave the page, apart from this synthetic test flag.
    for (let i = 0; i < 100 && !visited.has(url); i++) await delay(60);
    assert.ok(visited.has(url), 'The offline fixture page did not finish.');
  }
  async function denied(expected, ...args) {
    const result = await read(...args);
    assert.equal(result.code, 1); assert.match(result.text, expected);
    assert.doesNotMatch(result.text, /private-marker|devtools\/browser|127\.0\.0\.1|https:\/\/chatgpt\.com/);
  }
  try {
    await denied(/chrome:\/\/inspect/);
    await denied(/no arguments/, 'private-marker');
    const key = path.join(tmp, 'test.key'), cert = path.join(tmp, 'test.crt');
    const config = path.join(tmp, 'openssl.cnf');
    fs.writeFileSync(config, '[req]\ndistinguished_name=dn\n[dn]\n');
    await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-config', config, '-subj', '/CN=chatgpt.com', '-keyout', key, '-out', cert], { windowsHide: true });
    const pem = fs.readFileSync(cert);
    const spki = new crypto.X509Certificate(pem).publicKey.export({type: 'spki', format: 'der'});
    const pin = crypto.createHash('sha256').update(spki).digest('base64');
    server = https.createServer({ key: fs.readFileSync(key), cert: pem }, (req, res) => {
      const url = new URL(req.url, 'https://chatgpt.com');
      if (url.pathname === '/ready') { visited.add(url.searchParams.get('fixture')); res.end(); return; }
      if (url.pathname === '/visibility') { pageActivity.push(1); res.end(); return; }
      if (url.pathname.startsWith('/backend-api/')) { res.writeHead(200, {'Content-Type':'application/json'}).end('[]'); return; }
      if (url.pathname === '/cdn/assets/v1/fixture.css') { res.writeHead(200, {'Content-Type':'text/css'}).end('body{color:black}'); return; }
      res.writeHead(200, {'Content-Type': 'text/html', 'Server-Timing':'page_load_auth;dur=14'}).end(
        '<!doctype html><link rel="stylesheet" href="/cdn/assets/v1/fixture.css"><title>private-marker</title><p>fixture</p>' +
        '<nav><a href="/c/12345678-1234-1234-1234-123456789abc">private-marker</a></nav>' +
        '<main><a href="/c/12345678-1234-1234-1234-123456789abc">private-marker</a></main>' +
        '<script>document.addEventListener("visibilitychange",()=>fetch("/visibility"));' +
        'Promise.all(["conversations?private-marker","gizmos/private-marker/sidebar","conversation/init"]' +
        '.map(p=>fetch("/backend-api/"+p).then(r=>r.text()))).then(()=>fetch("/ready?fixture="+encodeURIComponent(location.href)));</script>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const localPort = server.address().port;
    child = spawn(chrome, ['--headless=new', '--no-first-run', '--disable-extensions', '--disable-background-networking',
      '--no-proxy-server', '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + profile,
      '--host-resolver-rules=MAP chatgpt.com 127.0.0.1:' + localPort + ', MAP * ~NOTFOUND',
      '--ignore-certificate-errors-spki-list=' + pin, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    for (let i = 0; i < 100 && !fs.existsSync(activePort); i++) await delay(80);
    debugPort = Number(fs.readFileSync(activePort, 'utf8').split(/\r?\n/)[0]);
    await open('https://chatgpt.com/c/private-marker');
    await open('https://chatgpt.com/chat?private-marker');
    await open('https://chatgpt.com/#private-marker');
    await denied(/No eligible/);
    await open('https://chatgpt.com/');
    await open('https://chatgpt.com/chat');
    await denied(/Multiple eligible/);
    await open('https://chatgpt.com/#fluent-history-timing');
    await open('https://chatgpt.com/c/private-marker-foreground');
    await delay(150);
    const changes = pageActivity.length;
    const result = await read();
    assert.equal(result.code, 0, result.text);
    const sample = JSON.parse(result.text);
    assert.ok(Object.values(sample).every(value => value === null || Number.isSafeInteger(value)));
    assert.ok(sample.responseEndMs >= sample.responseStartMs && sample.htmlEncodedBytes > 0);
    assert.equal(sample.serverAuthMs, 14); assert.equal(sample.listCount, 1); assert.equal(sample.listStatus, 200);
    assert.ok(sample.sameOriginScriptStyleCount >= 1 && sample.backendCount >= 1);
    assert.equal(sample.gizmoSidebarCount, 1); assert.equal(sample.gizmoSidebarStatus, 200);
    assert.equal(sample.sidebarRowCount, 1); assert.equal(sample.visible, 0);
    assert.ok(sample.loadEventEndMs >= sample.earliestRetainedResourceMs && sample.startedByLoadCount >= 1);
    assert.doesNotMatch(result.text, /private-marker|devtools|https?:|127\.0\.0\.1/);
    const all = await read('-AllHomepages');
    assert.equal(all.code, 0, all.text);
    const report = JSON.parse(all.text);
    assert.equal(report.eligibleCount, 3); assert.equal(report.skippedCount, 0);
    assert.equal(report.samples.length, 3);
    for (const page of report.samples) {
      assert.equal(page.sidebarRowCount, 1); assert.equal(page.gizmoSidebarCount, 1);
      assert.ok(Object.values(page).every(value => value === null || Number.isSafeInteger(value)));
    }
    assert.doesNotMatch(all.text, /private-marker|devtools|https?:|127\.0\.0\.1/);
    await delay(150);
    assert.equal(pageActivity.length, changes, 'Reading a background target changed tab visibility.');
    await open('https://chatgpt.com/chat#fluent-history-timing');
    await denied(/Multiple eligible/);
    console.log('PASS: discovery, request scope, unique selection, reject ambiguity, background visibility, numeric snapshot.');
  } finally {
    if (child && child.exitCode === null && !child.signalCode) {
      const exited = once(child, 'exit'); child.kill(); await exited;
    }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    fs.rmSync(tmp, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  }
}
testSnapshot();
if (!process.argv.includes('--offline')) main().catch(error => { console.error(error.message); process.exitCode = 1; });
