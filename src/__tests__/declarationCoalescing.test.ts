// Wrap the pass in a call-through mock so the budget-gate tests can count
// invocations; SWC's CommonJS exports are getters that jest.spyOn can't patch.
jest.mock('../transforms/declarationCoalescing', () => {
  const actual = jest.requireActual('../transforms/declarationCoalescing');
  return { ...actual, applyDeclarationCoalescing: jest.fn(actual.applyDeclarationCoalescing) };
});

import { applyDeclarationCoalescing } from '../transforms/declarationCoalescing';
import { obfuscate, obfuscateMultiple } from '../obfuscator';
import { computeBloatBudget, DEFAULT_OPTIONS } from '../options';
import * as recast from 'recast';
import * as vm from 'vm';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { minify_sync } from 'terser';

const babelParser = require('../babelParser');
const passMock = applyDeclarationCoalescing as jest.MockedFunction<typeof applyDeclarationCoalescing>;

function parse(code: string): any {
  return recast.parse(code, { parser: babelParser });
}

/** Parse, apply the pass, print, and reparse to prove the output is valid. */
function transform(code: string): { out: string; removed: number; ast: any } {
  const ast = parse(code);
  const removed = applyDeclarationCoalescing(ast);
  const out = recast.print(ast).code;
  return { out, removed, ast: parse(out) };
}

/** Top-level statement types of a program, for exact shape assertions. */
function shape(ast: any): string[] {
  return ast.program.body.map((s: any) =>
    s.type === 'VariableDeclaration' ? `${s.kind}:${s.declarations.map((d: any) => d.id.name).join(',')}` : s.type);
}

type Outcome = { value?: unknown; error?: string; trace: unknown[] };

/**
 * Run a script in a fresh context with a `trace` array for side effects.
 * The script's completion value is the observed value; a thrown error is
 * reduced to its constructor name because each context has its own realm.
 */
function run(code: string): Outcome {
  const trace: unknown[] = [];
  const context = vm.createContext({ trace });
  try {
    const value = vm.runInContext(code, context, { timeout: 2000 });
    return { value: JSON.parse(JSON.stringify(value ?? null)), trace: JSON.parse(JSON.stringify(trace)) };
  } catch (e: any) {
    return { error: e && e.constructor && e.constructor.name, trace: JSON.parse(JSON.stringify(trace)) };
  }
}

function expectSameBehavior(code: string): Outcome {
  const { out } = transform(code);
  const before = run(code);
  expect(run(out)).toEqual(before);
  return before;
}

const terserOpts = { compress: false as const, mangle: false as const, format: { comments: false } };

describe('applyDeclarationCoalescing', () => {
  it('merges a run of same-kind declarations into the first', () => {
    const { out, removed, ast } = transform('const a = first(); const b = second(a);');
    expect(removed).toBe(1);
    expect(shape(ast)).toEqual(['const:a,b']);
    expect(out).toBe('const a = first(), b = second(a);');
  });

  it('moves declarator and initializer nodes rather than copying them', () => {
    const ast = parse('let a = f(); let b = g(a); let c;');
    const [, s2, s3] = ast.program.body;
    const d2 = s2.declarations[0];
    const d3 = s3.declarations[0];
    const init2 = d2.init;
    applyDeclarationCoalescing(ast);
    const merged = ast.program.body[0].declarations;
    expect(merged.length).toBe(3);
    expect(merged[1]).toBe(d2);
    expect(merged[1].init).toBe(init2);
    expect(merged[2]).toBe(d3);
  });

  it('keeps existing multi-declarator declarations in order', () => {
    const { ast } = transform('var a = 1, b = 2; var c = 3; var d, e = 4;');
    expect(shape(ast)).toEqual(['var:a,b,c,d,e']);
  });

  it('handles uninitialized var', () => {
    const { ast, removed } = transform('var a; var b = 2; var c;');
    expect(removed).toBe(2);
    expect(shape(ast)).toEqual(['var:a,b,c']);
    expect(ast.program.body[0].declarations.map((d: any) => d.init)).toEqual([null, expect.anything(), null]);
    expect(expectSameBehavior('var a; var b = 2; var c; [typeof a, b, typeof c]').value)
      .toEqual(['undefined', 2, 'undefined']);
  });

  it('evaluates left to right, with a later initializer reading an earlier binding', () => {
    const code = `
      function first() { trace.push('first'); return 2; }
      function second(x) { trace.push('second:' + x); return x * 10; }
      const a = first(); const b = second(a);
      [a, b]`;
    expect(transform(code).removed).toBe(1);
    const outcome = expectSameBehavior(code);
    expect(outcome.value).toEqual([2, 20]);
    expect(outcome.trace).toEqual(['first', 'second:2']);
  });

  it('a throwing initializer still prevents the next call', () => {
    const code = `
      function boom() { trace.push('boom'); throw new TypeError('x'); }
      function next() { trace.push('next'); return 1; }
      let a = boom(); let b = next();`;
    expect(transform(code).removed).toBe(1);
    const outcome = expectSameBehavior(code);
    expect(outcome.error).toBe('TypeError');
    expect(outcome.trace).toEqual(['boom']);
  });

  it('retains the temporal-dead-zone error of `let a = b; let b = 1;`', () => {
    const code = 'let a = b; let b = 1;';
    const { out, removed } = transform(code);
    expect(removed).toBe(1);
    expect(out).toBe('let a = b, b = 1;');
    expect(expectSameBehavior(code).error).toBe('ReferenceError');
  });

  it('works inside function bodies, nested blocks and each switch case separately', () => {
    const code = `
      function f(k) {
        var x = 1; var y = 2;
        if (k) { let p = 3; let q = 4; trace.push(p + q); }
        switch (k) {
          case 1: const m = 5; const n = 6; trace.push(m + n); break;
          default: var u = 7; var v = 8; trace.push(u + v);
        }
        return x + y;
      }
      [f(0), f(1)]`;
    const { ast, removed } = transform(code);
    expect(removed).toBe(4);
    const fn = ast.program.body[0];
    expect(fn.body.body[0].declarations.map((d: any) => d.id.name)).toEqual(['x', 'y']);
    const sw = fn.body.body.find((s: any) => s.type === 'SwitchStatement');
    expect(sw.cases[0].consequent[0].declarations.map((d: any) => d.id.name)).toEqual(['m', 'n']);
    expect(sw.cases[1].consequent[0].declarations.map((d: any) => d.id.name)).toEqual(['u', 'v']);
    expectSameBehavior(code);
  });

  it('does not merge across a switch case boundary', () => {
    const { ast, removed } = transform('switch (k) { case 1: var a = 1; case 2: var b = 2; }');
    expect(removed).toBe(0);
    const cases = ast.program.body[0].cases;
    expect(cases[0].consequent.length).toBe(1);
    expect(cases[1].consequent.length).toBe(1);
  });

  it('leaves loop headers alone', () => {
    const { ast, removed } = transform('for (var i = 0; i < 1; i++) {} var j = 0; for (let k of []) {}');
    expect(removed).toBe(0);
    expect(shape(ast)).toEqual(['ForStatement', 'var:j', 'ForOfStatement']);
  });

  it('does not merge mixed declaration kinds', () => {
    const { ast, removed } = transform('var a = 1; let b = 2; const c = 3; const d = 4; var e = 5;');
    expect(removed).toBe(1);
    expect(shape(ast)).toEqual(['var:a', 'let:b', 'const:c,d', 'var:e']);
  });

  it('ends a run at a destructuring declaration', () => {
    const code = 'const a = 1; const { b } = { b: 2 }; const c = 3; const d = 4;';
    const { ast, removed } = transform(code);
    expect(removed).toBe(1);
    expect(ast.program.body.length).toBe(3);
    expect(ast.program.body[1].declarations[0].id.type).toBe('ObjectPattern');
    expect(shape(ast)[2]).toBe('const:c,d');
  });

  it('ends a run at any other statement', () => {
    const { ast } = transform('var a = 1; trace.push(a); var b = 2;');
    expect(shape(ast)).toEqual(['var:a', 'ExpressionStatement', 'var:b']);
  });

  it('leaves labeled statement bodies and export wrappers alone', () => {
    const { ast, removed } = transform('const a = 1; export const b = 2; export const c = 3; const d = 4;');
    expect(removed).toBe(0);
    expect(shape(ast)).toEqual(['const:a', 'ExportNamedDeclaration', 'ExportNamedDeclaration', 'const:d']);
    const labeled = transform('l: var x = 1; var y = 2;');
    expect(labeled.removed).toBe(0);
    expect(shape(labeled.ast)).toEqual(['LabeledStatement', 'var:y']);
  });

  it('is idempotent', () => {
    const ast = parse('var a = 1; var b = 2; function f() { let c; let d; { const e = 1; const g = 2; } }');
    expect(applyDeclarationCoalescing(ast)).toBe(3);
    const once = recast.print(ast).code;
    expect(applyDeclarationCoalescing(ast)).toBe(0);
    expect(recast.print(ast).code).toBe(once);
    expect(applyDeclarationCoalescing(parse(once))).toBe(0);
  });
});

describe('tests/budget_medium.js acceptance fixture', () => {
  const fixturePath = path.join(__dirname, '../../tests/budget_medium.js');
  const original = fs.readFileSync(fixturePath, 'utf8');

  it('merges the three var declarations in each of the 30 functions', () => {
    const { out, removed, ast } = transform(original);
    expect(removed).toBe(60);
    const fns = ast.program.body.filter((s: any) => s.type === 'FunctionDeclaration');
    expect(fns.length).toBe(30);
    for (const fn of fns) {
      const decls = fn.body.body.filter((s: any) => s.type === 'VariableDeclaration');
      expect(decls.length).toBe(1);
      expect(decls[0].declarations.map((d: any) => d.id.name)).toEqual(['a', 'b', 'c']);
    }

    // Exported fn0 and fn29 behave the same on negative, zero and positive inputs.
    const load = (code: string) => {
      const module = { exports: {} as any };
      vm.runInNewContext(code, { module, exports: module.exports });
      return module.exports;
    };
    const before = load(original);
    const after = load(out);
    for (const name of ['fn0', 'fn29']) {
      for (const x of [-7, 0, 13]) {
        expect(after[name](x)).toBe(before[name](x));
      }
    }

    // Compact emitted bytes with identical printer settings.
    const beforeBytes = Buffer.byteLength(minify_sync(original, terserOpts).code!);
    const afterBytes = Buffer.byteLength(minify_sync(out, terserOpts).code!);
    expect(afterBytes).toBeLessThan(beforeBytes);
    // Each merge drops `;var ` (5 bytes) for `,`: 60 merges → 240 bytes.
    expect(beforeBytes - afterBytes).toBe(240);
  });
});

describe('pipeline integration', () => {
  const source = `
    function scale(x) { var a = x + 1; var b = a * 2; var c = b - 3; return c; }
    function label(n) { const prefix = 'n='; const body = String(scale(n)); return prefix + body; }
    var results = []; var inputs = [-2, 0, 5];
    for (var i = 0; i < inputs.length; i++) { results.push(label(inputs[i])); }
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
      { filename: 'b.js', code: 'var p = 2; var q = p * 3; module.exports = [p, q];' },
    ], compactOpts);
    expect(passMock).toHaveBeenCalledTimes(2);
    expect(runCjs(results[0].code)).toEqual(runCjs(source));
    expect(runCjs(results[1].code)).toEqual([2, 6]);
  });

  it('keeps a named ESM export usable by its original public name', () => {
    const esm = `
      const base = 3; const factor = 4;
      export function compute(n) { let a = n + base; let b = a * factor; return b; }`;
    const out = obfuscate(esm, compactOpts);
    expect(passMock).toHaveBeenCalledTimes(1);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egodeath-coalesce-'));
    try {
      fs.writeFileSync(path.join(dir, 'mod.mjs'), out);
      fs.writeFileSync(path.join(dir, 'main.mjs'),
        'import { compute } from "./mod.mjs"; console.log(JSON.stringify([-1, 0, 2].map(compute)));');
      const stdout = execFileSync(process.execPath, [path.join(dir, 'main.mjs')], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      expect(JSON.parse(stdout)).toEqual([8, 12, 20]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
