// Entry: Word Story calls open() when the Speak Up pane shows, close() when it goes away.
import { mount, setActive, isActive } from "./mount.js";
const V = "4.0.0";
let app = null, loading = null, wanted = false;

async function load(host) {
  await mount(host, V);
  const [{ boot }, { getLocalFile }] = await Promise.all([import("./store.js"), import("./sxstore.js")]);
  if (!await boot(getLocalFile)) throw new Error("offline");
  app = await import("./app.js");
}
// throws when the data can't be loaded (first use while offline)
export async function open(host) {
  wanted = true;
  if (!app) { loading = loading || load(host).finally(() => { loading = null; }); await loading; }
  if (!wanted) return;
  const was = isActive(); setActive(true);
  if (!was) app.dispatch();
}
export function route() { if (app && isActive()) app.dispatch(); }
export function close() { wanted = false; if (!app || !isActive()) return; app.leave(); setActive(false); }
export async function settings() { if (app) (await import("./router.js")).go("/settings"); }
export async function flush() { if (app) await app.flush(); }
