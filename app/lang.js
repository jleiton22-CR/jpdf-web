// The app's language: the one picked in the menu, else the site's ES/EN choice, else the browser's.
// In a file because the app page allows no inline scripts.
(function () {
  var me = document.currentScript, here = me.dataset.here, root = me.dataset.root, codes = me.dataset.langs.split(",");
  var page = function (code) { return root + (code === "en" ? "" : code + "/") + "app/"; };
  var read = function (key) { try { var v = localStorage.getItem(key); return codes.indexOf(v) < 0 ? null : v; } catch (e) { return null; } };
  var write = function (key, v) { try { localStorage.setItem(key, v); } catch (e) {} };

  document.addEventListener("change", function (event) {
    var menu = event.target;
    if (menu.id !== "lang") return;
    var code = menu.value;
    menu.value = here; // stays right if the visitor keeps the page because of unsaved changes
    location.assign(page(code) + "?lang=" + code);
  });

  var q = /[?&]lang=([a-z]{2})/.exec(location.search);
  if (q && codes.indexOf(q[1]) >= 0) {
    write("jg-app-lang", q[1]);
    // The rest of the site only knows these two.
    if (q[1] === "en" || q[1] === "es") write("jg-lang", q[1]);
    history.replaceState(null, "", location.pathname);
    return;
  }
  var browser = function () {
    var list = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || ""];
    for (var i = 0; i < list.length; i++) {
      var code = String(list[i]).toLowerCase().split("-")[0];
      if (code === "no" || code === "nn") code = "nb";
      if (codes.indexOf(code) >= 0) return code;
    }
    return "en";
  };
  // Only the main address chooses; an address with a language in it keeps that language.
  if (here !== "en") return;
  var want = read("jg-app-lang") || read("jg-lang") || browser();
  if (want !== here) location.replace(page(want) + location.hash);
})();
