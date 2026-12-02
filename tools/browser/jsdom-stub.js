// Browser stand-in for jsdom. src/keywords.ts only reads the names on a fresh
// window (and their prototype / own property names), so this rebuilds an object
// of that shape from the snapshot taken under Node at build time
// (snapshot-globals.js, injected by webpack as __EGODEATH_GLOBALS__).
'use strict';
/* global __EGODEATH_GLOBALS__ */

function define(target, name, value) {
  Object.defineProperty(target, name, { value: value, writable: true, configurable: true, enumerable: true });
}

function propsObject(names) {
  const o = Object.create(null);
  for (let i = 0; i < names.length; i++) define(o, names[i], undefined);
  return o;
}

function buildWindow() {
  const win = Object.create(null);
  const snap = __EGODEATH_GLOBALS__;
  for (const name of Object.keys(snap)) {
    const d = snap[name];
    let val;
    if (d && d[0] === 'f') {
      val = function () {};
      val.prototype = d[1] ? propsObject(d[1]) : undefined;
    } else if (d && d[0] === 'o') {
      val = propsObject(d[1]);
    } else {
      val = undefined;
    }
    define(win, name, val);
  }
  // Not a snapshot name (keywords.ts skips nothing it shouldn't): keep last so
  // a real `close` entry above can't leave the window without one.
  Object.defineProperty(win, 'close', { value: function () {}, enumerable: false });
  return win;
}

let cached = null;
class JSDOM {
  get window() {
    if (!cached) cached = buildWindow();
    return cached;
  }
}

module.exports = { JSDOM };
