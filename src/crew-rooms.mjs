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
 * Storage: lives in operational SQLite table crew_room_items (never in events, never in event backups; RULES stays 16).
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
  const s = raw.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  return s.length > max ? null : s;
}

function cleanLinkUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length > MAX_LINK_LEN || /[\u0000-\u001f]/.test(trimmed)) return null;
  let u;
  try { u = new URL(trimmed); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname || u.username || u.password) return null;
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
    sortOrder = raw.sortOrder;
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
