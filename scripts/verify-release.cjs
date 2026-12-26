// Read-only release gates. The Firebase predeploy hook still uses prepare-release.cjs.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const runFile = promisify(execFile);
const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const live = args.includes('--live');
const publishReady = args.includes('--publish-ready');
const urlIndex = args.indexOf('--url');
const known = new Set(['--live', '--publish-ready', '--url']);
if (args.some((arg, index) => !known.has(arg) && (urlIndex === -1 || index !== urlIndex + 1))) throw Error('Usage: verify-release.cjs [--publish-ready] [--live [--url BASE_URL]]');
if (urlIndex !== -1 && (!live || !args[urlIndex + 1] || args[urlIndex + 1].startsWith('--'))) throw Error('--url requires --live and a base URL');
const hosting = JSON.parse(fs.readFileSync(path.join(root, 'firebase.json'), 'utf8')).hosting;
if (hosting?.site !== 'alatipha-schoolhub' || hosting?.public !== 'public') throw Error('Hosting target or public directory changed; review before publishing.');
execFileSync(process.execPath, [path.join(root, 'scripts/prepare-release.cjs'), '--check'], { cwd: root, stdio: 'inherit' });
const publicRoot = path.join(root, hosting.public);
function filesIn(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const name = prefix + entry.name;
    if (entry.isSymbolicLink()) throw Error('Symlink in Hosting directory: ' + name);
    return entry.isDirectory() ? filesIn(path.join(dir, entry.name), name + '/') : [name];
  });
}
const files = filesIn(publicRoot).sort();
if (!files.includes('release.json')) throw Error('Hosting release.json is missing');
for (const name of files) {
  const source = path.join(root, name);
  if (!fs.existsSync(source) || !fs.lstatSync(source).isFile()) throw Error('Root source is missing or not a regular file: ' + name);
  if (!fs.readFileSync(source).equals(fs.readFileSync(path.join(publicRoot, name)))) throw Error('Root/public mismatch: ' + name);
}
const release = JSON.parse(fs.readFileSync(path.join(root, 'release.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+$/.test(release.version) || !/^[a-f0-9]{64}$/.test(release.fingerprint)) throw Error('Invalid release metadata');
console.log(`Local release verified: v${release.version}, ${files.length} matching root/public files.`);
function git(...command) { return execFileSync('git', command, { cwd: root, encoding: 'utf8' }).trim(); }
if (publishReady) {
  if (git('branch', '--show-current') !== 'main') throw Error('Publishing requires main');
  if (git('status', '--porcelain', '--untracked-files=all')) throw Error('Publishing requires a clean working tree; commit the prepared release first');
  const local = git('rev-parse', 'HEAD');
  const remote = git('ls-remote', 'origin', 'refs/heads/main').split(/\s+/)[0];
  if (!remote || local !== remote) throw Error('Local HEAD differs from GitHub main; push or update before publishing');
  console.log('Publish-ready Git check passed: clean main matches origin/main.');
}
async function download(url) {
  const { stdout } = await runFile('curl', ['--fail', '--silent', '--show-error', '--location', '--max-time', '20', '--header', 'Cache-Control: no-cache', url], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}
async function verifyUpdateHeaders(url, name) {
  const { stdout } = await runFile('curl', ['--head', '--fail', '--silent', '--show-error', '--location', '--max-time', '20', url], { encoding: 'utf8' });
  const finalResponse = stdout.trim().split(/\r?\n\r?\n/).pop();
  if (!/^cache-control:\s*[^\r\n]*\bno-cache\b/im.test(finalResponse)) throw Error('Live Hosting lacks no-cache header: ' + name);
}
async function verifyLive() {
  const base = new URL(urlIndex === -1 ? `https://${hosting.site}.web.app/` : args[urlIndex + 1]);
  if (!['https:', 'http:'].includes(base.protocol)) throw Error('Live URL must use HTTP or HTTPS');
  if (!base.pathname.endsWith('/') || base.search || base.hash) throw Error('Live URL must be a directory URL ending in /');
  const urlFor = name => new URL(name.split('/').map(encodeURIComponent).join('/') + '?verify-release=' + encodeURIComponent(release.version), base).href;
  const liveRelease = JSON.parse((await download(urlFor('release.json'))).toString('utf8'));
  if (liveRelease.version !== release.version || liveRelease.fingerprint !== release.fingerprint) throw Error('Live release metadata differs from local release');
  await Promise.all(['release.json', 'sw.js'].map(name => verifyUpdateHeaders(urlFor(name), name)));
  let next = 0, matched = 0, bytes = 0;
  async function worker() {
    while (next < files.length) {
      const name = files[next++];
      const local = fs.readFileSync(path.join(publicRoot, name));
      const remote = await download(urlFor(name));
      if (!crypto.timingSafeEqual(crypto.createHash('sha256').update(local).digest(), crypto.createHash('sha256').update(remote).digest())) throw Error('Live Hosting mismatch: ' + name);
      matched++; bytes += local.length;
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, files.length) }, () => worker()));
  console.log(`Live Hosting verified: v${release.version}, ${matched}/${files.length} files, ${bytes} bytes match.`);
}
if (live) verifyLive().catch(error => { console.error(error.message); process.exitCode = 1; });
