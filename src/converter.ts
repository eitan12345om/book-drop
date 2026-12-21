import fs from 'fs/promises';
import { spawn } from 'child_process';
import { basename, dirname, extname, join } from 'path';
import { fileURLToPath } from 'url';
import { logger } from './logger.js';
import { readZipEntries } from './utils.js';
import { KEPUB_CONCURRENCY, KEPUB_CONVERTER } from './config.js';

const KINDLEGEN_TIMEOUT_MS = 100_000;

async function deleteFile(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
    logger.debug({ filePath }, 'Deleted temporary file');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.error({ err, filePath }, 'Error deleting file');
    }
  }
}

/** Converters parse untrusted files, so they get none of the server's secrets. */
function converterEnv(): NodeJS.ProcessEnv {
  const { PATH, HOME, LANG, TMPDIR } = process.env;
  return Object.fromEntries(
    Object.entries({ PATH, HOME, LANG, TMPDIR }).filter(([, value]) => value !== undefined)
  );
}

function spawnProcess(
  cmd: string,
  args: string[],
  cwd: string,
  {
    isSuccess = (code: number | null) => code === 0,
    timeoutMs = 55_000,
    memoryLimitBytes,
  }: {
    isSuccess?: (code: number | null) => boolean;
    timeoutMs?: number;
    /** Address space the process may use, so it fails instead of growing without bound. */
    memoryLimitBytes?: number;
  } = {}
): Promise<string> {
  const MAX_OUTPUT_BYTES = 100 * 1024;
  return new Promise((resolve, reject) => {
    let output = '';
    let outputBytes = 0;
    let truncated = false;
    const options = { cwd, env: converterEnv() };
    // If memory runs out, the kernel kills a converter rather than the server and its sessions.
    // choom and prlimit are Linux-only; elsewhere, as in development, converters run unrestricted.
    const memoryCap = memoryLimitBytes ? ['prlimit', `--as=${memoryLimitBytes}`, '--'] : [];
    const proc =
      process.platform === 'linux'
        ? spawn('choom', ['-n', '1000', '--', ...memoryCap, cmd, ...args], options)
        : spawn(cmd, args, options);
    const timer = setTimeout(() => {
      // SIGKILL, not SIGTERM. A kepubify conversion runs synchronous WebAssembly, which does not
      // return to the event loop to handle SIGTERM, so the process would keep its memory after the
      // queue had already given the slot to the next book.
      proc.kill('SIGKILL');
      reject(new Error(`${cmd} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const appendOutput = (d: Buffer): void => {
      if (!truncated) {
        output += d.toString();
        outputBytes += d.length;
        if (outputBytes > MAX_OUTPUT_BYTES) {
          truncated = true;
          output += '\n[output truncated]';
        }
      }
    };
    proc.stdout.on('data', appendOutput);
    proc.stderr.on('data', appendOutput);
    proc.once('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`${cmd} spawn error: ${err.message}`));
    });
    proc.once('close', (code, signal) => {
      clearTimeout(timer);
      if (isSuccess(code)) {
        resolve(output);
      } else if (signal) {
        reject(new Error(`${cmd} was killed by ${signal}\n${output}`));
      } else {
        reject(new Error(`${cmd} exited with code ${code}\n${output}`));
      }
    });
  });
}

/** Only `userMessage` is safe to show to the uploader; `message` contains raw tool output. */
export class ConversionError extends Error {
  constructor(
    message: string,
    readonly userMessage: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'ConversionError';
  }
}

const KINDLEGEN_ERROR_MESSAGES: Record<string, string> = {
  E23006: 'Language not recognized in metadata. Try adding it with an ebook editor tool.',
};

// Matches KindleGen's `Error(<module>):E<code>: <reason>[ Aborting.]` line.
function kindlegenErrorReason(output: string): string | null {
  const m = output.match(/^Error\([^)]*\):(E\d+):\s*(.+?)(?:\s*Aborting\.)?\s*$/m);
  if (!m) {
    return null;
  }
  const [, code, reason] = m;
  return KINDLEGEN_ERROR_MESSAGES[code] ?? reason;
}

function sanitizeOutput(message: string, ...replacements: [string, string][]): string {
  return replacements.reduce((msg, [from, to]) => msg.replaceAll(from, to), message);
}

// The bug-report link copies these into a public issue, so they never name the file.
interface Failures {
  known: [RegExp, string][];
  otherwise: string;
}

const EPUB_FAILURES: Failures = {
  known: [
    [
      /zip: not a valid zip file|zip: checksum error|flate: corrupt input|unexpected EOF|negative offset|larger than its declared uncompressed size|invalid Zip archive|parse OCF container|parse OPF package|No \.opf file found/,
      'This file is corrupted. Download it again or repair it in Calibre.',
    ],
  ],
  otherwise: 'Conversion failed. Try resending the file or repairing it in Calibre.',
};

const PDF_FAILURES: Failures = {
  known: [
    [/document is encrypted/, 'This PDF is password-protected. Remove the password and try again.'],
    [
      /could not read the document|cannot parse object|invalid key in dict|zero pages/,
      'This PDF is damaged or non-standard, so it can\u2019t be cropped. Re-save it with \u201cPrint to PDF\u201d and try again.',
    ],
  ],
  otherwise: 'PDF cropping failed. Try again or send it without \u201cCrop PDF margins\u201d.',
};

export function failureMessage({ known, otherwise }: Failures, output: string): string {
  // choom and prlimit report a converter they can't run as a failure of their own.
  if (/^\S+ spawn error:|failed to execute/.test(output)) {
    return 'Something went wrong on the server. Try again later.';
  }
  if (/queue timed out after/.test(output)) {
    return 'The server is busy converting other books. Try again in a moment.';
  }
  if (/^\S+ (timed out after|was killed by) /.test(output)) {
    return otherwise;
  }
  return known.find(([pattern]) => pattern.test(output))?.[1] ?? otherwise;
}

export async function convertWithKindlegen(inputPath: string): Promise<string> {
  const outPath = inputPath.replace(/\.epub$/i, '.mobi');
  const mobi8Path = inputPath.replace(/\.epub$/i, '.mobi8');
  try {
    await spawnProcess(
      'kindlegen',
      [basename(inputPath), '-dont_append_source', '-c1', '-o', basename(outPath)],
      dirname(inputPath),
      {
        // kindlegen uses exit code 1 for success with warnings
        isSuccess: (code) => code === 0 || code === 1,
        timeoutMs: KINDLEGEN_TIMEOUT_MS,
      }
    );
    return outPath;
  } catch (err) {
    await deleteFile(outPath);
    const msg = sanitizeOutput(
      (err as Error).message,
      [basename(inputPath), 'infile.epub'],
      [basename(outPath), 'outfile.mobi']
    );
    const reason = kindlegenErrorReason(msg);
    throw new ConversionError(
      msg,
      reason
        ? `KindleGen couldn't convert this EPUB: ${reason}`
        : failureMessage(EPUB_FAILURES, msg),
      { cause: err }
    );
  } finally {
    await deleteFile(inputPath);
    await deleteFile(mobi8Path);
  }
}

export const KINDLING_WORK_DIR_PREFIX = '.kindling-';

// A real book needs at most about 220 MB; the cap makes a hostile one fail in seconds.
const KINDLING_MEMORY_LIMIT_BYTES = 384 * 1024 * 1024;
// kindling unpacks the whole book to disk and won't write past the sizes the zip declares.
export const KINDLING_MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

/** Sums the uncompressed sizes the zip's central directory declares. */
async function declaredUnpackedSize(zipPath: string): Promise<number> {
  const entries = await readZipEntries(zipPath);
  return entries.reduce((sum, e) => sum + e.uncompressedSize, 0);
}

// kindling unpacks the book into a folder beside its input and leaves it there if it fails
// or is killed, so it runs in a scratch folder that is removed whatever the outcome.
export async function convertWithKindling(inputPath: string): Promise<string> {
  const outPath = join(dirname(inputPath), `${basename(inputPath, extname(inputPath))}.mobi`);
  let workDir: string | undefined;
  let moved = false;
  try {
    if ((await declaredUnpackedSize(inputPath)) > KINDLING_MAX_UNPACKED_BYTES) {
      throw new ConversionError(
        'EPUB declares more than the unpacked size limit',
        'This EPUB is too large to convert for Kindle.'
      );
    }
    workDir = await fs.mkdtemp(join(dirname(inputPath), KINDLING_WORK_DIR_PREFIX));
    const workInput = join(workDir, 'in.epub');
    const workOutput = join(workDir, 'out.mobi');
    await fs.rename(inputPath, workInput);
    moved = true;
    const args = [
      'build',
      basename(workInput),
      '-o',
      basename(workOutput),
      // MOBI6 plus KF8, as KindleGen wrote: every Kindle opens it and shows its cover.
      '--legacy-mobi',
      // Amazon's publishing checks refuse about one book in five, e.g. for having no cover.
      '--no-validate',
      '--no-embed-source',
      // Full-resolution image copies can triple the size of an illustrated book.
      '--no-hd-images',
      // Files the book under Books with an ASIN, which the library needs to show a cover.
      '--doc-type',
      'ebok',
    ];
    await spawnProcess('kindling-cli', args, workDir, {
      memoryLimitBytes: KINDLING_MEMORY_LIMIT_BYTES,
    });
    await fs.rename(workOutput, outPath);
    return outPath;
  } catch (err) {
    if (err instanceof ConversionError) {
      throw err;
    }
    const msg = (err as Error).message;
    throw new ConversionError(msg, failureMessage(EPUB_FAILURES, msg), { cause: err });
  } finally {
    if (!moved) {
      await deleteFile(inputPath);
    }
    if (workDir) {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  }
}

const KEPUBIFY_TIMEOUT_MS = 55_000;

// The runner is built beside this file; under tsx, which runs the source, it is the .ts file.
const KEPUBIFY_RUNNER = fileURLToPath(
  new URL(
    import.meta.url.endsWith('.ts') ? './kepubifyRunner.ts' : './kepubifyRunner.js',
    import.meta.url
  )
);

// Each conversion holds the whole book in memory, about four times its size, so only a few run at
// once. Node needs about 1 GiB of address space just to start, so prlimit cannot cap it the way it
// caps kindling; choom still makes this process the first one killed if memory runs out.
function limitConcurrency(limit: number): {
  acquire: (timeoutMs: number) => Promise<void>;
  release: () => void;
} {
  let active = 0;
  const waiting: Array<() => void> = [];
  return {
    // The deadline covers the wait, not just the conversion that follows. A slot that never opens
    // rejects the upload instead of holding it until the reader's session expires.
    acquire(timeoutMs) {
      if (active < limit) {
        active += 1;
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        let settled = false;
        const start = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          active += 1;
          resolve();
        };
        const timer = setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          const index = waiting.indexOf(start);
          if (index !== -1) {
            waiting.splice(index, 1);
          }
          reject(new Error(`kepubify queue timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        timer.unref();
        waiting.push(start);
      });
    },
    release() {
      active -= 1;
      waiting.shift()?.();
    },
  };
}

const kepubifyQueue = limitConcurrency(KEPUB_CONCURRENCY);

function runKepubify(inputPath: string, outPath: string, timeoutMs: number): Promise<string> {
  const dir = dirname(inputPath);
  if (KEPUB_CONVERTER === 'cli') {
    return spawnProcess(
      'kepubify',
      ['-v', '-u', '-o', basename(outPath), basename(inputPath)],
      dir,
      { timeoutMs }
    );
  }
  return spawnProcess(
    process.execPath,
    [KEPUBIFY_RUNNER, basename(inputPath), basename(outPath)],
    dir,
    { timeoutMs }
  );
}

export async function convertWithKepubify(
  inputPath: string,
  timeoutMs = KEPUBIFY_TIMEOUT_MS
): Promise<string> {
  const outPath = inputPath.replace(/\.epub$/i, '.kepub.epub');
  let acquired = false;
  try {
    await kepubifyQueue.acquire(timeoutMs);
    acquired = true;
    // The wait has its own deadline. A book that got a slot still gets the full conversion time.
    await runKepubify(inputPath, outPath, timeoutMs);
    return outPath;
  } catch (err) {
    await deleteFile(outPath);
    const msg = sanitizeOutput(
      (err as Error).message,
      [basename(inputPath), 'infile.epub'],
      [basename(outPath), 'outfile.kepub.epub']
    );
    throw new ConversionError(msg, failureMessage(EPUB_FAILURES, msg), { cause: err });
  } finally {
    await deleteFile(inputPath);
    if (acquired) {
      kepubifyQueue.release();
    }
  }
}

export async function convertWithPdfCropMargins(inputPath: string): Promise<string> {
  const dir = dirname(inputPath);
  const base = basename(inputPath, '.pdf');
  const outPath = join(dir, `${base}_cropped.pdf`);
  try {
    await spawnProcess(
      'pdfcropmargins',
      ['-s', '-u', '-o', basename(outPath), basename(inputPath)],
      dir
    );
    return outPath;
  } catch (err) {
    await deleteFile(outPath);
    const msg = sanitizeOutput(
      (err as Error).message,
      [basename(inputPath), 'infile.pdf'],
      [basename(outPath), 'outfile.pdf']
    );
    throw new ConversionError(msg, failureMessage(PDF_FAILURES, msg), { cause: err });
  } finally {
    await deleteFile(inputPath);
  }
}
