/* Public information uses the existing SchoolHub shell and install helper. */
(function () {
  'use strict';
  const resources = Object.freeze({
    promo: 'https://ges-promohub.web.app/',
    guide: 'complete-user-guide.html'
  });
  const onLanding = !!document.getElementById('publicLanding');
  const sectionLink = id => (onLanding ? '#' : 'index.html#') + id;
  document.querySelectorAll('[data-public-footer]').forEach(footer => {
    footer.innerHTML = `<div class="public-footer-inner">
      <div class="public-footer-brand"><img src="icon-192.png" width="48" height="48" alt=""><div><strong>AlatiphA SchoolHub</strong><p>Empowering schools through smart, reliable and accessible technology.</p></div></div>
      <div class="public-footer-links">
        <nav class="public-footer-group" aria-label="Company"><h2>Company</h2><a href="${sectionLink('pricing')}">Pricing</a><a href="${sectionLink('about')}">About Us</a><a href="${sectionLink('contact')}">Contact Us</a><a href="${sectionLink('contact')}">Support</a><a href="faq.html">FAQ</a><button type="button" data-public-install data-public-install-footer>Install App</button></nav>
        <nav class="public-footer-group" aria-label="Resources"><h2>Resources</h2><a data-public-resource="promo" href="${resources.promo}">GES Promotion Past Questions</a><a data-public-resource="guide" href="${resources.guide}">SchoolHub User Guide</a></nav>
        <nav class="public-footer-group" aria-label="Legal"><h2>Legal</h2><a href="privacy.html">Privacy Policy</a><a href="terms.html">Terms of Service</a><a href="refund.html">Refund Policy</a></nav>
      </div>
      <div class="public-footer-bottom"><small>Developed by Abdul-Latif Ahmed<br>© All Rights Reserved · AlatiphA Multimedia</small></div>
    </div>`;
  });
  document.querySelectorAll('[data-public-resource]').forEach(link => {
    const url = resources[link.dataset.publicResource];
    if (url) link.href = url;
  });
  document.querySelector('.public-preview img')?.addEventListener('error', event => {
    event.currentTarget.closest('.public-preview').hidden = true;
  });

  const menu = document.getElementById('publicMenuButton');
  const nav = document.getElementById('publicNav');
  const updatesMenu = document.getElementById('updates');
  function closeMenu() {
    if (!menu || !nav) return;
    menu.setAttribute('aria-expanded', 'false');
    nav.classList.remove('is-open');
    if (updatesMenu) updatesMenu.open = false;
  }
  menu?.addEventListener('click', () => {
    const open = menu.getAttribute('aria-expanded') !== 'true';
    menu.setAttribute('aria-expanded', String(open));
    nav.classList.toggle('is-open', open);
  });
  nav?.addEventListener('click', event => { if (event.target.closest('a,button') && !event.target.closest('.public-updates-menu')) closeMenu(); });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && updatesMenu?.open) {
      updatesMenu.open = false; updatesMenu.querySelector('summary')?.focus(); return;
    }
    if (event.key === 'Escape' && menu?.getAttribute('aria-expanded') === 'true') {
      closeMenu(); menu.focus();
    }
  });

  const themeButton = document.getElementById('publicThemeButton');
  function refreshThemeLabel() {
    const value = localStorage.getItem('arc_theme') || 'system';
    if (themeButton) { themeButton.textContent = 'Theme: ' + value; themeButton.setAttribute('aria-label', 'Theme: ' + value + '. Change theme'); }
  }
  themeButton?.addEventListener('click', () => {
    // Use the app's existing theme control so its meta color and icon stay in sync.
    const appButton = document.getElementById('themeToggle');
    if (appButton) appButton.click();
    refreshThemeLabel();
  });
  refreshThemeLabel();

  function refreshInstallButtons() {
    const installed = window.SchoolHubInstall?.isInstalled();
    document.querySelectorAll('[data-public-install]').forEach(button => {
      const footerButton = button.hasAttribute('data-public-install-footer');
      button.hidden = !!installed && !footerButton;
      button.disabled = !!installed;
      if (footerButton) button.textContent = installed ? 'Installed app' : 'Install App';
    });
  }
  document.querySelectorAll('[data-public-install]').forEach(button => button.addEventListener('click', () => window.SchoolHubInstall?.prompt()));
  window.addEventListener('appinstalled', () => setTimeout(refreshInstallButtons, 0));
  window.addEventListener('load', refreshInstallButtons);
})();
