import { VISITOR_KEYS } from '../visitorKeys';
import * as estraverse from 'estraverse';

/**
 * The single return a branch consists of: either a direct
 * `ReturnStatement`, or a block holding exactly that one statement and no
 * directives. Anything else — declarations, logging, labels, nested
 * statements — makes the branch ineligible.
 */
function soleReturn(branch: any): any | null {
  if (!branch) return null;
  if (branch.type === 'ReturnStatement') return branch;
  if (
    branch.type === 'BlockStatement' &&
    Array.isArray(branch.body) &&
    branch.body.length === 1 &&
    branch.body[0].type === 'ReturnStatement' &&
    !(Array.isArray(branch.directives) && branch.directives.length > 0)
  ) {
    return branch.body[0];
  }
  return null;
}

/**
 * A bare `return;` yields undefined. `void 0` says so without reading the
 * name `undefined`, which a local binding could shadow.
 */
function returnValue(ret: any): any {
  return ret.argument ?? {
    type: 'UnaryExpression', operator: 'void', prefix: true,
    argument: { type: 'NumericLiteral', value: 0 },
  };
}

/**
 * Fold an if/else whose two branches each consist of one return into a
 * single return of a conditional expression:
 *
 *   if (p()) { return a(); } else { return b(); }  →  return p() ? a() : b();
 *
 * The test and each branch value are reused once each, so `p()` runs
 * exactly once and only the selected branch is evaluated, as before. The
 * IfStatement is replaced in place, so the return stays in the same
 * function and the same `try`/`finally`, generator or async context.
 *
 * Nodes are visited on exit, so an `else if` chain whose every arm returns
 * folds from the inside out into a nested conditional.
 *
 * Guard clauses (`if (p) return a; return b;`) are not touched.
 * Idempotent: a second application changes nothing.
 *
 * @returns the number of if statements folded.
 */
export function applyConditionalReturns(ast: any): number {
  let folded = 0;
  const root = ast.type === 'File' ? ast.program : ast;

  estraverse.replace(root, {
    keys: VISITOR_KEYS,
    leave(node: any) {
      if (node.type !== 'IfStatement' || !node.alternate) return undefined;
      const yes = soleReturn(node.consequent);
      const no = soleReturn(node.alternate);
      if (!yes || !no) return undefined;

      folded++;
      return {
        type: 'ReturnStatement',
        argument: {
          type: 'ConditionalExpression',
          test: node.test,
          consequent: returnValue(yes),
          alternate: returnValue(no),
        },
      };
    },
    fallback: 'iteration',
  } as any);

  return folded;
}
