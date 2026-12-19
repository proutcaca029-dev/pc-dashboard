(function () {
  try {
    var saved = localStorage.getItem('pc_dashboard_theme');
    var theme = (saved === 'light' || saved === 'dark') ? saved : (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    document.documentElement.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f2f5f9' : '#0b0e14');
  } catch (e) { /* stockage bloque : theme par defaut */ }
})();