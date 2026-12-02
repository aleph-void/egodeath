// Records the global names egodeath's keyword detection sees under Node
// (jsdom's window plus Node's globalThis), so the browser build makes the same
// rename/encode decisions as the CLI. Each name maps to ['f', prototypeProps]
// for functions, ['o', ownProps] for objects, or 0 for anything else.
'use strict';
const { JSDOM } = require('jsdom');

function describe(val) {
  try {
    if (typeof val === 'function') {
      return ['f', val.prototype ? Object.getOwnPropertyNames(val.prototype) : null];
    }
    if (val && typeof val === 'object') return ['o', Object.getOwnPropertyNames(val)];
  } catch { /* some properties throw on access */ }
  return 0;
}

function collect(win, out) {
  for (const name of Object.getOwnPropertyNames(win)) {
    if (name.startsWith('_') || Object.prototype.hasOwnProperty.call(out, name)) continue;
    let val;
    try { val = win[name]; } catch { out[name] = 0; continue; }
    out[name] = describe(val);
  }
}

module.exports = function snapshotGlobals() {
  const out = {};
  const win = new JSDOM('').window;
  try { collect(win, out); } finally { win.close(); }
  collect(globalThis, out);
  return out;
};
