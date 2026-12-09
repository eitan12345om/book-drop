import defaultCatalog from './locales/en.json' with { type: 'json' };

/** Every message key, derived from the English catalog so a typo fails `tsc`. */
export type MessageKey = keyof typeof defaultCatalog;

/** `foo.bar.one` and `foo.bar.other` are one plural message, passed to `tc()` as `foo.bar`. */
type GroupOf<K> = K extends `${infer Base}.one` ? Base : never;
export type PluralGroup = GroupOf<MessageKey>;

type Messages = Readonly<Record<string, string>>;
export type Params = Record<string, string | number>;

// Null-prototype copy, so a key such as `constructor` can never resolve to an inherited property.
const messages: Messages = Object.assign(
  Object.create(null) as Record<string, string>,
  defaultCatalog
);

/** Replaces `{name}` tokens in one pass, so a substituted value is never scanned for tokens itself. */
function interpolate(template: string, params?: Params): string {
  if (!params) {
    return template;
  }
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match
  );
}

export function t(key: MessageKey, params?: Params): string {
  return interpolate(Object.hasOwn(messages, key) ? messages[key] : key, params);
}

/**
 * Plural message: `group.one` when `count` is 1, otherwise `group.other`. English needs only
 * these two forms. `{count}` is always available to the template.
 */
export function tc(group: PluralGroup, count: number, params?: Params): string {
  const key = count === 1 ? `${group}.one` : `${group}.other`;
  return t(key as MessageKey, { ...params, count });
}

/** Byte counts for display, e.g. "100 MB", "2.5 MB", "1 KB". */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${+(bytes / (1024 * 1024)).toFixed(1)} ${t('common.unit.mb')}`;
  }
  return `${Math.ceil(bytes / 1024)} ${t('common.unit.kb')}`;
}

/** Keys the upload page's client scripts read through `window.t` / `window.tc`. */
export const UPLOAD_CLIENT_KEY_PREFIXES = [
  'common.theme.',
  'common.unit.',
  'common.removeAriaLabel',
  'common.yourDevice',
  'common.serverUnreachable',
  'common.fileTooLarge',
  'common.invalidEpub',
  'upload.js.',
  'upload.options.',
] as const;

/** Keys the download page's client scripts read through `window.t` / `window.tc`. */
export const DOWNLOAD_CLIENT_KEY_PREFIXES = [
  'common.theme.',
  'common.removeAriaLabel',
  'common.serverUnreachable',
  'download.js.',
  'download.card.title',
  'download.key.generating',
] as const;

/** Copies the catalog entries whose keys start with one of `prefixes`, for the client. */
export function getClientBundle(prefixes: readonly string[]): Messages {
  const bundle: Record<string, string> = {};
  for (const key of Object.keys(messages)) {
    if (prefixes.some((p) => key.startsWith(p))) {
      bundle[key] = messages[key];
    }
  }
  return bundle;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Serializes data for a `<script type="application/json">` block, where `</script>` must not appear. */
export function serializeJsonForHtml(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export interface TemplateValues {
  /** Inserted as text. Escaped before it reaches the page. */
  text?: Record<string, string>;
  /** Inserted verbatim. The caller guarantees the value is safe where it lands (nonce, JSON). */
  raw?: Record<string, string>;
}

// `{{t:key}}` escaped text, `{{tJson:key}}` a JSON string body, `{{h:key}}` trusted catalog HTML
// (catalogs ship with the code; only `<em>` and `<strong>` are allowed, see the tests),
// and `FOO_PLACEHOLDER` for a value supplied by the caller.
const TEMPLATE_TOKEN = /\{\{(t|tJson|h):([a-zA-Z0-9_.]+)\}\}|\b([A-Z][A-Z0-9_]*_PLACEHOLDER)\b/g;

/**
 * Fills a page template in a single pass. Substituted values are never rescanned, so a
 * translation that contains a token-like string cannot inject another value.
 */
export function renderHtmlTemplate(raw: string, values: TemplateValues = {}): string {
  const text = values.text ?? {};
  const verbatim = values.raw ?? {};
  return raw.replace(TEMPLATE_TOKEN, (match, kind?: string, key?: string, placeholder?: string) => {
    if (placeholder !== undefined) {
      if (Object.hasOwn(verbatim, placeholder)) {
        return verbatim[placeholder];
      }
      if (Object.hasOwn(text, placeholder)) {
        return escapeHtml(text[placeholder]);
      }
      return match;
    }
    const message = t(key as MessageKey);
    if (kind === 'tJson') {
      return serializeJsonForHtml(message).slice(1, -1);
    }
    return kind === 'h' ? message : escapeHtml(message);
  });
}
