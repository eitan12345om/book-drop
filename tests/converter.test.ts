import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import {
  ConversionError,
  convertWithKindlegen,
  convertWithKindling,
  convertWithKepubify,
  convertWithPdfCropMargins,
  failureMessage,
} from '../src/converter.js';

// These tests pass a non-existent file to each converter. If the tool is not installed,
// spawn immediately emits ENOENT; if it is installed, it exits quickly with a non-zero
// code (file not found). Either way the converter rejects and the test passes.

async function withFakeTool(name: string, script: string, fn: () => Promise<void>): Promise<void> {
  const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), `fake-${name}-`));
  await fs.writeFile(path.join(fakeBinDir, name), script, { mode: 0o755 });
  const originalPath = process.env.PATH;
  process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath}`;
  try {
    await fn();
  } finally {
    process.env.PATH = originalPath;
    await fs.rm(fakeBinDir, { recursive: true, force: true });
  }
}

/** A tiny EPUB whose zip directory claims its chapter unpacks to chapterSize bytes. */
async function epubClaiming(chapterSize: number): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('OEBPS/ch1.xhtml', '<html/>');
  const book = await zip.generateAsync({ type: 'nodebuffer' });
  book.writeUInt32LE(chapterSize, book.lastIndexOf(Buffer.from('PK\x01\x02', 'latin1')) + 24);
  return book;
}

async function stageUpload(
  name = 'file-1700000000000-abc.epub',
  book?: Buffer
): Promise<{ uploadDir: string; input: string }> {
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'uploads-'));
  const input = path.join(uploadDir, name);
  await fs.writeFile(input, book ?? (await epubClaiming(7)));
  return { uploadDir, input };
}

async function userMessageFor(
  tool: string,
  output: string,
  convert: (input: string) => Promise<string>,
  name?: string
): Promise<string> {
  const { uploadDir, input } = await stageUpload(name);
  let message = '';
  try {
    await withFakeTool(tool, `#!/bin/sh\ncat <<'EOF'\n${output}\nEOF\nexit 1\n`, async () => {
      await assert.rejects(
        () => convert(input),
        (err: ConversionError) => {
          assert.ok(err instanceof ConversionError);
          message = err.userMessage;
          return true;
        }
      );
    });
  } finally {
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
  return message;
}

describe('failureMessage', () => {
  const failures = {
    known: [[/zip: checksum error/, 'This file is corrupted.']] as [RegExp, string][],
    otherwise: 'Conversion failed.',
  };

  it('gives the general message for a timeout', () => {
    assert.strictEqual(
      failureMessage(failures, 'kepubify timed out after 55000 ms'),
      'Conversion failed.'
    );
  });

  it('says the server is busy when a book waited too long for a slot', () => {
    assert.strictEqual(
      failureMessage(failures, 'kepubify queue timed out after 55000 ms'),
      'The server is busy converting other books. Try again in a moment.'
    );
  });

  it('blames the server when it could not start the converter', () => {
    for (const output of [
      'kepubify spawn error: spawn kepubify ENOENT',
      'choom exited with code 127\nchoom: failed to execute kepubify: No such file or directory',
    ]) {
      assert.strictEqual(
        failureMessage(failures, output),
        'Something went wrong on the server. Try again later.'
      );
    }
  });
});

describe('kepubify version pin', () => {
  it('uses the same release for the npm package and the Docker fallback binary', async () => {
    const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const dockerfile = await fs.readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
    const pinned = dockerfile.match(/^ARG KEPUBIFY_VERSION=v(\d+\.\d+\.\d+)$/m)?.[1];
    assert.strictEqual(pkg.dependencies.kepubify, pinned);
  });
});

describe('convertWithKindlegen', () => {
  it('rejects with an error when kindlegen is not available or the file is invalid', async () => {
    await assert.rejects(
      () => convertWithKindlegen('/tmp/_book-drop_test.epub'),
      (err: Error) => {
        assert.ok(err instanceof Error);
        assert.ok(
          err.message.toLowerCase().includes('kindlegen'),
          `Expected 'kindlegen' in error: ${err.message}`
        );
        return true;
      }
    );
  });

  it("gives KindleGen's reason for rejecting the book as the user message", async () => {
    const script = `#!/bin/sh
echo 'Info(prcgen):I1047: Added metadata dc:Title "Oliver Twist"'
echo 'Error(prcgen):E23006: Language not recognized in metadata. The dc:Language field is mandatory. Aborting.'
exit 2
`;
    await withFakeTool('kindlegen', script, async () => {
      const { uploadDir, input } = await stageUpload();
      await assert.rejects(
        () => convertWithKindlegen(input),
        (err: ConversionError) => {
          assert.ok(err instanceof ConversionError);
          assert.strictEqual(
            err.userMessage,
            "KindleGen couldn't convert this EPUB: Language not recognized in metadata. " +
              'Try adding it with an ebook editor tool.'
          );
          return true;
        }
      );
      await fs.rm(uploadDir, { recursive: true, force: true });
    });
  });
});

describe('convertWithKindling', () => {
  it("writes a MOBI beside the upload, running kindling with BookDrop's options but not its secrets", async () => {
    const { uploadDir, input } = await stageUpload();
    const argsFile = path.join(uploadDir, '..', `${path.basename(uploadDir)}-args`);
    const envFile = `${argsFile}-env`;
    const script = `#!/bin/sh
printf '%s\\n' "$@" > "${argsFile}"
env > "${envFile}"
echo mobi > "$4"
`;
    process.env.GOOGLE_BOOKS_API_KEY = 'test-secret';
    await withFakeTool('kindling-cli', script, async () => {
      const output = await convertWithKindling(input);

      assert.strictEqual(output, path.join(uploadDir, 'file-1700000000000-abc.mobi'));
      assert.deepStrictEqual(await fs.readdir(uploadDir), ['file-1700000000000-abc.mobi']);
      assert.deepStrictEqual((await fs.readFile(argsFile, 'utf8')).trim().split('\n'), [
        'build',
        'in.epub',
        '-o',
        'out.mobi',
        '--legacy-mobi',
        '--no-validate',
        '--no-embed-source',
        '--no-hd-images',
        '--doc-type',
        'ebok',
      ]);
      assert.doesNotMatch(await fs.readFile(envFile, 'utf8'), /test-secret/);
    });
    delete process.env.GOOGLE_BOOKS_API_KEY;
    await fs.rm(argsFile, { force: true });
    await fs.rm(envFile, { force: true });
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  it('keeps the converted book when the EPUB was uploaded under another extension', async () => {
    const { uploadDir, input } = await stageUpload('file-1700000000000-abc.zip');
    await withFakeTool('kindling-cli', '#!/bin/sh\necho mobi > "$4"\n', async () => {
      const output = await convertWithKindling(input);

      assert.strictEqual(output, path.join(uploadDir, 'file-1700000000000-abc.mobi'));
      assert.deepStrictEqual(await fs.readdir(uploadDir), ['file-1700000000000-abc.mobi']);
    });
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  it('leaves no copy of the book behind when kindling fails part-way', async () => {
    const { uploadDir, input } = await stageUpload();
    const script = `#!/bin/sh
mkdir ".kindling_epub_$(basename "$2" .epub)_1"
echo 'Error extracting EPUB: invalid Zip archive: Could not find EOCD'
echo 'Error(prcgen):E24000: Could not process input file'
exit 1
`;
    await withFakeTool('kindling-cli', script, async () => {
      await assert.rejects(() => convertWithKindling(input), /exited with code 1/);
      assert.deepStrictEqual(await fs.readdir(uploadDir), []);
    });
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  it('rejects a zip whose directory claims to be larger than the file, without reading it', async () => {
    const book = await epubClaiming(7);
    book.writeUInt32LE(0xf0000000, book.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1')) + 12);
    const { uploadDir, input } = await stageUpload(undefined, book);
    await withFakeTool('kindling-cli', '#!/bin/sh\nexit 0\n', async () => {
      await assert.rejects(() => convertWithKindling(input), /Corrupt zip/);
    });
    assert.deepStrictEqual(await fs.readdir(uploadDir), []);
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  it('refuses an EPUB whose end record hides its entries, without running kindling', async () => {
    const book = await epubClaiming(300_000_000);
    book.writeUInt16LE(0, book.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1')) + 10);
    const { uploadDir, input } = await stageUpload(undefined, book);
    const ranFile = `${uploadDir}-ran`;
    await withFakeTool('kindling-cli', `#!/bin/sh\ntouch "${ranFile}"\n`, async () => {
      await assert.rejects(() => convertWithKindling(input), /Corrupt zip/);
    });
    await assert.rejects(fs.access(ranFile), { code: 'ENOENT' });
    assert.deepStrictEqual(await fs.readdir(uploadDir), []);
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  it('refuses an EPUB that unpacks to more than 256 MB without running kindling', async () => {
    const { uploadDir, input } = await stageUpload(undefined, await epubClaiming(300_000_000));
    const ranFile = `${uploadDir}-ran`;
    await withFakeTool('kindling-cli', `#!/bin/sh\ntouch "${ranFile}"\n`, async () => {
      await assert.rejects(
        () => convertWithKindling(input),
        (err: ConversionError) => {
          assert.ok(err instanceof ConversionError);
          assert.match(err.userMessage, /too large to convert/);
          return true;
        }
      );
    });
    await assert.rejects(fs.access(ranFile), { code: 'ENOENT' });
    assert.deepStrictEqual(await fs.readdir(uploadDir), []);
    await fs.rm(uploadDir, { recursive: true, force: true });
  });
});

/** A minimal, valid EPUB 3 with one chapter. */
async function validEpub(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
  );
  zip.file(
    'OEBPS/content.opf',
    '<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:12345678-1234-1234-1234-123456789abc</dc:identifier><dc:title>Test</dc:title><dc:language>en</dc:language></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>'
  );
  zip.file(
    'OEBPS/ch1.xhtml',
    '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>One</title></head><body><p>Hello, world.</p></body></html>'
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('convertWithKepubify', () => {
  const CORRUPTED = 'This file is corrupted. Download it again or repair it in Calibre.';
  const FAILED = 'Conversion failed. Try resending the file or repairing it in Calibre.';

  it('writes a KEPUB beside the upload and removes the original', async () => {
    const { uploadDir, input } = await stageUpload(
      'file-1700000000000-abc.epub',
      await validEpub()
    );
    const output = await convertWithKepubify(input);

    assert.strictEqual(output, path.join(uploadDir, 'file-1700000000000-abc.kepub.epub'));
    assert.deepStrictEqual(await fs.readdir(uploadDir), ['file-1700000000000-abc.kepub.epub']);
    const chapter = await (
      await JSZip.loadAsync(await fs.readFile(output))
    )
      .file('OEBPS/ch1.xhtml')!
      .async('string');
    assert.match(chapter, /koboSpan/);
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  it('copies a book that is already a KEPUB through unchanged', async () => {
    const first = await stageUpload('file-1700000000000-abc.epub', await validEpub());
    const kepub = await convertWithKepubify(first.input);
    const kepubBytes = await fs.readFile(kepub);
    await fs.rm(first.uploadDir, { recursive: true, force: true });

    const { uploadDir, input } = await stageUpload('file-1700000000000-def.epub', kepubBytes);
    const output = await convertWithKepubify(input);

    assert.deepStrictEqual(await fs.readFile(output), kepubBytes);
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  it('stops a conversion that runs past its time limit and leaves nothing behind', async () => {
    const { uploadDir, input } = await stageUpload(
      'file-1700000000000-abc.epub',
      await validEpub()
    );
    await assert.rejects(
      () => convertWithKepubify(input, 1),
      (err: ConversionError) => {
        assert.ok(err instanceof ConversionError);
        assert.strictEqual(err.userMessage, FAILED);
        return true;
      }
    );
    assert.deepStrictEqual(await fs.readdir(uploadDir), []);
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  it('says a file that is not a zip is corrupted', async () => {
    const { uploadDir, input } = await stageUpload(
      'file-1700000000000-abc.epub',
      Buffer.from('this is not an epub')
    );
    await assert.rejects(
      () => convertWithKepubify(input),
      (err: ConversionError) => {
        assert.strictEqual(err.userMessage, CORRUPTED);
        return true;
      }
    );
    assert.deepStrictEqual(await fs.readdir(uploadDir), []);
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  it('says a book whose contents list is missing is corrupted', async () => {
    const { uploadDir, input } = await stageUpload();
    await assert.rejects(
      () => convertWithKepubify(input),
      (err: ConversionError) => {
        assert.strictEqual(err.userMessage, CORRUPTED);
        assert.match(err.message, /container\.xml/);
        return true;
      }
    );
    assert.deepStrictEqual(await fs.readdir(uploadDir), []);
    await fs.rm(uploadDir, { recursive: true, force: true });
  });
});

describe('convertWithKindling failure messages', () => {
  it('gives the general message when kindling rejects the MOBI it built', async () => {
    const output =
      'Error: MOBI readback check failed: 1 P0 errors. Built MOBI at out.mobi may be corrupted, not shipping.';
    assert.strictEqual(
      await userMessageFor('kindling-cli', output, convertWithKindling),
      'Conversion failed. Try resending the file or repairing it in Calibre.'
    );
  });
});

describe('convertWithPdfCropMargins failure messages', () => {
  const pdf = 'file-1700000000000-abc.pdf';

  it('says a password-protected PDF cannot be cropped', async () => {
    const output =
      "Error in pdfCropMargins: The document is encrypted and the empty password does not work.  Try passing in a password with the '--password' option.";
    assert.strictEqual(
      await userMessageFor('pdfcropmargins', output, convertWithPdfCropMargins, pdf),
      'This PDF is password-protected. Remove the password and try again.'
    );
  });

  it('says a PDF that cannot be parsed is damaged', async () => {
    assert.match(
      await userMessageFor(
        'pdfcropmargins',
        'Error message   :  code=7: cannot parse object (3126 0 R)',
        convertWithPdfCropMargins,
        pdf
      ),
      /^This PDF is damaged or non-standard/
    );
  });
});

describe('convertWithPdfCropMargins', () => {
  it(
    'runs pdfcropmargins as the first process to kill if memory runs out',
    { skip: process.platform !== 'linux' && 'choom is Linux-only' },
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdfcrop-'));
      const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fake-pdfcropmargins-'));
      // -s -u -o <output> <input>: reports its OOM score adjustment as the cropped PDF.
      await fs.writeFile(
        path.join(fakeBinDir, 'pdfcropmargins'),
        '#!/bin/sh\ncat /proc/self/oom_score_adj > "$4"\n',
        {
          mode: 0o755,
        }
      );
      const input = path.join(dir, 'file-1700000000000-abc.pdf');
      await fs.writeFile(input, '%PDF-1.4');
      const originalPath = process.env.PATH;
      process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath}`;
      try {
        const output = await convertWithPdfCropMargins(input);
        assert.strictEqual((await fs.readFile(output, 'utf8')).trim(), '1000');
      } finally {
        process.env.PATH = originalPath;
        await fs.rm(fakeBinDir, { recursive: true, force: true });
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  );

  it('rejects with an error when pdfcropmargins is not available or the file is invalid', async () => {
    await assert.rejects(
      () => convertWithPdfCropMargins('/tmp/_book-drop_test.pdf'),
      (err: Error) => {
        assert.ok(err instanceof Error);
        assert.ok(
          err.message.toLowerCase().includes('pdfcropmargins'),
          `Expected 'pdfcropmargins' in error: ${err.message}`
        );
        return true;
      }
    );
  });
});
