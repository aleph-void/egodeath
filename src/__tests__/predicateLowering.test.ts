// Wrap the pass in a call-through mock so the budget-gate tests can count
// invocations; SWC's CommonJS exports are getters that jest.spyOn can't patch.
jest.mock('../transforms/predicateLowering', () => {
  const actual = jest.requireActual('../transforms/predicateLowering');
  return { ...actual, applyPredicateLowering: jest.fn(actual.applyPredicateLowering) };
});

import { applyPredicateLowering } from '../transforms/predicateLowering';
import { obfuscate } from '../obfuscator';
import { computeBloatBudget, DEFAULT_OPTIONS } from '../options';
import * as recast from 'recast';
import * as vm from 'vm';

const babelParser = require('../babelParser');
const passMock = applyPredicateLowering as jest.MockedFunction<typeof applyPredicateLowering>;

function parse(code: string): any {
  return recast.parse(code, { parser: babelParser });
}

/** Parse, apply the pass, print, and reparse to prove the output is valid. */
function transform(code: string): { out: string; lowered: number; ast: any } {
  const ast = parse(code);
  const lowered = applyPredicateLowering(ast);
  const out = recast.print(ast).code;
  return { out, lowered, ast: parse(out) };
}

const wrap = (body: string) => `module.exports = function (x) { const n = x & 7; ${body} };`;
const ifSpelling = (set: number[]) =>
  `if (${set.map((k) => `n === ${k}`).join(' || ')}) return true; return false;`;
const switchSpelling = (set: number[]) =>
  `switch (n) { ${set.map((k) => `case ${k}:`).join(' ')} return true; default: return false; }`;

const IF_EXAMPLE = 'if (n===1||n===4||n===6) return true; return false;';
const SWITCH_EXAMPLE = 'switch(n){case 1:case 4:case 6:return true; default:return false;}';

const METADATA = new Set([
  'loc', 'start', 'end', 'range', 'extra', 'tokens', 'original',
  'comments', 'leadingComments', 'trailingComments', 'innerComments',
]);

/** A node tree with locations, comments and printer metadata removed. */
function strip(node: any): any {
  if (Array.isArray(node)) return node.map(strip);
  if (node === null || typeof node !== 'object') return node;
  const out: any = {};
  for (const key of Object.keys(node).sort()) {
    if (!METADATA.has(key)) out[key] = strip(node[key]);
  }
  return out;
}

/** The exported function's body statements after the pass, stripped. */
function loweredBody(body: string): any {
  const ast = parse(wrap(body));
  expect(applyPredicateLowering(ast)).toBe(1);
  return strip(ast.program.body[0].expression.right.body.body);
}

/** The mask literal of a lowered body: `return ((mask >>> n) & 1) === 1`. */
function maskOf(body: string): number {
  return loweredBody(body)[1].argument.left.left.left.value;
}

type Outcome = { value?: unknown; error?: string; coercions: number };

/** Inputs covering the domain and the coercion paths the ticket names. */
const INPUTS: Array<[string, string]> = [
  ...[0, 1, 2, 3, 4, 5, 6, 7].map((k): [string, string] => [`${k}`, `${k}`]),
  ['-1', '-1'], ['-6', '-6'], ['-8', '-8'], ['2.5', '2.5'], ['-3.75', '-3.75'], ['9', '9'],
  ['NaN', 'NaN'], ['Infinity', 'Infinity'], ['2 ** 40 + 5', '2 ** 40 + 5'], ['"6"', '"6"'],
  ['null', 'null'], ['undefined', 'undefined'],
  ['counting object', '{ valueOf() { coercions++; return 12; } }'],
  ['throwing object', '{ valueOf() { coercions++; throw new RangeError("v"); } }'],
  ['Symbol', 'Symbol("s")'],
  ['BigInt', '4n'],
];

/**
 * Evaluate `code` as a CommonJS module in a fresh context and call the
 * export once with the given input expression. A thrown error is reduced
 * to its constructor name because each context has its own realm.
 */
function call(code: string, input: string): Outcome {
  const module = { exports: {} as any };
  const context = vm.createContext({ module, exports: module.exports, coercions: 0 });
  vm.runInContext(code, context, { timeout: 2000 });
  context.__input = vm.runInContext(`(${input})`, context);
  try {
    const value = vm.runInContext('module.exports(__input)', context, { timeout: 2000 });
    return { value, coercions: context.coercions };
  } catch (e: any) {
    return { error: e && e.constructor && e.constructor.name, coercions: context.coercions };
  }
}

describe('applyPredicateLowering', () => {
  it('lowers the ticket example to the 82 mask for either spelling', () => {
    for (const body of [IF_EXAMPLE, SWITCH_EXAMPLE]) {
      const { out, lowered, ast } = transform(wrap(body));
      expect(lowered).toBe(1);
      expect(out).toContain('const n = x & 7;');
      expect(out).toContain('return (82 >>> n & 1) === 1;');
      expect(out).not.toMatch(/switch|if|true|false/);
      const stmts = ast.program.body[0].expression.right.body.body;
      expect(stmts.map((s: any) => s.type)).toEqual(['VariableDeclaration', 'ReturnStatement']);
    }
  });

  it('keeps the original declaration node of the masked local', () => {
    const ast = parse(wrap(SWITCH_EXAMPLE));
    const fn = ast.program.body[0].expression.right;
    const decl = fn.body.body[0];
    applyPredicateLowering(ast);
    expect(fn.body.body[0]).toBe(decl);
  });

  it('emits identical structure for equivalent sets, whatever the spelling or order', () => {
    const reference = loweredBody(IF_EXAMPLE);
    const equivalents = [
      SWITCH_EXAMPLE,
      'if (n === 6 || n === 1 || n === 4) return true; return false;',
      'if (1 === n || (n === 4 || 6 === n)) { return true; } return false;',
      'if (n === 4 || n === 4 || n === 1 || n === 6) return true; return false;',
      'switch (n) { case 6: case 4: case 1: return true; default: return false; }',
      'switch (n) { case 4: case 1: case 6: case 1: return true; default: return false; }',
      'switch (n) { case 0x1: case 4: case 6: return true; default: return false; }',
    ];
    for (const body of equivalents) expect(loweredBody(body)).toEqual(reference);
  });

  it('gives a different mask when one member changes', () => {
    expect(maskOf(IF_EXAMPLE)).toBe(82);
    expect(maskOf('if (n === 1 || n === 4) return true; return false;')).toBe(18);
    expect(maskOf('switch (n) { case 1: case 4: case 7: return true; default: return false; }')).toBe(146);
    expect(maskOf('switch (n) { case 0: case 1: case 4: case 6: return true; default: return false; }')).toBe(83);
    expect(loweredBody(ifSpelling([1, 4, 7]))).not.toEqual(loweredBody(IF_EXAMPLE));
  });

  it('assigns one mask per set: all 255 non-empty sets agree across spellings and are distinct', () => {
    const seen = new Set<number>();
    for (let bits = 1; bits < 256; bits++) {
      const set = [0, 1, 2, 3, 4, 5, 6, 7].filter((k) => bits & (1 << k));
      const viaIf = loweredBody(ifSpelling(set));
      expect(loweredBody(switchSpelling(set))).toEqual(viaIf);
      expect(viaIf[1].argument.left.left.left.value).toBe(bits);
      seen.add(bits);
    }
    expect(seen.size).toBe(255);
  });

  it('lowers function declarations and expressions with any binding kind', () => {
    const code = `
      function a(v) { var k = v & 7; if (k === 3) return true; return false; }
      const b = function (v) { let k = v & 7; switch (k) { case 2: return true; default: return false; } };
      [a(3), a(4), b(10), b(3)]`;
    const { out, lowered } = transform(code);
    expect(lowered).toBe(2);
    expect(out).toContain('return (8 >>> k & 1) === 1;');
    expect(out).toContain('return (4 >>> k & 1) === 1;');
    expect(vm.runInNewContext(out)).toEqual(vm.runInNewContext(code));
  });

  it('lowers nested eligible functions independently', () => {
    const code = `
      function outer(v) {
        const inner = function (y) { const m = y & 7; if (m === 0) return true; return false; };
        return inner(v);
      }`;
    const { out, lowered } = transform(code);
    expect(lowered).toBe(1);
    expect(out).toContain('return (1 >>> m & 1) === 1;');
  });

  it('skips every shape outside the stated grammar', () => {
    const skipped = [
      // function form
      'module.exports = function (x, y) { const n = x & 7; if (n === 1) return true; return false; };',
      'module.exports = function (x = 0) { const n = x & 7; if (n === 1) return true; return false; };',
      'module.exports = function (...x) { const n = x & 7; if (n === 1) return true; return false; };',
      'module.exports = function ({ x }) { const n = x & 7; if (n === 1) return true; return false; };',
      'module.exports = async function (x) { const n = x & 7; if (n === 1) return true; return false; };',
      'module.exports = function* (x) { const n = x & 7; if (n === 1) return true; return false; };',
      'module.exports = (x) => { const n = x & 7; if (n === 1) return true; return false; };',
      'module.exports = function (x) { "use strict"; const n = x & 7; if (n === 1) return true; return false; };',
      // masked local
      'module.exports = function (x) { const n = x & 15; if (n === 1) return true; return false; };',
      'module.exports = function (x) { const n = 7 & x; if (n === 1) return true; return false; };',
      'module.exports = function (x) { const n = y & 7; if (n === 1) return true; return false; };',
      'module.exports = function (x) { const n = x | 7; if (n === 1) return true; return false; };',
      'module.exports = function (x) { const n = x & 7, m = 0; if (n === 1) return true; return false; };',
      'module.exports = function (x) { var x = x & 7; if (x === 1) return true; return false; };',
      // extra statements
      'module.exports = function (x) { log(); const n = x & 7; if (n === 1) return true; return false; };',
      'module.exports = function (x) { const n = x & 7; log(); if (n === 1) return true; return false; };',
      'module.exports = function (x) { const n = x & 7; if (n === 1) return true; return false; log(); };',
      'module.exports = function (x) { const n = x & 7; if (n === 1) { log(); return true; } return false; };',
      // if/disjunction
      'module.exports = function (x) { const n = x & 7; if (n === 1) return true; else return false; };',
      'module.exports = function (x) { const n = x & 7; if (n == 1) return true; return false; };',
      'module.exports = function (x) { const n = x & 7; if (n === 1 && n === 4) return true; return false; };',
      'module.exports = function (x) { const n = x & 7; if (n === 1 || x === 4) return true; return false; };',
      'module.exports = function (x) { const n = x & 7; if (n === 8) return true; return false; };',
      'module.exports = function (x) { const n = x & 7; if (n === 1.5) return true; return false; };',
      'module.exports = function (x) { const n = x & 7; if (n === -1) return true; return false; };',
      'module.exports = function (x) { const n = x & 7; if (n === "1") return true; return false; };',
      'module.exports = function (x) { const n = x & 7; if (n === k) return true; return false; };',
      'module.exports = function (x) { const n = x & 7; if (n === 1) return 1; return false; };',
      'module.exports = function (x) { const n = x & 7; if (n === 1) return false; return true; };',
      'module.exports = function (x) { const n = x & 7; if (n === 1) return true; return; };',
      // switch
      'module.exports = function (x) { const n = x & 7; switch (x) { case 1: return true; default: return false; } };',
      'module.exports = function (x) { const n = x & 7; switch (n) { case 1: return true; } };',
      'module.exports = function (x) { const n = x & 7; switch (n) { default: return false; case 1: return true; } };',
      'module.exports = function (x) { const n = x & 7; switch (n) { case f(): return true; default: return false; } };',
      'module.exports = function (x) { const n = x & 7; switch (n) { case 1: return true; case 2: return true; default: return false; } };',
      'module.exports = function (x) { const n = x & 7; switch (n) { case 1: log(); case 2: return true; default: return false; } };',
      'module.exports = function (x) { const n = x & 7; switch (n) { case 1: return true; default: log(); return false; } };',
      'module.exports = function (x) { const n = x & 7; switch (n) { case 1: { return true; } default: return false; } };',
      'module.exports = function (x) { const n = x & 7; switch (n) { case 9: return true; default: return false; } };',
      'module.exports = function (x) { const n = x & 7; switch (n) { case 1: return true; default: return false; } return 0; };',
    ];
    for (const code of skipped) {
      const before = strip(parse(code).program);
      const { lowered } = transform(code);
      expect({ code, lowered }).toEqual({ code, lowered: 0 });
      const ast = parse(code);
      applyPredicateLowering(ast);
      expect(strip(ast.program)).toEqual(before);
    }
  });

  it('is idempotent', () => {
    const ast = parse(wrap(SWITCH_EXAMPLE) + wrap(IF_EXAMPLE));
    expect(applyPredicateLowering(ast)).toBe(2);
    const once = recast.print(ast).code;
    expect(applyPredicateLowering(ast)).toBe(0);
    expect(recast.print(ast).code).toBe(once);
    expect(applyPredicateLowering(parse(once))).toBe(0);
  });
});

describe('behavior', () => {
  it.each([
    ['if', IF_EXAMPLE],
    ['switch', SWITCH_EXAMPLE],
  ])('matches the %s spelling on the domain, edge inputs and coercion paths', (_label, body) => {
    const original = wrap(body);
    const { out } = transform(original);
    for (const [name, input] of INPUTS) {
      expect({ name, ...call(out, input) }).toEqual({ name, ...call(original, input) });
    }
  });

  it('returns the expected Boolean sequence and coerces exactly once', () => {
    const { out } = transform(wrap(SWITCH_EXAMPLE));
    const bits = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => (call(out, `${k}`).value ? 1 : 0)).join('');
    expect(bits).toBe('01001010');
    expect(call(out, '{ valueOf() { coercions++; return 12; } }')).toEqual({ value: true, coercions: 1 });
    expect(call(out, '{ valueOf() { coercions++; throw new RangeError("v"); } }')).toEqual({ error: 'RangeError', coercions: 1 });
    expect(call(out, 'Symbol("s")')).toEqual({ error: 'TypeError', coercions: 0 });
    expect(call(out, '4n')).toEqual({ error: 'TypeError', coercions: 0 });
    expect(call(out, '-3.75')).toEqual({ value: false, coercions: 0 });
    expect(call(out, '-2')).toEqual({ value: true, coercions: 0 });
  });

  it('keeps coercion for the full and singleton sets, whose masks are constant or sparse', () => {
    for (const set of [[0, 1, 2, 3, 4, 5, 6, 7], [7]]) {
      for (const body of [ifSpelling(set), switchSpelling(set)]) {
        const original = wrap(body);
        const { out } = transform(original);
        for (const [name, input] of INPUTS) {
          expect({ name, ...call(out, input) }).toEqual({ name, ...call(original, input) });
        }
      }
    }
  });
});

describe('pipeline integration', () => {
  const compactOpts = { targetTokens: 1, stubConsole: false, cspSafe: true };
  const ifSource = `module.exports=function(x){const n=x&7;${IF_EXAMPLE}}`;
  const switchSource = `module.exports=function(x){const n=x&7;${SWITCH_EXAMPLE}}`;

  const hasSwitch = (code: string) => {
    let found = false;
    recast.visit(parse(code), { visitSwitchStatement() { found = true; return false; } });
    return found;
  };

  beforeEach(() => passMock.mockClear());

  it('runs below the compact gate, removes the switch and preserves behavior', () => {
    for (const source of [ifSource, switchSource]) {
      expect(computeBloatBudget(source.length, { ...DEFAULT_OPTIONS, ...compactOpts }).maxBloatRatio).toBeLessThanOrEqual(3);
      passMock.mockClear();
      const out = obfuscate(source, compactOpts);
      expect(passMock).toHaveBeenCalledTimes(1);
      expect(passMock.mock.results[0].value).toBe(1);
      expect(hasSwitch(out)).toBe(false);
      for (const [name, input] of INPUTS) {
        expect({ name, ...call(out, input) }).toEqual({ name, ...call(source, input) });
      }
    }
  });

  it('does not run above the compact gate', () => {
    const opts = { targetTokens: switchSource.length, stubConsole: false, cspSafe: true };
    expect(computeBloatBudget(switchSource.length, { ...DEFAULT_OPTIONS, ...opts }).maxBloatRatio).toBeGreaterThan(3);
    obfuscate(switchSource, opts);
    expect(passMock).not.toHaveBeenCalled();
  });
});
