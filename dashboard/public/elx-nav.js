/* Elyon dashboard shell — mobile menu (2026-11-06).
   On phones the left menu (#elx-sidebar, elyon-app.css) slides in with ☰ but
   nothing closed it again: after choosing a page it stayed over the screen and
   blocked everything. This closes it after a choice, on a tap on the backdrop,
   on Escape and on Back, and keeps the page behind from scrolling while open.
   Self-contained: works with every page that has the shell, no CSS changes. */
(function () {
  if (window.__elxNav) return;
  window.__elxNav = true;
  function init() {
    var sb = document.getElementById('elx-sidebar');
    if (!sb) return;
    var css = document.createElement('style');
    css.textContent = '.elx-scrim{display:none}' +
      '@media(max-width:860px){.elx-scrim{display:block;position:fixed;inset:0;z-index:999;background:rgba(15,28,38,.42);' +
      'opacity:0;pointer-events:none;transition:opacity .25s ease}.elx-sidebar.open~.elx-scrim{opacity:1;pointer-events:auto}' +
      'body.elx-nav-open{overflow:hidden}.elx-sidebar.open{overflow-y:auto;-webkit-overflow-scrolling:touch}}';
    document.head.appendChild(css);
    var scrim = document.createElement('div');
    scrim.className = 'elx-scrim';
    scrim.setAttribute('aria-hidden', 'true');
    sb.parentNode.insertBefore(scrim, sb.nextSibling);
    var mq = window.matchMedia('(max-width: 860px)');
    function sync() {
      var open = sb.classList.contains('open');
      document.body.classList.toggle('elx-nav-open', open && mq.matches);
      var burgers = document.querySelectorAll('.elx-burger');
      for (var i = 0; i < burgers.length; i++) burgers[i].setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    function close() { if (sb.classList.contains('open')) sb.classList.remove('open'); sync(); }
    if (window.MutationObserver) new MutationObserver(sync).observe(sb, { attributes: true, attributeFilter: ['class'] });
    scrim.addEventListener('click', close);
    // any choice in the menu (a page, Docs, Logout…) closes it on a phone —
    // menu items are buttons on /admin and clickable <div class="tab"> on /manager and /node
    sb.addEventListener('click', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('button, a, [onclick], [data-tab], [data-tabid], .tab, .nav-btn') : null;
      if (t && mq.matches) setTimeout(close, 0);
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' || e.key === 'Esc') close(); });
    window.addEventListener('popstate', close);
    window.addEventListener('hashchange', close);
    var onWide = function () { if (!mq.matches) close(); };
    if (mq.addEventListener) mq.addEventListener('change', onWide); else if (mq.addListener) mq.addListener(onWide);
    sync();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
