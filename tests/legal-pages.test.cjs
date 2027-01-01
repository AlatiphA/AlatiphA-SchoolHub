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
  assert(read('manual-billing.js').includes('data-inline-doc="refund"'));
  assert(read('index.html').includes('href="refund.html"'));
  assert(read('index.html').includes('class="tool-link" data-inline-doc="refund"'));
  assert(read('terms.html').includes('href="refund.html"'));
  assert(read('sw.js').includes("'./refund.html'"));
});

test('inline and standalone policy text stay aligned', () => {
  const index = read('index.html');
  for (const name of ['Privacy', 'Terms', 'Refund']) {
    const standalone = read(name.toLowerCase() + '.html')
      .match(/<div class="standalone-doc-body">([\s\S]*?)<\/div>/)[1];
    let inline = index.match(new RegExp('<template id="inlineDocTemplate' + name + '">([\\s\\S]*?)<\\/template>'))[1];
    if (name === 'Terms') inline = inline.replace(
      '<button type="button" class="inline-doc-text-link" data-inline-doc="privacy">Privacy Notice</button>',
      '<a href="privacy.html">Privacy Notice</a>').replace(
      '<button type="button" class="inline-doc-text-link" data-inline-doc="refund">SchoolHub Refund Policy</button>',
      '<a href="refund.html">SchoolHub Refund Policy</a>');
    if (name === 'Refund') inline = inline.replace(
      '<button type="button" class="inline-doc-text-link" data-inline-doc="privacy">Privacy Notice</button>',
      '<a href="privacy.html">Privacy Notice</a>');
    assert.equal(inline, standalone, name);
  }
});

test('public legal navigation includes refunds and an explicit return to SchoolHub', () => {
  const footer = read('public-site.js');
  assert(footer.includes('<a href="refund.html">Refund Policy</a>'));
  for (const name of ['faq.html', 'privacy.html', 'terms.html', 'refund.html', 'complete-user-guide.html']) {
    const page = read(name);
    assert(page.includes('class="standalone-back-link" href="index.html"><svg'), name);
    assert(page.includes('<span>Back to SchoolHub</span></a>'), name);
    assert(!page.includes('← SchoolHub'), name);
  }
});

test('public resources use verified destinations without a GitHub Pages link', () => {
  assert(read('public-site.js').includes('https://ges-promohub.web.app/'));
  for (const name of ['index.html', 'public-site.js']) {
    const source = read(name);
    assert(!source.includes('alatipha.github.io'), name);
    assert(!source.includes('data-public-resource="pasco"'), name);
  }
});
