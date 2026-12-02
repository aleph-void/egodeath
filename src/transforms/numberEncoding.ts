import { randInt, pick } from '../transformHelpers';
import { VISITOR_KEYS } from '../visitorKeys';
import { isLiteralNamePosition } from '../ast';
import * as estraverse from 'estraverse';

// ---- AST builders ----

function num(value: number): any {
  // Represent negatives as `(-|value|)` — a parenthesized UnaryExpression.
  // Two reasons we must wrap:
  //   1) A bare negative NumericLiteral prints as "-5", which placed next
  //      to a binary "-" collapses to "a--5" ("Invalid left-hand side in
  //      prefix operation") in minified output.
  //   2) recast prints `UnaryExpression(-, UnaryExpression(-, ...))` as
  //      "--4" with no separating space — also tokenizing as decrement.
  // Parenthesizing the unary minus forces recast to emit parens, which
  // breaks both adjacencies and round-trips safely through terser.
  if (value < 0) {
    const u = unary('-', num(-value));
    return paren(u);
  }
  // Use hex representation sometimes for extra obscurity
  if (value > 9 && randInt(0, 1) === 1) {
    return { type: 'NumericLiteral', value, extra: { rawValue: value, raw: '0x' + value.toString(16) } };
  }
  return { type: 'NumericLiteral', value };
}

function bin(op: string, left: any, right: any): any {
  return { type: 'BinaryExpression', operator: op, left, right };
}

function unary(op: string, argument: any, prefix = true): any {
  return { type: 'UnaryExpression', operator: op, argument, prefix };
}

function paren(expr: any): any {
  expr.extra = expr.extra || {};
  expr.extra.parenthesized = true;
  return expr;
}

// ---- Encoding strategies ----
// Each takes a target integer and returns an AST expression that evaluates to it.

type Encoder = (n: number) => any;

/**
 * Double bitwise NOT: ~~n === n for int32.
 * Wraps in an extra operation for complexity.
 *   42 → ~~42  (but 42 itself is encoded via another strategy)
 * We use: ~~(n ^ 0) since (n ^ 0) === n
 */
const doubleNotXor: Encoder = (n) => {
  const mask = randInt(1, 255);
  // ~~((n ^ mask) ^ mask) === n
  return unary('~', unary('~',
    paren(bin('^', paren(bin('^', num(n ^ mask), num(mask))), num(0)))
  ));
};

/**
 * Shift + add/subtract: break n into (base << shift) + remainder
 *   42 → (5 << 3) + 2   (5*8 + 2 = 42)
 */
const shiftAdd: Encoder = (n) => {
  const shift = randInt(1, 4);
  const divisor = 1 << shift;
  const base = Math.floor(n / divisor);
  const remainder = n - (base * divisor);

  if (remainder === 0) {
    return paren(bin('<<', num(base), num(shift)));
  }
  if (remainder > 0) {
    return paren(bin('+', paren(bin('<<', num(base), num(shift))), num(remainder)));
  }
  return paren(bin('-', paren(bin('<<', num(base), num(shift))), num(-remainder)));
};

/**
 * XOR identity: (n ^ key) ^ key === n
 *   42 → (42 ^ 0x37) ^ 0x37
 */
const xorIdentity: Encoder = (n) => {
  const key = randInt(1, 0xFFFF);
  return paren(bin('^', paren(bin('^', num(n), num(key))), num(key)));
};

/**
 * Addition/subtraction with random offset:
 *   42 → (42 + 137) - 137
 */
const addSubOffset: Encoder = (n) => {
  const offset = randInt(50, 500);
  if (randInt(0, 1) === 0) {
    return paren(bin('-', num(n + offset), num(offset)));
  }
  return paren(bin('+', num(n - offset), num(offset)));
};

/**
 * Multiplication + remainder:
 *   42 → 6 * 7 + 0   or   42 → 8 * 5 + 2
 */
const mulAdd: Encoder = (n) => {
  // Pick a random factor between 2 and 13
  const factor = randInt(2, 13);
  const quotient = Math.floor(n / factor);
  const remainder = n - (quotient * factor);

  if (remainder === 0) {
    return paren(bin('*', num(quotient), num(factor)));
  }
  if (remainder > 0) {
    return paren(bin('+', paren(bin('*', num(quotient), num(factor))), num(remainder)));
  }
  return paren(bin('-', paren(bin('*', num(quotient), num(factor))), num(-remainder)));
};

/**
 * Bitwise OR with 0 wrapping another expression:
 *   42 → ((n + k - k) | 0)
 * The |0 ensures int32 and adds visual noise.
 */
const orZeroWrap: Encoder = (n) => {
  const k = randInt(1, 255);
  return paren(bin('|',
    paren(bin('-', paren(bin('+', num(n), num(k))), num(k))),
    num(0)
  ));
};

/**
 * Complement trick: ~n === -(n+1), so n === ~(-(n+1)) === ~(-n-1)
 *   42 → ~(-43)
 */
const complementNeg: Encoder = (n) => {
  return unary('~', paren(unary('-', num(n + 1))));
};

/**
 * Nested shifts: combine left and right shifts
 *   42 → ((42 << 3) >> 3)   — but use a scrambled intermediate
 *   42 → ((n << s) >>> s) where the shift preserves value for small n
 */
const nestedShift: Encoder = (n) => {
  const shift = randInt(1, 4);
  // (n << s) >>> s === n  for 0 <= n < 2^(32-s)
  // Other int32 values lose high bits (or their sign). Use an identity
  // valid across the full int32 range instead.
  if (n < 0 || n >= 2 ** (32 - shift)) return xorIdentity(n);
  return paren(bin('>>>', paren(bin('<<', num(n), num(shift))), num(shift)));
};

/**
 * Two-layer: apply two simple operations
 *   42 → (((42 ^ key1) + offset) - offset) ^ key1
 * Simplified: ((n ^ k) - n + n) ^ k  but we use add/xor combo
 */
const twoLayer: Encoder = (n) => {
  const key = randInt(1, 0xFF);
  const scrambled = n ^ key;
  // (scrambled ^ key) === n
  return paren(bin('^', num(scrambled), num(key)));
};

/**
 * Division trick: n === (n * k) / k
 *   42 → (42 * 7) / 7  →  294 / 7
 */
const divisionTrick: Encoder = (n) => {
  const k = pick([2, 3, 5, 7, 11, 13]);
  return paren(bin('/', num(n * k), num(k)));
};

/**
 * Subtraction from larger: n === big - (big - n)
 *   42 → 1000 - 958
 */
const subFromLarger: Encoder = (n) => {
  const big = randInt(Math.abs(n) + 100, Math.abs(n) + 1000);
  return paren(bin('-', num(big), num(big - n)));
};

// ---- Registry ----

const ENCODERS: Encoder[] = [
  doubleNotXor,
  shiftAdd,
  xorIdentity,
  addSubOffset,
  mulAdd,
  orZeroWrap,
  complementNeg,
  nestedShift,
  twoLayer,
  divisionTrick,
  subFromLarger,
];

/**
 * Encode a number using a randomly selected strategy.
 * Can optionally apply two layers of encoding for extra obscurity.
 */
function encodeNumber(n: number): any {
  const encoder = pick(ENCODERS);
  let expr = encoder(n);

  // 30% chance: wrap the result in a second layer
  if (randInt(1, 10) <= 3) {
    // Wrap with |0 to assert int and add noise
    expr = paren(bin('|', expr, num(0)));
  }

  return expr;
}

function encodeBoolean(value: boolean): any {
  const left = randInt(1, 255);
  const right = randInt(1, 255);
  const equality = randInt(0, 1) === 0;
  const result = left ^ right;
  const expected = value === equality ? result : result + randInt(1, 255);
  return paren(bin(equality ? '===' : '!==', bin('^', num(left), num(right)), num(expected)));
}

function encodeBigInt(value: bigint): any {
  const mask = BigInt(randInt(1, 0xffff));
  return paren(bin('^',
    { type: 'BigIntLiteral', value: value ^ mask },
    { type: 'BigIntLiteral', value: mask },
  ));
}

// ---- Exclusions ----

/**
 * Numbers that should not be encoded:
 * - 0, 1, -1: too common, encoding them bloats output
 * - Non-integers: bitwise operations truncate to int32
 * - Very large numbers: may overflow int32 in bitwise ops
 * - NaN, Infinity
 */
function shouldEncode(value: number): boolean {
  if (!Number.isFinite(value)) return false;
  if (!Number.isInteger(value)) return false;
  if (value === 0 || value === 1 || value === -1) return false;
  // Stay within safe int32 range for bitwise operations
  if (value > 0x7FFFFFFF || value < -0x80000000) return false;
  return true;
}

/**
 * Check if this numeric node is in a position where encoding it
 * would break something (e.g., array index in destructuring,
 * switch case values that need to be literals, etc.)
 */
function shouldSkipPosition(node: any, parent: any): boolean {
  if (!parent) return false;
  // Switch case test values are intentionally NOT skipped. `case <expr>:` is
  // legal — the test is evaluated and compared to the discriminant with ===,
  // so an encoded expression that evaluates to the same integer still matches.
  // Encoding them defeats the literal-case optimization an analyzer (or engine)
  // would otherwise get, and keeps CFF state-machine case labels consistent
  // with the `_s = <state>` assignments, which are already encoded.
  // Object property keys: {3: "value"} — expressions not allowed without []
  if ((parent.type === 'Property' || parent.type === 'ObjectProperty') && parent.key === node) return true;
  // Method/getter/setter/class-member keys with numeric names: `get 0() {}`,
  // `class { 1() {} }` — same rule, an expression needs a computed key.
  if (isLiteralNamePosition(node, parent)) return true;
  return false;
}

// ---- Main transform ----

/**
 * Replace integer, BigInt, and boolean literals with equivalent expressions.
 *
 *   42  →  (5 << 3) + 2
 *   100 →  ~~((100 ^ 0xa3) ^ 0xa3)
 *   7   →  (~(-8))
 *
 * Each instance is uniquely generated even for the same number.
 * 11 different encoding strategies are randomly selected.
 */
export function applyNumberEncoding(ast: any): void {
  const replacements: { node: any; encoded: any }[] = [];

  estraverse.traverse(ast.program, {
    keys: VISITOR_KEYS,
    enter(node: any, parent: any) {
      if (shouldSkipPosition(node, parent)) return;
      const { type, value } = node;
      if (type === 'BooleanLiteral' || (type === 'Literal' && typeof value === 'boolean')) {
        replacements.push({ node, encoded: encodeBoolean(value) });
      } else if (type === 'BigIntLiteral' || (type === 'Literal' && typeof value === 'bigint')) {
        replacements.push({ node, encoded: encodeBigInt(BigInt(value)) });
      } else if ((type === 'NumericLiteral' || (type === 'Literal' && typeof value === 'number')) &&
                 shouldEncode(value)) {
        replacements.push({ node, encoded: encodeNumber(value) });
      }
    },
    fallback: 'iteration',
  } as any);

  // Apply replacements by morphing nodes in-place
  for (const { node, encoded } of replacements) {
    Object.keys(node).forEach((k) => delete node[k]);
    Object.assign(node, encoded);
  }
}
