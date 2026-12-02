/**
 * Private field rename.
 *
 * Renames a class's literal-initialized private fields (`#remainingAttempts
 * = 2`) and every lexical use of each name (`this.#remainingAttempts`,
 * `obj?.#remainingAttempts`, `#remainingAttempts in value`) to short ASCII
 * names (`#p0`, `#p1`, …). A private name is visible only inside the class
 * body that declares it, so holding an instance — even of an exported class
 * — gives a caller no way to reach it by its spelling. That makes the rename
 * safe for exported classes, unlike closedClassRename's public members.
 *
 * Eligibility, per class tree (a class not nested in another class):
 *
 *   - The tree contains no nested class. A nested class can capture or
 *     shadow an outer private name; skipping the whole tree avoids partial
 *     rewrites.
 *   - Neither the class nor any member is decorated: decorators receive
 *     context objects that expose the private name.
 *   - The tree contains no potential direct `eval(...)` (including a
 *     parenthesized callee or a call inside a closure): evaluated code can
 *     refer to the original spelling.
 *
 * Within an eligible class, only `ClassPrivateProperty` declarations
 * (instance or static) with an explicit string, numeric, boolean, bigint or
 * null literal initializer are renamed. Methods, accessors, uninitialized
 * fields and other initializers keep their names — an anonymous function or
 * class initializer takes the field's name as its runtime `name`. The names
 * of all private declarations, renamed or not, are reserved so a generated
 * name never collides with one that stays.
 *
 * Generated names are ASCII. A non-ASCII private name trips a terser printer
 * bug in the final minify (it quotes the declaration: `#"ฒmő"=[]`, a
 * SyntaxError), recorded in mutatedDeadCode.test.ts.
 */

const LITERAL_INITIALIZERS = new Set([
  'StringLiteral',
  'NumericLiteral',
  'BooleanLiteral',
  'BigIntLiteral',
  'NullLiteral',
]);

const SKIP_KEYS = new Set([
  'loc', 'start', 'end', 'range', 'extra', 'tokens', 'comments',
  'leadingComments', 'trailingComments', 'innerComments', 'original',
]);

function isNode(value: any): boolean {
  return value !== null && typeof value === 'object' && typeof value.type === 'string';
}

/** Visit every node under `root` (inclusive), parent before children. */
function walk(root: any, visit: (node: any) => boolean | void): void {
  const stack: any[] = [root];
  while (stack.length) {
    const node = stack.pop();
    // A visitor returning false prunes the node's children.
    if (visit(node) === false) continue;
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) if (isNode(value[i])) stack.push(value[i]);
      } else if (isNode(value)) {
        stack.push(value);
      }
    }
  }
}

function isClass(node: any): boolean {
  return node.type === 'ClassDeclaration' || node.type === 'ClassExpression';
}

function unwrapParens(node: any): any {
  while (node && (node.type === 'ParenthesizedExpression' || node.type === 'TSAsExpression' ||
    node.type === 'TypeCastExpression')) {
    node = node.expression;
  }
  return node;
}

/** Whether the class tree rules out renaming any of its private names. */
function isExcluded(classNode: any): boolean {
  if (Array.isArray(classNode.decorators) && classNode.decorators.length > 0) return true;
  const members = (classNode.body && classNode.body.body) || [];
  for (const m of members) {
    if (m && Array.isArray(m.decorators) && m.decorators.length > 0) return true;
  }
  let excluded = false;
  walk(classNode, (node) => {
    if (excluded) return false;
    if (node !== classNode && isClass(node)) {
      excluded = true;
      return false;
    }
    if (node.type === 'Decorator') {
      excluded = true;
      return false;
    }
    if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
      const callee = unwrapParens(node.callee);
      if (callee && callee.type === 'Identifier' && callee.name === 'eval') {
        excluded = true;
        return false;
      }
    }
    return true;
  });
  return excluded;
}

function privateKeyName(member: any): string | null {
  if (!member || !member.key || member.key.type !== 'PrivateName') return null;
  const id = member.key.id;
  return id && id.type === 'Identifier' ? id.name : null;
}

/** Rename eligible private fields in one class; returns renamed declarations. */
function renameClass(classNode: any): number {
  const members: any[] = (classNode.body && classNode.body.body) || [];

  // Collect every declared private name before rewriting anything.
  const reserved = new Set<string>();
  const eligible: string[] = [];
  for (const m of members) {
    const name = privateKeyName(m);
    if (name === null) continue;
    reserved.add(name);
    if (
      m.type === 'ClassPrivateProperty' &&
      m.value &&
      LITERAL_INITIALIZERS.has(m.value.type)
    ) {
      eligible.push(name);
    }
  }
  if (eligible.length === 0) return 0;

  // Fresh ASCII names in declaration order, skipping reserved ones.
  const mapping = new Map<string, string>();
  const used = new Set<string>(reserved);
  let counter = 0;
  for (const name of eligible) {
    let fresh: string;
    do fresh = `p${counter++}`; while (used.has(fresh));
    used.add(fresh);
    mapping.set(name, fresh);
  }

  // Rewrite every PrivateName in the class tree — declarations, member
  // accesses (plain and optional) and `#x in v` brand checks — wherever it
  // sits: methods, static blocks, computed keys, initializers, closures.
  // A reference may precede its declaration, which is why the mapping is
  // complete before this walk.
  walk(classNode, (node) => {
    if (node.type !== 'PrivateName') return true;
    const id = node.id;
    if (id && id.type === 'Identifier' && mapping.has(id.name)) {
      node.id = { type: 'Identifier', name: mapping.get(id.name)! };
    }
    return false;
  });

  return eligible.length;
}

/**
 * Rename literal-initialized private fields in every eligible class tree.
 * Returns the number of renamed field declarations.
 */
export function applyPrivateFieldRename(ast: any): number {
  const root = ast && ast.type === 'File' ? ast.program : ast;
  let renamed = 0;
  walk(root, (node) => {
    if (!isClass(node)) return true;
    // A top-level class tree: decide once, never descend into it again.
    if (!isExcluded(node)) renamed += renameClass(node);
    return false;
  });
  return renamed;
}
