import { VISITOR_KEYS } from '../visitorKeys';
import * as estraverse from 'estraverse';

const COALESCIBLE_KINDS = new Set(['var', 'let', 'const']);

/**
 * A declaration can join a run when it is a plain `var`/`let`/`const`
 * (not `using`, `await using` or a TypeScript `declare`) and every
 * declarator binds a simple identifier. Destructuring is left alone in v1.
 */
function isCoalescible(stmt: any): boolean {
  return (
    stmt != null &&
    stmt.type === 'VariableDeclaration' &&
    COALESCIBLE_KINDS.has(stmt.kind) &&
    !stmt.declare &&
    Array.isArray(stmt.declarations) &&
    stmt.declarations.length > 0 &&
    stmt.declarations.every((d: any) => d && d.id && d.id.type === 'Identifier')
  );
}

/**
 * Merge each maximal run of adjacent same-kind declarations in one
 * statement list into its first declaration. Declarator and initializer
 * nodes are moved, not copied, so they keep their identity for any
 * analysis that refers to them, and their left-to-right order — and so
 * evaluation order, short-circuiting on a throw, and TDZ behaviour — is
 * unchanged:
 *
 *   const a = f(); const b = g(a);  →  const a = f(), b = g(a);
 *
 * Returns the new statement list (the same array when nothing merged)
 * and the number of declaration statements removed.
 */
function coalesceList(body: any[]): { body: any[]; removed: number } {
  let removed = 0;
  const result: any[] = [];
  let head: any = null;

  for (const stmt of body) {
    if (isCoalescible(stmt)) {
      if (head && head.kind === stmt.kind) {
        head.declarations.push(...stmt.declarations);
        removed++;
        continue;
      }
      head = stmt;
    } else {
      head = null;
    }
    result.push(stmt);
  }

  return { body: removed > 0 ? result : body, removed };
}

/**
 * Coalesce adjacent `var`/`let`/`const` declarations of the same kind in
 * every Program body, BlockStatement body and SwitchCase consequent.
 * Each switch case is its own list, so runs never cross a case boundary.
 * Loop headers, labeled statement bodies and export wrappers are not
 * statement lists of plain declarations and are left untouched.
 *
 * Idempotent: a second application removes nothing.
 *
 * @returns the number of declaration statements removed.
 */
export function applyDeclarationCoalescing(ast: any): number {
  let total = 0;
  const root = ast.type === 'File' ? ast.program : ast;

  estraverse.traverse(root, {
    keys: VISITOR_KEYS,
    enter(node: any) {
      let key: 'body' | 'consequent' | null = null;
      if ((node.type === 'Program' || node.type === 'BlockStatement') && Array.isArray(node.body)) {
        key = 'body';
      } else if (node.type === 'SwitchCase' && Array.isArray(node.consequent)) {
        key = 'consequent';
      }
      if (!key) return;

      const { body, removed } = coalesceList(node[key]);
      if (removed > 0) {
        node[key] = body;
        total += removed;
      }
    },
    fallback: 'iteration',
  } as any);

  return total;
}
