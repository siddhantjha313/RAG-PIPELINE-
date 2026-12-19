// Runs before first paint so the right theme is applied without a flash.
// Order of precedence: the user's saved choice, then the system preference (prefers-color-scheme).
(function () {
  var theme = null;
  try {
    var saved = localStorage.getItem("sidsagent.theme");
    if (saved === "light" || saved === "dark") theme = saved;
  } catch (e) { /* storage unavailable: fall through to system preference */ }
  if (!theme) {
    theme = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  document.documentElement.setAttribute("data-theme", theme);
})();
