// Web Worker that runs egodeath for the site's playground. Receives
// { id, code, targetTokens, stubConsole, cspSafe } and replies { id, ok, output, ms } or
// { id, ok: false, error }. Obfuscation runs here so the page stays responsive.
'use strict';
const { obfuscate } = require('../../dist/index.js');

self.onmessage = function (e) {
  const msg = e.data || {};
  const start = Date.now();
  try {
    const output = obfuscate(String(msg.code), {
      targetTokens: msg.targetTokens,
      stubConsole: msg.stubConsole !== false,
      cspSafe: msg.cspSafe === true,
    });
    self.postMessage({ id: msg.id, ok: true, output: output, ms: Date.now() - start });
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: (err && err.message) || String(err) });
  }
};
