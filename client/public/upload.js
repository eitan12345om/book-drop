const ACCEPTED_EXTENSIONS = [
  '.epub',
  '.mobi',
  '.azw3',
  '.pdf',
  '.txt',
  '.html',
  '.cbz',
  '.cbr',
  '.png',
  '.jpg',
  '.jpeg',
];
const ACCEPT_ATTR = [
  ...ACCEPTED_EXTENSIONS,
  'application/epub+zip',
  'application/epub',
  'application/x-mobipocket-ebook',
  'application/vnd.amazon.mobi8-ebook',
  'application/pdf',
  'text/html',
  'application/vnd.comicbook+zip',
  'application/vnd.comicbook-rar',
  'image/png',
  'image/jpeg',
].join(',');

// Don't restrict file type on iOS — it breaks the file picker
const isIOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

const dropZone = document.getElementById('drop-zone');
const fileInput = document.getElementById('file-input');
const zoneEmpty = document.getElementById('zone-empty');
const zoneSelected = document.getElementById('zone-selected');
const zonePick = document.getElementById('zone-pick');
const zoneAnnounce = document.getElementById('zone-announce');
const zoneFileName = document.getElementById('zone-file-name');
const zoneFileSize = document.getElementById('zone-file-size');
const zoneClearBtn = document.getElementById('zone-clear-btn');
const fileQueue = document.getElementById('file-queue');
const submitBtn = document.getElementById('submit-btn');
const historySection = document.getElementById('history');
const historyList = document.getElementById('history-list');
const toastContainer = document.getElementById('toast-container');
const urlInput = document.getElementById('urlinput');
const statusMsg = document.getElementById('status-msg');
const progressWrap = document.getElementById('progress-wrap');
const progressFill = document.getElementById('progress-fill');
const pageUrlLink = document.getElementById('page-url');
const optionsNote = document.getElementById('options-note');

const MAX_FILE_SIZE =
  parseInt(document.querySelector('meta[name="max-file-size"]')?.content, 10) || 0;

const receiveUrl = `${window.location.origin}/receive`;
pageUrlLink.href = receiveUrl;
pageUrlLink.textContent = receiveUrl;

if (!isIOS) {
  fileInput.accept = ACCEPT_ATTR;
}

// `englishLabel` is only for the public bug report, which is written in English.
const OPTIONS = [
  {
    id: 'kepubify',
    name: 'kepubify',
    englishLabel: 'Kobo format',
    label: window.t('upload.options.kepubify.label'),
    tag: window.t('upload.options.kepubify.tag'),
    description: window.t('upload.options.kepubify.desc'),
    defaultChecked: false,
    enabledExtensions: ['.epub'],
  },
  {
    id: 'kindlegen',
    name: 'kindlegen',
    englishLabel: 'Kindle format',
    label: window.t('upload.options.kindlegen.label'),
    tag: window.t('upload.options.kindlegen.tag'),
    description: window.t('upload.options.kindlegen.desc'),
    defaultChecked: false,
    enabledExtensions: ['.epub'],
  },
  {
    id: 'pdfcropmargins',
    name: 'pdfcropmargins',
    englishLabel: 'Crop PDF margins',
    label: window.t('upload.options.pdfcropmargins.label'),
    tag: window.t('upload.options.pdfcropmargins.tag'),
    description: window.t('upload.options.pdfcropmargins.desc'),
    defaultChecked: false,
    enabledExtensions: ['.pdf'],
  },
  {
    id: 'transliteration',
    name: 'transliteration',
    englishLabel: 'Transliterate filename',
    label: window.t('upload.options.transliteration.label'),
    tag: window.t('upload.options.transliteration.tag'),
    description: window.t('upload.options.transliteration.desc'),
    defaultChecked: false,
  },
  {
    id: 'fetchmetadata',
    name: 'fetchmetadata',
    englishLabel: 'Update metadata',
    label: window.t('upload.options.fetchmetadata.label'),
    tag: window.t('upload.options.fetchmetadata.tag'),
    description: window.t('upload.options.fetchmetadata.desc'),
    defaultChecked: false,
    enabledExtensions: ['.epub'],
  },
];

const BUG_REPORT_URL = 'https://github.com/eitan12345om/book-drop/issues/new';
const appVersion = document.getElementById('app-version')?.textContent ?? 'unknown';

let detectedDevice = null;

const MUTUALLY_EXCLUSIVE = ['kepubify', 'kindlegen'];
const OPTIONS_STORAGE_KEY = 'bookdrop-options';

function buildOptionsGrid() {
  const optionsGrid = document.getElementById('options-grid');
  OPTIONS.forEach(({ id, name, label, tag, description, defaultChecked, enabledExtensions }) => {
    const lbl = document.createElement('label');
    lbl.className = 'option-item';
    lbl.htmlFor = id;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = id;
    input.name = name;
    input.checked = defaultChecked;
    input.dataset.defaultChecked = defaultChecked;
    input.setAttribute('aria-describedby', `${id}-desc`);
    if (enabledExtensions) {
      input.dataset.enabledExtensions = enabledExtensions.join(',');
    }

    const wrapper = document.createElement('span');

    const labelRow = document.createElement('span');
    labelRow.className = 'option-label-row';

    const labelEl = document.createElement('span');
    labelEl.className = 'option-label';
    labelEl.textContent = label;

    const tagEl = document.createElement('span');
    tagEl.className = 'option-tag';
    tagEl.textContent = tag;

    labelRow.append(labelEl, tagEl);

    const descEl = document.createElement('span');
    descEl.className = 'option-desc';
    descEl.id = `${id}-desc`;
    descEl.textContent = description;

    wrapper.append(labelRow, descEl);
    lbl.append(input, wrapper);
    optionsGrid.appendChild(lbl);
  });
}

function getExtension(name) {
  const i = name.lastIndexOf('.');
  return i >= 0 && i < name.length - 1 ? name.slice(i).toLowerCase() : '';
}

function commonExtension(files) {
  if (files.length === 0) {
    return null;
  }
  const first = getExtension(files[0].name);
  if (!first) {
    return null;
  }
  return files.every((f) => getExtension(f.name) === first) ? first : null;
}

function updateOptionAvailability(files) {
  const ext = commonExtension(files);

  if (!ext) {
    OPTIONS.forEach(({ id, enabledExtensions }) => {
      if (!enabledExtensions) {
        return;
      }
      const input = document.getElementById(id);
      if (!input) {
        return;
      }
      input.disabled = true;
      input.checked = false;
      const label = input.closest('label');
      if (label) {
        label.classList.add('option-disabled');
      }
    });
    if (optionsNote) {
      optionsNote.textContent = files.length > 1 ? window.t('upload.options.unavailableMixed') : '';
      optionsNote.classList.toggle('hidden', files.length <= 1);
    }
    return;
  }

  if (optionsNote) {
    optionsNote.textContent =
      files.length > 1 ? window.t('upload.options.appliesToAll', { count: files.length, ext }) : '';
    optionsNote.classList.toggle('hidden', files.length <= 1);
  }

  OPTIONS.forEach(({ id, enabledExtensions }) => {
    if (!enabledExtensions) {
      return;
    }
    const input = document.getElementById(id);
    if (!input) {
      return;
    }
    const enabled = enabledExtensions.includes(ext);
    const wasDisabled = input.disabled;
    input.disabled = !enabled;
    if (!enabled) {
      input.checked = false;
    } else if (wasDisabled) {
      input.checked = input.dataset.defaultChecked === 'true';
    }
    const label = input.closest('label');
    if (label) {
      label.classList.toggle('option-disabled', !enabled);
    }
  });
}

function wireMutualExclusion() {
  MUTUALLY_EXCLUSIVE.forEach((id) => {
    document.getElementById(id).addEventListener('change', (e) => {
      if (e.target.checked) {
        MUTUALLY_EXCLUSIVE.forEach((otherId) => {
          if (otherId !== id) {
            document.getElementById(otherId).checked = false;
          }
        });
      }
    });
  });
}

let selectedFiles = [];
let currentUploadId = 0;
// Bumped by every selection change, so a slower pending file check can't overwrite a newer one.
let handleFilesId = 0;

// Mirrors formatBytes() in src/i18n.ts: units and digits follow the page's language.
function formatBytes(bytes) {
  const lang = document.documentElement.lang || undefined;
  const numbers = (digits) => new Intl.NumberFormat(lang, { maximumFractionDigits: digits });
  if (bytes >= 1024 * 1024) {
    return `${numbers(1).format(bytes / (1024 * 1024))} ${window.t('common.unit.mb')}`;
  }
  return `${numbers(0).format(Math.ceil(bytes / 1024))} ${window.t('common.unit.kb')}`;
}

function updateSubmitState() {
  submitBtn.disabled = selectedFiles.length === 0 && !urlInput.value.trim();
}

function setFiles(files) {
  handleFilesId++;
  selectedFiles = files.slice();
  updateSubmitState();
  if (files.length === 0) {
    zoneEmpty.classList.remove('hidden');
    zoneSelected.classList.add('hidden');
    dropZone.classList.remove('has-file');
    zoneAnnounce.textContent = '';
    fileInput.value = '';
    fileQueue.innerHTML = '';
    fileQueue.classList.add('hidden');
  } else if (files.length === 1) {
    zoneEmpty.classList.add('hidden');
    zoneSelected.classList.remove('hidden');
    zoneFileName.textContent = files[0].name;
    zoneFileSize.textContent = formatBytes(files[0].size);
    dropZone.classList.add('has-file');
    zoneAnnounce.textContent = window.t('upload.js.selectedSingle', { name: files[0].name });
    fileQueue.innerHTML = '';
    fileQueue.classList.add('hidden');
  } else {
    const totalSize = files.reduce((sum, f) => sum + f.size, 0);
    zoneEmpty.classList.add('hidden');
    zoneSelected.classList.remove('hidden');
    const selectedText = window.t('upload.js.selectedMulti', { count: files.length });
    zoneFileName.textContent = selectedText;
    zoneFileSize.textContent = formatBytes(totalSize);
    dropZone.classList.add('has-file');
    zoneAnnounce.textContent = selectedText;
    fileQueue.innerHTML = '';
    files.forEach((f, idx) => {
      const li = document.createElement('li');
      li.dataset.index = idx;
      const nameSpan = document.createElement('span');
      nameSpan.className = 'fq-name';
      nameSpan.textContent = f.name;
      const sizeSpan = document.createElement('span');
      sizeSpan.className = 'fq-size';
      sizeSpan.textContent = formatBytes(f.size);
      const statusSpan = document.createElement('span');
      statusSpan.className = 'fq-status';
      statusSpan.id = `fq-status-${idx}`;
      statusSpan.textContent = window.t('upload.js.queueQueued');
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'fq-remove';
      removeBtn.setAttribute('aria-label', window.t('common.removeAriaLabel', { name: f.name }));
      removeBtn.textContent = '\u00d7';
      removeBtn.addEventListener('click', () => {
        const newFiles = selectedFiles.filter((_, i) => i !== idx);
        setFiles(newFiles);
      });
      li.append(nameSpan, sizeSpan, statusSpan, removeBtn);
      fileQueue.appendChild(li);
    });
    fileQueue.classList.remove('hidden');
  }
  updateOptionAvailability(files);
}

function setFileQueueStatus(index, text, modifier) {
  const el = document.getElementById(`fq-status-${index}`);
  if (!el) {
    return;
  }
  el.textContent = text;
  el.className = `fq-status${modifier ? ` fq-${modifier}` : ''}`;
}

function lockFileQueue() {
  fileQueue.querySelectorAll('.fq-remove').forEach((btn) => btn.classList.add('hidden'));
}

function unlockFileQueue() {
  fileQueue.querySelectorAll('.fq-remove').forEach((btn) => btn.classList.remove('hidden'));
}

function resetFormAfterUpload() {
  handleFilesId++;
  selectedFiles = [];
  updateSubmitState();
  zoneEmpty.classList.remove('hidden');
  zoneSelected.classList.add('hidden');
  dropZone.classList.remove('has-file');
  zoneAnnounce.textContent = '';
  fileInput.value = '';
  updateOptionAvailability([]);
}

const HISTORY_KEY = 'bookdrop-sent';
const HISTORY_MAX = 5;
const HISTORY_TTL_MS = 60 * 60 * 1000;

function addToHistory(results) {
  const existing = readHistory();
  const now = Date.now();
  const newEntries = results
    .filter((r) => r.filename)
    .map((r) => ({ name: r.filename, sentAt: now }));
  if (newEntries.length === 0) {
    return;
  }
  const merged = [...newEntries, ...existing].slice(0, HISTORY_MAX);
  try {
    sessionStorage.setItem(HISTORY_KEY, JSON.stringify(merged));
  } catch {}
}

function readHistory() {
  try {
    const raw = sessionStorage.getItem(HISTORY_KEY);
    if (!raw) {
      return [];
    }
    const entries = JSON.parse(raw);
    const cutoff = Date.now() - HISTORY_TTL_MS;
    return entries.filter((e) => e.sentAt > cutoff).slice(0, HISTORY_MAX);
  } catch {
    return [];
  }
}

function relativeTime(sentAt) {
  const mins = Math.floor((Date.now() - sentAt) / 60_000);
  if (mins < 1) {
    return window.t('upload.js.timeJustNow');
  }
  if (mins < 60) {
    return window.tc('upload.js.timeMinAgo', mins);
  }
  const hrs = Math.floor(mins / 60);
  return window.tc('upload.js.timeHrAgo', hrs);
}

function renderHistory() {
  const entries = readHistory();
  if (entries.length === 0) {
    historySection.classList.add('hidden');
    return;
  }
  historyList.innerHTML = '';
  entries.forEach((entry) => {
    const li = document.createElement('li');
    const nameSpan = document.createElement('span');
    nameSpan.className = 'history-name';
    nameSpan.textContent = entry.name;
    const timeSpan = document.createElement('span');
    timeSpan.className = 'history-time';
    timeSpan.textContent = relativeTime(entry.sentAt);
    li.append(nameSpan, timeSpan);
    historyList.appendChild(li);
  });
  historySection.classList.remove('hidden');
}

// A zip's end record is 22 bytes, followed by a comment of at most 65,535 bytes.
const ZIP_END_RECORD_SIZE = 22;
const ZIP_END_SEARCH_BYTES = ZIP_END_RECORD_SIZE + 0xffff;

// Unreadable files pass so the upload path can report its own, more specific error.
async function hasEpubEndRecord(file) {
  if (!file.name.toLowerCase().endsWith('.epub')) {
    return true;
  }
  try {
    const bytes = new Uint8Array(await file.slice(-ZIP_END_SEARCH_BYTES).arrayBuffer());
    for (let i = bytes.length - ZIP_END_RECORD_SIZE; i >= 0; i--) {
      if (
        bytes[i] === 0x50 &&
        bytes[i + 1] === 0x4b &&
        bytes[i + 2] === 0x05 &&
        bytes[i + 3] === 0x06
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

// An EPUB's first zip entry must be an uncompressed "mimetype" file with no extra header
// field, so its name always starts at byte 30 and its content at byte 38.
const SIGNATURES = [
  {
    ext: '.epub',
    parts: [
      [0, 'PK\x03\x04'],
      [30, 'mimetypeapplication/epub+zip'],
    ],
  },
  { ext: '.pdf', parts: [[0, '%PDF-']] },
  { ext: '.png', parts: [[0, '\x89PNG\r\n\x1a\n']] },
  { ext: '.jpg', parts: [[0, '\xff\xd8\xff']] },
];
const SIGNATURE_BYTES = 58;

async function withDetectedExtension(file) {
  if (ACCEPTED_EXTENSIONS.includes(getExtension(file.name))) {
    return file;
  }
  let bytes;
  try {
    bytes = new Uint8Array(await file.slice(0, SIGNATURE_BYTES).arrayBuffer());
  } catch {
    return file;
  }
  const match = SIGNATURES.find(({ parts }) =>
    parts.every(([offset, text]) =>
      Array.from(text).every((char, i) => bytes[offset + i] === char.charCodeAt(0))
    )
  );
  if (!match) {
    return file;
  }
  return new File([file], file.name + match.ext, {
    type: file.type,
    lastModified: file.lastModified,
  });
}

async function rejectionReason(file) {
  if (!ACCEPTED_EXTENSIONS.includes(getExtension(file.name))) {
    return 'format';
  }
  if (MAX_FILE_SIZE && file.size > MAX_FILE_SIZE) {
    return 'size';
  }
  if (!(await hasEpubEndRecord(file))) {
    return 'epub';
  }
  return null;
}

function sizeMessage(file) {
  return window.t('upload.js.sizeLimitExceeded', {
    name: file.name,
    size: formatBytes(file.size),
    limit: formatBytes(MAX_FILE_SIZE),
  });
}

const ALLOWED_FORMATS_LINE = window.t('upload.js.allowedFormats', {
  formats: ACCEPTED_EXTENSIONS.join(', '),
});
const MISSING_EXTENSION_HINT = window.t('upload.js.missingExtensionHint');

function rejectionMessage(rejected) {
  if (rejected.length === 1) {
    const { file, reason } = rejected[0];
    if (reason === 'format') {
      return [
        window.t('upload.js.unsupportedFormat', { name: file.name }),
        ALLOWED_FORMATS_LINE,
        MISSING_EXTENSION_HINT,
      ].join('\n');
    }
    if (reason === 'size') {
      return sizeMessage(file);
    }
    return window.t('common.invalidEpub', { name: file.name });
  }
  const lines = [window.t('upload.js.rejectedManyHeader', { count: rejected.length })];
  for (const { file, reason } of rejected) {
    if (reason === 'format') {
      lines.push(`\u2022 ${window.t('upload.js.rejectedFormat', { name: file.name })}`);
    } else if (reason === 'size') {
      lines.push(`\u2022 ${sizeMessage(file)}`);
    } else {
      lines.push(`\u2022 ${window.t('upload.js.rejectedEpub', { name: file.name })}`);
    }
  }
  if (rejected.some((r) => r.reason === 'format')) {
    lines.push(ALLOWED_FORMATS_LINE, MISSING_EXTENSION_HINT);
  }
  if (rejected.some((r) => r.reason === 'epub')) {
    lines.push(window.t('upload.js.invalidEpubManyHint'));
  }
  return lines.join('\n');
}

async function handleFiles(files) {
  const id = ++handleFilesId;
  if (!files || files.length === 0) {
    setFiles([]);
    return;
  }
  const list = await Promise.all(Array.from(files).map(withDetectedExtension));
  const reasons = await Promise.all(list.map(rejectionReason));
  if (id !== handleFilesId) {
    return;
  }
  const valid = list.filter((_, i) => reasons[i] === null);
  const rejected = list
    .map((file, i) => ({ file, reason: reasons[i] }))
    .filter((r) => r.reason !== null);
  if (valid.length > 0) {
    setFiles(valid);
  }
  if (rejected.length > 0) {
    showStatus('error', rejectionMessage(rejected));
  } else {
    hideStatus();
  }
}

zoneClearBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  setFiles([]);
  hideStatus();
  zonePick.focus();
});

dropZone.addEventListener('click', () => fileInput.click());
dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('dragging');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragging'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragging');
  handleFiles(e.dataTransfer.files);
});
fileInput.addEventListener('change', (e) => handleFiles(e.target.files));
urlInput.addEventListener('input', updateSubmitState);

function buildSuccessToast(results) {
  const files = results.filter((r) => r.filename);
  const urlAdded = results.some((r) => !r.filename && r.url);
  if (files.length === 0) {
    return window.t('upload.js.toastUrlAdded');
  }
  const device = files.find((r) => r.device)?.device ?? window.t('common.yourDevice');
  return window.tc(urlAdded ? 'upload.js.toastSentUrl' : 'upload.js.toastSent', files.length, {
    device,
  });
}

function showToast(message) {
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  toastContainer.appendChild(toast);
  setTimeout(() => {
    toast.addEventListener('animationend', () => toast.remove(), { once: true });
  }, 2700);
}

function showStatus(type, message) {
  statusMsg.textContent = message;
  statusMsg.className = `status-msg status-${type}`;
  statusMsg.classList.remove('hidden');
  if (type === 'error' || type === 'success') {
    statusMsg.focus();
  }
}

function hideStatus() {
  statusMsg.classList.add('hidden');
}

function setProgress(value, visible) {
  progressWrap.classList.toggle('hidden', !visible);
  progressWrap.setAttribute('aria-valuenow', value);
  progressFill.style.setProperty('--progress', `${value}%`);
}

// One line of the success message for a file, with its conversion and metadata notes.
function describeSentFile(r) {
  if (r.conversionTool && r.metadataFailed) {
    return window.t('upload.js.itemConvertedUnchanged', {
      name: r.filename,
      tool: r.conversionTool,
    });
  }
  if (r.conversionTool) {
    return window.t('upload.js.itemConverted', { name: r.filename, tool: r.conversionTool });
  }
  if (r.metadataFailed) {
    return window.t('upload.js.itemUnchanged', { name: r.filename });
  }
  return r.filename;
}

function formatSuccessMessages(results) {
  const fileResults = results.filter((r) => r.filename);
  const urlResults = results.filter((r) => !r.filename && r.url);

  const lines = [];

  if (fileResults.length === 1) {
    const r = fileResults[0];
    lines.push(
      r.conversionTool
        ? window.t('upload.js.successSentConverted', { device: r.device, tool: r.conversionTool })
        : window.t('upload.js.successSent', { device: r.device })
    );
    lines.push(`\u2022 ${r.filename}`);
    if (r.url) {
      lines.push(window.t('upload.js.successUrlAdded', { url: r.url }));
    }
    if (r.metadataFailed) {
      lines.push(window.t('upload.js.successMetadataFailed'));
    }
  } else if (fileResults.length > 1) {
    lines.push(
      window.t('upload.js.successManyHeader', {
        count: fileResults.length,
        device: fileResults[0].device,
      })
    );
    for (const r of fileResults) {
      lines.push(`\u2022 ${describeSentFile(r)}`);
    }
  }

  for (const r of urlResults) {
    lines.push(window.t('upload.js.successUrlAdded', { url: r.url }));
  }

  return lines.join('\n');
}

function readJson(xhr) {
  try {
    return JSON.parse(xhr.responseText);
  } catch {
    return null;
  }
}

function readResult(xhr) {
  return readJson(xhr) ?? {};
}

// A proxy in front of the server (e.g. Cloudflare rejecting an oversized body) answers
// with an HTML page, which must not be shown verbatim. `failureKey` is the message to use
// for any other status, and takes the HTTP status as `{status}`.
function uploadErrorMessage(xhr, failureKey) {
  const body = readJson(xhr);
  if (typeof body?.error === 'string') {
    return body.error;
  }
  if (xhr.status === 413) {
    return MAX_FILE_SIZE
      ? window.t('common.fileTooLarge', { limit: formatBytes(MAX_FILE_SIZE) })
      : window.t('upload.js.fileTooLarge');
  }
  return window.t(failureKey, { status: xhr.status });
}

const FILE_SPECIFIC_STATUSES = new Set([413, 422, 500]);

// Leaves out the filename, since book titles can be private.
function bugReportUrl({ file, message, ref }) {
  const options = OPTIONS.filter(({ id }) => document.getElementById(id).checked).map(
    ({ englishLabel }) => englishLabel
  );
  const ext = file.name.includes('.') ? file.name.split('.').pop().toUpperCase() : 'Unknown';
  const fileSummary = [
    ext,
    formatBytes(file.size),
    ...(options.length ? options : ['no options']),
  ].join(', ');
  const params = new URLSearchParams({
    template: 'bug_report.yml',
    title: message.length > 80 ? `${message.slice(0, 79)}\u2026` : message,
    error: `${message}\nReference: ${ref}`,
    time: new Date().toISOString(),
    'device-file': `${detectedDevice ?? 'Unknown e-reader'}; ${fileSummary}`,
    install: `${window.location.hostname === 'bookdrop.cc' ? 'bookdrop.cc' : 'Self-hosted'}, version ${appVersion}`,
  });
  return `${BUG_REPORT_URL}?${params}`;
}

function appendReportLink(failure) {
  const link = document.createElement('a');
  link.href = bugReportUrl(failure);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = window.t('upload.js.reportProblem');
  // The link is a DOM node, so the sentence is split at a marker and the link goes between.
  const marker = '\u0000';
  const text = window.t('upload.js.referenceWithReport', { ref: failure.ref, report: marker });
  const [before, after = ''] = text.split(marker);
  statusMsg.append(`\n${before}`, link, after);
}

function uploadFailureMessage(failures, unsent, total) {
  if (total === 1) {
    return failures[0].message;
  }
  // A message that already names the file is shown as it is.
  const describe = ({ file, message }) =>
    message.includes(file.name)
      ? message
      : window.t('upload.js.namedFailure', { name: file.name, message });
  const lines =
    failures.length === 1
      ? [describe(failures[0])]
      : [
          window.t('upload.js.failedManyHeader', { count: failures.length }),
          ...failures.map((f) => `\u2022 ${describe(f)}`),
        ];
  if (unsent.length > 0) {
    const separator = window.t('upload.js.listSeparator');
    const names = unsent
      .map((f) => window.t('upload.js.quotedName', { name: f.name }))
      .join(separator);
    lines.push(window.t('upload.js.notSentList', { files: names }));
  }
  return lines.join('\n');
}

// Status text while one file of a batch is being sent, e.g. "Uploading 2 of 3…".
function uploadingText(i, total) {
  return total > 1
    ? window.t('upload.js.uploadingMulti', { current: i + 1, total })
    : window.t('upload.js.uploading');
}

function progressText(i, total, pct) {
  return total > 1
    ? window.t('upload.js.progressMulti', { current: i + 1, total, pct })
    : window.t('upload.js.progressSingle', { pct });
}

function processingText(i, total) {
  return total > 1
    ? window.t('upload.js.processingMulti', { current: i + 1, total })
    : window.t('upload.js.processingSingle');
}

function attemptUpload(formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/upload', true);
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
    xhr.upload.addEventListener('progress', (ev) => {
      if (ev.lengthComputable) {
        onProgress(Math.round((ev.loaded / ev.total) * 100));
      }
    });
    xhr.addEventListener('load', () => resolve(xhr));
    xhr.addEventListener('error', () => reject(new Error('network')));
    xhr.send(formData);
  });
}

function buildFormData(key, urlVal, file) {
  const formData = new FormData();
  formData.set('key', key);
  if (file) {
    formData.set('file', file, file.name);
  }
  if (urlVal) {
    formData.set('url', urlVal);
  }
  OPTIONS.forEach(({ id, name }) => {
    if (document.getElementById(id).checked) {
      formData.set(name, 'on');
    }
  });
  return formData;
}

// On Android, cloud-storage files can fail mid-stream; buffering into memory before the retry avoids that.
async function uploadOneFile(key, urlVal, file, onProgress) {
  let xhr;
  try {
    xhr = await attemptUpload(buildFormData(key, urlVal, file), onProgress);
  } catch {
    onProgress(0);
    showStatus('info', window.t('upload.js.retrying'));
    let retryFile;
    try {
      const buffer = await file.arrayBuffer();
      retryFile = new File([buffer], file.name, { type: file.type });
    } catch {
      throw new Error('read');
    }
    xhr = await attemptUpload(buildFormData(key, urlVal, retryFile), onProgress);
  }
  return xhr;
}

document.getElementById('upload-form').addEventListener('submit', async (e) => {
  e.preventDefault();

  const key = document.getElementById('keyinput').value.trim().toUpperCase();
  if (key.length !== 4) {
    showStatus('error', window.t('upload.js.validationKey'));
    return;
  }

  const urlVal = urlInput.value.trim();
  if (selectedFiles.length === 0 && !urlVal) {
    showStatus('error', window.t('upload.js.validationEmpty'));
    return;
  }

  if (urlVal) {
    try {
      const parsed = new URL(urlVal);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error();
      }
    } catch {
      showStatus('error', window.t('upload.js.validationUrl'));
      return;
    }
  }

  const uploadId = ++currentUploadId;
  submitBtn.disabled = true;

  const filesToUpload = selectedFiles.slice(); // capture before any async gaps
  const successResults = [];

  if (urlVal && filesToUpload.length > 0) {
    setProgress(0, true);
    showStatus('info', window.t('upload.js.stagingUrl'));
    let urlXhr;
    try {
      urlXhr = await attemptUpload(buildFormData(key, urlVal, null), () => {});
    } catch {
      if (uploadId !== currentUploadId) {
        return;
      }
      submitBtn.disabled = false;
      setProgress(0, false);
      showStatus('error', window.t('common.serverUnreachable'));
      return;
    }
    if (uploadId !== currentUploadId) {
      return;
    }
    if (urlXhr.status < 200 || urlXhr.status >= 300) {
      submitBtn.disabled = false;
      setProgress(0, false);
      showStatus('error', uploadErrorMessage(urlXhr, 'upload.js.httpErrorStage'));
      return;
    }
    successResults.push(readResult(urlXhr));
  }

  if (filesToUpload.length === 0) {
    setProgress(0, true);
    showStatus('info', window.t('upload.js.uploading'));
    let xhr;
    try {
      xhr = await attemptUpload(buildFormData(key, urlVal, null), () => {});
    } catch {
      if (uploadId !== currentUploadId) {
        return;
      }
      submitBtn.disabled = false;
      setProgress(0, false);
      showStatus('error', window.t('common.serverUnreachable'));
      return;
    }
    if (uploadId !== currentUploadId) {
      return;
    }
    submitBtn.disabled = false;
    setProgress(0, false);
    if (xhr.status >= 200 && xhr.status < 300) {
      hideStatus();
      showToast(formatSuccessMessages([readResult(xhr)]));
      urlInput.value = '';
      updateSubmitState();
    } else {
      showStatus('error', uploadErrorMessage(xhr, 'upload.js.httpErrorUpload'));
    }
    return;
  }

  const total = filesToUpload.length;
  if (total > 1) {
    lockFileQueue();
  }
  const failures = [];
  let stoppedAt = total;
  for (let i = 0; i < total; i++) {
    if (uploadId !== currentUploadId) {
      return;
    }

    const onProgress = (pct) => {
      setProgress(pct, true);
      if (pct < 100) {
        statusMsg.textContent = progressText(i, total, pct);
        if (total > 1) {
          setFileQueueStatus(i, `${pct}%`, 'uploading');
        }
      } else {
        statusMsg.textContent = processingText(i, total);
        if (total > 1) {
          setFileQueueStatus(i, window.t('upload.js.queueProcessing'), 'uploading');
        }
      }
    };

    setProgress(0, true);
    statusMsg.textContent = uploadingText(i, total);
    statusMsg.className = 'status-msg status-info is-processing';
    statusMsg.classList.remove('hidden');
    if (total > 1) {
      setFileQueueStatus(i, window.t('upload.js.queueUploading'), 'uploading');
    }

    const file = filesToUpload[i];
    let xhr;
    try {
      xhr = await uploadOneFile(key, '', file, onProgress);
    } catch (err) {
      if (uploadId !== currentUploadId) {
        return;
      }
      setFileQueueStatus(i, window.t('upload.js.queueError'), 'error');
      if (err.message === 'read') {
        failures.push({
          file,
          message: window.t('upload.js.couldNotReadFile', { name: file.name }),
        });
        continue;
      }
      failures.push({
        file,
        message: window.t('upload.js.uploadFailedFile', { name: file.name }),
      });
      stoppedAt = i + 1;
      break;
    }

    if (uploadId !== currentUploadId) {
      return;
    }

    if (xhr.status < 200 || xhr.status >= 300) {
      setFileQueueStatus(i, window.t('upload.js.queueError'), 'error');
      failures.push({
        file,
        message: uploadErrorMessage(xhr, 'upload.js.httpErrorUpload'),
        ref: readJson(xhr)?.ref,
      });
      if (FILE_SPECIFIC_STATUSES.has(xhr.status)) {
        continue;
      }
      stoppedAt = i + 1;
      break;
    }

    setFileQueueStatus(i, window.t('upload.js.queueDone'), 'done');
    successResults.push(readResult(xhr));
  }

  if (uploadId !== currentUploadId) {
    return;
  }
  const unsent = filesToUpload.slice(stoppedAt);
  for (let j = stoppedAt; j < total; j++) {
    setFileQueueStatus(j, window.t('upload.js.queueNotSent'), null);
  }
  submitBtn.disabled = false;
  setProgress(0, false);
  if (failures.length > 0 && total > 1) {
    unlockFileQueue();
  }
  if (successResults.length > 0) {
    addToHistory(successResults);
    renderHistory();
    showToast(
      total > 1 ? buildSuccessToast(successResults) : formatSuccessMessages(successResults)
    );
  }
  // If no file went through, the selection is already exactly the files to resend.
  if (successResults.some((r) => r.filename)) {
    const remaining = [...failures.map((f) => f.file), ...unsent];
    if (remaining.length > 0) {
      setFiles(remaining);
    } else if (total > 1) {
      resetFormAfterUpload();
    } else {
      setFiles([]);
    }
  }
  if (urlVal) {
    urlInput.value = '';
  }
  updateSubmitState();
  if (failures.length > 0) {
    showStatus('error', uploadFailureMessage(failures, unsent, total));
    const reportable = failures.find((f) => f.ref);
    if (reportable) {
      appendReportLink(reportable);
    }
  } else {
    hideStatus();
  }
});

async function checkPendingShare() {
  if (!('caches' in window)) {
    return;
  }
  const cache = await caches.open('bookdrop-share');
  const response = await cache.match('/pending-share');
  if (!response) {
    return;
  }
  await cache.delete('/pending-share');
  const name = decodeURIComponent(response.headers.get('X-File-Name') || 'shared-file');
  const file = new File([await response.blob()], name, {
    type: response.headers.get('Content-Type') || 'application/octet-stream',
  });
  await handleFiles([file]);
}

function saveOptions() {
  const state = {};
  OPTIONS.forEach(({ id }) => {
    const el = document.getElementById(id);
    if (el && !el.disabled) {
      state[id] = el.checked;
    }
  });
  try {
    localStorage.setItem(OPTIONS_STORAGE_KEY, JSON.stringify(state));
  } catch {}
}

function loadSavedOptions() {
  try {
    const raw = localStorage.getItem(OPTIONS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function applyOptions(state) {
  OPTIONS.forEach(({ id }) => {
    if (id in state) {
      const el = document.getElementById(id);
      if (el) {
        el.dataset.defaultChecked = String(state[id]);
      }
      setOption(id, state[id]);
    }
  });
}

function setOption(id, checked) {
  const el = document.getElementById(id);
  if (el && el.checked !== checked) {
    el.checked = checked;
    el.dispatchEvent(new Event('change'));
  }
}

function lookupDevice(key) {
  fetch(`/device/${key}`)
    .then(function (r) {
      return r.ok ? r.json() : null;
    })
    .then(function (data) {
      detectedDevice = data?.device ?? null;
      if (!data) {
        return;
      }
      if (data.device === 'Kindle') {
        setOption('kindlegen', true);
      } else if (data.device === 'Kobo') {
        setOption('kepubify', true);
      } else if (data.device === 'Tolino') {
        setOption('kepubify', false);
        setOption('kindlegen', false);
      }
    })
    .catch(function () {});
}

document.getElementById('keyinput').addEventListener('input', function (e) {
  const key = e.target.value.trim().toUpperCase();
  detectedDevice = null;
  if (key.length === 4) {
    lookupDevice(key);
  }
});

buildOptionsGrid();
wireMutualExclusion();

(function () {
  const savedState = loadSavedOptions();
  if (savedState) {
    applyOptions(savedState);
  }
  OPTIONS.forEach(({ id }) => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('change', saveOptions);
    }
  });
})();

checkPendingShare();
renderHistory();

(function () {
  const params = new URLSearchParams(location.search);
  const urlKey = params.get('key');
  if (!urlKey) {
    return;
  }
  const input = document.getElementById('keyinput');
  if (!input) {
    return;
  }
  const trimmed = urlKey.toUpperCase().slice(0, 4);
  input.value = trimmed;
  if (trimmed.length === 4) {
    lookupDevice(trimmed);
  }
})();

// shared_url is untrusted; the server re-validates it on upload.
(function () {
  const shared = new URLSearchParams(location.search).get('shared_url');
  if (!shared) {
    return;
  }
  const input = document.getElementById('urlinput');
  if (!input) {
    return;
  }
  input.value = shared;
  updateSubmitState();
})();
