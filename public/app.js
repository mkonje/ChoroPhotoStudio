/**
 * ChoroPhotoStudio - Frontend Studio Engine
 * Handles settings persistence, Cloudflare Workers AI calls (Cloudflare Worker proxy,
 * Local Node Bridge proxy, or Direct REST), bulk queue orchestration with 429
 * exponential backoff, JSZip export, SSE live updates, URL triggers, and postMessage API.
 */

(() => {
  'use strict';

  const STORAGE_KEY = 'choro_photo_studio_settings_v1';
  const PRESET_MODELS = [
    '@cf/black-forest-labs/flux-1-schnell',
    '@cf/stabilityai/stable-diffusion-xl-base-1.0',
    '@cf/bytedance/stable-diffusion-xl-lightning',
    '@cf/lykon/dreamshaper-8-lcm',
  ];

  const DEFAULT_ORIGIN = window.location.origin.startsWith('http')
    ? window.location.origin
    : 'http://localhost:3030';

  const DEFAULT_SETTINGS = {
    accountId: '',
    apiToken: '',
    model: '@cf/black-forest-labs/flux-1-schnell',
    systemPrompt: 'Cinematic lighting, 8k resolution, ultra-detailed, no text, photorealistic',
    useSystemPrompt: true,
    systemPromptPosition: 'prefix',
    delaySeconds: 3,
    connectionMode: 'auto', // 'auto' | 'proxy' | 'direct'
    bridgeUrl: DEFAULT_ORIGIN,
    syncToBridge: true,
  };

  // ==================== Application State ====================
  const state = {
    settings: loadSettings(),
    backendOnline: false,
    backendRuntime: 'none', // 'cloudflare-worker' | 'node-bridge' | 'none'
    bridgeConfigured: false,
    queueStatus: 'idle', // 'idle' | 'running' | 'paused' | 'stopping'
    items: [],
    activeItemId: null,
    filter: 'all',
    abortController: null,
    pauseWaiters: [],
    sseSource: null,
    lightboxItemId: null,
  };

  // ==================== DOM References ====================
  const dom = {
    tabBtnStudio: document.getElementById('tabBtnStudio'),
    tabBtnIntegrations: document.getElementById('tabBtnIntegrations'),
    tabStudio: document.getElementById('tabStudio'),
    tabIntegrations: document.getElementById('tabIntegrations'),

    credsStatusBadge: document.getElementById('credsStatusBadge'),
    bridgeStatusBadge: document.getElementById('bridgeStatusBadge'),
    openSettingsBtn: document.getElementById('openSettingsBtn'),

    bulkPromptsInput: document.getElementById('bulkPromptsInput'),
    promptCountBadge: document.getElementById('promptCountBadge'),
    dropZone: document.getElementById('dropZone'),
    dropOverlay: document.getElementById('dropOverlay'),
    fileUploadInput: document.getElementById('fileUploadInput'),
    loadSamplesBtn: document.getElementById('loadSamplesBtn'),
    dedupePromptsBtn: document.getElementById('dedupePromptsBtn'),
    clearPromptsBtn: document.getElementById('clearPromptsBtn'),
    activeModelDisplay: document.getElementById('activeModelDisplay'),
    styleGuideSummary: document.getElementById('styleGuideSummary'),
    pacingDisplay: document.getElementById('pacingDisplay'),

    queueStateBadge: document.getElementById('queueStateBadge'),
    startBtn: document.getElementById('startBtn'),
    pauseResumeBtn: document.getElementById('pauseResumeBtn'),
    stopBtn: document.getElementById('stopBtn'),
    retryFailedBtn: document.getElementById('retryFailedBtn'),
    failedCountLabel: document.getElementById('failedCountLabel'),
    progressText: document.getElementById('progressText'),
    progressPercent: document.getElementById('progressPercent'),
    progressBar: document.getElementById('progressBar'),
    activePromptPreview: document.getElementById('activePromptPreview'),
    activeTimingInfo: document.getElementById('activeTimingInfo'),
    consoleLog: document.getElementById('consoleLog'),
    clearLogBtn: document.getElementById('clearLogBtn'),

    galleryStatsBadge: document.getElementById('galleryStatsBadge'),
    downloadZipBtn: document.getElementById('downloadZipBtn'),
    clearGalleryBtn: document.getElementById('clearGalleryBtn'),
    galleryEmptyState: document.getElementById('galleryEmptyState'),
    galleryGrid: document.getElementById('galleryGrid'),
    filterBtns: document.querySelectorAll('.gallery-filter-btn'),

    settingsModal: document.getElementById('settingsModal'),
    settingsForm: document.getElementById('settingsForm'),
    closeSettingsBtn: document.getElementById('closeSettingsBtn'),
    cancelSettingsBtn: document.getElementById('cancelSettingsBtn'),
    clearSettingsBtn: document.getElementById('clearSettingsBtn'),
    cfAccountIdInput: document.getElementById('cfAccountIdInput'),
    cfApiTokenInput: document.getElementById('cfApiTokenInput'),
    modelSelect: document.getElementById('modelSelect'),
    customModelWrapper: document.getElementById('customModelWrapper'),
    customModelInput: document.getElementById('customModelInput'),
    systemPromptInput: document.getElementById('systemPromptInput'),
    systemPromptPosition: document.getElementById('systemPromptPosition'),
    useSystemPromptCheckbox: document.getElementById('useSystemPromptCheckbox'),
    mergedPromptPreview: document.getElementById('mergedPromptPreview'),
    delaySlider: document.getElementById('delaySlider'),
    delayNumberInput: document.getElementById('delayNumberInput'),
    connectionModeSelect: document.getElementById('connectionModeSelect'),
    bridgeUrlInput: document.getElementById('bridgeUrlInput'),
    syncToBridgeCheckbox: document.getElementById('syncToBridgeCheckbox'),
    syncToBridgeRow: document.getElementById('syncToBridgeRow'),

    integrationBridgeStatus: document.getElementById('integrationBridgeStatus'),
    syncToBridgeBtn: document.getElementById('syncToBridgeBtn'),
    mcpConfigCode: document.getElementById('mcpConfigCode'),
    restExampleCode: document.getElementById('restExampleCode'),
    openApiSchemaCode: document.getElementById('openApiSchemaCode'),
    postMessageCode: document.getElementById('postMessageCode'),
    testPostMessageBtn: document.getElementById('testPostMessageBtn'),
    copyAutoPromptUrlBtn: document.getElementById('copyAutoPromptUrlBtn'),

    lightboxModal: document.getElementById('lightboxModal'),
    lightboxTitle: document.getElementById('lightboxTitle'),
    lightboxMeta: document.getElementById('lightboxMeta'),
    lightboxImg: document.getElementById('lightboxImg'),
    lightboxPrompt: document.getElementById('lightboxPrompt'),
    lightboxDownloadBtn: document.getElementById('lightboxDownloadBtn'),
    closeLightboxBtn: document.getElementById('closeLightboxBtn'),

    toastContainer: document.getElementById('toastContainer'),
  };

  // ==================== Settings Management ====================
  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      const parsed = JSON.parse(raw);
      return { ...DEFAULT_SETTINGS, ...parsed };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function persistSettings(nextSettings) {
    state.settings = { ...DEFAULT_SETTINGS, ...nextSettings };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings));
    updateSettingsIndicators();
    renderIntegrationsSnippets();
  }

  function hasCredentials() {
    return Boolean(state.settings.accountId.trim() && state.settings.apiToken.trim()) || state.bridgeConfigured;
  }

  function updateSettingsIndicators() {
    const s = state.settings;
    const localHasCreds = Boolean(s.accountId.trim() && s.apiToken.trim());

    if (localHasCreds || state.bridgeConfigured) {
      dom.credsStatusBadge.className =
        'flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300';
      dom.credsStatusBadge.innerHTML =
        '<span class="h-2 w-2 rounded-full bg-emerald-400"></span><span>Cloudflare Ready</span>';
    } else {
      dom.credsStatusBadge.className =
        'flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-300';
      dom.credsStatusBadge.innerHTML =
        '<span class="h-2 w-2 rounded-full bg-amber-400"></span><span>Credentials Needed</span>';
    }

    dom.activeModelDisplay.textContent = s.model || DEFAULT_SETTINGS.model;
    dom.activeModelDisplay.title = s.model || DEFAULT_SETTINGS.model;

    if (s.useSystemPrompt && s.systemPrompt.trim()) {
      const posLabel = s.systemPromptPosition === 'suffix' ? 'Suffix' : 'Prefix';
      dom.styleGuideSummary.textContent = `${posLabel}: "${s.systemPrompt.trim()}"`;
      dom.styleGuideSummary.className = 'truncate text-emerald-300';
    } else {
      dom.styleGuideSummary.textContent = 'Disabled';
      dom.styleGuideSummary.className = 'truncate text-slate-400';
    }

    dom.pacingDisplay.textContent = `${s.delaySeconds}s between requests`;
  }

  function populateSettingsModal() {
    const s = state.settings;
    dom.cfAccountIdInput.value = s.accountId || '';
    dom.cfApiTokenInput.value = s.apiToken || '';

    if (PRESET_MODELS.includes(s.model)) {
      dom.modelSelect.value = s.model;
      dom.customModelWrapper.classList.add('hidden');
      dom.customModelInput.value = '';
    } else {
      dom.modelSelect.value = '__custom__';
      dom.customModelWrapper.classList.remove('hidden');
      dom.customModelInput.value = s.model || '';
    }

    dom.systemPromptInput.value = s.systemPrompt || '';
    dom.systemPromptPosition.value = s.systemPromptPosition === 'suffix' ? 'suffix' : 'prefix';
    dom.useSystemPromptCheckbox.checked = Boolean(s.useSystemPrompt);
    dom.delaySlider.value = String(s.delaySeconds);
    dom.delayNumberInput.value = String(s.delaySeconds);
    dom.connectionModeSelect.value = s.connectionMode || 'auto';
    dom.bridgeUrlInput.value = s.bridgeUrl || DEFAULT_ORIGIN;
    dom.syncToBridgeCheckbox.checked = Boolean(s.syncToBridge);
    dom.syncToBridgeRow.classList.toggle('hidden', state.backendRuntime === 'cloudflare-worker');

    updateMergedPromptPreview();
  }

  function updateMergedPromptPreview() {
    const sample = 'a red sports car in Tokyo';
    const sys = dom.systemPromptInput.value.trim();
    const enabled = dom.useSystemPromptCheckbox.checked;
    const pos = dom.systemPromptPosition.value;
    dom.mergedPromptPreview.textContent = mergePrompt(sample, sys, enabled, pos);
  }

  function openSettingsModal() {
    populateSettingsModal();
    dom.settingsModal.classList.remove('hidden');
    dom.settingsModal.classList.add('flex');
  }

  function closeSettingsModal() {
    dom.settingsModal.classList.add('hidden');
    dom.settingsModal.classList.remove('flex');
  }

  // ==================== Backend Health & SSE ====================
  function getBridgeBaseUrl() {
    return (state.settings.bridgeUrl || DEFAULT_ORIGIN).replace(/\/+$/, '');
  }

  async function checkBackendHealth() {
    const base = getBridgeBaseUrl();
    try {
      const res = await fetch(`${base}/api/health`, { method: 'GET' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.backendOnline = Boolean(data.ok);
      state.backendRuntime = data.runtime || 'node-bridge';
      state.bridgeConfigured = Boolean(data.configured);

      const isWorker = state.backendRuntime === 'cloudflare-worker';

      dom.bridgeStatusBadge.className =
        'flex items-center gap-1.5 rounded-full border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 text-xs font-medium text-cyan-300';
      dom.bridgeStatusBadge.innerHTML = `<span class="h-2 w-2 rounded-full bg-cyan-400"></span><span>${
        isWorker ? 'Workers Edge Ready' : 'Local Bridge Online'
      }</span>`;

      dom.integrationBridgeStatus.className =
        'rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-300';
      dom.integrationBridgeStatus.textContent = isWorker
        ? `Cloudflare Worker Online (${base}) • Pass X-CF-Account-ID & X-CF-API-Token headers`
        : `Local Bridge Online (${base}) • ${state.bridgeConfigured ? 'Credentials Synced' : 'Needs Credentials Sync'}`;

      dom.syncToBridgeBtn.classList.toggle('hidden', isWorker);

      if (!isWorker) {
        connectSSE(base);
      }
    } catch {
      state.backendOnline = false;
      state.backendRuntime = 'none';
      state.bridgeConfigured = false;
      dom.bridgeStatusBadge.className =
        'flex items-center gap-1.5 rounded-full border border-slate-700 bg-studio-surface px-2.5 py-1 text-xs font-medium text-slate-400';
      dom.bridgeStatusBadge.innerHTML =
        '<span class="h-2 w-2 rounded-full bg-slate-500"></span><span>Client-Only Mode</span>';

      dom.integrationBridgeStatus.className =
        'rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-300';
      dom.integrationBridgeStatus.textContent =
        'Backend Offline — run "npm run dev" / "node server.js" or deploy to Cloudflare Workers';
      dom.syncToBridgeBtn.classList.add('hidden');
    }
    updateSettingsIndicators();
  }

  async function syncSettingsToBridge(silent = false) {
    if (state.backendRuntime !== 'node-bridge') return false;
    const base = getBridgeBaseUrl();
    try {
      const res = await fetch(`${base}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: state.settings.accountId,
          apiToken: state.settings.apiToken,
          model: state.settings.model,
          systemPrompt: state.settings.systemPrompt,
          useSystemPrompt: state.settings.useSystemPrompt,
          systemPromptPosition: state.settings.systemPromptPosition,
          delaySeconds: state.settings.delaySeconds,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.bridgeConfigured = Boolean(data.configured);
      await checkBackendHealth();
      if (!silent) {
        showToast('Credentials & style synced to Local Bridge', 'success');
        appendLog('Synced studio settings to Local Bridge (/api/config).', 'success');
      }
      return true;
    } catch (err) {
      if (!silent) {
        showToast(`Bridge sync failed: ${err.message}`, 'error');
      }
      return false;
    }
  }

  function connectSSE(base) {
    if (state.sseSource) return;
    try {
      const es = new EventSource(`${base}/api/events`);
      state.sseSource = es;

      es.addEventListener('batch_start', (ev) => {
        const data = JSON.parse(ev.data);
        appendLog(
          `External ${data.source || 'API'} batch started (${data.total} prompt${data.total === 1 ? '' : 's'}) with ${data.model}.`,
          'info'
        );
      });

      es.addEventListener('image_generated', (ev) => {
        const data = JSON.parse(ev.data);
        const ext = data.item;
        const item = {
          id: `ext-${data.batchId}-${ext.index}`,
          rawPrompt: ext.rawPrompt,
          finalPrompt: ext.finalPrompt,
          model: ext.model,
          status: 'completed',
          imageDataUrl: ext.dataUrl || `${base}${ext.localUrl}`,
          mimeType: ext.mimeType || 'image/png',
          durationMs: ext.durationMs || 0,
          error: null,
          attempt: 1,
          filename: ext.filename,
          createdAt: new Date().toISOString(),
          external: true,
        };
        state.items.unshift(item);
        renderGallery();
        updateProgressUI();
        appendLog(`[External] Generated "${truncate(ext.rawPrompt, 42)}" in ${(ext.durationMs / 1000).toFixed(1)}s`, 'success');
      });

      es.addEventListener('image_failed', (ev) => {
        const data = JSON.parse(ev.data);
        const ext = data.item;
        state.items.unshift({
          id: `ext-err-${data.batchId}-${ext.index}`,
          rawPrompt: ext.rawPrompt,
          finalPrompt: ext.finalPrompt,
          model: ext.model,
          status: 'failed',
          imageDataUrl: null,
          durationMs: 0,
          error: ext.error,
          attempt: 1,
          filename: ext.filename,
          createdAt: new Date().toISOString(),
          external: true,
        });
        renderGallery();
        updateProgressUI();
        appendLog(`[External] Failed "${truncate(ext.rawPrompt, 42)}": ${ext.error}`, 'error');
      });

      es.onerror = () => {
        es.close();
        state.sseSource = null;
      };
    } catch {
      // Ignore SSE errors when offline
    }
  }

  // ==================== Prompt Parsing & Utilities ====================
  function parsePromptLines(text) {
    return String(text || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  function parseCsvPrompts(csvText) {
    const lines = String(csvText || '').split(/\r?\n/);
    const extracted = [];
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i].trim();
      if (!rawLine) continue;

      let cell = rawLine;
      if (rawLine.startsWith('"')) {
        const match = rawLine.match(/^"((?:[^"]|"")*)"/);
        if (match) {
          cell = match[1].replace(/""/g, '"').trim();
        }
      } else if (rawLine.includes(',')) {
        cell = rawLine.split(',')[0].trim();
      }

      if (i === 0 && /^(prompt|prompts|text|description)$/i.test(cell)) {
        continue;
      }
      if (cell) extracted.push(cell);
    }
    return extracted;
  }

  function mergePrompt(rawPrompt, systemPrompt, useSystemPrompt, position = 'prefix') {
    const cleanRaw = String(rawPrompt || '').trim();
    const cleanSys = String(systemPrompt || '').trim();
    if (!useSystemPrompt || !cleanSys) return cleanRaw;
    return position === 'suffix' ? `${cleanRaw}, ${cleanSys}` : `${cleanSys}, ${cleanRaw}`;
  }

  function updatePromptCounter() {
    const lines = parsePromptLines(dom.bulkPromptsInput.value);
    dom.promptCountBadge.textContent = `${lines.length} prompt${lines.length === 1 ? '' : 's'}`;
  }

  function sanitizeFilename(text, index) {
    const slug = String(text || 'image')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 44);
    return `${String(index + 1).padStart(3, '0')}_${slug || 'image'}.png`;
  }

  function truncate(str, max = 60) {
    const s = String(str || '');
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ==================== Logging & Toasts ====================
  function appendLog(message, level = 'info') {
    const time = new Date().toLocaleTimeString([], { hour12: false });
    const colorMap = {
      info: 'text-slate-300',
      success: 'text-emerald-300',
      warn: 'text-amber-300',
      error: 'text-rose-300',
    };
    const row = document.createElement('div');
    row.className = `${colorMap[level] || colorMap.info} py-0.5`;
    row.textContent = `[${time}] ${message}`;
    dom.consoleLog.appendChild(row);
    dom.consoleLog.scrollTop = dom.consoleLog.scrollHeight;
  }

  function showToast(message, type = 'info') {
    const palette = {
      info: 'border-cyan-500/40 bg-studio-panel text-cyan-200',
      success: 'border-emerald-500/40 bg-emerald-950/90 text-emerald-200',
      warn: 'border-amber-500/40 bg-amber-950/90 text-amber-200',
      error: 'border-rose-500/40 bg-rose-950/90 text-rose-200',
    };
    const toast = document.createElement('div');
    toast.className = `pointer-events-auto rounded-xl border px-4 py-2.5 text-xs font-medium shadow-2xl backdrop-blur-md transition ${palette[type] || palette.info}`;
    toast.textContent = message;
    dom.toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('opacity-0');
      setTimeout(() => toast.remove(), 250);
    }, 3200);
  }

  // ==================== Cloudflare Image Generation ====================
  function shouldUseProxy() {
    const mode = state.settings.connectionMode || 'auto';
    if (mode === 'proxy') return true;
    if (mode === 'direct') return false;
    return state.backendOnline;
  }

  async function requestCloudflareImage(prompt, model, signal) {
    const s = state.settings;
    const useProxy = shouldUseProxy();

    if (useProxy) {
      const base = getBridgeBaseUrl();
      const headers = { 'Content-Type': 'application/json' };
      if (s.accountId.trim()) headers['X-CF-Account-ID'] = s.accountId.trim();
      if (s.apiToken.trim()) headers['X-CF-API-Token'] = s.apiToken.trim();

      const response = await fetch(`${base}/api/cf-proxy`, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          model,
          prompt,
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) {
        const err = new Error(data.error || `Proxy returned HTTP ${response.status}`);
        err.statusCode = response.status;
        err.retryAfterSeconds = data.retryAfterSeconds || null;
        throw err;
      }

      return {
        dataUrl: data.dataUrl,
        mimeType: data.mimeType || 'image/png',
        durationMs: data.durationMs || 0,
      };
    }

    if (!s.accountId.trim() || !s.apiToken.trim()) {
      const err = new Error('Missing Cloudflare Account ID or API Token in Settings.');
      err.statusCode = 400;
      throw err;
    }

    const encodedModel = model
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(
      s.accountId.trim()
    )}/ai/run/${encodedModel}`;

    const startedAt = performance.now();
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s.apiToken.trim()}`,
        'Content-Type': 'application/json',
      },
      signal,
      body: JSON.stringify({ prompt }),
    });
    const durationMs = Math.round(performance.now() - startedAt);
    const contentType = (response.headers.get('content-type') || '').toLowerCase();

    if (!response.ok) {
      let msg = `Cloudflare HTTP ${response.status}`;
      const retryAfterHeader = response.headers.get('retry-after');
      try {
        const errText = await response.text();
        try {
          const parsed = JSON.parse(errText);
          if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
            msg = parsed.errors.map((e) => e.message || JSON.stringify(e)).join('; ');
          } else if (parsed.error) {
            msg = typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error);
          }
        } catch {
          if (errText) msg = errText.slice(0, 300);
        }
      } catch {
        // ignore
      }
      const err = new Error(msg);
      err.statusCode = response.status;
      if (retryAfterHeader && Number.isFinite(Number(retryAfterHeader))) {
        err.retryAfterSeconds = Number(retryAfterHeader);
      }
      throw err;
    }

    if (contentType.includes('application/json')) {
      const json = await response.json();
      if (json.success === false || !json?.result?.image) {
        const msg =
          Array.isArray(json.errors) && json.errors.length > 0
            ? json.errors.map((e) => e.message).join('; ')
            : 'Invalid JSON response from Cloudflare Workers AI';
        const err = new Error(msg);
        err.statusCode = 502;
        throw err;
      }
      return {
        dataUrl: `data:image/png;base64,${json.result.image}`,
        mimeType: 'image/png',
        durationMs,
      };
    }

    const blob = await response.blob();
    const dataUrl = await blobToDataUrl(blob);
    return {
      dataUrl,
      mimeType: blob.type || 'image/png',
      durationMs,
    };
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  // ==================== Queue Execution & Pause / Backoff ====================
  function waitIfPaused() {
    if (state.queueStatus !== 'paused') return Promise.resolve();
    return new Promise((resolve) => {
      state.pauseWaiters.push(resolve);
    });
  }

  function releasePauseWaiters() {
    while (state.pauseWaiters.length > 0) {
      const fn = state.pauseWaiters.shift();
      fn();
    }
  }

  async function cancellableSleep(ms) {
    if (ms <= 0) return;
    const stepMs = 200;
    let elapsed = 0;
    while (elapsed < ms) {
      if (state.queueStatus === 'stopping') {
        throw new DOMException('Aborted', 'AbortError');
      }
      await waitIfPaused();
      if (state.queueStatus === 'stopping') {
        throw new DOMException('Aborted', 'AbortError');
      }
      const chunk = Math.min(stepMs, ms - elapsed);
      await new Promise((r) => setTimeout(r, chunk));
      elapsed += chunk;
    }
  }

  async function processSingleItem(item) {
    const maxRetries = 5;
    let attempt = 0;

    while (true) {
      if (state.queueStatus === 'stopping') {
        item.status = 'cancelled';
        return;
      }
      await waitIfPaused();
      if (state.queueStatus === 'stopping') {
        item.status = 'cancelled';
        return;
      }

      attempt += 1;
      item.attempt = attempt;
      item.status = attempt > 1 ? 'retrying' : 'generating';
      item.error = null;
      state.activeItemId = item.id;

      item.model = state.settings.model || DEFAULT_SETTINGS.model;
      item.finalPrompt = mergePrompt(
        item.rawPrompt,
        state.settings.systemPrompt,
        state.settings.useSystemPrompt,
        state.settings.systemPromptPosition
      );

      dom.activePromptPreview.textContent = item.finalPrompt;
      dom.activeTimingInfo.textContent = attempt > 1 ? `Retry #${attempt - 1}` : 'Generating...';
      renderGallery();

      state.abortController = new AbortController();

      try {
        const result = await requestCloudflareImage(item.finalPrompt, item.model, state.abortController.signal);
        item.status = 'completed';
        item.imageDataUrl = result.dataUrl;
        item.mimeType = result.mimeType;
        item.durationMs = result.durationMs;
        item.createdAt = new Date().toISOString();
        dom.activeTimingInfo.textContent = `${(result.durationMs / 1000).toFixed(1)}s`;
        appendLog(
          `Completed "${truncate(item.rawPrompt, 42)}" in ${(result.durationMs / 1000).toFixed(1)}s`,
          'success'
        );
        return;
      } catch (err) {
        if (err.name === 'AbortError' || state.queueStatus === 'stopping') {
          item.status = 'cancelled';
          item.error = 'Cancelled by user';
          appendLog(`Cancelled "${truncate(item.rawPrompt, 42)}"`, 'warn');
          return;
        }

        if (err.statusCode === 429 && attempt <= maxRetries) {
          const baseBackoff = err.retryAfterSeconds || Math.min(60, Math.pow(2, attempt) * 2);
          const jitter = Math.round(Math.random() * 1000) / 1000;
          const waitSec = Number((baseBackoff + jitter).toFixed(1));
          item.status = 'retrying';
          item.error = `429 Rate Limited — waiting ${waitSec}s (attempt ${attempt}/${maxRetries})`;
          dom.activeTimingInfo.textContent = `429 Backoff ${waitSec}s`;
          appendLog(
            `429 Too Many Requests on "${truncate(item.rawPrompt, 36)}". Exponential backoff: ${waitSec}s...`,
            'warn'
          );
          renderGallery();
          await cancellableSleep(waitSec * 1000);
          continue;
        }

        item.status = 'failed';
        item.error = err.message || 'Generation failed';
        dom.activeTimingInfo.textContent = 'Failed';
        appendLog(`Failed "${truncate(item.rawPrompt, 42)}": ${item.error}`, 'error');
        return;
      } finally {
        state.abortController = null;
      }
    }
  }

  async function runQueue(targetItems) {
    if (!hasCredentials()) {
      showToast('Please enter your Cloudflare Account ID & API Token in Settings first.', 'warn');
      openSettingsModal();
      return;
    }

    if (!targetItems || targetItems.length === 0) {
      showToast('No prompts to generate.', 'warn');
      return;
    }

    state.queueStatus = 'running';
    updateControlsUI();
    updateProgressUI();

    const delayMs = Math.max(0, Number(state.settings.delaySeconds || 0)) * 1000;
    appendLog(
      `Starting bulk run for ${targetItems.length} item(s) using ${state.settings.model} (pacing: ${state.settings.delaySeconds}s).`,
      'info'
    );

    try {
      for (let i = 0; i < targetItems.length; i += 1) {
        if (state.queueStatus === 'stopping') break;
        const item = targetItems[i];
        await processSingleItem(item);
        renderGallery();
        updateProgressUI();

        const hasMore = i < targetItems.length - 1;
        if (hasMore && delayMs > 0 && state.queueStatus !== 'stopping') {
          dom.activeTimingInfo.textContent = `Pacing ${state.settings.delaySeconds}s...`;
          await cancellableSleep(delayMs);
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        appendLog(`Queue interrupted: ${err.message}`, 'error');
      }
    }

    if (state.queueStatus === 'stopping') {
      targetItems.forEach((item) => {
        if (item.status === 'queued') {
          item.status = 'cancelled';
        }
      });
    }

    state.queueStatus = 'idle';
    state.activeItemId = null;
    dom.activePromptPreview.textContent = 'Queue finished.';
    dom.activeTimingInfo.textContent = '';
    releasePauseWaiters();
    renderGallery();
    updateControlsUI();
    updateProgressUI();

    const completedCount = state.items.filter((x) => x.status === 'completed').length;
    const failedCount = state.items.filter((x) => x.status === 'failed').length;
    appendLog(`Batch finished. Completed: ${completedCount}, Failed: ${failedCount}.`, 'info');
  }

  function startBulkGeneration() {
    if (state.queueStatus !== 'idle') return;
    const prompts = parsePromptLines(dom.bulkPromptsInput.value);
    if (prompts.length === 0) {
      showToast('Enter at least one prompt (one per line).', 'warn');
      return;
    }

    const baseIndex = state.items.length;
    const newItems = prompts.map((rawPrompt, idx) => ({
      id: `item-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      rawPrompt,
      finalPrompt: mergePrompt(
        rawPrompt,
        state.settings.systemPrompt,
        state.settings.useSystemPrompt,
        state.settings.systemPromptPosition
      ),
      model: state.settings.model || DEFAULT_SETTINGS.model,
      status: 'queued',
      imageDataUrl: null,
      mimeType: 'image/png',
      durationMs: 0,
      error: null,
      attempt: 0,
      filename: sanitizeFilename(rawPrompt, baseIndex + idx),
      createdAt: null,
    }));

    state.items.push(...newItems);
    renderGallery();
    runQueue(newItems);
  }

  function togglePauseResume() {
    if (state.queueStatus === 'running') {
      state.queueStatus = 'paused';
      appendLog('Queue paused. Click Resume to continue.', 'warn');
      updateControlsUI();
    } else if (state.queueStatus === 'paused') {
      state.queueStatus = 'running';
      appendLog('Queue resumed.', 'info');
      releasePauseWaiters();
      updateControlsUI();
    }
  }

  function stopQueue() {
    if (state.queueStatus === 'idle') return;
    state.queueStatus = 'stopping';
    releasePauseWaiters();
    if (state.abortController) {
      state.abortController.abort();
    }
    appendLog('Stopping queue...', 'warn');
    updateControlsUI();
  }

  function retryFailedItems() {
    if (state.queueStatus !== 'idle') return;
    const retryables = state.items.filter((x) => x.status === 'failed' || x.status === 'cancelled');
    if (retryables.length === 0) return;
    retryables.forEach((item) => {
      item.status = 'queued';
      item.error = null;
    });
    renderGallery();
    runQueue(retryables);
  }

  function regenerateSingleItem(itemId) {
    if (state.queueStatus !== 'idle') {
      showToast('Wait for or stop the current batch before regenerating an individual card.', 'warn');
      return;
    }
    const item = state.items.find((x) => x.id === itemId);
    if (!item) return;
    item.status = 'queued';
    item.error = null;
    renderGallery();
    runQueue([item]);
  }

  // ==================== UI Rendering ====================
  function updateControlsUI() {
    const running = state.queueStatus === 'running';
    const paused = state.queueStatus === 'paused';
    const active = running || paused || state.queueStatus === 'stopping';

    dom.startBtn.disabled = active;
    dom.pauseResumeBtn.disabled = !running && !paused;
    dom.pauseResumeBtn.textContent = paused ? 'Resume' : 'Pause';
    dom.stopBtn.disabled = !active;

    const failedCount = state.items.filter((x) => x.status === 'failed' || x.status === 'cancelled').length;
    dom.failedCountLabel.textContent = String(failedCount);
    dom.retryFailedBtn.disabled = active || failedCount === 0;

    const stateBadges = {
      idle: { text: 'Idle', cls: 'border-slate-700 bg-studio-panel text-slate-300' },
      running: { text: 'Generating', cls: 'border-cyan-500/40 bg-cyan-500/15 text-cyan-300' },
      paused: { text: 'Paused', cls: 'border-amber-500/40 bg-amber-500/15 text-amber-300' },
      stopping: { text: 'Stopping...', cls: 'border-rose-500/40 bg-rose-500/15 text-rose-300' },
    };
    const badge = stateBadges[state.queueStatus] || stateBadges.idle;
    dom.queueStateBadge.textContent = badge.text;
    dom.queueStateBadge.className = `rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${badge.cls}`;
  }

  function updateProgressUI() {
    const total = state.items.length;
    const finished = state.items.filter(
      (x) => x.status === 'completed' || x.status === 'failed' || x.status === 'cancelled'
    ).length;
    const completed = state.items.filter((x) => x.status === 'completed').length;
    const pct = total > 0 ? Math.round((finished / total) * 100) : 0;

    dom.progressText.textContent = `Generated ${completed} / ${total}`;
    dom.progressPercent.textContent = `${pct}%`;
    dom.progressBar.style.width = `${pct}%`;

    dom.galleryStatsBadge.textContent = `${total} item${total === 1 ? '' : 's'} (${completed} ready)`;
    dom.downloadZipBtn.disabled = completed === 0;
    updateControlsUI();
  }

  function getStatusBadgeHtml(item) {
    const styles = {
      completed: 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300',
      generating: 'border-cyan-500/40 bg-cyan-500/15 text-cyan-300',
      retrying: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
      queued: 'border-slate-600/50 bg-slate-800/80 text-slate-300',
      failed: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
      cancelled: 'border-slate-600/50 bg-slate-800/80 text-slate-400',
    };
    const labels = {
      completed: 'Completed',
      generating: 'Generating...',
      retrying: 'Retrying (429)',
      queued: 'Queued',
      failed: 'Failed',
      cancelled: 'Cancelled',
    };
    const cls = styles[item.status] || styles.queued;
    const label = labels[item.status] || item.status;
    return `<span class="rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${cls}">${label}</span>`;
  }

  function renderGallery() {
    const filtered = state.items.filter((item) => {
      if (state.filter === 'completed') return item.status === 'completed';
      if (state.filter === 'failed') return item.status === 'failed' || item.status === 'cancelled';
      return true;
    });

    if (state.items.length === 0) {
      dom.galleryEmptyState.classList.remove('hidden');
      dom.galleryGrid.classList.add('hidden');
      dom.galleryGrid.innerHTML = '';
      updateProgressUI();
      return;
    }

    dom.galleryEmptyState.classList.add('hidden');
    dom.galleryGrid.classList.remove('hidden');
    dom.galleryGrid.classList.add('grid');

    if (filtered.length === 0) {
      dom.galleryGrid.innerHTML =
        '<div class="col-span-full py-12 text-center text-xs text-slate-400">No items match the current filter.</div>';
      updateProgressUI();
      return;
    }

    dom.galleryGrid.innerHTML = filtered
      .map((item) => {
        const isWorking = item.status === 'generating' || item.status === 'retrying';
        const durationLabel = item.durationMs ? `${(item.durationMs / 1000).toFixed(1)}s` : '';
        const mediaBlock = item.imageDataUrl
          ? `<button type="button" data-action="lightbox" data-id="${escapeHtml(item.id)}" class="group relative block aspect-square w-full overflow-hidden bg-studio-bg focus:outline-none">
               <img src="${escapeHtml(item.imageDataUrl)}" alt="${escapeHtml(item.rawPrompt)}" class="h-full w-full object-cover transition duration-300 group-hover:scale-105" loading="lazy" />
               <div class="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-transparent opacity-0 transition group-hover:opacity-100"></div>
             </button>`
          : `<div class="flex aspect-square w-full flex-col items-center justify-center bg-studio-bg px-4 text-center">
               ${
                 isWorking
                   ? '<div class="mb-2 h-8 w-8 animate-spin rounded-full border-2 border-cyan-500/30 border-t-cyan-400"></div>'
                   : '<svg class="mb-2 h-8 w-8 text-slate-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" stroke-linejoin="round" d="M2.25 15.75l5.159-5.159a2.25 2.25 0 013.182 0l5.159 5.159m-1.5-1.5l1.409-1.409a2.25 2.25 0 013.182 0l2.909 2.909m-18 3.75h16.5a1.5 1.5 0 001.5-1.5V6a1.5 1.5 0 00-1.5-1.5H3.75A1.5 1.5 0 002.25 6v12a1.5 1.5 0 001.5 1.5z" /></svg>'
               }
               <span class="text-xs text-slate-400">${
                 item.error ? escapeHtml(truncate(item.error, 90)) : isWorking ? 'Rendering via Workers AI...' : 'Waiting in queue'
               }</span>
             </div>`;

        return `
          <article class="flex flex-col overflow-hidden rounded-xl border bg-studio-panel/85 shadow-lg transition ${
            isWorking ? 'generating-card border-cyan-500/60' : 'border-studio-border hover:border-slate-600'
          }">
            <div class="relative">
              ${mediaBlock}
              <div class="absolute left-2.5 top-2.5 flex items-center gap-1.5">
                ${getStatusBadgeHtml(item)}
                ${item.external ? '<span class="rounded-full border border-violet-500/40 bg-violet-950/80 px-2 py-0.5 text-[10px] font-semibold text-violet-200">External</span>' : ''}
              </div>
              ${
                durationLabel
                  ? `<span class="absolute right-2.5 top-2.5 rounded-md bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-slate-200 backdrop-blur">${durationLabel}</span>`
                  : ''
              }
            </div>

            <div class="flex flex-1 flex-col justify-between p-3.5">
              <div>
                <p class="line-clamp-2 text-xs font-medium text-slate-100" title="${escapeHtml(item.finalPrompt)}">
                  ${escapeHtml(item.rawPrompt)}
                </p>
                <p class="mt-1 truncate font-mono text-[10px] text-slate-400" title="${escapeHtml(item.model)}">
                  ${escapeHtml(item.model)}
                </p>
              </div>

              <div class="mt-3 flex items-center gap-2 border-t border-studio-border/80 pt-3">
                <button
                  type="button"
                  data-action="download"
                  data-id="${escapeHtml(item.id)}"
                  ${item.imageDataUrl ? '' : 'disabled'}
                  class="flex-1 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-cyan-200 transition hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-35"
                >
                  Download PNG
                </button>
                <button
                  type="button"
                  data-action="regenerate"
                  data-id="${escapeHtml(item.id)}"
                  class="rounded-lg border border-studio-border bg-studio-bg px-2.5 py-1.5 text-[11px] font-semibold text-slate-300 transition hover:border-violet-500/50 hover:text-violet-200"
                >
                  Regenerate
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join('');

    updateProgressUI();
  }

  // ==================== Export (Single PNG & JSZip Batch) ====================
  function downloadSinglePng(item) {
    if (!item || !item.imageDataUrl) return;
    const a = document.createElement('a');
    a.href = item.imageDataUrl;
    a.download = item.filename || 'chorophotostudio.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function dataUrlToBlob(url) {
    const res = await fetch(url);
    return await res.blob();
  }

  async function downloadAllAsZip() {
    if (typeof JSZip === 'undefined') {
      showToast('JSZip library failed to load from CDN.', 'error');
      return;
    }

    const completedItems = state.items.filter((x) => x.status === 'completed' && x.imageDataUrl);
    if (completedItems.length === 0) {
      showToast('No completed images to export.', 'warn');
      return;
    }

    dom.downloadZipBtn.disabled = true;
    const originalText = dom.downloadZipBtn.textContent;
    dom.downloadZipBtn.textContent = 'Building ZIP...';

    try {
      const zip = new JSZip();
      const manifest = {
        exportedAt: new Date().toISOString(),
        studio: 'ChoroPhotoStudio',
        totalImages: completedItems.length,
        files: {},
        items: [],
      };

      for (let i = 0; i < completedItems.length; i += 1) {
        const item = completedItems[i];
        const filename = item.filename || sanitizeFilename(item.rawPrompt, i);
        const blob = await dataUrlToBlob(item.imageDataUrl);
        zip.file(filename, blob);

        manifest.files[filename] = item.finalPrompt;
        manifest.items.push({
          filename,
          rawPrompt: item.rawPrompt,
          finalPrompt: item.finalPrompt,
          model: item.model,
          durationMs: item.durationMs,
          generatedAt: item.createdAt,
        });
      }

      zip.file('prompts_manifest.json', JSON.stringify(manifest, null, 2));
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      const blobUrl = URL.createObjectURL(zipBlob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = `ChoroPhotoStudio_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);

      showToast(`Exported ${completedItems.length} image(s) + prompts_manifest.json`, 'success');
      appendLog(`Exported ZIP archive with ${completedItems.length} PNG(s) and prompts_manifest.json.`, 'success');
    } catch (err) {
      showToast(`ZIP export failed: ${err.message}`, 'error');
      appendLog(`ZIP export error: ${err.message}`, 'error');
    } finally {
      dom.downloadZipBtn.textContent = originalText;
      updateProgressUI();
    }
  }

  // ==================== Integrations Snippets ====================
  function renderIntegrationsSnippets() {
    const base = getBridgeBaseUrl();
    const s = state.settings;

    dom.restExampleCode.textContent = `curl -X POST "${base}/api/generate" \\
  -H "Content-Type: application/json" \\
  -H "X-CF-Account-ID: YOUR_CLOUDFLARE_ACCOUNT_ID" \\
  -H "X-CF-API-Token: YOUR_CLOUDFLARE_API_TOKEN" \\
  -d '{
    "prompts": [
      "A sleek obsidian studio microphone under cyan rim light",
      "A minimalist Japanese tea pavilion in morning mist"
    ],
    "model": "${s.model || DEFAULT_SETTINGS.model}",
    "systemPrompt": "${(s.systemPrompt || 'Cinematic lighting, 8k, photorealistic').replace(/"/g, '\\"')}",
    "position": "${s.systemPromptPosition || 'prefix'}"
  }'`;

    const mcpConfig = {
      mcpServers: {
        chorophotostudio: {
          command: 'node',
          args: ['C:/path/to/ChoroPhotoStudio/server.js', '--mcp'],
          env: {
            CHORO_API_URL: base,
            CF_ACCOUNT_ID: 'YOUR_CLOUDFLARE_ACCOUNT_ID',
            CF_API_TOKEN: 'YOUR_CLOUDFLARE_API_TOKEN',
          },
        },
      },
    };
    dom.mcpConfigCode.textContent = JSON.stringify(mcpConfig, null, 2);

    const openApiSchema = {
      openapi: '3.1.0',
      info: {
        title: 'ChoroPhotoStudio API',
        version: '2.0.0',
      },
      servers: [{ url: base }],
      paths: {
        '/api/generate': {
          post: {
            operationId: 'generateImages',
            summary: 'Bulk generate AI images using Cloudflare Workers AI',
            parameters: [
              { name: 'X-CF-Account-ID', in: 'header', required: true, schema: { type: 'string' } },
              { name: 'X-CF-API-Token', in: 'header', required: true, schema: { type: 'string' } },
            ],
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['prompts'],
                    properties: {
                      prompts: { type: 'array', items: { type: 'string' } },
                      model: { type: 'string', default: DEFAULT_SETTINGS.model },
                      systemPrompt: { type: 'string' },
                      position: { type: 'string', enum: ['prefix', 'suffix'], default: 'prefix' },
                    },
                  },
                },
              },
            },
            responses: { 200: { description: 'Generated images (base64 & dataUrl) with metadata' } },
          },
        },
      },
    };
    dom.openApiSchemaCode.textContent = JSON.stringify(openApiSchema, null, 2);

    dom.postMessageCode.textContent = `// Send prompts from a browser extension or parent window:
studioWindow.postMessage({
  type: "CHORO_ADD_PROMPTS",
  prompts: [
    "Neon cyberpunk skyline at midnight",
    "Macro shot of water droplets on a lotus leaf"
  ],
  useSystemPrompt: true,
  autoStart: true
}, "*");`;
  }

  // ==================== URL Query & window.postMessage Triggers ====================
  function parseIncomingPrompts(raw) {
    if (Array.isArray(raw)) {
      return raw.map((x) => String(x).trim()).filter(Boolean);
    }
    const str = String(raw || '').trim();
    if (!str) return [];
    if (str.startsWith('[')) {
      try {
        const parsed = JSON.parse(str);
        if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
      } catch {
        // Fall through
      }
    }
    if (str.includes('\n')) return parsePromptLines(str);
    if (str.includes('|')) return str.split('|').map((s) => s.trim()).filter(Boolean);
    return [str];
  }

  function injectPromptsIntoWorkspace(prompts, { replace = false, autoStart = false } = {}) {
    if (!prompts || prompts.length === 0) return;
    const existing = replace ? [] : parsePromptLines(dom.bulkPromptsInput.value);
    const merged = [...existing, ...prompts];
    dom.bulkPromptsInput.value = merged.join('\n');
    updatePromptCounter();
    switchTab('studio');

    if (autoStart) {
      if (state.queueStatus === 'idle') {
        startBulkGeneration();
      } else {
        showToast('Prompts added to textarea; a batch is already running.', 'info');
      }
    }
  }

  function handleUrlTriggers() {
    const params = new URLSearchParams(window.location.search);
    const autoPrompt = params.get('autoprompt');
    const promptsParam = params.get('prompts');
    const autoStartParam = params.get('autostart');
    const sysPromptParam = params.get('systemPrompt');

    if (sysPromptParam !== null) {
      persistSettings({ ...state.settings, systemPrompt: sysPromptParam, useSystemPrompt: true });
    }

    const incoming = parseIncomingPrompts(autoPrompt || promptsParam);
    if (incoming.length > 0) {
      const shouldAutoStart =
        autoStartParam === 'true' || autoStartParam === '1' || (Boolean(autoPrompt) && autoStartParam !== 'false');
      appendLog(`Received ${incoming.length} prompt(s) via URL trigger.`, 'info');
      injectPromptsIntoWorkspace(incoming, { replace: true, autoStart: shouldAutoStart });
    }
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'CHORO_ADD_PROMPTS') {
      const prompts = parseIncomingPrompts(data.prompts);
      if (prompts.length === 0) return;

      if (typeof data.systemPrompt === 'string' || typeof data.useSystemPrompt === 'boolean') {
        persistSettings({
          ...state.settings,
          systemPrompt: typeof data.systemPrompt === 'string' ? data.systemPrompt : state.settings.systemPrompt,
          useSystemPrompt:
            typeof data.useSystemPrompt === 'boolean' ? data.useSystemPrompt : state.settings.useSystemPrompt,
        });
      }

      appendLog(`Received ${prompts.length} prompt(s) via window.postMessage.`, 'info');
      showToast(`Queued ${prompts.length} prompt(s) from postMessage`, 'info');
      injectPromptsIntoWorkspace(prompts, {
        replace: Boolean(data.replace),
        autoStart: Boolean(data.autoStart),
      });

      if (event.source && typeof event.source.postMessage === 'function') {
        event.source.postMessage({ type: 'CHORO_ACK', accepted: prompts.length }, '*');
      }
    }

    if (data.type === 'CHORO_GET_STATUS' && event.source && typeof event.source.postMessage === 'function') {
      event.source.postMessage(
        {
          type: 'CHORO_STATUS',
          queueStatus: state.queueStatus,
          totalItems: state.items.length,
          completed: state.items.filter((x) => x.status === 'completed').length,
          model: state.settings.model,
        },
        '*'
      );
    }
  });

  // ==================== Navigation & Event Wiring ====================
  function switchTab(tabName) {
    const isStudio = tabName === 'studio';
    dom.tabStudio.classList.toggle('hidden', !isStudio);
    dom.tabIntegrations.classList.toggle('hidden', isStudio);

    dom.tabBtnStudio.className = isStudio
      ? 'tab-btn rounded-lg bg-studio-elevated px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition'
      : 'tab-btn rounded-lg px-3.5 py-1.5 text-xs font-medium text-slate-400 transition hover:text-slate-200';

    dom.tabBtnIntegrations.className = !isStudio
      ? 'tab-btn rounded-lg bg-studio-elevated px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition'
      : 'tab-btn rounded-lg px-3.5 py-1.5 text-xs font-medium text-slate-400 transition hover:text-slate-200';
  }

  function openLightbox(itemId) {
    const item = state.items.find((x) => x.id === itemId);
    if (!item || !item.imageDataUrl) return;
    state.lightboxItemId = itemId;
    dom.lightboxTitle.textContent = item.rawPrompt;
    dom.lightboxMeta.textContent = `${item.model} • ${((item.durationMs || 0) / 1000).toFixed(1)}s • ${item.filename}`;
    dom.lightboxImg.src = item.imageDataUrl;
    dom.lightboxPrompt.textContent = item.finalPrompt;
    dom.lightboxModal.classList.remove('hidden');
    dom.lightboxModal.classList.add('flex');
  }

  function closeLightbox() {
    state.lightboxItemId = null;
    dom.lightboxModal.classList.add('hidden');
    dom.lightboxModal.classList.remove('flex');
  }

  function loadPromptFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = String(reader.result || '');
      const isCsv = file.name.toLowerCase().endsWith('.csv');
      const prompts = isCsv ? parseCsvPrompts(content) : parsePromptLines(content);
      if (prompts.length === 0) {
        showToast('No prompts found in uploaded file.', 'warn');
        return;
      }
      dom.bulkPromptsInput.value = prompts.join('\n');
      updatePromptCounter();
      showToast(`Loaded ${prompts.length} prompt(s) from ${file.name}`, 'success');
      appendLog(`Loaded ${prompts.length} prompt(s) from "${file.name}".`, 'info');
    };
    reader.readAsText(file);
  }

  function bindEvents() {
    dom.tabBtnStudio.addEventListener('click', () => switchTab('studio'));
    dom.tabBtnIntegrations.addEventListener('click', () => switchTab('integrations'));

    dom.openSettingsBtn.addEventListener('click', openSettingsModal);
    dom.closeSettingsBtn.addEventListener('click', closeSettingsModal);
    dom.cancelSettingsBtn.addEventListener('click', closeSettingsModal);
    dom.settingsModal.addEventListener('click', (e) => {
      if (e.target === dom.settingsModal) closeSettingsModal();
    });

    document.querySelectorAll('.toggle-secret-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = document.getElementById(btn.dataset.toggleSecret);
        if (!input) return;
        const hidden = input.type === 'password';
        input.type = hidden ? 'text' : 'password';
        btn.textContent = hidden ? 'Hide' : 'Show';
      });
    });

    dom.modelSelect.addEventListener('change', () => {
      const isCustom = dom.modelSelect.value === '__custom__';
      dom.customModelWrapper.classList.toggle('hidden', !isCustom);
    });

    dom.systemPromptInput.addEventListener('input', updateMergedPromptPreview);
    dom.systemPromptPosition.addEventListener('change', updateMergedPromptPreview);
    dom.useSystemPromptCheckbox.addEventListener('change', updateMergedPromptPreview);

    dom.delaySlider.addEventListener('input', () => {
      dom.delayNumberInput.value = dom.delaySlider.value;
    });
    dom.delayNumberInput.addEventListener('input', () => {
      const val = Math.max(0, Math.min(60, Number(dom.delayNumberInput.value || 0)));
      dom.delaySlider.value = String(Math.min(30, val));
    });

    dom.settingsForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const selectedModel =
        dom.modelSelect.value === '__custom__'
          ? dom.customModelInput.value.trim() || DEFAULT_SETTINGS.model
          : dom.modelSelect.value;

      const next = {
        accountId: dom.cfAccountIdInput.value.trim(),
        apiToken: dom.cfApiTokenInput.value.trim(),
        model: selectedModel,
        systemPrompt: dom.systemPromptInput.value,
        useSystemPrompt: dom.useSystemPromptCheckbox.checked,
        systemPromptPosition: dom.systemPromptPosition.value === 'suffix' ? 'suffix' : 'prefix',
        delaySeconds: Math.max(0, Number(dom.delayNumberInput.value || 0)),
        connectionMode: dom.connectionModeSelect.value,
        bridgeUrl: dom.bridgeUrlInput.value.trim() || DEFAULT_ORIGIN,
        syncToBridge: dom.syncToBridgeCheckbox.checked,
      };

      persistSettings(next);
      closeSettingsModal();
      showToast('Settings saved to localStorage', 'success');
      appendLog(`Settings updated (model: ${next.model}, delay: ${next.delaySeconds}s).`, 'info');

      await checkBackendHealth();
      if (next.syncToBridge && state.backendRuntime === 'node-bridge') {
        await syncSettingsToBridge(true);
      }
    });

    dom.clearSettingsBtn.addEventListener('click', async () => {
      localStorage.removeItem(STORAGE_KEY);
      persistSettings({ ...DEFAULT_SETTINGS });
      populateSettingsModal();
      if (state.backendRuntime === 'node-bridge') {
        await fetch(`${getBridgeBaseUrl()}/api/config`, { method: 'DELETE' }).catch(() => {});
        await checkBackendHealth();
      }
      showToast('Saved settings cleared', 'warn');
      appendLog('Cleared saved credentials and reset studio settings.', 'warn');
    });

    dom.bulkPromptsInput.addEventListener('input', updatePromptCounter);
    dom.fileUploadInput.addEventListener('change', (e) => {
      loadPromptFile(e.target.files?.[0]);
      e.target.value = '';
    });

    dom.dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dom.dropOverlay.classList.remove('hidden');
      dom.dropOverlay.classList.add('flex');
    });
    dom.dropZone.addEventListener('dragleave', () => {
      dom.dropOverlay.classList.add('hidden');
      dom.dropOverlay.classList.remove('flex');
    });
    dom.dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dom.dropOverlay.classList.add('hidden');
      dom.dropOverlay.classList.remove('flex');
      const file = e.dataTransfer?.files?.[0];
      loadPromptFile(file);
    });

    dom.loadSamplesBtn.addEventListener('click', () => {
      const samples = [
        'A futuristic glass greenhouse on Mars during golden hour',
        'Studio product photo of matte black wireless headphones on slate',
        'Cozy cyberpunk ramen stall in heavy rain with neon reflections',
        'Minimalist Nordic cabin beside a mirror-still fjord at dawn',
      ];
      dom.bulkPromptsInput.value = samples.join('\n');
      updatePromptCounter();
    });

    dom.dedupePromptsBtn.addEventListener('click', () => {
      const unique = Array.from(new Set(parsePromptLines(dom.bulkPromptsInput.value)));
      dom.bulkPromptsInput.value = unique.join('\n');
      updatePromptCounter();
      showToast(`Deduplicated to ${unique.length} unique prompt(s)`, 'info');
    });

    dom.clearPromptsBtn.addEventListener('click', () => {
      dom.bulkPromptsInput.value = '';
      updatePromptCounter();
    });

    dom.startBtn.addEventListener('click', startBulkGeneration);
    dom.pauseResumeBtn.addEventListener('click', togglePauseResume);
    dom.stopBtn.addEventListener('click', stopQueue);
    dom.retryFailedBtn.addEventListener('click', retryFailedItems);
    dom.clearLogBtn.addEventListener('click', () => {
      dom.consoleLog.innerHTML = '';
    });

    dom.filterBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filter = btn.dataset.filter;
        dom.filterBtns.forEach((b) => {
          const active = b.dataset.filter === state.filter;
          b.className = active
            ? 'gallery-filter-btn rounded-lg bg-studio-elevated px-2.5 py-1 font-medium text-white'
            : 'gallery-filter-btn rounded-lg px-2.5 py-1 font-medium text-slate-400 hover:text-white';
        });
        renderGallery();
      });
    });

    dom.galleryGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      const item = state.items.find((x) => x.id === id);
      if (!item) return;

      if (action === 'download') downloadSinglePng(item);
      if (action === 'regenerate') regenerateSingleItem(id);
      if (action === 'lightbox') openLightbox(id);
    });

    dom.downloadZipBtn.addEventListener('click', downloadAllAsZip);
    dom.clearGalleryBtn.addEventListener('click', () => {
      if (state.queueStatus !== 'idle') {
        showToast('Stop the active queue before clearing the gallery.', 'warn');
        return;
      }
      state.items = [];
      renderGallery();
      updateProgressUI();
    });

    dom.closeLightboxBtn.addEventListener('click', closeLightbox);
    dom.lightboxModal.addEventListener('click', (e) => {
      if (e.target === dom.lightboxModal) closeLightbox();
    });
    dom.lightboxDownloadBtn.addEventListener('click', () => {
      const item = state.items.find((x) => x.id === state.lightboxItemId);
      downloadSinglePng(item);
    });

    dom.syncToBridgeBtn.addEventListener('click', () => syncSettingsToBridge(false));

    document.querySelectorAll('.copy-code-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const target = document.getElementById(btn.dataset.copyTarget);
        if (!target) return;
        await navigator.clipboard.writeText(target.textContent || '');
        const old = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => {
          btn.textContent = old;
        }, 1500);
      });
    });

    dom.testPostMessageBtn.addEventListener('click', () => {
      window.postMessage(
        {
          type: 'CHORO_ADD_PROMPTS',
          prompts: ['Architectural concrete gallery bathed in soft cyan skylight'],
          autoStart: false,
        },
        '*'
      );
    });

    dom.copyAutoPromptUrlBtn.addEventListener('click', async () => {
      const sampleUrl = `${window.location.origin}${window.location.pathname}?autoprompt=${encodeURIComponent(
        'Futuristic bioluminescent forest at twilight'
      )}&autostart=true`;
      await navigator.clipboard.writeText(sampleUrl);
      showToast('Copied sample ?autoprompt URL to clipboard', 'success');
    });
  }

  // ==================== Bootstrap ====================
  async function init() {
    bindEvents();
    updatePromptCounter();
    updateSettingsIndicators();
    updateControlsUI();
    updateProgressUI();
    renderIntegrationsSnippets();
    await checkBackendHealth();
    handleUrlTriggers();
  }

  init();
})();
