/**
 * Paired-output benchmark fixtures and scoring.
 *
 * Each challenge pair holds two source programs with identical behaviour on
 * their whole input domain. An observer sees only the emitted text of a fresh
 * build and guesses which source produced it. Accuracy near 50 percent on a
 * balanced set means the tested observer could not tell the sources apart;
 * it says nothing about observers that were not tested.
 *
 * Generated code is executed only for the repository-owned fixtures defined
 * here, each in a fresh `vm` context with string code generation disabled and
 * a timeout. `vm` is not a security boundary, so this module must not be
 * pointed at untrusted input.
 */

import * as vm from 'vm';
import * as estraverse from 'estraverse';
import { parse } from '../babelParser';
import { VISITOR_KEYS } from '../visitorKeys';
import { BloatBudget, computeBloatBudget, ObfuscateOptions } from '../options';

// ---- Fixtures ----

export type SourceLabel = 'if-chain' | 'switch';
export const SOURCE_LABELS: readonly SourceLabel[] = ['if-chain', 'switch'];

/** Options from the predicate-lowering handoff: minimum ratio, no console stub, CSP-safe helpers. */
export const BENCHMARK_OPTIONS: Readonly<ObfuscateOptions> = Object.freeze({
  targetTokens: 1,
  stubConsole: false,
  cspSafe: true,
});

/** Finite domain of the wrapped function after `x & 7`. */
export const DOMAIN: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 7];

/**
 * Extra inputs outside the domain. Outputs must agree with the source on
 * these too; they exercise the `x & 7` coercion that every variant keeps.
 */
export const EXTRA_INPUTS: readonly unknown[] = [8, 15, -1, -7, 2.5, '6', null, undefined, true];

export const WRAPPER_PREFIX = 'module.exports=function(x){const n=x&7;';
export const WRAPPER_SUFFIX = '}';

export function wrapBody(body: string): string {
  return WRAPPER_PREFIX + body + WRAPPER_SUFFIX;
}

export interface ProgramVariant {
  label: SourceLabel;
  source: string;
}

export interface ChallengePair {
  id: string;
  /** Members of the predicate's set within DOMAIN. */
  members: readonly number[];
  /**
   * `development` pairs informed the decision rule; `evaluation` pairs are
   * held out and must not be used to tune a transform or choose a classifier.
   */
  split: 'development' | 'evaluation';
  /** Expected Boolean results over DOMAIN, as '0'/'1' characters. */
  expectedBits: string;
  variants: readonly [ProgramVariant, ProgramVariant];
}

export function ifChainBody(members: readonly number[]): string {
  return `if (${members.map(m => `n===${m}`).join('||')}) return true; return false;`;
}

export function switchBody(members: readonly number[]): string {
  return `switch(n){${members.map(m => `case ${m}:`).join('')}return true; default:return false;}`;
}

export function membershipBits(members: readonly number[]): string {
  return DOMAIN.map(i => (members.includes(i) ? '1' : '0')).join('');
}

export function membershipPair(
  members: readonly number[],
  split: ChallengePair['split'],
): ChallengePair {
  return {
    id: `membership-${members.join('')}`,
    members,
    split,
    expectedBits: membershipBits(members),
    variants: [
      { label: 'if-chain', source: wrapBody(ifChainBody(members)) },
      { label: 'switch', source: wrapBody(switchBody(members)) },
    ],
  };
}

/**
 * The first pair, `membership-146`, is the exact pair from the
 * predicate-lowering handoff (91 and 106 characters). The others vary the
 * membership set and are held out for evaluation.
 */
export const CHALLENGE_PAIRS: readonly ChallengePair[] = [
  membershipPair([1, 4, 6], 'development'),
  membershipPair([0, 3, 5, 7], 'evaluation'),
  membershipPair([2, 7], 'evaluation'),
];

/** Pad every variant with trailing spaces to the longest source in the pair. */
export function padPair(pair: ChallengePair): ChallengePair {
  const width = Math.max(...pair.variants.map(v => v.source.length));
  const [a, b] = pair.variants;
  return {
    ...pair,
    variants: [
      { ...a, source: a.source.padEnd(width, ' ') },
      { ...b, source: b.source.padEnd(width, ' ') },
    ],
  };
}

// ---- Budgets ----

export interface BudgetSignature {
  inputChars: number;
  maxBloatRatio: number;
  /**
   * Budget gates in `obfuscate()` that the budget enables. Mirrors the
   * thresholds in src/obfuscator.ts; `sameBudget` compares the full budget
   * as well, so a drift here cannot hide a real difference.
   */
  gates: string[];
  budget: BloatBudget;
}

export function budgetSignature(inputChars: number, options: ObfuscateOptions): BudgetSignature {
  const budget = computeBloatBudget(inputChars, options);
  const r = budget.maxBloatRatio;
  const gates: string[] = [];
  if (r <= 3) gates.push('compact(<=3)');
  if (r > 3) gates.push('structural(>3)');
  if (r > 5) gates.push('proxy/noise/property(>5)');
  if (r > 8) gates.push('contextExhaustion(>8)');
  if (r > 10 && !options.cspSafe) gates.push('globalEncoding(>10)');
  return { inputChars, maxBloatRatio: r, gates, budget };
}

/** True when two signatures select the same gates and budget parameters (input length aside). */
export function sameBudget(a: BudgetSignature, b: BudgetSignature): boolean {
  const strip = ({ inputChars: _ignored, ...rest }: BloatBudget) => rest;
  return a.gates.join() === b.gates.join()
    && JSON.stringify(strip(a.budget)) === JSON.stringify(strip(b.budget));
}

// ---- Execution in isolated contexts ----

export type VerificationStatus = 'ok' | 'parse-failure' | 'execution-failure' | 'mismatch';

export interface VerificationResult {
  status: VerificationStatus;
  detail?: string;
  /** `typeof:value` for each input in DOMAIN then EXTRA_INPUTS. */
  results?: string[];
}

const RUN_TIMEOUT_MS = 2000;

/**
 * Compile and run a fixture-derived CommonJS program in a fresh context and
 * call its export on every input. Parse errors (Babel or V8) and runtime
 * errors are reported separately.
 */
export function runProgram(code: string, inputs: readonly unknown[] = [...DOMAIN, ...EXTRA_INPUTS]): VerificationResult {
  let script: vm.Script;
  try {
    parse(code);
    script = new vm.Script(code, { filename: 'equivalent-program.js' });
  } catch (error) {
    return { status: 'parse-failure', detail: String(error) };
  }
  const context = vm.createContext(
    { module: { exports: {} }, __inputs: inputs.slice() },
    { codeGeneration: { strings: false, wasm: false } },
  );
  try {
    script.runInContext(context, { timeout: RUN_TIMEOUT_MS });
    const json = vm.runInContext(
      'JSON.stringify(__inputs.map(function (v) { var r = module.exports(v); return typeof r + ":" + String(r); }))',
      context,
      { timeout: RUN_TIMEOUT_MS },
    );
    return { status: 'ok', results: JSON.parse(json) };
  } catch (error) {
    return { status: 'execution-failure', detail: String(error) };
  }
}

/** Boolean results of `runProgram` over DOMAIN as a bit string, or null if any is not a Boolean. */
export function domainBits(results: readonly string[]): string | null {
  const bits = results.slice(0, DOMAIN.length).map(r =>
    r === 'boolean:true' ? '1' : r === 'boolean:false' ? '0' : null);
  return bits.includes(null) ? null : bits.join('');
}

/** Check an emitted program against the pair's expected bits and its source's extra-input results. */
export function verifyOutput(output: string, source: string, expectedBits: string): VerificationResult {
  const run = runProgram(output);
  if (run.status !== 'ok') return run;
  const bits = domainBits(run.results!);
  if (bits !== expectedBits) {
    return { status: 'mismatch', detail: `domain ${bits} != ${expectedBits}`, results: run.results };
  }
  const reference = runProgram(source);
  if (reference.status !== 'ok') {
    return { status: 'execution-failure', detail: `source: ${reference.detail}` };
  }
  const differs = run.results!.findIndex((r, i) => r !== reference.results![i]);
  if (differs >= 0) {
    const input = [...DOMAIN, ...EXTRA_INPUTS][differs];
    return {
      status: 'mismatch',
      detail: `input ${String(input)}: ${run.results![differs]} != ${reference.results![differs]}`,
      results: run.results,
    };
  }
  return run;
}

// ---- Observers ----

export type Observer = (emitted: string) => SourceLabel;

/**
 * The predeclared decision rule for the first pair: predict the switch
 * version if the emitted AST contains a switch statement. Throws on text
 * that does not parse; callers record that as a parse failure.
 */
export const switchClue: Observer = (emitted) => {
  let found = false;
  estraverse.traverse(parse(emitted).program as any, {
    keys: VISITOR_KEYS,
    enter(node: any) {
      if (node.type === 'SwitchStatement') {
        found = true;
        return estraverse.VisitorOption.Break;
      }
      return undefined;
    },
    fallback: 'iteration',
  } as any);
  return found ? 'switch' : 'if-chain';
};

/** Negative control: ignores the text and always answers the first label. */
export const constantLabel: Observer = () => SOURCE_LABELS[0];

// ---- Trials and scoring ----

/** Deterministic PRNG (mulberry32) for trial order, so a run can be replayed. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Trial {
  pairId: string;
  label: SourceLabel;
  /** Repetition index within (pair, label). */
  repetition: number;
}

/** Equal samples for every (pair, label), in a seeded shuffled order. */
export function balancedTrials(
  pairs: readonly ChallengePair[],
  samplesPerLabel: number,
  seed: number,
): Trial[] {
  const trials: Trial[] = [];
  for (const pair of pairs) {
    for (const variant of pair.variants) {
      for (let repetition = 0; repetition < samplesPerLabel; repetition++) {
        trials.push({ pairId: pair.id, label: variant.label, repetition });
      }
    }
  }
  const random = seededRandom(seed);
  for (let i = trials.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [trials[i], trials[j]] = [trials[j], trials[i]];
  }
  return trials;
}

export interface Decision {
  actual: SourceLabel;
  predicted: SourceLabel;
}

export interface ConfusionMatrix {
  /** counts[actual][predicted] */
  counts: Record<SourceLabel, Record<SourceLabel, number>>;
  total: number;
  correct: number;
  accuracy: number;
}

export function confusionMatrix(decisions: readonly Decision[]): ConfusionMatrix {
  const counts = {} as ConfusionMatrix['counts'];
  for (const actual of SOURCE_LABELS) {
    counts[actual] = {} as Record<SourceLabel, number>;
    for (const predicted of SOURCE_LABELS) counts[actual][predicted] = 0;
  }
  let correct = 0;
  for (const { actual, predicted } of decisions) {
    counts[actual][predicted]++;
    if (actual === predicted) correct++;
  }
  const total = decisions.length;
  return { counts, total, correct, accuracy: total === 0 ? NaN : correct / total };
}

/** Positive control: the observer applied to the original sources of each pair. */
export function positiveControl(pairs: readonly ChallengePair[], observer: Observer = switchClue): ConfusionMatrix {
  return confusionMatrix(pairs.flatMap(pair =>
    pair.variants.map(v => ({ actual: v.label, predicted: observer(v.source) }))));
}

/** Negative control: a constant-label observer over the balanced trial labels. */
export function constantLabelControl(trials: readonly Trial[]): ConfusionMatrix {
  return confusionMatrix(trials.map(t => ({ actual: t.label, predicted: constantLabel('') })));
}

export function formatConfusionMatrix(matrix: ConfusionMatrix, indent = ''): string {
  const width = Math.max(...SOURCE_LABELS.map(l => l.length), 'actual \\ predicted'.length);
  const cell = (s: string | number) => String(s).padStart(9);
  const lines = [indent + 'actual \\ predicted'.padEnd(width) + SOURCE_LABELS.map(cell).join('')];
  for (const actual of SOURCE_LABELS) {
    lines.push(indent + actual.padEnd(width) + SOURCE_LABELS.map(p => cell(matrix.counts[actual][p])).join(''));
  }
  const pct = Number.isNaN(matrix.accuracy) ? 'n/a' : `${(matrix.accuracy * 100).toFixed(1)}%`;
  lines.push(`${indent}accuracy ${matrix.correct}/${matrix.total} = ${pct}`);
  return lines.join('\n');
}
