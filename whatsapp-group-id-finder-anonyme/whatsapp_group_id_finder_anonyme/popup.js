const $ = (id) => document.getElementById(id);
let lastResult = null;

function setStatus(text, type = '') {
  $('status').textContent = text || '';
  $('status').className = 'status ' + type;
}

async function copyText(text) {
  if (!text) return setStatus('Aucun ID à copier.', 'error');
  await navigator.clipboard.writeText(text);
  setStatus('ID copié : ' + text, 'ok');
}

function render(result) {
  lastResult = result || {};
  $('chatTitle').textContent = result?.currentTitle || '—';
  $('bestId').textContent = result?.best?.id || 'Aucun ID détecté';
  $('bestMeta').textContent = result?.best
    ? `Confiance : ${result.best.score} — ${result.best.reason || result.best.source || ''}`
    : '';

  const ids = result?.candidates || [];
  $('allIds').innerHTML = '';
  if (!ids.length) {
    $('allIds').textContent = 'Aucun autre ID.';
    return;
  }

  ids.slice(0, 10).forEach((c) => {
    const wrap = document.createElement('div');
    wrap.className = 'item';
    const val = document.createElement('div');
    val.className = 'value';
    val.textContent = c.id;
    const score = document.createElement('div');
    score.className = 'score';
    score.textContent = `Score : ${c.score}`;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = [c.title && `Titre: ${c.title}`, c.reason, c.source && `Source: ${c.source}`]
      .filter(Boolean)
      .join(' — ');
    const btn = document.createElement('button');
    btn.className = 'secondary';
    btn.textContent = 'Copier cet ID';
    btn.addEventListener('click', () => copyText(c.id));
    wrap.appendChild(val);
    wrap.appendChild(score);
    if (meta.textContent) wrap.appendChild(meta);
    wrap.appendChild(btn);
    $('allIds').appendChild(wrap);
  });
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'WA_GID_DETECT' });
    return true;
  } catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return true;
  }
}

async function detect() {
  $('detect').disabled = true;
  setStatus('Détection automatique en cours…');
  try {
    const tab = await getActiveTab();
    if (!tab?.id || !tab.url?.startsWith('https://web.whatsapp.com/')) {
      setStatus('Ouvre WhatsApp Web dans l’onglet actif.', 'error');
      return;
    }

    await ensureContentScript(tab.id);
    const result = await chrome.tabs.sendMessage(tab.id, { type: 'WA_GID_DETECT' });
    render(result);

    if (result?.best?.id) {
      if (result.best.score >= 1600) setStatus('ID exact chargé automatiquement depuis IndexedDB group-metadata.', 'ok');
      else setStatus('ID détecté, mais vérifie si besoin.', 'warn');
    } else {
      setStatus(result?.error || 'Aucun ID @g.us trouvé. Ouvre bien un groupe.', 'error');
    }
  } catch (e) {
    setStatus('Erreur : ' + (e?.message || String(e)), 'error');
  } finally {
    $('detect').disabled = false;
  }
}

async function togglePanel() {
  try {
    const tab = await getActiveTab();
    if (!tab?.id || !tab.url?.startsWith('https://web.whatsapp.com/')) {
      setStatus('Ouvre WhatsApp Web dans l’onglet actif.', 'error');
      return;
    }
    await ensureContentScript(tab.id);
    await chrome.tabs.sendMessage(tab.id, { type: 'WA_GID_TOGGLE_PANEL' });
    setStatus('Panneau persistant affiché/masqué dans WhatsApp Web.', 'ok');
  } catch (e) {
    setStatus('Erreur panneau : ' + (e?.message || String(e)), 'error');
  }
}

$('detect').addEventListener('click', detect);
$('copyBest').addEventListener('click', () => copyText(lastResult?.best?.id));
$('togglePanel').addEventListener('click', togglePanel);


// Important : plus besoin de cliquer. Dès que le popup s’ouvre, il lance la détection.
document.addEventListener('DOMContentLoaded', () => {
  setTimeout(detect, 100);
});
