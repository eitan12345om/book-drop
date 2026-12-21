function initThemeToggle() {
  var btn = document.getElementById('theme-toggle');
  if (!btn) {
    return;
  }

  function update() {
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    var label = window.t(dark ? 'common.theme.switchToLight' : 'common.theme.switchToDark');
    btn.setAttribute('aria-label', label);
    btn.setAttribute('title', label);
  }

  btn.addEventListener('click', function () {
    var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
      localStorage.setItem('theme', next);
    } catch (_) {}
    update();
  });

  update();
}

document.addEventListener('DOMContentLoaded', initThemeToggle);
