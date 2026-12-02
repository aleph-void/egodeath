import { VISITOR_KEYS } from '../visitorKeys';
import * as estraverse from 'estraverse';

/** The masked local takes values 0 through 7, so the mask has eight bits. */
const DOMAIN_MASK = 7;

function isNumber(node: any, value?: number): boolean {
  return (
    node != null &&
    (node.type === 'NumericLiteral' || (node.type === 'Literal' && typeof node.value === 'number')) &&
    (value === undefined || node.value === value)
  );
}

function isBoolean(node: any, value: boolean): boolean {
  return (
    node != null &&
    (node.type === 'BooleanLiteral' || node.type === 'Literal') &&
    node.value === value
  );
}

function isName(node: any, name: string): boolean {
  return node != null && node.type === 'Identifier' && node.name === name;
}

/** An integer literal in the masked domain, 0 through 7, or null. */
function domainLiteral(node: any): number | null {
  if (!isNumber(node)) return null;
  const v = node.value;
  return Number.isInteger(v) && v >= 0 && v <= DOMAIN_MASK ? v : null;
}

/** `return true;` or `return false;` with exactly that literal. */
function returnsBoolean(stmt: any, value: boolean): boolean {
  return stmt != null && stmt.type === 'ReturnStatement' && isBoolean(stmt.argument, value);
}

/**
 * `const n = x & 7;` (or `let`/`var`): one declarator binding a name other
 * than the parameter, initialized by the parameter bitwise-ANDed with the
 * literal 7. Returns the local's name.
 */
function maskedLocal(stmt: any, param: string): string | null {
  if (
    stmt == null ||
    stmt.type !== 'VariableDeclaration' ||
    !['var', 'let', 'const'].includes(stmt.kind) ||
    stmt.declare ||
    !Array.isArray(stmt.declarations) ||
    stmt.declarations.length !== 1
  ) {
    return null;
  }
  const decl = stmt.declarations[0];
  const init = decl.init;
  if (
    !decl.id || decl.id.type !== 'Identifier' || decl.id.name === param ||
    !init || init.type !== 'BinaryExpression' || init.operator !== '&' ||
    !isName(init.left, param) || !isNumber(init.right, DOMAIN_MASK)
  ) {
    return null;
  }
  return decl.id.name;
}

/**
 * Members of `n === a || n === b || ...` (either operand order, any
 * grouping of `||`), or null if any leaf is something else.
 */
function disjunctionMembers(test: any, local: string): number[] | null {
  if (test == null) return null;
  if (test.type === 'LogicalExpression' && test.operator === '||') {
    const left = disjunctionMembers(test.left, local);
    const right = left && disjunctionMembers(test.right, local);
    return left && right ? left.concat(right) : null;
  }
  if (test.type !== 'BinaryExpression' || test.operator !== '===') return null;
  if (isName(test.left, local)) {
    const v = domainLiteral(test.right);
    return v === null ? null : [v];
  }
  if (isName(test.right, local)) {
    const v = domainLiteral(test.left);
    return v === null ? null : [v];
  }
  return null;
}

/**
 * `if (n === 1 || n === 4 || n === 6) return true; return false;`
 * The consequent may be braced; there must be no else branch.
 */
function ifMembers(rest: any[], local: string): number[] | null {
  if (rest.length !== 2) return null;
  const [ifStmt, fallback] = rest;
  if (ifStmt.type !== 'IfStatement' || ifStmt.alternate || !returnsBoolean(fallback, false)) return null;
  let yes = ifStmt.consequent;
  if (yes.type === 'BlockStatement') {
    if (yes.body.length !== 1 || (Array.isArray(yes.directives) && yes.directives.length > 0)) return null;
    yes = yes.body[0];
  }
  if (!returnsBoolean(yes, true)) return null;
  return disjunctionMembers(ifStmt.test, local);
}

/**
 * `switch (n) { case 1: case 4: case 6: return true; default: return false; }`
 * Every labelled case but the last is empty; the last returns true; the
 * default comes last and returns false. Any other fall-through, a case
 * test that is not a domain literal, or extra statements disqualify it.
 */
function switchMembers(rest: any[], local: string): number[] | null {
  if (rest.length !== 1) return null;
  const sw = rest[0];
  if (sw.type !== 'SwitchStatement' || !isName(sw.discriminant, local)) return null;
  const cases: any[] = sw.cases;
  if (cases.length < 2) return null;
  const dflt = cases[cases.length - 1];
  if (dflt.test !== null || dflt.consequent.length !== 1 || !returnsBoolean(dflt.consequent[0], false)) return null;

  const members: number[] = [];
  const labelled = cases.slice(0, -1);
  for (let i = 0; i < labelled.length; i++) {
    const c = labelled[i];
    const v = domainLiteral(c.test);
    if (v === null) return null;
    const last = i === labelled.length - 1;
    if (last ? c.consequent.length !== 1 || !returnsBoolean(c.consequent[0], true) : c.consequent.length !== 0) {
      return null;
    }
    members.push(v);
  }
  return members;
}

/**
 * Membership of a function body shaped as `[maskedLocal, ...predicate]`,
 * plus the local's name, or null when the function is not eligible.
 */
export function matchMembershipPredicate(fn: any): { local: string; members: number[] } | null {
  if (
    fn == null ||
    (fn.type !== 'FunctionDeclaration' && fn.type !== 'FunctionExpression') ||
    fn.async || fn.generator ||
    !Array.isArray(fn.params) || fn.params.length !== 1 || fn.params[0].type !== 'Identifier' ||
    !fn.body || fn.body.type !== 'BlockStatement' ||
    (Array.isArray(fn.body.directives) && fn.body.directives.length > 0)
  ) {
    return null;
  }
  const body: any[] = fn.body.body;
  if (body.length < 2) return null;
  const local = maskedLocal(body[0], fn.params[0].name);
  if (!local) return null;
  const rest = body.slice(1);
  const members = ifMembers(rest, local) ?? switchMembers(rest, local);
  return members ? { local, members } : null;
}

/** Eight-bit membership mask: bit k is set when k is a member. */
export function membershipMask(members: number[]): number {
  return members.reduce((mask, k) => mask | (1 << k), 0);
}

/** `return ((mask >>> n) & 1) === 1;` built from fresh nodes. */
export function buildMembershipReturn(local: string, mask: number): any {
  return {
    type: 'ReturnStatement',
    argument: {
      type: 'BinaryExpression',
      operator: '===',
      left: {
        type: 'BinaryExpression',
        operator: '&',
        left: {
          type: 'BinaryExpression',
          operator: '>>>',
          left: { type: 'NumericLiteral', value: mask },
          right: { type: 'Identifier', name: local },
        },
        right: { type: 'NumericLiteral', value: 1 },
      },
      right: { type: 'NumericLiteral', value: 1 },
    },
  };
}

/**
 * Lower a small membership predicate over `x & 7` to one bit-mask test,
 * so the if/disjunction and switch spellings of the same set emit the
 * same statement:
 *
 *   const n = x & 7; if (n === 1 || n === 4 || n === 6) return true; return false;
 *   const n = x & 7; switch (n) { case 1: case 4: case 6: return true; default: return false; }
 *     →  const n = x & 7; return ((82 >>> n) & 1) === 1;
 *
 * Eligible functions are non-async, non-generator function declarations
 * and expressions with one simple parameter and no directives, whose body
 * is exactly the masked declaration followed by one of the two shapes
 * above. Comparisons are strict equality against integer literals 0
 * through 7, and the switch must be consecutive empty case labels sharing
 * one `return true` followed by a final `default: return false`.
 *
 * The declaration of `n` is kept as is, so the argument is still coerced
 * exactly once — including any `valueOf` side effect or throw, and the
 * TypeError for a Symbol or BigInt — even when the mask is constant.
 * After that, `n` is an integer in 0..7, so `(mask >>> n) & 1` reads the
 * same membership the original comparisons tested.
 *
 * Idempotent: the emitted return matches neither shape.
 *
 * @returns the number of functions lowered.
 */
export function applyPredicateLowering(ast: any): number {
  let lowered = 0;
  const root = ast.type === 'File' ? ast.program : ast;

  estraverse.traverse(root, {
    keys: VISITOR_KEYS,
    leave(node: any) {
      const match = matchMembershipPredicate(node);
      if (!match) return;
      node.body.body = [node.body.body[0], buildMembershipReturn(match.local, membershipMask(match.members))];
      lowered++;
    },
    fallback: 'iteration',
  } as any);

  return lowered;
}
