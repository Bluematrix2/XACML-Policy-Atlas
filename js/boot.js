// Setzt Design und Sprache vor dem ersten Rendern, damit die Seite nicht umspringt.
// Wird deshalb blockierend im <head> geladen.
(function() {
  var root  = document.documentElement;
  var theme = sessionStorage.getItem('xacml-theme');
  if (!theme) theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  root.setAttribute('data-theme', theme);

  var lang = sessionStorage.getItem('xacml-lang');
  if (!lang) {
    var browser = (navigator.language || 'de').slice(0, 2).toLowerCase();
    lang = ['de', 'en'].includes(browser) ? browser : 'de';
  }
  root.lang = lang;
})();
