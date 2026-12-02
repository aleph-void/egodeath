import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { parseCliArgs, CliUsageError } from '../cliArgs';

// Run the source CLI through tsx so tests do not depend on a stale dist build.
// The loader is passed by absolute URL because each command runs inside its
// own temporary directory, where a bare `tsx` specifier would not resolve.
const CLI = join(__dirname, '../cli.ts');
const TSX = pathToFileURL(require.resolve('tsx')).href;

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'egodeath-cli-options-'));
  writeFileSync(join(directory, 'a.js'), 'module.exports = 17;\n');
});
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

function cli(args: string[], extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  delete env.DEBUG;
  if (!('INPUT_FILE' in extraEnv)) delete env.INPUT_FILE;
  return spawnSync(process.execPath, ['--import', TSX, CLI, ...args], {
    cwd: directory, env, encoding: 'utf8', timeout: 30000,
  });
}

/** Evaluates generated CommonJS in an isolated context and returns its export. */
function exported(code: string): unknown {
  const module = { exports: {} as unknown };
  const context = createContext({
    module,
    exports: module.exports,
    setInterval: () => ({ unref() {} }),
    setTimeout: () => ({ unref() {} }),
    clearInterval() {},
    clearTimeout() {},
  });
  runInContext(code, context, { timeout: 5000 });
  return module.exports;
}

describe('parseCliArgs', () => {
  it('parses recognized options and positional inputs', () => {
    expect(parseCliArgs(['--target-tokens', '01', '--csp-safe', '--no-console-stub', 'a.js', 'b.js'])).toEqual({
      kind: 'run',
      inputFiles: ['a.js', 'b.js'],
      options: { targetTokens: 1, cspSafe: true, stubConsole: false },
    });
  });

  it('treats everything after -- as an input', () => {
    expect(parseCliArgs(['--csp-safe', '--', '-draft.js', '--help', '--target-tokens'])).toEqual({
      kind: 'run',
      inputFiles: ['-draft.js', '--help', '--target-tokens'],
      options: { cspSafe: true },
    });
  });

  it('accepts the largest safe integer', () => {
    expect(parseCliArgs(['--target-tokens', String(Number.MAX_SAFE_INTEGER)])).toMatchObject({
      options: { targetTokens: Number.MAX_SAFE_INTEGER },
    });
  });

  it.each([
    [['--target-tokens'], /--target-tokens requires a value/],
    [['--target-tokens', '--csp-safe', 'a.js'], /--target-tokens expects a positive integer.*got '--csp-safe'/],
    [['--target-tokens', '0'], /got '0'/],
    [['--target-tokens', '-5'], /got '-5'/],
    [['--target-tokens', '1.5'], /got '1\.5'/],
    [['--target-tokens', '1junk'], /got '1junk'/],
    [['--target-tokens', '1e3'], /got '1e3'/],
    [['--target-tokens', ' 5'], /got ' 5'/],
    [['--target-tokens', ''], /got ''/],
    [['--target-tokens', '9007199254740992'], /got '9007199254740992'/],
    [['--typo', 'a.js'], /unrecognized option '--typo'/],
    [['-draft.js'], /unrecognized option '-draft\.js'/],
  ])('rejects %j', (args, message) => {
    expect(() => parseCliArgs(args)).toThrow(CliUsageError);
    expect(() => parseCliArgs(args)).toThrow(message);
  });
});

describe('CLI option validation', () => {
  it.each([
    ['a trailing flag', ['--target-tokens'], /--target-tokens requires a value/],
    ['an option in the value slot', ['--target-tokens', '--csp-safe', 'a.js'], /--target-tokens expects a positive integer/],
    ['zero', ['--target-tokens', '0', 'a.js'], /--target-tokens expects a positive integer.*'0'/],
    ['a negative integer', ['--target-tokens', '-5', 'a.js'], /--target-tokens expects a positive integer.*'-5'/],
    ['a fraction', ['--target-tokens', '1.5', 'a.js'], /--target-tokens expects a positive integer.*'1\.5'/],
    ['trailing text', ['--target-tokens', '1junk', 'a.js'], /--target-tokens expects a positive integer.*'1junk'/],
    ['exponent notation', ['--target-tokens', '1e3', 'a.js'], /--target-tokens expects a positive integer.*'1e3'/],
    ['an unsafe integer', ['--target-tokens', '9007199254740992', 'a.js'], /--target-tokens expects a positive integer.*'9007199254740992'/],
    ['an unknown flag', ['--typo', '--target-tokens', '1', 'a.js'], /unrecognized option '--typo'/],
  ])('rejects %s before reading input', (_name, args, message) => {
    // A valid default input proves a trailing flag no longer falls through
    // to the default-file path.
    writeFileSync(join(directory, 'input.js'), 'module.exports = 5;\n');

    const result = cli(args);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(message);
    expect(result.stderr).toContain("Run 'egodeath --help' for usage.");
    expect(result.stderr).not.toMatch(/ENOENT/);
  });

  it('writes no batch outputs when a malformed flag follows two inputs', () => {
    writeFileSync(join(directory, 'b.js'), 'module.exports = 18;\n');

    const result = cli(['a.js', 'b.js', '--target-tokens', '1junk']);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/--target-tokens expects a positive integer.*'1junk'/);
    expect(readdirSync(directory).sort()).toEqual(['a.js', 'b.js']);
  });

  it.each([
    ['a leading-zero budget', ['--target-tokens', '01', 'a.js']],
    ['an ordinary budget', ['--target-tokens', '400', 'a.js']],
  ])('accepts %s', (_name, args) => {
    const result = cli(['--no-console-stub', ...args]);
    expect(result.status).toBe(0);
    expect(exported(result.stdout)).toBe(17);
  });

  it('accepts an input that begins with - after --', () => {
    writeFileSync(join(directory, '-draft.js'), 'module.exports = 23;\n');
    const result = cli(['--no-console-stub', '--target-tokens', '1', '--', '-draft.js']);
    expect(result.status).toBe(0);
    expect(exported(result.stdout)).toBe(23);
  });

  it('prints help', () => {
    const result = cli(['--help']);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^Usage: egodeath \[options\] \[--\] <input-file>/);
    expect(result.stdout).toContain('--target-tokens <n>');
  });

  it('still reads INPUT_FILE and the default input.js', () => {
    writeFileSync(join(directory, 'input.js'), 'module.exports = 5;\n');

    const fromEnv = cli(['--no-console-stub', '--target-tokens', '1'], { INPUT_FILE: 'a.js' });
    expect(fromEnv.status).toBe(0);
    expect(exported(fromEnv.stdout)).toBe(17);

    const fromDefault = cli(['--no-console-stub', '--target-tokens', '1']);
    expect(fromDefault.status).toBe(0);
    expect(exported(fromDefault.stdout)).toBe(5);
  });
});
