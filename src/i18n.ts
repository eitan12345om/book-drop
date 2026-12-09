import fs from 'fs';
import path from 'path';
import defaultCatalog from './locales/en.json' with { type: 'json' };

/** Where every catalog is loaded from at runtime. `pnpm build` copies it into dist/. */
export const LOCALES_DIR = path.join(import.meta.dirname, 'locales');
export const DEFAULT_LOCALE = 'en';

const RTL_LOCALES = new Set(['ar', 'fa', 'he', 'ur']);

/** Every message key, derived from the English catalog so a typo fails `tsc`. */
export type MessageKey = keyof typeof defaultCatalog;

const PLURAL_SUFFIXES = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;
type PluralSuffix = (typeof PLURAL_SUFFIXES)[number];

/** `foo.bar.one` and `foo.bar.other` are one message group, `foo.bar`. Other keys are their own group. */
type GroupOf<K> = K extends `${infer Base}.${PluralSuffix}` ? Base : K;
/** Keys accepted by `tc()`: plural groups by base name, plus any plain key. */
export type PluralGroup = GroupOf<MessageKey>;

type Messages = Readonly<Record<string, string>>;
export type Params = Record<string, string | number>;

/** Null-prototype objects, so a key such as `constructor` can never resolve to an inherited property. */
function withoutPrototype(entries: Record<string, string>): Messages {
  return Object.assign(Object.create(null) as Record<string, string>, entries);
}

function loadCatalogs(): Map<string, Messages> {
  const catalogs = new Map<string, Messages>([[DEFAULT_LOCALE, withoutPrototype(defaultCatalog)]]);
  for (const file of fs.readdirSync(LOCALES_DIR)) {
    if (!file.endsWith('.json')) {
      continue;
    }
    const locale = file.slice(0, -'.json'.length);
    if (locale === DEFAULT_LOCALE) {
      continue;
    }
    const parsed = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, file), 'utf-8')) as Record<
      string,
      string
    >;
    catalogs.set(locale, withoutPrototype(parsed));
  }
  return catalogs;
}

const catalogs = loadCatalogs();
const defaultMessages = catalogs.get(DEFAULT_LOCALE) as Messages;

export const SUPPORTED_LOCALES: readonly string[] = [...catalogs.keys()].sort();

/** Returns the locale if we have a catalog for it, otherwise the default. Never trust a raw tag. */
export function resolveLocale(locale: string | undefined): string {
  return locale !== undefined && catalogs.has(locale) ? locale : DEFAULT_LOCALE;
}

export function getLocaleDir(locale: string): 'ltr' | 'rtl' {
  const base = locale.split('-')[0].toLowerCase();
  return RTL_LOCALES.has(base) ? 'rtl' : 'ltr';
}

function lookup(locale: string, key: string): string | undefined {
  const active = catalogs.get(locale);
  if (active && Object.hasOwn(active, key)) {
    return active[key];
  }
  return Object.hasOwn(defaultMessages, key) ? defaultMessages[key] : undefined;
}

/** Replaces `{name}` tokens in one pass, so a substituted value is never scanned for tokens itself. */
function interpolate(template: string, params?: Params): string {
  if (!params) {
    return template;
  }
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match
  );
}

export function t(key: MessageKey, params?: Params, locale: string = DEFAULT_LOCALE): string {
  return interpolate(lookup(locale, key) ?? key, params);
}

const pluralRulesByLocale = new Map<string, Intl.PluralRules>();

function pluralCategory(count: number, locale: string): PluralSuffix {
  let rules = pluralRulesByLocale.get(locale);
  if (!rules) {
    rules = new Intl.PluralRules(locale);
    pluralRulesByLocale.set(locale, rules);
  }
  return rules.select(count) as PluralSuffix;
}

/**
 * Plural-aware lookup. Picks `group.<category>` for the locale's plural rule, falling back to
 * `group.other`. `{count}` is always available to the template.
 */
export function tc(
  group: PluralGroup,
  count: number,
  params?: Params,
  locale: string = DEFAULT_LOCALE
): string {
  const exact = `${group}.${pluralCategory(count, locale)}`;
  const other = `${group}.other`;
  const resolved = [exact, other].find((k) => lookup(locale, k) !== undefined) ?? group;
  return interpolate(lookup(locale, resolved) ?? resolved, { ...params, count });
}

/** Byte counts for display. Units and digits follow the locale. */
export function formatBytes(bytes: number, locale: string = DEFAULT_LOCALE): string {
  const numbers = (digits: number) =>
    new Intl.NumberFormat(locale, { maximumFractionDigits: digits });
  if (bytes >= 1024 * 1024) {
    const mb = numbers(1).format(bytes / (1024 * 1024));
    return `${mb} ${t('common.unit.mb', undefined, locale)}`;
  }
  const kb = numbers(0).format(Math.ceil(bytes / 1024));
  return `${kb} ${t('common.unit.kb', undefined, locale)}`;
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

/** Copies matching entries from `fallback` and `active`, with `active` taking precedence. */
export function buildClientBundle(
  active: Messages | undefined,
  fallback: Messages,
  prefixes: readonly string[]
): Messages {
  const bundle: Record<string, string> = {};
  const matches = (key: string) => prefixes.some((p) => key.startsWith(p));
  for (const key of Object.keys(fallback)) {
    if (matches(key)) {
      bundle[key] = fallback[key];
    }
  }
  if (active) {
    for (const key of Object.keys(active)) {
      if (matches(key)) {
        bundle[key] = active[key];
      }
    }
  }
  return bundle;
}

/** Copies the catalog entries matching `prefixes` for the client, with fallback to the default locale. */
export function getClientBundle(locale: string, prefixes: readonly string[]): Messages {
  return buildClientBundle(catalogs.get(locale), defaultMessages, prefixes);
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
export function renderHtmlTemplate(
  raw: string,
  locale: string = DEFAULT_LOCALE,
  values: TemplateValues = {}
): string {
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
    const message = t(key as MessageKey, undefined, locale);
    if (kind === 'tJson') {
      return serializeJsonForHtml(message).slice(1, -1);
    }
    return kind === 'h' ? message : escapeHtml(message);
  });
}
