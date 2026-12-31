/* paste.mjs: shared client-side clipboard image paste helper (Ctrl+V and Android long-press Paste).
 *
 * Security & privacy invariants:
 * - Zero new server endpoints: sends pasted images strictly through existing /api/intake or
 *   /api/tickets/:id/upload endpoints (same human session, same-origin check, same 8 MB / file-count limits).
 * - Zero CSP relaxation: thumbnail previews render onto local <canvas> via createImageBitmap(file)
 *   (no blob: or data: img-src required).
 * - Accepts only PNG, JPEG, GIF, and WebP images (no SVG or arbitrary MIME types).
 * - Pasted text stays text; mixed text + image keeps both; shared station screens ignore pasted images.
 * - If sending fails, both text and pasted image(s) remain intact in the box for retry or removal.
 */

export const PASTE_CSS = `
.paste-tray{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px;min-width:0}
.paste-tray[hidden]{display:none!important}
.paste-chip{display:flex;align-items:center;gap:8px;padding:6px 6px 6px 8px;border:1px solid var(--line,rgba(212,168,83,.4));border-radius:10px;background:var(--surface,#132138);color:var(--ink,#eef3fb);max-width:100%;min-width:0}
.paste-thumb{width:56px;height:56px;border-radius:6px;border:1px solid var(--line,rgba(212,168,83,.35));background:var(--bg,#0b1526);flex:none;display:block}
.paste-meta{display:flex;flex-direction:column;gap:2px;min-width:0;max-width:14rem}
.paste-name{font-size:13px;font-weight:600;color:var(--ink,#eef3fb);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.paste-size{font-size:12px;color:var(--muted,#95a8c5);white-space:nowrap}
.paste-rm{min-width:44px;min-height:44px;width:44px;height:44px;padding:0;border-radius:8px;border:1px solid var(--line,rgba(212,168,83,.4));background:var(--bg,#0f172a);color:var(--ink,#eef3fb);font-size:20px;line-height:1;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;flex:none}
.paste-rm:hover{border-color:var(--bad,#f0a29b);color:var(--bad,#f0a29b)}
.paste-err{margin:4px 0 0;font-size:13px;color:var(--bad,#fca5a5);overflow-wrap:anywhere}
.paste-err[hidden]{display:none!important}
`.trim();

export const CLIENT_PASTE_JS = `
  var PASTE_MAX_BYTES = 8 * 1024 * 1024;
  var PASTE_ALLOWED = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
  };
  var pasteSeq = 0;
  var pasteTrays = [];
  var pasteUploading = 0;

  function pasteAnyWaitingOrUploading() {
    if (pasteUploading > 0) return true;
    for (var i = 0; i < pasteTrays.length; i += 1) {
      var entry = pasteTrays[i];
      if (entry && entry.input && entry.input.isConnected && entry.ctrl && entry.ctrl.hasUnuploaded()) return true;
    }
    return false;
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !window._musterPasteBeforeUnload) {
    window._musterPasteBeforeUnload = true;
    window.addEventListener('beforeunload', function(ev) {
      if (pasteAnyWaitingOrUploading()) {
        ev.preventDefault();
        ev.returnValue = '';
      }
    });
  }

  function pasteFmtSize(n) {
    var v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1048576) return Math.max(1, Math.round(v / 1024)) + ' KB';
    return (v / 1048576).toFixed(1) + ' MB';
  }

  function pasteCleanName(rawName, ext) {
    var n = typeof rawName === 'string' ? rawName.trim() : '';
    var generic = !n || /^image\\.(png|jpe?g|gif|webp)$/i.test(n) || /^pasted[-_ ]?image/i.test(n);
    if (!generic) {
      var safe = n.replace(/[\\u0000-\\u001f\\u007f-\\u009f\\\\/]/g, '_').slice(0, 120);
      if (safe) return safe;
    }
    pasteSeq += 1;
    var d = new Date();
    var p2 = function(x) { return (x < 10 ? '0' : '') + x; };
    var stamp = d.getUTCFullYear() + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) + '-' + p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + p2(d.getUTCSeconds());
    return 'pasted-' + stamp + (pasteSeq > 1 ? '-' + pasteSeq : '') + ext;
  }

  function extractPastedImages(dt) {
    var out = { images: [], rejected: [], hasText: false };
    if (!dt) return out;
    try {
      var plain = typeof dt.getData === 'function' ? dt.getData('text/plain') : '';
      if (plain && plain.length > 0) out.hasText = true;
    } catch (_) {}
    var rawFiles = [];
    if (dt.items && dt.items.length) {
      for (var i = 0; i < dt.items.length; i += 1) {
        var it = dt.items[i];
        if (!it) continue;
        if (it.kind === 'file') {
          var f = typeof it.getAsFile === 'function' ? it.getAsFile() : null;
          if (f) rawFiles.push(f);
        }
      }
    }
    if (!rawFiles.length && dt.files && dt.files.length) {
      for (var j = 0; j < dt.files.length; j += 1) {
        if (dt.files[j]) rawFiles.push(dt.files[j]);
      }
    }
    for (var k = 0; k < rawFiles.length; k += 1) {
      var file = rawFiles[k];
      var rawType = String(file.type || '').split(';')[0].trim().toLowerCase();
      if (!rawType.startsWith('image/')) continue;
      var ext = Object.prototype.hasOwnProperty.call(PASTE_ALLOWED, rawType) ? PASTE_ALLOWED[rawType] : '';
      if (!ext) {
        out.rejected.push('Only PNG, JPEG, GIF, or WebP pictures can be pasted.');
        continue;
      }
      var normType = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
      if (!file.size || file.size < 1) {
        out.rejected.push('That picture is empty.');
        continue;
      }
      if (file.size > PASTE_MAX_BYTES) {
        out.rejected.push((file.name || 'Picture') + ' is over 8 MB.');
        continue;
      }
      out.images.push({
        file: file,
        name: pasteCleanName(file.name, ext),
        type: normType,
        size: file.size,
        uploaded: false,
      });
    }
    return out;
  }

  function drawPasteThumb(canvas, file) {
    if (!canvas || !file || typeof createImageBitmap !== 'function') return;
    createImageBitmap(file).then(function(bmp) {
      try {
        var ctx = canvas.getContext('2d');
        if (!ctx || !bmp.width || !bmp.height) return;
        var cw = canvas.width;
        var ch = canvas.height;
        var scale = Math.max(cw / bmp.width, ch / bmp.height);
        var dw = bmp.width * scale;
        var dh = bmp.height * scale;
        var dx = (cw - dw) / 2;
        var dy = (ch - dh) / 2;
        ctx.clearRect(0, 0, cw, ch);
        ctx.drawImage(bmp, dx, dy, dw, dh);
      } finally {
        if (typeof bmp.close === 'function') bmp.close();
      }
    }).catch(function() {});
  }

  function attachPasteTray(inputEl, opts) {
    if (!inputEl || inputEl._pasteTray) return inputEl ? inputEl._pasteTray : null;
    var cfg = opts || {};
    var maxCount = cfg.maxCount || 10;
    var items = [];
    var lastPasteAt = 0;

    var tray = document.createElement('div');
    tray.className = 'paste-tray';
    tray.hidden = true;
    tray.setAttribute('aria-label', 'Pasted pictures');

    var errEl = document.createElement('p');
    errEl.className = 'paste-err';
    errEl.hidden = true;
    errEl.setAttribute('role', 'alert');

    var anchor = cfg.afterEl || inputEl;
    if (anchor.parentNode) {
      anchor.parentNode.insertBefore(tray, anchor.nextSibling);
      anchor.parentNode.insertBefore(errEl, tray.nextSibling);
    }

    function setErr(msg) {
      errEl.textContent = msg || '';
      errEl.hidden = !msg;
      if (msg && typeof cfg.onError === 'function') cfg.onError(msg);
    }

    function notifyChange() {
      tray.hidden = items.length === 0;
      if (typeof cfg.onChange === 'function') cfg.onChange(items);
    }

    function renderTray() {
      tray.textContent = '';
      for (var i = 0; i < items.length; i += 1) {
        (function(item) {
          var chip = document.createElement('div');
          chip.className = 'paste-chip';
          var cv = document.createElement('canvas');
          cv.className = 'paste-thumb';
          cv.width = 112;
          cv.height = 112;
          cv.setAttribute('aria-hidden', 'true');
          drawPasteThumb(cv, item.file);
          chip.appendChild(cv);

          var meta = document.createElement('span');
          meta.className = 'paste-meta';
          var nm = document.createElement('span');
          nm.className = 'paste-name';
          nm.textContent = item.name;
          var sz = document.createElement('span');
          sz.className = 'paste-size';
          sz.textContent = pasteFmtSize(item.size) + (item.uploaded ? ' · uploaded (on ticket)' : '');
          meta.appendChild(nm);
          meta.appendChild(sz);
          chip.appendChild(meta);

          if (!item.uploaded) {
            var rm = document.createElement('button');
            rm.type = 'button';
            rm.className = 'paste-rm';
            rm.textContent = '\\u00d7';
            rm.setAttribute('aria-label', 'Remove ' + item.name);
            rm.addEventListener('click', function() {
              if (item.uploaded) return;
              var idx = items.indexOf(item);
              if (idx >= 0) items.splice(idx, 1);
              setErr('');
              renderTray();
              notifyChange();
            });
            chip.appendChild(rm);
          }
          tray.appendChild(chip);
        })(items[i]);
      }
      notifyChange();
    }

    function handleTransfer(dt, ev, fromBeforeInput) {
      if (typeof cfg.isStation === 'function' && cfg.isStation()) return;
      var parsed = extractPastedImages(dt);
      if (!parsed.images.length && !parsed.rejected.length) return;
      if (fromBeforeInput && Date.now() - lastPasteAt < 250) return;
      if (!fromBeforeInput) lastPasteAt = Date.now();
      if (!parsed.hasText && ev && typeof ev.preventDefault === 'function') {
        ev.preventDefault();
      }
      if (parsed.rejected.length && !parsed.images.length) {
        setErr(parsed.rejected[0]);
        return;
      }
      var errMsg = parsed.rejected.length ? parsed.rejected[0] : '';
      for (var i = 0; i < parsed.images.length; i += 1) {
        if (items.length >= maxCount) {
          errMsg = 'At most ' + maxCount + ' pictures at a time.';
          break;
        }
        items.push(parsed.images[i]);
      }
      setErr(errMsg);
      renderTray();
    }

    inputEl.addEventListener('paste', function(ev) {
      handleTransfer(ev.clipboardData, ev, false);
    });
    inputEl.addEventListener('beforeinput', function(ev) {
      if (ev && ev.inputType === 'insertFromPaste' && ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length) {
        handleTransfer(ev.dataTransfer, ev, true);
      }
    });

    var ctrl = {
      items: items,
      tray: tray,
      hasPending: function() { return items.length > 0; },
      hasUnuploaded: function() { return items.some(function(it) { return !it.uploaded; }); },
      clear: function() {
        items.length = 0;
        setErr('');
        renderTray();
      },
      restore: function(saved) {
        if (!saved || !saved.length) return;
        for (var i = 0; i < saved.length && items.length < maxCount; i += 1) {
          items.push(saved[i]);
        }
        setErr('');
        renderTray();
      },
      setError: setErr,
      toBase64List: async function() {
        var list = [];
        for (var i = 0; i < items.length; i += 1) {
          var it = items[i];
          var buf = new Uint8Array(await it.file.arrayBuffer());
          var s = '';
          for (var j = 0; j < buf.length; j += 32768) {
            s += String.fromCharCode.apply(null, buf.subarray(j, j + 32768));
          }
          list.push({ name: it.name, type: it.type, data: btoa(s) });
        }
        return list;
      },
      uploadAll: async function(uploadUrl, uOpts) {
        var uo = uOpts || {};
        if (!items.length) return 0;
        var sent = 0;
        pasteUploading += 1;
        try {
          for (var i = 0; i < items.length; i += 1) {
            var it = items[i];
            if (it.uploaded) continue;
            if (typeof uo.onProgress === 'function') uo.onProgress(i + 1, items.length, it);
            var sep = uploadUrl.indexOf('?') >= 0 ? '&' : '?';
            var url = uploadUrl + sep + 'name=' + encodeURIComponent(it.name) + (uo.quiet ? '&quiet=1' : '');
            var r;
            try {
              r = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': it.type || 'application/octet-stream' },
                body: it.file,
              });
            } catch (_) {
              throw new Error('Could not reach the board while uploading ' + it.name + '.');
            }
            var j = {};
            try { j = await r.json(); } catch (_) {}
            if (!r.ok) {
              throw new Error(it.name + ': ' + (j.message || ('refused (' + r.status + ')')));
            }
            it.uploaded = true;
            sent += 1;
            renderTray();
          }
        } finally {
          pasteUploading = Math.max(0, pasteUploading - 1);
        }
        return sent;
      },
    };
    inputEl._pasteTray = ctrl;
    pasteTrays = pasteTrays.filter(function(e) { return e && e.input && e.input.isConnected; });
    pasteTrays.push({ input: inputEl, ctrl: ctrl });
    return ctrl;
  }
`;
