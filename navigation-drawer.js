// The drawer reuses SchoolHub's existing views, profile controls and handlers.
(function () {
  'use strict';
  const drawer = document.getElementById('schoolHubDrawer');
  const toggle = document.getElementById('schoolHubMenuBtn');
  const closeButton = document.getElementById('schoolHubDrawerClose');
  const backdrop = document.getElementById('schoolHubDrawerBackdrop');
  const nav = document.getElementById('schoolHubDrawerNav');
  const profileHost = document.getElementById('schoolHubDrawerProfileHost');
  const profileMenu = document.querySelector('.topbar .profile-menu');
  if (!drawer || !toggle || !closeButton || !backdrop || !nav || !profileHost || !profileMenu) return;
  profileHost.append(profileMenu);
  const profileButton = document.getElementById('profileBtn');
  const identity = drawer.querySelector('.schoolhub-drawer-identity');
  if (profileButton && identity) profileButton.prepend(identity);
  const extras = document.getElementById('schoolHubDrawerExtras');
  const installButton = document.getElementById('schoolHubDrawerInstall');
  const syncBadge = document.getElementById('syncStatusBtn');
  function refreshInstallVisibility() {
    if (installButton) installButton.hidden = window.SchoolHubInstall?.isInstalled?.() ??
      (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true);
  }
  function showSyncState() {
    if (!syncBadge) return;
    const visible = !syncBadge.classList.contains('hidden');
    const waiting = visible && typeof pendingSyncCountForCurrentSchool === 'function' && pendingSyncCountForCurrentSchool() > 0;
    const attention = waiting || (visible && syncBadge.dataset.state === 'error');
    toggle.classList.toggle('has-sync-alert', attention);
    toggle.title = attention ? 'Sync needs your attention' : '';
    const state = document.getElementById('schoolHubDrawerSyncState');
    if (state) state.textContent = visible ? syncBadge.textContent : '';
  }
  if (syncBadge && typeof MutationObserver === 'function') {
    new MutationObserver(showSyncState).observe(syncBadge, {attributes:true, childList:true, characterData:true, subtree:true});
  }
  showSyncState();
  window.addEventListener('appinstalled', () => { if (installButton) installButton.hidden = true; });

  const groups = [
    ['Main navigation', ['home', 'admissions', 'students', 'attendance', 'grades', 'remarks', 'reports']],
    ['School management', ['staff', 'manage-teachers', 'classes', 'subjects', 'setup']],
    ['School operations', ['fees', 'operations', 'school-calendar', 'communications', 'parent-portal', 'school-chat', 'activity', 'history']],
    ['Administration and support', ['supervision', 'billing', 'outgoing-mail', 'app-settings', 'help-about']]
  ];
  const labels = {home:'Home','school-chat':'Parent chat','outgoing-mail':'Outgoing email','app-settings':'Settings','help-about':'Help & About'};
  const icons = {home: floatingPillIcon('home'), 'school-chat':floatingPillIcon('profile'), 'outgoing-mail':'<svg viewBox="0 0 24 24"><path d="M3 6h18v12H3zM3 7l9 7 9-7"/></svg>', 'app-settings':'<svg viewBox="0 0 24 24"><path d="M4 7h16M4 17h16M8 4v6M16 14v6"/></svg>', 'help-about':'<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9 9a3 3 0 0 1 6 0c0 2-3 2-3 4M12 17h.01"/></svg>'};
  const cards = new Map(QUICK_ACCESS_CARDS.map(card => [card.view, card]));
  const desktopDrawerWidth = 1100;
  let firstReadyOpen = false;
  let renderedDestinations = '';

  function allowed(view) {
    if (isTeacher() && ['setup', 'admissions', 'staff', 'classes', 'subjects', 'billing', 'manage-teachers', 'communications', 'outgoing-mail'].includes(view)) return false;
    if (view === 'fees' && !canCollectSchoolFees()) return false;
    if (['parent-portal', 'school-chat'].includes(view) && !(isHeadTeacher() || isTeacher())) return false;
    if (view === 'outgoing-mail' && !isHeadTeacher()) return false;
    if (view === 'billing' && !isHeadTeacher()) return false;
    const card = cards.get(view);
    if (card?.headteacherOnly && !isHeadTeacher() && !(view === 'staff' && isActiveGuest()) && !(view === 'fees' && canCollectSchoolFees())) return false;
    return true;
  }

  function updateIdentity() {
    const auth = typeof firebase !== 'undefined' && firebase.auth ? firebase.auth().currentUser : null;
    const email = auth?.email || currentUserData?.email || '';
    const staff = currentUid ? DB.get(KEYS.staff, []).find(item => item.userUid === currentUid) : null;
    const name = staff?.name || currentUserData?.name || auth?.displayName || email.split('@')[0] || 'Guest trial';
    const role = isHeadTeacher() ? 'Head Teacher' : isTeacher() ? 'Teacher' : 'Guest';
    document.getElementById('schoolHubDrawerName').textContent = name;
    document.getElementById('schoolHubDrawerRole').textContent = role;
    document.getElementById('schoolHubDrawerEmail').textContent = email || (role === 'Guest' ? 'Saved on this device' : '');
    document.getElementById('schoolHubDrawerAvatar').textContent = name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0].toUpperCase()).join('') || 'SH';
  }

  function refresh(activeView = currentVisibleViewName()) {
    if (FIREBASE_ENABLED && (!sessionReady || !sessionDataReady)) return;
    updateIdentity();
    const visibleGroups = groups.map(([title, destinations]) => [title, destinations.filter(allowed)]).filter(([, destinations]) => destinations.length);
    const visibilityKey = visibleGroups.map(([title, destinations]) => `${title}:${destinations.join(',')}`).join('|');
    if (visibilityKey !== renderedDestinations) {
      nav.replaceChildren();
      for (const [title, destinations] of visibleGroups) {
        const section = document.createElement('section');
        section.className = 'schoolhub-drawer-group';
        const heading = document.createElement('h2');
        heading.textContent = title;
        section.append(heading);
        for (const view of destinations) {
          const card = cards.get(view);
          const button = document.createElement('button');
          button.type = 'button';
          button.dataset.view = view;
          button.className = 'schoolhub-drawer-link';
          button.innerHTML = `<span class="schoolhub-drawer-icon" aria-hidden="true">${card ? `<svg viewBox="0 0 24 24">${card.icon}</svg>` : icons[view] || ''}</span><span>${labels[view] || card?.title || view}</span>`;
          section.append(button);
        }
        nav.append(section);
      }
      if (extras) nav.append(extras);
      renderedDestinations = visibilityKey;
    }
    refreshInstallVisibility();
    nav.querySelectorAll('button[data-view]').forEach(button => {
      const active = button.dataset.view === activeView;
      button.classList.toggle('active', active);
      if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
    });
    if (!firstReadyOpen) {
      firstReadyOpen = true;
      let saved = '';
      try { saved = localStorage.getItem('schoolhub_drawer_open_v1') || ''; } catch (_) {}
      if (window.innerWidth >= desktopDrawerWidth && saved !== 'closed') open({focus:false,save:false});
    }
  }

  function open({focus = true, save = true, profile = false} = {}) {
    if (FIREBASE_ENABLED && (!sessionReady || !sessionDataReady)) return;
    refreshProfileMenu();
    refresh();
    drawer.inert = false;
    drawer.setAttribute('aria-hidden', 'false');
    if (window.innerWidth < desktopDrawerWidth) { drawer.setAttribute('role', 'dialog'); drawer.setAttribute('aria-modal', 'true'); }
    backdrop.hidden = false;
    document.body.classList.add('schoolhub-drawer-open');
    toggle.setAttribute('aria-expanded', 'true');
    toggle.setAttribute('aria-label', 'Close navigation');
    if (save && window.innerWidth >= desktopDrawerWidth) try { localStorage.setItem('schoolhub_drawer_open_v1', 'open'); } catch (_) {}
    if (profile) {
      document.getElementById('profileDropdown').classList.remove('hidden');
      document.getElementById('profileBtn').setAttribute('aria-expanded', 'true');
      if (focus) document.getElementById('profileCloseBtn').focus();
    } else if (focus) closeButton.focus();
  }

  function close({focus = true, save = true} = {}) {
    document.getElementById('profileDropdown').classList.add('hidden');
    if (profileButton) profileButton.setAttribute('aria-expanded', 'false');
    drawer.inert = true;
    drawer.setAttribute('aria-hidden', 'true');
    drawer.removeAttribute('role');
    drawer.removeAttribute('aria-modal');
    backdrop.hidden = true;
    document.body.classList.remove('schoolhub-drawer-open');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', 'Open navigation');
    if (save && window.innerWidth >= desktopDrawerWidth) try { localStorage.setItem('schoolhub_drawer_open_v1', 'closed'); } catch (_) {}
    if (focus) toggle.focus();
  }

  toggle.addEventListener('click', () => document.body.classList.contains('schoolhub-drawer-open') ? close() : open());
  closeButton.addEventListener('click', () => close());
  backdrop.addEventListener('click', () => close());
  nav.addEventListener('click', event => {
    const button = event.target.closest('button[data-view]');
    if (!button || !allowed(button.dataset.view)) return;
    const view = button.dataset.view;
    if (view === 'home') goHomeFromSubView(); else showView(view);
    if (window.innerWidth < desktopDrawerWidth) {
      close({focus:false,save:false});
      const visible = currentVisibleViewName();
      const heading = document.querySelector(`#view-${visible} h2, #view-${visible} h1`);
      if (heading) { heading.tabIndex = -1; heading.focus({preventScroll:true}); }
    }
  });
  drawer.addEventListener('click', event => {
    const action = event.target.closest('[data-drawer-action]');
    if (action) {
      document.getElementById(action.dataset.drawerAction)?.click();
      close({focus:false,save:false});
    } else if (event.target.closest('#profileDropdown button:not(#profileCloseBtn)')) {
      queueMicrotask(() => close({focus:false,save:false}));
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && document.body.classList.contains('schoolhub-drawer-open') && document.getElementById('profileDropdown').classList.contains('hidden')) close();
    if (event.key !== 'Tab' || window.innerWidth >= desktopDrawerWidth || !document.body.classList.contains('schoolhub-drawer-open')) return;
    const focusable = [...drawer.querySelectorAll('button:not([disabled]),a[href]')].filter(item => item.getClientRects().length && !item.closest('.hidden'));
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  window.addEventListener('resize', () => {
    if (!document.body.classList.contains('schoolhub-drawer-open')) return;
    backdrop.hidden = false;
    if (window.innerWidth < desktopDrawerWidth) { drawer.setAttribute('role', 'dialog'); drawer.setAttribute('aria-modal', 'true'); }
    else { drawer.removeAttribute('role'); drawer.removeAttribute('aria-modal'); }
  });
  window.refreshSchoolHubDrawer = refresh;
  window.openSchoolHubDrawer = open;
  window.closeSchoolHubDrawer = close;
  if (!FIREBASE_ENABLED) refresh();
  document.addEventListener('DOMContentLoaded', () => refresh());
})();
