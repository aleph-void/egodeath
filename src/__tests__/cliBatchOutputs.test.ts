import { spawnSync } from 'node:child_process';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { outputPathFor, planBatchOutputs, OutputPathConflictError } from '../cliOutputPaths';

// Run the source CLI through tsx so tests do not depend on a stale dist build.
// The loader is passed by absolute URL because each command runs inside its
// own temporary directory, where a bare `tsx` specifier would not resolve.
const CLI = join(__dirname, '../cli.ts');
const TSX = pathToFileURL(require.resolve('tsx')).href;

let directory: string;

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'egodeath-cli-batch-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

function source(value: number): string {
  return `module.exports = function value() { return ${value}; };\n`;
}

function write(relative: string, contents: string): string {
  const file = join(directory, relative);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
  return file;
}

function cli(...args: string[]) {
  const env = { ...process.env };
  delete env.DEBUG;
  delete env.INPUT_FILE;
  return spawnSync(process.execPath, ['--import', TSX, CLI, '--no-console-stub', '--target-tokens', '1', ...args], {
    cwd: directory, env, encoding: 'utf8', timeout: 30000,
  });
}

/** Evaluates generated CommonJS in an isolated context and calls its export. */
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
  return (module.exports as () => unknown)();
}

function outputValue(relative: string): unknown {
  return exported(readFileSync(join(directory, relative), 'utf8'));
}

function snapshot(): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), relative + '/');
      else if (entry.isFile()) files[relative] = readFileSync(join(dir, entry.name), 'utf8');
    }
  };
  walk(directory, '');
  return files;
}

function symlinksSupported(): boolean {
  try {
    symlinkSync('probe-target', join(directory, '.symlink-probe'));
    rmSync(join(directory, '.symlink-probe'));
    return true;
  } catch {
    return false;
  }
}

describe('outputPathFor', () => {
  it.each([
    ['a.js', 'a.obfuscated.js'],
    ['lib/app.mjs', join('lib', 'app.obfuscated.mjs')],
    ['bin/worker', join('bin', 'worker.obfuscated')],
    ['alpha', 'alpha.obfuscated'],
    ['.helperrc', '.helperrc.obfuscated'],
    ['dir/.helperrc', join('dir', '.helperrc.obfuscated')],
    ['archive.tar.js', 'archive.tar.obfuscated.js'],
  ])('maps %s to %s', (input, expected) => {
    expect(outputPathFor(input)).toBe(expected);
  });
});

describe('planBatchOutputs', () => {
  it('throws a conflict error without touching the filesystem', () => {
    write('a.js', source(1));
    write('a.obfuscated.js', source(2));
    const before = snapshot();
    const cwd = process.cwd();
    process.chdir(directory);
    try {
      expect(() => planBatchOutputs(['a.js', 'a.obfuscated.js'])).toThrow(OutputPathConflictError);
    } finally {
      process.chdir(cwd);
    }
    expect(snapshot()).toEqual(before);
  });
});

describe('CLI batch output paths', () => {
  it('refuses to overwrite a later input with an earlier output', () => {
    write('a.js', source(1));
    write('a.obfuscated.js', source(2));
    const before = snapshot();

    const result = cli('a.js', 'a.obfuscated.js');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/output a\.obfuscated\.js for input a\.js would overwrite input a\.obfuscated\.js/);
    expect(result.stderr).toMatch(/No files were written/);
    expect(snapshot()).toEqual(before);
    expect(existsSync(join(directory, 'a.obfuscated.obfuscated.js'))).toBe(false);
  });

  it('gives extensionless inputs distinct outputs', () => {
    write('alpha', source(3));
    write('beta', source(4));

    const result = cli('alpha', 'beta');

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('Wrote alpha.obfuscated');
    expect(result.stderr).toContain('Wrote beta.obfuscated');
    expect(existsSync(join(directory, '.obfuscated'))).toBe(false);
    expect(outputValue('alpha.obfuscated')).toBe(3);
    expect(outputValue('beta.obfuscated')).toBe(4);
    expect(readFileSync(join(directory, 'alpha'), 'utf8')).toBe(source(3));
  });

  it('rejects the same input spelled two ways', () => {
    write('a.js', source(1));
    write('sub/b.js', source(2));
    const before = snapshot();

    const result = cli('a.js', 'sub/../a.js');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/inputs a\.js and sub\/\.\.\/a\.js would both be written to/);
    expect(snapshot()).toEqual(before);
  });

  it('rejects an existing output hard-linked to an input', () => {
    write('a.js', source(1));
    write('b.js', source(2));
    linkSync(join(directory, 'b.js'), join(directory, 'a.obfuscated.js'));
    const before = snapshot();

    const result = cli('a.js', 'b.js');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/output a\.obfuscated\.js for input a\.js would overwrite input b\.js/);
    expect(snapshot()).toEqual(before);
    expect(existsSync(join(directory, 'b.obfuscated.js'))).toBe(false);
  });

  it('rejects aliases reached through symbolic links', () => {
    if (!symlinksSupported()) return;
    write('real/a.js', source(1));
    write('real/a.obfuscated.js', source(2));
    write('b.js', source(3));
    symlinkSync('real', join(directory, 'link'), 'dir');
    symlinkSync('b.js', join(directory, 'b.obfuscated.js'));
    symlinkSync('missing.js', join(directory, 'c.obfuscated.js'));
    write('c.js', source(4));
    const before = snapshot();

    const throughDirectory = cli('link/a.js', 'real/a.obfuscated.js');
    expect(throughDirectory.status).not.toBe(0);
    expect(throughDirectory.stderr).toMatch(/output link\/a\.obfuscated\.js for input link\/a\.js would overwrite input real\/a\.obfuscated\.js/);

    const sameFileTwice = cli('link/a.js', 'real/a.js');
    expect(sameFileTwice.status).not.toBe(0);
    expect(sameFileTwice.stderr).toMatch(/would both be written to/);

    const outputLinksToInput = cli('real/a.js', 'b.js');
    expect(outputLinksToInput.status).not.toBe(0);
    expect(outputLinksToInput.stderr).toMatch(/output b\.obfuscated\.js for input b\.js would overwrite input b\.js/);

    const danglingOutput = cli('real/a.js', 'c.js');
    expect(danglingOutput.status).not.toBe(0);
    expect(danglingOutput.stderr).toMatch(/output c\.obfuscated\.js is a symbolic link whose target does not exist/);

    expect(snapshot()).toEqual(before);
    expect(existsSync(join(directory, 'missing.js'))).toBe(false);
  });

  it('writes nested, dotfile and same-stem outputs and regenerates them on a second run', () => {
    write('bin/worker', source(5));
    write('lib/app.mjs', source(6));
    write('.helperrc', source(7));
    write('util.js', source(8));
    write('util.cjs', source(9));
    const inputs = ['bin/worker', 'lib/app.mjs', '.helperrc', 'util.js', 'util.cjs'];
    const expected: Record<string, number> = {
      'bin/worker.obfuscated': 5,
      'lib/app.obfuscated.mjs': 6,
      '.helperrc.obfuscated': 7,
      'util.obfuscated.js': 8,
      'util.obfuscated.cjs': 9,
    };

    for (let run = 0; run < 2; run++) {
      const result = cli(...inputs);
      expect(result.status).toBe(0);
      for (const [output, value] of Object.entries(expected)) {
        expect(result.stderr).toContain(`Wrote ${join(output)}`);
        expect(outputValue(output)).toBe(value);
      }
    }

    expect(Object.keys(snapshot()).sort()).toEqual([...inputs, ...Object.keys(expected)].sort());
    expect(readFileSync(join(directory, 'bin/worker'), 'utf8')).toBe(source(5));
  });

  it('keeps writing a single input to stdout', () => {
    write('a.obfuscated.js', source(10));
    const before = snapshot();

    const result = cli('a.obfuscated.js');

    expect(result.status).toBe(0);
    expect(exported(result.stdout)).toBe(10);
    expect(snapshot()).toEqual(before);
  });
});
