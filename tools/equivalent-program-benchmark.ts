#!/usr/bin/env tsx
// Paired-output benchmark: which of two equivalent source programs produced
// a fresh obfuscated output?
//
// For every challenge pair in src/verification/equivalentPrograms.ts this
// tool builds a balanced, shuffled set of trials through the public
// `obfuscate()` API, checks each output against its source over the finite
// domain in an isolated vm context, and gives the predeclared observer only
// the emitted text. It runs twice: once on the sources as written, and once
// with each pair padded with whitespace to equal length so both sides get the
// same bloat budget.
//
// Controls: a constant-label observer against the balanced set (must score
// 50%) and the observer against the original sources (must score 100%).
//
// Accuracy is a measurement for the observer and fixtures tested, not a
// guarantee about other observers or programs. Only repository-owned
// fixtures are executed; the tool takes no source files as input.
//
// Labeled outputs are written to the gitignored .benchmark/ directory so
// surprising decisions can be replayed.
//
// Usage:
//   npm run benchmark:equivalent-programs
//   npm run benchmark:equivalent-programs -- --samples 20 --seed 7
//   npm run benchmark:equivalent-programs -- --pairs membership-146 --no-save
//
// Exits non-zero if any output fails to parse, fails to run, disagrees with
// its source, if the padded run selects different budgets, or if a control
// misses its expected score.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { performance } from 'perf_hooks';
import { obfuscate } from '../src/obfuscator';
import {
  BENCHMARK_OPTIONS,
  CHALLENGE_PAIRS,
  ChallengePair,
  ConfusionMatrix,
  Decision,
  SOURCE_LABELS,
  SourceLabel,
  VerificationStatus,
  balancedTrials,
  budgetSignature,
  confusionMatrix,
  constantLabelControl,
  formatConfusionMatrix,
  padPair,
  positiveControl,
  sameBudget,
  switchClue,
  verifyOutput,
} from '../src/verification/equivalentPrograms';

const PROJECT_ROOT = path.resolve(__dirname, '..');
const OBSERVER_NAME = 'switch-clue (predict switch iff emitted AST contains a SwitchStatement)';

interface Args {
  samples: number;
  seed: number;
  pairs: string[] | null;
  out: string | null;
  save: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { samples: 10, seed: 1, pairs: null, out: null, save: true };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '--samples': args.samples = positiveInt(flag, value()); break;
      case '--seed': args.seed = Number.parseInt(value(), 10) >>> 0; break;
      case '--pairs': args.pairs = value().split(',').map(s => s.trim()).filter(Boolean); break;
      case '--out': args.out = path.resolve(value()); break;
      case '--no-save': args.save = false; break;
      case '-h': case '--help':
        process.stdout.write('Usage: equivalent-program-benchmark [--samples N] [--seed N] [--pairs id,id] [--out DIR] [--no-save]\n');
        process.exit(0);
        break;
      default: throw new Error(`unknown argument ${flag}`);
    }
  }
  return args;
}

function positiveInt(flag: string, raw: string): number {
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer`);
  return n;
}

function git(args: string[]): string {
  try {
    return execFileSync('git', args, { cwd: PROJECT_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return 'unknown';
  }
}

function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function stats(values: number[], digits = 0): string {
  if (values.length === 0) return 'n/a';
  const f = (n: number) => n.toFixed(digits);
  return `min ${f(Math.min(...values))} / median ${f(median(values))} / max ${f(Math.max(...values))}`;
}

interface TrialRecord {
  run: string;
  order: number;
  pairId: string;
  label: SourceLabel;
  repetition: number;
  inputChars: number;
  outputBytes: number;
  buildMs: number;
  verification: VerificationStatus;
  verificationDetail?: string;
  /** null when the observer could not parse the output */
  predicted: SourceLabel | null;
  output: string;
}

interface RunSummary {
  name: string;
  pairs: ChallengePair[];
  records: TrialRecord[];
  budgetsMatch: boolean;
  report: string[];
  failures: number;
  positive: ConfusionMatrix;
  constant: ConfusionMatrix;
}

function runCollection(name: string, pairs: ChallengePair[], args: Args): RunSummary {
  const report: string[] = [`## Run: ${name}`, ''];
  let budgetsMatch = true;
  report.push('Budgets:');
  for (const pair of pairs) {
    const [a, b] = pair.variants.map(v => budgetSignature(v.source.length, BENCHMARK_OPTIONS));
    const match = sameBudget(a, b);
    budgetsMatch &&= match;
    for (const [variant, sig] of [[pair.variants[0], a], [pair.variants[1], b]] as const) {
      report.push(`  ${pair.id} ${variant.label}: ${sig.inputChars} chars, maxBloatRatio ${sig.maxBloatRatio}, gates [${sig.gates.join(', ')}]`);
    }
    report.push(`  ${pair.id}: same budget gates ${match ? 'yes' : 'NO'}`);
  }
  report.push('');

  const byId = new Map(pairs.map(p => [p.id, p]));
  const trials = balancedTrials(pairs, args.samples, args.seed);
  const records: TrialRecord[] = trials.map((trial, order) => {
    const pair = byId.get(trial.pairId)!;
    const variant = pair.variants.find(v => v.label === trial.label)!;
    const start = performance.now();
    const output = obfuscate(variant.source, { ...BENCHMARK_OPTIONS });
    const buildMs = performance.now() - start;
    const verification = verifyOutput(output, variant.source, pair.expectedBits);
    let predicted: SourceLabel | null = null;
    try { predicted = switchClue(output); } catch { predicted = null; }
    return {
      run: name, order, pairId: pair.id, label: trial.label, repetition: trial.repetition,
      inputChars: variant.source.length, outputBytes: Buffer.byteLength(output), buildMs,
      verification: verification.status, verificationDetail: verification.detail,
      predicted, output,
    };
  });

  const count = (s: VerificationStatus) => records.filter(r => r.verification === s).length;
  const failures = records.length - count('ok');
  report.push(`Samples: ${records.length} (${args.samples} per label per pair, ${pairs.length} pairs, shuffle seed ${args.seed})`);
  report.push(`Correctness: ok ${count('ok')}, parse failures ${count('parse-failure')}, execution failures ${count('execution-failure')}, mismatches ${count('mismatch')}`);
  for (const r of records.filter(r => r.verification !== 'ok').slice(0, 5)) {
    report.push(`  #${r.order} ${r.pairId}/${r.label}: ${r.verification} ${r.verificationDetail ?? ''}`);
  }
  report.push('');

  const decided = (rs: TrialRecord[]): Decision[] =>
    rs.filter(r => r.predicted !== null).map(r => ({ actual: r.label, predicted: r.predicted! }));
  const unparsed = records.filter(r => r.predicted === null).length;
  report.push(`Observer: ${OBSERVER_NAME}${unparsed ? ` (${unparsed} outputs unparseable, excluded)` : ''}`);
  for (const pair of pairs) {
    const rs = records.filter(r => r.pairId === pair.id);
    report.push(`  ${pair.id} [${pair.split}]`);
    report.push(formatConfusionMatrix(confusionMatrix(decided(rs)), '    '));
    for (const label of SOURCE_LABELS) {
      const lr = rs.filter(r => r.label === label);
      report.push(`    ${label}: output bytes ${stats(lr.map(r => r.outputBytes))}; build ms ${stats(lr.map(r => r.buildMs), 2)}`);
    }
  }
  report.push('  all pairs');
  report.push(formatConfusionMatrix(confusionMatrix(decided(records)), '    '));
  report.push('');

  const positive = positiveControl(pairs);
  const constant = constantLabelControl(trials);
  report.push('Controls:');
  report.push(`  positive (observer on original sources, expect 100%): ${positive.correct}/${positive.total}`);
  report.push(formatConfusionMatrix(positive, '    '));
  report.push(`  constant-label '${SOURCE_LABELS[0]}' on the balanced set (expect 50%): ${constant.correct}/${constant.total}`);
  report.push(formatConfusionMatrix(constant, '    '));
  report.push('');

  return { name, pairs, records, budgetsMatch, report, failures, positive, constant };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const pairs = args.pairs
    ? args.pairs.map(id => {
      const pair = CHALLENGE_PAIRS.find(p => p.id === id);
      if (!pair) throw new Error(`unknown pair ${id}; known: ${CHALLENGE_PAIRS.map(p => p.id).join(', ')}`);
      return pair;
    })
    : [...CHALLENGE_PAIRS];

  const revision = git(['rev-parse', 'HEAD']);
  const dirty = git(['status', '--porcelain', '--untracked-files=no']);
  const header = [
    '# Equivalent-program benchmark',
    '',
    `Revision: ${revision}${dirty && dirty !== 'unknown' ? ' (working tree modified)' : ''}`,
    `Runtime: Node ${process.version} ${process.platform}-${process.arch}, ${os.cpus()[0]?.model ?? 'unknown CPU'}`,
    `Options: ${JSON.stringify(BENCHMARK_OPTIONS)}`,
    `Fixtures: ${pairs.map(p => `${p.id} [${p.split}, bits ${p.expectedBits}, ${p.variants.map(v => `${v.label} ${v.source.length} chars`).join(', ')}]`).join('; ')}`,
    `Decision rule (fixed before sampling): ${OBSERVER_NAME}`,
    '',
  ];

  // One discarded build so module loading and JIT warm-up do not land in
  // the first trial's build time.
  obfuscate(pairs[0].variants[0].source, { ...BENCHMARK_OPTIONS });
  header.push('Build time: wall-clock per obfuscate() call, after one discarded warm-up build.', '');

  const runs = [
    runCollection('unpadded', pairs, args),
    runCollection('padded', pairs.map(padPair), args),
  ];

  const problems: string[] = [];
  for (const run of runs) {
    if (run.failures) problems.push(`${run.name}: ${run.failures} outputs failed correctness verification`);
    if (run.positive.accuracy !== 1) problems.push(`${run.name}: positive control scored ${run.positive.correct}/${run.positive.total}`);
    if (run.constant.accuracy !== 0.5) problems.push(`${run.name}: constant-label control scored ${run.constant.correct}/${run.constant.total}`);
  }
  const padded = runs.find(r => r.name === 'padded')!;
  if (!padded.budgetsMatch) problems.push('padded: paired sources selected different budget gates');

  const footer: string[] = [];
  if (args.save) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = args.out ?? path.join(PROJECT_ROOT, '.benchmark', 'equivalent-programs', `${stamp}-${revision.slice(0, 7)}`);
    fs.mkdirSync(dir, { recursive: true });
    const lines = runs.flatMap(r => r.records).map(r => JSON.stringify(r));
    fs.writeFileSync(path.join(dir, 'trials.jsonl'), lines.join('\n') + '\n');
    const text = [...header, ...runs.flatMap(r => r.report)].join('\n');
    fs.writeFileSync(path.join(dir, 'report.md'), text + '\n');
    footer.push(`Labeled outputs: ${path.relative(PROJECT_ROOT, dir) || dir}/trials.jsonl`);
  }
  footer.push(problems.length ? `FAILED:\n  ${problems.join('\n  ')}` : 'Verification: all outputs equivalent; controls as expected; padded budgets match.');

  process.stdout.write([...header, ...runs.flatMap(r => r.report), ...footer].join('\n') + '\n');
  process.exitCode = problems.length ? 1 : 0;
}

main();
