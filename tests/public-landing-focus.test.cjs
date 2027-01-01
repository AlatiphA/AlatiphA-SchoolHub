const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

test('public hero offers the two existing account actions', () => {
  const actions = html.match(/<div class="public-actions">([\s\S]*?)<\/div>/)?.[1];
  assert(actions);
  assert.equal((actions.match(/<button\b/g) || []).length, 2);
  assert.match(actions, /data-public-auth="signup">Get Started<\/button>/);
  assert.match(actions, /data-public-auth="login">Sign In<\/button>/);
  assert(!actions.includes('data-public-install'));
  const footer = fs.readFileSync(path.join(__dirname, '..', 'public-site.js'), 'utf8');
  assert(footer.includes('data-public-install-footer>Install App</button>'));
});

test('public features use four groups covering the existing capabilities', () => {
  const grid = html.match(/<div class="public-feature-grid">([\s\S]*?)<\/div>/)?.[1];
  assert(grid);
  assert.deepEqual([...grid.matchAll(/<h3>(.*?)<\/h3>/g)].map(match => match[1]),
    ['Students', 'Academics', 'Finance', 'Administration']);
  for (const term of ['attendance', 'admissions', 'grades', 'report cards', 'broadsheets', 'fees', 'receipts', 'staff', 'classes', 'subjects', 'offline', 'sync']) {
    assert(grid.toLowerCase().includes(term), term);
  }
});

test('landing preview is a real fictional-data task and About and Contact stay reachable', () => {
  assert.match(html, /src="landing-attendance-demo\.png"[^>]+alt="[^"]*fictional pupils/);
  assert(fs.statSync(path.join(__dirname, '..', 'landing-attendance-demo.png')).size > 1000);
  for (const id of ['features', 'pricing', 'help', 'about', 'contact']) {
    assert(html.includes(`id="${id}"`), id);
  }
  assert(html.indexOf('class="public-preview"') < html.indexOf('id="features"'));
  assert(html.indexOf('id="features"') < html.indexOf('id="pricing"'));
  assert(html.indexOf('id="pricing"') < html.indexOf('id="help"'));
  assert(!html.includes('class="public-help-grid"'));
  assert(!html.includes('id="resources"'));
  assert(!html.includes('data-public-install>Install App</button>'));
  const footer = fs.readFileSync(path.join(__dirname, '..', 'public-site.js'), 'utf8');
  assert(!footer.includes('>Support</a>'));
  assert(footer.includes('data-public-resource="promo"'));
  assert(footer.includes('data-public-resource="guide"'));
});

test('public pricing distinguishes reports from attendance and matches the published amounts', () => {
  const pricing = html.match(/id="pricing"[\s\S]*?<div class="public-price-grid">([\s\S]*?)<\/div>/)?.[1];
  assert(pricing);
  assert.deepEqual([...pricing.matchAll(/<h3>(.*?)<\/h3><strong>(.*?)<\/strong>/g)]
    .map(match => [match[1], match[2]]), [
      ['Report credits', 'GH₵0.20'], ['Termly reports', 'GH₵50'],
      ['Yearly reports', 'GH₵120'], ['Termly attendance', 'GH₵50']
    ]);
  assert(pricing.includes('Attendance is separate.'));
  assert(pricing.includes('Report cards are separate.'));
});

test('public footer uses the centered developer credit', () => {
  const footer = fs.readFileSync(path.join(__dirname, '..', 'public-site.js'), 'utf8');
  const styles = fs.readFileSync(path.join(__dirname, '..', 'public-site.css'), 'utf8');
  assert(footer.includes('Developed by Abdul-Latif Ahmed<br>© All Rights Reserved · AlatiphA Multimedia'));
  assert(styles.includes('.public-footer-bottom{grid-column:1/-1;'));
  assert(styles.includes('text-align:center'));
});
