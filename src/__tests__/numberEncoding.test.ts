import * as crypto from 'crypto';
import { applyNumberEncoding } from '../transforms/numberEncoding';
import { obfuscate } from '../obfuscator';
import * as recast from 'recast';

const babelParser = require('../babelParser');

function parse(code: string): any {
  return recast.parse(code, { parser: babelParser });
}

function transform(code: string): string {
  const ast = parse(code);
  applyNumberEncoding(ast);
  return recast.print(ast).code;
}

function evalTransformed(code: string, returnExpr: string): any {
  const out = transform(code);
  return new Function(out + '\nreturn ' + returnExpr + ';')();
}

describe('applyNumberEncoding', () => {
  it('produces primitive booleans in expression and switch positions', () => {
    const out = transform(`
      function choose(x) {
        switch (x) { case true: return false; default: return true; }
      }
      var values = [choose(true), choose(false), !false, true === false];
    `);
    expect(out).not.toMatch(/\b(true|false)\b/);
    expect(new Function(out + 'return values;')()).toEqual([false, true, true, false]);
  });

  it('masks BigInts exactly across radices, unary minus, and exponentiation', () => {
    const out = transform('var values = [0n, -0x2a_ffn, 0b101n ** 2n, 9007199254740993123456789n];');
    expect(out).toContain('^');
    expect(new Function(out + 'return values;')()).toEqual(
      ['0', '-11007', '25', '9007199254740993123456789'].map(n => BigInt(n)),
    );
  });

  it('preserves literal names while encoding their values', () => {
    const result = evalTransformed('var obj = {true: false, 42n: true};', 'obj');
    expect(result).toEqual({true: false, '42': true});
  });

  it('replaces numeric literals with expressions', () => {
    const out = transform('var x = 42;');
    // Should not contain a plain 42 as the only thing on the right side
    // The expression will contain operators
    expect(out).toMatch(/[<<>>|^~*\/+-]/);
  });

  it('produces diverse expressions for the same number', () => {
    // Encoding is randomized: each call picks one of ~11 strategies and
    // fills in random constants. Across many samples we should see many
    // distinct outputs. Asserting strict uniqueness of just 3 samples is
    // flaky — the space is large but not so large that every 3-tuple
    // avoids collisions. Instead, assert meaningful variety over a much
    // larger sample so independent collisions don't fail the test.
    const samples = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const out = transform('var x = 42;');
      const m = out.match(/=\s*(.+?);/);
      if (m) samples.add(m[1]);
    }
    expect(samples.size).toBeGreaterThanOrEqual(10);
  });

  it('does not encode 0', () => {
    const out = transform('var x = 0;');
    expect(out).toBe('var x = 0;');
  });

  it('does not encode 1', () => {
    const out = transform('var x = 1;');
    expect(out).toBe('var x = 1;');
  });

  it('does not encode -1', () => {
    const out = transform('var x = -1;');
    expect(out).toBe('var x = -1;');
  });

  it('does not encode floating point numbers', () => {
    const out = transform('var x = 3.14;');
    expect(out).toContain('3.14');
  });

  it('encodes negative integers', () => {
    const result = evalTransformed('var x = -42;', 'x');
    expect(result).toBe(-42);
  });

  it('encodes large numbers within int32 range', () => {
    const result = evalTransformed('var x = 100000;', 'x');
    expect(result).toBe(100000);
  });

  it.each([1, 2, 3, 4])('preserves int32 boundaries with nested shift %i', shift => {
    const limit = 2 ** (32 - shift);
    const values = [limit - 1, limit, 0x7fffffff, -42, -0x80000000]
      .filter(value => value >= -0x80000000 && value <= 0x7fffffff);
    for (const value of values) {
      // Pick encoder 7 (nestedShift), then force the requested shift.
      const bytes = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
      const random = jest.spyOn(crypto, 'randomBytes');
      random.mockReturnValue(bytes(0) as any);
      random.mockReturnValueOnce(bytes(7) as any);
      random.mockReturnValueOnce(bytes(shift - 1) as any);
      try {
        // A direct NumericLiteral also covers negative literals synthesized
        // by earlier transforms, unlike parsed source's UnaryExpression.
        const ast = parse('var x = 42;');
        ast.program.body[0].declarations[0].init.value = value;
        applyNumberEncoding(ast);
        expect(new Function(recast.print(ast).code + '; return x;')()).toBe(value);
      } finally {
        random.mockRestore();
      }
    }
  });

  it('uses bitwise operators', () => {
    // Run many times and check that at least some use bitwise ops
    let hasBitwise = false;
    for (let i = 0; i < 20; i++) {
      const out = transform('var x = 42;');
      if (/[<<>>|^~]/.test(out)) {
        hasBitwise = true;
        break;
      }
    }
    expect(hasBitwise).toBe(true);
  });

  it('sometimes uses hex notation', () => {
    let hasHex = false;
    for (let i = 0; i < 30; i++) {
      const out = transform('var x = 255;');
      if (out.includes('0x')) {
        hasHex = true;
        break;
      }
    }
    expect(hasHex).toBe(true);
  });
});

describe('number encoding correctness', () => {
  const testNumbers = [2, 3, 5, 7, 10, 13, 42, 64, 99, 100, 127, 128, 255, 256, 500, 1000, 9999];

  for (const n of testNumbers) {
    it(`correctly encodes ${n}`, () => {
      const result = evalTransformed(`var x = ${n};`, 'x');
      expect(result).toBe(n);
    });
  }

  it('correctly encodes negative numbers', () => {
    for (const n of [-2, -10, -42, -100, -255]) {
      const result = evalTransformed(`var x = ${n};`, 'x');
      expect(result).toBe(n);
    }
  });

  it('preserves arithmetic with encoded numbers', () => {
    const result = evalTransformed('var x = 10 + 20 + 30;', 'x');
    expect(result).toBe(60);
  });

  it('preserves comparisons with encoded numbers', () => {
    const result = evalTransformed('var x = 42 > 10;', 'x');
    expect(result).toBe(true);
  });

  it('preserves array indexing with encoded numbers', () => {
    const result = evalTransformed('var arr = [10, 20, 30]; var x = arr[2];', 'x');
    expect(result).toBe(30);
  });

  it('handles many numbers in one expression', () => {
    const result = evalTransformed(
      'var x = 5 * 10 + 3 * 7 - 2 * 4;',
      'x',
    );
    expect(result).toBe(63);
  });

  // Brute-force: test 50 random numbers
  it('correctly encodes 50 random integers', () => {
    for (let i = 0; i < 50; i++) {
      const n = Math.floor(Math.random() * 10000) + 2;
      const result = evalTransformed(`var x = ${n};`, 'x');
      expect(result).toBe(n);
    }
  });
});

describe('full pipeline with number encoding', () => {
  it('no plain numeric literals in obfuscated output (except 0 and 1)', () => {
    // Use values above 500. Transforms that run after number encoding emit
    // their own plain literals: the string-array decoder seeds `prevKey` with
    // randInt(1, 255) and offsets indices by randInt(50, 500). Small values
    // like 42/100/255 collided with those about 2% of the time.
    const code = 'var x = 31337; var y = 54321; var z = 99991;';
    const out = obfuscate(code, { targetTokens: 10000 });
    // The specific numbers should not appear as plain literals
    // (they'll be encoded as expressions)
    // Note: they might appear as parts of encoding expressions (e.g., 31337 ^ key)
    // but not as standalone assignments
    expect(out).not.toMatch(/=\s*31337\s*;/);
    expect(out).not.toMatch(/=\s*54321\s*;/);
    expect(out).not.toMatch(/=\s*99991\s*;/);
  });
});

describe('regression: adjacent unary minus does not decay to decrement', () => {
  // Two adjacent unary minus operators (e.g. inside complementNeg when the
  // intermediate value is negative) used to render as `--4` in the output,
  // which tokenizes as the decrement operator and fails with
  // "Invalid left-hand side expression in prefix operation".
  // Negative values must round-trip as parenthesized unary expressions.

  for (const n of [-2, -10, -42, -100, -128, -1000]) {
    it(`encodes ${n} without producing a '--' token`, () => {
      for (let attempt = 0; attempt < 30; attempt++) {
        const out = transform(`var x = ${n};`);
        expect(out).not.toMatch(/--(?=\d|\()/);
        // The encoded form must also evaluate back to n.
        const result = new Function(out + '\nreturn x;')();
        expect(result).toBe(n);
      }
    });
  }

  it('does not emit `--` in a full obfuscation pass on a negative-heavy input', () => {
    const code = `
      function f() {
        var a = -42, b = -100, c = -255, d = -1000;
        var e = a - b + c - d;
        return e + (-7) - (-3);
      }
    `;
    for (let attempt = 0; attempt < 10; attempt++) {
      const out = obfuscate(code, { targetTokens: 10000 });
      // Decrement-without-target should never appear in the output.
      expect(out).not.toMatch(/[^\-]--\d/);
      // And the output must still parse as a program.
      expect(() => new Function(out)).not.toThrow();
    }
  });
});
