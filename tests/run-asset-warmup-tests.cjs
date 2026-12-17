// Real Chrome HTTP cache across a full process restart. All pages and assets
// are loopback fixtures. Requires Chrome and openssl on PATH (or CHROME_PATH).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const origin = 'https://chatgpt.com';
const base = '/cdn/assets/startup-v2/optimized/assets/';
const js = base + '123456.abcdef9876.js';
const css = base + 'fedcba012345.css';
const validLinks = `<link rel="modulepreload" href="${js}">
  <link nonce="test" rel="stylesheet" href="${css}">`;
const anonymous = `<!doctype html><head>${validLinks}
  <link rel="modulepreload" href="${js}">
  <link rel="modulepreload" href="/backend-api/conversations">
  <link rel="modulepreload" href="${js}?token=private">
  <link rel="modulepreload" href="${base}unsafe.js">
  <link rel="preconnect" href="${base}123.2222222222.js">
  <link rel="stylesheet" href="https://example.invalid${css}">
  </head><body><link rel="modulepreload" href="${base}321.3333333333.js"></body>`;

async function until(ready, message) {
  for (let i = 0; i < 150; i++) {
    if (ready()) return;
    await delay(100);
  }
  throw new Error(message);
}

// Headless Chrome keeps running after the last tab closes. Send one masked
// WebSocket text frame to its private loopback endpoint to flush the profile.
async function closeBrowser(port, endpoint) {
  const request = http.get({ hostname: '127.0.0.1', port, path: endpoint, headers: {
    Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
  } });
  request.setTimeout(3000, () => request.destroy(new Error('Fixture Chrome did not respond.')));
  const [, socket] = await once(request, 'upgrade');
  const body = Buffer.from('{"id":1,"method":"Browser.close"}');
  const mask = crypto.randomBytes(4);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
  socket.on('error', () => {}); // The browser may close the connection immediately.
  socket.resume();
  socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), mask, body]));
}

async function main() {
  const chrome = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome',
    '/usr/bin/chromium'].filter(Boolean).find(fs.existsSync);
  assert.ok(chrome, 'Chrome is required.');
  const original = fs.readFileSync(path.join(__dirname, '../fluent-chatgpt.user.js'), 'utf8');
  const userscript = original.replace('const warmupDelayMs = 120000;', 'const warmupDelayMs = 300;');
  assert.ok(userscript !== original, 'Update the fixture delay for the production scheduler.');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fluent-warmup-'));
  const profile = path.join(tmp, 'chrome');
  const portFile = path.join(profile, 'DevToolsActivePort');
  const requests = [], signals = new Set();
  let server, browser;
  try {
    const key = path.join(tmp, 'local.key'), cert = path.join(tmp, 'local.crt');
    const config = path.join(tmp, 'openssl.cnf');
    fs.writeFileSync(config, '[req]\ndistinguished_name=dn\n[dn]\n');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-config', config, '-subj', '/CN=chatgpt.com', '-keyout', key, '-out', cert],
      { stdio: 'ignore', windowsHide: true });
    const pem = fs.readFileSync(cert);
    const spki = new crypto.X509Certificate(pem).publicKey.export({type: 'spki', format: 'der'});
    const pin = crypto.createHash('sha256').update(spki).digest('base64');
    server = https.createServer({key: fs.readFileSync(key), cert: pem}, (req, res) => {
      const url = req.url;
      res.setHeader('Cache-Control', 'no-store');
      if (url === '/favicon.ico') return res.writeHead(204).end();
      if (url.startsWith('/signal/')) { signals.add(url); return res.end(); }
      if (url === '/fixture.js') return res.writeHead(200, {'Content-Type': 'text/javascript'}).end(userscript);
      if (url === '/' && req.headers['sec-fetch-dest'] === 'document') {
        return res.writeHead(200, {'Content-Type': 'text/html', 'Set-Cookie': 'test=1; Secure; Path=/; Max-Age=600'}).end(`
          <!doctype html><script>
            window.GM_addStyle = () => {};
            window.unsafeWindow = window;
            window.addEventListener('load', () => fetch('/signal/' + document.visibilityState));
            document.addEventListener('visibilitychange', () => fetch('/signal/' + document.visibilityState));
          </script><script src="/fixture.js"></script><body>Idle homepage</body>`);
      }
      if (url === '/proof' && req.headers.cookie === 'test=1') {
        return res.writeHead(200, {'Content-Type': 'text/html'}).end(`
          <!doctype html><head>${validLinks}<script type="module" src="${js}"></script></head>
          <body><script>window.addEventListener('load', () => {
            if (window.moduleRan && getComputedStyle(document.body).color === 'rgb(1, 2, 3)') fetch('/signal/reused');
          });</script></body>`);
      }
      requests.push({ url, method: req.method, cookie: req.headers.cookie, referrer: req.headers.referer });
      if (url === '/') return res.writeHead(200, {'Content-Type': 'text/html'}).end(anonymous);
      if (url !== js && url !== css) return res.writeHead(404).end();
      res.writeHead(200, {'Content-Type': url === js ? 'application/javascript' : 'text/css',
        'Cache-Control': 'public, max-age=31536000', 'Vary': 'accept-encoding'});
      res.end(url === js ? 'window.moduleRan = true;' : 'body{color:rgb(1,2,3)}');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const launch = url => spawn(chrome, ['--headless=new', '--no-first-run', '--disable-extensions',
      '--disable-background-networking', '--no-proxy-server', '--no-default-browser-check',
      '--remote-debugging-port=0', '--user-data-dir=' + profile, '--ignore-certificate-errors-spki-list=' + pin,
      '--host-resolver-rules=MAP chatgpt.com 127.0.0.1:' + server.address().port + ', MAP * ~NOTFOUND', url],
      { windowsHide: true, stdio: 'ignore' });
    browser = launch(origin + '/');
    await until(() => signals.has('/signal/visible') && fs.existsSync(portFile), 'Homepage failed to load.');
    await delay(1000);
    assert.deepEqual(requests, [], 'A visible page must not start a warmup.');
    const [port, endpoint] = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
    const debug = 'http://127.0.0.1:' + port + '/json/';
    const another = await fetch(debug + 'new?' + encodeURIComponent(origin + '/'), { method: 'PUT' });
    assert.ok(another.ok);
    await until(() => signals.has('/signal/hidden'), 'The first tab did not become hidden.');
    await delay(2700); // Allow two background timer ticks for the inter-tab handshake.
    assert.deepEqual(requests, [], 'A visible ChatGPT tab must block warmup in the hidden tab.');
    const blank = await fetch(debug + 'new?about:blank', { method: 'PUT' });
    assert.ok(blank.ok);
    await until(() => requests.some(r => r.url === js)
      && requests.some(r => r.url === css), 'Hidden tab did not warm both assets.');
    await delay(1200);
    assert.deepEqual(requests.map(r => r.url).sort(), ['/', js, css].sort());
    for (const req of requests) {
      assert.equal(req.method, 'GET');
      assert.equal(req.cookie, undefined, 'Warmup sent a cookie.');
      assert.equal(req.referrer, undefined, 'Warmup sent a referrer.');
    }
    await closeBrowser(port, endpoint);
    await until(() => browser.exitCode !== null, 'Chrome did not flush and exit.');
    browser = launch(origin + '/proof');
    await until(() => signals.has('/signal/reused'), 'Module or stylesheet missing after restart.');
    assert.equal(requests.length, 3, 'Native load fetched an asset again instead of using disk cache.');
    console.log('PASS: hidden-only anonymous warmup, asset allowlist, cross-process JS and CSS cache reuse.');
  } finally {
    if (browser && browser.exitCode === null && !browser.signalCode) {
      const exited = once(browser, 'exit'); browser.kill(); await exited;
    }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    fs.rmSync(tmp, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
