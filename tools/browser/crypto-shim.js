// The slice of Node's crypto that egodeath uses: randomBytes(n), with the
// Buffer methods called on its result (index access, readUInt16BE,
// readUInt32BE, toString('hex')). Backed by Web Crypto.
'use strict';

function randomBytes(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  b.readUInt16BE = function (o) { return ((this[o] << 8) | this[o + 1]) >>> 0; };
  b.readUInt32BE = function (o) {
    return ((this[o] << 24) | (this[o + 1] << 16) | (this[o + 2] << 8) | this[o + 3]) >>> 0;
  };
  b.toString = function (enc) {
    if (enc !== 'hex') throw new Error('crypto-shim: only hex encoding is supported');
    let s = '';
    for (let i = 0; i < this.length; i++) s += (this[i] < 16 ? '0' : '') + this[i].toString(16);
    return s;
  };
  return b;
}

module.exports = { randomBytes };
