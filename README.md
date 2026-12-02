# egodeath

**This project does not achieve indistinguishability obfuscation. You should not be using this to product to protect secrets.  It exists to deter reverse engineering, not prevent it**

![Tests](https://github.com/aleph-void/egodeath/actions/workflows/ci.yml/badge.svg)

![images/screenshot.png](images/screenshot.png)
A JavaScript obfuscator designed to make code extremely difficult to read and analyze for both humans and LLMs. Written in TypeScript. Implements techniques from peer-reviewed cryptographic obfuscation research.

## Requirements

Node.js 24 is the default (see `.nvmrc`); Node.js 26 also works.
The supported range is `^24.15.0 || ^26.0.0`. Node.js 22 and earlier are
not supported.
`engine-strict=true` in `.npmrc` makes `npm install` reject an unsupported
version up front rather than failing later with an opaque error.

```bash
nvm use   # picks up .nvmrc
```

## Installation

```bash
npm install -g egodeath      # CLI
npm install egodeath         # library
```

### Library usage

```js
const { obfuscate, obfuscateMultiple } = require('egodeath');

const out = obfuscate(sourceCode, { targetTokens: 10000 });
```

### From source

```bash
npm install
npm run build
node dist/cli.js input.js > output.js
```

## CLI Usage

```bash
# Basic usage
npx egodeath input.js > output.js

# With target token budget (default: 2,000,000)
npx egodeath --target-tokens 500000 input.js > output.js

# Minimal obfuscation (small output)
npx egodeath --target-tokens 10000 input.js > output.js

# Maximum bloat (10M tokens)
npx egodeath --target-tokens 10000000 input.js > output.js

# Using environment variable
INPUT_FILE=input.js npx egodeath > output.js

# A file name that begins with - goes after the -- terminator
npx egodeath --target-tokens 10000 -- -draft.js > output.js

# Several files at once: writes lib/app.obfuscated.mjs and bin/worker.obfuscated
npx egodeath lib/app.mjs bin/worker

# Help
npx egodeath --help
```

With more than one input, each output is written next to its input with
`.obfuscated` inserted before the extension, or appended when the name has no
extension. Before transforming anything, the CLI rejects a batch in which an
output would replace one of the inputs or another output, including through a
normalized path, a symbolic link or a hard link. In that case it exits nonzero
and writes nothing. Existing outputs that are ordinary files are regenerated.

### Options

| Option | Default | Description |
|--------|---------|-------------|
| `--target-tokens <n>` | `2000000` | Target output size in tokens. Small inputs are bloated up to this limit. Large inputs produce less bloat to stay within budget. |
| `--help, -h` | | Show help message |
| `--` | | Treat every following argument as an input file, even one that begins with `-` |

`--target-tokens` takes a positive integer written in decimal digits; leading
zeroes are allowed. A missing, fractional, signed, exponent-form or otherwise
malformed value, or an unrecognized option, makes the CLI print a diagnostic
naming the option and exit nonzero before reading any input.

### npm scripts

```bash
npm run build              # Compile TypeScript to dist/
npm run start              # Run the obfuscator (reads input.js)
npm run test               # Run the test suite
npm run typecheck          # Type check application, tests, and tools
npm run obfuscate-package  # Run compatibility tests against npm packages
```

## Programmatic API

```js
const { obfuscate } = require('./dist/obfuscator');

const code = 'function add(a, b) { return a + b; }';
const obfuscated = obfuscate(code);

// With options
const obfuscated = obfuscate(code, { targetTokens: 500000 });
```

## Strict CSP / Manifest V3

Use the explicit opt-in CSP-safe profile when the output must run without string
code generation (for example, a Manifest V3 popup or service worker):

```js
const { obfuscate } = require('egodeath');
const ratio = 30;
const output = obfuscate(sourceCode, {
  targetTokens: Math.ceil(sourceCode.length * ratio / 4),
  cspSafe: true,
  stubConsole: false,
});
```

```bash
npx egodeath --csp-safe --no-console-stub --target-tokens 30000 input.js > output.js
```

`cspSafe` is also accepted by `obfuscateMultiple`. It is false by default, so
existing callers keep the original profile. Ratio 30 is a budget heuristic:
`targetTokens * 4 / input.length`, not an exact output-size multiplier or security
level. Rounding the token count can make the ratio slightly larger than 30.

The profile keeps the same budget and compatible transforms:

- Identifier and closed-object/class renaming, dummy parameters, and comment removal.
- Control-flow flattening, dead code, opaque predicates, proxy dispatchers, context
  padding, comma merging, arithmetic noise, and tripwires.
- Property, number, regex, template, and chained string-array encoding.
- Anti-debug traps and timers use literal `debugger` statements instead of
  evaluating encoded debugger strings. Debugger traps are consequently easier to
  recognize; they can still pause execution when developer tools are attached.
- Timing and function `toString` integrity probes remain. The eval-native probe
  is omitted, and the global-variable eval-encoding transform is skipped. Global
  identifiers therefore remain visible; their lexical lookup behavior is kept.

This mode changes **generated helpers**, not source semantics. Source-provided
`eval`, `Function` constructors, or string timers remain incompatible with strict
CSP. Do not treat this as a sanitizer or a promise that arbitrary inputs run in an
extension. It does not change a manifest, add `unsafe-eval`, or lower the budget.
Use `stubConsole: false` / `--no-console-stub` when sharing a runtime with libraries
whose logging should remain available. Existing integrity/tripwire behavior and
performance tradeoffs still apply.

Validation includes ratio-30 execution with Node VM string code generation
disabled, delayed timer callbacks, lexical shadowing, ESM imports/live exports,
batch and CLI entry points. A manual Chromium Manifest V3 smoke check of the generated
profile also passed without `unsafe-eval`; applications should test their own final
bundle because source callbacks serialized into another execution context must
remain self-contained.

## Transform Pipeline

The obfuscator applies 20 transforms across 4 phases. Each stage builds on the previous one.

### Phase 1: Security & Anti-Analysis Pre-transforms

| Order | Transform | File | Description |
|-------|-----------|------|-------------|
| 1 | **Anti-Debug Traps** | `transforms/antiDebug.ts` | Injects `eval("debugger")` statements and 10-20 `setInterval` loops with prime-number intervals (5s-600s) that repeatedly trigger debugger breakpoints. Each instance uses unique encoded strings. |
| 2 | **Punctured Program Tripwires** | `transforms/tripwires.ts` | Embeds hidden checks comparing parameter hashes against secret values. 5 hash patterns (bitwise fingerprint, modular arithmetic, charCodeAt, numeric hash, typeof+length). Triggers silent state corruption, busy loops, or throws on secret inputs. *[Paper 4]* |
| 3 | **LPN Noise Injection** | `transforms/noiseInjection.ts` | Adds and cancels random noise through split paths in arithmetic computations. 6 patterns: add/sub, XOR, mul/div, split dual-variable, computed hash-chain, bit-rotate. Intermediate values are meaningless without tracing full cancellation. *[Paper 7]* |

### Phase 2: Structural Pre-transforms

| Order | Transform | File | Description |
|-------|-----------|------|-------------|
| — | **Declaration Coalescing** *(compact budgets only)* | `transforms/declarationCoalescing.ts` | Runs only when the bloat ratio is ≤ 3, right after the closed-object/class renames. Merges each run of adjacent same-kind `var`/`let`/`const` declarations with simple identifier bindings into one: `const a = f(); const b = g(a);` becomes `const a = f(), b = g(a);`. Evaluation order, throws and TDZ errors are unchanged. Switch cases are handled separately; loop headers, labels, export wrappers and destructuring are left alone. |
| — | **Paired Return Folding** *(compact budgets only)* | `transforms/conditionalReturns.ts` | Runs only when the bloat ratio is ≤ 3, right after the closed-object/class renames. Folds an `if`/`else` whose branches are each a single return into one conditional return: `if (p()) { return a(); } else { return b(); }` becomes `return p() ? a() : b();`, and an all-returning `else if` chain becomes nested conditionals. The test still runs once and only the selected branch runs; a bare `return` becomes `void 0`. Guard clauses and branches with any other statement are left alone. |
| 4 | **Control Flow Flattening** | `transforms/controlFlowFlattening.ts` | Converts function bodies into `while(true) { switch((_s * P) % M) { ... } }` state machines with **modular arithmetic dispatch** — case values are encoded through `(stateId * multiplier) % modulus` using random prime parameters. *[Paper 3]* |
| 5 | **Opaque Predicates** | `transforms/opaquePredicates.ts` | Injects `if` conditions that always evaluate to true or false but are mathematically hard to prove (e.g., `(x*x+x)%2===0`). 15 predicate formulas across modular arithmetic, bitwise, and type-check categories. |
| 6 | **Proxy Functions** | `transforms/proxyFunctions.ts` | Routes all function calls through two dispatchers: `_fc(fn, ...args)` for simple calls, `_mc(obj, prop)(...args)` for method calls, preserving method lookup before argument evaluation. Uses `Function.prototype.apply` captured in a local variable for resilience. |
| 7 | **Context Window Exhaustion** | `transforms/contextExhaustion.ts` | Wraps expressions in deeply nested ternaries with opaque conditions, void-expression chains, and conditional void padding. Forces LLMs to waste context window tokens on noise. |
| 8 | **Comma Expression Merging** | `transforms/commaExpressions.ts` | Collapses consecutive expression statements into single comma expressions: `a(); b(); return c()` becomes `return a(), b(), c()`. |

### Phase 3: Identifier Passes

| Order | Pass | File | Description |
|-------|------|------|-------------|
| 9 | **Pass 1: Catalog** | `passes/firstPass.ts` | Traverses the AST and catalogs every identifier, building a globals map that assigns each a random 6-16 character Unicode name drawn from 16 script ranges (CJK, Hangul, Greek, Cyrillic, Devanagari, Thai, Arabic, Katakana, etc.). |
| 10 | **Pass 2: Substitute** | `passes/secondPass.ts` | Replaces all identifier names with their obfuscated Unicode equivalents. Encodes `require()` arguments as `String.fromCharCode(...)`. Encodes static `import`/`export` sources as unicode-escaped string literals. Substitutes class `superClass` references, template literal expressions, destructuring patterns. |
| 11 | **Pass 3: Dummy Parameters** | `passes/thirdPass.ts` | Injects 0-15 default-valued unused parameters while preserving arity. Skips rest parameters, strict directives, duplicate parameters, and bodies referencing `arguments` or `eval`. Strips all comments. |

### Phase 4: Post-transforms

| Order | Transform | File | Description |
|-------|-----------|------|-------------|
| 12 | **Global Variable Encoding** | `transforms/globalVariableEncoding.ts` | Replaces references to globals (dynamically discovered from `globalThis` + jsdom) with `eval("Name<suffix>".replace(new RegExp("<suffix>$"), ""))`. Both strings flow through the string array. |
| 13 | **Property Key Encoding** | `transforms/propertyKeyEncoding.ts` | Converts dot access to computed access with per-scope registries. Cross-scope access works because all suffixes resolve to the same property name via `.replace()`. Function-scope keys are decoded once on first invocation and cached across calls. |
| 14 | **Number and Boolean Encoding** | `transforms/numberEncoding.ts` | Uses 11 arithmetic and bitwise strategies for eligible int32 literals, randomized comparisons for booleans, and arbitrary-precision XOR for BigInts. Preserves literal property names and can encode switch case expressions. |
| 15 | **Self-Integrity Verification** | `transforms/selfIntegrity.ts` | Injects 2-4 runtime checks: eval native-code verification, `Function.prototype.toString` integrity, timing anomaly detection, code structure validation. Anti-tamper responses: busy wait, throw, silent corruption. *[Paper 10]* |
| 16 | **String Array Extraction** | `transforms/stringArrayExtraction.ts` | Collects all strings into a single array with **chained XOR decryption** (key for entry N depends on decoded content of entry N-1) and **sparse position-dependent error patterns** (each character gets a different XOR key, with LPN-inspired sparse errors at select positions). The decoder caches the prefix through the requested index and resumes on later calls, leaving unused tail decoys encoded. *[Papers 2, 9]* |
| 17 | **Console Stubs** | `obfuscator.ts` | Dynamically discovers all `console` methods and sets each to a no-op function. |
| 18 | **Terser Minification** | `obfuscator.ts` | Strips whitespace/formatting via terser (`mangle: false`, `compress: false`). Retries module mode when needed and reports a failure if neither mode can parse the output; never strips source text with regexes. Tagged templates Terser cannot round-trip (invalid escapes such as ``String.raw`\u{` ``, optional-chain tags such as ``(o?.tag)`x` ``) are first lowered by `transforms/taggedTemplateLowering.ts` to equivalent calls with a cached, frozen template object. |

### Dead Code Injection

Dead code is injected at multiple points with two generation strategies:

| Strategy | Source | Description |
|----------|--------|-------------|
| **Template-based** | `transforms/deadCodeInjection.ts` | 9 template types: loop accumulation, array building, object manipulation, string concatenation, nested conditionals, try/catch, while countdown, switch computed, bitwise chains. Templates reference real scope variables. |
| **Mutation-based** | `transforms/deadCodeInjection.ts` | Clones REAL statements and mutates them: swaps operators within equivalence groups, perturbs constants, renames identifiers. Produces AST-structurally-identical dead code that is indistinguishable from real code by structure alone. *[Paper 3]* |

Dead code injection points:
- CFF dead switch cases (~30% extra per function, scaled by budget)
- Opaque predicate else branches
- Standalone dead blocks in non-CFF functions (budget-controlled)

## Research Paper References

Several transforms are inspired by peer-reviewed cryptographic obfuscation research:

| Paper | Authors | Technique Implemented |
|-------|---------|----------------------|
| **[Paper 1]** [On the (Im)possibility of Obfuscating Programs](https://www.wisdom.weizmann.ac.il/~oded/p_obfuscate.pdf) | Barak, Goldreich, Impagliazzo, Rudich, Sahai, Vadhan, Yang | Unobfuscatable function test cases — verification tool that tests if secrets survive obfuscation |
| **[Paper 2]** [Candidate iO and Functional Encryption for all Circuits](https://eprint.iacr.org/2013/451.pdf) | Garg, Gentry, Halevi, Raykova, Sahai, Waters | Chained string decryption — Kilian-style randomization where each entry's key depends on the previous decoded string |
| **[Paper 3]** [iO from the Multilinear Subgroup Elimination Assumption](https://eprint.iacr.org/2014/309.pdf) | Gentry, Lewko, Sahai, Waters | Mutation-based dead code (structurally identical to real code); modular arithmetic state transitions in CFF |
| **[Paper 4]** [How to Use iO: Deniable Encryption, and More](https://eprint.iacr.org/2013/454.pdf) | Sahai, Waters | Punctured program tripwires — hidden checks that trigger on secret inputs |
| **[Paper 7]** [iO from Well-Founded Assumptions](https://eprint.iacr.org/2020/1003.pdf) | Jain, Lin, Sahai | LPN-inspired noise injection in numeric computations |
| **[Paper 9]** [iO from Bilinear Maps and LPN Variants](https://eprint.iacr.org/2024/856.pdf) | Ragavan, Vafa, Vaikuntanathan | Sparse XOR encoding with position-dependent error patterns |
| **[Paper 10]** [iO of Null Quantum Circuits and Applications](https://arxiv.org/pdf/2106.06094.pdf) | Bartusek, Malavolta | Null circuit test for dead code quality verification; self-integrity verification (dual-mode) |

## Verification Tools

Two verification tools measure obfuscation quality, located in `src/verification/`:

### Null Circuit Test (`verification/nullCircuitTest.ts`)

Obfuscates a real function and a "null" function (same shape, does nothing), then compares 14 surface and AST-based structural metrics. Function, statement, operator, array, and nesting counts ignore code-like text in comments and strings. Similarity is a descriptive heuristic, not evidence of indistinguishability or resistance to reverse engineering.

```ts
import { runNullCircuitTest } from './verification/nullCircuitTest';
const result = runNullCircuitTest(realCode, paramCount, stmtCount, threshold, targetTokens);
console.log('Similarity:', result.similarity); // 0.0-1.0
```

### Unobfuscatable Function Tests (`verification/unobfuscatableTests.ts`)

7 static leakage probes inspired by obfuscation examples. They inspect parsed literals (including escaped strings), fold constant numeric expressions, look for byte sequences in arrays, and check lexical operator order within each function or program. These are not implementations of Paper 1's impossibility proofs.

```ts
import { runAllTests, printSummary } from './verification/unobfuscatableTests';
console.log(printSummary(runAllTests(10000)));
```

Tests: point function (password), magic numbers, canary strings, embedded keys, URLs, regex patterns, control flow signatures. A `PASS` only means that the particular static probe found no evidence. The probes do not run string decoders or reconstruct control flow, and the report does not treat absence of evidence as a hidden secret.

## Output Size Budget

The `--target-tokens` option controls output size via a bloat budget that scales dead code injection (the primary volume lever). Budget-gated transforms:

| Budget Ratio | Transforms Enabled |
|-------------|-------------------|
| ≤ 3 | Declaration coalescing, paired return folding (compact output) |
| > 3 | Anti-debug, tripwires, CFF, opaque predicates, comma merging |
| > 5 | Proxy functions, property key encoding, noise injection, self-integrity |
| > 8 | Context window exhaustion |
| > 10 | Global variable encoding |

Dead code multiplier scales from 1x (ratio 30) to 150x (ratio 1500+), controlling the number and size of dead switch cases and opaque predicate branches.

## Project Structure

```
src/
  index.ts              CLI entry point
  obfuscator.ts         Main pipeline orchestrator (20 transforms)
  options.ts            Budget system and options
  types.ts              AST type definitions
  random.ts             Random Unicode name generation (6-16 chars, 16 script ranges)
  ast.ts                AST node factory functions
  keywords.ts           Dynamic keyword discovery (globalThis + jsdom)
  globals.ts            Global state management (null-prototype maps)
  substitute.ts         Identifier substitution utilities
  declarations.d.ts     Module type declarations
  passes/
    firstPass.ts        Identifier cataloging
    secondPass.ts       Identifier substitution + string encoding
    thirdPass.ts        Dummy parameter injection
  transforms/
    antiDebug.ts        eval("debugger") traps + setInterval loops
    tripwires.ts        Punctured program secret-input checks [Paper 4]
    noiseInjection.ts   LPN-inspired arithmetic noise [Paper 7]
    controlFlowFlattening.ts  while/switch + modular arithmetic dispatch [Paper 3]
    opaquePredicates.ts       15 always-true/false math predicates
    proxyFunctions.ts         Call graph flattening dispatchers
    contextExhaustion.ts      Ternary/void noise for LLM context filling
    commaExpressions.ts       Statement merging via comma operator
    declarationCoalescing.ts  Adjacent declaration merging (compact budgets)
    conditionalReturns.ts     if/else paired returns → conditional return (compact budgets)
    globalVariableEncoding.ts eval+replace for globals
    propertyKeyEncoding.ts    Computed property access with per-scope registries
    numberEncoding.ts         11 bitwise/arithmetic encoding strategies
    selfIntegrity.ts          Anti-tamper runtime checks [Paper 10]
    stringArrayExtraction.ts  Chained XOR + sparse position errors [Papers 2, 9]
    taggedTemplateLowering.ts Tagged templates Terser cannot print → cached template-object calls
    deadCodeInjection.ts      Template + mutation-based dead code [Paper 3]
  verification/
    nullCircuitTest.ts        Dead code quality scoring [Paper 10]
    unobfuscatableTests.ts    Secret extraction test cases [Paper 1]
  __tests__/                  300+ unit tests across 21 suites
tools/
  obfuscate-package.ts  Webpack-based npm package compatibility testing
tests/
  input*.js             Original test input files
```

## Testing

CI builds and tests on Node.js 24 and 26 (the default and the newest). See [security automation](docs/security-automation.md)
for CodeQL, dependency review, npm audit, and automated dependency updates.

```bash
# Run all tests
npm test

# Offline runtime benchmarks for generated helpers and a full-pipeline workload
npm run benchmark:transforms

# Run a specific test suite
npx jest controlFlowFlattening
npx jest tripwires
npx jest noiseInjection

# Test against npm packages (clones repos, webpack-bundles, obfuscates, runs tests)
npm run obfuscate-package                    # All 10 packages
npm run obfuscate-package -- minimist semver # Specific packages
```

## Compatibility Test Tool

The `tools/obfuscate-package.ts` tool tests the obfuscator against real npm packages:

1. Clones the package's git repository
2. Installs all dependencies (including devDependencies for testing)
3. Builds the package if it has a build script
4. Uses **webpack** to bundle the library's main entry point into a single CommonJS file
5. Runs the obfuscator on the bundled file
6. Replaces the library's main entry with the obfuscated bundle
7. Runs the library's own test suite against the obfuscated version

### Output locations

| Path | Contents |
|------|----------|
| `dist/obfuscated/<package>/bundle.js` | The obfuscated webpack bundle for each package |
| `dist/obfuscated/report.json` | Full JSON report with bundle sizes, obfuscation status, test output |

## License

MIT - Copyright 2026 Nicholas Starke

See [the code and generated-runtime audit](docs/code-runtime-audit.md) for cleanup details, measured performance changes, tradeoffs, and follow-up opportunities.
