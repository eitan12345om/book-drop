import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import {
  DEFAULT_LOCALE,
  DOWNLOAD_CLIENT_KEY_PREFIXES,
  LOCALES_DIR,
  SUPPORTED_LOCALES,
  UPLOAD_CLIENT_KEY_PREFIXES,
  buildClientBundle,
  escapeHtml,
  formatBytes,
  getClientBundle,
  getLocaleDir,
  renderHtmlTemplate,
  resolveLocale,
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

const PLURAL_SUFFIX = /\.(zero|one|two|few|many|other)$/;
/** `foo.bar.one` and `foo.bar.other` are one message group, `foo.bar`. */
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

describe('t()', () => {
  it('returns the English message for a known key', () => {
    assert.equal(t('common.serverUnreachable'), 'Could not reach the server. Is it running?');
  });

  it('interpolates {name} parameters', () => {
    assert.equal(t('common.removeAriaLabel', { name: 'book.epub' }), 'Remove book.epub');
  });

  it('leaves placeholders without a value in place', () => {
    assert.equal(t('common.removeAriaLabel'), 'Remove {name}');
  });

  it('returns the key itself for an unknown key', () => {
    assert.equal(t('nope.missing' as MessageKey), 'nope.missing');
  });

  it('never resolves inherited Object.prototype names', () => {
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      assert.equal(t(key as MessageKey), key, `${key} must not resolve to a prototype member`);
    }
  });

  it('does not rescan substituted values for placeholders', () => {
    // The translation "“{name}”: {message}" receives name = "{message}"; the second
    // {message} must stay literal, not be replaced by the message value.
    assert.equal(
      t('upload.js.namedFailure', { name: '{message}', message: 'boom' }),
      '“{message}”: boom'
    );
  });

  it('falls back to the default locale for an unknown locale', () => {
    assert.equal(t('common.yourDevice', undefined, 'xx'), 'your device');
  });
});

describe('locale handling', () => {
  it('resolveLocale accepts only catalogs we ship', () => {
    assert.equal(resolveLocale('en'), 'en');
    assert.equal(resolveLocale('xx'), DEFAULT_LOCALE);
    assert.equal(resolveLocale(undefined), DEFAULT_LOCALE);
  });

  it('resolveLocale never accepts prototype names', () => {
    for (const name of ['__proto__', 'constructor', 'toString']) {
      assert.equal(resolveLocale(name), DEFAULT_LOCALE, name);
    }
  });

  it('getLocaleDir returns rtl for right-to-left languages', () => {
    assert.equal(getLocaleDir('en'), 'ltr');
    assert.equal(getLocaleDir('ar-EG'), 'rtl');
    assert.equal(getLocaleDir('he'), 'rtl');
  });

  it('SUPPORTED_LOCALES lists the catalogs on disk', () => {
    const onDisk = fs
      .readdirSync(LOCALES_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -'.json'.length))
      .sort();
    assert.deepEqual([...SUPPORTED_LOCALES].sort(), onDisk);
  });

  it('every catalog has the same messages as English, plural groups by base name', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const messages: Record<string, string> = JSON.parse(
        fs.readFileSync(path.join(LOCALES_DIR, `${locale}.json`), 'utf8')
      );
      const groups = new Set(Object.keys(messages).map(groupOf));
      for (const group of catalogGroups) {
        assert.ok(groups.has(group), `${locale} is missing ${group}`);
      }
      for (const key of Object.keys(messages)) {
        assert.ok(catalogGroups.has(groupOf(key)), `${locale} has ${key}, which English does not`);
      }
      for (const key of catalogKeys) {
        if (PLURAL_SUFFIX.test(key) && key.endsWith('.other')) {
          assert.ok(
            Object.hasOwn(messages, key),
            `${locale} is missing the .other form of ${groupOf(key)}`
          );
        }
      }
    }
  });
});

describe('tc() plural groups', () => {
  it('uses the one form for 1 and the other form otherwise (English)', () => {
    assert.equal(tc('upload.js.toastSent', 1, { device: 'Kobo' }), '1 file sent to Kobo');
    assert.equal(tc('upload.js.toastSent', 3, { device: 'Kobo' }), '3 files sent to Kobo');
  });

  it('always exposes {count} to the template', () => {
    assert.equal(tc('upload.js.timeHrAgo', 2), '2 hr ago');
  });

  it('falls back to the other form for a rule the catalog does not spell out', () => {
    // Russian has few/many forms; the catalogs only spell out one/other, so these must
    // resolve to .other rather than to a missing key.
    assert.equal(tc('upload.js.toastSent', 2, { device: 'X' }, 'ru'), '2 files sent to X');
    assert.equal(tc('upload.js.toastSent', 5, { device: 'X' }, 'ru'), '5 files sent to X');
  });

  it('returns the group name for a key that is not a plural group', () => {
    assert.equal(tc('nope.missing' as PluralGroup, 1), 'nope.missing');
  });

  it('does not resolve prototype names as groups', () => {
    assert.equal(tc('constructor' as PluralGroup, 1), 'constructor');
  });
});

describe('formatBytes()', () => {
  it('formats megabytes and kilobytes in English', () => {
    assert.equal(formatBytes(100 * MB), '100 MB');
    assert.equal(formatBytes(2.5 * MB), '2.5 MB');
    assert.equal(formatBytes(1024), '1 KB');
    assert.equal(formatBytes(1500), '2 KB');
  });

  it('uses the locale decimal separator', () => {
    assert.equal(formatBytes(2.5 * MB, 'de'), '2,5 MB');
  });
});

describe('renderHtmlTemplate()', () => {
  it('escapes {{t:}} text', () => {
    assert.equal(renderHtmlTemplate('<p>{{t:common.yourDevice}}</p>'), '<p>your device</p>');
  });

  it('does not render a {{t:}} key as HTML', () => {
    assert.equal(renderHtmlTemplate('{{t:constructor}}'), 'constructor');
  });

  it('inserts {{h:}} catalog HTML unescaped', () => {
    assert.match(
      renderHtmlTemplate('{{h:upload.dropzone.label}}'),
      /^<strong>Choose files<\/strong> or drag &amp; drop$/
    );
  });

  it('escapes text values supplied by the caller', () => {
    const out = renderHtmlTemplate('<p>X_PLACEHOLDER</p>', 'en', {
      text: { X_PLACEHOLDER: '<b>"hi" & \'bye\'</b>' },
    });
    assert.equal(out, '<p>&lt;b&gt;&quot;hi&quot; &amp; &#39;bye&#39;&lt;/b&gt;</p>');
  });

  it('inserts raw values verbatim', () => {
    assert.equal(
      renderHtmlTemplate('<script nonce="NONCE_PLACEHOLDER">', 'en', {
        raw: { NONCE_PLACEHOLDER: 'abc' },
      }),
      '<script nonce="abc">'
    );
  });

  it('is a single pass: a value containing a token is not rescanned', () => {
    const out = renderHtmlTemplate('A_PLACEHOLDER', 'en', {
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
    const bundle = getClientBundle('en', UPLOAD_CLIENT_KEY_PREFIXES);
    for (const key of Object.keys(bundle)) {
      assert.ok(
        UPLOAD_CLIENT_KEY_PREFIXES.some((p) => key.startsWith(p)),
        `${key} is not an upload key`
      );
    }
    assert.ok(Object.hasOwn(bundle, 'upload.js.queueQueued'));
  });

  it('carry every plural form the page can use', () => {
    const bundle = getClientBundle('en', DOWNLOAD_CLIENT_KEY_PREFIXES);
    assert.ok(Object.hasOwn(bundle, 'download.js.readyToDownload.one'));
    assert.ok(Object.hasOwn(bundle, 'download.js.readyToDownload.other'));
    assert.ok(Object.hasOwn(bundle, 'download.card.title.one'));
  });

  it('include plural forms from the active catalog that are absent from English', () => {
    const active = {
      'upload.js.toastSent.one': '{count} файл отправлен на {device}',
      'upload.js.toastSent.few': '{count} файла отправлены на {device}',
      'upload.js.toastSent.many': '{count} файлов отправлены на {device}',
      'upload.js.toastSent.other': '{count} файлов отправлены на {device}',
      'server.error.internal': 'should be excluded by prefix',
    };
    const bundle = buildClientBundle(active, catalog, UPLOAD_CLIENT_KEY_PREFIXES);
    assert.equal(bundle['upload.js.toastSent.few'], active['upload.js.toastSent.few']);
    assert.equal(bundle['upload.js.toastSent.many'], active['upload.js.toastSent.many']);
    assert.equal(bundle['upload.js.toastSent.one'], active['upload.js.toastSent.one']);
    assert.equal(bundle['upload.js.queueQueued'], catalog['upload.js.queueQueued']);
    assert.equal(Object.hasOwn(bundle, 'server.error.internal'), false);
  });
});

describe('catalog content', () => {
  // The HTML tags a catalog message may contain. Anything else is rejected because
  // `{{h:}}` inserts the message unescaped.
  const ALLOWED_TAGS = new Set(['em', 'strong']);
  const TAG = /<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g;

  it('only uses allowed tags in messages that contain markup', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const messages: Record<string, string> = JSON.parse(
        fs.readFileSync(path.join(LOCALES_DIR, `${locale}.json`), 'utf8')
      );
      for (const [key, value] of Object.entries(messages)) {
        for (const match of value.matchAll(TAG)) {
          assert.ok(ALLOWED_TAGS.has(match[1]), `${locale}:${key} uses <${match[1]}>`);
        }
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

  it('every literal key in code names a real key or group, or is a dynamic prefix', () => {
    const allowed = new Set([...catalogKeys, ...catalogGroups]);
    for (const file of [...SOURCE_FILES, ...VIEW_FILES]) {
      for (const key of literalKeys(readText(file))) {
        if (allowed.has(key)) {
          continue;
        }
        // Bare prefixes are only allowed where the bundle prefixes are declared.
        if (file === path.join('src', 'i18n.ts')) {
          continue;
        }
        assert.ok(DYNAMIC_KEY_PREFIXES.includes(key), `${file} refers to unknown key ${key}`);
      }
    }
  });

  it('every t()/tc() call with a literal key names a real key or group', () => {
    const allowed = new Set([...catalogKeys, ...catalogGroups]);
    for (const file of SOURCE_FILES) {
      if (file === path.join('src', 'i18n.ts')) {
        continue;
      }
      for (const match of readText(file).matchAll(CALL_LITERAL)) {
        assert.ok(allowed.has(match[3]), `${file} calls t/tc with unknown key ${match[3]}`);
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

describe('template placeholders', () => {
  it('every *_PLACEHOLDER in a view is supplied by the server', () => {
    const serverSource = [
      ...listFiles('src', ['.ts']).filter((f) => !f.startsWith(path.join('src', 'locales'))),
    ]
      .map(readText)
      .join('\n');
    for (const file of VIEW_FILES) {
      const names = new Set(readText(file).match(/\b[A-Z][A-Z0-9_]*_PLACEHOLDER\b/g) ?? []);
      for (const name of names) {
        assert.ok(serverSource.includes(name), `${file} uses ${name}, which no server code sets`);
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
