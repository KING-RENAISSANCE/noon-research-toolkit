// In-memory, structure-preserving sanitizer, time-field detector and recursive schema scanner.

export const REDACTED = '[REDACTED]';

const SENSITIVE_HEADER_RE =
  /cookie|set-cookie|authorization|token|csrf|xsrf|session|auth|signature|api[-_]?key|^x-lat$|^x-lng$|^x-visitor-id$|^x-user|^x-customer/i;

const PII_KEY_RE =
  /^(?:e[-_]?mail|email|email_address|user_email|customer_email|contact_email|phone|phone_number|mobile|mobile_number|telephone|tel|whatsapp|address|address_line1|address_line2|street|street_address|street_name|building|building_name|apartment|apartment_number|flat|landmark|delivery_address|customer_name|first_name|last_name|full_name|recipient_name|contact_name|user_name|username|user_id|member_id|account_id|customer_id|latitude|longitude|lat|lng|lon|postcode|postal_code|zip|zip_code|zipcode|payment_card|card_number|cvv|iban|vat_number|passport|national_id)$/i;

const PII_TOKEN_HINTS = [
  'email',
  'phone',
  'mobile',
  'telephone',
  'street',
  'building',
  'apartment',
  'landmark',
  'postcode',
  'postalcode',
  'zipcode',
  'latitude',
  'longitude',
  'customer_name',
  'first_name',
  'last_name',
  'full_name',
  'contact_name',
  'recipient_name',
];

const PII_ID_RE = /^(?:user|member|account|customer)[_-]?id$/i;

const TIME_KEY_RE =
  /(?:^|[_-])(?:date|time|timestamp|created|updated|launch|release|publish|published|expiry|expires|start|end|edd|eta)(?:$|[_-])|(?:date|time|created|updated|launch|release|published|expiry|expires|start|end|edd|eta|timestamp)$/i;

// CamelCase / snake_case / kebab-case key tokenizer
function splitKeyTokens(key) {
  const joined = String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return joined ? joined.split('_') : [];
}

function normalizeKey(key) {
  return splitKeyTokens(key).join('');
}

export function isSensitiveHeader(name) {
  if (typeof name !== 'string') return false;
  return SENSITIVE_HEADER_RE.test(name);
}

export function sanitizeHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [name, value] of Object.entries(headers)) {
    if (isSensitiveHeader(name)) {
      out[name] = REDACTED;
      continue;
    }
    if (Array.isArray(value)) {
      out[name] = value.map((v) => String(v)).join(', ');
    } else if (value === null || value === undefined) {
      out[name] = '';
    } else if (typeof value === 'object') {
      out[name] = JSON.stringify(value);
    } else {
      out[name] = String(value);
    }
  }
  return out;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const COARSE_GEO_KEYS = new Set([
  'city',
  'emirate',
  'country',
  'countrycode',
  'state',
  'region',
  'area',
  'zone',
]);

function isPiiKey(key) {
  if (typeof key !== 'string') return false;
  const trimmed = key.trim();
  if (PII_KEY_RE.test(trimmed)) return true;
  if (PII_ID_RE.test(trimmed)) return true;
  const normalized = trimKey(trimmed);
  if (!normalized) return false;
  // Common camelCase concatenations such as userEmail / deliveryStreet / customerPhone
  const camelTokens = splitKeyTokens(trimmed);
  const joined = camelTokens.join('_');
  for (const hint of PII_TOKEN_HINTS) {
    if (normalized === hint.replace(/_/g, '')) return true;
    if (joined === hint) return true;
    if (joined.endsWith(`_${hint}`)) return true;
    if (/^(?:user|member|account|customer|delivery|billing|shipping|contact|recipient)_/.test(joined)) {
      const tail = joined.replace(/^(?:user|member|account|customer|delivery|billing|shipping|contact|recipient)_/, '');
      if (tail === hint || tail === 'name' || tail === 'address' || tail === 'email' || tail === 'phone') {
        return true;
      }
    }
  }
  if (/(?:^|_)(?:user|member|account|customer)(?:_|$)/.test(joined) && /(?:^|_)(?:id|name|email|phone|address|mobile)(?:_|$)/.test(joined)) {
    return true;
  }
  return false;
}

function trimKey(key) {
  return key.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

function isPiiStringValue(value) {
  if (typeof value !== 'string') return false;
  // Redact e-mail-like string values even when they appear under a generic key.
  return /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(value.trim());
}

export function sanitizeJson(value, _path = []) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return isPiiStringValue(value) ? REDACTED : value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item, index) => sanitizeJson(item, [..._path, String(index)]));
  }
  if (value instanceof Date) return value.toISOString();
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (isPiiKey(key) && (val === null || typeof val !== 'object')) {
      out[key] = val === null || val === undefined ? val : REDACTED;
      continue;
    }
    if (isPiiKey(key) && Array.isArray(val)) {
      out[key] = REDACTED;
      continue;
    }
    if (isPiiKey(key) && isPlainObject(val)) {
      // Preserve nested key structure (e.g., deliveryAddress.street) while redacting its PII leaves.
      const nested = {};
      for (const [childKey, childVal] of Object.entries(val)) {
        if (childVal === null || childVal === undefined) {
          nested[childKey] = childVal;
        } else if (COARSE_GEO_KEYS.has(normalizeKey(childKey))) {
          nested[childKey] = sanitizeJson(childVal, [..._path, key, childKey]);
        } else if (isPiiKey(childKey) || typeof childVal !== 'object') {
          nested[childKey] = REDACTED;
        } else if (Array.isArray(childVal)) {
          nested[childKey] = REDACTED;
        } else {
          nested[childKey] = sanitizeJson(childVal, [..._path, key, childKey]);
        }
      }
      out[key] = nested;
      continue;
    }
    out[key] = sanitizeJson(val, [..._path, key]);
  }
  return out;
}

const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const UNIX_SEC_MIN = 1420070400; // 2015-01-01T00:00:00Z
const UNIX_SEC_MAX = 2082758399; // 2035-12-31T23:59:59Z
const UNIX_MS_MIN = UNIX_SEC_MIN * 1000;
const UNIX_MS_MAX = Math.floor(UNIX_SEC_MAX * 1000) + 999;

const EXPLICIT_TIME_KEY_RE =
  /(?:^|_)(?:date|time|timestamp|created|updated|launch|release|publish|published|expiry|expires|start|end|edd|eta)(?:_|$)|(?:date|time|created|updated|launch|release|published|expiry|expires|start|end|edd|eta|timestamp)$/i;

function isUnixTimestampNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (!Number.isInteger(value)) return false;
  if (value >= UNIX_SEC_MIN && value <= UNIX_SEC_MAX) return true;
  if (value >= UNIX_MS_MIN && value <= UNIX_MS_MAX) return true;
  return false;
}

function isIsoDateString(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed)) return false;
  const time = Date.parse(trimmed);
  return Number.isFinite(time);
}

function isTimeKey(key) {
  if (typeof key !== 'string' || !key) return false;
  const joined = splitKeyTokens(key).join('_');
  if (/(?:^|_)(?:date|time|timestamp|created|updated|launch|release|publish|published|expiry|expires|start|end|edd|eta)(?:_|$)/.test(joined)) {
    return true;
  }
  if (/(?:date|time|created|updated|launch|release|published|expiry|expires|start|end|edd|eta|timestamp)$/.test(joined)) {
    return true;
  }
  return EXPLICIT_TIME_KEY_RE.test(key);
}

export function isTimeField(key, value) {
  if (typeof value === 'string' && isIsoDateString(value)) return true;
  if (isUnixTimestampNumber(value)) return true;
  if (!isTimeKey(key)) return false;
  if (typeof value === 'number') {
    return isUnixTimestampNumber(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return true;
    if (/^\d{10}$|^\d{13}$/.test(trimmed)) {
      const num = Number(trimmed);
      return isUnixTimestampNumber(num);
    }
    return true;
  }
  // null / undefined / booleans / objects under a time key are still time fields structurally
  return value === null || value === undefined;
}

function typeOfValue(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'string';
  return typeof value;
}

function previewValue(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') {
    return value.length > 160 ? `${value.slice(0, 157)}...` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return String(value);
    return json.length > 160 ? `${json.slice(0, 157)}...` : json;
  } catch {
    return String(value);
  }
}

function leafKeyFromPath(path) {
  const last = path.split('.').pop() || '';
  return last.replace(/\[\]/g, '');
}

export function scanSchema(samples, rootLabel = '') {
  const list = Array.isArray(samples) ? samples : [samples];
  const prefix = rootLabel ? String(rootLabel) : '';
  const rootScope = prefix || '';
  const scopeTotals = new Map();
  const leaves = new Map();

  function bumpScope(scope, count = 1) {
    scopeTotals.set(scope, (scopeTotals.get(scope) || 0) + count);
  }

  function ensureLeaf(path, scope) {
    let rec = leaves.get(path);
    if (!rec) {
      rec = {
        path,
        scope,
        types: new Set(),
        nonNullCount: 0,
        totalCount: 0,
        isTimeField: false,
        sampleValue: '',
      };
      leaves.set(path, rec);
    }
    return rec;
  }

  function recordLeaf(leafPath, scope, key, value) {
    const rec = ensureLeaf(leafPath, scope);
    const type = typeOfValue(value);
    rec.types.add(type);
    const nonNull = value !== null && value !== undefined;
    if (nonNull) {
      rec.nonNullCount += 1;
      if (!rec.sampleValue) rec.sampleValue = previewValue(value);
    } else if (!rec.sampleValue) {
      rec.sampleValue = 'null';
    }
    if (isTimeField(key, value)) rec.isTimeField = true;
  }

  function walk(value, scope, depth) {
    if (depth > 24) return;
    if (Array.isArray(value)) {
      for (const el of value) {
        if (isPlainObject(el)) {
          bumpScope(scope, 1);
          walkObject(el, scope, depth + 1);
        } else if (Array.isArray(el)) {
          bumpScope(scope, 1);
          walkArrayNested(el, scope, depth + 1);
        } else {
          bumpScope(scope, 1);
          const key = leafKeyFromPath(scope);
          recordLeaf(scope, scope, key, el);
        }
      }
      return;
    }
    if (isPlainObject(value)) {
      bumpScope(scope, 1);
      walkObject(value, scope, depth + 1);
    }
  }

  function walkArrayNested(arr, scope, depth) {
    for (const el of arr) {
      if (isPlainObject(el)) {
        bumpScope(`${scope}[]`, 1);
        walkObject(el, `${scope}[]`, depth + 1);
      } else if (Array.isArray(el)) {
        bumpScope(`${scope}[]`, 1);
        walkArrayNested(el, `${scope}[]`, depth + 1);
      } else {
        bumpScope(`${scope}[]`, 1);
        recordLeaf(`${scope}[]`, `${scope}[]`, leafKeyFromPath(scope), el);
      }
    }
  }

  function walkObject(obj, scope, depth) {
    if (depth > 24) return;
    for (const [key, val] of Object.entries(obj)) {
      const leafPath = scope ? `${scope}.${key}` : key;
      if (Array.isArray(val)) {
        // Represent the array container itself as a field in its parent scope.
        recordLeaf(leafPath, scope, key, val);
        const arrScope = `${leafPath}[]`;
        // Array element scope totals are incremented per element in walk().
        walk(val, arrScope, depth + 1);
      } else if (isPlainObject(val)) {
        // Record object container presence (types/coverage) and preserve nested scope.
        recordLeaf(leafPath, scope, key, val);
        bumpScope(leafPath, 1);
        walkObject(val, leafPath, depth + 1);
      } else {
        recordLeaf(leafPath, scope, key, val);
      }
    }
  }

  for (const sample of list) {
    if (isPlainObject(sample)) {
      bumpScope(rootScope, 1);
      walkObject(sample, rootScope, 0);
    } else if (Array.isArray(sample)) {
      bumpScope(rootScope, 1);
      walk(sample, rootScope, 0);
    } else {
      bumpScope(rootScope, 1);
      recordLeaf(rootScope || 'value', rootScope, rootScope, sample);
    }
  }

  const rows = [];
  for (const rec of leaves.values()) {
    const totalCount = scopeTotals.get(rec.scope) ?? rec.totalCount ?? 0;
    const effectiveTotal = Math.max(totalCount, rec.nonNullCount);
    const coveragePct = effectiveTotal > 0
      ? Math.round((rec.nonNullCount / effectiveTotal) * 10000) / 100
      : 0;
    rows.push({
      path: rec.path,
      types: Array.from(rec.types).sort(),
      nonNullCount: rec.nonNullCount,
      totalCount: effectiveTotal,
      coveragePct,
      isTimeField: Boolean(rec.isTimeField),
      sampleValue: rec.sampleValue,
    });
  }
  rows.sort((a, b) => a.path.localeCompare(b.path));
  return rows;
}
