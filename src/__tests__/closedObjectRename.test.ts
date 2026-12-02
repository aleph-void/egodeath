import * as recast from 'recast';
import * as estraverse from 'estraverse';
import { applyClosedObjectRename } from '../transforms/closedObjectRename';
import { analyzeScopes, resetScopeAnalysis } from '../scopeAnalysis';
import { resetIssuedNames } from '../random';
import { obfuscate } from '../obfuscator';

function parse(code: string): any {
  return recast.parse(code, { parser: require('../babelParser') });
}

interface ObjInfo {
  decl: any | null;         // VariableDeclarator whose id.name === bindingName
  keys: string[];           // key name strings in the object literal (or null if not a plain Identifier/string key)
  accessProps: string[];    // every ref.X name, in source order
}

function inspect(ast: any, bindingName: string): ObjInfo {
  let decl: any = null;
  const keys: string[] = [];
  const accessProps: string[] = [];
  estraverse.traverse(ast.program, {
    enter(node: any, parent: any) {
      if (
        node.type === 'VariableDeclarator' &&
        node.id && node.id.type === 'Identifier' && node.id.name === bindingName &&
        node.init && node.init.type === 'ObjectExpression'
      ) {
        decl = node;
        for (const p of node.init.properties || []) {
          if (!p.key) continue;
          if (p.key.type === 'Identifier') keys.push(p.key.name);
          else if (p.key.type === 'StringLiteral') keys.push(String(p.key.value));
          else if (p.key.type === 'Literal') keys.push(String(p.key.value));
        }
      }
      if (
        (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') &&
        node.object && node.object.type === 'Identifier' && node.object.name === bindingName &&
        !node.computed && node.property && node.property.type === 'Identifier'
      ) {
        // Skip the obj position that's itself a property of an outer
        // MemberExpression (e.g. `other.obj.foo`) — that wouldn't match
        // the refs we care about anyway because our binding is at the
        // outermost identifier only.
        if (parent && (parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') && parent.object === node) {
          // node itself is an inner member chain segment; still, if its
          // object is `bindingName`, the NAME used on `bindingName` is
          // node.property. Capture.
        }
        accessProps.push(node.property.name);
      }
    },
    fallback: 'iteration',
  } as any);
  return { decl, keys, accessProps };
}

function runTransform(code: string): { ast: any; renamed: number } {
  const ast = parse(code);
  const analysis = analyzeScopes(ast.program);
  const renamed = applyClosedObjectRename(ast, analysis);
  return { ast, renamed };
}

beforeEach(() => {
  resetIssuedNames();
  resetScopeAnalysis();
});

describe('applyClosedObjectRename — escape analysis', () => {
  it('renames keys of a fully-internal object', () => {
    const { ast, renamed } = runTransform('const obj = { a: 1, b: 2 }; obj.a; obj.b;');
    expect(renamed).toBe(1);
    const info = inspect(ast, 'obj');
    // Keys were changed (no longer 'a'/'b') and both refer to the same new names as accesses.
    expect(info.keys).not.toContain('a');
    expect(info.keys).not.toContain('b');
    // Every access uses a key that also appears in the declaration.
    for (const p of info.accessProps) {
      expect(info.keys).toContain(p);
    }
    expect(info.accessProps.length).toBe(2);
  });

  it('leaves an object that is returned from a function', () => {
    const { ast, renamed } = runTransform('function f() { const obj = { a: 1 }; return obj; }');
    expect(renamed).toBe(0);
    const info = inspect(ast, 'obj');
    expect(info.keys).toEqual(['a']);
  });

  it('leaves an object passed as a call argument', () => {
    const { ast, renamed } = runTransform('const obj = { a: 1 }; send(obj);');
    expect(renamed).toBe(0);
    expect(inspect(ast, 'obj').keys).toEqual(['a']);
  });

  it('leaves an object aliased to another binding', () => {
    const { ast, renamed } = runTransform('const obj = { a: 1 }; const alias = obj; alias.a;');
    expect(renamed).toBe(0);
    expect(inspect(ast, 'obj').keys).toEqual(['a']);
  });

  it('leaves an object touched by computed access', () => {
    const { ast, renamed } = runTransform('const obj = { a: 1, b: 2 }; obj[k];');
    expect(renamed).toBe(0);
    expect(inspect(ast, 'obj').keys).toEqual(['a', 'b']);
  });

  it('leaves an object spread into another literal', () => {
    const { ast, renamed } = runTransform('const obj = { a: 1 }; const cp = { ...obj };');
    expect(renamed).toBe(0);
    expect(inspect(ast, 'obj').keys).toEqual(['a']);
  });

  it('bails when the declaration itself uses a spread property', () => {
    const { ast, renamed } = runTransform('const src = { z: 9 }; const obj = { a: 1, ...src }; obj.a;');
    expect(renamed).toBe(0);
    // src also escapes (passed into obj via spread) so its keys are untouched too.
    expect(inspect(ast, 'obj').keys).toEqual(['a', ...[]]);
  });

  it('bails when a property value is a FunctionExpression (own this)', () => {
    const { ast, renamed } = runTransform(
      'const obj = { a: 1, fn: function () { return this.a; } }; obj.a; obj.fn();'
    );
    expect(renamed).toBe(0);
    expect(inspect(ast, 'obj').keys).toEqual(['a', 'fn']);
  });

  it('bails when the object contains an ObjectMethod', () => {
    const { ast, renamed } = runTransform(
      'const obj = { a: 1, fn() { return 2; } }; obj.a;'
    );
    expect(renamed).toBe(0);
  });

  it('renames even when a property value is an arrow function (no own this)', () => {
    // Arrow doesn't bind `this`, and the closure over `obj.a` goes
    // through `obj.a` which is a safe access context — so the binding
    // is still closed.
    const { ast, renamed } = runTransform(
      'const obj = { a: 1, fn: () => obj.a + 1 }; obj.a; obj.fn;'
    );
    expect(renamed).toBe(1);
    const info = inspect(ast, 'obj');
    expect(info.keys).not.toContain('a');
    expect(info.keys).not.toContain('fn');
    // Both keys in declaration must be reachable from the access sites.
    for (const p of info.accessProps) {
      expect(info.keys).toContain(p);
    }
  });

  it('bails on reassignment to the binding', () => {
    const { ast, renamed } = runTransform('let obj = { a: 1 }; obj.a; obj = { b: 2 };');
    expect(renamed).toBe(0);
  });

  it('bails on access to a skip-listed property name', () => {
    const { ast, renamed } = runTransform('const obj = { a: 1 }; obj.a; obj.toString;');
    expect(renamed).toBe(0);
  });

  it('bails when the declaration defines a skip-listed key', () => {
    const { ast, renamed } = runTransform('const obj = { constructor: 1, a: 2 }; obj.a;');
    expect(renamed).toBe(0);
  });

  it('bails when the object is assigned to module.exports', () => {
    const { ast, renamed } = runTransform('const obj = { a: 1 }; module.exports = obj;');
    expect(renamed).toBe(0);
  });

  it('treats shorthand declaration keys as renamable', () => {
    const { ast, renamed } = runTransform('const x = 1, y = 2; const obj = { x, y }; obj.x; obj.y;');
    expect(renamed).toBe(1);
    const info = inspect(ast, 'obj');
    expect(info.keys).not.toContain('x');
    expect(info.keys).not.toContain('y');
  });
});

describe('applyClosedObjectRename — end-to-end obfuscate', () => {
  beforeAll(() => {
    (global as any).setInterval = () => 0;
  });

  // Low ratio so heavier transforms stay off and the assertion targets
  // just the rename correctness.
  const OPTS = { targetTokens: 2000 };

  it('renamed closed object still returns correct values', () => {
    const code = `
      function run() {
        const obj = { foo: 10, bar: 20, baz: 30 };
        return obj.foo + obj.bar + obj.baz;
      }
      module.exports = { tot: run() };
    `;
    const out = obfuscate(code, OPTS);
    // The literal source words 'foo'/'bar'/'baz' should not survive
    // verbatim anywhere in the output — they were renamed and then
    // XOR-packed into the string array.
    expect(out).not.toContain('foo');
    expect(out).not.toContain('bar');
    expect(out).not.toContain('baz');
    const mod: any = { exports: {} };
    const fn = new Function('module', 'exports', out);
    fn(mod, mod.exports);
    expect(mod.exports.tot).toBe(60);
  });

  it('escaped object still runs correctly (keys preserved)', () => {
    const code = `
      function make() {
        const obj = { visible: 7 };
        return obj;
      }
      module.exports = { payload: make() };
    `;
    const out = obfuscate(code, OPTS);
    const mod: any = { exports: {} };
    const fn = new Function('module', 'exports', out);
    fn(mod, mod.exports);
    expect(mod.exports.payload).toEqual({ visible: 7 });
  });

  it('handles mixed access patterns (read, write, update, call-free method through arrow)', () => {
    const code = `
      function run() {
        const counters = { hits: 0, misses: 0 };
        counters.hits++;
        counters.hits++;
        counters.misses += 2;
        counters.hits = counters.hits + 1;
        return counters.hits * 10 + counters.misses;
      }
      module.exports = { r: run() };
    `;
    const out = obfuscate(code, OPTS);
    const mod: any = { exports: {} };
    const fn = new Function('module', 'exports', out);
    fn(mod, mod.exports);
    // hits = 3 (two ++ then +1), misses = 2.
    expect(mod.exports.r).toBe(32);
  });

  it('skip-listed property prevents rename, code still works', () => {
    const code = `
      function run() {
        const obj = { a: 1 };
        return obj.a + (obj.toString === Object.prototype.toString ? 100 : 0);
      }
      module.exports = { r: run() };
    `;
    const out = obfuscate(code, OPTS);
    const mod: any = { exports: {} };
    const fn = new Function('module', 'exports', out);
    fn(mod, mod.exports);
    expect(mod.exports.r).toBe(101);
  });

  describe('mixed dot/bracket fixture', () => {
    const FIXTURE = `
      function run() {
        const tally = { "": 1, alphaCount: 2, betaTotal: 3, bump: (n) => n * 2 };
        tally["alphaCount"] += tally.betaTotal;
        tally.betaTotal = tally["bump"](tally[""]);
        tally[""]++;
        return tally.alphaCount * 100 + tally?.["betaTotal"] * 10 + tally[""];
      }
      module.exports = { r: run() };
    `;

    // Downstream string encoding can hide a missed rename in the final
    // text, so key disappearance is checked on the standalone AST.
    it('standalone pass removes every declared key from declaration and accesses', () => {
      const { ast, renamed } = runTransform(FIXTURE);
      expect(renamed).toBe(1);
      const info = inspect(ast, 'tally');
      for (const k of ['', 'alphaCount', 'betaTotal', 'bump']) expect(info.keys).not.toContain(k);
      const acc = memberAccesses(ast, 'tally');
      expect(acc).toHaveLength(9);
      for (const a of acc) {
        expect(a.computed).toBe(false);
        expect(info.keys).toContain(a.name);
      }
    });

    it('obfuscate output computes the original result', () => {
      const out = obfuscate(FIXTURE, OPTS);
      const mod: any = { exports: {} };
      new Function('module', 'exports', out)(mod, mod.exports);
      // alphaCount = 5, betaTotal = 2, "" = 2.
      expect(mod.exports.r).toBe(522);
    });
  });
});

describe('applyClosedObjectRename — method calls bind `this` (issue #40)', () => {
  it.each([
    // A function defined elsewhere, stored on the object and called as a method.
    'const base = { hi() { return this.tag; } }; const other = { tag: 1, hi: base.hi }; other.hi();',
    'function hi() { return this.tag; } const other = { tag: 1, hi }; other.hi();',
    'function hi() { return this.tag; } const other = { tag: 1, hi }; (other.hi)();',
    'function hi() { return this.tag; } const other = { tag: 1, hi }; other?.hi();',
    'function hi() { return this.tag; } const other = { tag: 1, hi }; other.hi`x`;',
    'const hi = function () { return this.tag; }; const other = { tag: 1, hi }; other.hi();',
    // Any value we cannot see through: call results, parameters, globals.
    'function f(fn) { const other = { tag: 1, hi: fn }; return other.hi(); }',
    'const other = { tag: 1, hi: makeFn() }; other.hi();',
    'const other = { tag: 1, hi: someGlobal }; other.hi();',
    // `this` reachable through super or a direct eval.
    'function hi() { return eval("this.tag"); } const other = { tag: 1, hi }; other.hi();',
    // The binding or the key is reassigned.
    'function hi() { return 1; } const other = { tag: 1, hi }; other.hi = function () { return this.tag; }; other.hi();',
    'let hi = () => 1; hi = function () { return this.tag; }; const other = { tag: 1, hi }; other.hi();',
    'var hi = () => 1; var hi = function () { return this.tag; }; const other = { tag: 1, hi }; other.hi();',
    // Called but not declared: an inherited method (receives `this`).
    'const other = { tag: 1 }; other.__defineGetter__("t", function () { return this.tag; }); other.t;',
  ])('bails: %s', code => {
    expect(runTransform(code).renamed).toBe(0);
  });

  it.each([
    'const other = { tag: 1, hi: () => 2 }; other.hi();',
    'function hi() { return 2; } const other = { tag: 1, hi }; other.hi();',
    'function hi() { return function () { return this; }; } const other = { tag: 1, hi }; other.hi();',
    'const hi = () => 2; const other = { tag: 1, hi }; other.hi();',
    'const hi = function () { return 2; }; const other = { tag: 1, hi }; other.hi();',
    // Not a method call: the borrowed function runs with `this` undefined.
    'const base = { hi() { return this.tag; } }; const other = { tag: 1, hi: base.hi }; (0, other.hi)();',
    'const base = { hi() { return this.tag; } }; const other = { tag: 1, hi: base.hi }; const h = other.hi; h();',
  ])('still renames provably this-free callees: %s', code => {
    expect(runTransform(code).renamed).toBe(1);
  });
});

/**
 * Every member access on `bindingName` whose property name is statically
 * known, in source order: dot accesses and string-literal bracket accesses.
 */
function memberAccesses(ast: any, bindingName: string): Array<{ name: string; computed: boolean; optional: boolean }> {
  const out: Array<{ name: string; computed: boolean; optional: boolean }> = [];
  estraverse.traverse(ast.program, {
    enter(node: any) {
      if (
        (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') &&
        node.object && node.object.type === 'Identifier' && node.object.name === bindingName
      ) {
        const p = node.property;
        if (!node.computed && p.type === 'Identifier') {
          out.push({ name: p.name, computed: false, optional: !!node.optional });
        } else if (node.computed && p.type === 'StringLiteral') {
          out.push({ name: p.value, computed: true, optional: !!node.optional });
        }
      }
    },
    fallback: 'iteration',
  } as any);
  return out;
}

/** Run a function body and return its result. */
function evalBody(code: string): unknown {
  return new Function(code)();
}

/** Print the transformed AST, reparse it (syntax check) and execute it. */
function printAndRun(ast: any): unknown {
  const printed = recast.print(ast).code;
  parse(printed);
  return evalBody(printed);
}

describe('applyClosedObjectRename — literal bracket accesses', () => {
  const EXAMPLE = `
    function attempts() {
      const policy = { retryLimit: 2, increment: 1 };
      policy["retryLimit"] += policy.increment;
      return policy?.["retryLimit"];
    }
    return attempts();
  `;

  it('renames the ticket example consistently across declaration, write and read sites', () => {
    const { ast, renamed } = runTransform(EXAMPLE);
    expect(renamed).toBe(1);
    const info = inspect(ast, 'policy');
    expect(info.keys).toHaveLength(2);
    expect(new Set(info.keys).size).toBe(2);
    expect(info.keys).not.toContain('retryLimit');
    expect(info.keys).not.toContain('increment');
    const [retryKey, incKey] = info.keys;

    // Write site, read site, optional read site: all now dot accesses,
    // the optional flag preserved.
    expect(memberAccesses(ast, 'policy')).toEqual([
      { name: retryKey, computed: false, optional: false },
      { name: incKey, computed: false, optional: false },
      { name: retryKey, computed: false, optional: true },
    ]);

    const printed = recast.print(ast).code;
    expect(printed).not.toContain('retryLimit');
    expect(printed).not.toContain('increment');
    expect(printAndRun(ast)).toBe(evalBody(EXAMPLE));
    expect(evalBody(EXAMPLE)).toBe(3);
  });

  it('decodes escaped string spellings of a declared key', () => {
    const code = 'const o = { retryLimit: 2 }; return o["retry\\u004cimit"] + o.retryLimit;';
    const { ast, renamed } = runTransform(code);
    expect(renamed).toBe(1);
    const [key] = inspect(ast, 'o').keys;
    expect(key).not.toBe('retryLimit');
    expect(memberAccesses(ast, 'o').map(a => a.name)).toEqual([key, key]);
    expect(printAndRun(ast)).toBe(evalBody(code));
  });

  it('renames an empty-string key', () => {
    const code = 'const o = { "": 5, a: 1 }; return o[""] + o.a;';
    const { ast, renamed } = runTransform(code);
    expect(renamed).toBe(1);
    const info = inspect(ast, 'o');
    expect(info.keys).not.toContain('');
    expect(info.keys).not.toContain('a');
    expect(memberAccesses(ast, 'o').map(a => a.name)).toEqual(info.keys);
    expect(printAndRun(ast)).toBe(evalBody(code));
  });

  it('keeps a literal bracket call to an arrow working', () => {
    const code = 'const o = { f: (x) => x + 1, n: 1 }; return o["f"](o.n) + o?.["f"](10);';
    const { ast, renamed } = runTransform(code);
    expect(renamed).toBe(1);
    expect(inspect(ast, 'o').keys).not.toContain('f');
    expect(printAndRun(ast)).toBe(evalBody(code));
  });

  it.each([
    // A regular function reading the receiver, referenced through an identifier.
    ['function hi() { return this.tag; } const o = { tag: 1, hi }; return o["hi"]();', ['tag', 'hi']],
    ['const hi = function () { return this.tag; }; const o = { tag: 1, hi }; return o?.["hi"]();', ['tag', 'hi']],
    // Bracket write then dot call (and the reverse) of the same property.
    ['const o = { tag: 1, f: () => 1 }; o["f"] = function () { return this.tag; }; return o.f();', ['tag', 'f']],
    ['const o = { tag: 1, f: () => 1 }; o.f = function () { return this.tag; }; return o["f"]();', ['tag', 'f']],
  ])('bails on a this-observing bracket call: %s', (code, keys) => {
    const { ast, renamed } = runTransform(code as string);
    expect(renamed).toBe(0);
    expect(inspect(ast, 'o').keys).toEqual(keys);
    expect(printAndRun(ast)).toBe(evalBody(code as string));
  });

  it.each([
    // Mixed static/dynamic: the dynamic access disqualifies literal accesses before and after it.
    ['const o = { a: 1, b: 2 }; o["a"]; o.b; o[k];', ['a', 'b']],
    ['const o = { a: 1, b: 2 }; o[k]; o["a"]; o.b;', ['a', 'b']],
    // Skip-listed names.
    ['const o = { a: 1 }; o["a"]; o["toString"]();', ['a']],
    ['const o = { a: 1 }; o.a; o["constructor"];', ['a']],
    // Undeclared inherited name.
    ['const o = { tag: 1 }; o["tag"]; o["__defineGetter__"]("t", function () { return this.tag; });', ['tag']],
    // Undeclared non-inherited name: the bracket form is restricted to declared keys.
    ['const o = { a: 1 }; o["a"]; o["missing"];', ['a']],
    // Non-string literal and non-literal computed properties.
    ['const o = { a: 1, 0: 2 }; o["a"]; o[0];', ['a']],
    ['const o = { a: 1 }; o["a"]; o[`a`];', ['a']],
    ['const o = { a: 1 }; o["a"]; o["a" + ""];', ['a']],
  ])('keeps every key of an excluded binding: %s', (code, keys) => {
    const before = memberAccesses(parse(code as string), 'o');
    const { ast, renamed } = runTransform(code as string);
    expect(renamed).toBe(0);
    const after = inspect(ast, 'o').keys;
    for (const k of keys as string[]) expect(after).toContain(k);
    // Access sites, bracket and dot, are untouched.
    expect(memberAccesses(ast, 'o')).toEqual(before);
  });
});
