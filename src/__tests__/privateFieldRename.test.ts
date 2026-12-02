import * as recast from 'recast';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { applyPrivateFieldRename } from '../transforms/privateFieldRename';
import { obfuscate } from '../obfuscator';

const babel = require('@babel/parser');
const { minify_sync } = require('terser');

const OPTS = { targetTokens: 2000, stubConsole: false };

function parse(code: string): any {
  return recast.parse(code, { parser: require('../babelParser') });
}

/** Run the standalone pass; return the count and the printed, reparsed output. */
function renameStandalone(code: string): { count: number; out: string; ast: any } {
  const ast = parse(code);
  const count = applyPrivateFieldRename(ast);
  const out = recast.print(ast).code;
  return { count, out, ast: babel.parse(out, { sourceType: 'module' }) };
}

/** Every private-name spelling in a Babel AST, in source order. */
function privateNames(ast: any): string[] {
  const names: string[] = [];
  const visit = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (typeof node.type !== 'string') return;
    if (node.type === 'PrivateName') names.push(node.id.name);
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
      visit(node[key]);
    }
  };
  visit(ast.program);
  return names;
}

/** Parse as module and script-ish code; fails the test on a SyntaxError. */
function reparse(code: string): any {
  return babel.parse(code, { sourceType: 'module' });
}

/** Evaluate a CommonJS-style script and return its `module.exports`. */
function runCjs(code: string): any {
  const module = { exports: {} as any };
  new Function('module', 'exports', code)(module, module.exports);
  return module.exports;
}

const COUNTER = `
export class Counter {
  #remainingAttempts = 2;
  take() { return this.#remainingAttempts--; }
  static recognizes(value) { return #remainingAttempts in value; }
}`;

describe('privateFieldRename — standalone pass', () => {
  it('renames the declaration, the update and the brand check consistently', () => {
    const { count, out, ast } = renameStandalone(COUNTER);
    expect(count).toBe(1);
    const names = privateNames(ast);
    expect(names).toHaveLength(3);
    expect(new Set(names)).toEqual(new Set(['p0']));
    expect(out).not.toContain('remainingAttempts');
    expect(out).toMatch(/\btake\s*\(/);
    expect(out).toMatch(/\bstatic recognizes\s*\(/);
    expect(out).toMatch(/export class Counter\b/);
  });

  // A static field, a method that reads a field declared below it, reads
  // and writes inside a closure, an optional private access, a brand check
  // on a primitive, and a public property and string sharing a spelling.
  const SEMANTICS = `
    class Box {
      read() { return this.#secret; }
      static #made = 0;
      #secret = "s";
      #hits = 0;
      secret = "public";
      constructor() { Box.#made++; }
      bump() { const inc = () => { this.#hits += 1; return this.#hits; }; inc(); return inc(); }
      peek(o) { return o?.#secret; }
      static made() { return Box.#made; }
      static brand(v) { return #secret in v; }
      label() { return "#secret:" + this.secret; }
    }
    const b = new Box();
    new Box();
    const outcome = (f) => { try { return ["ok", f()]; } catch (e) { return ["throw", e.constructor.name]; } };
    module.exports = [
      outcome(() => b.read()),
      outcome(() => b.bump()),
      outcome(() => b.peek(b)),
      outcome(() => b.peek(null)),
      outcome(() => b.peek({})),
      outcome(() => Box.made()),
      outcome(() => Box.brand(b)),
      outcome(() => Box.brand({})),
      outcome(() => Box.brand(5)),
      outcome(() => b.label()),
      outcome(() => b.secret),
    ];`;

  it('preserves results and exception types', () => {
    const expected = runCjs(SEMANTICS);
    expect(expected[8]).toEqual(['throw', 'TypeError']); // primitive brand check
    expect(expected[4]).toEqual(['throw', 'TypeError']); // foreign object
    const { count, out, ast } = renameStandalone(SEMANTICS);
    expect(count).toBe(3);
    expect(new Set(privateNames(ast))).toEqual(new Set(['p0', 'p1', 'p2']));
    // The public property and the string keep their spelling.
    expect(out).toContain('"#secret:"');
    expect(out).toMatch(/\bsecret = "public"/);
    expect(out).toMatch(/this\.secret\b/);
    expect(runCjs(out)).toEqual(expected);
  });

  it('keeps the mapping local to each sibling class', () => {
    const code = `
      class A { #id = 1; get() { return this.#id; } }
      class B { #id = 2; get() { return this.#id; } }
      module.exports = [new A().get(), new B().get()];`;
    const { count, out, ast } = renameStandalone(code);
    expect(count).toBe(2);
    expect(privateNames(ast)).toEqual(['p0', 'p0', 'p0', 'p0']);
    expect(runCjs(out)).toEqual([1, 2]);
  });

  it('never collides with an excluded private method named #p0', () => {
    const code = `
      class C {
        #p0() { return "method"; }
        #value = 7;
        #fn = function () {};
        #arrow = () => {};
        run() { return [this.#p0(), this.#value, this.#fn.name, this.#arrow.name]; }
      }
      module.exports = new C().run();`;
    const expected = runCjs(code);
    expect(expected).toEqual(['method', 7, '#fn', '#arrow']);
    const { count, out, ast } = renameStandalone(code);
    expect(count).toBe(1);
    const names = privateNames(ast);
    expect(names.filter((n) => n === 'p1')).toHaveLength(2);
    expect(names.filter((n) => n === 'p0')).toHaveLength(2); // method decl + call
    expect(names).toContain('fn');
    expect(names).toContain('arrow');
    // Function-valued fields keep their observable inferred name.
    expect(runCjs(out)).toEqual(expected);
  });

  it('leaves uninitialized fields, accessors and non-literal initializers alone', () => {
    const code = `
      class D {
        #a;
        #b = [];
        #c = -1;
        #d = null;
        #e = 10n;
        #f = true;
        get #g() { return 1; }
        all() { return [this.#a, this.#b, this.#c, this.#d, this.#e, this.#f, this.#g]; }
      }`;
    const { count, ast } = renameStandalone(code);
    expect(count).toBe(3);
    const names = new Set(privateNames(ast));
    for (const kept of ['a', 'b', 'c', 'g']) expect(names).toContain(kept);
    for (const gone of ['d', 'e', 'f']) expect(names).not.toContain(gone);
  });

  describe('exclusions', () => {
    const cases: Array<[string, string]> = [
      ['a nested class capturing an outer field', `
        class Outer {
          #x = 1;
          make() { return class Inner { read(o) { return o.#x; } }; }
        }
        const o = new Outer();
        module.exports = new (o.make())().read(o);`],
      ['a nested class shadowing an outer field', `
        class Outer {
          #x = 1;
          read() { return this.#x; }
          make() { return new (class Inner { #x = 2; read() { return this.#x; } })(); }
        }
        const o = new Outer();
        module.exports = [o.read(), o.make().read()];`],
      ['a direct eval reading a field', `
        class E {
          #x = 3;
          read() { return (eval)("this.#x"); }
        }
        module.exports = new E().read();`],
      ['a direct eval inside a closure', `
        class E {
          #x = 4;
          read() { const f = () => eval("this.#x"); return f(); }
        }
        module.exports = new E().read();`],
    ];

    for (const [label, code] of cases) {
      it(`renames nothing for ${label}`, () => {
        const before = privateNames(babel.parse(code, { sourceType: 'module' }));
        const { count, out, ast } = renameStandalone(code);
        expect(count).toBe(0);
        expect(privateNames(ast)).toEqual(before);
        expect(runCjs(out)).toEqual(runCjs(code));
      });
    }

    it('renames nothing for a decorated private field or decorated class', () => {
      for (const code of [
        'class F { @observe #x = 1; read() { return this.#x; } }',
        '@sealed class G { #x = 1; read() { return this.#x; } }',
      ]) {
        const ast = parse(code);
        expect(applyPrivateFieldRename(ast)).toBe(0);
        expect(privateNames(ast)).toEqual(['x', 'x']);
      }
    });
  });
});

describe('privateFieldRename — full pipeline', () => {
  function importModule(code: string, main: string): any {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egodeath-privfield-'));
    try {
      fs.writeFileSync(path.join(dir, 'mod.mjs'), code);
      fs.writeFileSync(path.join(dir, 'main.mjs'),
        `${main}\nprocess.stdout.write(JSON.stringify(result));\nprocess.exit(0);`);
      const stdout = execFileSync(process.execPath, [path.join(dir, 'main.mjs')], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
      return JSON.parse(stdout);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('imports the obfuscated Counter and exercises its public methods', () => {
    const out = obfuscate(COUNTER, OPTS);
    expect(out).not.toContain('remainingAttempts');
    const names = privateNames(reparse(out));
    expect(names.length).toBeGreaterThanOrEqual(3);
    for (const n of names) expect(n).toMatch(/^p\d+$/);
    const result = importModule(out, `
      import { Counter } from "./mod.mjs";
      const c = new Counter();
      const result = [c.take(), c.take(), Counter.recognizes(c), Counter.recognizes({})];`);
    expect(result).toEqual([2, 1, true, false]);
  });

  it('runs the semantics fixture with matching results', () => {
    const code = `
      class Box {
        read() { return this.#secret; }
        static #made = 0;
        #secret = "s";
        #hits = 0;
        secret = "public";
        constructor() { Box.#made++; }
        bump() { const inc = () => { this.#hits += 1; return this.#hits; }; inc(); return inc(); }
        peek(o) { return o?.#secret; }
        static made() { return Box.#made; }
        static brand(v) { return #secret in v; }
      }
      const b = new Box();
      new Box();
      const outcome = (f) => { try { return ["ok", f()]; } catch (e) { return ["throw", e.constructor.name]; } };
      module.exports = [
        outcome(() => b.read()), outcome(() => b.bump()), outcome(() => b.peek(b)),
        outcome(() => b.peek(null)), outcome(() => b.peek({})), outcome(() => Box.made()),
        outcome(() => Box.brand(b)), outcome(() => Box.brand({})), outcome(() => Box.brand(5)),
        outcome(() => b.secret),
      ];`;
    const out = obfuscate(code, OPTS);
    expect(out).not.toMatch(/#secret\b|#hits\b|#made\b/);
    expect(runCjs(out)).toEqual(runCjs(code));
  });

  it('produces Recast and minifier output that both reparse', () => {
    const { out: recastOut } = renameStandalone(COUNTER);
    expect(() => reparse(recastOut)).not.toThrow();
    const minified = minify_sync(recastOut, { module: true, mangle: false, compress: false }).code;
    const minifiedNames = privateNames(reparse(minified));
    expect(new Set(minifiedNames)).toEqual(new Set(['p0']));
    expect(minified).not.toMatch(/#"/);
    expect(() => reparse(obfuscate(COUNTER, OPTS))).not.toThrow();
  });
});
