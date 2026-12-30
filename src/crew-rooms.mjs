/* crew-rooms.mjs: per-seat Crew Quarters rooms on the signed-in ship shell (T513).
 *
 * Access rights (explicit, tested):
 * - Owning seat (role 'seat' and actor.name === seat): may read, add, edit, and delete items in its own room.
 *   May set visibility to 'his' (default, signed-in screens only) or 'house_pending' (asks another seat to read
 *   before House). May NEVER self-approve 'house'.
 * - Other seats and foreman (actor.name !== seat): may NEVER read private ('his') items of another room, and may
 *   NEVER add, edit, or delete another seat's items. May read 'house_pending' and 'house' items of another room,
 *   and may approve or return a 'house_pending' item via review-house (recording reviewedBy, reviewedAt, reviewedHash).
 * - Signed-in human (role 'human' via browser cookie): may read all rooms and all items on signed-in screens, and
 *   may remove any item if needed.
 * - Operational tokens (viewer, call_feed, collector, reporter): refused (403) on all crew-rooms endpoints.
 *
 * Anti-swap rule: every item stores contentHash over its text, html, link, and media sha256. Any edit that changes
 * contentHash resets visibility from 'house' back to 'his' and clears reviewedBy/reviewedAt/reviewedHash.
 *
 * Storage: lives in operational SQLite table crew_room_items (backed up in backup JSONL with crew_rooms_sha256; RULES stays 16).
 * Deleting an item removes it immediately and broadcasts onChange to every open /ship/crew stream.
 */
import { createHash, randomBytes } from 'node:crypto';
import { validName } from './state.mjs';

export const MAX_ITEMS_PER_ROOM = 60;
export const MAX_TITLE_LEN = 160;
export const MAX_BODY_LEN = 2000;
export const MAX_HTML_BYTES = 16 * 1024;
export const MAX_MEDIA_BYTES = 512 * 1024;
export const MAX_LINK_LEN = 512;
export const ROOM_KINDS = new Set(['feature', 'shelf', 'log', 'freetime', 'note', 'caption', 'touch']);
export const ROOM_TOUCHES = new Set(['lamp-glow', 'amber-glow', 'teal-glow', 'rose-glow']);
export function roomAudience(humanName = '') {
  const who = typeof humanName === 'string' && humanName.trim() ? humanName.trim() : 'the signed-in human';
  const house = 'Also on shared house screens, after another seat has read it';
  return {
    his: `Only ${who}, on their own screens`,
    house_pending: house,
    house,
  };
}
export const ALLOWED_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ITEM_ID_RE = /^r_[a-z0-9]{8,24}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

export function isValidItemId(id) {
  return typeof id === 'string' && ITEM_ID_RE.test(id);
}

export function newItemId() {
  return 'r_' + randomBytes(8).toString('hex');
}

export function computeItemHash({ kind, title, body, html, linkUrl, linkLabel, mediaSha, mediaType, mediaAlt }) {
  const payload = JSON.stringify([
    String(kind || ''),
    String(title || ''),
    String(body || ''),
    String(html || ''),
    String(linkUrl || ''),
    String(linkLabel || ''),
    String(mediaSha || ''),
    String(mediaType || ''),
    String(mediaAlt || ''),
  ]);
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function isEffectiveHouse(item) {
  return Boolean(
    item
    && item.visibility === 'house'
    && typeof item.reviewedBy === 'string'
    && item.reviewedBy.length > 0
    && item.reviewedBy !== item.seat
    && typeof item.reviewedHash === 'string'
    && item.reviewedHash === item.contentHash,
  );
}

/* Single server-side filter shared by shared stations and paired House screens:
 * only items marked for house screens and passed by another seat with an unchanged contentHash. */
export function filterHouseRoomItems(items) {
  return (Array.isArray(items) ? items : []).filter(isEffectiveHouse);
}

function cleanText(raw, max) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return null;
  if (!raw.isWellFormed() || raw.includes('\u0000')) return null;
  const s = raw.replace(/\r\n/g, '\n').replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  return s.length > max ? null : s;
}

function cleanLinkUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string' || !raw.isWellFormed() || raw.includes('\u0000')) return null;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/[\u0000-\u001f]/.test(trimmed)) return null;
  let u;
  try { u = new URL(trimmed); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname || u.username || u.password) return null;
  if (u.href.length > MAX_LINK_LEN || /[\u0000-\u001f]/.test(u.href)) return null;
  return u.href;
}

export function validateRoomItemInput(raw, { blobs, existing = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'bad_request', message: 'room item must be a JSON object' };
  }
  const kind = raw.kind !== undefined ? String(raw.kind).trim() : (existing ? existing.kind : '');
  if (!ROOM_KINDS.has(kind)) {
    return { ok: false, code: 'bad_request', message: `kind must be one of: ${[...ROOM_KINDS].join(', ')}` };
  }
  const title = raw.title !== undefined ? cleanText(raw.title, MAX_TITLE_LEN) : (existing ? existing.title : '');
  if (title === null || !title) {
    return { ok: false, code: 'bad_request', message: `title is required (1 to ${MAX_TITLE_LEN} chars)` };
  }
  const body = raw.body !== undefined ? cleanText(raw.body, MAX_BODY_LEN) : (existing ? existing.body : '');
  if (body === null) {
    return { ok: false, code: 'bad_request', message: `body must be a string up to ${MAX_BODY_LEN} chars` };
  }
  let html = existing ? existing.html : '';
  if (raw.html !== undefined) {
    if (raw.html === null || raw.html === '') {
      html = '';
    } else if (typeof raw.html !== 'string') {
      return { ok: false, code: 'bad_request', message: 'html must be a string' };
    } else if (!raw.html.isWellFormed() || raw.html.includes('\u0000')) {
      return { ok: false, code: 'bad_request', message: 'html must be valid text without zero bytes or unpaired surrogates' };
    } else if (Buffer.byteLength(raw.html, 'utf8') > MAX_HTML_BYTES) {
      return { ok: false, code: 'too_large', message: `html exceeds ${MAX_HTML_BYTES} bytes` };
    } else {
      html = raw.html;
    }
  }
  const linkUrl = raw.linkUrl !== undefined ? cleanLinkUrl(raw.linkUrl) : (existing ? existing.linkUrl : '');
  if (linkUrl === null) {
    return { ok: false, code: 'bad_request', message: 'linkUrl must be a plain http or https URL without credentials' };
  }
  const linkLabel = raw.linkLabel !== undefined ? cleanText(raw.linkLabel, 80) : (existing ? existing.linkLabel : '');
  if (linkLabel === null) {
    return { ok: false, code: 'bad_request', message: 'linkLabel must be a string up to 80 chars' };
  }

  let mediaSha = existing ? existing.mediaSha : '';
  let mediaType = existing ? existing.mediaType : '';
  let mediaAlt = existing ? existing.mediaAlt : '';
  if (raw.media === null) {
    mediaSha = '';
    mediaType = '';
    mediaAlt = '';
  } else if (raw.media !== undefined) {
    if (typeof raw.media !== 'object' || Array.isArray(raw.media)) {
      return { ok: false, code: 'bad_request', message: 'media must be { type, data, alt } or null' };
    }
    const mType = typeof raw.media.type === 'string' ? raw.media.type.trim().toLowerCase() : '';
    if (!ALLOWED_MEDIA_TYPES.has(mType)) {
      return { ok: false, code: 'bad_request', message: 'media.type must be image/jpeg, image/png, or image/webp' };
    }
    if (typeof raw.media.data !== 'string' || !raw.media.data.trim()) {
      return { ok: false, code: 'bad_request', message: 'media.data must be base64 image bytes' };
    }
    let buf;
    try { buf = Buffer.from(raw.media.data, 'base64'); } catch { return { ok: false, code: 'bad_request', message: 'invalid base64 in media.data' }; }
    if (!buf.length || buf.length > MAX_MEDIA_BYTES) {
      return { ok: false, code: 'too_large', message: `media must be 1 to ${MAX_MEDIA_BYTES} bytes` };
    }
    const mAlt = raw.media.alt !== undefined ? cleanText(raw.media.alt, 160) : '';
    if (mAlt === null) return { ok: false, code: 'bad_request', message: 'media.alt must be a string up to 160 chars' };
    const saved = blobs.put(buf);
    mediaSha = typeof saved === 'string' ? saved : (saved && saved.sha256 ? saved.sha256 : '');
    mediaType = mType;
    mediaAlt = mAlt;
  }

  let sortOrder = existing ? existing.sortOrder : 0;
  if (raw.sortOrder !== undefined && raw.sortOrder !== null) {
    if (typeof raw.sortOrder !== 'number' || !Number.isInteger(raw.sortOrder) || raw.sortOrder < -1000 || raw.sortOrder > 1000) {
      return { ok: false, code: 'bad_request', message: 'sortOrder must be an integer between -1000 and 1000' };
    }
    sortOrder = raw.sortOrder || 0;
  }

  let requestedVis = raw.visibility !== undefined ? String(raw.visibility).trim() : null;
  if (requestedVis === '') requestedVis = null;
  if (requestedVis === 'house') {
    return { ok: false, code: 'forbidden', message: 'cannot mark an item for the house directly; submit it as house_pending so another seat can read it first' };
  }
  if (requestedVis !== null && requestedVis !== 'his' && requestedVis !== 'house_pending') {
    return { ok: false, code: 'bad_request', message: 'visibility must be his or house_pending' };
  }

  const contentHash = computeItemHash({ kind, title, body, html, linkUrl, linkLabel, mediaSha, mediaType, mediaAlt });
  const contentChanged = !existing || existing.contentHash !== contentHash;

  let visibility = 'his';
  let reviewedBy = null;
  let reviewedAt = null;
  let reviewedHash = null;

  if (existing && !contentChanged) {
    if (requestedVis === null) {
      visibility = existing.visibility;
      reviewedBy = existing.reviewedBy;
      reviewedAt = existing.reviewedAt;
      reviewedHash = existing.reviewedHash;
    } else {
      visibility = requestedVis;
    }
  } else {
    // New item or changed content: unmarked defaults to 'his'; any prior house review is cleared.
    visibility = requestedVis || 'his';
  }

  return {
    ok: true,
    item: {
      kind,
      title,
      body,
      html,
      linkUrl,
      linkLabel,
      mediaSha,
      mediaType,
      mediaAlt,
      visibility,
      contentHash,
      reviewedBy,
      reviewedAt,
      reviewedHash,
      sortOrder,
    },
  };
}

export function isValidSeatRoomName(seat) {
  return typeof seat === 'string' && validName(seat);
}

export function isValidMediaSha(sha) {
  return typeof sha === 'string' && SHA_RE.test(sha);
}

function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

export function crewRoomsBackupHash(items) {
  return createHash('sha256').update(canonicalJson(Array.isArray(items) ? items : []), 'utf8').digest('hex');
}

export function validateCrewRoomBackupRow(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, message: 'row must be an object' };
  if (!isValidItemId(r.id)) return { ok: false, message: 'invalid item id' };
  if (!isValidSeatRoomName(r.seat)) return { ok: false, message: 'invalid seat name' };
  if (!ROOM_KINDS.has(r.kind)) return { ok: false, message: 'invalid item kind' };
  if (typeof r.title !== 'string' || !r.title.isWellFormed() || r.title.includes('\u0000') || !r.title.trim() || r.title.length > MAX_TITLE_LEN) return { ok: false, message: 'invalid title' };
  if (typeof r.body !== 'string' || !r.body.isWellFormed() || r.body.includes('\u0000') || r.body.length > MAX_BODY_LEN) return { ok: false, message: 'invalid body' };
  if (typeof r.html !== 'string' || !r.html.isWellFormed() || r.html.includes('\u0000') || Buffer.byteLength(r.html, 'utf8') > MAX_HTML_BYTES) return { ok: false, message: 'invalid html' };
  if (typeof r.link_url !== 'string' || (r.link_url !== '' && cleanLinkUrl(r.link_url) !== r.link_url)) return { ok: false, message: 'invalid link_url' };
  if (typeof r.link_label !== 'string' || !r.link_label.isWellFormed() || r.link_label.includes('\u0000') || r.link_label.length > 80) return { ok: false, message: 'invalid link_label' };
  if (typeof r.media_sha !== 'string' || (r.media_sha !== '' && !isValidMediaSha(r.media_sha))) return { ok: false, message: 'invalid media_sha' };
  if (typeof r.media_type !== 'string') return { ok: false, message: 'invalid media_type' };
  if (r.media_sha) {
    if (!ALLOWED_MEDIA_TYPES.has(r.media_type)) return { ok: false, message: 'invalid media_type for media_sha' };
  } else if (r.media_type !== '') {
    return { ok: false, message: 'media_type without media_sha' };
  }
  if (typeof r.media_alt !== 'string' || !r.media_alt.isWellFormed() || r.media_alt.includes('\u0000') || r.media_alt.length > 160) return { ok: false, message: 'invalid media_alt' };
  if (r.media_size !== undefined && r.media_size !== null) {
    if (!Number.isInteger(r.media_size) || r.media_size < 0 || r.media_size > MAX_MEDIA_BYTES) return { ok: false, message: 'invalid media_size' };
  }
  if (r.visibility !== 'his' && r.visibility !== 'house_pending' && r.visibility !== 'house') return { ok: false, message: 'invalid visibility' };
  const expectedHash = computeItemHash({
    kind: r.kind,
    title: r.title,
    body: r.body,
    html: r.html,
    linkUrl: r.link_url,
    linkLabel: r.link_label,
    mediaSha: r.media_sha,
    mediaType: r.media_type,
    mediaAlt: r.media_alt,
  });
  if (typeof r.content_hash !== 'string' || r.content_hash !== expectedHash) return { ok: false, message: 'content_hash does not match item content' };
  let reviewedBy = null;
  let reviewedAt = null;
  let reviewedHash = null;
  if (r.visibility === 'house') {
    if (!isValidSeatRoomName(r.reviewed_by) || r.reviewed_by === r.seat) return { ok: false, message: 'house item requires another seat as reviewed_by' };
    if (!Number.isFinite(r.reviewed_at)) return { ok: false, message: 'house item requires finite reviewed_at' };
    if (typeof r.reviewed_hash !== 'string' || r.reviewed_hash !== r.content_hash) return { ok: false, message: 'house item reviewed_hash must match content_hash' };
    reviewedBy = r.reviewed_by;
    reviewedAt = r.reviewed_at;
    reviewedHash = r.reviewed_hash;
  } else if (r.reviewed_by != null || r.reviewed_at != null || r.reviewed_hash != null) {
    return { ok: false, message: 'non-house item cannot carry review fields' };
  }
  if (!Number.isInteger(r.sort_order) || r.sort_order < -1000 || r.sort_order > 1000) return { ok: false, message: 'invalid sort_order' };
  if (!Number.isFinite(r.created_at) || !Number.isFinite(r.updated_at)) return { ok: false, message: 'invalid timestamps' };
  return {
    ok: true,
    item: {
      id: r.id,
      seat: r.seat,
      kind: r.kind,
      title: r.title,
      body: r.body,
      html: r.html,
      linkUrl: r.link_url,
      linkLabel: r.link_label,
      mediaSha: r.media_sha,
      mediaType: r.media_type,
      mediaAlt: r.media_alt,
      mediaSize: Number.isInteger(r.media_size) ? r.media_size : 0,
      visibility: r.visibility,
      contentHash: r.content_hash,
      reviewedBy,
      reviewedAt,
      reviewedHash,
      sortOrder: r.sort_order || 0,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    },
  };
}

function safeBackupStr(v, maxLen) {
  if (typeof v !== 'string') return '';
  const cleaned = v.replace(/\u0000/g, '').toWellFormed();
  return maxLen !== undefined ? cleaned.slice(0, maxLen) : cleaned;
}

function clampUtf8Bytes(s, maxBytes) {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let end = Math.min(s.length, maxBytes);
  while (end > 0 && Buffer.byteLength(s.slice(0, end), 'utf8') > maxBytes) end -= 1;
  return s.slice(0, end).toWellFormed();
}

/* Inspect every crew_room line from a verified backup without ever refusing the whole board for an item's content:
 * - Missing/unusable id, seat, or kind (or duplicate id): left out (counted and named in skipped).
 * - Content or review doesn't hold: downgraded to private ('his'), review cleared, hash freshly computed
 *   (counted and named in downgraded). */
export function inspectCrewRoomBackupRows(rows) {
  const items = [];
  const downgraded = [];
  const skipped = [];
  const seenIds = new Set();
  const list = Array.isArray(rows) ? rows : [];
  for (let i = 0; i < list.length; i += 1) {
    const r = list[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      skipped.push(`row#${i}: not an object`);
      continue;
    }
    if (!isValidItemId(r.id)) {
      skipped.push(`${typeof r.seat === 'string' && r.seat ? r.seat : '?'}/row#${i}: invalid item id`);
      continue;
    }
    if (!isValidSeatRoomName(r.seat)) {
      skipped.push(`?/${r.id}: invalid seat name`);
      continue;
    }
    if (!ROOM_KINDS.has(r.kind)) {
      skipped.push(`${r.seat}/${r.id}: invalid item kind`);
      continue;
    }
    if (seenIds.has(r.id)) {
      skipped.push(`${r.seat}/${r.id}: duplicate item id`);
      continue;
    }
    seenIds.add(r.id);

    const v = validateCrewRoomBackupRow(r);
    if (v.ok) {
      items.push(v.item);
      continue;
    }

    const title = safeBackupStr(r.title, MAX_TITLE_LEN).trim() || r.id;
    const body = safeBackupStr(r.body, MAX_BODY_LEN);
    const html = clampUtf8Bytes(safeBackupStr(r.html), MAX_HTML_BYTES);
    const linkUrl = typeof r.link_url === 'string' ? (cleanLinkUrl(r.link_url) || '') : '';
    const linkLabel = safeBackupStr(r.link_label, 80);
    const hasValidMedia = isValidMediaSha(r.media_sha) && ALLOWED_MEDIA_TYPES.has(r.media_type);
    const mediaSha = hasValidMedia ? r.media_sha : '';
    const mediaType = hasValidMedia ? r.media_type : '';
    const mediaAlt = hasValidMedia ? safeBackupStr(r.media_alt, 160) : '';
    const mediaSize = hasValidMedia && Number.isInteger(r.media_size) && r.media_size >= 0 && r.media_size <= MAX_MEDIA_BYTES ? r.media_size : 0;
    const sortOrder = Number.isInteger(r.sort_order) ? (Math.max(-1000, Math.min(1000, r.sort_order)) || 0) : 0;
    const createdAt = Number.isFinite(r.created_at) ? r.created_at : 0;
    const updatedAt = Number.isFinite(r.updated_at) ? r.updated_at : createdAt;
    const contentHash = computeItemHash({
      kind: r.kind, title, body, html, linkUrl, linkLabel, mediaSha, mediaType, mediaAlt,
    });
    items.push({
      id: r.id,
      seat: r.seat,
      kind: r.kind,
      title,
      body,
      html,
      linkUrl,
      linkLabel,
      mediaSha,
      mediaType,
      mediaAlt,
      mediaSize,
      visibility: 'his',
      contentHash,
      reviewedBy: null,
      reviewedAt: null,
      reviewedHash: null,
      sortOrder,
      createdAt,
      updatedAt,
    });
    downgraded.push(`${r.seat}/${r.id}: ${v.message}`);
  }
  return { items, downgraded, skipped };
}

export function serializeRoomItem(item, opts = {}) {
  const houseOk = isEffectiveHouse(item);
  const vis = houseOk ? 'house' : (item.visibility === 'house_pending' ? 'house_pending' : 'his');
  const aud = roomAudience(opts && opts.humanName);
  return {
    id: item.id,
    seat: item.seat,
    kind: item.kind,
    title: item.title,
    body: item.body,
    html: item.html,
    linkUrl: item.linkUrl,
    linkLabel: item.linkLabel,
    mediaSha: item.mediaSha || null,
    mediaType: item.mediaType || null,
    mediaAlt: item.mediaAlt || '',
    mediaSrc: item.mediaSha ? `/api/crew-rooms/${encodeURIComponent(item.seat)}/media/${encodeURIComponent(item.mediaSha)}` : null,
    visibility: vis,
    audience: aud[vis],
    contentHash: item.contentHash,
    reviewedBy: houseOk ? item.reviewedBy : null,
    reviewedAt: houseOk ? item.reviewedAt : null,
    sortOrder: item.sortOrder,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}
