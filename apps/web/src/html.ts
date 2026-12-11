export function renderWebHtml(csrfToken: string): string {
  return WEB_HTML_TEMPLATE.replace('__ARI_CSRF_TOKEN__', csrfToken);
}

const WEB_HTML_TEMPLATE = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="ari-csrf" content="__ARI_CSRF_TOKEN__" />
  <title>Ari Web Workspace</title>
  <style>
    :root { color-scheme: dark; --bg: #0c0e12; --panel: #151922; --raised: #1b2130; --line: #272d3a; --t1: #f2f4f8; --t2: #9aa4b6; --accent: #4f8cff; --ok: #22c55e; --warn: #f59e0b; --danger: #ef4444; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--t1); height: 100vh; display: flex; flex-direction: column; }
    header { display: flex; align-items: center; justify-content: space-between; padding: 12px 20px; border-bottom: 1px solid var(--line); background: var(--panel); gap: 12px; flex-wrap: wrap; }
    header h1 { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: 0.02em; display: flex; align-items: center; gap: 10px; }
    .badge { font-size: 12px; font-weight: 500; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--line); background: var(--bg); color: var(--t2); }
    .badge.ok { border-color: rgba(34,197,94,0.4); color: #86efac; }
    .badge.warn { border-color: rgba(245,158,11,0.45); color: #fcd34d; cursor: pointer; }
    header .meta { font-size: 12px; color: var(--t2); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    header select.session-select { width: auto; max-width: 220px; padding: 6px 10px; font-size: 12px; }
    main { flex: 1; overflow-y: auto; padding: 20px; display: flex; flex-direction: column; gap: 14px; max-width: 840px; width: 100%; margin: 0 auto; }
    .msg { padding: 12px 14px; border-radius: 10px; border: 1px solid var(--line); background: var(--panel); white-space: pre-wrap; line-height: 1.55; font-size: 14px; }
    .msg.user { align-self: flex-end; background: #1c2a44; border-color: #2b4470; max-width: 80%; }
    .msg .role { font-size: 11px; color: var(--t2); margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.06em; }
    .msg .reasoning { font-size: 12px; color: var(--t2); border-left: 2px solid var(--line); padding-left: 10px; margin-bottom: 8px; }
    .msg .tool { font-family: ui-monospace, monospace; font-size: 12px; color: #7dd3fc; background: #0f172a; padding: 6px 8px; border-radius: 6px; margin: 6px 0; }
    footer { border-top: 1px solid var(--line); background: var(--panel); padding: 14px 20px; }
    form.chat { max-width: 840px; margin: 0 auto; display: flex; gap: 10px; }
    input, select { background: var(--bg); color: var(--t1); border: 1px solid var(--line); border-radius: 8px; padding: 9px 12px; font-size: 14px; width: 100%; }
    form.chat input { flex: 1; }
    button { background: var(--accent); color: #fff; border: 0; border-radius: 8px; padding: 9px 14px; font-size: 13px; cursor: pointer; font-weight: 500; white-space: nowrap; }
    button.secondary { background: transparent; border: 1px solid var(--line); color: var(--t2); }
    button.danger { background: transparent; border: 1px solid rgba(239,68,68,0.4); color: #fca5a5; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .modal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: none; place-items: center; padding: 20px; z-index: 50; }
    .modal-backdrop.open { display: grid; }
    .modal { width: 100%; max-width: 520px; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 20px; display: flex; flex-direction: column; gap: 14px; }
    .modal h2 { margin: 0; font-size: 16px; display: flex; justify-content: space-between; align-items: center; }
    .field { display: flex; flex-direction: column; gap: 6px; }
    .field label { font-size: 12px; color: var(--t2); }
    .hint { font-size: 12px; color: var(--t2); line-height: 1.45; }
    .row { display: flex; gap: 8px; align-items: center; }
    .oauth-box { background: var(--raised); border: 1px solid var(--line); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
    .oauth-box a { color: #93c5fd; word-break: break-all; font-size: 12px; }
    .device-code { font-family: ui-monospace, monospace; font-size: 20px; font-weight: 700; letter-spacing: 0.14em; color: #fde68a; background: #0c0e12; padding: 8px 12px; border-radius: 8px; display: inline-block; }
  </style>
</head>
<body>
  <header>
    <h1>Ari Web <span id="modelBadge" class="badge">loading...</span> <span id="contextBadge" class="badge">ctx 0%</span> <span id="rulesBadge" class="badge" hidden></span> <span id="mcpBadge" class="badge" hidden></span></h1>
    <div class="meta">
      <select id="sessionSelect" class="session-select" title="Persisted JSONL sessions"></select>
      <span id="status">idle</span>
      <button id="forkBtn" class="secondary" type="button" title="Fork the current session into a new branch">Fork</button>
      <button id="compactBtn" class="secondary" type="button" title="Summarize history to free context space">Compact</button>
      <button id="settingsBtn" class="secondary" type="button">Settings & Auth</button>
      <button id="stopBtn" class="secondary" type="button" disabled>Stop</button>
      <button id="clearBtn" class="secondary" type="button">New Session</button>
    </div>
  </header>
  <main id="log"></main>
  <footer>
    <form id="chatForm" class="chat">
      <input id="prompt" placeholder="Ask Ari anything..." autocomplete="off" />
      <button id="sendBtn" type="submit">Send</button>
    </form>
  </footer>

  <div id="settingsModal" class="modal-backdrop">
    <div class="modal">
      <h2>
        <span>Model & Credentials</span>
        <button id="closeSettingsBtn" class="secondary" type="button">Close</button>
      </h2>
      <div class="hint">Keys are saved locally to <code>~/.ari/auth.json</code> (0600, write-only — never sent back in plaintext).</div>
      <div class="field">
        <label for="providerSelect">Provider</label>
        <select id="providerSelect"></select>
      </div>
      <div id="providerStatusHint" class="hint"></div>
      <div id="oauthSection" class="oauth-box" hidden>
        <div class="row" style="justify-content: space-between;">
          <span style="font-size: 13px; font-weight: 500;">OAuth Sign-In</span>
          <button id="oauthStartBtn" type="button">Sign in with OAuth</button>
        </div>
        <div id="oauthState" class="hint" hidden></div>
        <div id="oauthManual" class="row" hidden>
          <input id="oauthCodeInput" placeholder="Enter value or paste redirect URL / code" />
          <button id="oauthSubmitCodeBtn" class="secondary" type="button">Submit</button>
        </div>
      </div>
      <div class="field">
        <label for="apiKeyInput">API Key (leave empty to keep existing or use OAuth/env)</label>
        <input id="apiKeyInput" type="password" placeholder="sk-... or $DEEPSEEK_API_KEY" autocomplete="off" />
      </div>
      <div class="field" id="baseUrlField">
        <label for="baseUrlInput">Base URL</label>
        <input id="baseUrlInput" placeholder="https://api.deepseek.com/v1" />
      </div>
      <div class="field">
        <label for="modelInput">Model</label>
        <input id="modelInput" placeholder="deepseek-chat" />
      </div>
      <div class="row" style="justify-content: space-between;">
        <button id="logoutProviderBtn" class="danger" type="button">Logout Provider</button>
        <button id="saveProviderBtn" type="button">Save & Activate</button>
      </div>
    </div>
  </div>

  <script type="module">
    const log = document.getElementById('log');
    const form = document.getElementById('chatForm');
    const input = document.getElementById('prompt');
    const sendBtn = document.getElementById('sendBtn');
    const stopBtn = document.getElementById('stopBtn');
    const clearBtn = document.getElementById('clearBtn');
    const statusEl = document.getElementById('status');
    const modelBadge = document.getElementById('modelBadge');
    const rulesBadge = document.getElementById('rulesBadge');
    const contextBadge = document.getElementById('contextBadge');
    const forkBtn = document.getElementById('forkBtn');
    const compactBtn = document.getElementById('compactBtn');
    const mcpBadge = document.getElementById('mcpBadge');
    const sessionSelect = document.getElementById('sessionSelect');
    const settingsBtn = document.getElementById('settingsBtn');
    const settingsModal = document.getElementById('settingsModal');
    const closeSettingsBtn = document.getElementById('closeSettingsBtn');
    const providerSelect = document.getElementById('providerSelect');
    const providerStatusHint = document.getElementById('providerStatusHint');
    const apiKeyInput = document.getElementById('apiKeyInput');
    const baseUrlField = document.getElementById('baseUrlField');
    const baseUrlInput = document.getElementById('baseUrlInput');
    const modelInput = document.getElementById('modelInput');
    const saveProviderBtn = document.getElementById('saveProviderBtn');
    const logoutProviderBtn = document.getElementById('logoutProviderBtn');
    const oauthSection = document.getElementById('oauthSection');
    const oauthStartBtn = document.getElementById('oauthStartBtn');
    const oauthState = document.getElementById('oauthState');
    const oauthManual = document.getElementById('oauthManual');
    const oauthCodeInput = document.getElementById('oauthCodeInput');
    const oauthSubmitCodeBtn = document.getElementById('oauthSubmitCodeBtn');

    const csrfToken = document.querySelector('meta[name="ari-csrf"]')?.getAttribute('content') || '';
    const mutatingHeaders = () => ({ 'content-type': 'application/json', 'x-ari-token': csrfToken });

    function safeHttpUrl(raw) {
      try {
        const u = new URL(raw);
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
      } catch {
        return null;
      }
    }

    let sessionId = 'web-' + crypto.randomUUID().slice(0, 8);
    let activeRunId = null;
    let authStatus = null;
    let activeOAuthAttempt = null;
    let oauthPollTimer = null;

    function appendMessage(role, initialText = '') {
      const safeRole = role === 'user' || role === 'assistant' ? role : 'assistant';
      const el = document.createElement('div');
      el.className = 'msg ' + safeRole;
      const roleEl = document.createElement('div');
      roleEl.className = 'role';
      roleEl.textContent = safeRole;
      const reasonEl = document.createElement('div');
      reasonEl.className = 'reasoning';
      reasonEl.hidden = true;
      const toolsEl = document.createElement('div');
      toolsEl.className = 'tools';
      const bodyEl = document.createElement('div');
      bodyEl.className = 'body';
      bodyEl.textContent = initialText;
      el.append(roleEl, reasonEl, toolsEl, bodyEl);
      log.appendChild(el);
      log.scrollTop = log.scrollHeight;
      return el;
    }

    async function refreshSessions() {
      const list = await fetch('/api/sessions').then((r) => r.json()).catch(() => []);
      sessionSelect.textContent = '';
      const currentOpt = document.createElement('option');
      currentOpt.value = sessionId;
      currentOpt.textContent = 'Current: ' + sessionId;
      sessionSelect.appendChild(currentOpt);
      for (const s of list) {
        if (s.id === sessionId) {
          currentOpt.textContent = (s.title || s.id) + ' (' + s.messageCount + ')';
          continue;
        }
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = (s.title || s.id) + ' (' + s.messageCount + ')';
        sessionSelect.appendChild(opt);
      }
      sessionSelect.value = sessionId;
    }

    function formatTok(n) {
      if (n >= 1_000_000) {
        const m = n / 1_000_000;
        return Math.abs(m - Math.round(m)) < 0.06 ? Math.round(m) + 'M' : m.toFixed(1) + 'M';
      }
      if (n < 1000) return String(n);
      const k = n / 1000;
      return k >= 100 || Number.isInteger(k) ? Math.round(k) + 'k' : k.toFixed(1) + 'k';
    }

    function renderContextBadge(usage) {
      if (!usage) {
        contextBadge.textContent = 'ctx 0%';
        contextBadge.className = 'badge';
        return;
      }
      contextBadge.textContent =
        'ctx ' + formatTok(usage.usedTokens) + '/' + formatTok(usage.windowTokens) + ' (' + usage.percent + '%)';
      contextBadge.className = usage.percent >= 80 ? 'badge warn' : 'badge';
    }

    async function refreshCurrentSessionUsage() {
      const res = await fetch('/api/sessions/' + encodeURIComponent(sessionId));
      if (!res.ok) {
        renderContextBadge(null);
        return;
      }
      const data = await res.json();
      renderContextBadge(data.contextUsage);
    }

    async function loadSession(id) {
      sessionId = id;
      log.textContent = '';
      const res = await fetch('/api/sessions/' + encodeURIComponent(id));
      if (!res.ok) {
        renderContextBadge(null);
        return;
      }
      const data = await res.json();
      renderContextBadge(data.contextUsage);
      for (const m of data.messages || []) {
        const parts = m.parts || [];
        const compaction = parts.find((p) => p.type === 'data-compaction');
        if (compaction && compaction.data && compaction.data.summary) {
          appendMessage('assistant', '[Context compacted]\\n' + compaction.data.summary);
          continue;
        }
        const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('');
        const reasoning = parts.filter((p) => p.type === 'reasoning').map((p) => p.text).join('');
        const toolParts = parts.filter((p) => typeof p.type === 'string' && p.type.startsWith('tool-'));
        if (!text && !reasoning && toolParts.length === 0) continue;
        const el = appendMessage(m.role, text);
        if (reasoning) {
          const reasonEl = el.querySelector('.reasoning');
          reasonEl.hidden = false;
          reasonEl.textContent = reasoning;
        }
        if (toolParts.length > 0) {
          const toolsEl = el.querySelector('.tools');
          for (const tp of toolParts) {
            const t = document.createElement('div');
            t.className = 'tool';
            const toolName = tp.toolName || tp.type.slice(5);
            t.textContent = 'tool ' + toolName + '(' + JSON.stringify(tp.input ?? {}) + ')';
            toolsEl.appendChild(t);
          }
        }
      }
    }

    sessionSelect.addEventListener('change', () => loadSession(sessionSelect.value));

    async function refreshMcpStatus() {
      const data = await fetch('/api/mcp/status').then((r) => r.json()).catch(() => ({ servers: [] }));
      const connected = (data.servers || []).filter((s) => s.status === 'connected');
      if (connected.length > 0) {
        const tools = connected.reduce((sum, s) => sum + s.toolCount, 0);
        mcpBadge.textContent = 'MCP: ' + connected.length + ' (' + tools + ' tools)';
        mcpBadge.hidden = false;
      } else {
        mcpBadge.hidden = true;
      }
    }

    function renderSelectedProvider() {
      if (!authStatus) return;
      const p = authStatus.providers.find((x) => x.id === providerSelect.value);
      if (!p) return;
      providerStatusHint.textContent = p.configured
        ? 'Status: configured (' + p.authType + ', ' + p.source + ', ' + (p.masked || 'set') + ')'
        : 'Status: not configured (env fallback: ' + (p.envVars.join(', ') || 'none') + ')';
      apiKeyInput.value = '';
      baseUrlInput.value = p.baseURL;
      baseUrlField.hidden = !p.allowCustomBaseUrl;
      modelInput.value = (p.id === authStatus.defaultProvider && authStatus.defaultModel) ? authStatus.defaultModel : p.defaultModel;
      oauthSection.hidden = !p.supportsOAuth;
      logoutProviderBtn.disabled = !p.configured;
    }

    async function refreshAuthStatus() {
      const data = await fetch('/api/auth/status').then((r) => r.json());
      authStatus = data;
      const prevSelected = providerSelect.value;
      providerSelect.innerHTML = '';
      for (const p of data.providers) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.name + (p.configured ? ' ✓' : '') + (p.supportsOAuth ? ' [OAuth]' : '');
        providerSelect.appendChild(opt);
      }
      if (prevSelected && data.providers.some((p) => p.id === prevSelected)) {
        providerSelect.value = prevSelected;
      } else if (data.active?.providerId && data.providers.some((p) => p.id === data.active.providerId)) {
        providerSelect.value = data.active.providerId;
      } else if (data.defaultProvider) {
        providerSelect.value = data.defaultProvider;
      }
      if (data.active) {
        modelBadge.textContent = data.active.providerId + '/' + data.active.modelId;
        modelBadge.className = 'badge ok';
      } else {
        modelBadge.textContent = 'Not configured — Click Settings';
        modelBadge.className = 'badge warn';
      }
      renderSelectedProvider();
    }

    providerSelect.addEventListener('change', renderSelectedProvider);
    settingsBtn.addEventListener('click', () => { settingsModal.classList.add('open'); refreshAuthStatus(); });
    modelBadge.addEventListener('click', () => { settingsModal.classList.add('open'); refreshAuthStatus(); });
    closeSettingsBtn.addEventListener('click', () => settingsModal.classList.remove('open'));

    saveProviderBtn.addEventListener('click', async () => {
      const payload = {
        providerId: providerSelect.value,
        model: modelInput.value.trim() || undefined,
        setAsDefault: true,
      };
      if (apiKeyInput.value.trim()) payload.apiKey = apiKeyInput.value.trim();
      if (!baseUrlField.hidden && baseUrlInput.value.trim()) payload.baseURL = baseUrlInput.value.trim();
      const res = await fetch('/api/auth/provider', {
        method: 'PUT',
        headers: mutatingHeaders(),
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        providerStatusHint.textContent = 'Save failed: ' + (err.error || res.status);
        return;
      }
      await refreshAuthStatus();
      settingsModal.classList.remove('open');
    });

    logoutProviderBtn.addEventListener('click', async () => {
      await fetch('/api/auth/provider/' + encodeURIComponent(providerSelect.value), {
        method: 'DELETE',
        headers: { 'x-ari-token': csrfToken },
      });
      await refreshAuthStatus();
    });

    function stopOAuthPoll() {
      if (oauthPollTimer) { clearInterval(oauthPollTimer); oauthPollTimer = null; }
    }

    function renderOAuthSnapshot(snap) {
      activeOAuthAttempt = snap;
      oauthState.hidden = false;
      oauthState.textContent = '';
      const urlNotice = [...(snap.notices || [])].reverse().find((n) => n.type === 'auth_url');
      const deviceNotice = [...(snap.notices || [])].reverse().find((n) => n.type === 'device_code');
      const progressNotice = [...(snap.notices || [])].reverse().find((n) => n.type === 'progress');

      if (snap.status === 'working') {
        if (deviceNotice) {
          const line = document.createElement('div');
          line.append(document.createTextNode('Enter code at '));
          const href = safeHttpUrl(deviceNotice.verificationUri);
          if (href) {
            const link = document.createElement('a');
            link.href = href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = href;
            line.append(link);
          } else {
            line.append(document.createTextNode(String(deviceNotice.verificationUri || '')));
          }
          line.append(document.createTextNode(':'));
          const codeEl = document.createElement('div');
          codeEl.className = 'device-code';
          codeEl.textContent = String(deviceNotice.userCode || '');
          oauthState.append(line, codeEl);
        } else if (urlNotice) {
          oauthState.append(document.createTextNode('Open authorization page: '));
          const href = safeHttpUrl(urlNotice.url);
          if (href) {
            const link = document.createElement('a');
            link.href = href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = href;
            oauthState.append(link);
          } else {
            oauthState.append(document.createTextNode(String(urlNotice.url || '')));
          }
        } else if (snap.prompt) {
          oauthState.textContent = snap.prompt.prompt.message;
        } else if (progressNotice) {
          oauthState.textContent = progressNotice.message;
        } else {
          oauthState.textContent = 'Waiting for authorization...';
        }
        oauthManual.hidden = !snap.prompt;
        if (snap.prompt?.prompt?.placeholder) {
          oauthCodeInput.placeholder = snap.prompt.prompt.placeholder;
        }
      } else if (snap.status === 'succeeded') {
        stopOAuthPoll();
        oauthManual.hidden = true;
        oauthState.textContent = 'OAuth sign-in complete!';
        refreshAuthStatus();
      } else {
        stopOAuthPoll();
        oauthManual.hidden = true;
        oauthState.textContent = 'OAuth ' + snap.status + (snap.error ? ': ' + snap.error : '');
      }
    }

    oauthStartBtn.addEventListener('click', async () => {
      stopOAuthPoll();
      const res = await fetch('/api/auth/oauth/start', {
        method: 'POST',
        headers: mutatingHeaders(),
        body: JSON.stringify({ providerId: providerSelect.value, setAsDefault: true }),
      });
      const snap = await res.json();
      if (!res.ok) {
        oauthState.hidden = false;
        oauthState.textContent = snap.error || 'Failed to start OAuth';
        return;
      }
      renderOAuthSnapshot(snap);
      const urlNotice = snap.notices?.find((n) => n.type === 'auth_url');
      const safeUrl = urlNotice?.url ? safeHttpUrl(urlNotice.url) : null;
      if (safeUrl) window.open(safeUrl, '_blank', 'noopener,noreferrer');
      oauthPollTimer = setInterval(async () => {
        const next = await fetch('/api/auth/oauth/' + encodeURIComponent(snap.attemptId)).then((r) => r.json());
        renderOAuthSnapshot(next);
      }, 1000);
    });

    oauthSubmitCodeBtn.addEventListener('click', async () => {
      if (!activeOAuthAttempt?.prompt?.id) return;
      await fetch('/api/auth/oauth/' + encodeURIComponent(activeOAuthAttempt.attemptId) + '/answer', {
        method: 'POST',
        headers: mutatingHeaders(),
        body: JSON.stringify({ promptId: activeOAuthAttempt.prompt.id, value: oauthCodeInput.value.trim() }),
      });
      oauthCodeInput.value = '';
    });

    stopBtn.addEventListener('click', async () => {
      if (!activeRunId) return;
      await fetch('/api/runs/' + encodeURIComponent(activeRunId) + '/stop', {
        method: 'POST',
        headers: { 'x-ari-token': csrfToken },
      });
    });

    forkBtn.addEventListener('click', async () => {
      forkBtn.disabled = true;
      statusEl.textContent = 'forking...';
      try {
        const res = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/fork', {
          method: 'POST',
          headers: mutatingHeaders(),
          body: JSON.stringify({}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          appendMessage('assistant', '[Fork failed] ' + (data.error || res.status));
          return;
        }
        await refreshSessions();
        await loadSession(data.id);
        await refreshSessions();
        appendMessage('assistant', '[Forked session into ' + data.id + ']');
      } finally {
        forkBtn.disabled = false;
        statusEl.textContent = 'idle';
      }
    });

    compactBtn.addEventListener('click', async () => {
      compactBtn.disabled = true;
      statusEl.textContent = 'compacting...';
      try {
        const res = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/compact', {
          method: 'POST',
          headers: mutatingHeaders(),
          body: JSON.stringify({}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          appendMessage('assistant', '[Compact failed] ' + (data.error || res.status));
          return;
        }
        if (data.kind === 'applied') {
          renderContextBadge(data.after);
          appendMessage(
            'assistant',
            '[Context compacted: ' +
              formatTok(data.before.usedTokens) +
              ' -> ' +
              formatTok(data.after.usedTokens) +
              ', saved ' +
              formatTok(data.savedTokens) +
              ']\\n' +
              data.summary,
          );
          refreshSessions();
        } else {
          appendMessage('assistant', '[Compact] ' + (data.reason || 'Nothing to compact'));
        }
      } finally {
        compactBtn.disabled = false;
        statusEl.textContent = 'idle';
      }
    });

    clearBtn.addEventListener('click', async () => {
      sessionId = 'web-' + crypto.randomUUID().slice(0, 8);
      log.textContent = '';
      renderContextBadge(null);
      statusEl.textContent = 'new session';
      await refreshSessions();
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      appendMessage('user', text);
      const assistantEl = appendMessage('assistant');
      const bodyEl = assistantEl.querySelector('.body');
      const reasonEl = assistantEl.querySelector('.reasoning');
      const toolsEl = assistantEl.querySelector('.tools');

      sendBtn.disabled = true;
      stopBtn.disabled = false;
      statusEl.textContent = 'streaming...';

      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: mutatingHeaders(),
          body: JSON.stringify({ sessionId, text }),
        });
        activeRunId = res.headers.get('x-ari-run-id');
        if (!res.ok || !res.body) {
          const err = await res.json().catch(() => ({}));
          bodyEl.textContent = 'Error: ' + (err.error || res.status);
          return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\\n\\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const line = frame.split('\\n').find((l) => l.startsWith('data: '));
            if (!line) continue;
            const raw = line.slice(6).trim();
            if (raw === '[DONE]') continue;
            const chunk = JSON.parse(raw);
            if (chunk.type === 'text-delta') bodyEl.textContent += chunk.delta;
            else if (chunk.type === 'reasoning-delta') {
              reasonEl.hidden = false;
              reasonEl.textContent += chunk.delta;
            } else if (chunk.type === 'tool-input-available') {
              const t = document.createElement('div');
              t.className = 'tool';
              t.textContent = 'tool ' + chunk.toolName + '(' + JSON.stringify(chunk.input) + ')';
              toolsEl.appendChild(t);
            } else if (chunk.type === 'error') {
              bodyEl.textContent += '\\n[error] ' + chunk.errorText;
            }
            log.scrollTop = log.scrollHeight;
          }
        }
      } finally {
        activeRunId = null;
        sendBtn.disabled = false;
        stopBtn.disabled = true;
        statusEl.textContent = 'idle';
        refreshSessions();
        refreshCurrentSessionUsage();
      }
    });

    async function refreshRulesStatus() {
      try {
        const res = await fetch('/api/rules');
        if (!res.ok) return;
        const data = await res.json();
        if (data.count > 0) {
          rulesBadge.hidden = false;
          rulesBadge.textContent = 'rules ' + data.count + (data.truncated ? ' (trunc)' : '');
          rulesBadge.title = (data.files || []).map((f) => f.displayPath).join('\\n');
        } else {
          rulesBadge.hidden = true;
        }
      } catch {}
    }

    refreshAuthStatus();
    refreshSessions();
    refreshMcpStatus();
    refreshRulesStatus();
  </script>
</body>
</html>
`;
