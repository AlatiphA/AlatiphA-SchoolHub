const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync, spawn } = require('node:child_process');

function available(name) { return spawnSync(name, ['--version'], { stdio: 'ignore' }).status === 0; }
test('release gate catches local drift, unpublished commits and changed live files', { skip: !available('git') || !available('curl') }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'schoolhub-phase5-'));
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'schoolhub-phase5-remote-'));
  const write = (name, bytes) => { const file = path.join(temp, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); };
  const run = (file, args = []) => spawnSync(process.execPath, [path.join(temp, 'scripts', file), ...args], { cwd: temp, encoding: 'utf8' });
  const git = (...args) => { const result = spawnSync('git', args, { cwd: temp, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); };
  const verify = path.join(temp, 'scripts/verify-release.cjs');
  const runAsync = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [verify, ...args], { cwd: temp });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, output }));
  });
  let server;
  try {
    write('scripts/prepare-release.cjs', fs.readFileSync('scripts/prepare-release.cjs'));
    write('scripts/verify-release.cjs', fs.readFileSync('scripts/verify-release.cjs'));
    const assets = {
      'app-4.js': "const APP_VERSION = '40.1.0';\n",
      'sw.js': "const RELEASE_VERSION = '40.1.0';\n",
      'index.html': '<strong id="aboutVersion">40.1.0</strong>',
      'asset.bin': Buffer.from([0, 1, 2, 255])
    };
    for (const [name, bytes] of Object.entries(assets)) { write(name, bytes); write('public/' + name, bytes); }
    write('functions/index.js', '// backend\n');
    write('firestore.rules', '{}'); write('storage.rules', '{}');
    write('firebase.json', JSON.stringify({ hosting: { site: 'alatipha-schoolhub', public: 'public' } }));
    assert.equal(run('prepare-release.cjs').status, 0);
    assert.match(run('verify-release.cjs').stdout, /5 matching root\/public files/);
    write('asset.bin', Buffer.from([7]));
    assert.match(run('verify-release.cjs').stderr, /Root\/public mismatch: asset.bin/);
    write('asset.bin', assets['asset.bin']);

    git('init', '-b', 'main'); git('config', 'user.email', 'release-test@example.test'); git('config', 'user.name', 'Release Test');
    git('add', '-A'); git('commit', '-m', 'prepared release');
    git('init', '--bare', remote); git('remote', 'add', 'origin', remote); git('push', '-u', 'origin', 'main');
    assert.equal(run('verify-release.cjs', ['--publish-ready']).status, 0);
    write('untracked.txt', 'dirty');
    assert.match(run('verify-release.cjs', ['--publish-ready']).stderr, /clean working tree/);
    fs.unlinkSync(path.join(temp, 'untracked.txt'));
    write('README.md', 'tooling note'); git('add', 'README.md'); git('commit', '-m', 'unpublished tooling note');
    assert.match(run('verify-release.cjs', ['--publish-ready']).stderr, /differs from GitHub main/);

    let tamper = false, cacheHeader = true;
    server = http.createServer((request, response) => {
      const name = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname).slice(1);
      if (name.includes('..')) { response.writeHead(400).end(); return; }
      try { response.writeHead(200, cacheHeader ? { 'Cache-Control': 'no-cache, max-age=0, must-revalidate' } : {}).end(tamper && name === 'asset.bin' ? Buffer.from([9]) : fs.readFileSync(path.join(temp, 'public', name))); }
      catch (_) { response.writeHead(404).end(); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const good = await runAsync(['--live', '--url', url]);
    assert.equal(good.code, 0, good.output);
    assert.match(good.output, /5\/5 files/);
    cacheHeader = false;
    const badHeader = await runAsync(['--live', '--url', url]);
    assert.notEqual(badHeader.code, 0);
    assert.match(badHeader.output, /lacks no-cache header/);
    cacheHeader = true;
    tamper = true;
    const bad = await runAsync(['--live', '--url', url]);
    assert.notEqual(bad.code, 0);
    assert.match(bad.output, /Live Hosting mismatch: asset.bin/);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
    fs.rmSync(remote, { recursive: true, force: true });
  }
});
