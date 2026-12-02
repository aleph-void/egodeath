import { ObfuscateOptions } from './options';

/**
 * Command-line argument parsing for the CLI.
 *
 * Options arrive as text here, so this is where they are validated. A
 * malformed value or an unrecognized option name is a usage error that the
 * CLI reports before it falls back to the default input or touches the
 * filesystem. Library callers pass a typed options object and skip this.
 */

export class CliUsageError extends Error {}

export type ParsedArgs =
  | { kind: 'help' }
  | { kind: 'run'; inputFiles: string[]; options: Partial<ObfuscateOptions> };

const TARGET_TOKENS = '--target-tokens';

function parseTargetTokens(value: string | undefined): number {
  if (value === undefined) {
    throw new CliUsageError(`${TARGET_TOKENS} requires a value: a positive integer`);
  }
  // Decimal digits only: rejects signs, fractions, exponents, whitespace and
  // trailing text that parseInt would silently drop. Leading zeroes are fine.
  const tokens = /^[0-9]+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(tokens) || tokens < 1) {
    throw new CliUsageError(
      `${TARGET_TOKENS} expects a positive integer no greater than ${Number.MAX_SAFE_INTEGER}, got '${value}'`,
    );
  }
  return tokens;
}

/**
 * Parses CLI arguments (without the node executable and script path).
 * Throws CliUsageError for a malformed or unknown option.
 */
export function parseCliArgs(args: readonly string[]): ParsedArgs {
  const inputFiles: string[] = [];
  const options: Partial<ObfuscateOptions> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      inputFiles.push(...args.slice(i + 1));
      break;
    } else if (arg === TARGET_TOKENS) {
      options.targetTokens = parseTargetTokens(args[i + 1]);
      i++;
    } else if (arg === '--csp-safe') {
      options.cspSafe = true;
    } else if (arg === '--no-console-stub') {
      options.stubConsole = false;
    } else if (arg === '--help' || arg === '-h') {
      return { kind: 'help' };
    } else if (arg.startsWith('-')) {
      throw new CliUsageError(`unrecognized option '${arg}' (use -- before file names that begin with -)`);
    } else {
      inputFiles.push(arg);
    }
  }

  return { kind: 'run', inputFiles, options };
}
