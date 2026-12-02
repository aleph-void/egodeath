import * as fs from 'fs';
import * as path from 'path';

/**
 * Output destination planning for multi-file CLI batches.
 *
 * Every destination is computed and checked before any input is transformed
 * or any file is written, so a batch either writes all of its outputs or
 * fails without touching the filesystem. A destination is rejected when it
 * would replace one of the inputs or another output of the same batch,
 * whether the two paths are spelled identically, differ only by
 * normalization, reach the same file through a symbolic link, or name two
 * hard links to one inode.
 */

/** Inserts `.obfuscated` before the extension, or appends it when there is none. */
export function outputPathFor(input: string): string {
  const { dir, name, ext } = path.parse(input);
  return path.join(dir, `${name}.obfuscated${ext}`);
}

export class OutputPathConflictError extends Error {}

interface FileIdentity {
  /** Canonical absolute path, with every directory symlink resolved. */
  canonical: string;
  /** `dev:ino` of an existing file, or undefined if it does not exist yet. */
  inode?: string;
}

function inodeKey(stats: fs.Stats): string {
  return `${stats.dev}:${stats.ino}`;
}

function inputIdentity(input: string): FileIdentity {
  let canonical: string;
  let stats: fs.Stats;
  try {
    canonical = fs.realpathSync(input);
    stats = fs.statSync(canonical);
  } catch (err) {
    throw new OutputPathConflictError(`cannot read input ${input}: ${(err as Error).message}`);
  }
  if (!stats.isFile()) {
    throw new OutputPathConflictError(`input ${input} is not a regular file`);
  }
  return { canonical, inode: inodeKey(stats) };
}

function destinationIdentity(destination: string): FileIdentity {
  let link: fs.Stats | undefined;
  try {
    link = fs.lstatSync(destination);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new OutputPathConflictError(`cannot inspect output ${destination}: ${(err as Error).message}`);
    }
  }

  if (!link) {
    // A new file: resolve aliases in its parent directory so that two
    // spellings of the same directory produce the same canonical path.
    const absolute = path.resolve(destination);
    let parent: string;
    try {
      parent = fs.realpathSync(path.dirname(absolute));
    } catch (err) {
      throw new OutputPathConflictError(`cannot resolve output directory for ${destination}: ${(err as Error).message}`);
    }
    return { canonical: path.join(parent, path.basename(absolute)) };
  }

  let target: fs.Stats;
  let canonical: string;
  try {
    canonical = fs.realpathSync(destination);
    target = fs.statSync(canonical);
  } catch {
    // Writing through a dangling symlink would create a file at a location
    // the caller never named.
    throw new OutputPathConflictError(`output ${destination} is a symbolic link whose target does not exist`);
  }
  if (!target.isFile()) {
    throw new OutputPathConflictError(`output ${destination} exists and is not a regular file`);
  }
  return { canonical, inode: inodeKey(target) };
}

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.canonical === b.canonical || (a.inode !== undefined && a.inode === b.inode);
}

/**
 * Plans one output path per input, in input order, or throws an
 * OutputPathConflictError naming the conflicting paths.
 */
export function planBatchOutputs(inputs: readonly string[]): string[] {
  const sources = inputs.map(inputIdentity);
  const destinations = inputs.map(outputPathFor);
  const targets: FileIdentity[] = [];

  destinations.forEach((destination, i) => {
    const target = destinationIdentity(destination);
    const input = sources.findIndex(source => sameFile(source, target));
    if (input !== -1) {
      throw new OutputPathConflictError(
        `output ${destination} for input ${inputs[i]} would overwrite input ${inputs[input]}`,
      );
    }
    const earlier = targets.findIndex(other => sameFile(other, target));
    if (earlier !== -1) {
      throw new OutputPathConflictError(
        `inputs ${inputs[earlier]} and ${inputs[i]} would both be written to ${destination}`,
      );
    }
    targets.push(target);
  });

  return destinations;
}
