const fs = require('node:fs');
const assert = require('node:assert/strict');

const read = name => fs.readFileSync(name, 'utf8');
const parent = read('parent-portal.css');
const support = read('support-chat.css');
const messaging = read('push-messaging.css');
const profile = read('ui-polish.css');

for (const name of ['parent-portal.css', 'support-chat.css', 'push-messaging.css', 'ui-polish.css', 'school-chat.css', 'school-chat.js']) {
  assert.equal(read(name), read(`public/${name}`), `${name} must match its deployed copy`);
}

assert.doesNotMatch(parent, /^:root\{color-scheme:light/m, 'embedded Parent Portal must not force the whole app into light controls');
assert.match(parent, /body\.parent-portal-page\{color-scheme:light/, 'standalone Parent Portal keeps light controls');
assert.match(parent, /#app #parentPortalManager\{[^}]*--pp-ink:var\(--paper\)/, 'embedded Parent Portal uses the active text color');
assert.match(parent, /#app #parentPortalManager \.parent-card\{[^}]*background:var\(--surface\);color:var\(--paper\)/);
assert.match(parent, /#app #parentPortalManager :is\(input,select\)\{[^}]*color:var\(--paper\)/);
assert.match(messaging, /\.sh-message-card\{color:var\(--paper/);
assert.match(profile, /\.my-staff-profile\{[^}]*background:var\(--surface\);color:var\(--paper\)/);

for (const file of ['support-chat.js', 'owner-support.js']) {
  const source = read(file);
  assert.match(source, /aria-label[^\n]*Support chat/, `${file} launcher needs an accessible name`);
  assert.doesNotMatch(source, /<span>Support(?: chats)?<\/span>/, `${file} launcher must remain icon-only`);
}
assert.match(support, /\.support-chat-launch,\.owner-support-launcher\{[^}]*width:44px;height:44px/);
assert.match(support, /\.support-chat-launch,\.owner-support-launcher\{[^}]*background:var\(--gold/);
assert.match(support, /\.owner-support-launcher\{position:fixed;/, 'owner chat launcher stays attached to the viewport');
assert.doesNotMatch(support, /\.support-chat-launch,\.owner-support-launcher\{position:relative\}/, 'badge positioning must not move the owner launcher into page flow');
const schoolChat = read('school-chat.css');
assert.match(schoolChat, /\.school-chat-app,#parentChatPanel\{[^}]*--school-chat-bg:var\(--surface/);
assert.match(schoolChat, /\.school-chat-inbox,\.school-chat-thread,#parentChatPanel\{background:var\(--school-chat-bg\);color:var\(--school-chat-ink\)/);

console.log('Theme contrast and support launchers: PASS');
