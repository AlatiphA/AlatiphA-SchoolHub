const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture() {
  function element(tag) {
    const attrs = {}, listeners = {};
    return {
      tag, children: [], attrs, listeners, dataset: {},
      classList: { contains: name => name === 'password-field' && tag === 'existing', toggle() {} },
      setAttribute: (name, value) => { attrs[name] = value; },
      getAttribute: name => attrs[name] || '',
      addEventListener: (name, handler) => { listeners[name] = handler; },
      insertBefore(child, other) { this.children.splice(this.children.indexOf(other), 0, child); child.parentNode = this; child.parentElement = this; },
      append(child) { if (child.parentNode) child.parentNode.children = child.parentNode.children.filter(item => item !== child); this.children.push(child); child.parentNode = this; child.parentElement = this; },
      querySelector(selector) { return selector === '.secret-visibility-toggle' ? this.children.find(child => child.className === 'secret-visibility-toggle') : null; }
    };
  }
  const label = element('label');
  label.childNodes = [{ textContent: 'Confirm password' }];
  const input = element('input');
  input.type = 'password'; input.id = 'confirm'; input.value = 'private'; input.closest = () => label;
  label.append(input);
  const old = element('input'); old.type = 'password'; old.parentElement = element('existing'); old.closest = () => null;
  const root = { querySelectorAll: selector => selector === 'input[type="password"]' ? [input, old].filter(item => item.type === 'password') : [input, old].filter(item => item.dataset.secretVisibilityField) };
  const context = { window: {}, document: { ...root, createElement: element } };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync('secret-visibility.js', 'utf8'), context);
  return { input, old, label, context, root };
}

test('show and hide are per field, accessible and never change the entered value', () => {
  const f = fixture();
  const wrapper = f.input.parentElement;
  const button = wrapper.querySelector('.secret-visibility-toggle');
  assert.equal(button.type, 'button');
  assert.equal(button.attrs['aria-label'], 'Show Confirm password');
  assert.equal(button.attrs['aria-controls'], 'confirm');
  button.listeners.click();
  assert.equal(f.input.type, 'text');
  assert.equal(f.input.value, 'private');
  assert.equal(button.attrs['aria-pressed'], 'true');
  assert.equal(f.old.type, 'password');
  f.context.window.SchoolHubSecretVisibility.hideAll(f.root);
  assert.equal(f.input.type, 'password');
  assert.equal(button.attrs['aria-label'], 'Show Confirm password');
  f.context.window.SchoolHubSecretVisibility.enhance(f.root);
  assert.equal(f.input.parentElement, wrapper);
  assert.equal(wrapper.children.filter(item => item.className === 'secret-visibility-toggle').length, 1);
});

test('visibility controls cover parent, account, mail and PIN entry without saving secrets', () => {
  for (const page of ['index.html', 'parent.html', 'messaging.html']) {
    const html = fs.readFileSync(page, 'utf8');
    assert.match(html, /secret-visibility\.js/);
    assert.match(html, /secret-visibility\.css/);
  }
  for (const source of ['account-security.js', 'owner-account-security.js', 'school-mail-settings.js', 'app-4.js']) {
    assert.match(fs.readFileSync(source, 'utf8'), /SchoolHubSecretVisibility\?\.enhance/);
  }
  assert.match(fs.readFileSync('secret-visibility.css', 'utf8'), /width:44px;height:44px/);
  assert.doesNotMatch(fs.readFileSync('secret-visibility.js', 'utf8'), /localStorage|sessionStorage|indexedDB|fetch\(/);
});
