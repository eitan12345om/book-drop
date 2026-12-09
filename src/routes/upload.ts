import path from 'path';
import fs from 'fs';
import express from 'express';
import multer from 'multer';
import sanitize from 'sanitize-filename';
import { fileTypeFromFile } from 'file-type';
import {
  expireKey,
  addDiskUsage,
  getEffectiveDiskUsage,
  reservePendingDisk,
  releasePendingDisk,
} from '../keyStore.js';
import {
  ConversionError,
  convertWithKindlegen,
  convertWithKindling,
  convertWithKepubify,
  convertWithPdfCropMargins,
  KINDLING_MAX_UNPACKED_BYTES,
} from '../converter.js';
import {
  KINDLE_CONVERTER,
  MAX_FILE_SIZE,
  MAX_DISK_BYTES,
  MAX_FILES_PER_KEY,
  MAX_URLS_PER_KEY,
  UPLOAD_DIR,
  UPLOAD_RATE_LIMIT_MAX,
} from '../config.js';
import { logger } from '../logger.js';
import type { KeyInfo, MetadataDiff } from '../types.js';
import {
  isValidKey,
  isValidUrl,
  deleteFile,
  clientIp,
  doTransliterate,
  updateEpubMetadata,
  hasZipEndRecord,
  firstMissingZipEntry,
  readZipEntries,
  invalidEpubMessage,
  detectEreader,
  newErrorRef,
  TYPE_EPUB,
  ALLOWED_TYPES,
  ALLOWED_EXTENSIONS,
} from '../utils.js';
import type { Ereader } from '../utils.js';
import { localeFor, makeLimiter, requireXhr } from '../middleware.js';
import { formatBytes, t, tc } from '../i18n.js';

/** A file the upload filter turned away. Its message is already translated, so it is safe to show. */
class UploadRejectedError extends Error {}

function fileTooLargeMessage(locale: string): string {
  return t('common.fileTooLarge', { limit: formatBytes(MAX_FILE_SIZE, locale) }, locale);
}

async function detectMimetype(
  filePath: string,
  declared: string
): Promise<{ mimetype: string; detectedMime: string | undefined }> {
  const detected = await fileTypeFromFile(filePath);
  let mimetype = declared;
  if (mimetype === 'application/octet-stream' && detected) {
    mimetype = detected.mime;
  }
  if (mimetype === 'application/epub') {
    mimetype = TYPE_EPUB;
  }
  return { mimetype, detectedMime: detected?.mime };
}

export function sanitiseFilename(
  originalname: string,
  options: { transliterate: boolean; isKindle: boolean }
): string {
  let filename = originalname;
  if (options.transliterate) {
    filename = sanitize(doTransliterate(filename));
  }
  // Kindle only supports a limited ASCII character set in filenames
  if (options.isKindle) {
    filename = filename.replace(/[^.\w\-"'()]/g, '_');
  }
  return filename;
}

function predictConvertedFilename(sanitised: string, converter: EpubConversion | null): string {
  if (converter === 'Kindle') {
    return sanitised.replace(/\.kepub\.epub$/i, '.epub').replace(/\.epub$/i, '.mobi');
  }
  if (converter === 'Kobo') {
    return sanitised.replace(/\.kepub\.epub$/i, '.epub').replace(/\.epub$/i, '.kepub.epub');
  }
  return sanitised;
}

function uniqueFilename(name: string, existingNames: string[]): string {
  if (!existingNames.includes(name)) {
    return name;
  }
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let n = 2;
  let candidate: string;
  do {
    candidate = `${base} (${n++})${ext}`;
  } while (existingNames.includes(candidate));
  return candidate;
}

type ConversionOptions = { kindlegen: boolean; kepubify: boolean; pdfcropmargins: boolean };

type EpubConversion = 'Kindle' | 'Kobo';

function epubConverter(
  mimetype: string,
  device: Ereader | null,
  options: ConversionOptions
): EpubConversion | null {
  if (mimetype !== TYPE_EPUB) {
    return null;
  }
  if (device === 'Kindle' && options.kindlegen) {
    return 'Kindle';
  }
  if (device === 'Kobo' && options.kepubify) {
    return 'Kobo';
  }
  return null;
}

// kepubify v5 streams the book, so only kindling needs a cap on the number of entries.
const MAX_KINDLE_ENTRIES = 10_000;
const MAX_CONVERT_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

async function fitsConversionLimits(
  filePath: string,
  conversion: EpubConversion
): Promise<boolean> {
  let entries;
  try {
    entries = await readZipEntries(filePath);
  } catch {
    return false;
  }
  const declared = entries.reduce((sum, e) => sum + e.uncompressedSize, 0);
  if (conversion === 'Kobo') {
    return declared <= MAX_CONVERT_UNCOMPRESSED_BYTES;
  }
  return entries.length <= MAX_KINDLE_ENTRIES && declared <= KINDLING_MAX_UNPACKED_BYTES;
}

async function runConversion(
  filePath: string,
  filename: string,
  mimetype: string,
  converter: EpubConversion | null,
  options: ConversionOptions,
  key: string,
  locale: string
): Promise<{ convertedPath: string; conversionTool: string | null; filename: string }> {
  if (converter === 'Kindle') {
    const useKindlegen = KINDLE_CONVERTER === 'kindlegen';
    const conversionTool = useKindlegen ? 'KindleGen' : 'Kindling';
    const newFilename = filename.replace(/\.kepub\.epub$/i, '.epub').replace(/\.epub$/i, '.mobi');
    logger.info({ key, tool: conversionTool, mimetype }, 'Conversion started');
    const convertedPath = await (useKindlegen ? convertWithKindlegen : convertWithKindling)(
      filePath,
      locale
    );
    logger.info({ key, tool: conversionTool }, 'Conversion succeeded');
    return { convertedPath, conversionTool, filename: newFilename };
  }
  if (converter === 'Kobo') {
    const conversionTool = 'Kepubify';
    const newFilename = filename
      .replace(/\.kepub\.epub$/i, '.epub')
      .replace(/\.epub$/i, '.kepub.epub');
    logger.info({ key, tool: conversionTool, mimetype }, 'Conversion started');
    const convertedPath = await convertWithKepubify(filePath, locale);
    logger.info({ key, tool: conversionTool }, 'Conversion succeeded');
    return { convertedPath, conversionTool, filename: newFilename };
  }
  if (mimetype === 'application/pdf' && options.pdfcropmargins) {
    const conversionTool = 'pdfCropMargins';
    logger.info({ key, tool: conversionTool, mimetype }, 'Conversion started');
    const convertedPath = await convertWithPdfCropMargins(filePath, locale);
    logger.info({ key, tool: conversionTool }, 'Conversion succeeded');
    return { convertedPath, conversionTool, filename };
  }
  return { convertedPath: filePath, conversionTool: null, filename };
}

export function makeUploadRouter(
  keys: Map<string, KeyInfo>,
  notifySSE: (key: string, info: KeyInfo) => void
): express.Router {
  const router = express.Router();

  const uploadLimiter = makeLimiter(UPLOAD_RATE_LIMIT_MAX, {
    message: (req: express.Request) => ({
      error: t('server.error.tooManyUploads', undefined, localeFor(req)),
    }),
  });

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
      cb(null, `file-${suffix}${path.extname(file.originalname).toLowerCase()}`);
    },
  });

  const fileFilter: multer.Options['fileFilter'] = (req, file, cb) => {
    const locale = localeFor(req);
    file.originalname = sanitize(Buffer.from(file.originalname, 'latin1').toString('utf8'));
    const key = ((req.body?.key as string) ?? '').toUpperCase();
    if (!isValidKey(key)) {
      cb(new UploadRejectedError(t('server.error.invalidKeyFormat', undefined, locale)));
      return;
    }
    if (!keys.has(key)) {
      cb(new UploadRejectedError(t('server.error.unknownKeyWithValue', { key }, locale)));
      return;
    }
    const ext = path.extname(file.originalname.toLowerCase()).substring(1);
    if (
      (!ALLOWED_TYPES.has(file.mimetype) && file.mimetype !== 'application/octet-stream') ||
      !ALLOWED_EXTENSIONS.has(ext)
    ) {
      cb(
        new UploadRejectedError(
          t('server.error.invalidFileType', { mimetype: file.mimetype, ext }, locale)
        )
      );
      return;
    }
    cb(null, true);
  };

  const upload = multer({
    storage,
    limits: { fileSize: MAX_FILE_SIZE, files: 1, fieldSize: 4096, fields: 10 },
    fileFilter,
  });

  router.post('/upload', requireXhr, uploadLimiter, (req, res) => {
    upload.single('file')(req, res, async (err) => {
      const locale = localeFor(req);
      if (err) {
        // LIMIT_FILE_SIZE leaves a partial file on disk.
        if (req.file) {
          deleteFile(req.file.path);
        }
        logger.warn({ err }, 'Upload rejected');
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ error: fileTooLargeMessage(locale) });
        } else if (err instanceof UploadRejectedError) {
          res.status(400).json({ error: err.message });
        } else if (err instanceof multer.MulterError) {
          res.status(400).json({ error: t('server.error.badUpload', undefined, locale) });
        } else {
          // Anything else comes from the disk; its raw message can name server paths.
          const ref = newErrorRef();
          logger.error({ err, ref }, 'Upload failed while receiving file');
          res.status(500).json({ error: t('server.error.internal', undefined, locale), ref });
        }
        return;
      }

      const key = ((req.body?.key as string) ?? '').toUpperCase();
      if (!isValidKey(key)) {
        res.status(400).json({ error: t('server.error.invalidKeyFormat', undefined, locale) });
        if (req.file) {
          deleteFile(req.file.path);
        }
        return;
      }
      if (!keys.has(key)) {
        res.status(400).json({ error: t('server.error.unknownKeyWithValue', { key }, locale) });
        if (req.file) {
          deleteFile(req.file.path);
        }
        return;
      }

      const info = keys.get(key)!;
      expireKey(key, keys);

      let submittedUrl: string | null = null;
      const rawUrl = ((req.body?.url as string) ?? '').trim();
      if (rawUrl) {
        if (rawUrl.length > 2048) {
          res.status(400).json({ error: t('server.error.urlTooLong', undefined, locale) });
          if (req.file) {
            deleteFile(req.file.path);
          }
          return;
        }
        if (!isValidUrl(rawUrl)) {
          res.status(400).json({ error: t('server.error.invalidUrl', undefined, locale) });
          if (req.file) {
            deleteFile(req.file.path);
          }
          return;
        }
        if (info.urls.length >= MAX_URLS_PER_KEY) {
          res.status(400).json({ error: t('server.error.urlLimitReached', undefined, locale) });
          if (req.file) {
            deleteFile(req.file.path);
          }
          return;
        }
        if (!info.urls.includes(rawUrl)) {
          info.urls.push(rawUrl);
          submittedUrl = rawUrl;
          logger.info({ key, url: rawUrl, ip: clientIp(req) }, 'URL staged');
        }
      }

      if (!req.file && !submittedUrl) {
        res.status(400).json({ error: t('server.error.noFileOrUrl', undefined, locale) });
        return;
      }

      if (req.file) {
        if (req.file.size === 0) {
          res.status(400).json({ error: t('server.error.emptyFile', undefined, locale) });
          deleteFile(req.file.path);
          return;
        }

        const { mimetype, detectedMime } = await detectMimetype(req.file.path, req.file.mimetype);

        const isEpub =
          mimetype === TYPE_EPUB || path.extname(req.file.originalname).toLowerCase() === '.epub';
        if (isEpub) {
          const hasEndRecord = await hasZipEndRecord(req.file.path);
          const missingEntry = hasEndRecord ? await firstMissingZipEntry(req.file.path) : null;
          if (!hasEndRecord || missingEntry) {
            logger.warn(
              { key, mimetype, detectedMime, size: req.file.size, missingEntry },
              'Upload rejected: invalid EPUB'
            );
            res.status(422).json({ error: invalidEpubMessage(req.file.originalname, locale) });
            deleteFile(req.file.path);
            return;
          }
        }

        if (!ALLOWED_TYPES.has(mimetype) && !(detectedMime && ALLOWED_TYPES.has(detectedMime))) {
          const ext = path.extname(req.file.originalname).substring(1);
          logger.warn({ key, mimetype, ext }, 'Upload rejected: unsupported type');
          res.status(400).json({
            error: t(
              'server.error.unsupportedFileType',
              { filename: req.file.originalname, mimetype: detectedMime ?? mimetype },
              locale
            ),
          });
          deleteFile(req.file.path);
          return;
        }

        const conversionOptions = {
          kindlegen: !!req.body?.kindlegen,
          kepubify: !!req.body?.kepubify,
          pdfcropmargins: !!req.body?.pdfcropmargins,
        };

        const device = detectEreader(info.agent);
        const sanitised = sanitiseFilename(req.file.originalname, {
          transliterate: !!req.body?.transliteration,
          isKindle: device === 'Kindle',
        });

        const converter = epubConverter(mimetype, device, conversionOptions);
        if (converter && !(await fitsConversionLimits(req.file.path, converter))) {
          logger.warn(
            { key, tool: converter, size: req.file.size },
            'Upload rejected: EPUB too large to convert'
          );
          const option = t(
            converter === 'Kindle'
              ? 'upload.options.kindlegen.label'
              : 'upload.options.kepubify.label',
            undefined,
            locale
          );
          res.status(422).json({
            error: t(
              'server.error.tooLargeToConvert',
              { filename: req.file.originalname, option },
              locale
            ),
          });
          deleteFile(req.file.path);
          return;
        }

        // No await between this check and reserving the slot below.
        if (info.files.length + info.pendingUploads >= MAX_FILES_PER_KEY) {
          res.status(400).json({
            error: tc(
              'server.error.fileLimitReached',
              MAX_FILES_PER_KEY,
              { max: MAX_FILES_PER_KEY },
              locale
            ),
          });
          deleteFile(req.file.path);
          return;
        }

        const predicted = predictConvertedFilename(sanitised, converter);
        const finalName = uniqueFilename(predicted, [
          ...info.files.map((f) => f.name),
          ...info.pendingFilenames,
        ]);

        // Reserve slot, filename, and disk pessimistically before any await
        info.pendingUploads++;
        info.pendingFilenames.push(finalName);
        reservePendingDisk(req.file.size);

        try {
          let metadataDiff: MetadataDiff | undefined;
          let metadataFailed = false;
          if (req.body?.fetchmetadata && mimetype === TYPE_EPUB) {
            try {
              logger.info({ key }, 'Fetching metadata from Google Books');
              metadataDiff = await updateEpubMetadata(req.file.path);
              logger.info({ key, changes: Object.keys(metadataDiff).length }, 'Metadata updated');
            } catch (metaErr) {
              logger.warn({ err: metaErr, key }, 'Metadata fetch skipped');
              metadataFailed = true;
            }
          }

          let convertedPath: string;
          let conversionTool: string | null;
          try {
            ({ convertedPath, conversionTool } = await runConversion(
              req.file.path,
              sanitised,
              mimetype,
              converter,
              conversionOptions,
              key,
              locale
            ));
          } catch (convErr) {
            const ref = newErrorRef();
            logger.error({ err: convErr, key, ref }, 'Conversion failed');
            deleteFile(req.file.path);
            res.status(500).json({
              error:
                convErr instanceof ConversionError
                  ? convErr.userMessage
                  : t('server.error.conversionFailed', undefined, locale),
              ref,
            });
            return;
          }

          const { size: convertedSize } = await fs.promises.stat(convertedPath);
          if (convertedSize > MAX_FILE_SIZE) {
            deleteFile(convertedPath);
            logger.warn({ key, convertedSize }, 'Upload rejected: converted file too large');
            res
              .status(413)
              .json({ error: t('server.error.convertedFileTooLarge', undefined, locale) });
            return;
          }

          if (getEffectiveDiskUsage() - req.file.size + convertedSize > MAX_DISK_BYTES) {
            deleteFile(convertedPath);
            logger.warn(
              { key, convertedSize, diskUsage: getEffectiveDiskUsage() },
              'Upload rejected: disk limit reached'
            );
            res
              .status(507)
              .json({ error: t('server.error.insufficientStorage', undefined, locale) });
            return;
          }

          if (keys.get(key) !== info) {
            deleteFile(convertedPath);
            logger.warn({ key }, 'Upload discarded: session ended during processing');
            res.status(410).json({
              error: t('server.error.sessionEnded', undefined, locale),
            });
            return;
          }

          addDiskUsage(convertedSize);
          info.files.push({
            name: finalName,
            path: convertedPath,
            size: convertedSize,
            uploaded: new Date(),
            metadataDiff,
            downloadTimer: null,
          });
          expireKey(key, keys);
          logger.info(
            {
              key,
              filename: finalName,
              ext: path.extname(finalName).slice(1),
              mimetype,
              converted: conversionTool !== null,
              size: convertedSize,
              originalSize: req.file.size,
              ip: clientIp(req),
            },
            'File staged'
          );
          notifySSE(key, info);

          res.json({
            device: device ?? t('common.yourDevice', undefined, locale),
            filename: finalName,
            conversionTool,
            url: submittedUrl,
            metadataFailed,
          });
        } finally {
          info.pendingUploads--;
          info.pendingFilenames = info.pendingFilenames.filter((n) => n !== finalName);
          releasePendingDisk(req.file.size);
        }
        return;
      }

      notifySSE(key, info);
      res.json({ url: submittedUrl });
    });
  });

  return router;
}
