import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import multer from 'multer';
import request from 'supertest';
import {
  DEFAULT_LOCALE,
  DOWNLOAD_CLIENT_KEY_PREFIXES,
  UPLOAD_CLIENT_KEY_PREFIXES,
  currentLocale,
  detectLocale,
  escapeHtml,
  formatBytes,
  getClientBundle,
  getDirection,
  renderHtmlTemplate,
  runWithLocale,
  serializeJsonForHtml,
  t,
  tc,
} from '../src/i18n.js';
import type { MessageKey, PluralGroup } from '../src/i18n.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const MB = 1024 * 1024;

const catalog: Record<string, string> = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'src', 'locales', 'en.json'), 'utf8')
);
const catalogKeys = Object.keys(catalog);

const PLURAL_SUFFIX = /\.(one|other)$/;
/** `foo.bar.one` and `foo.bar.other` are one plural message, `foo.bar`. */
function groupOf(key: string): string {
  return key.replace(PLURAL_SUFFIX, '');
}
const catalogGroups = new Set(catalogKeys.map(groupOf));

function readText(relative: string): string {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

function listFiles(relativeDir: string, exts: string[]): string[] {
  const dir = path.join(ROOT, relativeDir);
  return (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => exts.includes(path.extname(f)))
    .map((f) => path.join(relativeDir, f))
    .filter((f) => !f.startsWith(path.join('src', 'locales')));
}

/** Source files that can reference catalog keys (the catalog itself excluded). */
const SOURCE_FILES = [...listFiles('src', ['.ts']), ...listFiles('client/public', ['.js'])];
const VIEW_FILES = listFiles('client/views', ['.html']);

/** Keys that the code builds at runtime, so they can't be found by scanning for literals. */
const DYNAMIC_KEY_PREFIXES = ['download.js.field.'];

// A quoted string that looks like a catalog key, e.g. 'upload.js.queueQueued'.
const KEY_LITERAL = /(['"`])((?:meta|common|upload|download|server)\.[A-Za-z0-9_.]*)\1/g;
// A `t(` or `tc(` call with a literal key, with or without the `window.` prefix.
const CALL_LITERAL = /\b(?:window\.)?(t|tc)\(\s*(['"`])([^'"`]+)\2/g;
// A `{{t:key}}`, `{{tJson:key}}` or `{{h:key}}` token in an HTML template.
const HTML_TOKEN = /\{\{(?:t|tJson|h):([a-zA-Z0-9_.]+)\}\}/g;

// `upload.js` and `download.html` look like keys but name files.
const FILE_NAME = /\.(js|html|css|json|png|svg|webmanifest)$/;

function literalKeys(text: string): string[] {
  return [...text.matchAll(KEY_LITERAL)].map((m) => m[2]).filter((k) => !FILE_NAME.test(k));
}

function htmlTokenKeys(text: string): string[] {
  return [...text.matchAll(HTML_TOKEN)].map((m) => m[1]);
}

describe('detectLocale()', () => {
  const supported = ['en', 'he', 'fr', 'zh-CN'] as const;
  const app = express();
  app.get('/', (req, res) => {
    res.json({ locale: detectLocale(req, supported) });
  });

  async function negotiate(header?: string): Promise<string> {
    const req = request(app).get('/');
    if (header !== undefined) {
      req.set('Accept-Language', header);
    }
    const res = await req;
    return res.body.locale as string;
  }

  it('falls back to DEFAULT_LOCALE when header is missing or empty', async () => {
    assert.equal(await negotiate(), DEFAULT_LOCALE);
    assert.equal(await negotiate(''), DEFAULT_LOCALE);
  });

  it('matches exact tags case-insensitively and preserves canonical casing', async () => {
    assert.equal(await negotiate('zh-cn, en;q=0.8'), 'zh-CN');
    assert.equal(await negotiate('HE'), 'he');
  });

  it('falls back to primary language subtag', async () => {
    assert.equal(await negotiate('he-IL,en-US;q=0.9'), 'he');
    assert.equal(await negotiate('fr-CA'), 'fr');
  });

  it('respects user fallback when regional variant is unsupported', async () => {
    assert.equal(await negotiate('zh-TW,en;q=0.8'), 'en');
  });

  it('respects quality weights and ignores q=0', async () => {
    assert.equal(await negotiate('de;q=0.9, fr;q=0.7, he;q=0.8'), 'he');
    assert.equal(await negotiate('he;q=0, fr;q=0.5'), 'fr');
  });

  it('falls back to DEFAULT_LOCALE when no language matches', async () => {
    assert.equal(await negotiate('de-DE, es;q=0.8'), DEFAULT_LOCALE);
    assert.equal(await negotiate('*'), DEFAULT_LOCALE);
  });
});

describe('getDirection()', () => {
  it('returns rtl for RTL languages and ltr otherwise', () => {
    assert.equal(getDirection('en'), 'ltr');
    assert.equal(getDirection('en-US'), 'ltr');
    assert.equal(getDirection('he'), 'rtl');
    assert.equal(getDirection('he-IL'), 'rtl');
    assert.equal(getDirection('ar-SA'), 'rtl');
    assert.equal(getDirection('fa'), 'rtl');
  });
});

describe('runWithLocale() and currentLocale()', () => {
  it('defaults to DEFAULT_LOCALE outside a request context', () => {
    assert.equal(currentLocale(), DEFAULT_LOCALE);
  });

  it('propagates locale across async boundaries', async () => {
    const seen = await runWithLocale('he', async () => {
      await Promise.resolve();
      return currentLocale();
    });
    assert.equal(seen, 'he');
    assert.equal(currentLocale(), DEFAULT_LOCALE);
  });

  it('preserves locale across multer diskStorage uploads', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookdrop-i18n-'));
    try {
      const app = express();
      app.use((_req, _res, next) => runWithLocale('he', next));
      const seen: { filter?: string; handler?: string } = {};
      const upload = multer({
        storage: multer.diskStorage({
          destination: (_req, _file, cb) => cb(null, tmpDir),
          filename: (_req, _file, cb) => cb(null, 'test.epub'),
        }),
        fileFilter: (_req, _file, cb) => {
          seen.filter = currentLocale();
          cb(null, true);
        },
      }).single('file');
      app.post('/upload', (req, res) => {
        upload(req, res, () => {
          seen.handler = currentLocale();
          res.json(seen);
        });
      });

      const res = await request(app)
        .post('/upload')
        .attach('file', Buffer.from('hello'), 'book.epub');
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { filter: 'he', handler: 'he' });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('t()', () => {
  it('returns the English message for a known key', () => {
    assert.equal(t('common.serverUnreachable'), 'Could not reach the server. Is it running?');
  });

  it('does not HTML-escape parameters (renderHtmlTemplate escapes page text itself)', () => {
    assert.equal(t('common.removeAriaLabel', { name: '<b>&' }), 'Remove <b>&');
  });
});

describe('tc() plural messages', () => {
  it('uses the one form for 1 and the other form otherwise', () => {
    assert.equal(tc('upload.js.toastSent', 1, { device: 'Kobo' }), '1 file sent to Kobo');
    assert.equal(tc('upload.js.toastSent', 3, { device: 'Kobo' }), '3 files sent to Kobo');
  });

  it('always exposes {count} to the template', () => {
    assert.equal(tc('upload.js.timeHrAgo', 2), '2 hr ago');
  });

  it('returns the missing key for a group that is not in the catalog', () => {
    assert.equal(tc('nope.missing' as PluralGroup, 1), 'nope.missing.one');
    assert.equal(tc('nope.missing' as PluralGroup, 2), 'nope.missing.other');
  });
});

describe('formatBytes()', () => {
  it('formats megabytes and kilobytes', () => {
    assert.equal(formatBytes(100 * MB), '100 MB');
    assert.equal(formatBytes(2.5 * MB), '2.5 MB');
    assert.equal(formatBytes(1024), '1 KB');
    assert.equal(formatBytes(1500), '2 KB');
  });

  it('uses the current locale decimal separator', () => {
    assert.equal(
      runWithLocale('es', () => formatBytes(2.5 * MB)),
      '2,5 MB'
    );
  });
});

describe('renderHtmlTemplate()', () => {
  it('escapes {{t:}} text', () => {
    assert.equal(renderHtmlTemplate('<p>{{t:common.yourDevice}}</p>'), '<p>your device</p>');
  });

  it('inserts {{h:}} catalog HTML unescaped', () => {
    assert.match(
      renderHtmlTemplate('{{h:upload.dropzone.label}}'),
      /^<strong>Choose files<\/strong> or drag &amp; drop$/
    );
  });

  it('escapes text values supplied by the caller', () => {
    const out = renderHtmlTemplate('<p>X_PLACEHOLDER</p>', {
      text: { X_PLACEHOLDER: '<b>"hi" & \'bye\'</b>' },
    });
    assert.equal(out, '<p>&lt;b&gt;&quot;hi&quot; &amp; &#39;bye&#39;&lt;/b&gt;</p>');
  });

  it('inserts raw values verbatim', () => {
    assert.equal(
      renderHtmlTemplate('<script nonce="NONCE_PLACEHOLDER">', {
        raw: { NONCE_PLACEHOLDER: 'abc' },
      }),
      '<script nonce="abc">'
    );
  });

  it('is a single pass: a value containing a token is not rescanned', () => {
    const out = renderHtmlTemplate('A_PLACEHOLDER', {
      text: { A_PLACEHOLDER: '{{t:meta.title}} B_PLACEHOLDER', B_PLACEHOLDER: 'injected' },
    });
    assert.equal(out, '{{t:meta.title}} B_PLACEHOLDER');
  });

  it('leaves unknown placeholders in place', () => {
    assert.equal(renderHtmlTemplate('X_PLACEHOLDER'), 'X_PLACEHOLDER');
  });

  it('writes {{tJson:}} as a JSON string body', () => {
    const out = renderHtmlTemplate('"{{tJson:meta.title}}"');
    assert.equal(JSON.parse(out), catalog['meta.title']);
  });
});

describe('escapeHtml() and serializeJsonForHtml()', () => {
  it('escapes the five HTML metacharacters', () => {
    assert.equal(escapeHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
  });

  it('keeps JSON for a script block free of markup and line separators', () => {
    const data = { a: '</script><!--', b: 'x\u2028y', c: '&' };
    const out = serializeJsonForHtml(data);
    assert.doesNotMatch(out, /[<>&\u2028\u2029]/);
    assert.deepEqual(JSON.parse(out), data);
  });
});

describe('client bundles', () => {
  it('include only keys with the page prefixes', () => {
    const bundle = getClientBundle(UPLOAD_CLIENT_KEY_PREFIXES);
    for (const key of Object.keys(bundle)) {
      assert.ok(
        UPLOAD_CLIENT_KEY_PREFIXES.some((p) => key.startsWith(p)),
        `${key} is not an upload key`
      );
    }
    assert.ok(Object.hasOwn(bundle, 'upload.js.queueQueued'));
  });

  it('carry both plural forms the page can use', () => {
    const bundle = getClientBundle(DOWNLOAD_CLIENT_KEY_PREFIXES);
    assert.ok(Object.hasOwn(bundle, 'download.js.readyToDownload.one'));
    assert.ok(Object.hasOwn(bundle, 'download.js.readyToDownload.other'));
    assert.ok(Object.hasOwn(bundle, 'download.card.title.one'));
  });
});

describe('catalog content', () => {
  // The HTML tags a catalog message may contain. Anything else is rejected because
  // `{{h:}}` inserts the message unescaped.
  const ALLOWED_TAGS = new Set(['em', 'strong']);
  const TAG = /<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g;

  it('only uses allowed tags in messages that contain markup', () => {
    for (const [key, value] of Object.entries(catalog)) {
      for (const match of value.matchAll(TAG)) {
        assert.ok(ALLOWED_TAGS.has(match[1]), `${key} uses <${match[1]}>`);
      }
    }
  });

  it('only puts markup in messages that a view inserts with {{h:}}', () => {
    const htmlKeys = new Set(VIEW_FILES.flatMap((f) => htmlTokenKeys(readText(f))));
    for (const [key, value] of Object.entries(catalog)) {
      if (value.includes('<')) {
        assert.ok(htmlKeys.has(key) || htmlKeys.has(groupOf(key)), `${key} has markup`);
      }
    }
  });

  it('every {{t:}}, {{tJson:}} and {{h:}} token names a real key', () => {
    for (const file of VIEW_FILES) {
      for (const key of htmlTokenKeys(readText(file))) {
        assert.ok(catalogKeys.includes(key), `${file} uses unknown key ${key}`);
      }
    }
  });

  it('every literal key or t()/tc() call names a real key or group, or is a dynamic prefix', () => {
    const allowed = new Set([...catalogKeys, ...catalogGroups]);
    for (const file of [...SOURCE_FILES, ...VIEW_FILES]) {
      // src/i18n.ts lists bundle prefixes, which are not keys.
      if (file === path.join('src', 'i18n.ts')) {
        continue;
      }
      const text = readText(file);
      const keys = [...literalKeys(text), ...[...text.matchAll(CALL_LITERAL)].map((m) => m[3])];
      for (const key of keys) {
        if (allowed.has(key) || DYNAMIC_KEY_PREFIXES.includes(key)) {
          continue;
        }
        assert.fail(`${file} refers to unknown key ${key}`);
      }
    }
  });

  it('every key a client script reads is in the bundle for its page', () => {
    const pages: [string, readonly string[]][] = [
      ['client/public/upload.js', UPLOAD_CLIENT_KEY_PREFIXES],
      ['client/public/download.js', DOWNLOAD_CLIENT_KEY_PREFIXES],
    ];
    for (const [file, prefixes] of pages) {
      for (const match of readText(file).matchAll(CALL_LITERAL)) {
        const key = match[3];
        assert.ok(
          prefixes.some((p) => key.startsWith(p)),
          `${file} reads ${key}, which is not in its bundle`
        );
      }
    }
  });

  it('every catalog key is used somewhere (unused-key check)', () => {
    const referenced = new Set<string>();
    for (const file of [...SOURCE_FILES, ...VIEW_FILES]) {
      const text = readText(file);
      for (const key of literalKeys(text)) {
        referenced.add(key);
      }
      for (const key of htmlTokenKeys(text)) {
        referenced.add(key);
      }
    }
    for (const key of catalogKeys) {
      const group = groupOf(key);
      const used =
        referenced.has(key) ||
        referenced.has(group) ||
        DYNAMIC_KEY_PREFIXES.some((p) => key.startsWith(p));
      assert.ok(used, `${key} is never used`);
    }
  });
});

describe('translated catalogs', () => {
  const LOCALES_DIR = path.join(ROOT, 'src', 'locales');
  const placeholders = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort();
  const tags = (value: string) => (value.match(/<[^>]*>/g) ?? []).sort();

  for (const file of fs.readdirSync(LOCALES_DIR).filter((f) => f !== 'en.json')) {
    it(`${file} has the same keys, placeholders and markup as en.json`, () => {
      const translated: Record<string, string> = JSON.parse(
        fs.readFileSync(path.join(LOCALES_DIR, file), 'utf8')
      );
      assert.deepEqual(Object.keys(translated).sort(), [...catalogKeys].sort());
      for (const key of catalogKeys) {
        assert.ok(translated[key].trim(), `${key} is empty`);
        assert.deepEqual(placeholders(translated[key]), placeholders(catalog[key]), key);
        assert.deepEqual(tags(translated[key]), tags(catalog[key]), key);
      }
    });
  }
});

describe('template placeholders', () => {
  it('every *_PLACEHOLDER in a view is supplied as an object key by the server', () => {
    const serverSource = listFiles('src', ['.ts']).map(readText).join('\n');
    for (const file of VIEW_FILES) {
      const names = new Set(readText(file).match(/\b[A-Z][A-Z0-9_]*_PLACEHOLDER\b/g) ?? []);
      for (const name of names) {
        // Matches `NAME:` in `{ text: { NAME: ... } }` or `raw: { NAME: ... }`, not a stray mention.
        assert.match(
          serverSource,
          new RegExp(`\\b${name}\\s*:`),
          `${file} uses ${name}, which no server code sets`
        );
      }
    }
  });
});

describe('view text', () => {
  // Names and acronyms stay in English in every language. Everything else in a view must come
  // from the catalog, including punctuation that separates words.
  const KEPT_AS_IS = [
    'BookDrop',
    'Kepubify',
    'kindling',
    'pdfCropMargins',
    'EPUB',
    'MOBI',
    'AZW3',
    'PDF',
    'TXT',
    'CBZ',
    'CBR',
    'PNG',
    'JPG',
    // Separators and the key placeholder, which are symbols rather than words.
    '·',
    '–',
  ];

  // Walks the markup without HTML-stripping regexes: skips comments, tags, and script/style bodies.
  function visibleText(html: string): string {
    const lower = html.toLowerCase();
    let out = '';
    let i = 0;
    while (i < html.length) {
      if (html[i] !== '<') {
        out += html[i++];
        continue;
      }
      if (html.startsWith('<!--', i)) {
        const end = html.indexOf('-->', i + 4);
        i = end === -1 ? html.length : end + 3;
      } else {
        const gt = html.indexOf('>', i + 1);
        if (gt === -1) {
          break;
        }
        const tag = lower
          .slice(i + 1, gt)
          .trim()
          .split(/[\s/>]/)[0];
        i = gt + 1;
        if (tag === 'script' || tag === 'style') {
          const close = lower.indexOf(`</${tag}`, i);
          const closeEnd = close === -1 ? -1 : html.indexOf('>', close);
          i = closeEnd === -1 ? html.length : closeEnd + 1;
        }
      }
      out += ' ';
    }
    return out;
  }

  it('has no hardcoded words or punctuation outside the kept names', () => {
    for (const file of VIEW_FILES) {
      let text = visibleText(readText(file))
        .replace(/\{\{[^}]*\}\}/g, ' ')
        .replace(/\b[A-Z][A-Z0-9_]*_PLACEHOLDER\b/g, ' ');
      for (const name of KEPT_AS_IS) {
        text = text.split(name).join(' ');
      }
      // Decorative icons (aria-hidden emoji) are not text.
      const leftover = text
        .replace(/\p{Extended_Pictographic}/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      assert.equal(leftover, '', `${file} has text that is not from the catalog`);
    }
  });
});
