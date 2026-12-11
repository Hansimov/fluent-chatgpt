// Check production document-start routing without making real network requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = new vm.Script(fs.readFileSync(path.join(__dirname, '../fluent-chatgpt.user.js'), 'utf8'));
const home = 'https://chatgpt.com/';
const alias = home + 'chat';
const memory = new Map();
const session = {
  getItem: key => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, value),
  removeItem: key => memory.delete(key),
};

function open(url, options = {}) {
  const events = {};
  const replaced = [];
  const styled = new Error('normal userscript initialization reached');
  const listen = (name, callback) => { events[name] = callback; };
  const navigation = { currentEntry: { key: options.key || 'initial' }, addEventListener: listen };
  const window = { navigation, addEventListener: listen };
  window.self = window;
  window.top = options.frame ? {} : window;
  const location = new URL(url);
  location.replace = target => replaced.push(target);
  try {
    script.runInNewContext({
      window, location, document: { referrer: options.referrer || '' },
      performance: { getEntriesByType: () => [{ redirectCount: options.redirects || 0 }] },
      sessionStorage: options.storage || session, GM_addStyle: () => { throw styled; },
    });
  } catch (error) {
    if (error !== styled) throw error;
  }
  return { replaced, location, events, navigation };
}

for (const suffix of ['chat/', 'chat?', 'chat#', 'chat?model=example', 'chat#fluent-startup-timing',
  'chat/shared', 'c/synthetic', 'g/synthetic', '']) {
  assert.deepEqual(open(home + suffix).replaced, []);
}
assert.deepEqual(open('https://chat.openai.com/chat').replaced, []);
assert.deepEqual(open(alias, { frame: true }).replaced, []);
assert.deepEqual(open(alias, { storage: { getItem() { throw new Error('storage disabled'); } } }).replaced, []);
assert.deepEqual(open(alias, { key: 'first' }).replaced, [home]);
assert.deepEqual(open(alias, { key: 'new-user-visit' }).replaced, [home]);
assert.deepEqual(open(alias, { key: 'new-user-visit', redirects: 1 }).replaced, []);

memory.clear();
const spa = open(home + 'c/synthetic');
spa.location.href = alias;
spa.events.currententrychange({ from: { url: home + 'c/synthetic' } });
spa.events.popstate({});
assert.deepEqual(spa.replaced, [home]);
assert.deepEqual(open(alias, { key: 'server-return', referrer: home }).replaced, []);
console.log('PASS: exact top-level /chat routing, URL preservation and redirect-loop guards.');
