const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('every local script and stylesheet on the app pages is precached', () => {
  const sandbox = {self:{addEventListener(){},location:{href:'https://example.test/sw.js'}}, URL, Map};
  vm.runInNewContext(read('sw.js') + ';this.shell=REQUIRED_SHELL;', sandbox);
  const shell = new Set(sandbox.shell.map(file => file.replace(/^\.\//, '')));
  for (const page of ['index.html', 'parent.html', 'messaging.html']) {
    for (const match of read(page).matchAll(/<(?:script\b[^>]*?\ssrc|link\b[^>]*?\shref)="([^"]+)"/g)) {
      const asset = match[1].split('?')[0].replace(/^\.\//, '');
      if (/^(?:https?:)?\/\//.test(asset)) continue;
      assert.ok(shell.has(asset), `${page} loads ${asset} but sw.js does not precache it`);
    }
  }
});
