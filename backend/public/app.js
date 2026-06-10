(function () {
  'use strict';

  const dz = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');
  const browseBtn = document.getElementById('browseBtn');
  const targetSize = document.getElementById('targetSize');
  const presetRow = document.getElementById('presetRow');
  const codecRow = document.getElementById('codecRow');
  const jobsContainer = document.getElementById('jobs');
  let selectedCodec = 'h264';

  const ACCEPTED_EXTS = /\.(mp4|mov|m4v|mkv|webm|avi|wmv|flv|mpg|mpeg|3gp|ts|mts|m2ts|ogv)$/i;
  const MAX_BYTES = 2 * 1024 * 1024 * 1024;

  // ---- Preset chip handling -----------------------------------------------
  presetRow.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const v = chip.dataset.size;
    targetSize.value = v;
    syncChipState();
  });
  targetSize.addEventListener('input', syncChipState);

  codecRow.addEventListener('click', (e) => {
    const btn = e.target.closest('.codec-btn');
    if (!btn) return;
    selectedCodec = btn.dataset.codec;
    codecRow.querySelectorAll('.codec-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });

  function syncChipState() {
    const v = parseInt(targetSize.value, 10);
    presetRow.querySelectorAll('.chip').forEach((c) => {
      c.classList.toggle('active', parseInt(c.dataset.size, 10) === v);
    });
  }

  // ---- Dropzone interactions ----------------------------------------------
  function openPicker() { fileInput.click(); }
  dz.addEventListener('click', (e) => {
    if (e.target.closest('button.link') || e.target.closest('input')) return;
    openPicker();
  });
  browseBtn.addEventListener('click', (e) => { e.stopPropagation(); openPicker(); });
  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files[0]) handleFile(fileInput.files[0]);
    fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach((ev) => {
    dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); });
  });
  dz.addEventListener('drop', (e) => {
    const files = e.dataTransfer && e.dataTransfer.files;
    if (files && files[0]) handleFile(files[0]);
  });

  // ---- File handling -------------------------------------------------------
  function handleFile(file) {
    if (file.size > MAX_BYTES) {
      addErrorJob(file.name, `File is ${formatBytes(file.size)} — over the 2 GB limit.`);
      return;
    }
    if (!ACCEPTED_EXTS.test(file.name) && !file.type.startsWith('video/')) {
      addErrorJob(file.name, `Unsupported file type. Drop a video file.`);
      return;
    }
    const targetMB = clamp(parseInt(targetSize.value, 10) || 50, 1, 2000);
    uploadAndTrack(file, targetMB, selectedCodec);
  }

  // ---- Upload + tracking ---------------------------------------------------
  // Files are uploaded in chunks: the Cloudflare tunnel in front of this app
  // rejects any single request body over 100 MB, and source videos are
  // routinely bigger than that.
  function uploadAndTrack(file, targetMB, codec) {
    const codecLabel = codec === 'h265' ? 'H.265' : 'H.264';
    const card = createJobCard({
      name: file.name,
      meta: `${formatBytes(file.size)} → target ${targetMB} MB · ${codecLabel}`,
      initialMessage: 'Uploading…',
    });
    jobsContainer.prepend(card.root);

    let cancelled = false;
    let currentXhr = null;
    let uploadId = null;

    card.onCancel = () => {
      cancelled = true;
      if (currentXhr) { try { currentXhr.abort(); } catch {} }
      if (uploadId) fetch(`/api/upload/${encodeURIComponent(uploadId)}`, { method: 'DELETE' }).catch(() => {});
      card.remove();
    };

    function sendChunk(index, chunkBytes) {
      const start = index * chunkBytes;
      const blob = file.slice(start, Math.min(file.size, start + chunkBytes));
      const attempt = () => new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        currentXhr = xhr;
        xhr.open('POST', `/api/upload/chunk/${encodeURIComponent(uploadId)}/${index}`);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.upload.onprogress = (e) => {
          if (!e.lengthComputable) return;
          const done = (start + e.loaded) / file.size;
          card.setProgress(done * 0.35);
          card.setStatus(`Uploading… ${Math.floor(done * 100)}%`);
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) return resolve();
          let body = null;
          try { body = JSON.parse(xhr.responseText); } catch {}
          reject(new Error((body && body.error) || `Upload failed (HTTP ${xhr.status}).`));
        };
        xhr.onerror = () => reject(new Error('Upload failed (network).'));
        xhr.onabort = () => reject(Object.assign(new Error('Cancelled.'), { aborted: true }));
        xhr.send(blob);
      });
      // One retry per chunk — long uploads hit transient blips.
      return attempt().catch((err) => {
        if (err.aborted || cancelled) throw err;
        return attempt();
      });
    }

    (async () => {
      try {
        const initRes = await fetch('/api/upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: file.name, size: file.size, targetMB, codec }),
        });
        const init = await initRes.json().catch(() => null);
        if (!initRes.ok || !init || !init.uploadId) {
          throw new Error((init && init.error) || `Server error (${initRes.status})`);
        }
        uploadId = init.uploadId;
        if (cancelled) {
          fetch(`/api/upload/${encodeURIComponent(uploadId)}`, { method: 'DELETE' }).catch(() => {});
          return;
        }
        for (let i = 0; i < init.totalChunks; i++) {
          if (cancelled) return;
          await sendChunk(i, init.chunkBytes);
        }
        if (cancelled) return;
        const compRes = await fetch('/api/upload/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uploadId }),
        });
        const body = await compRes.json().catch(() => null);
        if (!compRes.ok || !body || !body.jobId) {
          throw new Error((body && body.error) || `Server error (${compRes.status})`);
        }
        uploadId = null; // finalized server-side; nothing left to cancel
        card.setStatus('Queued…');
        card.setProgress(0.36);
        pollJob(body.jobId, card, { inputSize: file.size, targetMB });
      } catch (err) {
        if (!cancelled) card.fail(err.message || 'Upload failed.');
      }
    })();
  }

  function pollJob(id, card, ctx) {
    let stopped = false;
    let timer = null;
    let backoff = 800;

    async function tick() {
      if (stopped) return;
      try {
        const res = await fetch(`/api/jobs/${id}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        if (j.state === 'running' || j.state === 'queued') {
          const p = 0.36 + (j.progress || 0) * 0.62;
          card.setProgress(p);
          card.setStatus(j.message || 'Working…');
          backoff = j.state === 'running' ? 800 : 1500;
        } else if (j.state === 'done') {
          card.complete({
            id,
            outputName: j.outputName,
            outputSize: j.outputSize,
            inputSize: ctx.inputSize,
          });
          stopped = true;
          return;
        } else if (j.state === 'failed') {
          card.fail(j.error || 'Conversion failed.');
          stopped = true;
          return;
        }
      } catch (err) {
        backoff = Math.min(backoff * 1.5, 4000);
        card.setStatus(`Reconnecting…`);
      }
      timer = setTimeout(tick, backoff);
    }
    tick();
    card.onCancel = async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      try { await fetch(`/api/jobs/${id}`, { method: 'DELETE' }); } catch {}
      card.remove();
    };
  }

  // ---- Card rendering ------------------------------------------------------
  function createJobCard({ name, meta, initialMessage }) {
    const root = el('div', 'job');
    root.innerHTML = `
      <div class="job-head">
        <div class="job-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M15.75 10.5l4.72-4.72a.75.75 0 011.28.53v11.38a.75.75 0 01-1.28.53l-4.72-4.72M4.5 18.75h9a2.25 2.25 0 002.25-2.25v-9A2.25 2.25 0 0013.5 5.25h-9A2.25 2.25 0 002.25 7.5v9a2.25 2.25 0 002.25 2.25z"/></svg>
        </div>
        <div style="flex:1;min-width:0;">
          <div class="job-title" title="${escapeAttr(name)}">${escapeHtml(name)}</div>
          <div class="job-meta">${escapeHtml(meta)}</div>
        </div>
        <div class="job-actions">
          <button type="button" class="btn danger" data-act="cancel">Cancel</button>
        </div>
      </div>
      <div class="progress"><div class="progress-bar"></div></div>
      <div class="job-status">
        <span class="msg">${escapeHtml(initialMessage)}</span>
        <span class="pct">0%</span>
      </div>
    `;

    const bar = root.querySelector('.progress-bar');
    const progress = root.querySelector('.progress');
    const msg = root.querySelector('.msg');
    const pct = root.querySelector('.pct');
    const actions = root.querySelector('.job-actions');

    const api = {
      root,
      onCancel: null,
      setProgress(p) {
        p = Math.max(0, Math.min(1, p));
        bar.style.width = `${(p * 100).toFixed(1)}%`;
        pct.textContent = `${Math.floor(p * 100)}%`;
        progress.classList.remove('indeterminate');
      },
      setStatus(m) { msg.textContent = m; },
      complete({ id, outputName, outputSize, inputSize }) {
        root.classList.add('done');
        bar.style.width = '100%';
        pct.textContent = '100%';
        let savings = '';
        if (inputSize && outputSize) {
          const pctSaved = Math.max(0, 100 - (outputSize / inputSize) * 100);
          savings = `<span class="savings">↓ ${pctSaved.toFixed(0)}% smaller</span>`;
        }
        msg.innerHTML = `Done — ${formatBytes(outputSize)}${savings}`;
        actions.innerHTML = `
          <a class="btn primary" href="/api/download/${encodeURIComponent(id)}" download="${escapeAttr(outputName || 'output.mp4')}">Download</a>
          <button type="button" class="btn" data-act="dismiss">Dismiss</button>
        `;
        actions.querySelector('[data-act="dismiss"]').addEventListener('click', async () => {
          try { await fetch(`/api/jobs/${id}`, { method: 'DELETE' }); } catch {}
          root.remove();
        });
      },
      fail(message) {
        root.classList.add('failed');
        progress.classList.remove('indeterminate');
        bar.style.width = '100%';
        msg.textContent = 'Failed';
        pct.textContent = '';
        const err = el('div', 'error-box');
        err.textContent = message;
        root.appendChild(err);
        actions.innerHTML = `<button type="button" class="btn" data-act="dismiss">Dismiss</button>`;
        actions.querySelector('[data-act="dismiss"]').addEventListener('click', () => root.remove());
      },
      remove() { root.remove(); },
    };

    actions.querySelector('[data-act="cancel"]').addEventListener('click', () => {
      if (api.onCancel) api.onCancel();
      else root.remove();
    });

    progress.classList.add('indeterminate');
    return api;
  }

  function addErrorJob(name, message) {
    const card = createJobCard({ name, meta: '', initialMessage: 'Rejected' });
    jobsContainer.prepend(card.root);
    card.fail(message);
  }

  // ---- Utils ---------------------------------------------------------------
  function el(tag, cls) { const e = document.createElement(tag); if (cls) e.className = cls; return e; }
  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
  function formatBytes(b) {
    if (b == null) return '—';
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
    return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  function escapeAttr(s) { return escapeHtml(s); }
})();
