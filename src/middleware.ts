import fsp from 'fs/promises';
import path from 'path';
import type express from 'express';
import rateLimit from 'express-rate-limit';
import { isValidKey, clientNetwork } from './utils.js';
import { logger } from './logger.js';
import type { KeyInfo } from './types.js';
import { RATE_LIMIT_WINDOW_MS } from './config.js';
import {
  DEFAULT_LOCALE,
  getLocaleDir,
  renderHtmlTemplate,
  resolveLocale,
  t,
  type TemplateValues,
} from './i18n.js';

/**
 * The locale a request is answered in. Phase 2 negotiates it from the request (cookie, then
 * Accept-Language); until then every request gets the default. Every request-time message
 * goes through here, so that change needs no further edits in the handlers.
 */
export function localeFor(_req: express.Request): string {
  return DEFAULT_LOCALE;
}

export function makeLimiter(
  max: number,
  extras?: Partial<Parameters<typeof rateLimit>[0]>
): ReturnType<typeof rateLimit> {
  return rateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => clientNetwork(req),
    message: (req: express.Request) => t('server.error.tooManyRequests', undefined, localeFor(req)),
    ...extras,
  });
}

export interface ServeHtmlOptions extends TemplateValues {
  locale: string;
  nonce: string;
}

export async function serveHtml(
  viewsDir: string,
  file: string,
  res: express.Response,
  next: express.NextFunction,
  options: ServeHtmlOptions
): Promise<void> {
  try {
    const template = await fsp.readFile(path.join(viewsDir, file), 'utf-8');
    if (!template.includes('NONCE_PLACEHOLDER')) {
      logger.warn({ file }, 'serveHtml: no NONCE_PLACEHOLDER found — nonce not injected');
    }
    const locale = resolveLocale(options.locale);
    const content = renderHtmlTemplate(template, locale, {
      text: { LANG_PLACEHOLDER: locale, ...options.text },
      raw: {
        NONCE_PLACEHOLDER: options.nonce,
        DIR_PLACEHOLDER: getLocaleDir(locale),
        ...options.raw,
      },
    });
    res.set('Cache-Control', 'no-store');
    res.type('html').send(content);
  } catch (err) {
    next(err);
  }
}

// CSRF protection: cross-origin forms can't set this header.
export const requireXhr: express.RequestHandler = (req, res, next) => {
  if (req.headers['x-requested-with'] !== 'XMLHttpRequest') {
    res.status(403).json({ error: t('server.error.forbidden', undefined, localeFor(req)) });
    return;
  }
  next();
};

export function makeNotifySSE(sseClients: Map<string, express.Response>) {
  return function notifySSE(key: string, info: KeyInfo): void {
    const sse = sseClients.get(key);
    if (!sse) {
      logger.warn({ key }, 'notifySSE: no SSE client registered');
      return;
    }
    const payload = {
      alive: info.alive,
      files: info.files.map((f) => ({ name: f.name, metadataDiff: f.metadataDiff })),
      urls: info.urls,
    };
    sse.write(`data: ${JSON.stringify(payload)}\n\n`);
    (sse as unknown as { flush?: () => void }).flush?.();
  };
}

export function makeRequireKey(keys: Map<string, KeyInfo>): express.RequestHandler {
  return function requireKey(req, res, next) {
    const key = (req.params.key as string | undefined)?.toUpperCase() ?? '';
    if (!isValidKey(key)) {
      res
        .status(400)
        .json({ error: t('server.error.invalidKeyFormat', undefined, localeFor(req)) });
      return;
    }
    const info = keys.get(key);
    if (!info) {
      res.status(404).json({ error: t('server.error.unknownKey', undefined, localeFor(req)) });
      return;
    }
    res.locals.key = key;
    res.locals.keyInfo = info;
    next();
  };
}

export function makeRequireMatchingAgent(keys: Map<string, KeyInfo>): express.RequestHandler {
  return function requireMatchingAgent(req, res, next) {
    const key = (req.params.key as string | undefined)?.toUpperCase() ?? '';
    if (!isValidKey(key)) {
      res
        .status(400)
        .json({ error: t('server.error.invalidKeyFormat', undefined, localeFor(req)) });
      return;
    }
    const info = keys.get(key);
    if (!info) {
      res.status(404).json({ error: t('server.error.unknownKey', undefined, localeFor(req)) });
      return;
    }
    const ua = req.headers['user-agent'] ?? '';
    if (info.agent !== ua) {
      logger.warn({ key, expected: info.agent, got: ua }, 'UA mismatch');
      res.status(404).json({ error: t('server.error.unknownKey', undefined, localeFor(req)) });
      return;
    }
    res.locals.key = key;
    res.locals.keyInfo = info;
    next();
  };
}
