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
  assert.match(html, /id="install"[\s\S]*?data-public-install>Install App<\/button>/);
});

test('public features use four groups covering the existing capabilities', () => {
  const grid = html.match(/<div class="public-feature-grid">([\s\S]*?)<\/div>/)?.[1];
  assert(grid);
  assert.deepEqual([...grid.matchAll(/<h3>(.*?)<\/h3>/g)].map(match => match[1]),
    ['Students', 'Academics', 'Money', 'Administration']);
  for (const term of ['attendance', 'admissions', 'grades', 'report cards', 'broadsheets', 'fees', 'receipts', 'staff', 'classes', 'subjects', 'offline', 'sync']) {
    assert(grid.toLowerCase().includes(term), term);
  }
});
