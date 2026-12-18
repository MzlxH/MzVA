(function () {
  try {
    var t = window.api && window.api.app && window.api.app.initialTheme;
    document.documentElement.dataset.theme = t === 'light' ? 'light' : 'dark';
  } catch (e) {
    document.documentElement.dataset.theme = 'dark';
  }
})();
