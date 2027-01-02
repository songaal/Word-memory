// Speak Up lives in a shadow root inside Word Story's Speak tab, so the two style sheets and ids never mix.
// mount() builds it; the other modules read these bindings when they are imported afterwards.
export let root = null, B = null;          // the shadow root, and the element that plays the part of <body>
let host = null, active = false;
export const $ = id => root.getElementById(id);
export const isActive = () => active;
export const setActive = on => { active = on; if (!on) setFull(false); };
export const setFull = on => host.classList.toggle("full", !!on && active);   // player / test / info cover the whole app

export async function mount(el, v) {
  if (root) return;
  const text = async f => { const r = await fetch(`/speakup/${f}?v=${v}`); if (!r.ok) throw new Error(f); return r.text(); };
  const [css, html, { applyStatic }] = await Promise.all([text("style.css"), text("view.html"), import("./i18n.js")]);
  host = el;
  root = el.shadowRoot || el.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${css}</style><div class="suroot v-lib">${html}</div>`;
  B = root.querySelector(".suroot");
  applyStatic(root);   // view.html is written in Korean; translate before it shows, not after the data has loaded
}
