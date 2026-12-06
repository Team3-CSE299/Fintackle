(function () {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  const STORAGE_KEYS = {
    conversations: 'fintackle.conversations',
    messages: 'fintackle.messages.',
    demoSession: 'fintackle.demo.session',
    currentConversation: 'fintackle.currentConversation',
  };

  const SAMPLE_FILES = [
    { name: 'Q3 close.xlsx', type: 'XLSX', icon: 'table', size: '24 KB', sample: true },
    { name: 'Q3 ledger.csv', type: 'CSV', icon: 'table', size: '8 KB', sample: true },
    { name: 'Q3 report.pdf', type: 'PDF', icon: 'file-text', size: '156 KB', sample: true },
    { name: 'Review notes.docx', type: 'DOCX', icon: 'file-text', size: '42 KB', sample: true },
    { name: 'Q3.png', type: 'PNG', icon: 'image', size: '312 KB', sample: true },
    { name: 'Locked report.pdf', type: 'PDF', icon: 'lock', size: '89 KB', sample: true, locked: true },
  ];

  const EXAMPLE_PROMPTS = [
    'Compare actual Q3 revenue with plan. Which month drove the variance?',
    'Current assets are $180,000 and current liabilities are $125,000. What is our working capital?',
    'Q3 actual revenue was $3.80M in July, $4.20M in August, and $4.60M in September, against $4.00M planned each month. Explain the variance and model Q4 at −5%, 0%, and +5% growth from Q3.',
    'Review the attached invoice for anomalies and compliance risks.',
    'Build a portfolio allocation model for a 60/40 equity/bond split with quarterly rebalancing.',
  ];

  const SPECIALIST_COLORS = {
    'IDX-01': '#168C70', 'IDX-02': '#0D6652', 'IDX-03': '#A3D9CB',
    'IDX-04': '#881313', 'IDX-05': '#9A470A', 'IDX-06': '#3E4F56',
    'IDX-07': '#1B2D35',
  };

  const SPECIALIST_NAMES = {
    'IDX-01': 'General Financial Query',
    'IDX-02': 'Financial Research & Synthesis',
    'IDX-03': 'Financial Data Analyst',
    'IDX-04': 'Risk & Anomaly Detection',
    'IDX-05': 'Forecasting & Modeling',
    'IDX-06': 'Valuation & Portfolio',
    'IDX-07': 'Personal Finance & Advisory',
  };

  let supabase = null;
  let supabaseConfig = null;
  let currentUser = null;
  let currentConversationId = null;
  let conversations = [];
  let messagesCache = {};
  let attachments = [];
  let selectedSampleFiles = new Set();
  let selectedUploadedFiles = [];
  let clarificationState = null;
  let isStreaming = false;

  async function init() {
    await loadSupabaseConfig();
    initSupabase();
    checkDemoSession();
    bindLoginEvents();
    bindAppEvents();
    setupFileDropzone();
    renderSampleFiles();
    renderExamples();
    await loadConversations();
  }

  const DEMO_EMAIL = 'alex.morgan@example.com';
  const NETWORK_ERR_PATTERNS = ['networkerror', 'failed to fetch', 'fetch', 'authretryablefetcherror', 'invalid api key'];

  function isDemoEmail(email) {
    return String(email || '').toLowerCase() === DEMO_EMAIL;
  }

  function isNetworkAuthError(error) {
    if (!error) return false;
    const hay = (String(error.message || '') + ' ' + String(error.name || '')).toLowerCase();
    return NETWORK_ERR_PATTERNS.some(p => hay.includes(p));
  }

  async function loadSupabaseConfig() {
    try {
      const res = await fetch('/api/config');
      const cfg = await res.json();
      const url = cfg.supabase_url || cfg.supabaseUrl || '';
      const key = cfg.supabase_anon_key || cfg.supabaseAnonKey || '';
      supabaseConfig = { supabase_url: url, supabase_anon_key: key };
    } catch (e) {
      console.warn('Could not load Supabase config:', e);
      supabaseConfig = { supabase_url: '', supabase_anon_key: '' };
    }
  }

  function initSupabase() {
    if (window.supabase && supabaseConfig?.supabase_url && supabaseConfig?.supabase_anon_key) {
      supabase = window.supabase.createClient(supabaseConfig.supabase_url, supabaseConfig.supabase_anon_key);
      supabase.auth.onAuthStateChange((event, session) => {
        if (session?.user) {
          currentUser = session.user;
          localStorage.removeItem(STORAGE_KEYS.demoSession);
          showApp();
        } else {
          currentUser = null;
          showLogin();
        }
      });
    }
  }

  function checkDemoSession() {
    const demo = localStorage.getItem(STORAGE_KEYS.demoSession);
    if (demo) {
      currentUser = { id: 'demo-user', email: 'alex.morgan@example.com', user_metadata: { full_name: 'Alex Morgan', avatar_url: '' } };
      showApp();
    } else if (supabase) {
      supabase.auth.getSession().then(({ data: { session } }) => {
        if (session?.user) {
          currentUser = session.user;
          showApp();
        } else {
          showLogin();
        }
      }).catch(showLogin);
    } else {
      showLogin();
    }
  }

  function clearLoginErrors() {
    const emailError = $('#loginEmailError');
    const passError = $('#loginPasswordError');
    if (emailError) emailError.textContent = '';
    if (passError) passError.textContent = '';
    $('#loginEmail').classList.remove('error');
    $('#loginPassword').classList.remove('error');
  }

  function enterDemoSession(email) {
    localStorage.setItem(STORAGE_KEYS.demoSession, JSON.stringify({ email, name: 'Alex Morgan' }));
    currentUser = { id: 'demo-user', email, user_metadata: { full_name: 'Alex Morgan' } };
    showApp();
  }

  function showLogin() {
    $('#loginView').classList.remove('hide');
    $('#appView').classList.add('hide');
    $('#loginEmail').focus();
  }

  function showApp() {
    $('#loginView').classList.add('hide');
    $('#appView').classList.remove('hide');
    renderConversations();
    if (!currentConversationId && conversations.length > 0) {
      selectConversation(conversations[0].id);
    } else if (!currentConversationId) {
      newConversation();
    }
    updateUserAvatar();
  }

  async function handleGoogleLogin() {
    const errEl = $('#googleLoginError');
    const btn = $('#googleLoginBtn');
    if (errEl) errEl.textContent = '';
    if (!supabase) {
      if (errEl) errEl.textContent = 'Google sign-in is not configured yet (missing Supabase keys on the server).';
      return;
    }
    btn.disabled = true;
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: window.location.origin + window.location.pathname,
          queryParams: { prompt: 'select_account' },
        },
      });
      if (error) throw error;
      // The browser now redirects to Google; onAuthStateChange runs when it comes back.
    } catch (err) {
      console.error('Google sign-in failed:', err);
      if (errEl) errEl.textContent = (err && err.message) || 'Google sign-in failed. Please try again.';
      btn.disabled = false;
    }
  }

  async function handleSignOut() {
    try { if (supabase) await supabase.auth.signOut(); } catch (e) { console.warn('Sign out error:', e); }
    localStorage.removeItem(STORAGE_KEYS.demoSession);
    currentUser = null;
    currentConversationId = null;
    window.location.reload();
  }

  function bindLoginEvents() {
    const googleBtn = $('#googleLoginBtn');
    if (googleBtn) googleBtn.addEventListener('click', handleGoogleLogin);
    $('#loginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = $('#loginEmail').value.trim();
      const password = $('#loginPassword').value;
      const emailError = $('#loginEmailError');
      const passError = $('#loginPasswordError');
      const btn = $('#loginBtn');
      const btnLabel = btn.querySelector('.login-btn-label');

      emailError.textContent = '';
      passError.textContent = '';
      $('#loginEmail').classList.remove('error');
      $('#loginPassword').classList.remove('error');

      let valid = true;
      if (!email) { emailError.textContent = 'Enter your email address.'; $('#loginEmail').classList.add('error'); valid = false; }
      if (!password) { passError.textContent = 'Enter your password.'; $('#loginPassword').classList.add('error'); valid = false; }
      if (!valid) return;

      btn.disabled = true;
      btnLabel.textContent = 'Signing in…';

      if (supabase) {
        let error = null;
        try {
          const result = await supabase.auth.signInWithPassword({ email, password });
          error = result?.error || null;
          if (!error && result?.data?.user) {
            currentUser = result.data.user;
            localStorage.removeItem(STORAGE_KEYS.demoSession);
            showApp();
            btn.disabled = false;
            btnLabel.textContent = 'Log in';
            return;
          }
        } catch (authErr) {
          error = authErr;
        }

        if (error && (isNetworkAuthError(error) || isDemoEmail(email))) {
          console.warn('Supabase auth unavailable, using demo session:', error);
          clearLoginErrors();
          enterDemoSession(email);
          btn.disabled = false;
          btnLabel.textContent = 'Log in';
          return;
        }

        if (error) {
          passError.textContent = error.message || 'Login failed.';
          $('#loginPassword').classList.add('error');
          btn.disabled = false;
          btnLabel.textContent = 'Log in';
          return;
        }
      } else {
        if (isDemoEmail(email)) {
          clearLoginErrors();
          enterDemoSession(email);
        } else {
          emailError.textContent = 'Demo only supports ' + DEMO_EMAIL;
          $('#loginEmail').classList.add('error');
        }
        btn.disabled = false;
        btnLabel.textContent = 'Log in';
      }
    });

    $$('.password-toggle').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = $('#' + btn.dataset.target);
        const isPassword = target.type === 'password';
        target.type = isPassword ? 'text' : 'password';
        btn.setAttribute('aria-pressed', isPassword);
      });
    });
  }

  function bindAppEvents() {
    const signOutBtn = $('#signOutBtn');
    if (signOutBtn) signOutBtn.addEventListener('click', handleSignOut);
    $('#newChatBtn').addEventListener('click', newConversation);
    $('#hideHistoryBtn').addEventListener('click', () => {
      $('#sidebar').classList.toggle('collapsed');
    });
    $('#hideAgentBtn').addEventListener('click', () => {
      $('#inspector').classList.toggle('hide');
    });
    $('#attachBtn').addEventListener('click', () => $('#attachmentModal').showModal());
    $('#attachmentModal').addEventListener('close', () => resetAttachmentModal());
    $('#fileInput').addEventListener('change', handleFileSelect);
    $('#attachConfirmBtn').addEventListener('click', confirmAttachments);
    $('#chatForm').addEventListener('submit', handleSendMessage);
    $('#chatInput').addEventListener('input', () => { autoResizeTextarea(); updateSendButton(); });
    $('#chatInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (isStreaming) return;
        const val = $('#chatInput').value.trim();
        if (!val && !attachments.length) return;
        $('#chatForm').dispatchEvent(new Event('submit', { cancelable: true }));
      }
    });
    $('#exampleBtn').addEventListener('click', toggleExamplePopover);
    $('#decisionEngine').addEventListener('change', () => {
      if (currentConversationId) {
        saveConversationMeta({ decisionEngine: $('#decisionEngine').value });
      }
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#examplePopover') && !e.target.closest('#exampleBtn')) {
        $('#examplePopover').classList.add('hide');
      }
    });
    $$('.modal-close').forEach(btn => btn.addEventListener('click', () => btn.closest('dialog').close()));
  }

  function autoResizeTextarea() {
    const ta = $('#chatInput');
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 180) + 'px';
  }

  function updateSendButton() {
    const hasContent = $('#chatInput').value.trim().length > 0 || attachments.length > 0;
    $('#sendBtn').disabled = isStreaming || !hasContent;
  }

  function toggleExamplePopover() {
    const popover = $('#examplePopover');
    popover.classList.toggle('hide');
    if (!popover.classList.contains('hide')) {
      const rect = $('#exampleBtn').getBoundingClientRect();
      popover.style.left = rect.left + 'px';
      popover.style.bottom = (window.innerHeight - rect.top + 8) + 'px';
    }
  }

  function renderExamples() {
    $('#exampleList').innerHTML = EXAMPLE_PROMPTS.map(p => `<button role="menuitem">${escapeHtml(p)}</button>`).join('');
    $$('#exampleList button').forEach(btn => {
      btn.addEventListener('click', () => {
        $('#chatInput').value = btn.textContent;
        $('#chatInput').dispatchEvent(new Event('input'));
        $('#examplePopover').classList.add('hide');
        $('#chatInput').focus();
      });
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]);
  }

  function formatTime(date) {
    return new Date(date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function formatDate(date) {
    const d = new Date(date);
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return 'Today';
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  function updateUserAvatar() {
    if (currentUser) {
      const meta = currentUser.user_metadata || {};
      const name = meta.full_name || meta.name || currentUser.email?.split('@')[0] || 'User';
      const initials = name.split(' ').filter(Boolean).map(n => n[0]).join('').toUpperCase().slice(0, 2);
      const photo = meta.avatar_url || meta.picture || '';
      $('#userAvatarBtn').innerHTML = photo
        ? `<img src="${escapeHtml(photo)}" alt="" referrerpolicy="no-referrer">`
        : `<span>${escapeHtml(initials)}</span>`;
      $$('.user-name').forEach(el => el.textContent = name);
      const ws = $('.user-workspace');
      if (ws && currentUser.email) ws.textContent = currentUser.email;
    }
  }

  async function loadConversations() {
    if (supabase && currentUser && !currentUser.id.startsWith('demo-')) {
      try {
        const { data, error } = await supabase
          .from('conversations')
          .select('*')
          .eq('user_id', currentUser.id)
          .order('updated_at', { ascending: false });
        if (!error && data) {
          conversations = data;
        } else {
          loadLocalConversations();
        }
      } catch (e) {
        loadLocalConversations();
      }
    } else {
      loadLocalConversations();
    }
    renderConversations();
  }

  function loadLocalConversations() {
    try {
      const stored = localStorage.getItem(STORAGE_KEYS.conversations);
      conversations = stored ? JSON.parse(stored) : [];
    } catch { conversations = []; }
  }

  function saveConversations() {
    if (supabase && currentUser && !currentUser.id.startsWith('demo-')) {
      // Supabase handles persistence via RLS
    } else {
      localStorage.setItem(STORAGE_KEYS.conversations, JSON.stringify(conversations));
    }
  }

  function renderConversations() {
    const list = $('#conversationsList');
    if (!conversations.length) {
      list.innerHTML = '<li class="meta" style="padding: 16px; color: var(--ft-slate); font-size: 12px;">No conversations yet</li>';
      return;
    }
    list.innerHTML = conversations.map(conv => `
      <button class="conversation-item ${conv.id === currentConversationId ? 'active' : ''}"
              data-id="${escapeHtml(conv.id)}"
              aria-current="${conv.id === currentConversationId ? 'true' : 'false'}">
        <svg class="conv-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
        </svg>
        <span class="conv-title">${escapeHtml(conv.title || 'Untitled')}</span>
      </button>
    `).join('');
    $$('#conversationsList .conversation-item').forEach(btn => {
      btn.addEventListener('click', () => selectConversation(btn.dataset.id));
    });
  }

  async function selectConversation(id) {
    currentConversationId = id;
    localStorage.setItem(STORAGE_KEYS.currentConversation, id);
    renderConversations();
    await loadMessages(id);
    updateConversationTitle(id);
    updateInspectorForConversation(id);
  }

  function updateConversationTitle(id) {
    const conv = conversations.find(c => c.id === id);
    if (conv) {
      $('#conversationTitle').textContent = conv.title || 'Untitled';
    }
  }

  async function loadMessages(conversationId) {
    if (messagesCache[conversationId]) {
      renderMessages(messagesCache[conversationId]);
      return;
    }

    if (supabase && currentUser && !currentUser.id.startsWith('demo-')) {
      try {
        const { data, error } = await supabase
          .from('messages')
          .select('*')
          .eq('conversation_id', conversationId)
          .order('created_at', { ascending: true });
        if (!error && data) {
          messagesCache[conversationId] = data;
          renderMessages(data);
          return;
        }
      } catch (e) {}
    }

    try {
      const stored = localStorage.getItem(STORAGE_KEYS.messages + conversationId);
      const messages = stored ? JSON.parse(stored) : [];
      messagesCache[conversationId] = messages;
      renderMessages(messages);
    } catch { renderMessages([]); }
  }

  function renderMessages(messages) {
    const container = $('#messagesList');
    if (!messages.length) {
      container.innerHTML = `
        <div class="welcome-state" style="display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; color: var(--ft-slate); text-align: center; padding: 40px;">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="width: 64px; height: 64px; margin-bottom: 16px; opacity: 0.3;">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
          </svg>
          <h3 style="font-family: var(--ft-font-sans); font-size: 20px; font-weight: 600; color: var(--ft-carbon); margin-bottom: 8px;">Start a conversation</h3>
          <p style="font-size: 14px; max-width: 320px;">Ask a finance question, paste figures, or attach source files.</p>
        </div>
      `;
      return;
    }
    container.innerHTML = messages.map(renderMessage).join('');
    container.scrollTop = container.scrollHeight;
  }

  function renderMessage(msg) {
    const isUser = msg.role === 'user';
    const time = formatTime(msg.created_at);
    const attachmentsHtml = msg.attachments?.length ? `
      <div class="message-attachments">
        ${msg.attachments.map(a => `
          <span class="attachment-chip" data-source="${escapeHtml(a.filename)}">
            <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>
            ${escapeHtml(a.filename)}
          </span>
        `).join('')}
      </div>
    ` : '';

    const sourcesHtml = msg.sources?.length ? `
      <div class="message-sources">
        ${msg.sources.map(s => `
          <a class="source-link" data-source="${escapeHtml(s.filename)}" data-location="${escapeHtml(s.location || '')}">
            Source · ${escapeHtml(s.filename)} ${s.location ? '· ' + escapeHtml(s.location) : ''}
          </a>
        `).join('')}
      </div>
    ` : '';

    return `
      <div class="message ${isUser ? 'user' : 'assistant'}" data-id="${escapeHtml(msg.id)}">
        <div class="message-avatar">${isUser ? 'AM' : 'FT'}</div>
        <div class="message-content">
          <div class="message-header">
            <span class="message-role">${isUser ? 'You' : (msg.agent_name || 'Fintackle')}</span>
            <span class="message-time">${time}</span>
            ${(!isUser && msg.multi_routed) ? `<span class="verified-badge">${(msg.candidates || []).length} agents${msg.judge_used ? ' · judged' : ''}</span>` : ''}
          </div>
          <div class="message-body">${isUser ? escapeHtml(msg.content) : formatMarkdown(msg.content)}</div>
          ${attachmentsHtml}
          ${sourcesHtml}
        </div>
      </div>
    `;
  }

  function renderMath(tex, display) {
    if (window.katex) {
      try {
        return window.katex.renderToString(tex, { displayMode: display, throwOnError: false });
      } catch (e) { /* fall through to plain rendering */ }
    }
    return `<span class="${display ? 'math-block' : 'math-inline'}">${escapeHtml(tex)}</span>`;
  }

  function formatMarkdown(md) {
    const math = [];
    let text = String(md || '');
    text = text.replace(/\$\$([\s\S]+?)\$\$/g, (m, tex) => {
      const token = `\u0000KTX${math.length}\u0000`;
      math.push({ tex, display: true, token });
      return token;
    }).replace(/\\\(([^\n]+?)\\\)/g, (m, tex) => {
      const token = `\u0000KTX${math.length}\u0000`;
      math.push({ tex, display: false, token });
      return token;
    });

    let html = escapeHtml(text);
    html = html.replace(/```(\w*)\n([\s\S]*?)```/g, '<pre><code>$2</code></pre>');
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
    html = html.replace(/^#### (.+)$/gm, '<h4>$1</h4>');
    html = html.replace(/^### (.+)$/gm, '<h3>$1</h3>');
    html = html.replace(/^## (.+)$/gm, '<h2>$1</h2>');
    html = html.replace(/^# (.+)$/gm, '<h1>$1</h1>');
    html = html.replace(/^\|(.+)\|$/gm, (match) => {
      const cells = match.split('|').slice(1, -1).map(c => c.trim());
      return '<tr>' + cells.map((c, i) => `<td>${c}</td>`).join('') + '</tr>';
    });
    html = html.replace(/(<tr>.*<\/tr>\n?)+/g, '<table>$&</table>');
    html = html.replace(/\n/g, '<br>');
    html = html.replace(/\u0000KTX(\d+)\u0000/g, (m, i) => renderMath(math[i].tex, math[i].display));
    return html;
  }

  function newConversation() {
    const id = 'conv_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const title = 'New chat';
    const conv = { id, title, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    conversations.unshift(conv);
    saveConversations();
    currentConversationId = id;
    messagesCache[id] = [];
    renderConversations();
    selectConversation(id);
  }

  function saveConversationMeta(meta) {
    const conv = conversations.find(c => c.id === currentConversationId);
    if (conv) {
      Object.assign(conv, meta, { updated_at: new Date().toISOString() });
      saveConversations();
    }
  }

  async function saveMessage(conversationId, message) {
    if (!messagesCache[conversationId]) messagesCache[conversationId] = [];
    messagesCache[conversationId].push(message);

    if (supabase && currentUser && !currentUser.id.startsWith('demo-')) {
      try {
        await supabase.from('messages').insert({
          id: message.id,
          conversation_id: conversationId,
          user_id: currentUser.id,
          role: message.role,
          content: message.content,
          agent_name: message.agent_name,
          agent_id: message.agent_id,
          agent_model: message.agent_model,
          decision_engine: message.decision_engine,
          attachments: message.attachments,
          sources: message.sources,
          created_at: message.created_at,
        });
      } catch (e) { console.warn('Supabase message save failed:', e); }
    } else {
      localStorage.setItem(STORAGE_KEYS.messages + conversationId, JSON.stringify(messagesCache[conversationId]));
    }
  }

  function handleFileSelect(e) {
    const files = Array.from(e.target.files);
    processUploadedFiles(files);
  }

  function setupFileDropzone() {
    const dz = $('#fileDropzone');
    ['dragenter', 'dragover'].forEach(evt => {
      dz.addEventListener(evt, (e) => { e.preventDefault(); dz.classList.add('drag-active'); });
    });
    ['dragleave', 'drop'].forEach(evt => {
      dz.addEventListener(evt, (e) => { e.preventDefault(); dz.classList.remove('drag-active'); });
    });
    dz.addEventListener('drop', (e) => {
      const files = Array.from(e.dataTransfer.files);
      processUploadedFiles(files);
    });
    dz.addEventListener('click', () => $('#fileInput').click());
  }

  function processUploadedFiles(files) {
    const validTypes = ['.xlsx', '.xls', '.csv', '.pdf', '.docx', '.png', '.jpg', '.jpeg'];
    files.forEach(file => {
      const ext = file.name.toLowerCase().substring(file.name.lastIndexOf('.'));
      if (!validTypes.includes(ext)) return;
      if (selectedUploadedFiles.some(f => f.name === file.name && f.size === file.size)) return;
      selectedUploadedFiles.push(file);
    });
    renderSelectedFiles();
    updateAttachConfirm();
  }

  function renderSampleFiles() {
    const grid = $('#fileGrid');
    grid.innerHTML = SAMPLE_FILES.map((f, i) => `
      <label class="sample-file ${f.selected ? 'selected' : ''}" data-index="${i}">
        <input type="checkbox" ${f.locked ? 'disabled' : ''} ${f.selected ? 'checked' : ''}>
        <svg class="file-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          ${getFileIcon(f.icon)}
        </svg>
        <span class="file-name">${escapeHtml(f.name)}</span>
        <span class="file-type">${escapeHtml(f.type)}</span>
      </label>
    `).join('');
    $$('#fileGrid .sample-file').forEach(label => {
      label.addEventListener('click', (e) => {
        if (e.target.type === 'checkbox') return;
        const idx = parseInt(label.dataset.index);
        const file = SAMPLE_FILES[idx];
        if (file.locked) return;
        file.selected = !file.selected;
        label.classList.toggle('selected', file.selected);
        label.querySelector('input').checked = file.selected;
        updateAttachConfirm();
      });
    });
  }

  function getFileIcon(type) {
    switch (type) {
      case 'table': return '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>';
      case 'file-text': return '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/>';
      case 'image': return '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>';
      case 'lock': return '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>';
    }
  }

  function renderSelectedFiles() {
    const container = $('#selectedFiles');
    const allSelected = [
      ...SAMPLE_FILES.filter(f => f.selected).map(f => ({ ...f, sample: true })),
      ...selectedUploadedFiles.map(f => ({ name: f.name, type: f.name.split('.').pop().toUpperCase(), size: formatFileSize(f.size), file: f, sample: false }))
    ];
    if (!allSelected.length) { container.classList.add('hide'); return; }
    container.classList.remove('hide');
    container.innerHTML = allSelected.map((f, i) => `
      <div class="selected-file-row">
        <div class="selected-file-info">
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${getFileIcon(getIconType(f.type))}</svg>
          <span class="name">${escapeHtml(f.name)}</span>
          <span class="size">${f.size}</span>
        </div>
        <button type="button" class="btn-remove" data-idx="${i}" data-sample="${f.sample}" aria-label="Remove ${escapeHtml(f.name)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
    `).join('');
    $$('#selectedFiles .btn-remove').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.idx);
        const sample = btn.dataset.sample === 'true';
        if (sample) {
          SAMPLE_FILES[idx].selected = false;
        } else {
          selectedUploadedFiles.splice(idx - SAMPLE_FILES.filter(f => f.selected).length, 1);
        }
        renderSampleFiles();
        renderSelectedFiles();
        updateAttachConfirm();
      });
    });
  }

  function getIconType(type) {
    if (type === 'XLSX' || type === 'CSV') return 'table';
    if (type === 'PDF' || type === 'DOCX') return 'file-text';
    if (type === 'PNG' || type === 'JPG' || type === 'JPEG') return 'image';
    return 'file-text';
  }

  function formatFileSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function updateAttachConfirm() {
    const hasFiles = SAMPLE_FILES.some(f => f.selected) || selectedUploadedFiles.length > 0;
    $('#attachConfirmBtn').disabled = !hasFiles;
  }

  function confirmAttachments() {
    attachments = [
      ...SAMPLE_FILES.filter(f => f.selected).map(f => ({ filename: f.name, type: f.type, sample: true })),
      ...selectedUploadedFiles.map(f => ({ filename: f.name, type: f.name.split('.').pop().toUpperCase(), sample: false, file: f })),
    ];
    $('#attachmentModal').close();
    updateAttachmentsUI();
  }

  function resetAttachmentModal() {
    SAMPLE_FILES.forEach(f => f.selected = false);
    selectedUploadedFiles = [];
    renderSampleFiles();
    renderSelectedFiles();
    updateAttachConfirm();
    $('#fileInput').value = '';
  }

  function updateAttachmentsUI() {
    const wrapper = $('#chatInput').closest('.chat-input-wrapper');
    let chipContainer = wrapper.querySelector('.attached-chips');
    if (!chipContainer) {
      chipContainer = document.createElement('div');
      chipContainer.className = 'attached-chips';
      chipContainer.style.cssText = 'display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px;';
      wrapper.insertBefore(chipContainer, $('#chatInput').parentElement);
    }
    chipContainer.innerHTML = attachments.map((a, i) => `
      <span class="attachment-chip" data-idx="${i}">
        <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${getFileIcon(getIconType(a.type))}</svg>
        ${escapeHtml(a.filename)}
        <button type="button" class="remove" aria-label="Remove" style="margin-left: 6px; padding: 0; background: none; border: none; color: var(--ft-slate); cursor: pointer;">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </span>
    `).join('');
    $$('#chatForm .attachment-chip .remove').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.closest('.attachment-chip').dataset.idx);
        attachments.splice(idx, 1);
        updateAttachmentsUI();
      });
    });
    updateSendButton();
    $('#decisionEngine').value = attachments.length > 0 ? 'Gemini decision API' : 'Drex Max Finance';
  }

  function getLockedAgentForConversation(convId) {
    if (!convId) return null;
    const msgs = messagesCache[convId] || [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i] && msgs[i].role === 'assistant' && msgs[i].agent_id) return msgs[i].agent_id;
    }
    const conv = conversations.find(c => c.id === convId);
    if (conv && conv.locked_agent) return conv.locked_agent;
    return null;
  }

  async function handleSendMessage(e, override) {
    if (e && e.preventDefault) e.preventDefault();
    if (isStreaming) return;

    const lockedAgentId = getLockedAgentForConversation(currentConversationId);
    const forcedAgentId = (override && override.forcedAgentId) || (clarificationState && clarificationState.forcedAgentId) || lockedAgentId || null;
    const prompt = String((override && override.prompt != null) ? override.prompt : $('#chatInput').value).trim();
    const overrideAttachments = override && override.attachmentData;
    const hasAttachments = overrideAttachments ? overrideAttachments.length > 0 : attachments.length > 0;
    if (!prompt && !hasAttachments) return;

    const multiRoute = $('#multiRouteToggle') ? $('#multiRouteToggle').checked : true;
    const threshold = parseFloat(($('#thresholdSelect') || {}).value) || 0.85;
    const judgeEnabled = multiRoute;

    isStreaming = true;
    $('#sendBtn').disabled = true;

    // Build the attachment payload BEFORE clearing attachments (fixes empty-send wipe).
    let attachmentData;
    if (overrideAttachments) {
      attachmentData = overrideAttachments;
    } else {
      attachmentData = await Promise.all(attachments.map(async a => {
        if (a.sample) return { filename: a.filename, type: a.type };
        return { filename: a.filename, type: a.type, content: await fileToBase64(a.file) };
      }));
    }

    const decisionEngine = attachmentData.length > 0 ? 'Gemini decision API' : 'Drex Max Finance';
    $('#decisionEngine').value = decisionEngine;

    if (!override) {
      $('#chatInput').value = '';
      $('#chatInput').style.height = 'auto';
      updateSendButton();
    }

    const userMsg = {
      id: 'msg_' + Date.now().toString(36),
      role: 'user',
      content: prompt,
      attachments: attachmentData.map(a => ({ filename: a.filename, type: a.type })),
      created_at: new Date().toISOString(),
    };
    await saveMessage(currentConversationId, userMsg);
    renderMessages(messagesCache[currentConversationId]);
    if (!override) {
      updateAttachmentsUI();
      attachments = [];
    }

    showTyping(true);

    try {
      const body = { prompt, attachments: attachmentData, decisionEngine, threshold, judgeEnabled, multiRoute, conversation_id: currentConversationId };
      if (forcedAgentId) {
        body.forcedAgentId = forcedAgentId;
      }

      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const data = await res.json();
      showTyping(false);

      if (data.status === 'clarification') {
        showClarification(data, { prompt, attachmentData });
        return;
      }

      clarificationState = null;
      $('#clarificationPanel').classList.add('hide');

      const assistantMsg = {
        id: 'msg_' + Date.now().toString(36),
        role: 'assistant',
        content: data.answer,
        agent_name: data.assigned_agent_name,
        agent_id: data.assigned_agent,
        agent_model: data.agent_model,
        decision_engine: data.decision_engine,
        routing_reason: data.routing_reason,
        candidates: data.candidates || [],
        multi_routed: !!data.multi_routed,
        judge_used: !!data.judge_used,
        sources: data.source_citation ? Object.entries(data.source_citation).map(([k, v]) => ({ filename: k.split(':')[0], location: k, excerpt: v })) : [],
        created_at: new Date().toISOString(),
      };
      await saveMessage(currentConversationId, assistantMsg);
      renderMessages(messagesCache[currentConversationId]);
      if (data.assigned_agent) {
        const conv = conversations.find(c => c.id === currentConversationId);
        if (conv) { conv.locked_agent = data.assigned_agent; saveConversations(); }
      }
      updateInspector(data);
      updateConversationTitleFromResponse(data, prompt);

    } catch (err) {
      showTyping(false);
      console.error('Chat error:', err);
      const errorMsg = {
        id: 'msg_' + Date.now().toString(36),
        role: 'assistant',
        content: 'Sorry, something went wrong. Please try again.',
        created_at: new Date().toISOString(),
      };
      await saveMessage(currentConversationId, errorMsg);
      renderMessages(messagesCache[currentConversationId]);
    } finally {
      isStreaming = false;
      $('#sendBtn').disabled = false;
      updateSendButton();
      $('#chatInput').focus();
    }
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  function showTyping(show) {
    const indicator = $('#typingIndicator');
    if (!indicator) return;
    if (show) {
      indicator.classList.remove('hide');
      indicator.setAttribute('aria-hidden', 'false');
      $('#messagesContainer').scrollTop = $('#messagesContainer').scrollHeight;
    } else {
      indicator.classList.add('hide');
      indicator.setAttribute('aria-hidden', 'true');
    }
  }

  function showClarification(data, pending) {
    clarificationState = data;
    clarificationState.pendingPrompt = (pending && pending.prompt) || '';
    clarificationState.pendingAttachments = (pending && pending.attachmentData) || [];
    $('#clarificationSubtitle').textContent = data.clarification.subtitle;
    $('#clarificationEngine').textContent = data.decision_engine || 'Drex Max Finance';
    const options = $('#clarificationOptions');
    options.innerHTML = data.clarification.options.map((opt, i) => `
      <label class="clarification-option" data-id="${escapeHtml(opt.id)}">
        <input type="radio" name="clarification" value="${escapeHtml(opt.id)}" ${i === 0 ? 'checked' : ''}>
        <span class="opt-name">${escapeHtml(opt.name)}</span>
        <span class="opt-id">${escapeHtml(opt.id)} · ${(opt.score * 100).toFixed(0)}%</span>
      </label>
    `).join('');
    $$('#clarificationOptions input').forEach(radio => {
      radio.addEventListener('change', () => {
        const pendingPrompt = clarificationState.pendingPrompt;
        const pendingAttachments = clarificationState.pendingAttachments;
        $('#clarificationPanel').classList.add('hide');
        handleSendMessage(new Event('submit'), {
          prompt: pendingPrompt,
          attachmentData: pendingAttachments,
          forcedAgentId: radio.value,
        });
      });
    });
    $('#clarificationPanel').classList.remove('hide');
    $('#messagesContainer').scrollTop = $('#messagesContainer').scrollHeight;
  }

  function updateInspector(data) {
    const agent = data.assigned_agent;
    const color = SPECIALIST_COLORS[agent] || '#168C70';

    $('#assignedAgent').innerHTML = `
      <span class="agent-name">${escapeHtml(data.assigned_agent_name)}</span>
      <span class="agent-id">${escapeHtml(agent)}</span>
    `;
    $('#whyAgent').textContent = data.routing_reason || '—';
    $('#agentModel').textContent = data.agent_model || '—';
    $('#decisionEngine').value = data.decision_engine || 'Drex Max Finance';
    renderRoutingSVG(agent, (data.candidates || []).map(c => c.agent_id));
    renderCandidates(data.candidates || [], data.judge_used);
  }

  function renderCandidates(cands, judgeUsed) {
    const el = $('#candidatesPanel');
    if (!el) return;
    if (!cands || cands.length < 2) {
      el.innerHTML = '<p class="agent-subtext">One specialist answered. When confidence is below your threshold, several answer in parallel and the best is chosen.</p>';
      return;
    }
    el.innerHTML = cands.map(c => `
      <div class="candidate-card ${c.is_winner ? 'winner' : ''}">
        <div class="candidate-top">
          <span class="candidate-label">${escapeHtml(c.label || '')}</span>
          ${c.is_winner ? `<span class="candidate-badge">${judgeUsed ? 'Judge pick' : 'Top score'}</span>` : ''}
        </div>
        <div class="candidate-name">${escapeHtml(c.agent || '')}</div>
        <div class="candidate-meta">${escapeHtml(c.agent_id || '')} · ${Math.round((c.score || 0) * 100)}% match · ${Number(c.time_ms) || 0} ms</div>
      </div>`).join('');
  }

  function renderRoutingSVG(activeAgent, candidateIds) {
    candidateIds = candidateIds || [];
    const container = $('#routingSvg');
    const specialists = [
      { id: 'IDX-01', name: 'General Financial Query', short: 'General' },
      { id: 'IDX-02', name: 'Financial Research & Synthesis', short: 'Research' },
      { id: 'IDX-03', name: 'Financial Data Analyst', short: 'Data Analyst' },
      { id: 'IDX-04', name: 'Risk & Anomaly Detection', short: 'Risk' },
      { id: 'IDX-05', name: 'Forecasting & Modeling', short: 'Forecasting' },
      { id: 'IDX-06', name: 'Valuation & Portfolio', short: 'Valuation' },
      { id: 'IDX-07', name: 'Personal Finance & Advisory', short: 'Personal' },
    ];

    const radius = 80;
    const centerX = 140;
    const centerY = 100;
    const centerRadius = 28;

    let svg = `
      <svg class="routing-svg" viewBox="0 0 280 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <marker id="arrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">
            <path d="M0,0 L0,6 L6,3 Z" fill="${SPECIALIST_COLORS[activeAgent] || '#0D6652'}" />
          </marker>
        </defs>
        <circle cx="${centerX}" cy="${centerY}" r="${centerRadius}" fill="#F3F7F6" stroke="#D4DFE3" stroke-width="1"/>
        <text x="${centerX}" y="${centerY + 4}" text-anchor="middle" font-family="IBM Plex Sans, sans-serif" font-size="10" font-weight="600" fill="#0D6652">YOUR PROMPT</text>
    `;

    specialists.forEach((spec, i) => {
      const angle = (i / 7) * Math.PI * 2 - Math.PI / 2;
      const x = centerX + radius * Math.cos(angle);
      const y = centerY + radius * Math.sin(angle);
      const color = SPECIALIST_COLORS[spec.id];
      const isActive = spec.id === activeAgent;
      const isCandidate = !isActive && candidateIds.includes(spec.id);

      svg += `
        <line x1="${centerX + centerRadius * Math.cos(angle)}" y1="${centerY + centerRadius * Math.sin(angle)}"
              x2="${x - 22 * Math.cos(angle)}" y2="${y - 22 * Math.sin(angle)}"
              stroke="${(isActive || isCandidate) ? color : '#D4DFE3'}"
              stroke-width="${isActive ? 2 : 1}"
              stroke-dasharray="${isActive ? 'none' : '4,4'}"
              marker-end="${isActive ? 'url(#arrow)' : 'none'}" />
        <g class="routing-node ${isActive ? 'active' : ''}" data-id="${spec.id}">
          <circle cx="${x}" cy="${y}" r="22" fill="#FFFFFF" stroke="${(isActive || isCandidate) ? color : '#D4DFE3'}" stroke-width="${isActive ? 3 : (isCandidate ? 2 : 1)}" ${isCandidate ? 'stroke-dasharray="3,2"' : ''}/>
          <text x="${x}" y="${y - 4}" text-anchor="middle" class="node-label" font-family="IBM Plex Sans, sans-serif" font-size="10" font-weight="${isActive ? '600' : '500'}" fill="${isActive ? color : '#0B1418'}">${escapeHtml(spec.short)}</text>
          <text x="${x}" y="${y + 10}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="9" fill="#3E4F56">${escapeHtml(spec.id)}</text>
        </g>
      `;
    });

    svg += '</svg>';
    container.innerHTML = svg;
  }

  function updateInspectorForConversation(id) {
    const messages = messagesCache[id] || [];
    const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant');
    const conv = conversations.find(c => c.id === id);
    const lockedAgent = getLockedAgentForConversation(id);
    if (lastAssistant || lockedAgent) {
      const agentId = (lastAssistant && lastAssistant.agent_id) || lockedAgent;
      const agentName = (lastAssistant && lastAssistant.agent_name) || (SPECIALIST_NAMES[agentId]) || agentId;
      updateInspector({
        assigned_agent: agentId,
        assigned_agent_name: agentName,
        routing_reason: (lastAssistant && lastAssistant.routing_reason) || 'Locked specialist for this conversation',
        agent_model: (lastAssistant && lastAssistant.agent_model) || '—',
        decision_engine: (lastAssistant && lastAssistant.decision_engine) || 'Drex Max Finance',
        candidates: (lastAssistant && lastAssistant.candidates) || [],
        judge_used: !!(lastAssistant && lastAssistant.judge_used),
      });
      $('#decisionEngine').value = (lastAssistant && lastAssistant.decision_engine) || (conv && conv.decision_engine) || 'Drex Max Finance';
    } else {
      $('#assignedAgent').innerHTML = `
        <span class="agent-placeholder">Awaiting a prompt</span>
        <p class="agent-subtext">Once you send a message, your specialist and the reason for the match will appear here.</p>
      `;
      $('#whyAgent').textContent = '—';
      $('#agentModel').textContent = '—';
      $('#decisionEngine').value = 'Drex Max Finance';
      renderRoutingSVG(null);
      renderCandidates([]);
    }
  }

  function updateConversationTitleFromResponse(data, prompt) {
    const conv = conversations.find(c => c.id === currentConversationId);
    if (conv && conv.title === 'New chat') {
      const snippet = String(prompt || '').trim().slice(0, 40) || 'New chat';
      const title = data.assigned_agent_name ? data.assigned_agent_name + ' · ' + snippet : snippet;
      conv.title = title + (title.length >= 40 ? '…' : '');
      saveConversations();
      renderConversations();
      updateConversationTitle(currentConversationId);
    }
  }

  $$('dialog').forEach(d => {
    d.addEventListener('click', (e) => {
      if (e.target === d) d.close();
    });
  });

  document.addEventListener('click', (e) => {
    if (e.target.closest('.source-link')) {
      e.preventDefault();
      const filename = e.target.dataset.source;
      const location = e.target.dataset.location;
      openSourceModal(filename, location);
    }
    if (e.target.closest('.attachment-chip[data-source]')) {
      const filename = e.target.closest('.attachment-chip').dataset.source;
      openSourceModal(filename, '');
    }
  });

  function openSourceModal(filename, location) {
    $('#sourceFilename').textContent = filename;
    $('#sourceLocation').textContent = location ? location : '';
    $('#sourceTable').innerHTML = '<div class="meta" style="text-align: center; padding: 40px; color: var(--ft-slate);">Loading excerpt…</div>';
    $('#sourceModal').showModal();

    fetch(`/api/source?file=${encodeURIComponent(filename)}&location=${encodeURIComponent(location)}`)
      .then(r => r.json())
      .then(data => {
        if (data.table) {
          let html = '<table class="source-table"><thead><tr>';
          data.table[0].forEach(h => html += `<th>${escapeHtml(h)}</th>`);
          html += '</tr></thead><tbody>';
          data.table.slice(1).forEach(row => {
            html += '<tr>';
            row.forEach(c => html += `<td>${escapeHtml(c)}</td>`);
            html += '</tr>';
          });
          html += '</tbody></table>';
          $('#sourceTable').innerHTML = html;
        } else {
          $('#sourceTable').innerHTML = `<div class="meta" style="padding: 20px; color: var(--ft-slate);">${escapeHtml(data.text || 'No excerpt available')}</div>`;
        }
      })
      .catch(() => {
        $('#sourceTable').innerHTML = '<div class="meta" style="padding: 20px; color: var(--ft-risk);">Failed to load excerpt</div>';
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();