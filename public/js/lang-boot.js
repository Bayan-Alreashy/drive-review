// Classic script loaded in <head>: sets <html lang dir> from the saved or device language before the
// first paint, so an English page never flashes right to left. Same rule as js/i18n.js.
(function () {
  var lang = null;
  try {
    lang = localStorage.getItem("dr.lang");
  } catch (e) {
    /* storage blocked */
  }
  if (lang !== "ar" && lang !== "en") lang = /^ar/i.test(navigator.language || "") ? "ar" : "en";
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
})();
