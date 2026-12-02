#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import { obfuscate, obfuscateMultiple } from './obfuscator';
import { DEFAULT_OPTIONS } from './options';
import { parseCliArgs, CliUsageError, ParsedArgs } from './cliArgs';

const USAGE_HINT = "Run 'egodeath --help' for usage.";

function printHelp(): void {
  process.stdout.write(`Usage: egodeath [options] [--] <input-file> [input-file...]

Options:
  --target-tokens <n>  Target output size in tokens (default: ${DEFAULT_OPTIONS.targetTokens.toLocaleString()})
                       Small inputs are bloated up to this limit.
                       Large inputs are obfuscated with less bloat.
  --csp-safe           Generate CSP-compatible helpers without string code generation.
                       Source-provided dynamic evaluation is not rewritten.
  --no-console-stub    Do not overwrite console methods with no-ops. Use when
                       the target app keeps its own console/logging (the stub
                       silences console process-wide).
  --help, -h           Show this help message
  --                   Treat every following argument as an input file,
                       even one that begins with -

When multiple files are given, dead code mutation draws donor code from
ALL input files. Each output is written to <basename>.obfuscated.js.

With a single file, output goes to stdout (as before).

Environment:
  INPUT_FILE           Alternative way to specify a single input file
  DEBUG                Set to skip output (for debugging)
`);
}

// Parse and validate CLI arguments before falling back to the default input
// or touching the filesystem.
let parsed: ParsedArgs;
try {
  parsed = parseCliArgs(process.argv.slice(2));
} catch (err) {
  if (!(err instanceof CliUsageError)) throw err;
  process.stderr.write(`Error: ${err.message}\n${USAGE_HINT}\n`);
  process.exit(1);
}

if (parsed.kind === 'help') {
  printHelp();
  process.exit(0);
}

const { options } = parsed;
const inputFiles: string[] = [];
if (process.env.INPUT_FILE) {
  inputFiles.push(process.env.INPUT_FILE);
}
inputFiles.push(...parsed.inputFiles);

if (inputFiles.length === 0) {
  inputFiles.push('input.js');
}

if (inputFiles.length === 1) {
  // Single file: original behavior — output to stdout
  const code = fs.readFileSync(inputFiles[0]).toString();
  const result = obfuscate(code, options);

  if (!process.env.DEBUG) {
    console.log(result);
  }
} else {
  // Multiple files: cross-file dead code mutation, output to .obfuscated.js files
  const files = inputFiles.map(f => ({
    filename: f,
    code: fs.readFileSync(f).toString(),
  }));

  const results = obfuscateMultiple(files, options);

  for (const result of results) {
    const ext = path.extname(result.filename);
    const base = result.filename.slice(0, -ext.length);
    const outFile = base + '.obfuscated' + ext;
    fs.writeFileSync(outFile, result.code);
    if (!process.env.DEBUG) {
      process.stderr.write(`Wrote ${outFile}\n`);
    }
  }
}
