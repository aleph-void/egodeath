/**
 * Deterministic checks for the paired-output benchmark: fixtures, budgets,
 * isolated execution, scoring and controls. Observer accuracy on randomized
 * builds is a measurement reported by
 * `npm run benchmark:equivalent-programs`, not asserted here.
 */
import {
  BENCHMARK_OPTIONS,
  CHALLENGE_PAIRS,
  DOMAIN,
  EXTRA_INPUTS,
  balancedTrials,
  budgetSignature,
  confusionMatrix,
  constantLabel,
  constantLabelControl,
  domainBits,
  formatConfusionMatrix,
  padPair,
  positiveControl,
  runProgram,
  sameBudget,
  seededRandom,
  switchClue,
  verifyOutput,
} from '../verification/equivalentPrograms';
import { obfuscate } from '../obfuscator';

const firstPair = CHALLENGE_PAIRS[0];

describe('challenge pair fixtures', () => {
  it('first pair is the exact predicate-lowering handoff pair', () => {
    expect(firstPair.id).toBe('membership-146');
    expect(firstPair.split).toBe('development');
    expect(firstPair.expectedBits).toBe('01001010');
    expect(firstPair.variants.map(v => v.label)).toEqual(['if-chain', 'switch']);
    expect(firstPair.variants[0].source).toBe(
      'module.exports=function(x){const n=x&7;if (n===1||n===4||n===6) return true; return false;}');
    expect(firstPair.variants[1].source).toBe(
      'module.exports=function(x){const n=x&7;switch(n){case 1:case 4:case 6:return true; default:return false;}}');
    expect(firstPair.variants.map(v => v.source.length)).toEqual([91, 106]);
    expect(BENCHMARK_OPTIONS).toEqual({ targetTokens: 1, stubConsole: false, cspSafe: true });
  });

  it('has unique ids and held-out evaluation pairs with different membership sets', () => {
    const ids = CHALLENGE_PAIRS.map(p => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    const evaluation = CHALLENGE_PAIRS.filter(p => p.split === 'evaluation');
    expect(evaluation.length).toBeGreaterThan(0);
    expect(new Set(CHALLENGE_PAIRS.map(p => p.expectedBits)).size).toBe(CHALLENGE_PAIRS.length);
  });

  it.each(CHALLENGE_PAIRS.map(p => [p.id, p] as const))('%s variants are equivalent on the domain and extra inputs', (_id, pair) => {
    const [a, b] = pair.variants.map(v => runProgram(v.source));
    expect(a.status).toBe('ok');
    expect(b.status).toBe('ok');
    expect(domainBits(a.results!)).toBe(pair.expectedBits);
    expect(a.results).toEqual(b.results);
    expect(a.results).toHaveLength(DOMAIN.length + EXTRA_INPUTS.length);
    for (const v of pair.variants) {
      expect(verifyOutput(v.source, v.source, pair.expectedBits).status).toBe('ok');
    }
  });
});

describe('budgets', () => {
  it('unpadded first pair sits at the minimum ratio on both sides', () => {
    const [a, b] = firstPair.variants.map(v => budgetSignature(v.source.length, BENCHMARK_OPTIONS));
    expect(a.maxBloatRatio).toBe(2);
    expect(b.maxBloatRatio).toBe(2);
    expect(sameBudget(a, b)).toBe(true);
  });

  it.each(CHALLENGE_PAIRS.map(p => [p.id, p] as const))('%s padding equalizes lengths and budgets without changing behaviour', (_id, pair) => {
    const padded = padPair(pair);
    const lengths = padded.variants.map(v => v.source.length);
    expect(lengths[0]).toBe(lengths[1]);
    expect(lengths[0]).toBe(Math.max(...pair.variants.map(v => v.source.length)));
    padded.variants.forEach((v, i) => expect(v.source.trimEnd()).toBe(pair.variants[i].source));
    const [a, b] = padded.variants.map(v => budgetSignature(v.source.length, BENCHMARK_OPTIONS));
    expect(a.budget).toEqual(b.budget);
    expect(sameBudget(a, b)).toBe(true);
    for (const v of padded.variants) expect(runProgram(v.source).results).toEqual(runProgram(pair.variants[0].source).results);
  });

  it('distinguishes budgets that select different gates', () => {
    const small = budgetSignature(100, { targetTokens: 1000 });
    const large = budgetSignature(100, { targetTokens: 1 });
    expect(small.gates).not.toEqual(large.gates);
    expect(sameBudget(small, large)).toBe(false);
  });
});

describe('isolated verification', () => {
  const source = firstPair.variants[0].source;

  it('reports parse failures separately', () => {
    expect(runProgram('module.exports = function(x) {').status).toBe('parse-failure');
    expect(verifyOutput('module.exports = (', source, firstPair.expectedBits).status).toBe('parse-failure');
  });

  it('reports execution failures separately, including timeouts', () => {
    expect(runProgram('module.exports = function() { throw new TypeError("boom"); };').status).toBe('execution-failure');
    expect(runProgram('module.exports = 1;').status).toBe('execution-failure');
    expect(runProgram('for (;;) {}').status).toBe('execution-failure');
  });

  it('flags outputs that disagree on the domain or on extra inputs', () => {
    expect(verifyOutput('module.exports = function() { return false; };', source, firstPair.expectedBits).status)
      .toBe('mismatch');
    // Agrees on 0..7 but skips the `& 7` reduction, so 9 differs.
    const noMask = 'module.exports = function(n) { return n === 1 || n === 4 || n === 6; };';
    const result = verifyOutput(noMask, source, firstPair.expectedBits);
    expect(result.status).toBe('mismatch');
    expect(result.detail).toMatch(/^input /);
  });

  it('gives generated code no host globals and no string code generation', () => {
    const probe = runProgram(
      'module.exports = function() { return typeof require + typeof process + (function () { try { return eval("1"); } catch (e) { return e.name; } })(); };',
      [0],
    );
    expect(probe.results).toEqual(['string:undefinedundefinedEvalError']);
  });

  it('accepts one obfuscated build per variant', () => {
    for (const v of firstPair.variants) {
      const output = obfuscate(v.source, { ...BENCHMARK_OPTIONS });
      expect(verifyOutput(output, v.source, firstPair.expectedBits)).toMatchObject({ status: 'ok' });
      expect(['if-chain', 'switch']).toContain(switchClue(output));
    }
  });
});

describe('observers and scoring', () => {
  it('switch clue reads only the AST, not comments or strings', () => {
    expect(switchClue('switch (a) { default: }')).toBe('switch');
    expect(switchClue('function f() { if (a) { switch (b) {} } }')).toBe('switch');
    expect(switchClue('/* switch (a) {} */ var s = "switch(a){}";')).toBe('if-chain');
    expect(() => switchClue('switch (')).toThrow();
  });

  it('positive control scores 100% on the original sources', () => {
    const control = positiveControl(CHALLENGE_PAIRS);
    expect(control.total).toBe(CHALLENGE_PAIRS.length * 2);
    expect(control.accuracy).toBe(1);
  });

  it('balanced trials are equal per label and pair, shuffled and reproducible', () => {
    const trials = balancedTrials(CHALLENGE_PAIRS, 10, 1);
    expect(trials).toHaveLength(CHALLENGE_PAIRS.length * 2 * 10);
    for (const pair of CHALLENGE_PAIRS) {
      for (const label of ['if-chain', 'switch'] as const) {
        expect(trials.filter(t => t.pairId === pair.id && t.label === label)).toHaveLength(10);
      }
    }
    expect(balancedTrials(CHALLENGE_PAIRS, 10, 1)).toEqual(trials);
    expect(balancedTrials(CHALLENGE_PAIRS, 10, 2)).not.toEqual(trials);
    // Not grouped by label: the order must not leak the answer.
    const firstHalf = trials.slice(0, trials.length / 2);
    expect(new Set(firstHalf.map(t => t.label)).size).toBe(2);
  });

  it('constant-label control scores exactly 50% on the balanced set', () => {
    for (const samples of [1, 10]) {
      const control = constantLabelControl(balancedTrials(CHALLENGE_PAIRS, samples, 7));
      expect(control.accuracy).toBe(0.5);
      expect(control.counts['switch']['switch']).toBe(0);
    }
    expect(constantLabel('switch (a) {}')).toBe('if-chain');
  });

  it('confusion matrix counts actual against predicted', () => {
    const matrix = confusionMatrix([
      { actual: 'if-chain', predicted: 'if-chain' },
      { actual: 'if-chain', predicted: 'switch' },
      { actual: 'switch', predicted: 'switch' },
      { actual: 'switch', predicted: 'switch' },
    ]);
    expect(matrix.counts).toEqual({
      'if-chain': { 'if-chain': 1, switch: 1 },
      switch: { 'if-chain': 0, switch: 2 },
    });
    expect(matrix).toMatchObject({ total: 4, correct: 3, accuracy: 0.75 });
    expect(formatConfusionMatrix(matrix)).toContain('accuracy 3/4 = 75.0%');
    expect(Number.isNaN(confusionMatrix([]).accuracy)).toBe(true);
  });

  it('seeded random is deterministic and in [0, 1)', () => {
    const a = seededRandom(42), b = seededRandom(42);
    const xs = Array.from({ length: 100 }, () => a());
    expect(xs).toEqual(Array.from({ length: 100 }, () => b()));
    expect(xs.every(x => x >= 0 && x < 1)).toBe(true);
  });
});
