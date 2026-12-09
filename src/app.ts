import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import express from 'express';
import compression from 'compression';
import helmet from 'helmet';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { BOOKDROP_VERSION, DISABLE_HSTS, MAX_FILE_SIZE } from './config.js';
import { logger } from './logger.js';
import type { KeyInfo } from './types.js';
import { isEreaderAgent, extractSharedUrl, newErrorRef } from './utils.js';
import { localeFor, serveHtml, makeNotifySSE } from './middleware.js';
import {
  DOWNLOAD_CLIENT_KEY_PREFIXES,
  UPLOAD_CLIENT_KEY_PREFIXES,
  formatBytes,
  getClientBundle,
  serializeJsonForHtml,
  t,
} from './i18n.js';
import { makeKeysRouter } from './routes/keys.js';
import { makeUploadRouter } from './routes/upload.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp(options?: { staticDir?: string; viewsDir?: string }) {
  const STATIC_DIR = options?.staticDir ?? path.join(__dirname, '../client/public');
  const VIEWS_DIR = options?.viewsDir ?? path.join(__dirname, '../client/views');
  const keys = new Map<string, KeyInfo>();
  const sseClients = new Map<string, express.Response>();
  const app = express();

  const nonceMap = new WeakMap<IncomingMessage, string>();
  const nonceFor = (req: IncomingMessage): string => nonceMap.get(req) ?? '';
  const notifySSE = makeNotifySSE(sseClients);

  // The download page is also served to e-readers at /receive, so both routes share this.
  const downloadPage = (req: express.Request, ereaderClass: string) => ({
    locale: localeFor(req),
    nonce: nonceFor(req),
    text: { EREADER_CLASS_PLACEHOLDER: ereaderClass, VERSION_PLACEHOLDER: BOOKDROP_VERSION },
    raw: {
      I18N_BUNDLE_PLACEHOLDER: serializeJsonForHtml(
        getClientBundle(localeFor(req), DOWNLOAD_CLIENT_KEY_PREFIXES)
      ),
    },
  });

  app.use(
    compression({
      filter: (req, res) => {
        if (req.path.startsWith('/events/')) {
          return false;
        }
        return compression.filter(req, res);
      },
    })
  );
  app.use((req, _res, next) => {
    nonceMap.set(req, crypto.randomBytes(16).toString('base64'));
    next();
  });
  app.use((_req, res, next) => {
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()'
    );
    next();
  });
  app.use(
    helmet({
      hsts: DISABLE_HSTS ? false : { maxAge: 31536000, includeSubDomains: true },
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", (req) => `'nonce-${nonceMap.get(req) ?? ''}'`],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'"],
          fontSrc: ["'self'"],
          workerSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests: DISABLE_HSTS ? null : [],
        },
      },
    })
  );
  app.set('trust proxy', 1);

  app.get('/health', (_req, res) => {
    logger.debug('health check');
    res.json({ status: 'ok', version: BOOKDROP_VERSION });
  });

  app.use((req, res, next) => {
    if (!DISABLE_HSTS && !req.secure) {
      res
        .status(400)
        .type('text')
        .send(t('server.error.hstsRequired', undefined, localeFor(req)));

      return;
    }

    next();
  });

  app.use(express.static(STATIC_DIR));

  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      logger.info(
        {
          method: req.method,
          url: req.url,
          status: res.statusCode,
          ms: Date.now() - start,
          ua: req.get('user-agent'),
        },
        '%s %s %d',
        req.method,
        req.url,
        res.statusCode
      );
    });
    next();
  });

  app.use(makeKeysRouter(keys, sseClients, notifySSE));
  app.use(makeUploadRouter(keys, notifySSE));

  // Fallback for Web Share Target when the service worker isn't controlling the page yet;
  // shared files can't be recovered here (no session), only links. On a parse error,
  // req.body may hold fields parsed before it, so it is ignored.
  const parseShare = multer({ limits: { fieldSize: 64 * 1024 } }).none();
  app.post('/share', (req, res) => {
    parseShare(req, res, (err?: unknown) => {
      const url = err
        ? null
        : extractSharedUrl((req.body ?? {}) as { url?: unknown; text?: unknown });
      res.redirect(303, url ? `/?shared_url=${encodeURIComponent(url)}` : '/');
    });
  });
  app.get('/receive', (req, res, next) => {
    const ereaderClass = isEreaderAgent(req.get('user-agent') ?? '') ? 'ereader' : '';
    void serveHtml(VIEWS_DIR, 'download.html', res, next, downloadPage(req, ereaderClass));
  });
  app.get('/', (req, res, next) => {
    const isEreader = isEreaderAgent(req.get('user-agent') ?? '');
    if (isEreader) {
      void serveHtml(VIEWS_DIR, 'download.html', res, next, downloadPage(req, 'ereader'));
      return;
    }
    const locale = localeFor(req);
    void serveHtml(VIEWS_DIR, 'upload.html', res, next, {
      locale,
      nonce: nonceFor(req),
      text: {
        MAX_FILE_SIZE_PLACEHOLDER: String(MAX_FILE_SIZE),
        MAX_FILE_SIZE_LIMIT_TEXT_PLACEHOLDER: t(
          'upload.dropzone.limit',
          { limit: formatBytes(MAX_FILE_SIZE, locale) },
          locale
        ),
        VERSION_PLACEHOLDER: BOOKDROP_VERSION,
      },
      raw: {
        I18N_BUNDLE_PLACEHOLDER: serializeJsonForHtml(
          getClientBundle(locale, UPLOAD_CLIENT_KEY_PREFIXES)
        ),
      },
    });
  });

  app.use((req: express.Request, res: express.Response) => {
    res.status(404).json({ error: t('server.error.notFound', undefined, localeFor(req)) });
  });

  app.use(
    (err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (err instanceof URIError) {
        res.status(400).json({ error: t('server.error.badRequest', undefined, localeFor(req)) });
        return;
      }
      const ref = newErrorRef();
      logger.error({ err, ref }, 'Unhandled error');
      if (!res.headersSent) {
        res.status(500).json({ error: t('server.error.internal', undefined, localeFor(req)), ref });
      }
    }
  );

  return { app, keys };
}
