'use strict';

// Keep visibility local to each field. No secret value is copied or stored here.
(() => {
  const eye = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';

  function setVisible(input, button, visible) {
    input.type = visible ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(visible));
    button.setAttribute('aria-label', `${visible ? 'Hide' : 'Show'} ${button.dataset.secretName}`);
    button.title = button.getAttribute('aria-label');
    button.classList.toggle('showing', visible);
  }

  function enhance(root = document) {
    root.querySelectorAll('input[type="password"]').forEach(input => {
      if (input.dataset.secretVisibilityField || input.parentElement?.classList.contains('password-field')) return;
      const label = input.closest('label');
      const name = (input.getAttribute('aria-label') || label?.childNodes[0]?.textContent || input.placeholder || 'password').trim().replace(/\s+/g, ' ');
      const wrapper = document.createElement('span');
      wrapper.className = 'secret-visibility-field';
      input.parentNode.insertBefore(wrapper, input);
      wrapper.append(input);
      input.dataset.secretVisibilityField = 'true';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secret-visibility-toggle';
      button.dataset.secretName = name;
      button.innerHTML = eye;
      if (input.id) button.setAttribute('aria-controls', input.id);
      setVisible(input, button, false);
      button.addEventListener('click', () => setVisible(input, button, input.type === 'password'));
      wrapper.append(button);
    });
  }

  function hideAll(root = document) {
    root.querySelectorAll('input[data-secret-visibility-field]').forEach(input => {
      const button = input.parentElement?.querySelector('.secret-visibility-toggle');
      if (button) setVisible(input, button, false);
    });
  }

  window.SchoolHubSecretVisibility = { enhance, hideAll };
  enhance();
})();
