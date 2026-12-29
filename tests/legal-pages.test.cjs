'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const read = name => fs.readFileSync(name, 'utf8');

test('operator and refund details are consistent across the public policies', () => {
  for (const name of ['privacy.html', 'terms.html', 'refund.html']) {
    const page = read(name);
    assert(page.includes('Abdul-Latif Ahmed, trading as AlatiphA Multimedia'), name);
    assert(page.includes('P. O. Box 28, Tamale, Ghana'), name);
    assert(page.includes('alatipha@ymail.com'), name);
    assert.equal(read('public/' + name), page);
  }
  const refund = read('refund.html');
  assert(refund.includes('school fees') && refund.includes('duplicate') && refund.includes('overpaid'));
  assert(refund.includes('activated but has not been used'));
  assert(refund.includes('consumer right that cannot legally be waived'));
});

test('refund policy is reachable before payment and cached with the offline shell', () => {
  assert(read('manual-billing.js').includes('href="refund.html"'));
  assert(read('index.html').includes('href="refund.html"'));
  assert(read('terms.html').includes('href="refund.html"'));
  assert(read('sw.js').includes("'./refund.html'"));
});

test('inline and standalone policy text stay aligned', () => {
  const index = read('index.html');
  for (const name of ['Privacy', 'Terms']) {
    const standalone = read(name.toLowerCase() + '.html')
      .match(/<div class="standalone-doc-body">([\s\S]*?)<\/div>/)[1];
    let inline = index.match(new RegExp('<template id="inlineDocTemplate' + name + '">([\\s\\S]*?)<\\/template>'))[1];
    if (name === 'Terms') inline = inline.replace(
      '<button type="button" class="inline-doc-text-link" data-inline-doc="privacy">Privacy Notice</button>',
      '<a href="privacy.html">Privacy Notice</a>');
    assert.equal(inline, standalone, name);
  }
});
