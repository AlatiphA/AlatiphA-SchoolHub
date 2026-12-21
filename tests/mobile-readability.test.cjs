'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const css = fs.readFileSync('style-3.css', 'utf8');
const palette = selector => {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `${selector} palette exists`);
  const body = css.slice(start + selector.length).split('}')[0];
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map(match => [match[1], match[2]]));
};
const lightness = hex => {
  const channels = hex.slice(1).match(/../g).map(part => parseInt(part, 16) / 255)
    .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
  return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
};
const contrast = (a, b) => {
  const values = [lightness(a), lightness(b)].sort((x, y) => y - x);
  return (values[0] + .05) / (values[1] + .05);
};

test('small text colours meet 4.5:1 against their light and dark card surfaces', () => {
  for (const colors of [palette(':root{'), palette(':root[data-theme="light"]{')]) {
    for (const foreground of ['paper', 'muted', 'red', 'gold']) {
      for (const background of ['surface', 'surface-alt']) {
        assert.ok(contrast(colors[foreground], colors[background]) >= 4.5,
          `${foreground} on ${background} contrast is ${contrast(colors[foreground], colors[background]).toFixed(2)}:1`);
      }
    }
  }
});

test('primary and pressed button labels meet 4.5:1 in both themes', () => {
  for (const colors of [palette(':root{'), palette(':root[data-theme="light"]{')]) {
    for (const background of ['gold', 'gold-dim']) {
      assert.ok(contrast(colors['on-accent'], colors[background]) >= 4.5,
        `button text on ${background} contrast is ${contrast(colors['on-accent'], colors[background]).toFixed(2)}:1`);
    }
  }
});
