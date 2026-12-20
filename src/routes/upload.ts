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
  KEPUB_CONVERTER,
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
  formatLimit,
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
import { makeLimiter, requireXhr } from '../middleware.js';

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

const FILE_TOO_LARGE = `File too large — the limit is ${formatLimit(MAX_FILE_SIZE)} per file.`;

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

// Only kindling needs a cap on the number of entries; kepubify copes with any number.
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
  key: string
): Promise<{ convertedPath: string; conversionTool: string | null; filename: string }> {
  if (converter === 'Kindle') {
    const useKindlegen = KINDLE_CONVERTER === 'kindlegen';
    const conversionTool = useKindlegen ? 'KindleGen' : 'Kindling';
    const newFilename = filename.replace(/\.kepub\.epub$/i, '.epub').replace(/\.epub$/i, '.mobi');
    logger.info({ key, tool: conversionTool, mimetype }, 'Conversion started');
    const started = Date.now();
    const convertedPath = await (useKindlegen ? convertWithKindlegen : convertWithKindling)(
      filePath
    );
    logger.info({ key, tool: conversionTool, ms: Date.now() - started }, 'Conversion succeeded');
    return { convertedPath, conversionTool, filename: newFilename };
  }
  if (converter === 'Kobo') {
    const conversionTool = 'Kepubify';
    const newFilename = filename
      .replace(/\.kepub\.epub$/i, '.epub')
      .replace(/\.epub$/i, '.kepub.epub');
    logger.info(
      { key, tool: conversionTool, converter: KEPUB_CONVERTER, mimetype },
      'Conversion started'
    );
    const started = Date.now();
    const convertedPath = await convertWithKepubify(filePath);
    logger.info(
      { key, tool: conversionTool, converter: KEPUB_CONVERTER, ms: Date.now() - started },
      'Conversion succeeded'
    );
    return { convertedPath, conversionTool, filename: newFilename };
  }
  if (mimetype === 'application/pdf' && options.pdfcropmargins) {
    const conversionTool = 'pdfCropMargins';
    logger.info({ key, tool: conversionTool, mimetype }, 'Conversion started');
    const started = Date.now();
    const convertedPath = await convertWithPdfCropMargins(filePath);
    logger.info({ key, tool: conversionTool, ms: Date.now() - started }, 'Conversion succeeded');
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
    message: { error: 'Too many uploads. Please try again in a few minutes.' },
  });

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
      cb(null, `file-${suffix}${path.extname(file.originalname).toLowerCase()}`);
    },
  });

  const fileFilter: multer.Options['fileFilter'] = (req, file, cb) => {
    file.originalname = sanitize(Buffer.from(file.originalname, 'latin1').toString('utf8'));
    const key = ((req.body?.key as string) ?? '').toUpperCase();
    if (!isValidKey(key)) {
      cb(new Error('Invalid key format'));
      return;
    }
    if (!keys.has(key)) {
      cb(new Error(`Unknown key: ${key}`));
      return;
    }
    const ext = path.extname(file.originalname.toLowerCase()).substring(1);
    if (
      (!ALLOWED_TYPES.has(file.mimetype) && file.mimetype !== 'application/octet-stream') ||
      !ALLOWED_EXTENSIONS.has(ext)
    ) {
      cb(new Error(`Invalid file type: ${file.mimetype} / .${ext}`));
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
      if (err) {
        // LIMIT_FILE_SIZE leaves a partial file on disk.
        if (req.file) {
          deleteFile(req.file.path);
        }
        logger.warn({ err }, 'Upload rejected');
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ error: FILE_TOO_LARGE });
        } else {
          res.status(400).json({ error: (err as Error).message });
        }
        return;
      }

      const key = ((req.body?.key as string) ?? '').toUpperCase();
      if (!isValidKey(key)) {
        res.status(400).json({ error: 'Invalid key format' });
        if (req.file) {
          deleteFile(req.file.path);
        }
        return;
      }
      if (!keys.has(key)) {
        res.status(400).json({ error: `Unknown key: ${key}` });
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
          res.status(400).json({ error: 'URL too long' });
          if (req.file) {
            deleteFile(req.file.path);
          }
          return;
        }
        if (!isValidUrl(rawUrl)) {
          res.status(400).json({ error: 'Invalid URL: only http and https are allowed' });
          if (req.file) {
            deleteFile(req.file.path);
          }
          return;
        }
        if (info.urls.length >= MAX_URLS_PER_KEY) {
          res.status(400).json({ error: 'URL limit reached' });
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
        res.status(400).json({ error: 'No file or URL provided' });
        return;
      }

      if (req.file) {
        if (req.file.size === 0) {
          res.status(400).json({ error: 'Invalid file submitted (empty file)' });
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
            res.status(422).json({ error: invalidEpubMessage(req.file.originalname) });
            deleteFile(req.file.path);
            return;
          }
        }

        if (!ALLOWED_TYPES.has(mimetype) && !(detectedMime && ALLOWED_TYPES.has(detectedMime))) {
          const ext = path.extname(req.file.originalname).substring(1);
          logger.warn({ key, mimetype, ext }, 'Upload rejected: unsupported type');
          res.status(400).json({
            error: `Unsupported file type: ${req.file.originalname} (${detectedMime ?? mimetype})`,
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
          const option = `${converter} format`;
          res.status(422).json({
            error: `\u201c${req.file.originalname}\u201d is too large to convert. Turn off \u201c${option}\u201d and send it again.`,
          });
          deleteFile(req.file.path);
          return;
        }

        // No await between this check and reserving the slot below.
        if (info.files.length + info.pendingUploads >= MAX_FILES_PER_KEY) {
          res.status(400).json({
            error: `File limit reached - this session supports up to ${MAX_FILES_PER_KEY} files`,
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
              key
            ));
          } catch (convErr) {
            const ref = newErrorRef();
            logger.error({ err: convErr, key, ref }, 'Conversion failed');
            deleteFile(req.file.path);
            res.status(500).json({
              error: convErr instanceof ConversionError ? convErr.userMessage : 'Conversion failed',
              ref,
            });
            return;
          }

          const { size: convertedSize } = await fs.promises.stat(convertedPath);
          if (convertedSize > MAX_FILE_SIZE) {
            deleteFile(convertedPath);
            logger.warn({ key, convertedSize }, 'Upload rejected: converted file too large');
            res.status(413).json({ error: 'Converted file too large' });
            return;
          }

          if (getEffectiveDiskUsage() - req.file.size + convertedSize > MAX_DISK_BYTES) {
            deleteFile(convertedPath);
            logger.warn(
              { key, convertedSize, diskUsage: getEffectiveDiskUsage() },
              'Upload rejected: disk limit reached'
            );
            res.status(507).json({ error: 'Insufficient storage' });
            return;
          }

          if (keys.get(key) !== info) {
            deleteFile(convertedPath);
            logger.warn({ key }, 'Upload discarded: session ended during processing');
            res.status(410).json({
              error: 'This session has ended. Enter the new key from your e-reader and try again.',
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
            device: device ?? 'your device',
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
