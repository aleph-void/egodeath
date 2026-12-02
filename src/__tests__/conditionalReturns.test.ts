// Wrap the pass in a call-through mock so the budget-gate tests can count
// invocations; SWC's CommonJS exports are getters that jest.spyOn can't patch.
jest.mock('../transforms/conditionalReturns', () => {
  const actual = jest.requireActual('../transforms/conditionalReturns');
  return { ...actual, applyConditionalReturns: jest.fn(actual.applyConditionalReturns) };
});

import { applyConditionalReturns } from '../transforms/conditionalReturns';
import { obfuscate, obfuscateMultiple } from '../obfuscator';
import { computeBloatBudget, DEFAULT_OPTIONS } from '../options';
import * as recast from 'recast';
import * as vm from 'vm';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const babelParser = require('../babelParser');
const passMock = applyConditionalReturns as jest.MockedFunction<typeof applyConditionalReturns>;

function parse(code: string): any {
  return recast.parse(code, { parser: babelParser });
}

/** Parse, apply the pass, print, and reparse to prove the output is valid. */
function transform(code: string): { out: string; folded: number; ast: any } {
  const ast = parse(code);
  const folded = applyConditionalReturns(ast);
  const out = recast.print(ast).code;
  return { out, folded, ast: parse(out) };
}

/** Body statements of the first function declaration in a program. */
function fnBody(ast: any): any[] {
  return ast.program.body.find((s: any) => s.type === 'FunctionDeclaration').body.body;
}

type Outcome = { value?: unknown; error?: string; trace: unknown[] };

/**
 * Run a script in a fresh context with a `trace` array for side effects.
 * The completion value (awaited, for async fixtures) is the observed
 * value; a thrown error is reduced to its constructor name because each
 * context has its own realm.
 */
async function run(code: string): Promise<Outcome> {
  const trace: unknown[] = [];
  const context = vm.createContext({ trace });
  const snap = (v: unknown) => JSON.parse(JSON.stringify(v === undefined ? '<undefined>' : v));
  try {
    const value = await vm.runInContext(code, context, { timeout: 2000 });
    return { value: snap(value), trace: snap(trace) };
  } catch (e: any) {
    return { error: e && e.constructor && e.constructor.name, trace: snap(trace) };
  }
}

/** Assert the transformed script behaves exactly like the original. */
async function expectSameBehavior(code: string): Promise<Outcome> {
  const { out } = transform(code);
  const before = await run(code);
  expect(await run(out)).toEqual(before);
  return before;
}

const decide = `
  function p(c) { trace.push('test'); return c; }
  function a() { trace.push('a'); return 'A'; }
  function b() { trace.push('b'); return 'B'; }
  function f(c) { if (p(c)) { return a(); } else { return b(); } }`;

describe('applyConditionalReturns', () => {
  it('folds braced paired returns into one conditional return of the same nodes', () => {
    const ast = parse('function f() { if (p()) { return a(); } else { return b(); } }');
    const ifStmt = fnBody(ast)[0];
    const test = ifStmt.test;
    const yes = ifStmt.consequent.body[0].argument;
    const no = ifStmt.alternate.body[0].argument;

    expect(applyConditionalReturns(ast)).toBe(1);
    const body = fnBody(ast);
    expect(body.length).toBe(1);
    expect(body[0].type).toBe('ReturnStatement');
    const cond = body[0].argument;
    expect(cond.type).toBe('ConditionalExpression');
    expect(cond.test).toBe(test);
    expect(cond.consequent).toBe(yes);
    expect(cond.alternate).toBe(no);

    const { out, ast: reparsed } = transform('function f() { if (p()) { return a(); } else { return b(); } }');
    expect(out).toContain('return p() ? a() : b();');
    expect(fnBody(reparsed)[0].argument.type).toBe('ConditionalExpression');
  });

  it('folds unbraced and mixed branches', () => {
    expect(transform('function f(c) { if (c) return 1; else { return 2; } }').out)
      .toContain('return c ? 1 : 2;');
  });

  it('preserves values and side-effect traces for both outcomes', async () => {
    expect(transform(decide).folded).toBe(1);
    const yes = await expectSameBehavior(decide + '; f(true)');
    expect(yes).toEqual({ value: 'A', trace: ['test', 'a'] });
    const no = await expectSameBehavior(decide + '; f(false)');
    expect(no).toEqual({ value: 'B', trace: ['test', 'b'] });
  });

  it('propagates a throwing test expression without evaluating either branch', async () => {
    const code = `
      function p() { trace.push('test'); throw new RangeError('t'); }
      function f() { if (p()) return trace.push('a'); else return trace.push('b'); }
      f()`;
    const outcome = await expectSameBehavior(code);
    expect(outcome).toEqual({ error: 'RangeError', trace: ['test'] });
  });

  it('never evaluates the unselected, throwing branch', async () => {
    const code = `
      function boom() { trace.push('boom'); throw new TypeError('b'); }
      function f(c) { if (c) { return 'ok'; } else { return boom(); } }`;
    expect(await expectSameBehavior(code + '; f(true)')).toEqual({ value: 'ok', trace: [] });
    expect(await expectSameBehavior(code + '; f(false)')).toEqual({ error: 'TypeError', trace: ['boom'] });
  });

  it('represents a bare return as void 0, immune to a shadowed undefined', async () => {
    const code = `
      function f(c) { var undefined = 'shadowed'; if (c) return; else return undefined; }
      [typeof f(true), f(false)]`;
    const { ast } = transform(code);
    const cond = fnBody(ast)[1].argument;
    expect(cond.consequent).toMatchObject({ type: 'UnaryExpression', operator: 'void' });
    expect(cond.consequent.argument.value).toBe(0);
    expect((await expectSameBehavior(code)).value).toEqual(['undefined', 'shadowed']);
  });

  it('keeps grouping for comma expressions as branch values and test', async () => {
    const code = `
      function f(c) {
        if ((trace.push('t'), c)) return (trace.push('x'), 1);
        else return (trace.push('y'), 2);
      }
      [f(true), f(false)]`;
    const { ast } = transform(code);
    const cond = fnBody(ast)[0].argument;
    expect(cond.type).toBe('ConditionalExpression');
    expect(cond.test.type).toBe('SequenceExpression');
    expect(cond.consequent.type).toBe('SequenceExpression');
    expect(cond.alternate.type).toBe('SequenceExpression');
    const outcome = await expectSameBehavior(code);
    expect(outcome).toEqual({ value: [1, 2], trace: ['t', 'x', 't', 'y'] });
  });

  it('keeps grouping for assignment, conditional and arrow branch values', async () => {
    const code = `
      var x;
      function f(c, d) {
        if (c) return x = d ? 1 : 2;
        else return () => d;
      }
      [f(true, false), x, typeof f(false, 1), f(false, 7)()]`;
    expect(transform(code).folded).toBe(1);
    expect((await expectSameBehavior(code)).value).toEqual([2, 2, 'function', 7]);
  });

  it('stays inside an enclosing try/finally', async () => {
    const code = `
      function f(c) {
        try { if (c) { return trace.push('yes'); } else { return trace.push('no'); } }
        finally { trace.push('finally'); }
      }
      [f(true), f(false)]`;
    expect(transform(code).folded).toBe(1);
    expect(await expectSameBehavior(code)).toEqual({ value: [1, 3], trace: ['yes', 'finally', 'no', 'finally'] });
  });

  it('stays inside generator, async and nested function contexts', async () => {
    const code = `
      function* g(c) { yield 1; if (c) return 2; else return 3; }
      async function h(c) { if (await c) { return await Promise.resolve('r'); } else { return Promise.reject(new SyntaxError('s')); } }
      function outer(c) { var inner = function () { if (c) return 1; else return 2; }; trace.push(inner()); return 10; }
      (async () => {
        const out = [[...g(true)], [...g(false)], outer(true), outer(false), await h(true)];
        try { await h(false); } catch (e) { out.push(e.constructor.name); }
        return out;
      })()`;
    expect(transform(code).folded).toBe(3);
    expect(await expectSameBehavior(code)).toEqual({
      value: [[1], [1], 10, 10, 'r', 'SyntaxError'],
      trace: [1, 2],
    });
  });

  it('folds an else-if chain whose every arm returns into nested conditionals', async () => {
    const code = `
      function f(n) { if (n < 0) return 'neg'; else if (n === 0) return 'zero'; else return 'pos'; }
      [f(-1), f(0), f(1)]`;
    const { ast, folded } = transform(code);
    expect(folded).toBe(2);
    const cond = fnBody(ast)[0].argument;
    expect(cond.alternate.type).toBe('ConditionalExpression');
    expect((await expectSameBehavior(code)).value).toEqual(['neg', 'zero', 'pos']);
  });

  it('leaves guard clauses with a following sibling return alone', () => {
    const code = 'function f(c) { if (c) return 1; return 2; }';
    const { folded, ast } = transform(code);
    expect(folded).toBe(0);
    expect(fnBody(ast).map((s: any) => s.type)).toEqual(['IfStatement', 'ReturnStatement']);
  });

  it('skips branches with declarations, logging, labels or other statements', () => {
    const cases = [
      'function f(c) { if (c) { let x = 1; return x; } else { return 2; } }',
      'function f(c) { if (c) { log(); return 1; } else return 2; }',
      'function f(c) { if (c) l: return 1; else return 2; }',
      'function f(c) { if (c) return 1; else if (c > 1) return 2; }',
      'function f(c) { if (c) return 1; else log(); }',
      'function f(c) { if (c) { return 1; } else {} }',
    ];
    for (const code of cases) {
      const { folded, ast } = transform(code);
      expect(folded).toBe(0);
      expect(fnBody(ast)[0].type).toBe('IfStatement');
    }
  });

  it('is idempotent', () => {
    const ast = parse(`
      function f(c) { if (c) return 1; else return 2; }
      function g(c) { if (c) { return; } else { return 0; } }
      function h(c) { if (c) return 1; return 2; }`);
    expect(applyConditionalReturns(ast)).toBe(2);
    const once = recast.print(ast).code;
    expect(applyConditionalReturns(ast)).toBe(0);
    expect(recast.print(ast).code).toBe(once);
    expect(applyConditionalReturns(parse(once))).toBe(0);
  });
});

describe('standalone size', () => {
  // tests/*.js has no paired returns, so measure a small decision fixture.
  const fixture = `
    function sign(n) { if (n < 0) { return -1; } else if (n > 0) { return 1; } else { return 0; } }
    function clamp(n, lo, hi) { if (n < lo) { return lo; } else { return n > hi ? hi : n; } }
    function label(user) { if (user.admin) { return 'admin:' + user.name; } else { return user.name; } }
    function first(list) { if (list.length) return list[0]; else return; }
    [sign(-5), sign(0), sign(9), clamp(-1, 0, 10), clamp(50, 0, 10), clamp(4, 0, 10),
     label({ admin: true, name: 'a' }), label({ name: 'b' }), typeof first([]), first([7])]`;

  it('shrinks compact output and preserves behavior', async () => {
    const { out, folded } = transform(fixture);
    expect(folded).toBe(5);
    expect((await expectSameBehavior(fixture)).value)
      .toEqual([-1, 0, 1, 0, 10, 4, 'admin:a', 'b', 'undefined', 7]);

    const { minify_sync } = require('terser');
    const opts = { compress: false, mangle: false, format: { comments: false } };
    const before = Buffer.byteLength(minify_sync(fixture, opts).code);
    const after = Buffer.byteLength(minify_sync(out, opts).code);
    expect(after).toBeLessThan(before);
  });
});

describe('pipeline integration', () => {
  const source = `
    function sign(n) { if (n < 0) { return 'neg'; } else { return n === 0 ? 'zero' : 'pos'; } }
    function pick(flag, obj) { if (flag) return obj.left; else return obj.right; }
    var results = []; var inputs = [-2, 0, 5];
    for (var i = 0; i < inputs.length; i++) {
      results.push(sign(inputs[i]) + ':' + pick(inputs[i] > 0, { left: 'L', right: 'R' }));
    }
    module.exports = results;`;
  const compactOpts = { targetTokens: 1, stubConsole: false, cspSafe: true };

  const runCjs = (code: string) => {
    const module = { exports: {} as any };
    vm.runInNewContext(code, { module, exports: module.exports, String, Array, Math }, { timeout: 5000 });
    return module.exports;
  };

  beforeEach(() => passMock.mockClear());

  it('runs below the compact gate and preserves behavior', () => {
    expect(computeBloatBudget(source.length, { ...DEFAULT_OPTIONS, ...compactOpts }).maxBloatRatio).toBeLessThanOrEqual(3);
    const out = obfuscate(source, compactOpts);
    expect(passMock).toHaveBeenCalledTimes(1);
    expect(passMock.mock.results[0].value).toBe(2);
    expect(runCjs(out)).toEqual(runCjs(source));
  });

  it('does not run above the compact gate', () => {
    const opts = { targetTokens: source.length, stubConsole: false, cspSafe: true };
    expect(computeBloatBudget(source.length, { ...DEFAULT_OPTIONS, ...opts }).maxBloatRatio).toBeGreaterThan(3);
    obfuscate(source, opts);
    expect(passMock).not.toHaveBeenCalled();
  });

  it('runs for each file of obfuscateMultiple', () => {
    const results = obfuscateMultiple([
      { filename: 'a.js', code: source },
      { filename: 'b.js', code: 'function g(c) { if (c) return [1]; else return [2]; } module.exports = [g(1), g(0)];' },
    ], compactOpts);
    expect(passMock).toHaveBeenCalledTimes(2);
    expect(runCjs(results[0].code)).toEqual(runCjs(source));
    expect(runCjs(results[1].code)).toEqual([[1], [2]]);
  });

  it('keeps a named ESM export usable by its original public name', () => {
    const esm = `
      const limit = 3;
      export function classify(n) { if (n > limit) { return 'big'; } else { return 'small'; } }`;
    const out = obfuscate(esm, compactOpts);
    expect(passMock).toHaveBeenCalledTimes(1);
    expect(passMock.mock.results[0].value).toBe(1);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egodeath-condret-'));
    try {
      fs.writeFileSync(path.join(dir, 'mod.mjs'), out);
      fs.writeFileSync(path.join(dir, 'main.mjs'),
        'import { classify } from "./mod.mjs"; console.log(JSON.stringify([-1, 3, 9].map(classify)));');
      const stdout = execFileSync(process.execPath, [path.join(dir, 'main.mjs')], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      expect(JSON.parse(stdout)).toEqual(['small', 'small', 'big']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
