// sidepanel.js — Lógica do painel lateral (ChatGPT + DeepSeek)

const URLS = {
  gemini:   'https://gemini.google.com/app',
  chatgpt:  'https://chatgpt.com/',
  deepseek: 'https://chat.deepseek.com/',
  claude:   'https://claude.ai/new',
  metaai:   'https://www.meta.ai/',
  transcripts: null, // Aba nativa (Gerenciador de Transcrições)
  aistudio: 'https://aistudio.google.com/live'
};

const iframes  = {
  gemini:   document.getElementById('gemini-iframe'),
  chatgpt:  document.getElementById('chatgpt-iframe'),
  deepseek: document.getElementById('deepseek-iframe'),
  claude:   document.getElementById('claude-iframe'),
  metaai:   document.getElementById('metaai-iframe'),
  aistudio: document.getElementById('aistudio-iframe')
};

const loadings = {
  gemini:   document.getElementById('gemini-loading'),
  chatgpt:  document.getElementById('chatgpt-loading'),
  deepseek: document.getElementById('deepseek-loading'),
  claude:   document.getElementById('claude-loading'),
  metaai:   document.getElementById('metaai-loading'),
  aistudio: document.getElementById('aistudio-loading')
};

const loaded = { gemini: false, chatgpt: false, deepseek: false, claude: false, metaai: false, transcripts: true, aistudio: false };
let activeTab = 'gemini';

// ── Loading helpers ──────────────────────────────────────────
function hideLoading(key) { if (loadings[key]) loadings[key].classList.add('hidden'); }
function showLoading(key) { if (loadings[key]) loadings[key].classList.remove('hidden'); }

// ── Carregar iframe ──────────────────────────────────────────
function loadFrame(key) {
  if (loaded[key]) return;
  if (!URLS[key]) { loaded[key] = true; return; } // Aba nativa
  loaded[key] = true;

  var iframe = iframes[key];
  if (!iframe) return;

  iframe.addEventListener('load', function () {
    setTimeout(function () { hideLoading(key); }, 600);
  });

  setTimeout(function () { hideLoading(key); }, 6000);

  iframe.src = URLS[key];
}

// ── Trocar aba ───────────────────────────────────────────────
function switchTab(key) {
  if (!(key in URLS)) return;
  if (key === activeTab) {
    loadFrame(key);
    return;
  }

  var allTabs   = document.querySelectorAll('.sp-tab');
  var allFrames = document.querySelectorAll('.sp-frame');

  for (var i = 0; i < allTabs.length; i++)   allTabs[i].classList.remove('active');
  for (var i = 0; i < allFrames.length; i++) allFrames[i].classList.remove('active');

  var tabEl = document.getElementById('tab-' + key);
  var frameEl = document.getElementById('frame-' + key);
  if (tabEl) tabEl.classList.add('active');
  if (frameEl) frameEl.classList.add('active');
  activeTab = key;
  loadFrame(key);
  if (key === 'transcripts') {
    renderTranscriptsList();
  }
}

// ── Clique nas abas ──────────────────────────────────────────
var tabButtons = document.querySelectorAll('.sp-tab');
for (var i = 0; i < tabButtons.length; i++) {
  (function (tab) {
    tab.addEventListener('click', function () {
      switchTab(tab.getAttribute('data-frame'));
    });
  })(tabButtons[i]);
}

// ── Botões de recarregar ─────────────────────────────────────
var reloadButtons = document.querySelectorAll('[data-reload]');
for (var i = 0; i < reloadButtons.length; i++) {
  (function (btn) {
    btn.addEventListener('click', function () {
      var key = btn.getAttribute('data-reload');
      if (!iframes[key]) return;
      showLoading(key);
      loaded[key] = false;
      iframes[key].src = 'about:blank';
      setTimeout(function () {
        loadFrame(key);
        loaded[key] = true;
        iframes[key].addEventListener('load', function onReload() {
          setTimeout(function () { hideLoading(key); }, 600);
          iframes[key].removeEventListener('load', onReload);
        });
        setTimeout(function () { hideLoading(key); }, 6000);
        iframes[key].src = URLS[key];
      }, 200);
    });
  })(reloadButtons[i]);
}

// ── Botões de nova aba ───────────────────────────────────────
var newTabButtons = document.querySelectorAll('[data-newtab]');
for (var i = 0; i < newTabButtons.length; i++) {
  (function (btn) {
    btn.addEventListener('click', function () {
      var url = btn.getAttribute('data-newtab');
      if (typeof chrome !== 'undefined' && chrome.tabs) {
        chrome.tabs.create({ url: url });
      } else {
        window.open(url, '_blank');
      }
    });
  })(newTabButtons[i]);
}

// ── GERENCIADOR DE TRANSCRIÇÕES ACUMULADAS ────────────────────
function renderTranscriptsList() {
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;

  chrome.storage.local.get(['accumulatedTranscripts'], (result) => {
    const list = result.accumulatedTranscripts || [];
    const countBadge = document.getElementById('transcripts-count-badge');
    const emptyState = document.getElementById('transcripts-list-empty');
    const listContainer = document.getElementById('transcripts-list-container');

    if (countBadge) {
      countBadge.textContent = `${list.length} vídeo${list.length !== 1 ? 's' : ''}`;
    }

    if (!listContainer || !emptyState) return;

    if (list.length === 0) {
      emptyState.style.display = 'flex';
      listContainer.style.display = 'none';
      listContainer.innerHTML = '';
      return;
    }

    emptyState.style.display = 'none';
    listContainer.style.display = 'flex';
    listContainer.innerHTML = '';

    list.forEach((item, index) => {
      const card = document.createElement('div');
      card.className = 'ts-card';
      card.innerHTML = `
        <div class="ts-card-header">
          <div class="ts-card-title">${escapeHtml(item.title || 'Vídeo sem título')}</div>
          <button class="ts-card-delete-btn" title="Remover este vídeo" data-index="${index}">✕</button>
        </div>
        <div class="ts-card-preview">${escapeHtml(item.transcriptText || '')}</div>
      `;

      const deleteBtn = card.querySelector('.ts-card-delete-btn');
      deleteBtn.addEventListener('click', () => {
        removeTranscriptItem(index);
      });

      listContainer.appendChild(card);
    });
  });
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, function(m) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[m];
  });
}

function removeTranscriptItem(index) {
  chrome.storage.local.get(['accumulatedTranscripts'], (result) => {
    let list = result.accumulatedTranscripts || [];
    list.splice(index, 1);
    chrome.storage.local.set({ accumulatedTranscripts: list }, () => {
      const fullText = list.map(item => `${item.title}\n${item.transcriptText}`).join('\n\n' + '-'.repeat(40) + '\n\n');
      if (navigator.clipboard) {
        navigator.clipboard.writeText(fullText).catch(() => {});
      }
      renderTranscriptsList();
    });
  });
}

function clearAllTranscripts() {
  chrome.storage.local.set({ accumulatedTranscripts: [] }, () => {
    if (navigator.clipboard) {
      navigator.clipboard.writeText('').catch(() => {});
    }
    renderTranscriptsList();
  });
}

function copyAllTranscripts() {
  chrome.storage.local.get(['accumulatedTranscripts'], (result) => {
    const list = result.accumulatedTranscripts || [];
    if (list.length === 0) return;
    const fullText = list.map(item => `${item.title}\n${item.transcriptText}`).join('\n\n' + '-'.repeat(40) + '\n\n');
    if (navigator.clipboard) {
      navigator.clipboard.writeText(fullText).then(() => {
        const copyBtn = document.getElementById('ts-copy-all-btn');
        if (copyBtn) {
          const origText = copyBtn.innerHTML;
          copyBtn.innerHTML = '✅ Copiado!';
          setTimeout(() => { copyBtn.innerHTML = origText; }, 2000);
        }
      });
    }
  });
}

// Escutar eventos dos botões da aba Transcrições
document.addEventListener('DOMContentLoaded', () => {
  const clearBtn = document.getElementById('ts-clear-all-btn');
  if (clearBtn) clearBtn.addEventListener('click', clearAllTranscripts);

  const copyAllBtn = document.getElementById('ts-copy-all-btn');
  if (copyAllBtn) copyAllBtn.addEventListener('click', copyAllTranscripts);

  renderTranscriptsList();
});

if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.accumulatedTranscripts) {
      renderTranscriptsList();
    }
  });
}

// ── Escutar mensagens do background.js ──────────────────────
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg.action === 'switchSidePanelTab' && msg.tab) {
      switchTab(msg.tab);
      sendResponse({ ok: true });
    }
    return false;
  });
}

// ── Carregar Gemini na abertura inicial ─────────────────────
loadFrame('gemini');
renderTranscriptsList();

console.log('[SidePanel] Inicializado com sucesso');
