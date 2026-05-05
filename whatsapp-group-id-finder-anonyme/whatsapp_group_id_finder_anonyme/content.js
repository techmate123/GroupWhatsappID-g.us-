(() => {
  const ID_RE = /(?:\d{5,}-\d+|\d{10,})@g\.us/gi;
  let lastResult = null;
  let lastTitle = '';
  let autoTimer = null;
  let observer = null;

  const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  const norm = (v) => clean(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  function getCurrentTitle() {
    const selectors = [
      '[data-testid="conversation-info-header-chat-title"]',
      '[data-testid="conversation-info-header"] [title]',
      '#main header span[title]',
      '#main header span[dir="auto"]'
    ];

    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        const t = clean(el.getAttribute('title') || el.textContent);
        if (t && !/@g\.us/i.test(t) && t.length > 1 && t.length < 160) return t;
      }
    }

    const input = document.querySelector('[data-testid="conversation-compose-box-input"][aria-label]');
    const label = input?.getAttribute('aria-label') || '';
    const m = label.match(/groupe\s+(.+)$/i);
    if (m) return clean(m[1]);

    return '';
  }

  function extractIdFromAny(value) {
    let str = '';
    try { str = typeof value === 'string' ? value : JSON.stringify(value || {}); } catch { str = String(value || ''); }
    return (str.match(ID_RE) || [])[0] || null;
  }

  function candidate(id, title, source, reason, score, extra = {}) {
    return { id, title: clean(title), source, reason, score, ...extra };
  }

  async function openDb(dbName) {
    return new Promise((resolve) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
  }

  async function scanGroupMetadataExact(currentTitle) {
    const out = [];
    if (!indexedDB?.databases || !currentTitle) return out;

    const dbNames = (await indexedDB.databases().catch(() => []))
      .map(d => d.name)
      .filter(Boolean);

    const orderedDbNames = ['model-storage', ...dbNames.filter(n => n !== 'model-storage')];
    const nCurrent = norm(currentTitle);

    for (const dbName of orderedDbNames) {
      const db = await openDb(dbName);
      if (!db) continue;
      const storeNames = Array.from(db.objectStoreNames || []);
      const orderedStores = ['group-metadata', ...storeNames.filter(s => s !== 'group-metadata')];

      for (const storeName of orderedStores) {
        if (!db.objectStoreNames.contains(storeName)) continue;

        await new Promise((resolve) => {
          let tx;
          try { tx = db.transaction(storeName, 'readonly'); }
          catch { return resolve(); }

          const store = tx.objectStore(storeName);
          const req = store.openCursor();
          req.onerror = () => resolve();
          tx.onerror = () => resolve();
          tx.oncomplete = () => resolve();

          req.onsuccess = (ev) => {
            const cursor = ev.target.result;
            if (!cursor) return resolve();

            const value = cursor.value || {};
            const key = cursor.key;
            const subject = clean(value.subject || value.name || value.title || value.formattedTitle || value.displayName || '');
            const id = extractIdFromAny(value.id) || extractIdFromAny(key) || extractIdFromAny(value);

            if (id && subject) {
              const nSubject = norm(subject);
              if (nSubject === nCurrent) {
                out.push(candidate(
                  id,
                  subject,
                  `IndexedDB:${dbName}/${storeName}`,
                  'Correspondance exacte subject = titre du groupe ouvert',
                  dbName === 'model-storage' && storeName === 'group-metadata' ? 2000 : 1000,
                  { key: String(key), size: value.size || null, creation: value.creation || null }
                ));
              } else if (nSubject.includes(nCurrent) || nCurrent.includes(nSubject)) {
                out.push(candidate(
                  id,
                  subject,
                  `IndexedDB:${dbName}/${storeName}`,
                  'Correspondance partielle subject / titre du groupe ouvert',
                  dbName === 'model-storage' && storeName === 'group-metadata' ? 1600 : 850,
                  { key: String(key), size: value.size || null, creation: value.creation || null }
                ));
              }
            }

            cursor.continue();
          };
        });
      }

      db.close();
      if (out.some(x => x.score >= 2000)) break;
    }

    return out;
  }

  async function fallbackScan(currentTitle) {
    const found = new Map();
    const titleNorm = norm(currentTitle);
    if (!indexedDB?.databases) return [];

    const dbs = await indexedDB.databases().catch(() => []);
    for (const info of dbs || []) {
      if (!info.name) continue;
      const db = await openDb(info.name);
      if (!db) continue;

      for (const storeName of Array.from(db.objectStoreNames || [])) {
        await new Promise((resolve) => {
          let count = 0;
          let tx;
          try { tx = db.transaction(storeName, 'readonly'); }
          catch { return resolve(); }

          const store = tx.objectStore(storeName);
          const req = store.openCursor();
          req.onerror = () => resolve();
          tx.onerror = () => resolve();
          tx.oncomplete = () => resolve();
          req.onsuccess = (ev) => {
            const cursor = ev.target.result;
            if (!cursor || count++ > 7000) return resolve();

            let str = '';
            try { str = JSON.stringify(cursor.value || {}); } catch {}
            const ids = str.match(ID_RE) || [];
            if (ids.length) {
              let score = 20;
              if (titleNorm && norm(str).includes(titleNorm)) score += 250;
              if (storeName === 'group-metadata') score += 200;
              for (const id of ids) {
                const prev = found.get(id);
                if (!prev || prev.score < score) {
                  found.set(id, candidate(id, '', `IndexedDB:${info.name}/${storeName}`, 'Fallback scan', score));
                }
              }
            }
            cursor.continue();
          };
        });
      }
      db.close();
    }

    return Array.from(found.values());
  }

  async function detectGroupId() {
    const currentTitle = getCurrentTitle();
    const exact = await scanGroupMetadataExact(currentTitle);
    const fallback = exact.length ? [] : await fallbackScan(currentTitle);

    const dedup = new Map();
    for (const c of [...exact, ...fallback]) {
      const prev = dedup.get(c.id);
      if (!prev || c.score > prev.score) dedup.set(c.id, c);
    }

    const candidates = Array.from(dedup.values())
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

    const result = {
      currentTitle,
      best: candidates[0] || null,
      candidates,
      error: candidates.length ? null : 'Aucun ID trouvé dans model-storage > group-metadata.'
    };
    lastResult = result;
    renderPanel(result);
    return result;
  }

  function ensurePanel() {
    let panel = document.getElementById('wa-gid-finder-panel');
    if (panel) return panel;

    panel = document.createElement('div');
    panel.id = 'wa-gid-finder-panel';
    panel.innerHTML = `
      <div class="wa-gid-head">
        <strong>WhatsApp Group ID Finder</strong>
        <button id="wa-gid-min" title="Réduire">−</button>
        <button id="wa-gid-close" title="Masquer">×</button>
      </div>
      <div class="wa-gid-body">
        <div class="wa-gid-label">Groupe ouvert</div>
        <div id="wa-gid-title" class="wa-gid-title">Détection…</div>
        <div class="wa-gid-label">ID détecté</div>
        <div id="wa-gid-id" class="wa-gid-id">—</div>
        <div id="wa-gid-meta" class="wa-gid-meta"></div>
        <button id="wa-gid-copy" class="wa-gid-primary">Copier l’ID</button>
        <button id="wa-gid-refresh" class="wa-gid-secondary">Rafraîchir</button>
        <div id="wa-gid-status" class="wa-gid-status">Détection automatique active.</div>
      </div>
    `;

    const style = document.createElement('style');
    style.id = 'wa-gid-finder-style';
    style.textContent = `
      #wa-gid-finder-panel { position: fixed; right: 18px; bottom: 18px; z-index: 2147483647; width: 310px; background: #fff; color: #111; border: 1px solid #d7d7d7; border-radius: 12px; box-shadow: 0 8px 30px rgba(0,0,0,.18); font-family: Arial, sans-serif; overflow: hidden; }
      #wa-gid-finder-panel .wa-gid-head { background: #128c7e; color: #fff; padding: 10px 12px; display: flex; align-items: center; gap: 8px; }
      #wa-gid-finder-panel .wa-gid-head strong { flex: 1; font-size: 14px; }
      #wa-gid-finder-panel .wa-gid-head button { border: 0; background: rgba(255,255,255,.2); color: #fff; width: 26px; height: 26px; border-radius: 7px; cursor: pointer; font-weight: bold; }
      #wa-gid-finder-panel .wa-gid-body { padding: 12px; }
      #wa-gid-finder-panel.wa-gid-collapsed .wa-gid-body { display: none; }
      #wa-gid-finder-panel .wa-gid-label { font-size: 11px; color: #666; margin: 8px 0 4px; }
      #wa-gid-finder-panel .wa-gid-title { font-size: 13px; font-weight: 700; word-break: break-word; }
      #wa-gid-finder-panel .wa-gid-id { font-family: Consolas, monospace; font-size: 13px; word-break: break-all; background: #f2f2f2; padding: 8px; border-radius: 8px; }
      #wa-gid-finder-panel .wa-gid-meta, #wa-gid-finder-panel .wa-gid-status { font-size: 11px; color: #666; margin-top: 6px; line-height: 1.35; }
      #wa-gid-finder-panel button.wa-gid-primary, #wa-gid-finder-panel button.wa-gid-secondary { width: 100%; margin-top: 8px; padding: 9px 10px; border: 0; border-radius: 8px; cursor: pointer; font-weight: 700; }
      #wa-gid-finder-panel button.wa-gid-primary { background: #128c7e; color: #fff; }
      #wa-gid-finder-panel button.wa-gid-secondary { background: #e9e9e9; color: #111; }
    `;
    document.documentElement.appendChild(style);
    document.documentElement.appendChild(panel);

    panel.querySelector('#wa-gid-refresh').addEventListener('click', () => detectGroupId());
    panel.querySelector('#wa-gid-copy').addEventListener('click', async () => {
      const id = lastResult?.best?.id;
      const status = panel.querySelector('#wa-gid-status');
      if (!id) { status.textContent = 'Aucun ID à copier.'; return; }
      try {
        await navigator.clipboard.writeText(id);
        status.textContent = 'ID copié : ' + id;
      } catch {
        status.textContent = 'Copie impossible. Sélectionne l’ID manuellement.';
      }
    });
    panel.querySelector('#wa-gid-min').addEventListener('click', () => panel.classList.toggle('wa-gid-collapsed'));
    panel.querySelector('#wa-gid-close').addEventListener('click', () => { panel.style.display = 'none'; });

    return panel;
  }

  function showPanel() {
    const panel = ensurePanel();
    panel.style.display = 'block';
    return panel;
  }

  function togglePanel() {
    const panel = ensurePanel();
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
    if (panel.style.display !== 'none') detectGroupId();
  }

  function renderPanel(result) {
    const panel = ensurePanel();
    const title = panel.querySelector('#wa-gid-title');
    const id = panel.querySelector('#wa-gid-id');
    const meta = panel.querySelector('#wa-gid-meta');
    const status = panel.querySelector('#wa-gid-status');

    title.textContent = result?.currentTitle || '—';
    id.textContent = result?.best?.id || 'Aucun ID détecté';
    meta.textContent = result?.best ? `${result.best.reason || ''} — ${result.best.source || ''}` : '';
    status.textContent = result?.best?.id ? 'ID chargé automatiquement.' : (result?.error || 'Ouvre un groupe WhatsApp.');
  }

  function startAutoDetection() {
    showPanel();
    detectGroupId();

    if (autoTimer) clearInterval(autoTimer);
    autoTimer = setInterval(async () => {
      const t = getCurrentTitle();
      if (t && t !== lastTitle) {
        lastTitle = t;
        await detectGroupId();
      }
    }, 1200);

    if (!observer) {
      observer = new MutationObserver(() => {
        const t = getCurrentTitle();
        if (t && t !== lastTitle) {
          lastTitle = t;
          detectGroupId();
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === 'WA_GID_DETECT') {
      detectGroupId().then(sendResponse);
      return true;
    }
    if (msg?.type === 'WA_GID_TOGGLE_PANEL') {
      togglePanel();
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === 'WA_GID_SHOW_PANEL') {
      showPanel();
      detectGroupId().then(sendResponse);
      return true;
    }
  });

    setTimeout(startAutoDetection, 1500);
})();
