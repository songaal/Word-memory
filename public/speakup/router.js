// Addresses inside Word Story: /speak + the path Speak Up always used
//   /speak/dlg · /speak/sx · /speak/dlg/<id>[/play] · /speak/sx/<training>[/<chapter>[/<item>[/test]]] · /speak/settings
// history.state.d = depth, so back() stays inside the app after a deep link. Word Story owns popstate and calls dispatch().
let handler = null;
const depth = () => (history.state && history.state.d) || 0;
const pathNow = () => location.pathname.replace(/^\/speak/, "") || "/";
export function go(path, { replace = false } = {}) {
  const u = "/speak" + path, d = replace ? depth() : depth() + 1;
  history[replace ? "replaceState" : "pushState"]({ d, u }, "", u);
  dispatch();
}
export function back(fallback) { if (depth() > 0) history.back(); else go(fallback, { replace: true }); }
export function onRoute(fn) { handler = fn; }
export function dispatch() {
  if (!/^\/speak(\/|$)/.test(location.pathname)) return;
  window.wmSpeak.onNav();
  if (handler) handler(pathNow().split("/").filter(Boolean).map(decodeURIComponent));
}
