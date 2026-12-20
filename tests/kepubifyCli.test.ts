import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// converter.ts reads these once, at load, so they have to be set before the import below.
process.env.KEPUB_CONVERTER = 'cli';
process.env.KEPUB_CONCURRENCY = '1';
const { ConversionError, convertWithKepubify } = await import('../src/converter.js');

describe('convertWithKepubify CLI fallback', { concurrency: 1 }, () => {
  it('runs the kepubify binary one book at a time', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kepub-cli-'));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-kepubify-'));
    const log = path.join(dir, 'log');
    // -v -u -o <output> <input>. Sleeps so an uncapped pair would overlap in the log.
    await fs.writeFile(
      path.join(fakeBinDir, 'kepubify'),
      `#!/bin/sh\necho "start $*" >> '${log}'\nsleep 0.3\necho end >> '${log}'\ncp "$5" "$4"\n`,
      { mode: 0o755 }
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath}`;
    try {
      const inputs = ['a.epub', 'b.epub'];
      for (const name of inputs) {
        await fs.writeFile(path.join(dir, name), 'book');
      }
      await Promise.all(inputs.map((name) => convertWithKepubify(path.join(dir, name))));
      const events = (await fs.readFile(log, 'utf8')).trim().split('\n');
      assert.deepStrictEqual(events, [
        'start -v -u -o a.kepub.epub a.epub',
        'end',
        'start -v -u -o b.kepub.epub b.epub',
        'end',
      ]);
    } finally {
      process.env.PATH = originalPath;
      await fs.rm(dir, { recursive: true, force: true });
      await fs.rm(fakeBinDir, { recursive: true, force: true });
    }
  });

  it('rejects a book that cannot get a conversion slot within its time limit', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kepub-cli-'));
    const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-kepubify-'));
    const log = path.join(dir, 'log');
    await fs.writeFile(
      path.join(fakeBinDir, 'kepubify'),
      `#!/bin/sh\necho start >> '${log}'\nsleep 0.4\necho end >> '${log}'\ncp "$5" "$4"\n`,
      { mode: 0o755 }
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath}`;
    try {
      await fs.writeFile(path.join(dir, 'a.epub'), 'book');
      await fs.writeFile(path.join(dir, 'b.epub'), 'book');
      const first = convertWithKepubify(path.join(dir, 'a.epub'));
      while (!(await fs.readFile(log, 'utf8').catch(() => '')).includes('start')) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await assert.rejects(
        () => convertWithKepubify(path.join(dir, 'b.epub'), 80),
        (err: ConversionError) => {
          assert.ok(err instanceof ConversionError);
          assert.strictEqual(
            err.userMessage,
            'Conversion failed. Try resending the file or repairing it in Calibre.'
          );
          return true;
        }
      );
      await first;
      assert.deepStrictEqual((await fs.readFile(log, 'utf8')).trim().split('\n'), ['start', 'end']);
    } finally {
      process.env.PATH = originalPath;
      await fs.rm(dir, { recursive: true, force: true });
      await fs.rm(fakeBinDir, { recursive: true, force: true });
    }
  });
});
