'use strict';

// ================================================================
//  FILES — Prüfung hochgeladener Dateien (Endung und Größe)
// ================================================================

import { I18n } from './i18n.js';

const MAX_XML_SIZE  = 5 * 1024 * 1024;  // 5 MB
const MAX_CSV_SIZE  = 1 * 1024 * 1024;  // 1 MB
const MAX_JSON_SIZE = 1 * 1024 * 1024;  // 1 MB

const ALLOWED_XML_EXT  = '.xml';
const ALLOWED_CSV_EXT  = '.csv';
const ALLOWED_JSON_EXT = '.json';

function checkFile(file, allowedExt, maxBytes) {
  if (!file.name.toLowerCase().endsWith(allowedExt)) {
    alert(I18n.t('file.err.type', { ext: allowedExt.toUpperCase() }));
    return false;
  }
  if (file.size > maxBytes) {
    alert(I18n.t('file.err.size', { mb: Math.round(maxBytes / 1024 / 1024), name: file.name }));
    return false;
  }
  return true;
}

export {
  MAX_XML_SIZE, MAX_CSV_SIZE, MAX_JSON_SIZE,
  ALLOWED_XML_EXT, ALLOWED_CSV_EXT, ALLOWED_JSON_EXT,
  checkFile,
};
