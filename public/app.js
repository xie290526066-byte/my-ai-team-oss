// Vanilla JS SSE + REST client for 我的AI小队 (zero external dependencies).
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const SAFE_UPLOAD_URL_RE = /^\/api\/uploads\/[a-f0-9-]{8,64}\.(png|jpe?g|webp|gif)$/i;
const SAFE_ARTIFACT_URL_RE = /^\/api\/artifacts\/[a-f0-9-]{8,64}$/i;
const SAFE_ARTIFACT_POSTER_RE = /^\/api\/artifacts\/[a-f0-9-]{8,64}\/poster$/i;
const SAFE_DOC_ID_RE = /^[a-f0-9-]{8,64}\.(?:txt|md|lua|json|log|csv|pdf)$/i;
const SAFE_DOC_URL_RE = /^\/api\/uploads\/docs\/[a-f0-9-]{8,64}\.(?:txt|md|lua|json|log|csv|pdf)$/i;
const SAFE_AVATAR_URL_RE = /^\/avatars\/[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif|svg)$/i;
const SAFE_ROLE_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const STREAM_STALE_TTL_MS = 90_000;
const SAFE_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const SAFE_DOC_EXT_RE = /\.(pdf|txt|md|lua|log|json|csv)$/i;
const MAX_UPLOAD_FILES = 6;
const MAX_UPLOAD_FILE_BYTES = 5 * 1024 * 1024;
const MAX_UPLOAD_DOCS = 3;
const MAX_UPLOAD_DOC_BYTES = 5 * 1024 * 1024;
const CLIENT_COMPRESS_THRESHOLD_BYTES = 4 * 1024 * 1024;
const MAX_UPLOAD_BATCH_BYTES = 20 * 1024 * 1024;
const MAX_PC_PUSH_BYTES = 500 * 1024 * 1024;
const DANGEROUS_PC_PUSH_EXT_RE = /\.(?:html?|xhtml|svg|xml|xsl|xslt|js|mjs|cjs|ts|jsx|tsx|exe|bat|cmd|ps1|psm1|psd1|sh|bash|zsh|vbs|vbe|jse|wsf|wsh|msi|msp|dll|com|scr|pif|hta|jar|php|py|rb|pl|lnk|url|reg|inf|scf|cpl|chm|application|gadget)$/i;
const DESKTOP_NOTIFY_STORAGE_KEY = 'my_ai_team_desktop_notify';
const PC_CONSOLE_DEFAULT_REMOTE_DOMAIN = '';
const ALLOWED_VOICE_LANGS = new Set(['zh', 'auto', 'en']);
const SSE_STALL_POLL_MS = 35_000;
const SSE_STALL_RECONNECT_MS = 45_000;
const SSE_WATCHDOG_TICK_MS = 10_000;
const FALLBACK_POLL_INTERVAL_MS = 4_000;
const SEND_MESSAGE_TIMEOUT_MS = 30_000;
const HAS_BROWSER_EVENTS = typeof window !== 'undefined' && typeof window.addEventListener === 'function';

const ROLE_FALLBACK_ALIASES = {
  chief: ['协调员', '协调', '幕僚长', '总管', 'chief', 'codex', 'gpt'],
  builder: ['构建员', '实现', '主写', '主力', 'neon', '反重力', 'builder', 'gemini'],
  reviewer: ['复核员', '评审', '审核', '把关', 'grok', 'reviewer'],
  strategist: ['规划员', '规划', '参谋', 'opus', 'claude', 'strategist']
};

const ROLLCALL_EXACT_RE = /^(?:(?:哈喽|嗨|hi|hello|hey|早|早上好)[\s，,。！？!?~～：:]*)?(?:(?:大家(?:都)?|都)在[吗么没]?|有人(?:在[吗么没]?|[吗么没])|在不在|全员(?:都在|在)[吗么没]?|大家好|各位(?:好|早|都在[吗么没]?|在[吗么没]?)?|冒个泡|在[吗么])(?:[\s，,。！？!?~～：:]*(?:[吗么呢呀啊吧哦哈]|在[吗么没]|好))*[\s，,。！？!?~～：:]*$/i;

const REPLY_MODE_META = {
  chief_only: { label: '仅主控', hint: '仅主控回答，省配额' },
  smart: { label: '智能点名', hint: '点名或问候触发多人' },
  all: { label: '全员', hint: '全员并行回复（无自动重试）' }
};

const appState = {
  activeRoom: 'main',
  inactiveComposers: new Map(),
  rooms: [],
  roles: [],
  backends: {},
  buckets: [],
  pendingActions: [],
  messagesByRoom: {},
  loadedRooms: new Set(),
  loadingRoomById: {},
  roomLoadErrorByRoom: {},
  routines: [],
  recentRoutines: [],
  knowledge: {},
  opsSummary: null,
  typing: new Map(),
  streams: new Map(),
  hasMoreByRoom: {},
  loadingOlderByRoom: {},
  unreadByRoom: {},
  quote: null,
  failedSends: [],
  pendingRetryClientMsgId: null,
  pendingRetryRoomId: null,
  openMsgMoreSeq: null,
  topbarMoreOpen: false,
  nativeShell: null,
  chatPinnedNearBottom: true,
  roomSearch: {
    open: false,
    query: '',
    loading: false,
    error: '',
    results: [],
    detailSeq: null
  },
  highlightSeq: null,
  tasksDrawer: {
    loading: false,
    loaded: false,
    error: '',
    inbox: [],
    obligations: [],
    tasks: [],
    dryRunPending: false,
    dryRunResult: null
  },
  inFlightActions: new Set(),
  inFlightHandoffs: new Set(),
  inFlightFullMsgs: new Set(),
  supersededActions: new Set(),
  activeDrawer: null,
  lastSeq: 0,
  uploadedImages: [],
  uploadedDocs: [],
  uploadingCount: 0,
  uploadingDocCount: 0,
  sendingMessage: false,
  quietHours: {
    enabled: false,
    start: '23:00',
    end: '08:00',
    timezoneOffsetMin: null,
    activeNow: false
  },
  quietHoursPending: false,
  shadowMemory: {
    loading: false,
    loaded: false,
    error: '',
    shadowClaims: [],
    consolidationQueue: [],
    pendingIds: new Set()
  },
  replyModeIntents: new Map(),
  isGuest: false,
  principal: null,
  authMode: 'owner',
  guestLinks: {
    lastCreatedRoomId: null,
    loading: false,
    loaded: false,
    error: '',
    items: [],
    created: null,
    creating: false,
    revokingIds: new Set()
  },
  pcConsoleStatus: null,
  pcConsoleLoading: false,
  pcConsoleError: '',
  pcConsolePushRoomId: '',
  pcConsoleUpload: {
    active: false,
    fileName: '',
    pct: 0,
    loaded: 0,
    total: 0,
    statusText: '',
    error: ''
  },
  pcConsolePushingDropbox: new Set(),
  desktopNotifyEnabled: false,
  notifiedEventKeys: new Set(),
  mentionState: {
    open: false,
    start: -1,
    end: -1,
    query: '',
    items: [],
    activeIndex: 0
  },
  slashState: {
    open: false,
    start: -1,
    end: -1,
    query: '',
    items: [],
    activeIndex: 0
  }
};

let eventSource = null;
let connectionState = '';
let pageLoadState = 'loading';
let sseErrorCount = 0;
let sseReconnectTimer = null;
let sseWatchdogTimer = null;
let fallbackPollTimer = null;
let postSendSyncTimer = null;
let lastSseActivityAt = 0;
let lastSseConnectAt = 0;
let sseEverReceivedData = false;
let sseSuspectedBuffered = false;
let syncInFlight = false;
let syncInFlightPromise = null;
let postSendRoomId = null;
let postSendSeq = 0;
let postSendGen = 0;
let isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
let lastAuthError = false;
let toastTimer = null;
let voiceRecognition = null;
let voiceMediaRecorder = null;
let voiceMediaStream = null;
let voiceChunks = [];
let voiceStartedAt = 0;
let voiceTickTimer = null;
let voiceMaxTimer = null;
let voiceAudioCtx = null;
let voiceMeterRaf = null;
let voiceCancelled = false;
let voicePhase = 'idle'; // 'idle' | 'requesting' | 'recording' | 'transcribing' | 'failed'
let voiceLanguage = 'zh';
let lastFailedVoiceBlob = null;
let lastFailedVoiceMime = '';
let pendingRoomDeepLink = '';
let lightboxState = {
  items: [],
  index: 0,
  scale: 1,
  pinchStartDist: 0,
  pinchStartScale: 1,
  lastTapAt: 0,
  swipeStartX: 0,
  swipeStartY: 0,
  trackingSwipe: false
};
let mentionBlurTimer = null;
let slashBlurTimer = null;
let streamTickTimer = null;
let streamFrameSeq = 0;
let replyModeOrder = 0;
let highlightTimer = null;
let failedSendSeq = 0;
let clientMsgSeq = 0;
let initialDraftRestored = false;
const MAX_CODE_COPY_ENTRIES = 5000;
const codeCopyStore = new Map();
let codeCopySeq = 0;

function collectLiveCodeCopyIds() {
  const live = new Set();
  if (typeof document !== 'object' || !document || typeof document.getElementById !== 'function') {
    return live;
  }
  const re = /data-code-id="(cb_\d+)"/g;
  for (const id of ['messages', 'streamPreview', 'drawerBody']) {
    const html = document.getElementById(id)?.innerHTML;
    if (typeof html !== 'string' || !html) continue;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(html)) !== null) {
      live.add(m[1]);
    }
  }
  return live;
}

function pruneStaleCodeCopyEntries() {
  if (codeCopyStore.size === 0) return;
  const live = collectLiveCodeCopyIds();
  for (const key of codeCopyStore.keys()) {
    if (!live.has(key)) {
      codeCopyStore.delete(key);
    }
  }
}

const VOICE_MAX_DURATION_MS = 120_000;
const VOICE_MIN_DURATION_MS = 350;
const VOICE_MIN_BYTES = 256;

function clearMentionBlurTimer() {
  if (mentionBlurTimer) {
    clearTimeout(mentionBlurTimer);
    mentionBlurTimer = null;
  }
}

function clearSlashBlurTimer() {
  if (slashBlurTimer) {
    clearTimeout(slashBlurTimer);
    slashBlurTimer = null;
  }
}

function unescapeBasicHtml(escapedStr) {
  return String(escapedStr ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function registerCodeCopyEntry(rawText) {
  const id = `cb_${++codeCopySeq}`;
  codeCopyStore.set(id, String(rawText ?? ''));
  if (codeCopyStore.size > MAX_CODE_COPY_ENTRIES) {
    const live = collectLiveCodeCopyIds();
    for (const key of codeCopyStore.keys()) {
      if (codeCopyStore.size <= MAX_CODE_COPY_ENTRIES) break;
      if (key !== id && !live.has(key)) {
        codeCopyStore.delete(key);
      }
    }
    while (codeCopyStore.size > MAX_CODE_COPY_ENTRIES) {
      const oldestKey = codeCopyStore.keys().next().value;
      if (oldestKey === undefined || oldestKey === id) break;
      codeCopyStore.delete(oldestKey);
    }
  }
  return id;
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd} ${fmtTime(iso)}`;
}

function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
  if (typeof val === 'string' && val) {
    if (/^\d+$/.test(val)) {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) return n;
    }
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Date.now();
}

function draftStorageKey(roomId) {
  return `my_ai_team_draft:${roomId || 'main'}`;
}

function saveRoomDraft(roomId, text) {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return;
    const key = draftStorageKey(roomId);
    const val = String(text ?? '');
    if (val) {
      localStorage.setItem(key, val);
    } else if (typeof localStorage.removeItem === 'function') {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, '');
    }
  } catch {}
}

function loadRoomDraft(roomId) {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return '';
    return String(localStorage.getItem(draftStorageKey(roomId)) || '');
  } catch {
    return '';
  }
}

function showToast(message, kind = 'ok', durationMs = 3400) {
  const el = document.getElementById('toastBar');
  if (!el) return;
  el.textContent = String(message || '');
  el.className = `toast-bar show ${kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = 'toast-bar';
    el.textContent = '';
  }, durationMs);
}

function setConnState(state, text = '') {
  connectionState = state;
  renderNativeShellTopbarUi();
  const banner = document.getElementById('connBanner');
  if (!banner) return;
  if (!state || state === 'connected') {
    banner.className = 'conn-banner';
    banner.textContent = '';
    return;
  }
  banner.textContent = text || '连接中断，正在自动重连并补齐消息…';
  banner.className = state === 'resyncing' ? 'conn-banner show resyncing' : 'conn-banner show';
}

function sanitizeMarkdownLinkUrl(rawEscapedUrl) {
  const raw = String(rawEscapedUrl ?? '').trim();
  if (!raw) return '';
  if (/&lt;|&gt;|&quot;|&#39;/i.test(raw)) return '';
  const decoded = raw.replace(/&amp;/g, '&');
  if (/[\s\x00-\x1f\x7f\\<>"']/.test(decoded)) return '';
  if (/^\/(?![\/\\])/.test(decoded)) {
    return decoded;
  }
  try {
    const parsed = new URL(decoded);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname)) {
      return decoded;
    }
  } catch {}
  return '';
}

function formatInlineEscapedMarkdown(escapedLine) {
  const inlineCodes = [];
  const withCodeTokens = String(escapedLine ?? '').replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code class="inline-code">${code}</code>`);
    return `\u0000IC_${idx}\u0000`;
  });
  const linkTokens = [];
  const withLinkTokens = withCodeTokens.replace(/\[([^\[\]\n]+?)\]\(([^()\s\n]+)\)/g, (full, label, href) => {
    const safeUrl = sanitizeMarkdownLinkUrl(href);
    if (!safeUrl) return full;
    const labelHtml = label.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
    const idx = linkTokens.length;
    linkTokens.push(
      `<a class="md-link" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`
    );
    return `\u0000LN_${idx}\u0000`;
  });
  const withBold = withLinkTokens.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  const withLeadKey = withBold.replace(
    /^((?:结论|核心结论|关键取舍|建议|下一步|风险提示|处理方案)：)/,
    '<span class="lead-key">$1</span>'
  );
  return withLeadKey
    .replace(/\u0000LN_(\d+)\u0000/g, (_, idx) => linkTokens[Number(idx)] ?? '')
    .replace(/\u0000IC_(\d+)\u0000/g, (_, idx) => inlineCodes[Number(idx)] ?? '');
}

function isMarkdownTableSeparator(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed || !trimmed.includes('-')) return false;
  if (/^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(trimmed)) return true;
  if (/^\|\s*:?-{3,}:?\s*\|$/.test(trimmed)) return true;
  return false;
}

function splitEscapedTableCells(line) {
  const maskedCodes = [];
  let work = String(line ?? '').replace(/`[^`\n]+`/g, m => {
    const idx = maskedCodes.length;
    maskedCodes.push(m);
    return `\u0000TC_${idx}\u0000`;
  });
  work = work.replace(/\\\|/g, '\u0000TP\u0000').trim();
  if (work.startsWith('|')) work = work.slice(1);
  if (work.endsWith('|')) work = work.slice(0, -1);
  return work.split('|').map(cell =>
    cell
      .replace(/\u0000TP\u0000/g, '|')
      .replace(/\u0000TC_(\d+)\u0000/g, (_, idx) => maskedCodes[Number(idx)] ?? '')
      .trim()
  );
}

function parseTableAlignments(sepCells) {
  return sepCells.map(cell => {
    const c = String(cell || '').trim();
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

function formatEscapedPlainMessage(escapedText) {
  const normalized = String(escapedText ?? '').replace(/\r\n?/g, '\n');
  const codeBlocks = [];
  const withCodeTokens = normalized.replace(/```([A-Za-z0-9_+-]*)\n?([\s\S]*?)```/g, (_, rawLang, body) => {
    const lang = String(rawLang || '').trim().toLowerCase();
    const inner = String(body ?? '').trim();
    const codeId = registerCodeCopyEntry(unescapeBasicHtml(inner));
    const idx = codeBlocks.length;
    const isMermaid = lang === 'mermaid';
    const langLabel = isMermaid ? 'Mermaid 图表源码' : (esc(lang) || '代码');
    const copyLabel = isMermaid ? '复制图表' : '复制';
    const barHtml = `<div class="md-code-bar"><span class="md-code-lang">${langLabel}</span><button type="button" class="tiny-link md-code-copy" data-action="copy-code" data-code-id="${esc(codeId)}">${copyLabel}</button></div>`;
    if (inner.length <= 180 && inner.split('\n').length <= 4) {
      codeBlocks.push(
        `<div class="md-code-wrap${isMermaid ? ' md-mermaid-wrap' : ''}">${barHtml}<pre class="md-code-block"><code>${inner}</code></pre></div>`
      );
    } else {
      const summaryText = isMermaid ? '展开 Mermaid 图表源码' : '展开补充细节（默认折叠，仅保留人话结论）';
      const foldHtml = `<details class="detail-fold"><summary>${summaryText}</summary>${barHtml}<pre>${inner}</pre></details>`;
      codeBlocks.push(isMermaid ? `<div class="md-mermaid-wrap">${foldHtml}</div>` : foldHtml);
    }
    return `\n\u0000CB_${idx}\u0000\n`;
  });

  const rawLines = withCodeTokens.split('\n');
  const tokens = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const cbExact = /^\u0000CB_(\d+)\u0000$/.exec(line);
    if (cbExact) {
      tokens.push({ block: true, empty: false, html: codeBlocks[Number(cbExact[1])] ?? '' });
      continue;
    }
    const headingMatch = /^#{2,3}\s+(.+)$/.exec(line);
    if (headingMatch) {
      tokens.push({ block: true, empty: false, html: `<div class="md-heading">${formatInlineEscapedMarkdown(headingMatch[1].trim())}</div>` });
      continue;
    }
    const quoteMatch = /^&gt;\s?(.*)$/.exec(line);
    if (quoteMatch) {
      tokens.push({ block: true, empty: false, html: `<div class="md-quote">${formatInlineEscapedMarkdown(quoteMatch[1])}</div>` });
      continue;
    }
    if (
      line.includes('|') &&
      !/^\u0000CB_/.test(line) &&
      i + 1 < rawLines.length &&
      isMarkdownTableSeparator(rawLines[i + 1])
    ) {
      const headers = splitEscapedTableCells(line);
      const sepCells = splitEscapedTableCells(rawLines[i + 1]);
      if (headers.length > 0 && sepCells.length >= headers.length) {
        const aligns = parseTableAlignments(sepCells.slice(0, headers.length));
        const bodyRows = [];
        let j = i + 2;
        while (j < rawLines.length) {
          const rowLine = rawLines[j];
          if (
            !rowLine.trim() ||
            !rowLine.includes('|') ||
            /^\u0000CB_/.test(rowLine) ||
            /^#{2,3}\s+/.test(rowLine) ||
            /^&gt;\s?/.test(rowLine) ||
            /^\s*[-*]\s+/.test(rowLine) ||
            /^\s*\d+\.\s+/.test(rowLine)
          ) {
            break;
          }
          const cells = splitEscapedTableCells(rowLine);
          bodyRows.push(headers.map((_, colIdx) => cells[colIdx] ?? ''));
          j++;
        }
        const thHtml = headers
          .map((h, idx) => `<th style="text-align:${aligns[idx]};">${formatInlineEscapedMarkdown(h)}</th>`)
          .join('');
        const trHtml = bodyRows
          .map(row => `<tr>${row.map((c, idx) => `<td style="text-align:${aligns[idx]};">${formatInlineEscapedMarkdown(c)}</td>`).join('')}</tr>`)
          .join('');
        tokens.push({
          block: true,
          empty: false,
          html: `<div class="md-table-wrap"><table class="md-table"><thead><tr>${thHtml}</tr></thead>${trHtml ? `<tbody>${trHtml}</tbody>` : ''}</table></div>`
        });
        i = j - 1;
        continue;
      }
    }
    const bulletMatch = /^\s*[-*]\s+(.+)$/.exec(line);
    if (bulletMatch) {
      tokens.push({
        block: true,
        empty: false,
        html: `<div class="md-list-item"><span class="md-list-marker">•</span><span>${formatInlineEscapedMarkdown(bulletMatch[1])}</span></div>`
      });
      continue;
    }
    const orderedMatch = /^\s*(\d+\.)\s+(.+)$/.exec(line);
    if (orderedMatch) {
      tokens.push({
        block: true,
        empty: false,
        html: `<div class="md-list-item"><span class="md-list-marker">${orderedMatch[1]}</span><span>${formatInlineEscapedMarkdown(orderedMatch[2])}</span></div>`
      });
      continue;
    }
    const rendered = formatInlineEscapedMarkdown(line).replace(/\u0000CB_(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)] ?? '');
    tokens.push({ block: false, empty: line === '', html: rendered });
  }

  let out = '';
  let prev = null;
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    const next = tokens[i + 1] || null;
    if (cur.empty && ((prev && prev.block) || (next && next.block))) {
      continue;
    }
    if (prev !== null && !prev.block && !cur.block) {
      out += '\n';
    }
    out += cur.html;
    prev = cur;
  }
  return out;
}

function autoResizeChatInput() {
  syncSendButtonState();
  const el = document.getElementById('chatInput');
  if (!el || !el.style) return;
  el.style.height = 'auto';
  const scrollH = el.scrollHeight || 40;
  const next = Math.min(120, Math.max(40, scrollH));
  el.style.height = `${next}px`;
  el.style.overflowY = scrollH > 120 ? 'auto' : 'hidden';
}

function sanitizeAvatarUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes('..') || !SAFE_AVATAR_URL_RE.test(trimmed)) return '';
  return trimmed;
}

function getRoleAvatarUrl(role) {
  if (!role) return '/avatars/builder.png';
  const explicit = sanitizeAvatarUrl(role.avatarUrl) || sanitizeAvatarUrl(role.avatar_url);
  if (explicit) return explicit;
  const rawRoleId = typeof role.role_id === 'string' ? role.role_id.trim() : '';
  const safeRoleId = SAFE_ROLE_ID_RE.test(rawRoleId) ? rawRoleId : 'builder';
  return `/avatars/${safeRoleId}.png`;
}

function safeAssignRoom(target, patch) {
  if (!target || !patch || typeof patch !== 'object') return;
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_MERGE_KEYS.has(k)) continue;
    target[k] = v;
  }
}

function generateClientMsgId() {
  const rand = Math.random().toString(36).slice(2, 10).padEnd(8, '0');
  return `cmsg-${Date.now()}-${(++clientMsgSeq).toString(36)}-${rand}`;
}

function renderAvatarHtml(roleOrMe, sizeClass = '') {
  const clsPrefix = sizeClass ? `${esc(sizeClass)} ` : '';
  if (roleOrMe === 'me') {
    return `<span class="avatar ${clsPrefix}av-me"><img class="avatar-img" src="/avatars/user.svg" alt="我" loading="lazy" decoding="async" /></span>`;
  }
  const role = roleOrMe || {};
  const accent = role.accent || 'builder';
  const name = role.display_name || role.displayName || role.sender_name || 'AI';
  const url = getRoleAvatarUrl(role);
  return `<span class="avatar ${clsPrefix}av-${esc(accent)}"><img class="avatar-img" src="${esc(url)}" alt="${esc(name)}" loading="lazy" decoding="async" /></span>`;
}

function getActiveRoomObj() {
  return appState.rooms.find(r => r.room_id === appState.activeRoom) || null;
}

function getActiveReplyMode(room = getActiveRoomObj()) {
  const raw = appState.replyModeIntents.get(room?.room_id)?.mode || room?.replyMode || room?.reply_mode;
  if (raw === 'chief_only' || raw === 'smart' || raw === 'all') return raw;
  return room?.room_id === 'main' ? 'smart' : 'chief_only';
}

// Order by gateway timestamp, then by when a read started or a write was acknowledged.
function keepNewerReplyMode(record, previous, order = ++replyModeOrder) {
  const stamp = record.updated_at || '';
  const previousStamp = previous?.updated_at || '';
  if (previousStamp > stamp || (previousStamp === stamp && previous?._replyModeOrder > order)) {
    record.replyMode = previous.replyMode;
    record.reply_mode = previous.reply_mode;
    record.updated_at = previous.updated_at;
    order = previous._replyModeOrder;
  }
  record._replyModeOrder = order;
  return record;
}

function replaceSnapshotRooms(rooms, order) {
  const previous = new Map(appState.rooms.map(room => [room.room_id, room]));
  appState.rooms = rooms.map(room => keepNewerReplyMode(room, previous.get(room.room_id), order));
}

function getRoleAliases(role) {
  const out = new Set();
  if (role?.display_name) out.add(String(role.display_name).toLowerCase());
  if (role?.role_id) out.add(String(role.role_id).toLowerCase());
  if (role?.title) out.add(String(role.title).toLowerCase());
  for (const a of role?.aliases || []) out.add(String(a).toLowerCase());
  for (const a of ROLE_FALLBACK_ALIASES[role?.role_id] || []) out.add(String(a).toLowerCase());
  return [...out];
}

function getRoomMemberRoles(room) {
  if (Array.isArray(room?.member_roles) && room.member_roles.length) {
    return room.member_roles;
  }
  if (Array.isArray(room?.member_roles_json) && room.member_roles_json.length) {
    return room.member_roles_json;
  }
  if (typeof room?.member_roles_json === 'string' && room.member_roles_json) {
    const parsed = safeJsonParse(room.member_roles_json, []);
    if (Array.isArray(parsed)) return parsed;
  }
  return [];
}

const DEBATE_MENTION_RE = /(?<![A-Za-z0-9._%+-])@(?:全员商量|全员|大家|团队商量|all)(?=\s|$|[，。！？：:,;；、(（])/i;
const CHAT_COMMAND_RE = /^\/(?:pause|swap-master|remember)(?:\s|$)/i;
const QUOTE_HEADER_RE = /^\s*> 引用「[^\r\n]*?」[：:][^\r\n]*(?:\r?\n\r?\n|$)/;

// Commands must lead the sent message. The quote bar adds a header before the draft.
function isCommandDraft(text) {
  return !appState.quote && CHAT_COMMAND_RE.test(String(text ?? '').trimStart());
}

function isGuestChat(room) {
  return appState.isGuest || room?.isGuest || Number(room?.is_guest) === 1 ||
    room?.room_kind === 'guest_sandbox' || room?.roomKind === 'guest_sandbox';
}

function directMentionLimit(room = getActiveRoomObj()) {
  return isGuestChat(room) ? 1 : 2;
}

function findDraftMentions(text, room = getActiveRoomObj()) {
  text = String(text ?? '');
  if (!text.includes('@')) return [];
  const start = text.match(QUOTE_HEADER_RE)?.[0].length || 0;
  const body = text.slice(start);
  const guest = directMentionLimit(room) === 1;
  if (isCommandDraft(text) || (!guest && DEBATE_MENTION_RE.test(body))) return [];
  const members = getRoomMemberRoles(room);
  const matches = [];
  for (const role of appState.roles) {
    if (guest && ((members.length && !members.includes(role.role_id)) || ['observer', 'strategist'].includes(role.role_id))) continue;
    const aliases = role.aliases ?? ROLE_FALLBACK_ALIASES[role.role_id] ?? [role.display_name];
    const pattern = aliases.filter(Boolean).map(a => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    if (!pattern) continue;
    const re = new RegExp(`(?<![A-Za-z0-9._%+-])@(?:${pattern})(?=\\s|$|[，。！？：:,;；、(（])`, 'gi');
    for (const match of body.matchAll(re)) {
      matches.push({ role, start: start + match.index, end: start + match.index + match[0].length });
    }
  }
  return matches.sort((a, b) => a.start - b.start);
}

function distinctMentionRoles(matches) {
  return [...new Set(matches.map(m => m.role))];
}

function getTargetedRolesForDraft(text, room = getActiveRoomObj(), mentioned = distinctMentionRoles(findDraftMentions(text, room))) {
  const content = String(text || '').trim().replace(QUOTE_HEADER_RE, '');
  if (isCommandDraft(text)) return [];

  const memberRoles = getRoomMemberRoles(room);
  const roomRoles = memberRoles.length
    ? appState.roles.filter(r => memberRoles.includes(r.role_id))
    : appState.roles;
  const activeCliRoles = roomRoles.filter(r => r.status !== 'external' && r.status !== 'offline');

  if (directMentionLimit(room) > 1 && DEBATE_MENTION_RE.test(content)) {
    const activeIds = activeCliRoles.map(r => r.role_id);
    const defRole = room?.default_role;
    let proposerId = null;
    if (defRole && defRole !== 'reviewer' && activeIds.includes(defRole)) {
      proposerId = defRole;
    } else if (activeIds.includes('builder')) {
      proposerId = 'builder';
    } else if (activeIds.includes('chief')) {
      proposerId = 'chief';
    } else {
      proposerId = activeIds.find(r => r !== 'reviewer') || activeIds[0] || null;
    }
    const remaining = activeCliRoles.filter(r => r.role_id !== proposerId);
    const preferenceOrder = ['reviewer', 'builder', 'chief', 'strategist'];
    remaining.sort((a, b) => {
      const ia = preferenceOrder.indexOf(a.role_id);
      const ib = preferenceOrder.indexOf(b.role_id);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    const proposerRole = activeCliRoles.find(r => r.role_id === proposerId) || null;
    const proposerFamily = proposerRole?.active_backend
      ? (appState.backends?.[proposerRole.active_backend]?.family || null)
      : null;
    const reviewerRole = remaining.find(r => {
      const fam = r?.active_backend ? (appState.backends?.[r.active_backend]?.family || null) : null;
      return !proposerFamily || !fam || fam !== proposerFamily;
    }) || remaining[0] || null;
    const debateTargets = [];
    if (proposerRole) debateTargets.push(proposerRole);
    if (reviewerRole && !debateTargets.includes(reviewerRole)) debateTargets.push(reviewerRole);
    return debateTargets;
  }

  if (mentioned.length > 0) return mentioned.slice(0, directMentionLimit(room));

  const mode = getActiveReplyMode(room);
  if (mode === 'all') return activeCliRoles;
  if (mode === 'smart' && content && content.length <= 24 && ROLLCALL_EXACT_RE.test(content)) {
    return activeCliRoles;
  }

  const defaultRoleId = room?.default_role || 'chief';
  if (!isGuestChat(room)) {
    const target = appState.roles.find(r => r.role_id === defaultRoleId);
    return target ? [target] : [];
  }
  const rawDef = roomRoles.find(r => r.role_id === defaultRoleId) || null;
  const def = (rawDef && rawDef.status !== 'offline')
    ? rawDef
    : (activeCliRoles.find(r => r.status !== 'offline') || activeCliRoles[0] || rawDef || roomRoles[0]);
  return def ? [def] : [];
}

function renderDraftTargets() {
  const inputVal = document.getElementById('chatInput')?.value || '';
  const room = getActiveRoomObj();
  const mentioned = distinctMentionRoles(findDraftMentions(inputVal, room));
  const limit = directMentionLimit(room);
  const targets = getTargetedRolesForDraft(inputVal, room, mentioned);
  const selected = mentioned.slice(0, limit);
  const chips = document.getElementById('quickChips');
  for (const btn of chips?.querySelectorAll?.('[data-role-id]') || []) {
    btn.setAttribute('aria-pressed', String(selected.some(r => r.role_id === btn.dataset.roleId)));
  }
  const recipients = document.getElementById('mentionRecipients');
  if (recipients) {
    const names = selected.map(r => r.display_name).join('、');
    const overflow = mentioned.length > limit ? `（仅派发前 ${limit} 位）` : '';
    const offlineDefault = !mentioned.length && !isGuestChat(room) && targets[0]?.status === 'offline' ? targets[0] : null;
    const summary = offlineDefault
      ? `默认目标：${offlineDefault.display_name || offlineDefault.role_id}（当前离线）`
      : (names ? `发送给：${names}${overflow}` : '');
    if (recipients.textContent !== summary) recipients.textContent = summary;
  }
  const hintEl = document.getElementById('attachVisionHint');
  if (!hintEl) return;
  if (!appState.uploadedImages.length) {
    hintEl.classList.remove('show');
    hintEl.textContent = '';
    return;
  }
  const unsupported = targets.filter(r => r.supportsImages === false || r.status === 'external');
  if (!unsupported.length) {
    hintEl.classList.remove('show');
    hintEl.textContent = '';
    return;
  }
  const supported = targets.filter(r => r.supportsImages === true && r.status !== 'external');
  const unsupportedNames = unsupported.map(r => r.display_name).join('、');
  const supportedText = supported.length
    ? `仅支持识图的成员（${supported.map(r => r.display_name).join('、')}）会收到图片。`
    : '当前目标成员均不支持识图，发送时将提示并仅处理文字（若只传图则不会触发回复）。';
  hintEl.textContent = `识图提示：${unsupportedNames} 当前模型仅支持文字；${supportedText}`;
  hintEl.classList.add('show');
}

function formatByteSize(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function detectDocExtension(file) {
  const name = String(file?.name || '').trim();
  const extMatch = SAFE_DOC_EXT_RE.exec(name);
  if (extMatch) return `.${extMatch[1].toLowerCase()}`;
  const mime = String(file?.type || '').trim().toLowerCase();
  if (mime === 'application/pdf') return '.pdf';
  if (mime === 'text/markdown') return '.md';
  if (mime === 'application/json') return '.json';
  if (mime === 'text/csv') return '.csv';
  if (mime === 'text/plain' && !name) return '.txt';
  return '';
}

function canSendCurrentDraft() {
  const busy = Boolean(
    appState.sendingMessage ||
    Number(appState.uploadingCount || 0) > 0 ||
    Number(appState.uploadingDocCount || 0) > 0
  );
  if (busy) return false;
  const input = document.getElementById('chatInput');
  const hasText = Boolean(String(input?.value ?? '').trim());
  const hasImages = Array.isArray(appState.uploadedImages) && appState.uploadedImages.length > 0;
  const hasDocs = Array.isArray(appState.uploadedDocs) && appState.uploadedDocs.length > 0;
  return hasText || hasImages || hasDocs;
}

function syncSendButtonState() {
  const sendBtn = document.getElementById('sendBtn');
  if (!sendBtn) return false;
  const canSend = canSendCurrentDraft();
  sendBtn.disabled = !canSend;
  if (typeof sendBtn.setAttribute === 'function') {
    sendBtn.setAttribute('aria-disabled', canSend ? 'false' : 'true');
  }
  return canSend;
}

function renderAttachBar() {
  const bar = document.getElementById('attachBar');
  const busyUploads = appState.uploadingCount > 0 || appState.uploadingDocCount > 0;
  syncSendButtonState();
  if (!bar) return;

  if (!appState.uploadedImages.length && !appState.uploadedDocs.length && !busyUploads) {
    bar.innerHTML = '';
    bar.classList.remove('show');
    return;
  }

  const itemsHtml = appState.uploadedImages.map(att => `
    <div class="attach-pill" title="${esc(att.name || '图片')}">
      <img class="attach-thumb" src="${esc(att.url)}" alt="${esc(att.name || '已添加图片')}" />
      <button type="button" class="attach-remove" data-action="remove-attachment" data-upload-id="${esc(att.id)}" aria-label="移除图片">×</button>
    </div>
  `).join('');

  const docsHtml = appState.uploadedDocs.map(doc => {
    const extTag = String(doc.ext || detectDocExtension(doc) || '.doc').replace(/^\./, '').toUpperCase().slice(0, 6);
    const metaParts = [];
    if (Number(doc.charCount) > 0) metaParts.push(`${Number(doc.charCount)}字`);
    const sz = formatByteSize(doc.size);
    if (sz) metaParts.push(sz);
    return `
      <div class="attach-doc-pill" title="${esc(doc.name || '文档')}${doc.preview ? `\n${esc(doc.preview)}` : ''}">
        <span class="attach-doc-ext">${esc(extTag)}</span>
        <span class="attach-doc-info">
          <span class="attach-doc-name">${esc(doc.name || '文档附件')}</span>
          <span class="attach-doc-meta">${esc(metaParts.join(' · ') || '已提取文本')}</span>
        </span>
        <button type="button" class="attach-doc-remove" data-action="remove-doc-attachment" data-doc-id="${esc(doc.id)}" aria-label="移除文档">×</button>
      </div>
    `;
  }).join('');

  const uploadingImgHtml = appState.uploadingCount > 0
    ? `<div class="attach-uploading">正在上传 ${appState.uploadingCount} 张图片…</div>`
    : '';
  const uploadingDocHtml = appState.uploadingDocCount > 0
    ? `<div class="attach-uploading">正在解析 ${appState.uploadingDocCount} 份文档…</div>`
    : '';

  bar.innerHTML = itemsHtml + docsHtml + uploadingImgHtml + uploadingDocHtml;
  bar.classList.add('show');
}

function removeUploadedImage(uploadId) {
  if (!uploadId) return;
  appState.uploadedImages = appState.uploadedImages.filter(a => a.id !== uploadId);
  renderAttachBar();
  renderDraftTargets();
}

function removeUploadedDoc(docId) {
  if (!docId) return;
  appState.uploadedDocs = appState.uploadedDocs.filter(d => d.id !== docId);
  renderAttachBar();
}

function normalizeImageMime(mime, fileName = '') {
  const m = String(mime || '').trim().toLowerCase();
  if (m === 'image/jpg') return 'image/jpeg';
  if (ALLOWED_IMAGE_MIMES.has(m)) return m;
  if (!m) {
    const ext = String(fileName || '').toLowerCase();
    if (ext.endsWith('.png')) return 'image/png';
    if (ext.endsWith('.jpg') || ext.endsWith('.jpeg')) return 'image/jpeg';
    if (ext.endsWith('.webp')) return 'image/webp';
    if (ext.endsWith('.gif')) return 'image/gif';
  }
  return '';
}

function extractFilesFromTransfer(dt) {
  const directFiles = Array.from(dt?.files || []);
  if (directFiles.length > 0) return directFiles;
  const items = Array.from(dt?.items || []);
  return items
    .filter(item => item && item.kind === 'file')
    .map(item => (typeof item.getAsFile === 'function' ? item.getAsFile() : null))
    .filter(Boolean);
}

async function compressImageIfNeeded(file, mime) {
  const size = Number(file?.size || 0);
  if (mime === 'image/gif' || size <= CLIENT_COMPRESS_THRESHOLD_BYTES) {
    return file;
  }
  const hasOffscreen = typeof OffscreenCanvas === 'function';
  const createEl = typeof document === 'object' && document && typeof document.createElement === 'function'
    ? document.createElement.bind(document)
    : null;
  if (!hasOffscreen && !createEl) return file;

  let bitmap = null;
  let imgEl = null;
  let objUrl = null;
  let srcW = 0;
  let srcH = 0;

  try {
    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch {
        bitmap = await createImageBitmap(file);
      }
      srcW = bitmap.width;
      srcH = bitmap.height;
    } else if (typeof Image === 'function' && typeof URL?.createObjectURL === 'function') {
      objUrl = URL.createObjectURL(file);
      imgEl = await new Promise((resolveImg, rejectImg) => {
        const img = new Image();
        img.onload = () => resolveImg(img);
        img.onerror = () => rejectImg(new Error('Image decode failed'));
        img.src = objUrl;
      });
      srcW = imgEl.naturalWidth || imgEl.width;
      srcH = imgEl.naturalHeight || imgEl.height;
    } else {
      return file;
    }

    if (!srcW || !srcH) return file;
    const maxDim = 2048;
    const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));

    const canvas = hasOffscreen ? new OffscreenCanvas(dstW, dstH) : createEl('canvas');
    if (!canvas) return file;
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return file;
    ctx.drawImage(bitmap || imgEl, 0, 0, dstW, dstH);

    const outMime = (mime === 'image/webp' || mime === 'image/png') ? 'image/webp' : 'image/jpeg';
    const encodeBlob = async (q) => {
      if (typeof canvas.convertToBlob === 'function') {
        return canvas.convertToBlob({ type: outMime, quality: q });
      }
      if (typeof canvas.toBlob === 'function') {
        return new Promise(resBlob => canvas.toBlob(b => resBlob(b), outMime, q));
      }
      return null;
    };

    let bestBlob = null;
    for (const q of [0.85, 0.72, 0.58]) {
      const candidate = await encodeBlob(q);
      if (!candidate) continue;
      bestBlob = candidate;
      if (candidate.size <= CLIENT_COMPRESS_THRESHOLD_BYTES) break;
    }
    if (!bestBlob || bestBlob.size >= size) return file;

    const ext = outMime === 'image/webp' ? '.webp' : '.jpg';
    const baseName = String(file.name || 'photo').replace(/\.[a-z0-9]+$/i, '');
    if (typeof File === 'function') {
      return new File([bestBlob], `${baseName}${ext}`, { type: outMime, lastModified: Date.now() });
    }
    return bestBlob;
  } catch {
    return file;
  } finally {
    try { bitmap?.close?.(); } catch {}
    if (objUrl) {
      try { URL.revokeObjectURL(objUrl); } catch {}
    }
  }
}

async function uploadImageBatch(rawFiles) {
  const list = Array.from(rawFiles || []).filter(Boolean);
  if (!list.length) return;

  const preChecked = [];
  for (const rawFile of list) {
    const mime = normalizeImageMime(rawFile.type, rawFile.name);
    if (!mime) {
      showToast('仅支持 PNG、JPEG、WebP 或 GIF 图片格式', 'error', 4000);
      return;
    }
    preChecked.push({ rawFile, mime });
  }

  if (appState.uploadedImages.length + appState.uploadingCount + preChecked.length > MAX_UPLOAD_FILES) {
    showToast(`单次最多发送 ${MAX_UPLOAD_FILES} 张图片`, 'error', 4000);
    return;
  }

  if (typeof FormData === 'undefined') {
    showToast('当前环境不支持 FormData 图片上传', 'error', 4000);
    return;
  }

  const roomId = appState.activeRoom;
  const reservedCount = preChecked.length;
  appState.uploadingCount += reservedCount;
  renderAttachBar();

  try {
    const validFiles = [];
    let batchBytes = 0;
    for (const entry of preChecked) {
      const needsCompress = entry.mime !== 'image/gif' && Number(entry.rawFile.size || 0) > CLIENT_COMPRESS_THRESHOLD_BYTES;
      const f = needsCompress ? await compressImageIfNeeded(entry.rawFile, entry.mime) : entry.rawFile;
      const size = Number(f.size || 0);
      if (size > MAX_UPLOAD_FILE_BYTES) {
        showToast(`图片「${f.name || entry.rawFile.name || 'image'}」超过 5 MB 限制`, 'error', 4000);
        return;
      }
      batchBytes += size;
      validFiles.push(f);
    }

    if (batchBytes > MAX_UPLOAD_BATCH_BYTES) {
      showToast('单次上传图片总大小不能超过 20 MB', 'error', 4000);
      return;
    }

    const fd = new FormData();
    fd.append('roomId', roomId);
    for (const f of validFiles) {
      fd.append('files', f, f.name || 'image.png');
    }

    const res = await api('/api/uploads', {
      method: 'POST',
      body: fd,
      timeoutMs: 60_000
    });
    if (!res?.ok) {
      showToast(`图片上传失败：${res?.error || '请求未成功'}`, 'error', 4000);
      return;
    }
    const added = Array.isArray(res.uploads) ? res.uploads : (res.upload ? [res.upload] : []);
    const images = roomComposer(roomId).uploadedImages;
    for (const item of added) {
      if (item?.id && typeof item.url === 'string' && SAFE_UPLOAD_URL_RE.test(item.url) && !images.some(x => x.id === item.id)) {
        images.push(item);
      }
    }
    renderAttachBar();
    renderDraftTargets();
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      showToast(`图片上传失败：${err.message}`, 'error', 4000);
    }
  } finally {
    const composer = roomComposer(roomId);
    composer.uploadingCount = Math.max(0, composer.uploadingCount - reservedCount);
    renderAttachBar();
  }
}

async function uploadDocBatch(rawFiles) {
  const list = Array.from(rawFiles || []).filter(Boolean);
  if (!list.length) return;

  for (const f of list) {
    const ext = detectDocExtension(f);
    if (!ext) {
      showToast('仅支持 PDF、TXT、MD、LUA、LOG、JSON 或 CSV 文档格式', 'error', 4000);
      return;
    }
    const size = Number(f.size || 0);
    if (size > MAX_UPLOAD_DOC_BYTES) {
      showToast(`文档「${f.name || 'document'}」超过 5 MB 限制`, 'error', 4000);
      return;
    }
  }

  if (appState.uploadedDocs.length + appState.uploadingDocCount + list.length > MAX_UPLOAD_DOCS) {
    showToast(`单次最多附带 ${MAX_UPLOAD_DOCS} 份文档`, 'error', 4000);
    return;
  }

  if (typeof FormData === 'undefined') {
    showToast('当前环境不支持 FormData 文档上传', 'error', 4000);
    return;
  }

  const roomId = appState.activeRoom;
  const reservedCount = list.length;
  appState.uploadingDocCount += reservedCount;
  renderAttachBar();

  try {
    const fd = new FormData();
    fd.append('roomId', roomId);
    for (const f of list) {
      fd.append('files', f, f.name || 'document.txt');
    }

    const res = await api('/api/uploads/docs', {
      method: 'POST',
      body: fd,
      timeoutMs: 60_000
    });
    if (!res?.ok) {
      showToast(`文档解析失败：${res?.error || '请求未成功'}`, 'error', 4000);
      return;
    }
    const added = Array.isArray(res.docs) ? res.docs : (res.doc ? [res.doc] : (Array.isArray(res.uploads) ? res.uploads : []));
    const docs = roomComposer(roomId).uploadedDocs;
    for (const item of added) {
      if (item?.id && !docs.some(x => x.id === item.id) && docs.length < MAX_UPLOAD_DOCS) {
        docs.push({
          id: String(item.id),
          kind: 'doc',
          name: String(item.name || '文档'),
          ext: String(item.ext || detectDocExtension(item) || ''),
          size: Number(item.size || 0),
          charCount: Number(item.charCount || 0),
          preview: String(item.preview || '')
        });
      }
    }
    renderAttachBar();
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      showToast(`文档上传失败：${err.message}`, 'error', 4000);
    }
  } finally {
    const composer = roomComposer(roomId);
    composer.uploadingDocCount = Math.max(0, composer.uploadingDocCount - reservedCount);
    renderAttachBar();
  }
}

function handleSelectedFiles(rawFiles) {
  const files = Array.from(rawFiles || []).filter(Boolean);
  if (!files.length) return false;
  const imgFiles = [];
  const docFiles = [];
  const invalidFiles = [];
  for (const f of files) {
    const isImg = normalizeImageMime(f.type, f.name) !== '' || SAFE_IMAGE_EXT_RE.test(String(f.name || ''));
    if (isImg) {
      imgFiles.push(f);
    } else if (detectDocExtension(f)) {
      docFiles.push(f);
    } else {
      invalidFiles.push(f);
    }
  }
  if (invalidFiles.length > 0) {
    showToast('仅支持 PNG/JPEG/WebP/GIF 图片或 PDF/TXT/MD/LUA/LOG/JSON/CSV 文档', 'error', 4000);
    return false;
  }
  if (imgFiles.length > 0) void uploadImageBatch(imgFiles);
  if (docFiles.length > 0) void uploadDocBatch(docFiles);
  return true;
}

function getMessageMeta(m) {
  if (m?.meta && typeof m.meta === 'object') return m.meta;
  if (typeof m?.meta_json === 'string' && m.meta_json) {
    const parsed = safeJsonParse(m.meta_json, {});
    if (parsed && typeof parsed === 'object') return parsed;
  }
  return {};
}

function isSafeLightboxUrl(url) {
  return typeof url === 'string' && (SAFE_UPLOAD_URL_RE.test(url) || SAFE_ARTIFACT_URL_RE.test(url));
}

function isSafeMediaActionUrl(url) {
  return typeof url === 'string' && (isSafeLightboxUrl(url) || SAFE_DOC_URL_RE.test(url));
}

function getMessageAttachments(m) {
  const meta = getMessageMeta(m);
  const list = Array.isArray(meta?.attachments) ? meta.attachments : null;
  if (!Array.isArray(list)) return [];
  return list.filter(a => a && typeof a.url === 'string' && SAFE_UPLOAD_URL_RE.test(a.url));
}

function getMessageDocAttachments(m) {
  const meta = getMessageMeta(m);
  const list = Array.isArray(meta?.docAttachments) ? meta.docAttachments : null;
  if (!Array.isArray(list)) return [];
  return list.filter(d => d && (d.name || d.id));
}

function getMessageArtifacts(m) {
  const meta = getMessageMeta(m);
  const list = Array.isArray(meta?.artifacts) ? meta.artifacts : null;
  if (!Array.isArray(list)) return [];
  return list.filter(a => a && typeof a.url === 'string' && SAFE_ARTIFACT_URL_RE.test(a.url));
}

function formatArtifactDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '';
  const total = Math.round(n);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function renderMessageArtifactsHtml(artifacts, msgSeq = null) {
  if (!artifacts || !artifacts.length) return '';
  const seqAttr = msgSeq !== null && msgSeq !== undefined ? ` data-seq="${esc(Number(msgSeq) || 0)}"` : '';
  return `<div class="msg-artifacts">${artifacts.map(a => {
    const kind = String(a.kind || 'file');
    const safeUrl = esc(a.url);
    const safeName = esc(a.name || '文件');
    const parts = [];
    const dur = formatArtifactDuration(a.durationSec);
    if (dur) parts.push(dur);
    const sz = formatByteSize(a.size);
    if (sz) parts.push(sz);
    const metaText = parts.join(' · ');
    if (kind === 'video') {
      const posterAttr = typeof a.posterUrl === 'string' && SAFE_ARTIFACT_POSTER_RE.test(a.posterUrl)
        ? ` poster="${esc(a.posterUrl)}"`
        : '';
      return `
        <div class="msg-artifact-card msg-artifact-video">
          <video class="msg-artifact-player" controls preload="metadata" playsinline${posterAttr} src="${safeUrl}"></video>
          <div class="msg-artifact-bar">
            <span class="msg-artifact-name">${safeName}</span>
            ${metaText ? `<span class="msg-artifact-meta">${esc(metaText)}</span>` : ''}
            <span class="msg-artifact-actions">
              <a class="msg-artifact-dl" href="${safeUrl}?download=1" download="${safeName}">下载</a>
              <button type="button" class="msg-artifact-dl" data-action="save-media" data-url="${safeUrl}" data-name="${safeName}" data-kind="video" data-mime="${esc(a.mime || 'video/mp4')}">存相册</button>
              <button type="button" class="msg-artifact-dl" data-action="share-media" data-url="${safeUrl}" data-name="${safeName}" data-kind="video" data-mime="${esc(a.mime || 'video/mp4')}">分享</button>
            </span>
          </div>
        </div>
      `;
    }
    if (kind === 'audio') {
      return `
        <div class="msg-artifact-card msg-artifact-audio">
          <audio class="msg-artifact-audio-player" controls preload="metadata" src="${safeUrl}"></audio>
          <div class="msg-artifact-bar">
            <span class="msg-artifact-name">${safeName}</span>
            ${metaText ? `<span class="msg-artifact-meta">${esc(metaText)}</span>` : ''}
            <span class="msg-artifact-actions">
              <a class="msg-artifact-dl" href="${safeUrl}?download=1" download="${safeName}">下载</a>
              <button type="button" class="msg-artifact-dl" data-action="share-media" data-url="${safeUrl}" data-name="${safeName}" data-kind="audio" data-mime="${esc(a.mime || 'audio/mpeg')}">分享</button>
            </span>
          </div>
        </div>
      `;
    }
    if (kind === 'image') {
      return `
        <div class="msg-attach-card">
          <button type="button" class="msg-attach-btn" data-action="open-lightbox" data-url="${safeUrl}" data-name="${safeName}"${seqAttr} aria-label="放大查看图片 ${safeName}">
            <img class="msg-attach-img" src="${safeUrl}" alt="${safeName}" loading="lazy" decoding="async" />
          </button>
          <div class="msg-attach-tools">
            <button type="button" class="msg-attach-action" data-action="save-media" data-url="${safeUrl}" data-name="${safeName}" data-kind="image" data-mime="${esc(a.mime || 'image/png')}">存相册</button>
            <button type="button" class="msg-attach-action" data-action="share-media" data-url="${safeUrl}" data-name="${safeName}" data-kind="image" data-mime="${esc(a.mime || 'image/png')}">分享</button>
          </div>
        </div>
      `;
    }
    const extTag = String(a.ext || 'file').replace(/^\./, '').toUpperCase().slice(0, 6) || 'FILE';
    return `
      <a class="msg-artifact-file-card" href="${safeUrl}?download=1" download="${safeName}" title="${safeName}">
        <span class="msg-doc-ext">${esc(extTag)}</span>
        <span class="msg-doc-body">
          <span class="msg-doc-name">${safeName}</span>
          ${metaText ? `<span class="msg-doc-meta">${esc(metaText)}</span>` : ''}
        </span>
        <span class="msg-artifact-dl">下载</span>
      </a>
    `;
  }).join('')}</div>`;
}

function renderMessageAttachmentsHtml(atts, msgSeq = null) {
  if (!atts || !atts.length) return '';
  const seqAttr = msgSeq !== null && msgSeq !== undefined ? ` data-seq="${esc(Number(msgSeq) || 0)}"` : '';
  return `<div class="msg-attachments">${atts.map(a => `
    <div class="msg-attach-card">
      <button type="button" class="msg-attach-btn" data-action="open-lightbox" data-url="${esc(a.url)}" data-name="${esc(a.name || '图片附件')}"${seqAttr} aria-label="放大查看图片 ${esc(a.name || '')}">
        <img class="msg-attach-img" src="${esc(a.url)}" alt="${esc(a.name || '图片附件')}" loading="lazy" decoding="async" />
      </button>
      <div class="msg-attach-tools">
        <button type="button" class="msg-attach-action" data-action="save-media" data-url="${esc(a.url)}" data-name="${esc(a.name || 'image.png')}" data-kind="image" data-mime="${esc(a.mime || 'image/png')}">存相册</button>
        <button type="button" class="msg-attach-action" data-action="share-media" data-url="${esc(a.url)}" data-name="${esc(a.name || 'image.png')}" data-kind="image" data-mime="${esc(a.mime || 'image/png')}">分享</button>
      </div>
    </div>
  `).join('')}</div>`;
}

function renderMessageDocAttachmentsHtml(docs) {
  if (!docs || !docs.length) return '';
  return `<div class="msg-doc-attachments">${docs.map(d => {
    const extTag = String(d.ext || detectDocExtension(d) || '.doc').replace(/^\./, '').toUpperCase().slice(0, 6);
    const metaParts = [];
    if (Number(d.charCount) > 0) metaParts.push(`${Number(d.charCount)}字`);
    const sz = formatByteSize(d.size);
    if (sz) metaParts.push(sz);
    const docId = typeof d.id === 'string' && SAFE_DOC_ID_RE.test(d.id) ? d.id : '';
    const inner = `
        <span class="msg-doc-ext">${esc(extTag)}</span>
        <span class="msg-doc-body">
          <span class="msg-doc-name">${esc(d.name || '文档附件')}</span>
          ${metaParts.length ? `<span class="msg-doc-meta">${esc(metaParts.join(' · '))}</span>` : ''}
        </span>
    `;
    if (docId) {
      return `
        <a class="msg-doc-pill msg-doc-link" href="/api/uploads/docs/${esc(encodeURIComponent(docId))}" download="${esc(d.name || docId)}" title="${esc(d.preview || d.name || '文档附件')}">
          ${inner}
        </a>
      `;
    }
    return `
      <div class="msg-doc-pill" title="${esc(d.preview || d.name || '文档附件')}">
        ${inner}
      </div>
    `;
  }).join('')}</div>`;
}

function renderDebateCardHeadHtml(meta) {
  const card = meta?.debateCard;
  if (!card || typeof card !== 'object') return '';
  const stage = card.stage === 'proposal' ? 'proposal' : (card.stage === 'critique' ? 'critique' : '');
  if (!stage) return '';
  const label = stage === 'proposal' ? '方案提案' : '异族把关';
  const roundLabel = Number(card.round) > 0 ? `第 ${Number(card.round)} 轮` : '';
  const topicLabel = String(card.topic || '').trim();
  return `
    <div class="debate-card-head debate-stage-${esc(stage)}">
      <span class="debate-stage-tag">${esc(label)}</span>
      ${roundLabel ? `<span class="debate-card-meta">${esc(roundLabel)}</span>` : ''}
      ${topicLabel ? `<span class="debate-card-topic">${esc(topicLabel)}</span>` : ''}
    </div>
  `;
}

function renderMessageCitationsHtml(meta) {
  const citations = Array.isArray(meta?.citations) ? meta.citations.filter(Boolean) : [];
  if (!citations.length) return '';
  const itemsHtml = citations.map(c => {
    const isClaim = c.kind === 'claim';
    const kindLabel = isClaim ? '共同记忆' : '本地笔记';
    const title = c.title || c.claimKey || c.namespace || c.relPath || '知识条目';
    const locParts = [];
    if (c.namespace) locParts.push(c.namespace);
    if (c.relPath) locParts.push(c.relPath);
    if (c.lines) locParts.push(`行 ${c.lines}`);
    const offsiteHtml = c.offsiteRef
      ? `<span class="badge badge-offsite" title="${esc(c.offsiteRef)}">云端归档 · ${esc(c.offsiteRef)}</span>`
      : '';
    const snippet = String(c.snippet || c.text || '').trim();
    return `
      <div class="citation-item">
        <div class="citation-item-head">
          <span class="citation-kind">${esc(kindLabel)}</span>
          <strong class="citation-title">${esc(title)}</strong>
          ${offsiteHtml}
        </div>
        ${locParts.length ? `<div class="citation-loc">${esc(locParts.join(' · '))}</div>` : ''}
        ${snippet ? `<div class="citation-snippet">${esc(snippet)}</div>` : ''}
      </div>
    `;
  }).join('');
  return `<details class="citation-fold"><summary>参考了 ${citations.length} 条本地知识/记忆</summary><div class="citation-list">${itemsHtml}</div></details>`;
}

function collectActiveRoomImages() {
  const out = [];
  const seen = new Set();
  const msgs = appState.messagesByRoom[appState.activeRoom] || [];
  for (const m of msgs) {
    for (const a of getMessageAttachments(m)) {
      if (a?.url && SAFE_UPLOAD_URL_RE.test(a.url) && !seen.has(a.url)) {
        seen.add(a.url);
        out.push({ url: a.url, name: a.name || '图片预览', mime: a.mime || '' });
      }
    }
    for (const art of getMessageArtifacts(m)) {
      if (art?.kind === 'image' && art?.url && SAFE_ARTIFACT_URL_RE.test(art.url) && !seen.has(art.url)) {
        seen.add(art.url);
        out.push({ url: art.url, name: art.name || '图片预览', mime: art.mime || '' });
      }
    }
  }
  for (const f of appState.failedSends) {
    if (!f || f.roomId !== appState.activeRoom) continue;
    for (const a of f.attachments || []) {
      if (a?.url && SAFE_UPLOAD_URL_RE.test(a.url) && !seen.has(a.url)) {
        seen.add(a.url);
        out.push({ url: a.url, name: a.name || '图片预览' });
      }
    }
  }
  return out;
}

function applyLightboxTransform() {
  const img = document.getElementById('lightboxImg');
  const zoomBtn = document.getElementById('lightboxZoomBtn');
  const clamped = Math.max(1, Math.min(3, Math.round(Number(lightboxState.scale || 1) * 100) / 100));
  lightboxState.scale = clamped;
  if (img) {
    if (img.style) {
      img.style.transform = clamped > 1.01 ? `scale(${clamped})` : '';
    }
    if (clamped > 1.01) img.classList?.add('zoomed');
    else img.classList?.remove('zoomed');
  }
  if (zoomBtn) {
    const label = Number.isInteger(clamped) ? `${clamped}x` : `${clamped.toFixed(1)}x`;
    zoomBtn.textContent = label;
  }
}

function renderLightboxView() {
  const img = document.getElementById('lightboxImg');
  const cap = document.getElementById('lightboxCaption');
  const prevBtn = document.getElementById('lightboxPrevBtn');
  const nextBtn = document.getElementById('lightboxNextBtn');
  const item = lightboxState.items[lightboxState.index];
  if (!item || !img) return;
  lightboxState.scale = 1;
  img.src = item.url;
  img.alt = item.name || '图片预览';
  const multi = lightboxState.items.length > 1;
  if (cap) {
    cap.textContent = multi
      ? `${item.name || '图片预览'} (${lightboxState.index + 1}/${lightboxState.items.length})`
      : (item.name || '图片预览');
  }
  if (prevBtn) {
    prevBtn.disabled = !multi;
    if (multi) prevBtn.classList?.remove('hidden');
    else prevBtn.classList?.add('hidden');
  }
  if (nextBtn) {
    nextBtn.disabled = !multi;
    if (multi) nextBtn.classList?.remove('hidden');
    else nextBtn.classList?.add('hidden');
  }
  applyLightboxTransform();
}

function navigateLightbox(delta) {
  const len = lightboxState.items.length;
  if (len <= 1) return;
  lightboxState.index = (lightboxState.index + delta + len) % len;
  renderLightboxView();
}

function toggleLightboxZoom() {
  lightboxState.scale = lightboxState.scale > 1.05 ? 1 : 2;
  applyLightboxTransform();
}

let lightboxReturnFocusEl = null;
let drawerReturnFocusEl = null;
let sidebarReturnFocusEl = null;
let roomSearchReturnFocusEl = null;
let msgMoreReturnFocusEl = null;

function getFocusableElements(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  const raw = container.querySelectorAll(
    'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
  );
  const out = [];
  for (const el of raw) {
    if (!el || el.hidden) continue;
    if (el.classList?.contains?.('hidden')) continue;
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) continue;
    out.push(el);
  }
  return out;
}

function focusFirstInContainer(container, fallbackEl = null) {
  const focusables = getFocusableElements(container);
  const target = focusables[0] || fallbackEl || container;
  if (target && typeof target.focus === 'function') {
    try { target.focus(); } catch {}
  }
}

function restoreSavedFocus(el, fallbackId = '') {
  const candidate = (el && typeof el.focus === 'function' && (el.isConnected !== false))
    ? el
    : (fallbackId ? document.getElementById(fallbackId) : null);
  if (candidate && typeof candidate.focus === 'function') {
    try { candidate.focus(); } catch {}
  }
}

function trapTabInContainer(e, container) {
  if (e.key !== 'Tab' || !container) return false;
  const focusables = getFocusableElements(container);
  if (!focusables.length) {
    e.preventDefault();
    container.focus?.();
    return true;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const inside = active && (active === container || (typeof container.contains === 'function' && container.contains(active)));
  if (!inside) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus?.();
    return true;
  }
  if (e.shiftKey && (active === first || active === container)) {
    e.preventDefault();
    last.focus?.();
    return true;
  }
  if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus?.();
    return true;
  }
  return false;
}

function postNativeShellAction(payload) {
  try {
    if (typeof window !== 'undefined' && window.myAiTeamAndroid && typeof window.myAiTeamAndroid.postMessage === 'function') {
      window.myAiTeamAndroid.postMessage(JSON.stringify(payload));
      return true;
    }
  } catch {}
  return false;
}

function syncNativeShellTheme() {
  if (!appState.nativeShell) return;
  const cur = document.documentElement?.getAttribute?.('data-theme');
  const isDark = cur === 'dark';
  postNativeShellAction({ action: 'sync_theme', dark: isDark });
}

function showInstalledAppVersion() {
  if (!appState.nativeShell) {
    showToast('尚未收到已安装 App 的版本信息', 'warn');
    return;
  }
  const { versionName, versionCode } = appState.nativeShell;
  const name = typeof versionName === 'string' && versionName.trim();
  // Android supplies versionCode as a positive signed 32-bit integer.
  const validCode = Number.isInteger(versionCode) && versionCode > 0 && versionCode <= 2_147_483_647;
  const fieldStatus = value => value == null ? '未提供' : '无效';
  const nameText = name || fieldStatus(versionName);
  const codeText = validCode ? versionCode : fieldStatus(versionCode);
  showToast(`已安装 App · 版本名称 ${nameText} · 构建号 ${codeText}`, name && validCode ? 'ok' : 'warn');
}

function pageWaitMessage() {
  if (pageLoadState === 'reloading') return '正在刷新';
  if (isOffline) return '已离线';
  if (pageLoadState === 'login') return '等待登录';
  if (pageLoadState === 'failed') return '加载失败，请刷新页面';
  if (pageLoadState === 'loading') return '正在加载';
  return '';
}

function setPageLoadState(state) {
  // Native authentication can leave this document visible until loadUrl replaces it.
  if (pageLoadState === 'reloading' || pageLoadState === state) return;
  pageLoadState = state;
  renderReplyModeBar();
  renderNativeShellTopbarUi();
}

function nativeConnectionLabel() {
  const waiting = pageWaitMessage();
  if (waiting) return waiting;
  if (connectionState === 'resyncing') return '同步中';
  if (connectionState === 'reconnecting') return '重连中';
  return eventSource && eventSource.readyState === EventSource.OPEN ? '已连接' : '连接中';
}

function renderNativeShellTopbarUi() {
  const ns = appState.nativeShell;
  const pill = document.getElementById('roomConnPill');
  const moreWrap = document.getElementById('topbarMoreWrap');
  const batItem = document.getElementById('nativeBatteryMenuItem');
  const settingsItem = document.getElementById('nativeSettingsMenuItem');
  const reloadItem = document.getElementById('nativeReloadMenuItem');
  const updateItem = document.getElementById('nativeCheckUpdateMenuItem');
  const themeItem = document.getElementById('moreThemeMenuItem');
  const isNative = Boolean(ns) || (typeof window !== 'undefined' && Boolean(window.myAiTeamAndroid));
  if (moreWrap) {
    if (isNative) moreWrap.classList?.add('native-active');
    else moreWrap.classList?.remove('native-active');
  }
  for (const el of [batItem, settingsItem, reloadItem, updateItem]) {
    if (!el) continue;
    el.hidden = !isNative;
    if (isNative) el.classList?.remove('hidden');
    else el.classList?.add('hidden');
  }
  if (batItem && ns && typeof ns.batteryWhitelisted === 'boolean') {
    batItem.textContent = ns.batteryWhitelisted ? '防杀后台（已加入）' : '防杀后台';
  }
  if (themeItem) {
    const isDark = document.documentElement?.getAttribute?.('data-theme') === 'dark';
    themeItem.textContent = isDark ? '切换浅色外观' : '切换深色外观';
  }
  if (pill) {
    if (isNative) {
      const label = nativeConnectionLabel();
      pill.textContent = label;
      pill.hidden = false;
      pill.classList?.remove('hidden');
      if (label === '已连接') pill.classList?.remove('is-warn');
      else pill.classList?.add('is-warn');
    } else {
      pill.hidden = true;
      pill.classList?.add('hidden');
    }
  }
}

function closeTopbarMoreMenu({ restoreFocus = false } = {}) {
  appState.topbarMoreOpen = false;
  const menu = document.getElementById('topbarMoreMenu');
  const btn = document.getElementById('topbarMoreBtn');
  if (menu) {
    menu.hidden = true;
    menu.classList?.add('hidden');
  }
  if (btn) btn.setAttribute?.('aria-expanded', 'false');
  if (restoreFocus) restoreSavedFocus(btn, 'topbarMoreBtn');
}

function toggleTopbarMoreMenu(forceOpen = null) {
  const next = typeof forceOpen === 'boolean' ? forceOpen : !appState.topbarMoreOpen;
  if (!next) {
    closeTopbarMoreMenu({ restoreFocus: true });
    return;
  }
  closeMsgMoreMenu({ restoreFocus: false });
  appState.topbarMoreOpen = true;
  const menu = document.getElementById('topbarMoreMenu');
  const btn = document.getElementById('topbarMoreBtn');
  if (menu) {
    menu.hidden = false;
    menu.classList?.remove('hidden');
  }
  if (btn) btn.setAttribute?.('aria-expanded', 'true');
  focusFirstInContainer(menu);
}

function closeMsgMoreMenu({ restoreFocus = false } = {}) {
  const prevSeq = appState.openMsgMoreSeq;
  if (prevSeq === null || prevSeq === undefined) return false;
  appState.openMsgMoreSeq = null;
  const menu = document.getElementById(`msgMoreMenu_${prevSeq}`);
  const btn = document.getElementById(`msgMoreBtn_${prevSeq}`);
  if (menu) {
    menu.hidden = true;
    menu.classList?.add('hidden');
  }
  if (btn) btn.setAttribute?.('aria-expanded', 'false');
  if (restoreFocus) {
    restoreSavedFocus(msgMoreReturnFocusEl || btn, `msgMoreBtn_${prevSeq}`);
  }
  msgMoreReturnFocusEl = null;
  return true;
}

function toggleMsgMoreMenu(seq, triggerEl = null) {
  const num = Number(seq);
  if (!Number.isFinite(num) || num <= 0) return;
  if (appState.openMsgMoreSeq === num) {
    closeMsgMoreMenu({ restoreFocus: true });
    return;
  }
  closeTopbarMoreMenu({ restoreFocus: false });
  closeMsgMoreMenu({ restoreFocus: false });
  appState.openMsgMoreSeq = num;
  msgMoreReturnFocusEl = triggerEl || document.getElementById(`msgMoreBtn_${num}`);
  const menu = document.getElementById(`msgMoreMenu_${num}`);
  const btn = document.getElementById(`msgMoreBtn_${num}`);
  if (menu) {
    menu.hidden = false;
    menu.classList?.remove('hidden');
  }
  if (btn) btn.setAttribute?.('aria-expanded', 'true');
  focusFirstInContainer(menu);
}

function openLightbox(url, name = '') {
  if (!url || !isSafeLightboxUrl(url)) return;
  const modal = document.getElementById('lightboxModal');
  const img = document.getElementById('lightboxImg');
  if (!modal || !img) return;
  lightboxReturnFocusEl = typeof document !== 'undefined' ? document.activeElement : null;
  const gallery = collectActiveRoomImages();
  let idx = gallery.findIndex(item => item.url === url);
  if (idx < 0) {
    gallery.push({ url, name: name || '图片预览' });
    idx = gallery.length - 1;
  } else if (name && !gallery[idx].name) {
    gallery[idx].name = name;
  }
  lightboxState.items = gallery;
  lightboxState.index = idx;
  lightboxState.scale = 1;
  lightboxState.pinchStartDist = 0;
  lightboxState.trackingSwipe = false;
  renderLightboxView();
  modal.classList.add('open');
  focusFirstInContainer(modal, document.getElementById('lightboxCloseBtn') || modal);
}

function closeLightbox() {
  const modal = document.getElementById('lightboxModal');
  const img = document.getElementById('lightboxImg');
  if (!modal) return;
  modal.classList.remove('open');
  lightboxState.items = [];
  lightboxState.index = 0;
  lightboxState.scale = 1;
  lightboxState.pinchStartDist = 0;
  lightboxState.trackingSwipe = false;
  if (img) {
    img.src = '';
    if (img.style) img.style.transform = '';
    img.classList?.remove('zoomed');
  }
  const ret = lightboxReturnFocusEl;
  lightboxReturnFocusEl = null;
  restoreSavedFocus(ret);
}

async function api(path, options = {}) {
  const { timeoutMs = 0, ...fetchOptions } = options || {};
  const isFormData = typeof FormData !== 'undefined' && fetchOptions.body instanceof FormData;
  const headers = isFormData
    ? { ...(fetchOptions.headers || {}) }
    : { 'Content-Type': 'application/json', ...(fetchOptions.headers || {}) };
  if (isFormData) {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'content-type') delete headers[k];
    }
  }
  let controller = null;
  let timeoutId = null;
  if (timeoutMs > 0 && typeof AbortController !== 'undefined' && !fetchOptions.signal) {
    controller = new AbortController();
    timeoutId = setTimeout(() => {
      try { controller.abort(); } catch {}
    }, timeoutMs);
  }
  let res;
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      ...fetchOptions,
      ...(controller ? { signal: controller.signal } : {}),
      headers
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('请求超时，请检查网络连接');
    }
    throw err;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
  if (res.status === 401) {
    lastAuthError = true;
    stopAllRealtime();
    if (appState.isGuest) {
      setAuthMode('guest');
    }
    document.getElementById('loginOverlay')?.classList.add('show');
    throw new Error('Unauthorized');
  }
  const rawText = await res.text();
  let data = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  }
  if (!res.ok && !data) {
    throw new Error(`HTTP ${res.status}`);
  }
  if (data && typeof data === 'object') {
    data._httpStatus = res.status;
  }
  return data;
}

const GUEST_DIAG_TEMPLATES = [
  {
    id: 'env-check',
    title: '只读环境版本自检（无修改、无外传）',
    description: '在朋友端本机终端人工只读核查工具链版本号，不执行安装、修改或凭据读取。',
    text: 'node -v\nnpm -v\ngit --version'
  },
  {
    id: 'config-report',
    title: '朋友端配置诊断报告模板（人工脱敏）',
    description: '复制或填入草稿后按条目补充非敏感信息，再发回本沙箱群排查。',
    text: '【只读环境诊断信息（已脱敏）】\n- 操作系统：Windows / macOS / Linux\n- Node.js 版本：（运行 node -v 后填写）\n- 目标 AI 工具：（如 Antigravity / Codex / Claude）\n- 脱敏报错摘要：（粘贴前请移除 API Key、Token 与用户名路径）'
  },
  {
    id: 'safety-rules',
    title: '远程协助只读安全须知',
    description: 'Mode 1 隔离协助安全规范：仅通过网页沙箱协作，不运行任何远控桥。',
    text: '1. 严禁在群聊中粘贴任何 API Key、Token、Cookie、密码或个人私密路径；\n2. 本沙箱不提供任何远程桌面控制程序，所有只读自检命令均由本机人工核对执行；\n3. 协助完成后可随时通知主人吊销本次访客链接。'
  }
];

let guestUiApplied = false;
let pendingGuestInviteGate = false;
let ownerSidebarNavSnapshot = '';
let ownerTopbarActionsSnapshot = '';

function setAuthMode(mode) {
  const next = mode === 'guest' ? 'guest' : 'owner';
  appState.authMode = next;
  const ownerTab = document.getElementById('ownerAuthTabBtn');
  const guestTab = document.getElementById('guestAuthTabBtn');
  const ownerForm = document.getElementById('loginForm');
  const guestForm = document.getElementById('guestLoginForm');
  if (ownerTab) {
    ownerTab.classList?.toggle('active', next === 'owner');
    ownerTab.setAttribute?.('aria-selected', next === 'owner' ? 'true' : 'false');
  }
  if (guestTab) {
    guestTab.classList?.toggle('active', next === 'guest');
    guestTab.setAttribute?.('aria-selected', next === 'guest' ? 'true' : 'false');
  }
  if (ownerForm) ownerForm.classList?.toggle('hidden', next !== 'owner');
  if (guestForm) guestForm.classList?.toggle('hidden', next !== 'guest');
}

function isPcConsoleAllowed() {
  return Boolean(
    !appState.isGuest &&
    appState.principal &&
    appState.principal.kind === 'owner' &&
    appState.principal.isLoopback === true
  );
}

function syncPcConsolePrincipalUi() {
  const allowed = isPcConsoleAllowed();
  const btn = document.getElementById('pcConsoleNavBtn');
  if (btn) {
    btn.hidden = !allowed;
    if (allowed) {
      btn.classList?.remove('hidden');
    } else {
      btn.classList?.add('hidden');
    }
    if (btn.style) {
      btn.style.display = allowed ? '' : 'none';
    }
  }
  if (!allowed && appState.activeDrawer === 'pc-console') {
    closeDrawer();
  }
}

function renderPrincipalModeUi() {
  const docEl = typeof document !== 'undefined' ? document.documentElement : null;
  const sidebarNav = document.getElementById('sidebarNav');
  const replyModeBar = document.getElementById('replyModeBar');
  const voiceBtn = document.getElementById('voiceBtn');
  const topbarActions = document.getElementById('topbarActions');

  if (appState.isGuest) {
    if (docEl && typeof docEl.setAttribute === 'function') {
      docEl.setAttribute('data-guest', '1');
    }
    if (!guestUiApplied) {
      if (sidebarNav && !ownerSidebarNavSnapshot) {
        ownerSidebarNavSnapshot = String(sidebarNav.innerHTML || '');
      }
      if (topbarActions && !ownerTopbarActionsSnapshot) {
        ownerTopbarActionsSnapshot = String(topbarActions.innerHTML || '');
      }
      guestUiApplied = true;
    }
    if (sidebarNav) {
      sidebarNav.innerHTML = '';
      sidebarNav.hidden = true;
      sidebarNav.classList?.add('hidden');
      if (sidebarNav.style) sidebarNav.style.display = 'none';
    }
    if (replyModeBar) {
      replyModeBar.hidden = true;
      replyModeBar.classList?.add('hidden');
      if (replyModeBar.style) replyModeBar.style.display = 'none';
      replyModeBar.innerHTML = '<div class="reply-mode-left"><span class="reply-mode-label">回复</span><span class="badge badge-locked">访客仅主控（锁定）</span></div>';
    }
    if (voiceBtn) {
      voiceBtn.hidden = true;
      voiceBtn.classList?.add('hidden');
      if (voiceBtn.style) voiceBtn.style.display = 'none';
    }
    if (topbarActions) {
      topbarActions.innerHTML = `
        <button id="roomSearchToggleBtn" type="button" class="btn btn-ghost" data-action="toggle-room-search" aria-label="搜索聊天记录" title="搜索本群消息">
          <span class="label-desktop">搜索</span><span class="label-mobile">搜索</span>
        </button>
        <button id="guestDiagBtn" type="button" class="btn btn-ghost" data-action="open-guest-diag" aria-label="只读诊断与配置包" title="打开只读诊断与配置包">诊断配置包</button>
        <button id="themeBtn" type="button" class="btn btn-ghost btn-icon-label" data-action="toggle-theme" aria-label="深浅色" title="切换浅色/深色外观">
          <span class="label-desktop">外观</span>
        </button>
        <button id="guestLogoutBtn" type="button" class="btn btn-ghost" data-action="guest-logout" aria-label="退出访客会话" title="退出访客会话">退出</button>
      `;
    }
    if (appState.activeDrawer && appState.activeDrawer !== 'guest-diag') {
      closeDrawer();
    }
    syncPcConsolePrincipalUi();
    return;
  }

  if (docEl && typeof docEl.setAttribute === 'function') {
    docEl.setAttribute('data-guest', '0');
  }
  if (guestUiApplied) {
    guestUiApplied = false;
    if (sidebarNav) {
      sidebarNav.hidden = false;
      sidebarNav.classList?.remove('hidden');
      if (sidebarNav.style) sidebarNav.style.display = '';
      if (ownerSidebarNavSnapshot) sidebarNav.innerHTML = ownerSidebarNavSnapshot;
    }
    if (replyModeBar) {
      replyModeBar.hidden = false;
      replyModeBar.classList?.remove('hidden');
      if (replyModeBar.style) replyModeBar.style.display = '';
    }
    if (voiceBtn) {
      voiceBtn.hidden = false;
      voiceBtn.classList?.remove('hidden');
      if (voiceBtn.style) voiceBtn.style.display = '';
    }
    if (topbarActions && ownerTopbarActionsSnapshot) {
      topbarActions.innerHTML = ownerTopbarActionsSnapshot;
    }
  }
  syncPcConsolePrincipalUi();
}

function applyBootstrapPayload(data, messagesAtStart) {
  const rooms = data.rooms || [];
  const principalKind = data?.principal?.kind === 'guest'
    ? 'guest'
    : (Array.isArray(rooms) && rooms.length > 0 && rooms.every(r => Boolean(r?.isGuest || r?.is_guest || r?.roomKind === 'guest_sandbox' || r?.room_kind === 'guest_sandbox')))
      ? 'guest'
      : 'owner';
  const previousMessages = Boolean(appState.isGuest) === (principalKind === 'guest') ? appState.messagesByRoom : null;
  appState.isGuest = principalKind === 'guest';
  appState.principal = data?.principal && typeof data.principal === 'object' ? data.principal : { kind: principalKind };

  if (appState.isGuest) appState.replyModeIntents.clear();
  replaceSnapshotRooms(rooms, data._replyModeOrder);
  if (rooms.length && !rooms.some(r => r.room_id === appState.activeRoom)) {
    const linkedId = parseRoomIdFromHash(window.location?.hash) || pendingRoomDeepLink;
    switchComposerRoom(rooms.find(r => r.room_id === linkedId)?.room_id || rooms[0].room_id);
  }
  appState.roles = data.roles || [];
  appState.backends = data.backends || {};
  appState.buckets = data.buckets || [];
  appState.pendingActions = data.pendingActions || [];
  appState.messagesByRoom = data.messagesByRoom || {};
  const nextLoadedRooms = new Set(appState.loadedRooms);
  for (const [rid, list] of Object.entries(appState.messagesByRoom)) {
    if (Array.isArray(list)) {
      nextLoadedRooms.add(rid);
      delete appState.roomLoadErrorByRoom[rid];
    }
  }
  appState.loadedRooms = nextLoadedRooms;
  appState.routines = data.routines || [];
  appState.recentRoutines = data.recentRoutines || [];
  appState.knowledge = data.knowledge || {};
  appState.opsSummary = data.opsSummary && typeof data.opsSummary === 'object' ? data.opsSummary : null;
  if (data.quietHours && typeof data.quietHours === 'object') {
    appState.quietHours = {
      ...appState.quietHours,
      ...data.quietHours
    };
  }

  const serverHasMore = data.hasMoreByRoom && typeof data.hasMoreByRoom === 'object' ? data.hasMoreByRoom : null;
  const nextHasMore = {};
  for (const r of appState.rooms) {
    const rid = r.room_id;
    if (serverHasMore && Object.prototype.hasOwnProperty.call(serverHasMore, rid)) {
      nextHasMore[rid] = Boolean(serverHasMore[rid]);
    } else {
      const list = appState.messagesByRoom[rid] || [];
      nextHasMore[rid] = list.length >= 120;
    }
  }
  appState.hasMoreByRoom = nextHasMore;

  // Keep arrivals during the read, but only in rooms visible in this snapshot.
  if (messagesAtStart && previousMessages) {
    for (const { room_id: rid } of rooms) {
      const arrivals = (previousMessages[rid] || []).filter(m => !messagesAtStart.has(m));
      if (!arrivals.length) continue;
      const bySeq = new Map((appState.messagesByRoom[rid] || []).map(m => [m.seq, m]));
      for (const m of arrivals) bySeq.set(m.seq, m);
      appState.messagesByRoom[rid] = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    }
  }

  for (const list of Object.values(appState.messagesByRoom)) {
    for (const m of list) {
      if (m.seq > appState.lastSeq) appState.lastSeq = m.seq;
    }
  }
  renderPrincipalModeUi();
}

async function readRoomSnapshot(path, options) {
  const roomAtStart = appState.guestLinks.lastCreatedRoomId;
  const order = ++replyModeOrder;
  const data = await api(path, options);
  if (Array.isArray(data?.rooms)) data._replyModeOrder = order;
  const createdId = appState.guestLinks.lastCreatedRoomId;
  // A read started before creation can arrive after the sidebar already shows the room.
  if (createdId !== roomAtStart && data?.principal?.kind !== 'guest' &&
      Array.isArray(data?.rooms) && !data.rooms.some(room => room.room_id === createdId)) {
    return readRoomSnapshot(path, options);
  }
  return data;
}

async function refreshState({ preserveScroll = true, requireGuest = pendingGuestInviteGate } = {}) {
  lastAuthError = false;
  const streamSeqBeforeRefresh = streamFrameSeq;
  try {
    const messagesAtStart = new Set(Object.values(appState.messagesByRoom || {}).flat());
    const data = await readRoomSnapshot('/api/bootstrap');
    if (!data || data.ok === false || (data._httpStatus && data._httpStatus >= 400)) {
      throw new Error(data?.error || `HTTP ${data?._httpStatus || 500}`);
    }
    if (requireGuest && data?.principal?.kind !== 'guest') {
      setPageLoadState('login');
      setAuthMode('guest');
      document.getElementById('loginOverlay')?.classList.add('show');
      return false;
    }
    lastAuthError = false;
    document.getElementById('loginOverlay')?.classList.remove('show');
    applyBootstrapPayload(data, messagesAtStart);
    setPageLoadState('ready');
    clearStaleStreamsBeforeSeq(streamSeqBeforeRefresh);
    renderSidebar();
    renderQuickChips();
    renderChat({ preserveScroll });
    renderDraftTargets();
    if (appState.activeDrawer) renderDrawer(appState.activeDrawer, { fromRefresh: true });
    return true;
  } catch (err) {
    if (err.message === 'Unauthorized') {
      lastAuthError = true;
    } else {
      if (pageLoadState === 'loading') setPageLoadState('failed');
      console.error(err);
    }
    return false;
  }
}

function markSseDataFrame() {
  lastSseActivityAt = Date.now();
  if (!sseEverReceivedData || sseSuspectedBuffered) {
    sseEverReceivedData = true;
    sseSuspectedBuffered = false;
    stopFallbackPoller();
    setConnState('connected');
  }
}

function stopFallbackPoller() {
  if (fallbackPollTimer) {
    clearTimeout(fallbackPollTimer);
    fallbackPollTimer = null;
  }
}

function stopSseWatchdog() {
  if (sseWatchdogTimer) {
    clearTimeout(sseWatchdogTimer);
    sseWatchdogTimer = null;
  }
}

function hasPostSendReplyArrived(roomId, seqAtSend) {
  if (!roomId) return true;
  const list = appState.messagesByRoom[roomId] || [];
  return list.some(m => m && Number(m.seq || 0) > Number(seqAtSend || 0) && m.sender_kind !== 'human');
}

function stopPostSendSync() {
  postSendGen += 1;
  if (postSendSyncTimer) {
    clearTimeout(postSendSyncTimer);
    postSendSyncTimer = null;
  }
  postSendRoomId = null;
  postSendSeq = 0;
}

function stopStreamTicker() {
  if (streamTickTimer) {
    if (typeof clearInterval === 'function') {
      try { clearInterval(streamTickTimer); } catch {}
    }
    streamTickTimer = null;
  }
}

function getActiveRoomStreams() {
  const out = [];
  for (const s of appState.streams.values()) {
    if (s && s.roomId === appState.activeRoom) out.push(s);
  }
  out.sort((a, b) => (a.startedAtMs || 0) - (b.startedAtMs || 0));
  return out;
}

function getChatScrollEl() {
  const scroller = document.getElementById('chatScroll');
  if (scroller && scroller.nodeType === 1) return scroller;
  return document.getElementById('messages');
}

function getDedicatedStreamPreviewEl() {
  const el = document.getElementById('streamPreview');
  if (el && (el.nodeType === 1 || el.supportsDedicatedStreamPreview === true)) {
    return el;
  }
  return null;
}

let lastRenderedStreamHtml = null;

function renderStreamingPreviews() {
  const previewEl = getDedicatedStreamPreviewEl();
  if (!previewEl) {
    renderChat({ preserveScroll: true });
    return;
  }
  const scrollEl = getChatScrollEl();
  const wasNearBottom = Boolean(
    scrollEl &&
    typeof scrollEl.scrollHeight === 'number' &&
    typeof scrollEl.scrollTop === 'number' &&
    typeof scrollEl.clientHeight === 'number' &&
    (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 120)
  );
  const html = renderStreamingBubblesHtml();
  const expectedDisplay = html ? 'flex' : 'none';
  if (html !== lastRenderedStreamHtml) {
    previewEl.innerHTML = html;
    lastRenderedStreamHtml = html;
  }
  if (previewEl.style && previewEl.style.display !== expectedDisplay) {
    previewEl.style.display = expectedDisplay;
  }
  if (html && wasNearBottom && scrollEl && typeof scrollEl.scrollHeight === 'number') {
    scrollEl.scrollTop = scrollEl.scrollHeight;
  }
}

function pruneStaleStreams(nowMs = Date.now()) {
  let removed = false;
  for (const [k, s] of [...appState.streams.entries()]) {
    if (!s) {
      appState.streams.delete(k);
      removed = true;
      continue;
    }
    const lastTs = Number(s.updatedAtMs || s.startedAtMs || 0);
    if (!Number.isFinite(lastTs) || (nowMs - lastTs) > STREAM_STALE_TTL_MS) {
      appState.streams.delete(k);
      removed = true;
    }
  }
  if (removed) syncStreamTicker();
  return removed;
}

function syncStreamTicker() {
  if (appState.streams.size === 0) {
    stopStreamTicker();
    return;
  }
  if (!streamTickTimer && typeof setInterval === 'function') {
    streamTickTimer = setInterval(() => {
      const pruned = pruneStaleStreams(Date.now());
      if (appState.streams.size === 0) {
        stopStreamTicker();
        if (pruned) {
          renderStreamingPreviews();
          renderTyping();
        }
        return;
      }
      if (pruned || getActiveRoomStreams().length > 0) {
        renderStreamingPreviews();
        if (pruned) renderTyping();
      }
    }, 1000);
  }
}

function clearStreamsForRole(roomId, roleId, streamId = null) {
  let removed = false;
  if (streamId && appState.streams.has(String(streamId))) {
    appState.streams.delete(String(streamId));
    removed = true;
  }
  if (roomId && roleId) {
    for (const [k, s] of [...appState.streams.entries()]) {
      if (!s) continue;
      if (s.roomId === roomId && s.roleId === roleId && (!streamId || s.streamId === String(streamId))) {
        appState.streams.delete(k);
        removed = true;
      }
    }
  }
  if (removed) syncStreamTicker();
  return removed;
}

function clearStreamsForRoom(roomId = null) {
  let removed = false;
  if (!roomId) {
    if (appState.streams.size > 0) {
      appState.streams.clear();
      removed = true;
    }
  } else {
    for (const [k, s] of [...appState.streams.entries()]) {
      if (s && s.roomId === roomId) {
        appState.streams.delete(k);
        removed = true;
      }
    }
  }
  if (removed) syncStreamTicker();
  return removed;
}

function clearAllStreams() {
  return clearStreamsForRoom(null);
}

function clearStaleStreamsBeforeSeq(maxSeq) {
  let removed = false;
  for (const [k, s] of [...appState.streams.entries()]) {
    if (!s || Number(s.frameSeq || 0) <= Number(maxSeq || 0)) {
      appState.streams.delete(k);
      removed = true;
    }
  }
  if (removed) syncStreamTicker();
  return removed;
}

function stopAllRealtime() {
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  stopSseWatchdog();
  stopFallbackPoller();
  stopPostSendSync();
  stopStreamTicker();
  if (lastAuthError) {
    setPageLoadState('login');
    appState.streams.clear();
  }
  if (eventSource) {
    try { eventSource.close(); } catch {}
    eventSource = null;
  }
}

function mergeSyncedMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  let activeRoomChanged = false;
  let unreadChanged = false;
  for (const msg of messages) {
    if (!msg || !msg.room_id) continue;
    if (msg.seq > appState.lastSeq) appState.lastSeq = msg.seq;
    if (msg.sender_kind !== 'human' && msg.role_id) {
      clearStreamsForRole(msg.room_id, msg.role_id, msg.meta?.streamId || null);
    }
    if (
      postSendRoomId &&
      msg.room_id === postSendRoomId &&
      Number(msg.seq || 0) > postSendSeq &&
      msg.sender_kind !== 'human'
    ) {
      stopPostSendSync();
    }
    if (!appState.messagesByRoom[msg.room_id]) appState.messagesByRoom[msg.room_id] = [];
    const list = appState.messagesByRoom[msg.room_id];
    if (!list.some(m => m.seq === msg.seq)) {
      list.push(msg);
      list.sort((a, b) => (a.seq || 0) - (b.seq || 0));
      notifyForIncomingMessage(msg);
      if (msg.room_id === appState.activeRoom) {
        activeRoomChanged = true;
      } else if (msg.sender_kind !== 'human') {
        appState.unreadByRoom[msg.room_id] = (appState.unreadByRoom[msg.room_id] || 0) + 1;
        unreadChanged = true;
      }
    }
  }
  if (unreadChanged) renderSidebar();
  return activeRoomChanged;
}

async function pollDeltaSync() {
  if (syncInFlight && syncInFlightPromise) {
    return syncInFlightPromise;
  }
  if (lastAuthError || isOffline) return false;
  syncInFlight = true;
  let needsContinuation = false;
  syncInFlightPromise = (async () => {
    try {
      // A live frame can move lastSeq past a page we still need to consume or retry.
      const afterSeq = appState.deltaPageAfterSeq ?? Number(appState.lastSeq || 0);
      appState.deltaPageAfterSeq = afterSeq;
      let data = null;
      try {
        data = await readRoomSnapshot(`/api/sync?afterSeq=${encodeURIComponent(String(afterSeq))}`, {
          timeoutMs: 15_000
        });
      } catch (syncErr) {
        if (syncErr?.message === 'HTTP 404') {
          data = { _httpStatus: 404 };
        } else {
          throw syncErr;
        }
      }
      const roomFallback = data?._httpStatus === 404;
      if (roomFallback) {
        data = await api(
          `/api/rooms/${encodeURIComponent(appState.activeRoom || 'main')}/messages?afterSeq=${encodeURIComponent(String(afterSeq))}`,
          { timeoutMs: 15_000 }
        );
      }
      if (!data || data.ok === false || (data._httpStatus && data._httpStatus >= 400)) {
        return false;
      }

      const prevPendingIds = new Set((appState.pendingActions || []).map(a => a.action_id));
      let pendingChanged = false;
      if (Array.isArray(data.pendingActions)) {
        const nextPendingIds = new Set(data.pendingActions.map(a => a.action_id));
        for (const oldId of prevPendingIds) {
          if (!nextPendingIds.has(oldId)) pendingChanged = true;
        }
        if (!pendingChanged && nextPendingIds.size !== prevPendingIds.size) {
          pendingChanged = true;
        }
        appState.pendingActions = data.pendingActions;
      }
      if (Array.isArray(data.rooms) && data.rooms.length > 0) {
        replaceSnapshotRooms(data.rooms, data._replyModeOrder);
      }
      if (Array.isArray(data.roles) && data.roles.length > 0) {
        appState.roles = data.roles;
      }
      if (Array.isArray(data.buckets) && data.buckets.length > 0) {
        appState.buckets = data.buckets;
      }

      const msgs = Array.isArray(data.messages) ? data.messages : [];
      const activeRoomChanged = mergeSyncedMessages(msgs);
      const pageEnd = Number.isSafeInteger(data.pageEndSeq) && data.pageEndSeq >= afterSeq
        ? data.pageEndSeq
        : msgs.reduce((end, m) => m?.room_id && Number(m.seq) > end ? Number(m.seq) : end, afterSeq);
      if (pageEnd > appState.lastSeq) appState.lastSeq = pageEnd;
      const more = roomFallback
        ? afterSeq > 0 && msgs.length >= 120
        : (data.hasMore ?? (Number(data.latestSeq) > pageEnd || msgs.length >= 200));
      needsContinuation = more && pageEnd > afterSeq;
      appState.deltaPageAfterSeq = needsContinuation ? pageEnd : null;

      if (pendingChanged) {
        await refreshState({ preserveScroll: true });
      } else if (activeRoomChanged) {
        renderSidebar();
        renderReplyModeBar();
        renderChat({ preserveScroll: true });
        renderDraftTargets();
        if (appState.activeDrawer === 'team' && Array.isArray(data.buckets)) {
          renderDrawer('team', { fromRefresh: true });
        }
      } else if (Array.isArray(data.rooms) || Array.isArray(data.roles) || Array.isArray(data.buckets)) {
        renderSidebar();
        renderReplyModeBar();
        if (Array.isArray(data.rooms)) renderDraftTargets();
        if (appState.activeDrawer === 'team' && Array.isArray(data.buckets)) {
          renderDrawer('team', { fromRefresh: true });
        }
      }
      return true;
    } catch (err) {
      if (err.message === 'Unauthorized') {
        lastAuthError = true;
        stopAllRealtime();
      }
      return false;
    } finally {
      syncInFlight = false;
      syncInFlightPromise = null;
      if (needsContinuation && !lastAuthError && !isOffline && typeof setTimeout === 'function') {
        setTimeout(() => {
          if (!lastAuthError && !isOffline) void pollDeltaSync();
        }, 0);
      }
    }
  })();
  return syncInFlightPromise;
}

function startFallbackPoller() {
  if (!HAS_BROWSER_EVENTS || fallbackPollTimer || lastAuthError || isOffline || pendingGuestInviteGate) return;
  const scheduleNext = () => {
    if (lastAuthError || isOffline) {
      fallbackPollTimer = null;
      return;
    }
    fallbackPollTimer = setTimeout(async () => {
      fallbackPollTimer = null;
      await pollDeltaSync();
      if (!lastAuthError && !isOffline && (sseSuspectedBuffered || !eventSource || eventSource.readyState !== EventSource.OPEN || (Date.now() - lastSseActivityAt > SSE_STALL_POLL_MS))) {
        scheduleNext();
      }
    }, FALLBACK_POLL_INTERVAL_MS);
  };
  scheduleNext();
}

function startSseWatchdog() {
  if (!HAS_BROWSER_EVENTS || lastAuthError) return;
  stopSseWatchdog();
  const arm = () => {
    if (lastAuthError) {
      sseWatchdogTimer = null;
      return;
    }
    sseWatchdogTimer = setTimeout(async () => {
      sseWatchdogTimer = null;
      if (lastAuthError) return;
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (!isOffline && !hidden && lastSseActivityAt > 0) {
        const idleMs = Date.now() - lastSseActivityAt;
        const reconnectIdleMs = sseSuspectedBuffered && lastSseConnectAt > 0
          ? Math.min(idleMs, Date.now() - lastSseConnectAt)
          : idleMs;
        if (reconnectIdleMs > SSE_STALL_RECONNECT_MS) {
          sseSuspectedBuffered = true;
          setConnState('reconnecting', '实时连接静默超时，正在重连并同步消息…');
          startFallbackPoller();
          await pollDeltaSync();
          if (!lastAuthError && !isOffline) {
            connectSse();
          }
          return;
        }
        if (idleMs > SSE_STALL_POLL_MS) {
          sseSuspectedBuffered = true;
          setConnState('reconnecting', '实时流疑似缓冲，正在后台增量同步…');
          startFallbackPoller();
          await pollDeltaSync();
        }
      }
      arm();
    }, SSE_WATCHDOG_TICK_MS);
  };
  arm();
}

async function handleNetworkOrForegroundResume(forceReconnect = false) {
  if (lastAuthError || isOffline || pendingGuestInviteGate) return;
  if (pageLoadState !== 'ready') {
    if (pageLoadState === 'failed') await bootstrap();
    return;
  }
  sseErrorCount = 0;
  const ok = await pollDeltaSync();
  if (lastAuthError || isOffline) return;
  const stale = lastSseActivityAt > 0 && (Date.now() - lastSseActivityAt > 10_000) && (Date.now() - lastSseConnectAt > 2_000);
  if (forceReconnect || !eventSource || eventSource.readyState === EventSource.CLOSED || stale || !ok) {
    connectSse();
  }
}

function schedulePostSendSync(roomId, seqAtSend) {
  if (!HAS_BROWSER_EVENTS || lastAuthError) return;
  stopPostSendSync();
  if (!roomId || hasPostSendReplyArrived(roomId, seqAtSend)) return;
  const gen = ++postSendGen;
  postSendRoomId = roomId;
  postSendSeq = Number(seqAtSend || 0);
  postSendSyncTimer = setTimeout(async () => {
    postSendSyncTimer = null;
    if (lastAuthError || isOffline || postSendGen !== gen || postSendRoomId !== roomId) return;
    if (hasPostSendReplyArrived(roomId, seqAtSend)) {
      if (postSendGen === gen) stopPostSendSync();
      return;
    }
    await pollDeltaSync();
    if (lastAuthError || isOffline || postSendGen !== gen || postSendRoomId !== roomId) return;
    if (hasPostSendReplyArrived(roomId, seqAtSend)) {
      if (postSendGen === gen) stopPostSendSync();
      return;
    }
    postSendSyncTimer = setTimeout(async () => {
      postSendSyncTimer = null;
      if (postSendGen !== gen) return;
      const shouldPoll = !lastAuthError && !isOffline && postSendRoomId === roomId && !hasPostSendReplyArrived(roomId, seqAtSend);
      stopPostSendSync();
      if (shouldPoll) {
        await pollDeltaSync();
      }
    }, 2500);
  }, 2500);
}

function parseRoomIdFromHash(rawHash = '') {
  const hashStr = String(rawHash || '');
  const m = /(?:^#|[&#])room=([^&#]+)/i.exec(hashStr);
  if (!m || !m[1]) return '';
  try {
    return decodeURIComponent(m[1]).trim();
  } catch {
    return String(m[1]).trim();
  }
}

function applyRoomHashIfPresent(rawHash = typeof window !== 'undefined' ? window.location?.hash : '') {
  const targetId = parseRoomIdFromHash(rawHash) || pendingRoomDeepLink;
  if (!targetId) return false;
  if (!appState.rooms.length) {
    pendingRoomDeepLink = targetId;
    return false;
  }
  const exists = appState.rooms.some(r => r.room_id === targetId);
  pendingRoomDeepLink = '';
  if (!exists) return false;
  if (appState.activeRoom !== targetId) {
    selectRoom(targetId);
    return true;
  }
  return false;
}

function receiveNativeShare(rawPayload, requireRoom = false) {
  let sharedText = '';
  if (typeof rawPayload === 'string') {
    sharedText = rawPayload.trim();
  } else if (rawPayload && typeof rawPayload === 'object') {
    const parts = [rawPayload.subject || rawPayload.title, rawPayload.text, rawPayload.url]
      .map(x => String(x || '').trim())
      .filter(Boolean);
    sharedText = parts.join('\n');
  }
  if (!sharedText) return false;
  const targeted = requireRoom || (rawPayload && typeof rawPayload === 'object' && 'roomId' in rawPayload);
  const roomId = targeted ? rawPayload?.roomId : appState.activeRoom;
  if (targeted && (typeof roomId !== 'string' || !roomId.trim() || !appState.rooms.some(r => r.room_id === roomId))) {
    showToast('目标房间不可用，未添加分享内容', 'warn', 3800);
    return false;
  }
  const input = roomId === appState.activeRoom ? document.getElementById('chatInput') : null;
  if (input) {
    const existing = String(input.value || '');
    input.value = existing.trim() ? `${existing.trimEnd()}\n${sharedText}` : sharedText;
    saveRoomDraft(roomId, input.value);
    autoResizeChatInput();
    updateMentionPopupFromInput();
    renderDraftTargets();
    input.focus?.();
  } else {
    const prev = loadRoomDraft(roomId);
    saveRoomDraft(roomId, prev.trim() ? `${prev.trimEnd()}\n${sharedText}` : sharedText);
  }
  showToast('已收到分享内容，请选群确认后发送', 'ok', 4200);
  return true;
}

function postNativeMediaAction(action, payload = {}) {
  const bridge = typeof window !== 'undefined' ? window.myAiTeamAndroid : null;
  if (!bridge || typeof bridge.postMessage !== 'function') return false;
  try {
    bridge.postMessage(JSON.stringify({ action, ...payload }));
    return true;
  } catch {
    return false;
  }
}

function triggerBrowserMediaDownload(url, name = '') {
  if (!isSafeMediaActionUrl(url)) return false;
  const dlUrl = SAFE_ARTIFACT_URL_RE.test(url) ? `${url}?download=1` : url;
  const createEl = typeof document === 'object' && document && typeof document.createElement === 'function'
    ? document.createElement.bind(document)
    : null;
  if (createEl && document.body && typeof document.body.appendChild === 'function') {
    try {
      const a = createEl('a');
      a.href = dlUrl;
      a.download = String(name || 'media').trim() || 'media';
      document.body.appendChild(a);
      a.click?.();
      a.remove?.();
      return true;
    } catch {}
  }
  return false;
}

function saveMediaToGalleryOrDownload(url, name = '', kind = 'image', mime = '') {
  if (!isSafeMediaActionUrl(url)) return false;
  if (postNativeMediaAction('save_gallery', { url, name, kind, mime })) {
    showToast('正在保存到系统相册…', 'ok', 2800);
    return true;
  }
  if (triggerBrowserMediaDownload(url, name)) {
    showToast('已开始下载媒体文件', 'ok', 2600);
    return true;
  }
  const absUrl = typeof location === 'object' && location?.origin ? `${location.origin}${url}` : url;
  return copyTextToClipboard(absUrl, '当前环境不支持直接保存，已复制媒体链接');
}

function shareMediaOrFallback(url, name = '', kind = 'image', mime = '') {
  if (!isSafeMediaActionUrl(url)) return false;
  if (postNativeMediaAction('share_media', { url, name, kind, mime })) {
    showToast('正在准备系统分享…', 'ok', 2600);
    return true;
  }
  const absUrl = typeof location === 'object' && location?.origin ? `${location.origin}${url}` : url;
  if (typeof navigator === 'object' && navigator && typeof navigator.share === 'function') {
    try {
      void navigator.share({ title: name || '媒体分享', url: absUrl });
      return true;
    } catch {}
  }
  return copyTextToClipboard(absUrl, '已复制媒体链接');
}

function getNativeImageShareRoomId() {
  const id = pendingRoomDeepLink || appState.activeRoom;
  return appState.rooms.some(r => r.room_id === id) ? id : null;
}

async function receiveNativeShareImages(rawPayload) {
  const payload = typeof rawPayload === 'string' ? safeJsonParse(rawPayload, []) : rawPayload;
  const legacy = Array.isArray(payload);
  const items = legacy ? payload : payload?.files;
  if (!Array.isArray(items) || !items.length) return false;

  const roomId = legacy ? appState.activeRoom : payload.roomId;
  const checkDestination = () => {
    if (typeof roomId === 'string' && roomId.trim() && (legacy || appState.rooms.some(r => r.room_id === roomId))) return true;
    showToast('目标房间不可用，未添加分享图片', 'warn', 3800);
    return false;
  };
  if (!checkDestination()) return false;
  const destination = roomComposer(roomId);
  const remainingSlots = Math.max(0, MAX_UPLOAD_FILES - destination.uploadedImages.length - destination.uploadingCount);
  if (remainingSlots <= 0) {
    showToast(`单次最多发送 ${MAX_UPLOAD_FILES} 张图片；已跳过 ${items.length} 张分享图片`, 'error', 4000);
    return false;
  }

  const validFiles = [];
  let batchBytes = 0;
  let skippedOversize = 0;
  for (const entry of items.slice(0, remainingSlots)) {
    if (!entry || typeof entry !== 'object') continue;
    const mime = normalizeImageMime(entry.mime || entry.type, entry.name);
    const dataBase64 = String(entry.dataBase64 || '').trim();
    if (!mime || !ALLOWED_IMAGE_MIMES.has(mime) || !dataBase64) continue;
    const cleanB64 = dataBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    const padding = cleanB64.endsWith('==') ? 2 : (cleanB64.endsWith('=') ? 1 : 0);
    const decodedBytes = Math.max(0, Math.floor((cleanB64.length * 3) / 4) - padding);
    if (decodedBytes <= 0) continue;
    if (decodedBytes > MAX_UPLOAD_FILE_BYTES || batchBytes + decodedBytes > MAX_UPLOAD_BATCH_BYTES) {
      skippedOversize++;
      continue;
    }
    batchBytes += decodedBytes;
    const ext = mime === 'image/png' ? 'png' : (mime === 'image/webp' ? 'webp' : (mime === 'image/gif' ? 'gif' : 'jpg'));
    const name = String(entry.name || `share_${validFiles.length + 1}.${ext}`).replace(/[\\/]/g, '_').slice(0, 100);
    validFiles.push({ name, mime, dataBase64 });
  }

  const skipped = items.length - validFiles.length;
  const sizeDetail = skippedOversize ? `（${skippedOversize} 张超出大小限制）` : '';
  const skipNote = skipped ? `；已跳过 ${skipped} 张分享图片${sizeDetail}` : '';
  if (!validFiles.length) {
    const reason = skippedOversize
      ? `未添加分享图片（单张 ≤ ${Math.round(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))} MB，单批 ≤ ${Math.round(MAX_UPLOAD_BATCH_BYTES / (1024 * 1024))} MB）`
      : '未检测到有效分享图片';
    showToast(`${reason}${skipNote}`, 'warn', 3800);
    return false;
  }

  const reserved = validFiles.length;
  destination.uploadingCount += reserved;
  renderAttachBar();

  try {
    const res = await api('/api/uploads', {
      method: 'POST',
      body: JSON.stringify({
        roomId,
        files: validFiles
      }),
      timeoutMs: 60_000
    });
    if (!res?.ok) {
      showToast(`${reserved} 张分享图片加入草稿失败：${res?.error || '请求未成功'}${skipNote}`, 'error', 4000);
      return false;
    }
    if (!checkDestination()) return false;
    const added = Array.isArray(res.uploads) ? res.uploads : (res.upload ? [res.upload] : []);
    const images = roomComposer(roomId).uploadedImages;
    let appended = 0;
    for (const item of added) {
      if (item?.id && typeof item.url === 'string' && SAFE_UPLOAD_URL_RE.test(item.url) && !images.some(x => x.id === item.id)) {
        images.push(item);
        appended++;
      }
    }
    renderAttachBar();
    renderDraftTargets();
    const outcome = appended ? `已将 ${appended} 张分享图片放入草稿附件，请确认后手动发送` : '未新增草稿附件';
    const notAdded = appended < reserved ? `；${reserved - appended} 张未新增到草稿` : '';
    showToast(`${outcome}${notAdded}${skipNote}`, notAdded || skipped ? 'warn' : 'ok', 4200);
    return appended > 0;
  } catch (err) {
    showToast(`${reserved} 张分享图片加入草稿失败：${err?.message || '网络异常'}${skipNote}`, 'error', 4000);
    return false;
  } finally {
    const composer = roomComposer(roomId);
    composer.uploadingCount = Math.max(0, composer.uploadingCount - reserved);
    renderAttachBar();
  }
}

async function bootstrap() {
  sseErrorCount = 0;
  lastAuthError = false;
  setPageLoadState('loading');
  const ok = await refreshState({ preserveScroll: false, requireGuest: pendingGuestInviteGate });
  if (ok) {
    pendingGuestInviteGate = false;
    const switchedByHash = applyRoomHashIfPresent();
    if (!initialDraftRestored) {
      initialDraftRestored = true;
      if (!switchedByHash) {
        const inputEl = document.getElementById('chatInput');
        if (inputEl && !inputEl.value) {
          const savedDraft = loadRoomDraft(appState.activeRoom);
          if (savedDraft) {
            inputEl.value = savedDraft;
            autoResizeChatInput();
            renderDraftTargets();
          }
        }
      }
    }
    connectSse();
  }
}

async function refreshStreamSnapshot(latestSeq) {
  const ok = await refreshState({ preserveScroll: true });
  if (ok && latestSeq > appState.lastSeq) appState.lastSeq = latestSeq;
  return ok;
}

function scheduleSseReconnect(latestSeq = 0) {
  if (sseReconnectTimer || lastAuthError || isOffline || pendingGuestInviteGate) return;
  const exp = Math.max(0, Math.min(sseErrorCount - 1, 5));
  const delayMs = Math.min(30000, 1500 * Math.pow(2, exp));
  sseReconnectTimer = setTimeout(async () => {
    sseReconnectTimer = null;
    const ok = await refreshStreamSnapshot(latestSeq);
    if (ok) {
      connectSse();
    } else if (lastAuthError) {
      stopAllRealtime();
      setConnState('');
    } else {
      sseErrorCount += 1;
      setConnState('reconnecting', '实时连接波动，正在自动重连并补齐消息…');
      scheduleSseReconnect(latestSeq);
    }
  }, delayMs);
}

async function handleTruncated(e) {
  if (e.currentTarget && e.currentTarget !== eventSource) return;
  markSseDataFrame();
  stopSseWatchdog();
  stopFallbackPoller();
  eventSource?.close();
  eventSource = null;
  if (clearAllStreams()) {
    renderStreamingPreviews();
    renderTyping();
  }
  const latestSeq = Number(safeJsonParse(e.data, {})?.latestSeq || 0);
  setConnState('resyncing', '离线期间消息较多，正在自动同步最新上下文…');
  if (await refreshStreamSnapshot(latestSeq)) connectSse();
  else scheduleSseReconnect(latestSeq);
}

function connectSse() {
  if (pendingGuestInviteGate) return;
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  stopSseWatchdog();
  if (eventSource) {
    try { eventSource.close(); } catch {}
  }
  lastSseConnectAt = Date.now();
  if (!sseSuspectedBuffered) {
    lastSseActivityAt = Date.now();
  }
  const q = appState.lastSeq > 0 ? `?lastEventId=${appState.lastSeq}` : '';
  eventSource = new EventSource(`/api/events${q}`);
  renderNativeShellTopbarUi();

  eventSource.addEventListener('open', () => {
    sseErrorCount = 0;
    lastAuthError = false;
    lastSseConnectAt = Date.now();
    if (clearAllStreams()) {
      renderStreamingPreviews();
      renderTyping();
    }
    if (!sseSuspectedBuffered) {
      lastSseActivityAt = Date.now();
      stopFallbackPoller();
      setConnState('connected');
    }
    if (HAS_BROWSER_EVENTS) startSseWatchdog();
  });

  eventSource.addEventListener('ping', e => {
    markSseDataFrame();
    const payload = safeJsonParse(e?.data, {});
    if (Number(payload?.latestSeq) > appState.lastSeq) {
      void pollDeltaSync();
    }
  });

  eventSource.addEventListener('error', () => {
    sseErrorCount += 1;
    setConnState('reconnecting', isOffline ? '网络已断开，等待恢复…' : '实时连接波动，正在自动重连并补齐消息…');
    if (eventSource && eventSource.readyState === EventSource.CLOSED) {
      try { eventSource.close(); } catch {}
      eventSource = null;
      if (HAS_BROWSER_EVENTS && sseErrorCount >= 2 && !lastAuthError && !isOffline) {
        startFallbackPoller();
      }
      scheduleSseReconnect();
    } else if (sseErrorCount >= 2) {
      if (HAS_BROWSER_EVENTS && !lastAuthError && !isOffline) {
        startFallbackPoller();
      }
      if (sseErrorCount >= 3) {
        const syncPromise = HAS_BROWSER_EVENTS ? pollDeltaSync() : refreshState({ preserveScroll: true });
        syncPromise.then((ok) => {
          if (!ok && lastAuthError) {
            stopAllRealtime();
            setConnState('');
          }
        });
      }
    }
  });

  eventSource.addEventListener('truncated', handleTruncated);
  eventSource.addEventListener('sync_required', handleTruncated);

  eventSource.addEventListener('message', e => {
    markSseDataFrame();
    const msg = safeJsonParse(e.data);
    if (!msg) return;
    if (msg.truncated === true) {
      handleTruncated(e);
      return;
    }
    if (msg.seq > appState.lastSeq) appState.lastSeq = msg.seq;
    if (msg.sender_kind !== 'human' && msg.role_id) {
      clearStreamsForRole(msg.room_id, msg.role_id, msg.meta?.streamId || null);
    }
    if (
      postSendRoomId &&
      msg.room_id === postSendRoomId &&
      Number(msg.seq || 0) > postSendSeq &&
      msg.sender_kind !== 'human'
    ) {
      stopPostSendSync();
    }
    if (!appState.messagesByRoom[msg.room_id]) appState.messagesByRoom[msg.room_id] = [];
    const index = appState.messagesByRoom[msg.room_id].findIndex(m => m.seq === msg.seq);
    if (index >= 0) {
      appState.messagesByRoom[msg.room_id][index] = msg;
    } else {
      appState.messagesByRoom[msg.room_id].push(msg);
      appState.messagesByRoom[msg.room_id].sort((a, b) => (a.seq || 0) - (b.seq || 0));
      notifyForIncomingMessage(msg);
      if (msg.room_id !== appState.activeRoom && msg.sender_kind !== 'human') {
        appState.unreadByRoom[msg.room_id] = (appState.unreadByRoom[msg.room_id] || 0) + 1;
        renderSidebar();
      }
    }
    if (msg.room_id === appState.activeRoom) renderChat({ preserveScroll: true });
  });

  eventSource.addEventListener('stream_delta', e => {
    markSseDataFrame();
    const d = safeJsonParse(e.data);
    if (!d || !d.roomId || !d.roleId) return;
    const streamId = String(d.streamId || `${d.roomId}:${d.roleId}`);
    const prev = appState.streams.get(streamId);
    if (d.epoch !== null && d.epoch !== undefined && d.epoch !== '') {
      const deltaEpoch = Number(d.epoch);
      if (Number.isFinite(deltaEpoch)) {
        const roleEntry = appState.roles.find(r => r && r.role_id === d.roleId);
        const currentEpoch = roleEntry && roleEntry.epoch !== null && roleEntry.epoch !== undefined
          ? Number(roleEntry.epoch)
          : null;
        if (currentEpoch !== null && Number.isFinite(currentEpoch) && deltaEpoch < currentEpoch) {
          return;
        }
        const prevEpoch = prev && prev.epoch !== null && prev.epoch !== undefined ? Number(prev.epoch) : null;
        if (prevEpoch !== null && Number.isFinite(prevEpoch) && deltaEpoch < prevEpoch) {
          return;
        }
      }
    }
    for (const [k, existing] of [...appState.streams.entries()]) {
      if (k !== streamId && existing && existing.roomId === d.roomId && existing.roleId === d.roleId) {
        appState.streams.delete(k);
      }
    }
    const startedAtMs = prev?.startedAtMs || parseTimestampMs(d.startedAt);
    const text = String(d.text ?? '');
    streamFrameSeq += 1;
    appState.streams.set(streamId, {
      streamId,
      roomId: d.roomId,
      roleId: d.roleId,
      displayName: d.displayName || prev?.displayName || '',
      accent: d.accent || prev?.accent || '',
      avatarUrl: sanitizeAvatarUrl(d.avatarUrl) || prev?.avatarUrl || '',
      backendLabel: d.backendLabel || prev?.backendLabel || '',
      epoch: d.epoch ?? prev?.epoch ?? null,
      phase: d.phase || (text ? 'streaming' : 'thinking'),
      text,
      startedAtMs,
      updatedAtMs: parseTimestampMs(d.updatedAt),
      frameSeq: streamFrameSeq
    });
    syncStreamTicker();
    if (d.roomId === appState.activeRoom) renderStreamingPreviews();
    renderTyping();
  });

  eventSource.addEventListener('stream_clear', e => {
    markSseDataFrame();
    const d = safeJsonParse(e.data);
    if (!d) return;
    if (d.streamId) {
      appState.streams.delete(String(d.streamId));
    } else if (d.roomId && d.roleId) {
      clearStreamsForRole(d.roomId, d.roleId, null);
    } else if (d.roomId) {
      clearStreamsForRoom(d.roomId);
    }
    syncStreamTicker();
    if (!d.roomId || d.roomId === appState.activeRoom) renderStreamingPreviews();
    renderTyping();
  });

  eventSource.addEventListener('typing', e => {
    markSseDataFrame();
    const t = safeJsonParse(e.data);
    if (!t) return;
    const key = `${t.roomId}:${t.roleId}`;
    if (t.active) appState.typing.set(key, t);
    else appState.typing.delete(key);
    renderTyping();
  });

  eventSource.addEventListener('room_updated', e => {
    markSseDataFrame();
    const payload = safeJsonParse(e.data);
    if (!payload) return;
    const rid = payload.roomId || payload.room_id || payload.room?.room_id;
    const mode = payload.replyMode || payload.reply_mode || payload.room?.replyMode || payload.room?.reply_mode;
    const target = appState.rooms.find(r => r.room_id === rid);
    if (target) {
      const update = { ...payload.room };
      if (mode && mode !== target.replyMode && (!update.updated_at || update.updated_at === target.updated_at)) {
        // A conflicting unversioned or same-millisecond echo needs a fresh gateway read.
        void refreshState({ preserveScroll: true });
        return;
      }
      if (mode) update.replyMode = update.reply_mode = mode;
      safeAssignRoom(target, keepNewerReplyMode(update, target));
      if (rid === appState.activeRoom) {
        renderReplyModeBar();
        renderDraftTargets();
      }
    } else {
      refreshState({ preserveScroll: true });
    }
  });

  eventSource.addEventListener('action_created', e => {
    markSseDataFrame();
    const payload = safeJsonParse(e?.data, null);
    if (payload && (payload.actionId || payload.action_id || payload.id)) {
      const actionId = payload.actionId || payload.action_id || payload.id;
      maybeNotifyDesktopEvent({
        key: `action:${actionId}`,
        title: '有新的待审批操作卡',
        body: String(payload.title || payload.summary || '请回到控制台查看并确认'),
        roomId: payload.roomId || payload.room_id || ''
      });
    }
    refreshState({ preserveScroll: true });
  });
  eventSource.addEventListener('role_update', () => { markSseDataFrame(); refreshState({ preserveScroll: true }); });
  eventSource.addEventListener('bucket_update', () => { markSseDataFrame(); refreshState({ preserveScroll: true }); });
  eventSource.addEventListener('action_resolved', () => { markSseDataFrame(); refreshState({ preserveScroll: true }); });
  eventSource.addEventListener('routine_update', () => { markSseDataFrame(); refreshState({ preserveScroll: true }); });
  eventSource.addEventListener('alert', e => {
    markSseDataFrame();
    const payload = safeJsonParse(e?.data, null);
    if (!payload) return;
    const title = String(payload.title || '团队告警').trim();
    const body = String(payload.message || payload.content || '').trim();
    const kind = payload.severity === 'error' || payload.level === 'error' ? 'error' : 'warn';
    showToast(body ? `${title}：${body}` : title, kind, 5200);
    if (payload.refresh !== false) {
      void pollDeltaSync();
    }
  });
  eventSource.addEventListener('quiet_hours_updated', e => {
    markSseDataFrame();
    const payload = safeJsonParse(e?.data, null);
    if (!payload || typeof payload !== 'object') return;
    appState.quietHours = { ...appState.quietHours, ...payload };
    if (appState.activeDrawer === 'routines') {
      renderDrawer('routines', { fromRefresh: true });
    }
  });
  eventSource.addEventListener('pause', e => {
    markSseDataFrame();
    const p = safeJsonParse(e?.data, {});
    clearStreamsForRoom(p?.roomId || null);
    renderStreamingPreviews();
    appState.typing.clear();
    renderTyping();
    refreshState({ preserveScroll: true });
  });
}

function renderTasksNavBadge() {
  const badge = document.getElementById('tasksNavBadge');
  if (!badge) return;
  const count = Number(appState.opsSummary?.pendingInboxCount || 0);
  if (count > 0) {
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.classList.add('show');
  } else {
    badge.textContent = '';
    badge.classList.remove('show');
  }
}

function getActiveRoomRoles() {
  const room = getActiveRoomObj();
  const memberIds = getRoomMemberRoles(room);
  if (!memberIds.length) return appState.roles;
  return appState.roles.filter(r => memberIds.includes(r.role_id));
}

function renderSidebar() {
  const roomBox = document.getElementById('roomList');
  if (roomBox) {
    roomBox.innerHTML = appState.rooms.map(r => {
      const unread = Number(appState.unreadByRoom[r.room_id] || 0);
      const unreadHtml = unread > 0
        ? `<span class="unread-badge" aria-label="${unread}条未读">${unread > 99 ? '99+' : unread}</span>`
        : '';
      const pausedHtml = r.status === 'paused'
        ? '<span class="room-paused-tag">已暂停</span>'
        : '';
      return `
        <button type="button" class="room-btn ${r.room_id === appState.activeRoom ? 'active' : ''}" data-action="select-room" data-room-id="${esc(r.room_id)}">
          <div class="room-name">
            <span>${esc(r.short_title)}</span>
            <span class="room-name-right">${unreadHtml}${pausedHtml}</span>
          </div>
          <div class="room-desc">${esc(r.description)}</div>
        </button>
      `;
    }).join('');
  }

  const rosterBox = document.getElementById('sidebarRoster');
  if (rosterBox) {
    rosterBox.innerHTML = appState.roles.map(r => `
      <div class="roster-mini">
        <div class="roster-left">
          ${renderAvatarHtml(r, 'sm')}
          <span class="roster-name">${esc(r.display_name)}</span>
        </div>
        <span class="roster-backend${r.status === 'thinking' ? ' thinking' : ''}" title="${esc(r.activeBackendLabel)}">${r.status === 'thinking' ? '思考中…' : esc(r.activeBackendLabel)}</span>
      </div>
    `).join('');
  }

  renderTasksNavBadge();
}

function renderQuickChips() {
  const chipsBox = document.getElementById('quickChips');
  if (!chipsBox) return;
  const visibleRoles = getActiveRoomRoles().filter(r =>
    !appState.isGuest || (r.role_id !== 'observer' && r.role_id !== 'strategist')
  );
  const roleChips = visibleRoles.map(r => `
    <button type="button" class="chip" data-action="insert-tag" data-role-id="${esc(r.role_id)}" aria-pressed="false" data-tag="@${esc(r.display_name)} " title="@${esc(r.display_name)} · ${esc(r.title)}">
      <img class="chip-av" src="${esc(getRoleAvatarUrl(r))}" alt="" loading="lazy" decoding="async" />
      <span>${esc(r.display_name)}</span>
    </button>
  `).join('');

  if (appState.isGuest) {
    chipsBox.innerHTML = `
      ${roleChips}
      <button type="button" class="chip highlight" data-action="open-guest-diag">只读诊断/配置包</button>
    `;
    return;
  }

  chipsBox.innerHTML = `
    <button type="button" class="chip" data-action="insert-tag" data-tag="@全员商量 " title="在草稿插入 @全员商量">@全员商量</button>
    ${roleChips}
    <button type="button" class="chip chip-utility" data-action="insert-tag" data-tag="/remember " title="记入共同记忆">记入记忆</button>
  `;
}

function replyModeWaitMessage(room) {
  if (isGuestChat(room)) return '访客仅主控（锁定）';
  return pageWaitMessage() || (room ? '' : '房间未就绪');
}

function renderReplyModeBar() {
  const bar = document.getElementById('replyModeBar');
  if (!bar) return;
  if (appState.isGuest) {
    bar.hidden = true;
    bar.classList?.add('hidden');
    if (bar.style) bar.style.display = 'none';
  }
  const room = getActiveRoomObj();
  const waiting = replyModeWaitMessage(room);
  if (waiting) {
    bar.innerHTML = `<div class="reply-mode-left"><span class="reply-mode-label">回复规则</span><span role="status">${esc(waiting)}</span></div>`;
    return;
  }
  const mode = getActiveReplyMode(room);
  const meta = REPLY_MODE_META[mode] || REPLY_MODE_META.smart;

  // Keep the same click target from press to release across same-room renders.
  const buttons = bar.querySelectorAll?.('[data-action="set-reply-mode"]');
  if (buttons?.[0]?.dataset.replyRoom === room.room_id) {
    for (const btn of buttons) {
      const active = btn.dataset.mode === mode;
      if (btn.getAttribute('aria-pressed') === String(active)) continue;
      btn.className = active ? 'mode-seg active' : 'mode-seg';
      btn.setAttribute('aria-pressed', String(active));
    }
    const hint = bar.querySelector('.reply-mode-hint');
    if (hint.textContent !== meta.hint) hint.textContent = meta.hint;
    return;
  }

  const pillsHtml = ['chief_only', 'smart', 'all'].map(k => {
    const active = k === mode;
    return `<button type="button" class="mode-seg ${active ? 'active' : ''}" data-action="set-reply-mode" data-reply-room="${esc(room.room_id)}" data-mode="${esc(k)}" aria-pressed="${active ? 'true' : 'false'}">${esc(REPLY_MODE_META[k].label)}</button>`;
  }).join('');

  bar.innerHTML = `
    <div class="reply-mode-left">
      <span class="reply-mode-label">回复规则</span>
      <div class="mode-seg-group" role="group" aria-label="选择回复规则">${pillsHtml}</div>
    </div>
    <span class="reply-mode-hint">${esc(meta.hint)}</span>
  `;
}

async function setRoomReplyMode(mode) {
  if (mode !== 'chief_only' && mode !== 'smart' && mode !== 'all') return;
  const room = getActiveRoomObj();
  if (replyModeWaitMessage(room) || getActiveReplyMode(room) === mode) return;
  const id = room.room_id;
  const intents = appState.replyModeIntents;
  const pending = intents.get(id);
  const write = pending || {};
  write.mode = mode;
  write.queued = true;
  intents.set(id, write);
  renderReplyModeBar();
  renderDraftTargets();
  if (pending) return;

  while (write.queued) {
    const sentMode = write.mode;
    write.queued = false;
    try {
      const res = await api(`/api/rooms/${encodeURIComponent(id)}/reply-mode`, {
        method: 'PATCH',
        body: JSON.stringify({ replyMode: sentMode })
      });
      if (intents.get(id) !== write) return;
      if (!res?.ok) throw new Error(res?.error || '请求未成功');
      const current = appState.rooms.find(r => r.room_id === id);
      if (!current) break;
      const next = res.replyMode || sentMode;
      safeAssignRoom(current, keepNewerReplyMode({
        replyMode: next, reply_mode: next, updated_at: res.room?.updated_at || current.updated_at
      }, current));
      if (write.mode === current.replyMode) {
        if (id === appState.activeRoom) showToast(`已切换为「${REPLY_MODE_META[write.mode].label}」模式`, 'ok', 2200);
        break;
      }
    } catch (err) {
      if (intents.get(id) !== write) return;
      if (err.message === 'Unauthorized') break;
      const prefix = id === appState.activeRoom ? '' : `「${room.short_title || id}」`;
      showToast(`${prefix}切换回复模式失败：${err.message}`, 'error');
    }
  }
  intents.delete(id);
  if (id === appState.activeRoom) {
    renderReplyModeBar();
    renderDraftTargets();
  }
}

function getMentionCandidates(query) {
  const q = String(query || '').trim().toLowerCase();
  const roleList = appState.isGuest
    ? getActiveRoomRoles().filter(r => r.role_id !== 'observer' && r.role_id !== 'strategist')
    : appState.roles;
  const roleCandidates = roleList.map(r => ({
    tag: `@${r.display_name} `,
    label: `@${r.display_name}`,
    meta: `${r.title}${r.supportsImages === true ? ' · 识图' : ''}`,
    avatarUrl: getRoleAvatarUrl(r),
    keywords: getRoleAliases(r)
  }));
  const candidates = appState.isGuest
    ? roleCandidates
    : [
        {
          tag: '@全员商量 ',
          label: '@全员商量',
          meta: '多 AI 依次商量',
          avatarUrl: '/avatars/chief.png',
          keywords: ['全员商量', '全员', '大家', '团队商量', 'all']
        },
        ...roleCandidates
      ];
  if (!q) return candidates;
  return candidates.filter(c =>
    c.label.toLowerCase().includes(q) ||
    c.meta.toLowerCase().includes(q) ||
    c.keywords.some(k => k.includes(q))
  );
}

function renderMentionPopup() {
  const popup = document.getElementById('mentionPopup');
  if (!popup) return;
  const st = appState.mentionState;
  if (!st.open || !st.items.length) {
    popup.innerHTML = '';
    popup.classList.remove('show');
    return;
  }

  popup.innerHTML = st.items.map((item, idx) => `
    <button type="button" role="option" aria-selected="${idx === st.activeIndex ? 'true' : 'false'}" class="mention-item ${idx === st.activeIndex ? 'active' : ''}" data-action="pick-mention" data-mention-tag="${esc(item.tag)}">
      <span class="mention-item-left">
        <img class="mention-av" src="${esc(item.avatarUrl)}" alt="" />
        <strong>${esc(item.label)}</strong>
      </span>
      <span class="mention-meta">${esc(item.meta)}</span>
    </button>
  `).join('');
  popup.classList.add('show');
  const activeItem = popup.querySelector?.('.mention-item.active') || popup.children?.[st.activeIndex];
  if (activeItem) {
    if (typeof activeItem.scrollIntoView === 'function') {
      activeItem.scrollIntoView({ block: 'nearest' });
    } else if (typeof popup.scrollTop === 'number' && typeof activeItem.offsetTop === 'number') {
      const top = activeItem.offsetTop;
      const bottom = top + (activeItem.offsetHeight || 0);
      if (top < popup.scrollTop) popup.scrollTop = top;
      else if (bottom > popup.scrollTop + (popup.clientHeight || 0)) popup.scrollTop = bottom - (popup.clientHeight || 0);
    }
  }
}

function closeMentionPopup() {
  clearMentionBlurTimer();
  appState.mentionState.open = false;
  appState.mentionState.items = [];
  appState.mentionState.activeIndex = 0;
  renderMentionPopup();
}

function updateMentionPopupFromInput() {
  clearMentionBlurTimer();
  const input = document.getElementById('chatInput');
  if (!input) return;
  const val = String(input.value ?? '');
  const caret = typeof input.selectionStart === 'number' ? input.selectionStart : val.length;
  const before = val.slice(0, caret);
  const match = /(?<![A-Za-z0-9._%+-])@([^\s@，。！？：:,;；、(（]*)$/.exec(before);
  if (!match) {
    if (appState.mentionState.open) closeMentionPopup();
    return;
  }
  const query = match[1] || '';
  const atPos = caret - query.length - 1;
  const items = getMentionCandidates(query);
  if (!items.length) {
    closeMentionPopup();
    return;
  }
  closeSlashPopup();
  appState.mentionState = {
    open: true,
    start: atPos,
    end: caret,
    query,
    items,
    activeIndex: 0
  };
  renderMentionPopup();
}

function applyMentionTag(tag) {
  const input = document.getElementById('chatInput');
  if (!input || !tag) return;
  const val = String(input.value ?? '');
  const st = appState.mentionState;
  if (!st.open || st.start < 0 || st.end < st.start || st.end > val.length) return;
  let replacement = tag;
  let end = st.end;
  const role = appState.roles.find(r => tag === `@${r.display_name} `);
  if (role) {
    const mentions = findDraftMentions(val);
    end = mentions.find(m => m.start === st.start)?.end ?? end;
    const roles = distinctMentionRoles(mentions.filter(m => m.start !== st.start));
    if (roles.includes(role)) replacement = '';
    else if (mentionLimitReached(roles)) {
      closeMentionPopup();
      return;
    }
  }
  if (val[end] === ' ') end++;
  input.value = val.slice(0, st.start) + replacement + val.slice(end);
  const caret = st.start + replacement.length;
  input.setSelectionRange?.(caret, caret);
  closeMentionPopup();
  saveRoomDraft(appState.activeRoom, input.value);
  autoResizeChatInput();
  renderDraftTargets();
  input.focus();
}

const GLOBAL_SLASH_COMMANDS = [
  {
    cmd: '/remember',
    label: '记入共同记忆',
    description: '将重要结论写入共同记忆候选确认卡',
    template: '/remember ',
    kind: 'command'
  },
  {
    cmd: '/pause',
    label: '暂停本群任务',
    description: '立即三路急停当前群聊的进行中任务',
    template: '/pause',
    kind: 'command'
  },
  {
    cmd: '/swap-master',
    label: '主控交接',
    description: '指定协调员切换到目标后端或模型池',
    template: '/swap-master ',
    kind: 'command'
  }
];

const FALLBACK_ROOM_SLASH_COMMANDS = {
  main: [
    {
      cmd: '/brief',
      label: '团队进展汇总',
      description: '让协调员汇总各群状态、待确认卡与各端配额',
      template: '@协调员 请汇总各群当前进展、待确认事项与各端配额余量。',
      kind: 'recipe'
    },
    {
      cmd: '/debate',
      label: '全员方案商量',
      description: '触发多 AI 商量与独立把关',
      template: '@全员商量 请针对以下议题给出各自判断与风险把关：\n',
      kind: 'recipe'
    }
  ],
  dev: [
    {
      cmd: '/debug',
      label: '问题排查与定位',
      description: '让构建员结合工作区上下文排查报错、边界条件与根因',
      template: '@构建员 请排查以下问题的根因与修复方案：\n',
      kind: 'recipe'
    },
    {
      cmd: '/review',
      label: '代码与方案把关',
      description: '让复核员独立审核改动边界、安全性与兼容性',
      template: '@复核员 请独立把关以下代码或方案改动是否存在兼容性或安全风险：\n',
      kind: 'recipe'
    }
  ],
  creative: [
    {
      cmd: '/script',
      label: '创意与文案评审',
      description: '请规划员评估内容结构、叙事节奏与表达张力',
      template: '@规划员 请评审以下创意方案、文案或分镜脚本的结构与表达：\n',
      kind: 'recipe'
    },
    {
      cmd: '/digest',
      label: '资料与进展汇总',
      description: '汇总当前群聊要点与待办清单',
      template: '@协调员 请汇总本群当前讨论要点、决策与待办事项。',
      kind: 'recipe'
    }
  ]
};

const FORBIDDEN_GUEST_SLASH_CMDS = new Set(['/remember', '/pause', '/swap-master']);

function getRoomSlashCommands(room = getActiveRoomObj()) {
  const isGuestRoom = Boolean(
    appState.isGuest ||
    room?.isGuest ||
    room?.is_guest ||
    room?.roomKind === 'guest_sandbox' ||
    room?.room_kind === 'guest_sandbox'
  );
  let configured = [];
  if (Array.isArray(room?.slashCommands)) {
    configured = room.slashCommands;
  } else if (Array.isArray(room?.recipes)) {
    configured = room.recipes;
  } else if (typeof room?.slash_commands_json === 'string' && room.slash_commands_json.trim()) {
    const parsed = safeJsonParse(room.slash_commands_json, []);
    if (Array.isArray(parsed)) configured = parsed;
  }
  const guestDiagCmd = {
    cmd: '/diag',
    label: '只读环境诊断模板',
    description: '插入只读环境版本排查与脱敏报错模板',
    template: '请帮我核查本地环境并整理只读配置排查清单：\nnode -v / npm -v / git --version',
    kind: 'recipe'
  };
  const roomId = room?.room_id;
  const fallback = Object.prototype.hasOwnProperty.call(FALLBACK_ROOM_SLASH_COMMANDS, roomId)
    ? FALLBACK_ROOM_SLASH_COMMANDS[roomId]
    : null;
  const sourceList = isGuestRoom
    ? [...configured, guestDiagCmd]
    : [...configured, ...(Array.isArray(fallback) ? fallback : []), ...GLOBAL_SLASH_COMMANDS];
  const merged = [];
  const seen = new Set();
  for (const item of sourceList) {
    if (!item || typeof item !== 'object') continue;
    const cmd = String(item.cmd || '').trim();
    if (!cmd.startsWith('/')) continue;
    const key = cmd.toLowerCase();
    if (isGuestRoom && FORBIDDEN_GUEST_SLASH_CMDS.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      cmd,
      label: String(item.label || cmd),
      description: String(item.description || ''),
      insertText: String(item.template ?? item.insertText ?? `${cmd} `),
      kind: item.kind === 'command' ? 'command' : 'recipe'
    });
  }
  return merged;
}

function getSlashCandidates(query, room = getActiveRoomObj()) {
  const q = String(query || '').trim().toLowerCase();
  const list = getRoomSlashCommands(room);
  if (!q) return list;
  return list.filter(item =>
    item.cmd.toLowerCase().includes(q) ||
    item.label.toLowerCase().includes(q) ||
    item.description.toLowerCase().includes(q)
  );
}

function renderSlashPopup() {
  const popup = document.getElementById('slashPopup');
  if (!popup) return;
  const st = appState.slashState;
  if (!st.open || !st.items.length) {
    popup.innerHTML = '';
    popup.classList.remove('show');
    return;
  }
  popup.innerHTML = st.items.map((item, idx) => `
    <button type="button" role="option" aria-selected="${idx === st.activeIndex ? 'true' : 'false'}" class="mention-item ${idx === st.activeIndex ? 'active' : ''}" data-action="pick-slash" data-slash-index="${idx}" data-slash-cmd="${esc(item.cmd)}">
      <span class="mention-item-left">
        <span class="slash-cmd">${esc(item.cmd)}</span>
        <strong>${esc(item.label)}</strong>
      </span>
      <span class="mention-meta">${esc(item.description || (item.kind === 'command' ? '内置指令' : '快捷配方'))}</span>
    </button>
  `).join('');
  popup.classList.add('show');
  const activeItem = popup.querySelector?.('.mention-item.active') || popup.children?.[st.activeIndex];
  if (activeItem) {
    if (typeof activeItem.scrollIntoView === 'function') {
      activeItem.scrollIntoView({ block: 'nearest' });
    } else if (typeof popup.scrollTop === 'number' && typeof activeItem.offsetTop === 'number') {
      const top = activeItem.offsetTop;
      const bottom = top + (activeItem.offsetHeight || 0);
      if (top < popup.scrollTop) popup.scrollTop = top;
      else if (bottom > popup.scrollTop + (popup.clientHeight || 0)) popup.scrollTop = bottom - (popup.clientHeight || 0);
    }
  }
}

function closeSlashPopup() {
  clearSlashBlurTimer();
  appState.slashState.open = false;
  appState.slashState.items = [];
  appState.slashState.activeIndex = 0;
  renderSlashPopup();
}

function updateSlashPopupFromInput() {
  clearSlashBlurTimer();
  const input = document.getElementById('chatInput');
  if (!input) return;
  const val = String(input.value ?? '');
  const caret = typeof input.selectionStart === 'number' ? input.selectionStart : val.length;
  const before = val.slice(0, caret);
  const match = /^\/([^\s/]*)$/.exec(before);
  if (!match) {
    if (appState.slashState.open) closeSlashPopup();
    return;
  }
  const query = match[1] || '';
  const items = getSlashCandidates(query);
  if (!items.length) {
    closeSlashPopup();
    return;
  }
  closeMentionPopup();
  appState.slashState = {
    open: true,
    start: 0,
    end: caret,
    query,
    items,
    activeIndex: 0
  };
  renderSlashPopup();
}

function applySlashCommand(item) {
  const input = document.getElementById('chatInput');
  if (!input || !item) return;
  const val = String(input.value ?? '');
  const st = appState.slashState;
  const insertText = String(item.insertText ?? item.template ?? `${item.cmd} `);
  if (st.open && st.start >= 0 && st.end >= st.start && st.end <= val.length) {
    const nextVal = val.slice(0, st.start) + insertText + val.slice(st.end);
    const nextCaret = st.start + insertText.length;
    input.value = nextVal;
    if (typeof input.setSelectionRange === 'function') {
      try { input.setSelectionRange(nextCaret, nextCaret); } catch {}
    }
  } else {
    input.value = insertText + val;
  }
  closeSlashPopup();
  saveRoomDraft(appState.activeRoom, input.value);
  autoResizeChatInput();
  renderDraftTargets();
  input.focus();
}

function renderTyping() {
  const bar = document.getElementById('typingBar');
  if (!bar) return;
  const activeStreamRoleIds = new Set(getActiveRoomStreams().map(s => s.roleId));
  const active = [...appState.typing.values()].filter(
    t => t.roomId === appState.activeRoom && !activeStreamRoleIds.has(t.roleId)
  );
  if (!active.length) {
    bar.classList.remove('show');
    bar.textContent = '';
    return;
  }
  bar.textContent = active.map(t => `${t.displayName}（${t.backendLabel}）正在整理回复…`).join(' · ');
  bar.classList.add('show');
}

function renderStreamingBubblesHtml() {
  const activeStreams = getActiveRoomStreams();
  if (!activeStreams.length) return '';
  const nowMs = Date.now();
  return activeStreams.map(s => {
    const roleMatch = appState.roles.find(r => r.role_id === s.roleId);
    const roleObj = {
      role_id: s.roleId,
      display_name: s.displayName || roleMatch?.display_name || s.roleId,
      accent: s.accent || roleMatch?.accent || 'builder',
      avatarUrl: sanitizeAvatarUrl(s.avatarUrl) || sanitizeAvatarUrl(roleMatch?.avatarUrl) || ''
    };
    const displayName = roleObj.display_name;
    const backendLabel = s.backendLabel || roleMatch?.activeBackendLabel || '';
    const isOutputting = s.phase === 'streaming' || Boolean(s.text);
    const phaseLabel = isOutputting ? '正在输出…' : '思考中…';
    const elapsedSec = Math.max(0, Math.floor((nowMs - (s.startedAtMs || nowMs)) / 1000));
    const previewHtml = s.text
      ? formatEscapedPlainMessage(esc(s.text))
      : '<span class="stream-placeholder">正在思考并整理思路…</span>';

    return `
      <div class="msg-row agent streaming-row" data-stream-id="${esc(s.streamId)}">
        ${renderAvatarHtml(roleObj)}
        <div class="msg-body">
          <div class="msg-meta">
            <span class="msg-name">${esc(displayName)}</span>
            ${backendLabel ? `<span class="meta-sep" aria-hidden="true">·</span><span class="msg-meta-note">${esc(backendLabel)}</span>` : ''}
            <span class="meta-sep" aria-hidden="true">·</span>
            <span class="stream-status-pill"><span class="stream-pulse-dot" aria-hidden="true"></span>${esc(phaseLabel)}</span>
            <span class="stream-elapsed">${elapsedSec}s</span>
            <button type="button" class="btn btn-danger btn-xs stream-stop-btn" data-action="pause-all">停止</button>
          </div>
          <div class="bubble streaming-bubble">${previewHtml}<span class="stream-cursor" aria-hidden="true"></span></div>
        </div>
      </div>
    `;
  }).join('');
}

function renderFailedSendsHtml() {
  const items = appState.failedSends.filter(f => f && f.roomId === appState.activeRoom);
  if (!items.length) return '';
  return items.map(item => {
    const textHtml = item.content ? `<div>${formatEscapedPlainMessage(esc(item.content))}</div>` : '';
    const attsHtml = renderMessageAttachmentsHtml(item.attachments || []);
    const docsHtml = renderMessageDocAttachmentsHtml(item.docAttachments || []);
    const shortErr = String(item.error || '网络异常').replace(/\s+/g, ' ').trim();
    return `
      <div class="msg-row me failed-send-row" data-failed-id="${esc(item.id)}">
        ${renderAvatarHtml('me')}
        <div class="msg-body">
          <div class="msg-meta">
            <span class="msg-time">${fmtTime(item.createdAt)}</span>
            <span class="meta-sep" aria-hidden="true">·</span>
            <span class="msg-name">我</span>
          </div>
          <div class="bubble failed-bubble">${textHtml}${attsHtml}${docsHtml}</div>
          <div class="failed-error-line" role="status">未发送：${esc(shortErr)}</div>
          <div class="msg-tools failed-tools">
            <button type="button" class="btn btn-primary btn-xs" ${item.retrying ? 'disabled' : ''} data-action="retry-failed-send" data-failed-id="${esc(item.id)}">${item.retrying ? '重发中…' : '重发'}</button>
            <button type="button" class="btn btn-xs" ${item.retrying ? 'disabled' : ''} data-action="restore-failed-send" data-failed-id="${esc(item.id)}">编辑草稿</button>
            <button type="button" class="tiny-link" data-action="dismiss-failed-send" data-failed-id="${esc(item.id)}">丢弃</button>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

function renderChat({ preserveScroll = false, keepAnchor = null } = {}) {
  const room = getActiveRoomObj();
  if (room) {
    const titleEl = document.getElementById('roomTitle');
    const subEl = document.getElementById('roomSub');
    if (titleEl) titleEl.textContent = room.title;
    if (subEl) subEl.textContent = room.description || '私有直连 · 随时点名商量';
  }
  renderReplyModeBar();

  const msgs = appState.messagesByRoom[appState.activeRoom] || [];
  const box = document.getElementById('messages');
  if (!box) return;
  const scrollEl = getChatScrollEl() || box;
  const prevScrollTop = scrollEl.scrollTop;
  const wasNearBottom = !preserveScroll || (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 120);

  const hasMore = Boolean(appState.hasMoreByRoom[appState.activeRoom]);
  const loadingOlder = Boolean(appState.loadingOlderByRoom[appState.activeRoom]);
  const loadOlderHtml = hasMore
    ? `<div class="load-older-wrap"><button type="button" class="btn load-older-btn" data-action="load-older"${loadingOlder ? ' disabled' : ''}>${loadingOlder ? '正在加载更早消息…' : '加载更早消息'}</button></div>`
    : '';

  const messagesHtml = msgs.map(m => {
    const seqNum = Number(m.seq) || 0;
    const hlClass = appState.highlightSeq !== null && appState.highlightSeq === seqNum ? ' msg-highlight' : '';
    const rowAttrs = `id="msgSeq_${seqNum}" data-msg-seq="${seqNum}"`;

    if (m.sender_kind === 'action_card') {
      const meta = m.meta || {};
      const actionId = meta.actionId || '';
      const pendingMatch = appState.pendingActions.find(a => a.action_id === actionId);
      const epoch = meta.epoch ?? pendingMatch?.expected_epoch ?? null;
      const targetLabel = meta.targetLabel || pendingMatch?.payload?.targetLabel || pendingMatch?.payload?.targetBackend || '';
      const isSuperseded = appState.supersededActions.has(actionId);
      const status = isSuperseded ? 'superseded' : (meta.status || 'pending');
      const inFlight = appState.inFlightActions.has(actionId);

      let buttons = '';
      if (status === 'pending') {
        const hasEpoch = epoch !== null && epoch !== undefined && epoch !== '' && Number.isFinite(Number(epoch));
        const epochAttr = hasEpoch ? ` data-epoch="${esc(Number(epoch))}"` : '';
        buttons = `<div class="action-btns">
          <button type="button" class="btn btn-primary" ${inFlight ? 'disabled' : ''} data-action="resolve-action" data-action-id="${esc(actionId)}" data-decision="approve"${epochAttr}>${inFlight ? '处理中…' : esc(meta.approveLabel || '确认')}</button>
          <button type="button" class="btn" ${inFlight ? 'disabled' : ''} data-action="resolve-action" data-action-id="${esc(actionId)}" data-decision="deny"${epochAttr}>${esc(meta.denyLabel || '取消')}</button>
        </div>`;
      } else if (status === 'approved') {
        buttons = `<div class="action-done">✓ 已确认执行</div>`;
      } else if (status === 'superseded') {
        buttons = `<div class="action-done stale">已失效 / 已由新状态接管</div>`;
      } else {
        buttons = `<div class="action-done stale">已取消 / 作废</div>`;
      }

      const epochBadge = epoch !== null && epoch !== undefined ? `<span class="badge">Epoch #${esc(epoch)}</span>` : '';
      const targetBadge = targetLabel ? `<span class="badge">切换至 ${esc(targetLabel)}</span>` : '';

      return `
        <div class="msg-row system-row${hlClass}" ${rowAttrs}>
          <div class="action-card" style="width:100%;">
            <div class="action-head">
              <div class="action-title">${esc(m.sender_name)} · ${fmtTime(m.created_at)}</div>
              <div class="action-badges">${epochBadge}${targetBadge}</div>
            </div>
            <div class="action-text">${esc(m.content)}</div>
            ${buttons}
          </div>
        </div>
      `;
    }

    if (m.sender_kind === 'system' || m.sender_kind === 'routine') {
      const meta = getMessageMeta(m);
      const sysArtifactsHtml = renderMessageArtifactsHtml(getMessageArtifacts(m), seqNum);
      const isTruncated = Boolean(
        m.contentTruncated ||
        m.hasFullContent ||
        meta?.contentTruncated ||
        (Number(m.fullRedactedLength || meta?.fullLength || 0) > String(m.content || '').length)
      );
      const fullBusy = appState.inFlightFullMsgs.has(seqNum);
      const sysToolsHtml = seqNum > 0 && isTruncated && !m._fullLoaded
        ? `<div class="msg-tools"><button type="button" class="tiny-link" ${fullBusy ? 'disabled' : ''} data-action="expand-full-message" data-seq="${seqNum}">${fullBusy ? '加载中…' : '展开全文'}</button><button type="button" class="tiny-link" data-action="download-message-md" data-seq="${seqNum}">下载 .md</button></div>`
        : '';
      const isVisionNotice = m.sender_name === '识图能力提示';
      return `
        <div class="msg-row system-row${hlClass}" ${rowAttrs}>
          <div class="system-pill${isVisionNotice ? ' vision-notice' : ''}" style="width:100%;">
            <div class="system-pill-head">
              <strong style="color:inherit;">${esc(m.sender_name)}</strong>
              <span class="meta-sep" aria-hidden="true">·</span>
              <span class="msg-time">${fmtTime(m.created_at)}</span>
            </div>
            <div class="system-pill-body">${formatEscapedPlainMessage(esc(m.content))}</div>
            ${sysArtifactsHtml}
            ${sysToolsHtml}
          </div>
        </div>
      `;
    }

    const meta = getMessageMeta(m);
    const atts = getMessageAttachments(m);
    const attsHtml = renderMessageAttachmentsHtml(atts, seqNum);
    const docAtts = getMessageDocAttachments(m);
    const docAttsHtml = renderMessageDocAttachmentsHtml(docAtts);
    const artifactsHtml = renderMessageArtifactsHtml(getMessageArtifacts(m), seqNum);
    const timeStr = fmtTime(m.created_at);
    const isTruncated = Boolean(
      m.contentTruncated ||
      m.hasFullContent ||
      meta?.contentTruncated ||
      (Number(m.fullRedactedLength || meta?.fullLength || 0) > String(m.content || '').length)
    );
    const fullBusy = appState.inFlightFullMsgs.has(seqNum);
    const expandBtnHtml = seqNum > 0 && isTruncated && !m._fullLoaded
      ? `<button type="button" class="tiny-link" ${fullBusy ? 'disabled' : ''} data-action="expand-full-message" data-seq="${seqNum}">${fullBusy ? '加载中…' : '展开全文'}</button>`
      : '';

    if (m.sender_kind === 'human') {
      const textHtml = m.content ? `<div>${formatEscapedPlainMessage(esc(m.content))}</div>` : '';
      const truncCount = Number(meta?.mentionTruncatedCount || 0);
      const truncHtml = truncCount > 0
        ? `<div class="mention-trunc-note">单次点名最多派发前 2 位成员，其余 ${truncCount} 位未触发</div>`
        : '';
      const humanDownloadHtml = seqNum > 0 && (isTruncated || String(m.content || '').length >= 400)
        ? `<button type="button" class="tiny-link" data-action="download-message-md" data-seq="${seqNum}">下载 .md</button>`
        : '';
      return `
        <div class="msg-row me${hlClass}" ${rowAttrs}>
          ${renderAvatarHtml('me')}
          <div class="msg-body">
            <div class="msg-meta">${timeStr ? `<span class="msg-time">${timeStr}</span><span class="meta-sep" aria-hidden="true">·</span>` : ''}<span class="msg-name">我</span></div>
            <div class="bubble">${textHtml}${attsHtml}${docAttsHtml}${artifactsHtml}${truncHtml}</div>
            <div class="msg-tools">
              <button type="button" class="tiny-link" data-action="copy-message" data-seq="${seqNum}">复制</button>
              <button type="button" class="tiny-link" data-action="quote-message" data-seq="${seqNum}">引用</button>
              ${expandBtnHtml}
              ${humanDownloadHtml}
            </div>
          </div>
        </div>
      `;
    }

    const role = appState.roles.find(r => r.role_id === m.role_id) || {
      role_id: m.role_id,
      display_name: m.sender_name,
      accent: 'builder'
    };
    const modelNote = m.actual_model && m.actual_model !== m.requested_model
      ? `实跑:${m.actual_model}`
      : '';
    const agentTextHtml = m.content ? formatEscapedPlainMessage(esc(m.content)) : '';
    const debateStage = meta?.debateCard?.stage === 'proposal'
      ? 'proposal'
      : (meta?.debateCard?.stage === 'critique' ? 'critique' : '');
    const debateBubbleCls = debateStage ? ` debate-bubble debate-${debateStage}` : '';
    const debateHeadHtml = renderDebateCardHeadHtml(meta);
    const citationsHtml = renderMessageCitationsHtml(meta);
    const handoffBusy = appState.inFlightHandoffs.has(seqNum);
    const moreMenuItems = [
      seqNum > 0 ? `<button type="button" class="more-menu-item" role="menuitem" data-action="download-message-md" data-seq="${seqNum}">下载 .md</button>` : '',
      !appState.isGuest ? `<button type="button" class="more-menu-item" role="menuitem" data-action="remember-snippet" data-seq="${Number(m.seq) || 0}">记入共同记忆</button>` : '',
      !appState.isGuest ? `<button type="button" class="more-menu-item" role="menuitem" data-action="handoff-controller" data-seq="${seqNum}"${handoffBusy ? ' disabled' : ''}>${handoffBusy ? '转交中…' : '转交主控'}</button>` : ''
    ].filter(Boolean).join('');
    const moreMenuOpen = appState.openMsgMoreSeq === seqNum;
    const moreMenuHtml = moreMenuItems
      ? `<span class="msg-more-wrap">
          <button id="msgMoreBtn_${seqNum}" type="button" class="tiny-link msg-more-btn" data-action="toggle-msg-more" data-seq="${seqNum}" aria-haspopup="menu" aria-expanded="${moreMenuOpen ? 'true' : 'false'}" aria-label="更多操作">更多</button>
          <div id="msgMoreMenu_${seqNum}" class="msg-more-menu${moreMenuOpen ? '' : ' hidden'}" role="menu"${moreMenuOpen ? '' : ' hidden'}>${moreMenuItems}</div>
        </span>`
      : '';
    return `
      <div class="msg-row agent${hlClass}" ${rowAttrs}>
        ${renderAvatarHtml(role)}
        <div class="msg-body">
          <div class="msg-meta">
            <span class="msg-name">${esc(m.sender_name)}</span>
            ${m.sender_badge ? `<span class="meta-sep" aria-hidden="true">·</span><span class="msg-meta-note">${esc(m.sender_badge)}</span>` : ''}
            ${modelNote ? `<span class="meta-sep" aria-hidden="true">·</span><span class="msg-meta-note">${esc(modelNote)}</span>` : ''}
            ${timeStr ? `<span class="meta-sep" aria-hidden="true">·</span><span class="msg-time">${timeStr}</span>` : ''}
          </div>
          <div class="bubble${debateBubbleCls}">${debateHeadHtml}${agentTextHtml}${attsHtml}${docAttsHtml}${artifactsHtml}${citationsHtml}</div>
          <div class="msg-tools">
            <button type="button" class="tiny-link" data-action="copy-message" data-seq="${seqNum}">复制</button>
            <button type="button" class="tiny-link" data-action="quote-message" data-seq="${seqNum}">引用</button>
            ${expandBtnHtml}
            ${moreMenuHtml}
          </div>
        </div>
      </div>
    `;
  }).join('');

  const guestIntroHtml = appState.isGuest
    ? `<div class="msg-row system-row">
        <div class="system-pill guest-sandbox-banner" style="width:100%;">
          <div class="system-pill-head"><strong>${esc(room?.title || '隔离访客沙箱（模式一）')}</strong></div>
          <div class="system-pill-body">${esc(room?.description || '强隔离沙箱模式：零主人知识库、零本地工具访问。如需协助排查配置，可打开只读诊断与配置包模板。')}</div>
          <div class="msg-tools">
            <button type="button" class="btn btn-xs btn-primary" data-action="open-guest-diag">打开只读诊断/配置包</button>
          </div>
        </div>
      </div>`
    : '';

  const failedHtml = renderFailedSendsHtml();
  const activeStreams = [...appState.streams.values()].filter(s => s && s.roomId === appState.activeRoom);
  const isLoadedEmptyRoom = Boolean(
    appState.activeRoom &&
    appState.loadedRooms?.has?.(appState.activeRoom) &&
    !appState.loadingRoomById?.[appState.activeRoom] &&
    !appState.roomLoadErrorByRoom?.[appState.activeRoom] &&
    msgs.length === 0 &&
    !failedHtml &&
    activeStreams.length === 0
  );
  const emptyRoomHtml = isLoadedEmptyRoom
    ? '<div class="room-empty-state" role="status">这个群还没有消息。</div>'
    : '';

  const dedicatedPreview = getDedicatedStreamPreviewEl();
  box.innerHTML = guestIntroHtml + loadOlderHtml + messagesHtml + emptyRoomHtml + (dedicatedPreview ? '' : renderStreamingBubblesHtml()) + failedHtml;

  if (dedicatedPreview) {
    renderStreamingPreviews();
  }
  if (keepAnchor) {
    const delta = Math.max(0, (scrollEl.scrollHeight || 0) - keepAnchor.prevHeight);
    scrollEl.scrollTop = keepAnchor.prevTop + delta;
    appState.chatPinnedNearBottom = false;
  } else if (wasNearBottom) {
    scrollEl.scrollTop = scrollEl.scrollHeight;
    appState.chatPinnedNearBottom = true;
  } else {
    scrollEl.scrollTop = prevScrollTop;
    appState.chatPinnedNearBottom = (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight) <= 64;
  }
  pruneStaleCodeCopyEntries();
  renderTyping();
}

function openMobileSidebar() {
  closeMentionPopup();
  closeSlashPopup();
  closeTopbarMoreMenu({ restoreFocus: false });
  closeMsgMoreMenu({ restoreFocus: false });
  sidebarReturnFocusEl = typeof document !== 'undefined' ? document.activeElement : null;
  const sb = document.getElementById('sidebar');
  const bd = document.getElementById('sidebarBackdrop');
  sb?.classList.add('mobile-open');
  bd?.classList.add('open');
  focusFirstInContainer(sb, document.getElementById('closeSidebarBtn'));
}

function closeMobileSidebar({ restoreFocus = false } = {}) {
  const sb = document.getElementById('sidebar');
  const wasOpen = Boolean(sb?.classList?.contains?.('mobile-open'));
  sb?.classList.remove('mobile-open');
  document.getElementById('sidebarBackdrop')?.classList.remove('open');
  if (restoreFocus && wasOpen) {
    const ret = sidebarReturnFocusEl;
    sidebarReturnFocusEl = null;
    restoreSavedFocus(ret, 'menuBtn');
  } else if (!restoreFocus) {
    sidebarReturnFocusEl = null;
  }
}

function renderQuoteBar() {
  renderDraftTargets();
  const bar = document.getElementById('quoteBar');
  const senderEl = document.getElementById('quoteSender');
  const snippetEl = document.getElementById('quoteSnippet');
  if (!bar) return;
  if (!appState.quote) {
    bar.classList.remove('show');
    if (senderEl) senderEl.textContent = '';
    if (snippetEl) snippetEl.textContent = '';
    return;
  }
  if (senderEl) senderEl.textContent = `引用「${appState.quote.senderName}」：`;
  if (snippetEl) snippetEl.textContent = appState.quote.snippet;
  bar.classList.add('show');
}

function clearQuote() {
  appState.quote = null;
  renderQuoteBar();
}

function findMessageBySeq(seq) {
  const num = Number(seq);
  if (!Number.isFinite(num) || num <= 0) return null;
  const loaded = (appState.messagesByRoom[appState.activeRoom] || []).find(m => Number(m.seq) === num);
  if (loaded) return loaded;
  return (appState.roomSearch.results || []).find(m => Number(m.seq) === num) || null;
}

function setQuoteBySeq(seq) {
  const target = findMessageBySeq(seq);
  if (!target) return;
  const senderName = target.sender_kind === 'human' ? '我' : (target.sender_name || 'AI');
  const collapsed = String(target.content ?? '').replace(/\s+/g, ' ').trim();
  const snippet = collapsed
    ? (collapsed.length > 90 ? `${collapsed.slice(0, 90)}…` : collapsed)
    : '[图片消息]';
  appState.quote = { seq: Number(target.seq) || 0, senderName, snippet };
  renderQuoteBar();
  document.getElementById('chatInput')?.focus?.();
}

async function copyTextToClipboard(text, okMsg = '已复制到剪贴板') {
  const str = String(text ?? '');
  if (!str) {
    showToast('暂无文字可复制', 'warn', 2200);
    return false;
  }
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(str);
      showToast(okMsg, 'ok', 2000);
      return true;
    }
  } catch {}
  try {
    const helper = document.getElementById('clipboardHelper');
    if (helper && typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      helper.value = str;
      helper.select?.();
      const copied = document.execCommand('copy');
      helper.value = '';
      if (copied) {
        showToast(okMsg, 'ok', 2000);
        return true;
      }
    }
  } catch {}
  showToast('当前环境不支持一键复制，请长按气泡文字复制', 'warn', 2800);
  return false;
}

async function copyCodeBlock(codeId) {
  if (!codeId || !codeCopyStore.has(codeId)) {
    showToast('代码块内容已失效', 'warn', 2000);
    return false;
  }
  return copyTextToClipboard(codeCopyStore.get(codeId), '已复制代码到剪贴板');
}

async function copyMessageContent(seq) {
  const target = findMessageBySeq(seq);
  if (!target) return false;
  const text = String(target.content ?? '');
  if (!text) {
    showToast('该消息暂无文字可复制', 'warn', 2200);
    return false;
  }
  return copyTextToClipboard(text, '已复制到剪贴板');
}

async function expandFullMessage(seq) {
  const num = Number(seq);
  if (!Number.isFinite(num) || num <= 0 || appState.inFlightFullMsgs.has(num)) return false;
  const target = findMessageBySeq(num);
  if (!target) return false;
  appState.inFlightFullMsgs.add(num);
  renderChat({ preserveScroll: true });
  try {
    const res = await api(`/api/messages/${encodeURIComponent(String(num))}/full`, { timeoutMs: 20_000 });
    if (!res?.ok) {
      showToast(`加载全文失败：${res?.error || '请求未成功'}`, 'error');
      return false;
    }
    target.content = String(res.content ?? res.message?.content ?? target.content ?? '');
    target._fullLoaded = true;
    target.contentTruncated = Boolean(res.contentTruncated ?? res.truncated);
    target.hasFullContent = Boolean(res.contentTruncated ?? res.truncated);
    return true;
  } catch (err) {
    if (err?.message !== 'Unauthorized') {
      showToast(`加载全文失败：${err.message || '网络异常'}`, 'error');
    }
    return false;
  } finally {
    appState.inFlightFullMsgs.delete(num);
    renderChat({ preserveScroll: true });
  }
}

async function downloadMessageMarkdown(seq) {
  const num = Number(seq);
  if (!Number.isFinite(num) || num <= 0) return false;
  const target = findMessageBySeq(num);
  if (!target) return false;
  const meta = getMessageMeta(target);
  const isTruncated = Boolean(
    target.contentTruncated ||
    target.hasFullContent ||
    meta?.contentTruncated ||
    (Number(target.fullRedactedLength || meta?.fullLength || 0) > String(target.content || '').length)
  );
  if (isTruncated && !target._fullLoaded && !(await expandFullMessage(num))) {
    return false;
  }
  const text = String(target.content ?? '');
  if (!text) {
    showToast('该消息暂无内容可导出', 'warn', 2200);
    return false;
  }
  const senderLabel = String(target.sender_kind === 'human' ? 'me' : (target.sender_name || 'agent'))
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .slice(0, 24) || 'msg';
  const filename = `msg-${num}-${senderLabel}.md`;
  if (
    postNativeMediaAction('download', {
      url: `/api/messages/${encodeURIComponent(String(num))}/full?download=1&format=md`,
      name: filename,
      mime: 'text/markdown',
      kind: 'doc'
    })
  ) {
    showToast(`正在导出 ${filename}`, 'ok', 2200);
    return true;
  }
  const createEl = typeof document === 'object' && document && typeof document.createElement === 'function'
    ? document.createElement.bind(document)
    : null;
  if (
    typeof Blob === 'function' &&
    typeof URL === 'function' &&
    typeof URL.createObjectURL === 'function' &&
    createEl &&
    document.body &&
    typeof document.body.appendChild === 'function'
  ) {
    try {
      const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const a = createEl('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click?.();
      a.remove?.();
      if (typeof URL.revokeObjectURL === 'function' && typeof setTimeout === 'function') {
        setTimeout(() => {
          try { URL.revokeObjectURL(blobUrl); } catch {}
        }, 1000);
      }
      showToast(`已导出 ${filename}`, 'ok', 2200);
      return true;
    } catch {}
  }
  return copyTextToClipboard(text, '当前环境不支持直接下载，已复制 Markdown 内容');
}

async function loadOlderMessages() {
  const roomId = appState.activeRoom;
  if (!roomId || appState.loadingOlderByRoom[roomId]) return;
  const list = appState.messagesByRoom[roomId] || [];
  let minSeq = Infinity;
  for (const m of list) {
    const s = Number(m?.seq);
    if (Number.isFinite(s) && s > 0 && s < minSeq) minSeq = s;
  }
  if (!Number.isFinite(minSeq) || minSeq <= 1) {
    appState.hasMoreByRoom[roomId] = false;
    renderChat({ preserveScroll: true });
    return;
  }

  const box = getChatScrollEl() || document.getElementById('messages');
  const prevHeight = box ? Number(box.scrollHeight || 0) : 0;
  const prevTop = box ? Number(box.scrollTop || 0) : 0;

  appState.loadingOlderByRoom[roomId] = true;
  renderChat({ preserveScroll: true });

  let renderedOnSuccess = false;
  try {
    const res = await api(
      `/api/rooms/${encodeURIComponent(roomId)}/messages?beforeSeq=${encodeURIComponent(String(minSeq))}&limit=60`,
      { timeoutMs: 20_000 }
    );
    if (!res?.ok) {
      showToast(`加载历史消息失败：${res?.error || '请求未成功'}`, 'error');
      return;
    }
    const older = Array.isArray(res.messages) ? res.messages : [];
    if (!appState.messagesByRoom[roomId]) appState.messagesByRoom[roomId] = [];
    const targetList = appState.messagesByRoom[roomId];
    for (const msg of older) {
      if (!msg) continue;
      if (!targetList.some(x => x.seq === msg.seq)) {
        targetList.push(msg);
      }
    }
    targetList.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    appState.hasMoreByRoom[roomId] = typeof res.hasMore === 'boolean' ? res.hasMore : older.length >= 60;
    appState.loadingOlderByRoom[roomId] = false;
    if (roomId === appState.activeRoom) {
      renderChat({ preserveScroll: true, keepAnchor: { prevHeight, prevTop } });
      renderedOnSuccess = true;
    }
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      showToast(`加载历史消息失败：${err.message}`, 'error');
    }
  } finally {
    appState.loadingOlderByRoom[roomId] = false;
    if (!renderedOnSuccess && roomId === appState.activeRoom) {
      renderChat({ preserveScroll: true });
    }
  }
}

function renderRoomSearchBar() {
  const bar = document.getElementById('roomSearchBar');
  const resultsEl = document.getElementById('roomSearchResults');
  if (!bar) return;
  const st = appState.roomSearch;
  if (!st.open) {
    bar.classList.remove('show');
    if (resultsEl) resultsEl.innerHTML = '';
    return;
  }
  bar.classList.add('show');
  if (!resultsEl) return;
  if (st.loading) {
    resultsEl.innerHTML = '<div class="room-search-empty">正在搜索本群记录…</div>';
    return;
  }
  if (st.error) {
    resultsEl.innerHTML = `<div class="room-search-empty" style="color:var(--danger);">搜索失败：${esc(st.error)}</div>`;
    return;
  }
  if (st.detailSeq !== null) {
    const detail = (st.results || []).find(m => Number(m.seq) === Number(st.detailSeq));
    if (detail) {
      const sender = detail.sender_kind === 'human' ? '我' : (detail.sender_name || 'AI');
      resultsEl.innerHTML = `
        <div class="room-search-detail">
          <div class="room-search-meta">
            <strong>${esc(sender)} · #${Number(detail.seq) || 0}</strong>
            <span>${fmtDateTime(detail.created_at) || fmtTime(detail.created_at)}</span>
          </div>
          <div class="room-search-snippet">${formatEscapedPlainMessage(esc(detail.content || ''))}</div>
          <div class="msg-tools">
            <button type="button" class="btn btn-xs" data-action="back-search-results">返回列表</button>
            <button type="button" class="btn btn-xs" data-action="copy-search-result" data-seq="${Number(detail.seq) || 0}">复制</button>
            <button type="button" class="btn btn-xs" data-action="quote-search-result" data-seq="${Number(detail.seq) || 0}">引用</button>
          </div>
        </div>
      `;
      return;
    }
  }
  if (!st.query) {
    resultsEl.innerHTML = '';
    return;
  }
  if (!st.results.length) {
    resultsEl.innerHTML = `<div class="room-search-empty">未在本群找到包含「${esc(st.query)}」的消息。</div>`;
    return;
  }
  resultsEl.innerHTML = st.results.map(m => {
    const sender = m.sender_kind === 'human' ? '我' : (m.sender_name || 'AI');
    const raw = String(m.content ?? '').replace(/\s+/g, ' ').trim();
    const snippet = raw.length > 140 ? `${raw.slice(0, 140)}…` : raw;
    return `
      <button type="button" class="room-search-item" data-action="jump-search-result" data-seq="${Number(m.seq) || 0}">
        <div class="room-search-meta">
          <span><strong>${esc(sender)}</strong> · #${Number(m.seq) || 0}</span>
          <span>${fmtDateTime(m.created_at) || fmtTime(m.created_at)} · 定位 ›</span>
        </div>
        <div class="room-search-snippet">${esc(snippet || '[空内容]')}</div>
      </button>
    `;
  }).join('');
}

function toggleRoomSearch(forceOpen = null) {
  const next = typeof forceOpen === 'boolean' ? forceOpen : !appState.roomSearch.open;
  if (next && !appState.roomSearch.open) {
    roomSearchReturnFocusEl = typeof document !== 'undefined' ? document.activeElement : null;
  }
  appState.roomSearch.open = next;
  appState.roomSearch.detailSeq = null;
  if (!next) {
    appState.roomSearch = { ...appState.roomSearch, error: '', loading: false };
  }
  renderRoomSearchBar();
  if (next) {
    document.getElementById('roomSearchInput')?.focus?.();
  } else {
    const ret = roomSearchReturnFocusEl;
    roomSearchReturnFocusEl = null;
    restoreSavedFocus(ret, 'roomSearchToggleBtn');
  }
}

function closeRoomSearch({ restoreFocus = false } = {}) {
  const wasOpen = Boolean(appState.roomSearch.open);
  appState.roomSearch = {
    open: false,
    query: '',
    loading: false,
    error: '',
    results: [],
    detailSeq: null
  };
  const inputEl = document.getElementById('roomSearchInput');
  if (inputEl) inputEl.value = '';
  renderRoomSearchBar();
  if (restoreFocus && wasOpen) {
    const ret = roomSearchReturnFocusEl;
    roomSearchReturnFocusEl = null;
    restoreSavedFocus(ret, 'roomSearchToggleBtn');
  } else if (!restoreFocus) {
    roomSearchReturnFocusEl = null;
  }
}

async function runRoomSearch() {
  const inputEl = document.getElementById('roomSearchInput');
  const q = String(inputEl?.value ?? '').trim();
  const roomId = appState.activeRoom;
  const search = appState.roomSearch = {
    ...appState.roomSearch, query: q, detailSeq: null, error: '', loading: Boolean(q)
  };
  const isCurrent = () => appState.activeRoom === roomId && appState.roomSearch === search;
  if (!q) {
    search.results = [];
    renderRoomSearchBar();
    return;
  }
  renderRoomSearchBar();
  try {
    const res = await api(
      `/api/rooms/${encodeURIComponent(roomId)}/messages?q=${encodeURIComponent(q)}&limit=50`,
      { timeoutMs: 20_000 }
    );
    if (!isCurrent()) return;
    if (!res?.ok) {
      search.error = res?.error || '请求未成功';
      search.results = [];
    } else {
      search.results = Array.isArray(res.messages) ? res.messages : [];
    }
  } catch (err) {
    if (!isCurrent()) return;
    if (err.message !== 'Unauthorized') {
      search.error = err.message || '搜索失败';
    }
    search.results = [];
  } finally {
    if (isCurrent()) {
      search.loading = false;
      renderRoomSearchBar();
    }
  }
}

function jumpToSearchResult(seq) {
  const num = Number(seq);
  if (!Number.isFinite(num) || num <= 0) return;
  const loaded = (appState.messagesByRoom[appState.activeRoom] || []).some(m => Number(m.seq) === num);
  if (loaded) {
    closeRoomSearch();
    appState.highlightSeq = num;
    renderChat({ preserveScroll: true });
    document.getElementById(`msgSeq_${num}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    if (highlightTimer) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      if (appState.highlightSeq === num) {
        appState.highlightSeq = null;
        renderChat({ preserveScroll: true });
      }
    }, 3000);
  } else {
    appState.roomSearch.detailSeq = num;
    renderRoomSearchBar();
  }
}

async function loadRoomMessagesIfNeeded(roomId) {
  if (!roomId || appState.loadedRooms?.has?.(roomId) || appState.loadingRoomById?.[roomId]) return;
  appState.loadingRoomById[roomId] = true;
  delete appState.roomLoadErrorByRoom[roomId];
  try {
    const res = await api(
      `/api/rooms/${encodeURIComponent(roomId)}/messages?limit=120`,
      { timeoutMs: 20_000 }
    );
    if (!res?.ok || !Array.isArray(res.messages)) {
      appState.roomLoadErrorByRoom[roomId] = true;
      return;
    }
    appState.messagesByRoom[roomId] = res.messages;
    appState.loadedRooms.add(roomId);
    delete appState.roomLoadErrorByRoom[roomId];
    if (typeof res.hasMore === 'boolean') {
      appState.hasMoreByRoom[roomId] = res.hasMore;
    }
  } catch {
    appState.roomLoadErrorByRoom[roomId] = true;
  } finally {
    appState.loadingRoomById[roomId] = false;
    if (roomId === appState.activeRoom) {
      renderChat({ preserveScroll: false });
    }
  }
}

function roomComposer(roomId) {
  if (roomId === appState.activeRoom) return appState;
  if (!appState.inactiveComposers.has(roomId)) {
    appState.inactiveComposers.set(roomId, {
      uploadedImages: [], uploadedDocs: [], uploadingCount: 0, uploadingDocCount: 0,
      quote: null, pendingRetryClientMsgId: null, pendingRetryRoomId: null
    });
  }
  return appState.inactiveComposers.get(roomId);
}

function switchComposerRoom(roomId) {
  const prevRoomId = appState.activeRoom;
  if (prevRoomId === roomId) return;
  const input = document.getElementById('chatInput');
  if (input && (initialDraftRestored || input.value)) saveRoomDraft(prevRoomId, input.value);
  const next = roomComposer(roomId);
  const previous = {};
  for (const key of Object.keys(next)) previous[key] = appState[key];
  appState.inactiveComposers.set(prevRoomId, previous);
  appState.inactiveComposers.delete(roomId);
  appState.activeRoom = roomId;
  Object.assign(appState, next);
  if (input) {
    input.value = loadRoomDraft(roomId);
    autoResizeChatInput();
  }
  renderQuoteBar();
  renderAttachBar();
}

function selectRoom(roomId) {
  switchComposerRoom(roomId);
  appState.unreadByRoom[roomId] = 0;
  closeRoomSearch();
  closeMentionPopup();
  closeSlashPopup();
  closeMobileSidebar();
  renderSidebar();
  renderQuickChips();
  renderReplyModeBar();
  renderChat({ preserveScroll: false });
  renderDraftTargets();
  if (!appState.loadedRooms?.has?.(roomId)) {
    void loadRoomMessagesIfNeeded(roomId);
  }
}

function mentionLimitReached(roles) {
  const limit = directMentionLimit();
  if (roles.length < limit) return false;
  showToast(`一次最多点名 ${limit} 位成员，请先移除一位。`, 'warn');
  return true;
}

function editMemberRange(input, start, end, replacement) {
  const adjust = pos => pos < start ? pos : start + replacement.length + Math.max(0, pos - end);
  const from = adjust(input.selectionStart ?? input.value.length);
  const to = adjust(input.selectionEnd ?? input.value.length);
  input.value = input.value.slice(0, start) + replacement + input.value.slice(end);
  input.setSelectionRange?.(from, to);
}

function insertTag(tag, roleId) {
  const input = document.getElementById('chatInput');
  if (!input) return;
  closeMentionPopup();
  closeSlashPopup();
  if (roleId) {
    const text = input.value;
    const headerLength = text.match(QUOTE_HEADER_RE)?.[0].length || 0;
    const body = text.slice(headerLength);
    if (isCommandDraft(text) || (directMentionLimit() > 1 && DEBATE_MENTION_RE.test(body))) {
      showToast('当前草稿使用指令或全员商量。请先移除指令，再单独点名。', 'warn');
      return;
    }
    const mentions = findDraftMentions(text);
    const roles = distinctMentionRoles(mentions);
    if (roles.slice(0, directMentionLimit()).some(r => r.role_id === roleId)) {
      for (const m of mentions.filter(m => m.role.role_id === roleId).reverse()) {
        const after = input.value[m.end] === ' ';
        const before = !after && input.value[m.start - 1] === ' ';
        editMemberRange(input, before ? m.start - 1 : m.start, after ? m.end + 1 : m.end, '');
      }
    } else {
      if (mentionLimitReached(roles)) return;
      const last = mentions.at(-1);
      if (last) {
        editMemberRange(input, last.end, last.end, ' ' + (last.end === text.length ? tag : tag.trimEnd()));
      } else {
        const separator = headerLength && !text.slice(0, headerLength).endsWith('\n') ? '\n\n' : '';
        editMemberRange(input, headerLength, headerLength, separator + tag);
      }
    }
  } else {
    input.value = tag + input.value;
  }
  saveRoomDraft(appState.activeRoom, input.value);
  autoResizeChatInput();
  renderDraftTargets();
  if (!roleId) input.focus();
}

function recordFailedSend({ roomId, content, rawText, quote, attachments, docAttachments, clientMsgId, seqAtSend, error }) {
  const id = `fail_${Date.now()}_${++failedSendSeq}`;
  appState.failedSends.push({
    id,
    clientMsgId: clientMsgId || generateClientMsgId(),
    seqAtSend: Number(seqAtSend || 0),
    roomId,
    content,
    rawText,
    quote: quote ? { ...quote } : null,
    attachments: Array.isArray(attachments) ? attachments.slice() : [],
    docAttachments: Array.isArray(docAttachments) ? docAttachments.slice() : [],
    error: String(error || '请求未成功'),
    createdAt: new Date().toISOString(),
    retrying: false
  });
  if (roomId === appState.activeRoom) {
    renderChat({ preserveScroll: false });
  }
  return id;
}

function isFailedSendAlreadyDelivered(item) {
  if (!item || !item.roomId) return false;
  const list = appState.messagesByRoom[item.roomId] || [];
  const minSeq = Number(item.seqAtSend || 0);
  const expectedContent = String(item.content ?? '').trim();
  const idsOf = files => (files || []).map(f => f?.id).filter(Boolean).sort();
  const sameIds = (expected, files) => {
    const actual = idsOf(files);
    return expected.length === actual.length && expected.every((id, i) => id === actual[i]);
  };
  const expectedAttIds = idsOf(item.attachments);
  const expectedDocIds = idsOf(item.docAttachments);
  return list.some(m => {
    if (!m || m.sender_kind !== 'human') return false;
    const meta = getMessageMeta(m);
    if (item.clientMsgId && (m.clientMsgId || meta?.clientMsgId)) {
      return m.clientMsgId === item.clientMsgId || meta?.clientMsgId === item.clientMsgId;
    }
    if (Number(m.seq || 0) <= minSeq) return false;
    const msgContent = String(m.content ?? '').trim();
    if (msgContent !== expectedContent) return false;
    return Boolean(expectedContent || expectedAttIds.length || expectedDocIds.length) &&
      sameIds(expectedAttIds, getMessageAttachments(m)) &&
      sameIds(expectedDocIds, getMessageDocAttachments(m));
  });
}

function matchesFailedDraft(item, composer, text) {
  return item && text === item.rawText && !composer.uploadingCount && !composer.uploadingDocCount &&
    JSON.stringify(composer.quote) === JSON.stringify(item.quote) &&
    JSON.stringify(composer.uploadedImages) === JSON.stringify(item.attachments) &&
    JSON.stringify(composer.uploadedDocs) === JSON.stringify(item.docAttachments);
}

function finalizeSettledFailedSend(failedId, item) {
  appState.failedSends = appState.failedSends.filter(f => f.id !== failedId);
  const composer = roomComposer(item.roomId);
  if (composer.pendingRetryClientMsgId !== item.clientMsgId || composer.pendingRetryRoomId !== item.roomId) return;
  composer.pendingRetryClientMsgId = null;
  composer.pendingRetryRoomId = null;
  const input = item.roomId === appState.activeRoom ? document.getElementById('chatInput') : null;
  if (!matchesFailedDraft(item, composer, input ? input.value : loadRoomDraft(item.roomId))) return;
  saveRoomDraft(item.roomId, '');
  composer.uploadedImages = [];
  composer.uploadedDocs = [];
  composer.quote = null;
  if (input) {
    input.value = '';
    autoResizeChatInput();
    renderQuoteBar();
    renderAttachBar();
    renderDraftTargets();
  }
}

async function retryFailedSend(failedId) {
  const item = appState.failedSends.find(f => f.id === failedId);
  if (!item || item.retrying) return;
  item.retrying = true;
  renderChat({ preserveScroll: true });

  try {
    // Read back server state first so an unknown-outcome timeout never double-sends!
    try {
      await pollDeltaSync();
    } catch {}
    if (isFailedSendAlreadyDelivered(item)) {
      finalizeSettledFailedSend(failedId, item);
      showToast('消息已送达，无需重复发送', 'ok', 3200);
      return;
    }

    const seqAtSend = appState.lastSeq;
    const clientMsgId = item.clientMsgId || generateClientMsgId();
    item.clientMsgId = clientMsgId;
    const payload = {
      content: item.content,
      clientMsgId,
      async: true,
      ...(item.attachments?.length > 0 ? { attachments: item.attachments.map(a => ({ id: a.id })) } : {}),
      ...(item.docAttachments?.length > 0 ? {
        docAttachments: item.docAttachments.map(d => ({
          id: d.id,
          name: d.name,
          ext: d.ext,
          size: d.size,
          charCount: d.charCount,
          preview: d.preview
        }))
      } : {})
    };
    const res = await api(`/api/rooms/${encodeURIComponent(item.roomId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: SEND_MESSAGE_TIMEOUT_MS
    });
    if (!res?.ok) {
      item.error = res?.error || '请求未成功';
      item.retrying = false;
      if (item.roomId !== appState.activeRoom) {
        showToast(`重发失败：${item.error}`, 'error', 3600);
      }
    } else {
      finalizeSettledFailedSend(failedId, item);
      showToast(res.deduplicated ? '消息已送达，无需重复发送' : '已重发', 'ok', 2200);
      if (HAS_BROWSER_EVENTS && !res.deduplicated) {
        schedulePostSendSync(item.roomId, seqAtSend);
      }
    }
  } catch (err) {
    item.retrying = false;
    if (err.message !== 'Unauthorized') {
      item.error = err.message || '网络异常';
      if (item.roomId !== appState.activeRoom) {
        showToast(`重发失败：${item.error}`, 'error', 3600);
      }
    }
  } finally {
    renderChat({ preserveScroll: true });
  }
}

function restoreFailedSend(failedId) {
  const item = appState.failedSends.find(f => f.id === failedId);
  if (!item || item.retrying || item.roomId !== appState.activeRoom) return;
  appState.pendingRetryClientMsgId = item.clientMsgId || null;
  appState.pendingRetryRoomId = item.roomId || appState.activeRoom;
  const input = document.getElementById('chatInput');
  if (input) {
    input.value = item.rawText ?? item.content ?? '';
    saveRoomDraft(appState.activeRoom, input.value);
    autoResizeChatInput();
    input.focus?.();
  }
  if (item.quote) {
    appState.quote = { ...item.quote };
    renderQuoteBar();
  }
  if (Array.isArray(item.attachments) && item.attachments.length > 0) {
    for (const att of item.attachments) {
      if (appState.uploadedImages.length >= MAX_UPLOAD_FILES) break;
      if (att?.id && !appState.uploadedImages.some(x => x.id === att.id)) {
        appState.uploadedImages.push(att);
      }
    }
  }
  if (Array.isArray(item.docAttachments) && item.docAttachments.length > 0) {
    for (const doc of item.docAttachments) {
      if (appState.uploadedDocs.length >= MAX_UPLOAD_DOCS) break;
      if (doc?.id && !appState.uploadedDocs.some(x => x.id === doc.id)) {
        appState.uploadedDocs.push(doc);
      }
    }
  }
  renderAttachBar();
  renderDraftTargets();
  renderChat({ preserveScroll: true });
}

function dismissFailedSend(failedId) {
  const item = appState.failedSends.find(f => f.id === failedId);
  appState.failedSends = appState.failedSends.filter(f => f.id !== failedId);
  const composer = item && roomComposer(item.roomId);
  if (composer && composer.pendingRetryClientMsgId === item.clientMsgId) {
    composer.pendingRetryClientMsgId = null;
    composer.pendingRetryRoomId = null;
  }
  renderChat({ preserveScroll: true });
}

async function sendMessage() {
  const input = document.getElementById('chatInput');
  if (!input || !canSendCurrentDraft()) {
    syncSendButtonState();
    return;
  }
  const rawText = input.value.trim();
  const atts = appState.uploadedImages.slice();
  const docAtts = appState.uploadedDocs.slice();
  if (!rawText && !atts.length && !docAtts.length) {
    syncSendButtonState();
    return;
  }

  const quote = appState.quote ? { ...appState.quote } : null;
  const content = quote
    ? `> 引用「${quote.senderName}」：${quote.snippet}${rawText ? `\n\n${rawText}` : ''}`
    : rawText;
  const prevInput = input.value;
  const targetRoomId = appState.activeRoom;
  const editedFailure = appState.pendingRetryRoomId === targetRoomId && appState.failedSends.find(f =>
    f.roomId === targetRoomId && f.clientMsgId === appState.pendingRetryClientMsgId);
  const reusedClientMsgId = matchesFailedDraft(editedFailure, appState, prevInput) ? editedFailure.clientMsgId : null;
  if (reusedClientMsgId) {
    if (editedFailure.retrying) return;
    appState.failedSends = appState.failedSends.filter(f => f !== editedFailure);
    renderChat({ preserveScroll: true });
  }
  appState.pendingRetryClientMsgId = null;
  appState.pendingRetryRoomId = null;

  appState.sendingMessage = true;
  input.value = '';
  appState.uploadedImages = [];
  appState.uploadedDocs = [];
  clearQuote();
  saveRoomDraft(targetRoomId, '');
  closeMentionPopup();
  closeSlashPopup();
  autoResizeChatInput();
  renderAttachBar();
  renderDraftTargets();
  syncSendButtonState();

  const seqAtSend = appState.lastSeq;
  const clientMsgId = reusedClientMsgId || generateClientMsgId();

  try {
    const payload = {
      content,
      clientMsgId,
      async: true,
      ...(atts.length > 0 ? { attachments: atts.map(a => ({ id: a.id })) } : {}),
      ...(docAtts.length > 0 ? {
        docAttachments: docAtts.map(d => ({
          id: d.id,
          name: d.name,
          ext: d.ext,
          size: d.size,
          charCount: d.charCount,
          preview: d.preview
        }))
      } : {})
    };
    const res = await api(`/api/rooms/${encodeURIComponent(targetRoomId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: SEND_MESSAGE_TIMEOUT_MS
    });
    if (!res?.ok) {
      const errMsg = res?.error || '请求未成功';
      recordFailedSend({ roomId: targetRoomId, content, rawText: prevInput, quote, attachments: atts, docAttachments: docAtts, clientMsgId, seqAtSend, error: errMsg });
      if (targetRoomId !== appState.activeRoom) {
        showToast(`发送失败：${errMsg}`, 'error', 3600);
      }
    } else {
      if (HAS_BROWSER_EVENTS) {
        schedulePostSendSync(targetRoomId, seqAtSend);
      }
    }
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      const errMsg = err.message || '网络异常';
      recordFailedSend({ roomId: targetRoomId, content, rawText: prevInput, quote, attachments: atts, docAttachments: docAtts, clientMsgId, seqAtSend, error: errMsg });
      if (targetRoomId !== appState.activeRoom) {
        showToast(`发送失败：${errMsg}`, 'error', 3600);
      }
    }
  } finally {
    appState.sendingMessage = false;
    syncSendButtonState();
  }
}

async function resolveAction(actionId, decision, expectedEpoch = null) {
  if (!actionId || appState.inFlightActions.has(actionId)) return;
  appState.inFlightActions.add(actionId);
  renderChat({ preserveScroll: true });

  let message = '操作结果未获确认，如仍待审批请重试';
  let level = 'error';
  try {
    const payload = { decision };
    if (expectedEpoch !== null && expectedEpoch !== undefined) {
      payload.expectedEpoch = expectedEpoch;
    }
    let res;
    try {
      res = await api(`/api/actions/${encodeURIComponent(actionId)}/resolve`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    } catch (err) {
      if (err?.message === 'Unauthorized') return;
    }
    if (res?.ok === true && res._httpStatus >= 200 && res._httpStatus < 300) {
      message = decision === 'approve' ? '已确认执行，正在推进后续回复' : '已取消该操作';
      level = 'ok';
    } else if (res?._httpStatus === 409 && res.ok === false && res.reason === 'stale_epoch_or_resolved') {
      // An old epoch does not establish that the action itself is terminal.
      message = '该审批请求已过期或操作已被处理';
    }
    await refreshState({ preserveScroll: true });
    showToast(message, level);
  } catch (err) {
    if (err?.message !== 'Unauthorized') showToast(`${message}；未能同步最新状态`, 'error');
  } finally {
    appState.inFlightActions.delete(actionId);
    renderChat({ preserveScroll: true });
  }
}

async function pauseAllNow() {
  try {
    const targetRoom = appState.activeRoom;
    const res = await api('/api/pause', {
      method: 'POST',
      body: JSON.stringify({ roomId: targetRoom })
    });
    if (res?.ok !== true || (res._httpStatus != null && !(res._httpStatus >= 200 && res._httpStatus < 300))) {
      throw new Error(res?.error || '请求未成功');
    }
    clearStreamsForRoom(targetRoom);
    renderStreamingPreviews();
    showToast(`已急停当前会话（终止 ${res?.killed ?? 0} 个任务）`, 'ok');
    await refreshState({ preserveScroll: true });
  } catch (err) {
    if (err.message !== 'Unauthorized') showToast(`急停失败：${err.message}`, 'error');
  }
}

async function rememberSnippet(seq) {
  const msgs = appState.messagesByRoom[appState.activeRoom] || [];
  const target = msgs.find(m => m.seq === seq);
  if (!target) return;
  const rawContent = String(target.content ?? '');
  const truncated = rawContent.length > 220;
  const summary = rawContent.slice(0, 220);
  if (!summary.trim()) return;
  try {
    const res = await api('/api/memory/remember', {
      method: 'POST',
      body: JSON.stringify({ roomId: appState.activeRoom, summary })
    });
    if (res?.ok) {
      if (truncated) {
        showToast(
          `内容超过 220 字（原 ${rawContent.length} 字），已截取前 220 字生成「写入共同记忆」确认卡，请在群内确认`,
          'warn',
          4800
        );
      } else {
        showToast('已生成「写入共同记忆」确认卡，请在群内一键确认', 'ok');
      }
      await refreshState({ preserveScroll: true });
    } else {
      showToast(res?.error || '生成记忆卡片失败', 'error');
    }
  } catch (err) {
    if (err.message !== 'Unauthorized') showToast(`记忆写入失败：${err.message}`, 'error');
  }
}

async function handoffToController(seq) {
  const num = Number(seq);
  if (!Number.isFinite(num) || num <= 0 || appState.inFlightHandoffs.has(num)) return;
  const target = findMessageBySeq(num);
  if (!target) return;
  const rawSummary = String(target.content ?? '').trim();
  const summary = rawSummary ? rawSummary.slice(0, 600) : `消息 #${num}`;

  appState.inFlightHandoffs.add(num);
  renderChat({ preserveScroll: true });

  try {
    const res = await api('/api/handoff/controller', {
      method: 'POST',
      body: JSON.stringify({
        roomId: appState.activeRoom,
        seq: num,
        summary
      }),
      timeoutMs: 20_000
    });
    if (!res?.ok) {
      showToast(`转交主控失败：${res?.error || '请求未成功'}`, 'error', 4000);
      return;
    }
    const rawServerPending = res.opsSummary?.pendingInboxCount ?? res.pendingInboxCount;
    const hasServerPending = rawServerPending !== undefined && rawServerPending !== null && Number.isFinite(Number(rawServerPending));
    if (hasServerPending) {
      appState.opsSummary = {
        ...(appState.opsSummary || {}),
        ...(res.opsSummary && typeof res.opsSummary === 'object' ? res.opsSummary : {}),
        pendingInboxCount: Number(rawServerPending)
      };
      renderTasksNavBadge();
    } else if (!res.deduplicated) {
      appState.opsSummary = {
        ...(appState.opsSummary || {}),
        pendingInboxCount: Number(appState.opsSummary?.pendingInboxCount || 0) + 1
      };
      renderTasksNavBadge();
    }
    showToast(
      res.deduplicated
        ? '该条消息已在主控待办收件箱中，无需重复派单'
        : '已排入主控待办收件箱（GET /api/controller/inbox），等待主控接单处理',
      'ok',
      4200
    );
    await refreshState({ preserveScroll: true });
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      showToast(`转交主控失败：${err.message || '网络异常'}`, 'error', 4000);
    }
  } finally {
    appState.inFlightHandoffs.delete(num);
    renderChat({ preserveScroll: true });
  }
}

async function switchBackend(roleId, backendId) {
  try {
    const res = await api(`/api/roles/${encodeURIComponent(roleId)}/switch`, {
      method: 'POST',
      body: JSON.stringify({ backendId })
    });
    if (!res?.ok) {
      showToast(`换模失败：${res?.error || '未知错误'}`, 'error');
      return;
    }
    showToast('已无缝切换该角色底层模型（上下文已保留）', 'ok');
    await refreshState({ preserveScroll: true });
  } catch (err) {
    if (err.message !== 'Unauthorized') showToast(`换模失败：${err.message}`, 'error');
  }
}

async function runRoutineNow(routineId, btnEl = null) {
  if (btnEl) btnEl.disabled = true;
  try {
    closeDrawer();
    const res = await api(`/api/routines/${encodeURIComponent(routineId)}/run`, {
      method: 'POST',
      body: '{}'
    });
    if (!res?.ok) {
      showToast(`例程执行失败：${res?.error || '未知错误'}`, 'error');
    } else {
      showToast('后台例程已完成并播报到对应群聊', 'ok');
    }
    await refreshState({ preserveScroll: true });
  } catch (err) {
    if (err.message !== 'Unauthorized') showToast(`例程异常：${err.message}`, 'error');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function runMemorySearch() {
  const q = document.getElementById('memSearchInput').value.trim();
  const out = document.getElementById('memSearchOut');
  const includeOptIn = document.getElementById('memOptInChk')?.checked ? '1' : '0';
  if (!q) return;
  out.innerHTML = '<div style="font-size:12px;color:var(--muted);">零显存检索中…</div>';
  try {
    const res = await api(`/api/memory/search?q=${encodeURIComponent(q)}&includeOptIn=${includeOptIn}`);
    const claimHtml = (res.claims || []).map(c => `
      <div class="panel-card">
        <div style="font-size:11px;color:var(--accent);font-weight:600;">共同记忆 · ${esc(c.namespace)}</div>
        <div style="font-size:13px;line-height:1.55;">${esc(c.text)}</div>
      </div>
    `).join('');
    const docHtml = (res.docs || []).map(d => `
      <div class="panel-card">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
          <div style="font-size:11px;color:var(--muted);">笔记 · ${esc(d.relPath)}（行 ${esc(d.lines)}）</div>
          ${d.offsiteRef ? `<span class="badge badge-offsite" title="${esc(d.offsiteRef)}">云端归档 · ${esc(d.offsiteRef)}</span>` : ''}
        </div>
        <div style="font-weight:600;font-size:13px;">${esc(d.title)}</div>
        <div style="font-size:12px;color:var(--muted);line-height:1.5;">${esc(d.snippet)}</div>
      </div>
    `).join('');
    const linkedList = Array.isArray(res.linkedDocs) ? res.linkedDocs : [];
    const linkedHtml = linkedList.length
      ? `<div class="shadow-sub-label">关联笔记（1-hop 双向链接）</div>${linkedList.map(d => `
          <div class="panel-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
              <div style="font-size:11px;color:var(--accent);">关联笔记 · ${esc(d.relPath)}${d.lines ? `（行 ${esc(d.lines)}）` : ''}</div>
              ${d.offsiteRef ? `<span class="badge badge-offsite" title="${esc(d.offsiteRef)}">云端归档 · ${esc(d.offsiteRef)}</span>` : ''}
            </div>
            <div style="font-weight:600;font-size:13px;">${esc(d.title || d.relPath)}${d.targetHeading ? ` · #${esc(d.targetHeading)}` : ''}</div>
            ${d.snippet ? `<div style="font-size:12px;color:var(--muted);line-height:1.5;">${esc(d.snippet)}</div>` : ''}
          </div>
        `).join('')}`
      : '';
    out.innerHTML = (claimHtml + docHtml + linkedHtml) || '<div style="font-size:12px;color:var(--muted);">未命中相关条目。</div>';
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      out.innerHTML = `<div style="font-size:12px;color:var(--danger);">检索失败：${esc(err.message)}</div>`;
    }
  }
}

function renderShadowMemoryHtml() {
  const sm = appState.shadowMemory;
  const headerHtml = `
    <div class="shadow-section-head">
      <span>影子记忆与睡眠归并审核</span>
      <button type="button" class="btn btn-xs" ${sm.loading ? 'disabled' : ''} data-action="refresh-shadow-memory">${sm.loading ? '刷新中…' : '刷新'}</button>
    </div>
  `;
  if (sm.loading && !sm.loaded) {
    return `${headerHtml}<div class="panel-card"><div class="tasks-card-sub">正在加载群聊影子记忆与归并候选队列…</div></div>`;
  }
  if (sm.error && !sm.loaded) {
    return `${headerHtml}<div class="panel-card"><div style="font-size:12px;color:var(--danger);">加载失败：${esc(sm.error)}</div></div>`;
  }

  const claimsHtml = sm.shadowClaims.length
    ? sm.shadowClaims.map(c => {
        const claimId = String(c.claim_id || c.claimId || c.id || '');
        const busy = sm.pendingIds.has(claimId);
        return `
          <div class="panel-card">
            <div class="tasks-meta-row">
              <span style="font-size:11px;color:var(--accent);font-weight:600;">${esc(c.namespace || 'chat:main')}</span>
              <span class="tasks-card-sub">${fmtDateTime(c.updated_at || c.created_at) || ''}</span>
            </div>
            <div style="font-size:12.5px;line-height:1.5;word-break:break-word;">${esc(c.text || '')}</div>
            <div class="shadow-actions">
              <button type="button" class="btn btn-danger btn-xs" ${busy ? 'disabled' : ''} data-action="retire-shadow-claim" data-claim-id="${esc(claimId)}">${busy ? '处理中…' : '归档移除'}</button>
            </div>
          </div>
        `;
      }).join('')
    : '<div class="tasks-card-sub">暂无群聊写入的活跃影子记忆。</div>';

  const queueHtml = sm.consolidationQueue.length
    ? sm.consolidationQueue.map(item => {
        const candId = String(item.candidate_id || item.candidateId || item.id || '');
        const riskTier = String(item.risk_tier || item.riskTier || 'human_confirm');
        const status = String(item.status || 'pending');
        const isQuarantined = riskTier === 'quarantined' || status === 'quarantined';
        const busy = sm.pendingIds.has(candId);
        const ns = item.proposed_namespace || item.proposedNamespace || 'chat';
        const text = item.proposed_text || item.proposedText || item.content || item.verbatim_quote || '';
        const controlsHtml = isQuarantined
          ? '<span class="badge badge-locked">高风险隔离 · 仅桌面复核</span>'
          : `
            <button type="button" class="btn btn-primary btn-xs" ${busy ? 'disabled' : ''} data-action="decide-consolidation" data-candidate-id="${esc(candId)}" data-decision="approve">${busy ? '处理中…' : '批准入影子库'}</button>
            <button type="button" class="btn btn-xs" ${busy ? 'disabled' : ''} data-action="decide-consolidation" data-candidate-id="${esc(candId)}" data-decision="dismiss">忽略</button>
          `;
        return `
          <div class="panel-card">
            <div class="tasks-meta-row">
              <span style="font-size:11px;color:var(--muted);font-weight:600;">候选 · ${esc(ns)}</span>
              <span class="tasks-card-sub">${fmtDateTime(item.created_at || item.createdAt) || ''}</span>
            </div>
            <div style="font-size:12.5px;line-height:1.5;word-break:break-word;">${esc(text)}</div>
            <div class="shadow-actions">${controlsHtml}</div>
          </div>
        `;
      }).join('')
    : '<div class="tasks-card-sub">当前睡眠归并候选队列为空。</div>';

  return `
    ${headerHtml}
    <div class="shadow-sub-label">群聊影子记忆（仅 chat:*，原件零修改）</div>
    ${claimsHtml}
    <div class="shadow-sub-label">睡眠归并候选队列（${sm.consolidationQueue.length}）</div>
    ${queueHtml}
  `;
}

function renderShadowMemorySection() {
  const el = document.getElementById('memShadowOut');
  if (el) {
    el.innerHTML = renderShadowMemoryHtml();
    return;
  }
  if (appState.activeDrawer === 'memory') {
    const body = document.getElementById('drawerBody');
    if (body && body.innerHTML.includes('id="memShadowOut"')) {
      renderDrawer('memory', { fromRefresh: true });
    }
  }
}

async function loadShadowMemoryData() {
  const sm = appState.shadowMemory;
  sm.loading = true;
  sm.error = '';
  renderShadowMemorySection();
  try {
    const res = await api('/api/memory/shadow', { timeoutMs: 15_000 });
    if (!res?.ok) {
      sm.error = res?.error || '请求未成功';
      return;
    }
    sm.shadowClaims = Array.isArray(res.shadowClaims) ? res.shadowClaims : [];
    sm.consolidationQueue = Array.isArray(res.consolidationQueue) ? res.consolidationQueue : [];
    sm.loaded = true;
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      sm.error = err.message || '加载失败';
    }
  } finally {
    sm.loading = false;
    renderShadowMemorySection();
  }
}

async function retireShadowClaim(claimId) {
  const id = String(claimId || '').trim();
  const sm = appState.shadowMemory;
  if (!id || sm.pendingIds.has(id)) return;
  sm.pendingIds.add(id);
  renderShadowMemorySection();
  try {
    const res = await api(`/api/memory/shadow/${encodeURIComponent(id)}/retire`, {
      method: 'POST',
      body: '{}',
      timeoutMs: 15_000
    });
    if (!res?.ok) {
      showToast(`归档移除失败：${res?.error || '仅支持归档群聊影子记忆'}`, 'error', 4000);
      return;
    }
    sm.shadowClaims = sm.shadowClaims.filter(c => String(c.claim_id || c.claimId || c.id || '') !== id);
    showToast('已归档移除该条影子记忆（原件零修改）', 'ok', 2800);
    await loadShadowMemoryData();
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      showToast(`归档移除失败：${err.message || '网络异常'}`, 'error', 4000);
    }
  } finally {
    sm.pendingIds.delete(id);
    renderShadowMemorySection();
  }
}

async function decideConsolidationCandidate(candidateId, decision) {
  const id = String(candidateId || '').trim();
  const sm = appState.shadowMemory;
  if (!id || (decision !== 'approve' && decision !== 'dismiss') || sm.pendingIds.has(id)) return;
  const item = sm.consolidationQueue.find(q => String(q.candidate_id || q.candidateId || q.id || '') === id);
  if (decision === 'approve' && item && (item.risk_tier === 'quarantined' || item.riskTier === 'quarantined' || item.status === 'quarantined')) {
    showToast('高风险隔离项禁止手机一键批准，请在桌面复核', 'error', 4200);
    return;
  }
  sm.pendingIds.add(id);
  renderShadowMemorySection();
  try {
    const res = await api(`/api/memory/consolidation/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
      timeoutMs: 15_000
    });
    if (!res?.ok) {
      showToast(`处理失败：${res?.error || '请求未成功'}`, 'error', 4000);
      return;
    }
    sm.consolidationQueue = sm.consolidationQueue.filter(q => String(q.candidate_id || q.candidateId || q.id || '') !== id);
    showToast(decision === 'approve' ? '已批准写入影子记忆库（原件零修改）' : '已忽略该归并候选', 'ok', 2800);
    await loadShadowMemoryData();
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      showToast(`处理失败：${err.message || '网络异常'}`, 'error', 4000);
    }
  } finally {
    sm.pendingIds.delete(id);
    renderShadowMemorySection();
  }
}

async function loadTasksDrawerData() {
  const td = appState.tasksDrawer;
  td.loading = true;
  td.error = '';
  if (appState.activeDrawer === 'tasks') renderDrawer('tasks');

  try {
    const [inboxRes, obRes, tasksRes] = await Promise.all([
      api('/api/controller/inbox', { timeoutMs: 15_000 }),
      api('/api/obligations', { timeoutMs: 15_000 }),
      api('/api/tasks?limit=20', { timeoutMs: 15_000 })
    ]);
    td.inbox = Array.isArray(inboxRes?.items) ? inboxRes.items : [];
    td.obligations = Array.isArray(obRes?.obligations) ? obRes.obligations : [];
    td.tasks = Array.isArray(tasksRes?.tasks) ? tasksRes.tasks : [];
    td.loaded = true;

    const pendingCount = td.inbox.filter(it => it && it.status !== 'readback_verified' && it.status !== 'acked').length;
    appState.opsSummary = {
      ...(appState.opsSummary || {}),
      pendingInboxCount: pendingCount
    };
    renderTasksNavBadge();
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      td.error = err.message || '加载失败';
    }
  } finally {
    td.loading = false;
    if (appState.activeDrawer === 'tasks') renderDrawer('tasks');
  }
}

async function runObligationsDryRun() {
  const td = appState.tasksDrawer;
  if (td.dryRunPending) return;
  td.dryRunPending = true;
  if (appState.activeDrawer === 'tasks') renderDrawer('tasks');

  try {
    const res = await api('/api/obligations/tick', {
      method: 'POST',
      body: JSON.stringify({ dryRun: true }),
      timeoutMs: 15_000
    });
    if (!res?.ok) {
      showToast(`零额度预检失败：${res?.error || '请求未成功'}`, 'error');
    } else {
      td.dryRunResult = res;
      const dueCount = Array.isArray(res.due) ? res.due.length : 0;
      showToast(`零额度预检完成：当前 ${dueCount} 项零额度例程到期（仅预检，未执行写入）`, 'ok', 3200);
    }
  } catch (err) {
    if (err.message !== 'Unauthorized') {
      showToast(`零额度预检失败：${err.message}`, 'error');
    }
  } finally {
    td.dryRunPending = false;
    if (appState.activeDrawer === 'tasks') renderDrawer('tasks');
  }
}

function formatInboxStatusLabel(status) {
  if (status === 'readback_verified' || status === 'acked') return '已核验回执';
  if (status === 'sent' || status === 'delivered' || status === 'pending' || status === 'queued') return '待主控验收';
  return String(status || '未知状态');
}

function formatTaskStatusLabel(status) {
  const map = {
    completed: '已完成',
    running: '进行中',
    active: '进行中',
    pending: '待处理',
    queued: '排队中',
    awaiting_controller_acceptance: '待主控验收',
    blocked: '已阻塞',
    rejected: '已驳回',
    failed: '失败',
    cancelled: '已取消'
  };
  return map[status] || String(status || '未知');
}

function renderTasksDrawerHtml() {
  const td = appState.tasksDrawer;
  const bannerHtml = `
    <div class="tasks-readonly-banner">
      <span>手机只读视图 · 仅查看台账与零额度预检，暂停义务与任务验收均锁定由桌面主控操作</span>
      <button type="button" class="btn btn-xs" ${td.loading ? 'disabled' : ''} data-action="refresh-tasks-drawer">${td.loading ? '刷新中…' : '刷新'}</button>
    </div>
  `;

  if (td.loading && !td.loaded) {
    return `${bannerHtml}<div class="panel-card"><div class="tasks-card-sub">正在加载主控验收箱、定时义务与任务台账…</div></div>`;
  }
  if (td.error && !td.loaded) {
    return `${bannerHtml}<div class="panel-card"><div style="font-size:12px;color:var(--danger);">加载失败：${esc(td.error)}</div></div>`;
  }

  // 1. 主控验收箱 (read-only)
  const inboxCards = td.inbox.length
    ? td.inbox.map(item => {
        const payload = item?.payload && typeof item.payload === 'object' ? item.payload : {};
        const isDone = item.status === 'readback_verified' || item.status === 'acked';
        const statusLabel = formatInboxStatusLabel(item.status);
        const badges = [
          `<span class="badge ${isDone ? 'badge-ok' : 'badge-locked'}">${esc(statusLabel)}</span>`
        ];
        if (payload.inventoryOnly === true) {
          badges.push('<span class="badge badge-locked">仅盘点</span>');
        }
        if (Array.isArray(payload.missingEvidence) && payload.missingEvidence.length > 0) {
          badges.push(`<span class="badge badge-danger">缺证待核(${payload.missingEvidence.length})</span>`);
        }
        if (payload.recoveryVerified === false) {
          badges.push('<span class="badge">恢复已核:否</span>');
        } else if (payload.recoveryVerified === true) {
          badges.push('<span class="badge badge-ok">恢复已核:是</span>');
        }
        const summary = payload.summary || payload.title || item.targetRef || '无摘要';
        return `
          <div class="panel-card">
            <div class="tasks-meta-row">
              <strong style="font-size:12.5px;">${esc(payload.title || payload.obligationId || '主控验收项')}</strong>
              <span class="tasks-card-sub">${fmtDateTime(item.createdAt) || fmtTime(item.createdAt)}</span>
            </div>
            <div style="display:flex;gap:5px;flex-wrap:wrap;">${badges.join('')}</div>
            <div style="font-size:12.5px;line-height:1.5;white-space:pre-wrap;word-break:break-word;">${esc(summary)}</div>
            <div class="tasks-card-sub">交付键：<code>${esc(item.deliveryKey || '')}</code>${item.taskStatus ? ` · 任务状态：${esc(formatTaskStatusLabel(item.taskStatus))}` : ''}</div>
          </div>
        `;
      }).join('')
    : '<div class="tasks-card-sub">当前主控验收箱暂无条目。</div>';

  // 2. 定时维护义务 (strictly read-only + ONE zero-token dryRun preflight button; paused_by_user locked!)
  const dryRunRes = td.dryRunResult;
  let dryRunBoxHtml = '';
  if (dryRunRes) {
    const dueList = Array.isArray(dryRunRes.due) ? dryRunRes.due : [];
    const dueSummary = dueList.length
      ? dueList.map(d => `• ${esc(d.title || d.obligation_id)}（${esc(d.obligation_id)}）`).join('<br/>')
      : '当前无到期零额度例程。';
    dryRunBoxHtml = `
      <div class="tasks-dryrun-box">
        <div><strong>零额度预检结果（dryRun: true · 0 Token · 未执行写入）</strong></div>
        <div class="tasks-card-sub">检查时间：${esc(fmtDateTime(dryRunRes.now) || dryRunRes.now || '')} · 到期数：${dueList.length}</div>
        <div style="margin-top:4px;">${dueSummary}</div>
      </div>
    `;
  }

  const obCards = td.obligations.length
    ? td.obligations.map(ob => {
        const isPaused = ob.status === 'paused_by_user';
        const isActive = ob.status === 'active';
        const statusBadge = isPaused
          ? '<span class="badge badge-locked">已暂停 · 手机只读锁定</span>'
          : (isActive
              ? '<span class="badge badge-ok">运行中</span>'
              : `<span class="badge">${esc(ob.status === 'retired' ? '已退役' : (ob.status || '未知'))}</span>`);
        const kindBadge = ob.exec_kind === 'node_zero_token'
          ? '<span class="badge">零额度脚本</span>'
          : (ob.exec_kind === 'model_gated'
              ? '<span class="badge">需主控授权</span>'
              : (ob.exec_kind ? `<span class="badge">${esc(ob.exec_kind)}</span>` : ''));
        const nextRunLabel = ob.next_run_at ? (fmtDateTime(ob.next_run_at) || ob.next_run_at) : '按事件/手动触发';
        const note = ob.commandSpec?.pauseReason || ob.commandSpec?.note || '';
        return `
          <div class="panel-card">
            <div class="tasks-meta-row">
              <strong style="font-size:12.5px;">${esc(ob.title || ob.obligation_id)}</strong>
              ${statusBadge}
            </div>
            <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;">
              ${kindBadge}
              <span class="tasks-card-sub">ID：<code>${esc(ob.obligation_id || '')}</code></span>
            </div>
            <div class="tasks-card-sub">下次计划：${esc(nextRunLabel)}${ob.cadence_cron ? ` · 周期：${esc(ob.cadence_cron)}` : ''}</div>
            ${note ? `<div class="tasks-card-sub">${esc(note)}</div>` : ''}
          </div>
        `;
      }).join('')
    : '<div class="tasks-card-sub">暂无已登记定时维护义务。</div>';

  // 3. 最近任务台账 (read-only)
  const taskCards = td.tasks.length
    ? td.tasks.map(t => {
        const statusLabel = formatTaskStatusLabel(t.status);
        const goalText = typeof t.goalSpec === 'string'
          ? t.goalSpec
          : (t.goalSpec?.summary || t.goalSpec?.goal || t.goalSpec?.title || '');
        const rolesText = Array.isArray(t.roles) && t.roles.length
          ? t.roles.map(r => `${r.role}:${r.assigned_member || '-'}#E${r.current_epoch ?? 1}`).join(' · ')
          : '';
        const latestRun = Array.isArray(t.runs) && t.runs.length ? t.runs[0] : null;
        const runText = latestRun
          ? `${latestRun.member_id || latestRun.role || 'worker'}（${latestRun.l2_status || latestRun.l1_state || '已记录'}）：${latestRun.summary || '无摘要'}`
          : '';
        return `
          <div class="panel-card">
            <div class="tasks-meta-row">
              <strong style="font-size:12px;"><code>${esc(t.task_id || '')}</code></strong>
              <span class="badge ${t.status === 'completed' ? 'badge-ok' : ''}">${esc(statusLabel)}</span>
            </div>
            ${goalText ? `<div style="font-size:12.5px;line-height:1.45;word-break:break-word;">${esc(goalText)}</div>` : ''}
            ${rolesText ? `<div class="tasks-card-sub">分工：${esc(rolesText)}</div>` : ''}
            ${runText ? `<div class="tasks-card-sub">最近执行：${esc(runText)}</div>` : ''}
            <div class="tasks-card-sub">${t.room_id ? `群：${esc(t.room_id)} · ` : ''}${fmtDateTime(t.created_at) || fmtTime(t.created_at)}</div>
          </div>
        `;
      }).join('')
    : '<div class="tasks-card-sub">暂无任务台账记录。</div>';

  return `
    ${bannerHtml}
    <div class="tasks-section-head">
      <span>主控验收箱（${td.inbox.length}）</span>
      <span class="badge">只读</span>
    </div>
    ${inboxCards}
    <div class="tasks-section-head">
      <span>定时维护义务（${td.obligations.length}）</span>
      <button type="button" class="btn btn-primary btn-xs" ${td.dryRunPending ? 'disabled' : ''} data-action="dry-run-obligations">${td.dryRunPending ? '预检中…' : '零额度预检 (dryRun)'}</button>
    </div>
    ${dryRunBoxHtml}
    ${obCards}
    <div class="tasks-section-head">
      <span>最近任务台账（${td.tasks.length}）</span>
      <span class="badge">只读</span>
    </div>
    ${taskCards}
  `;
}

function renderGuestDiagDrawerHtml() {
  const room = getActiveRoomObj();
  const roomTitle = room?.title || '访客沙箱群';
  const roomDesc = room?.description || '强隔离访客沙箱（零主人知识库、零本地工具）';
  const templatesHtml = GUEST_DIAG_TEMPLATES.map(tpl => `
    <div class="panel-card">
      <div style="font-weight:600;font-size:13px;">${esc(tpl.title)}</div>
      <div style="font-size:12px;color:var(--muted);line-height:1.45;">${esc(tpl.description)}</div>
      <pre class="diag-template-pre">${esc(tpl.text)}</pre>
      <div class="shadow-actions">
        <button type="button" class="btn btn-xs btn-primary" data-action="copy-diag-template" data-template-id="${esc(tpl.id)}">复制只读模板</button>
        <button type="button" class="btn btn-xs" data-action="fill-diag-template" data-template-id="${esc(tpl.id)}">填入草稿</button>
      </div>
    </div>
  `).join('');
  return `
    <div class="tasks-readonly-banner">
      <span>Mode 1 只读诊断与配置包 · 仅含安全只读模板与人工脱敏清单，无任何远程桌面桥或自动执行代码</span>
    </div>
    <div class="panel-card">
      <div style="font-weight:600;font-size:13px;">${esc(roomTitle)}</div>
      <div style="font-size:12px;color:var(--muted);line-height:1.45;">${esc(roomDesc)}</div>
    </div>
    ${templatesHtml}
  `;
}

function renderGuestLinksDrawerHtml() {
  const gl = appState.guestLinks;
  const originPrefix = (typeof location === 'object' && location?.origin) ? location.origin : '';
  let createdHtml = '';
  if (gl.created) {
    const shareHref = `${originPrefix}${gl.created.shareUrl || `/guest#guest=${encodeURIComponent(gl.created.token || '')}`}`;
    createdHtml = `
      <div class="panel-card guest-invite-card">
        <div class="tasks-meta-row">
          <strong style="font-size:13px;">一次性访客邀请凭据（请立即复制）</strong>
          <button type="button" class="btn btn-xs" data-action="clear-guest-invite">已保存关闭</button>
        </div>
        <div style="font-size:12px;color:var(--muted);">链接与 6 位数字口令仅展示一次，关闭后库内仅存哈希，无法再查看明文。</div>
        <div style="font-size:12px;word-break:break-all;"><strong>邀请链接：</strong><code>${esc(shareHref)}</code></div>
        <div style="font-size:12px;"><strong>6 位口令：</strong><span class="guest-invite-passcode">${esc(gl.created.passcode || '')}</span></div>
        <div class="shadow-actions">
          <button type="button" class="btn btn-xs btn-primary" data-action="copy-guest-invite">复制链接与口令</button>
        </div>
      </div>
    `;
  }

  const listHtml = gl.loading && !gl.loaded
    ? '<div class="panel-card"><div class="tasks-card-sub">正在加载访客沙箱链接列表…</div></div>'
    : (gl.error && !gl.loaded
        ? `<div class="panel-card"><div style="font-size:12px;color:var(--danger);">加载失败：${esc(gl.error)}</div></div>`
        : (gl.items.length
            ? gl.items.map(item => {
                const status = String(item.status || 'active');
                const isActive = status === 'active';
                const busy = gl.revokingIds.has(item.link_id);
                const statusText = status === 'active'
                  ? '生效中'
                  : (status === 'burned' ? '已烧毁' : (status === 'revoked' ? '已吊销' : '已过期'));
                const badgeCls = status === 'active' ? 'badge-ok' : (status === 'burned' ? 'badge-danger' : 'badge-locked');
                return `
                  <div class="panel-card">
                    <div class="tasks-meta-row">
                      <strong style="font-size:12.5px;">${esc(item.label || '访客沙箱')}</strong>
                      <span class="badge ${badgeCls}">${esc(statusText)}</span>
                    </div>
                    <div class="tasks-card-sub">沙箱群：<code>${esc(item.room_id || '')}</code> · 每日上限 ${esc(item.daily_turn_limit ?? 20)} 轮 · 错误 ${esc(item.failed_attempts ?? 0)}/${esc(item.max_failed_attempts ?? 5)}</div>
                    <div class="tasks-card-sub">有效期至：${esc(fmtDateTime(item.expires_at) || item.expires_at || '')}</div>
                    ${isActive ? `<div class="shadow-actions"><button type="button" class="btn btn-danger btn-xs" ${busy ? 'disabled' : ''} data-action="revoke-guest-link" data-link-id="${esc(item.link_id)}">${busy ? '吊销中…' : '立即吊销并断流'}</button></div>` : ''}
                  </div>
                `;
              }).join('')
            : '<div class="tasks-card-sub">暂无访客沙箱链接。</div>'));

  return `
    <div class="panel-card guest-form-grid">
      <div style="font-weight:600;font-size:13px;">创建强隔离访客沙箱链接（Mode 1）</div>
      <div style="font-size:12px;color:var(--muted);line-height:1.45;">每个链接对应独立沙箱群：零知识库、空工作目录、仅允许无工具后端，5 次输错口令自动销毁。</div>
      <input id="guestLinkLabelInput" type="text" maxlength="60" placeholder="备注标签，例如：协助小王配 Claude/Codex" />
      <div class="guest-form-row">
        <select id="guestLinkTtlSelect" aria-label="有效期">
          <option value="6">6 小时</option>
          <option value="12">12 小时</option>
          <option value="24" selected>24 小时（推荐）</option>
          <option value="48">48 小时</option>
        </select>
        <input id="guestLinkTurnLimitInput" type="number" min="1" max="200" value="20" placeholder="每日轮数上限（默认20）" />
      </div>
      <button type="button" class="btn btn-primary" ${gl.creating ? 'disabled' : ''} data-action="create-guest-link">${gl.creating ? '生成中…' : '生成访客链接'}</button>
    </div>
    ${createdHtml}
    <div class="tasks-section-head">
      <span>已创建链接（${gl.items.length}）</span>
      <button type="button" class="btn btn-xs" ${gl.loading ? 'disabled' : ''} data-action="refresh-guest-links">${gl.loading ? '刷新中…' : '刷新'}</button>
    </div>
    ${listHtml}
  `;
}

async function loadGuestLinksData() {
  if (appState.isGuest) return;
  const gl = appState.guestLinks;
  gl.loading = true;
  gl.error = '';
  if (appState.activeDrawer === 'guest-links') renderDrawer('guest-links', { fromRefresh: true });
  try {
    const res = await api('/api/guest-links', { timeoutMs: 15_000 });
    if (!res?.ok) {
      gl.error = res?.error || '请求未成功';
      return;
    }
    gl.items = Array.isArray(res.links) ? res.links : [];
    gl.loaded = true;
  } catch (err) {
    if (err?.message !== 'Unauthorized') {
      gl.error = err?.message || '加载失败';
    }
  } finally {
    gl.loading = false;
    if (appState.activeDrawer === 'guest-links') renderDrawer('guest-links', { fromRefresh: true });
  }
}

async function createGuestLinkFromDrawer() {
  const gl = appState.guestLinks;
  if (appState.isGuest || gl.creating) return;
  const labelEl = document.getElementById('guestLinkLabelInput');
  const ttlEl = document.getElementById('guestLinkTtlSelect');
  const limitEl = document.getElementById('guestLinkTurnLimitInput');
  const label = String(labelEl?.value || '').trim() || '访客协助群';
  const ttlHours = Number(ttlEl?.value || 24) || 24;
  const dailyTurnLimit = Number.parseInt(String(limitEl?.value || '20'), 10) || 20;
  gl.creating = true;
  if (appState.activeDrawer === 'guest-links') renderDrawer('guest-links', { fromRefresh: true });
  try {
    const res = await api('/api/guest-links', {
      method: 'POST',
      body: JSON.stringify({ label, ttlHours, dailyTurnLimit }),
      timeoutMs: 15_000
    });
    if (appState.isGuest) return;
    if (!res?.ok) {
      showToast(`生成访客链接失败：${res?.error || '请求未成功'}`, 'error', 4000);
      return;
    }
    gl.created = {
      linkId: res.linkId,
      roomId: res.roomId,
      token: res.token,
      passcode: res.passcode,
      shareUrl: res.shareUrl,
      expiresAt: res.expiresAt
    };
    if (res.room?.room_id) {
      gl.lastCreatedRoomId = res.room.room_id;
      if (!appState.rooms.some(room => room.room_id === res.room.room_id)) {
        appState.rooms.push(res.room);
        renderSidebar();
      }
    }
    showToast(`已生成 ${ttlHours}h 访客沙箱链接与 6 位口令`, 'ok', 3200);
    await loadGuestLinksData();
  } catch (err) {
    if (err?.message !== 'Unauthorized') {
      showToast(`生成访客链接失败：${err?.message || '网络异常'}`, 'error', 4000);
    }
  } finally {
    gl.creating = false;
    if (appState.activeDrawer === 'guest-links') renderDrawer('guest-links', { fromRefresh: true });
  }
}

async function revokeGuestLinkFromDrawer(linkId) {
  const id = String(linkId || '').trim();
  const gl = appState.guestLinks;
  if (appState.isGuest || !id || gl.revokingIds.has(id)) return;
  gl.revokingIds.add(id);
  if (appState.activeDrawer === 'guest-links') renderDrawer('guest-links', { fromRefresh: true });
  try {
    const res = await api(`/api/guest-links/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      body: '{}',
      timeoutMs: 15_000
    });
    if (!res?.ok) {
      showToast(`吊销失败：${res?.error || '请求未成功'}`, 'error', 3600);
      return;
    }
    if (gl.created?.linkId === id) gl.created = null;
    showToast('已立即吊销该访客链接并切断活跃连接', 'ok', 2800);
    await loadGuestLinksData();
  } catch (err) {
    if (err?.message !== 'Unauthorized') {
      showToast(`吊销失败：${err?.message || '网络异常'}`, 'error', 3600);
    }
  } finally {
    gl.revokingIds.delete(id);
    if (appState.activeDrawer === 'guest-links') renderDrawer('guest-links', { fromRefresh: true });
  }
}

function fillDiagTemplateIntoDraft(templateId) {
  const tpl = GUEST_DIAG_TEMPLATES.find(t => t.id === templateId);
  if (!tpl) return;
  const input = document.getElementById('chatInput');
  if (input) {
    const existing = String(input.value || '');
    input.value = existing.trim() ? `${existing.trimEnd()}\n\n${tpl.text}` : tpl.text;
    saveRoomDraft(appState.activeRoom, input.value);
    autoResizeChatInput();
    renderDraftTargets();
    input.focus?.();
  }
  closeDrawer();
  showToast('已填入输入框草稿，确认脱敏后手动发送', 'ok', 2600);
}

async function guestLogout() {
  let confirmed = false;
  try {
    const res = await fetch('/api/guest/logout', { method: 'POST', credentials: 'same-origin' });
    confirmed = res.ok && (await res.json())?.ok === true;
  } catch {}
  if (!confirmed) {
    showToast('访客退出未获确认，请重试', 'error');
    return;
  }
  appState.isGuest = false;
  appState.principal = null;
  setPageLoadState('login');
  stopAllRealtime();
  renderPrincipalModeUi();
  setAuthMode('guest');
  document.getElementById('loginOverlay')?.classList.add('show');
}

function getPcConsoleRoomOptions() {
  const defaults = [
    { room_id: 'main', label: '总群 · 团队大厅' },
    { room_id: 'dev', label: '开发协作' },
    { room_id: 'creative', label: '创意工坊' }
  ];
  const seen = new Set();
  const options = [];
  const roomMap = new Map();
  for (const r of (appState.rooms || [])) {
    if (r && r.room_id) roomMap.set(String(r.room_id), r);
  }
  for (const def of defaults) {
    const existing = roomMap.get(def.room_id);
    if (!existing) continue;
    const label = existing?.short_title || existing?.title || def.label;
    options.push({ room_id: def.room_id, label });
    seen.add(def.room_id);
  }
  const activeGuestRooms = appState.pcConsoleStatus?.guestLinks?.activeRooms;
  for (const r of (appState.rooms || [])) {
    const rid = String(r?.room_id || '').trim();
    if (!rid || seen.has(rid)) continue;
    const isGuestRoom = Boolean(
      r?.isGuest ||
      r?.is_guest ||
      r?.roomKind === 'guest_sandbox' ||
      r?.room_kind === 'guest_sandbox' ||
      r?.kind === 'guest' ||
      rid.startsWith('guest_')
    );
    if (isGuestRoom) continue;
    const baseLabel = r.short_title || r.title || rid;
    options.push({ room_id: rid, label: baseLabel });
    seen.add(rid);
  }
  if (Array.isArray(activeGuestRooms)) {
    for (const gr of activeGuestRooms) {
      const rid = String(gr?.room_id || '').trim();
      if (!rid || seen.has(rid)) continue;
      const baseLabel = gr.short_title || gr.label || rid;
      options.push({ room_id: rid, label: `${baseLabel} [访客]` });
      seen.add(rid);
    }
  }
  return options;
}

function renderPcConsoleRoomOptionsHtml(selectedRoomId) {
  return getPcConsoleRoomOptions().map(opt => (
    `<option value="${esc(opt.room_id)}"${opt.room_id === selectedRoomId ? ' selected' : ''}>${esc(opt.label)}</option>`
  )).join('');
}

function getPcConsoleSelectedRoomId() {
  const options = getPcConsoleRoomOptions();
  const selectEl = document.getElementById('pcPushRoomSelect');
  const fromEl = String(selectEl?.value || '').trim();
  if (fromEl && options.some(o => o.room_id === fromEl)) return fromEl;
  if (appState.pcConsolePushRoomId && options.some(o => o.room_id === appState.pcConsolePushRoomId)) {
    return appState.pcConsolePushRoomId;
  }
  if (options.some(o => o.room_id === appState.activeRoom)) return appState.activeRoom;
  if (options.some(o => o.room_id === 'main')) return 'main';
  return options[0]?.room_id || '';
}

function syncPcPushRoomSelectOptions() {
  const selectEl = document.getElementById('pcPushRoomSelect');
  if (!selectEl) return;
  const options = getPcConsoleRoomOptions();
  const sig = options.map(o => `${o.room_id}:${o.label}`).join('|');
  const prevVal = String(selectEl.value || appState.pcConsolePushRoomId || '').trim();
  const chosenVal = options.some(o => o.room_id === prevVal)
    ? prevVal
    : (options.some(o => o.room_id === appState.activeRoom)
        ? appState.activeRoom
        : (options.some(o => o.room_id === 'main') ? 'main' : (options[0]?.room_id || '')));
  if (selectEl.dataset?.optionsSig !== sig || !String(selectEl.innerHTML || '').trim()) {
    selectEl.innerHTML = renderPcConsoleRoomOptionsHtml(chosenVal);
    if (selectEl.dataset) selectEl.dataset.optionsSig = sig;
  }
  selectEl.value = chosenVal;
  appState.pcConsolePushRoomId = chosenVal;
  updatePcDropZoneTargetLabel();
}

function getPcConsoleSelectedRoomLabel() {
  const selectedId = getPcConsoleSelectedRoomId();
  const options = getPcConsoleRoomOptions();
  const hit = options.find(o => o.room_id === selectedId);
  return String(hit?.label || selectedId || '总群').replace(/^访客群 · /, '').trim();
}

function updatePcDropZoneTargetLabel() {
  const titleEl = document.getElementById('pcDropZoneTitle');
  const dzEl = document.getElementById('pcDropZone');
  const targetLabel = getPcConsoleSelectedRoomLabel();
  const text = `拖入或点击选择文件，直接发到「${targetLabel}」`;
  if (titleEl) titleEl.textContent = text;
  if (dzEl && typeof dzEl.setAttribute === 'function') {
    dzEl.setAttribute('aria-label', text);
  }
}

function renderPcConsoleDashboardHtml() {
  const st = appState.pcConsoleStatus;
  if (!st && appState.pcConsoleLoading) {
    return '<div class="tasks-card-sub">正在检测本机状态…</div>';
  }
  if (!st && appState.pcConsoleError) {
    return `<div class="pc-health-bar is-danger"><div class="pc-health-main"><span class="pc-health-dot" aria-hidden="true"></span><span class="pc-health-text">状态加载失败：${esc(appState.pcConsoleError)}</span></div></div>`;
  }
  if (!st) {
    return '<div class="tasks-card-sub">尚未获取控制台状态，请点击刷新。</div>';
  }
  const gw = st.gateway || {};
  const tn = st.tunnel || {};
  const lk = st.localKnowledge || {};
  const gr = st.gmailReceiver || {};
  const gpu = st.gpu || {};
  const wg = st.wowGuard || {};
  const gl = st.guestLinks || {};
  const apk = st.apk || {};

  const tunnelOk = Boolean(tn.running);
  const tunnelBadgeText = tunnelOk
    ? '已连接'
    : (tn.state === 'connected' ? '未运行（状态陈旧）' : (tn.state || '未连接'));
  const lkOk = Boolean(lk.reachable);
  const grStatusStr = String(gr.status || '').toLowerCase();
  const grOk = Boolean(gr.available || grStatusStr === 'running');
  const grConfigured = gr.configured !== undefined
    ? Boolean(gr.configured)
    : (grStatusStr !== '' && grStatusStr !== 'not_configured' && grStatusStr !== 'unavailable');
  const grBadgeText = grOk
    ? (gr.status || '正常')
    : (grConfigured ? (gr.status || '未运行') : '未配置（可选）');
  const wowRunning = Boolean(wg.running);
  const wowUnknown = !wowRunning && Boolean(wg.unknown);
  const wowTileCls = wowRunning ? 'is-danger' : (wowUnknown ? 'is-warn' : '');
  const wowText = wowRunning ? '游戏运行中（0-VRAM 保护）' : (wowUnknown ? '状态未知（保守护栏）' : '未运行（安全空闲）');
  const gpuText = gpu.available
    ? `${gpu.name || 'NVIDIA GPU'}`
    : '未检测到 GPU / CI 回退';
  const gpuSub = gpu.available
    ? `显存 ${gpu.memoryUsedMiB ?? 0} / ${gpu.memoryTotalMiB ?? 0} MiB · 利用率 ${gpu.utilizationPct ?? 0}%`
    : '仅运行 0-VRAM 只读探测';
  const remoteDomain = tn.httpsUrl || gw.remoteDomain || PC_CONSOLE_DEFAULT_REMOTE_DOMAIN || '';
  const remoteDomainDisplay = remoteDomain || '未配置远程域名（仅本机回环）';
  const apkStaged = apk.stagedRelease || apk.stagedDebug ? '已预置安装包' : '未预置';
  const checkedStr = st.checkedAt ? (fmtTime(st.checkedAt) || String(st.checkedAt)) : '-';

  const alerts = [];
  if (appState.pcConsoleError) alerts.push(`刷新异常：${appState.pcConsoleError}`);
  if (wowRunning) alerts.push('游戏运行中（后台 0-VRAM 护栏生效）');
  else if (wowUnknown) alerts.push('游戏护栏状态未知');
  if (!tunnelOk) alerts.push('公网隧道未连接');
  if (!lkOk) alerts.push('知识库服务离线');
  if (grConfigured && !grOk) alerts.push('收件服务未运行');

  const hasDanger = Boolean(wowRunning || appState.pcConsoleError || !lkOk);
  const hasWarn = !hasDanger && alerts.length > 0;
  const healthCls = hasDanger ? 'is-danger' : (hasWarn ? 'is-warn' : '');
  const summaryText = alerts.length > 0
    ? `需关注：${alerts.join(' · ')}`
    : `全部正常 · 本机与公网在线 · 0-VRAM 空闲`;

  return `
    <div class="pc-health-bar ${healthCls}">
      <div class="pc-health-main">
        <span class="pc-health-dot" aria-hidden="true"></span>
        <span class="pc-health-text" title="${esc(summaryText)}">${esc(summaryText)}</span>
      </div>
      <span style="font-size:11px;color:var(--muted);flex-shrink:0;">${esc(checkedStr)}</span>
    </div>
    <details class="pc-details-fold"${alerts.length > 0 ? ' open' : ''}>
      <summary><span>运行详情（服务 / PID / 显存 / APK）</span><span aria-hidden="true">▾</span></summary>
      <div class="pc-status-grid">
        <div class="pc-stat-tile">
          <div class="pc-stat-head"><span class="pc-stat-label">网关服务</span><span class="badge badge-ok">运行中</span></div>
          <div class="pc-stat-val">PID ${esc(gw.pid ?? '-')} · :${esc(gw.port ?? 18980)}</div>
          <div class="pc-stat-sub">SSE ${esc(gw.sseClients ?? 0)}（主 ${esc(gw.ownerSseClients ?? 0)} / 访 ${esc(gw.guestSseClients ?? 0)}）</div>
        </div>
        <div class="pc-stat-tile ${tunnelOk ? '' : 'is-warn'}">
          <div class="pc-stat-head"><span class="pc-stat-label">Cloudflare 隧道</span><span class="badge ${tunnelOk ? 'badge-ok' : 'badge-locked'}">${esc(tunnelBadgeText)}</span></div>
          <div class="pc-stat-val">${esc(remoteDomainDisplay)}</div>
          <div class="pc-stat-sub">cloudflared PID ${esc(tn.cloudflaredPid ?? '-')}</div>
        </div>
        <div class="pc-stat-tile ${lkOk ? '' : 'is-warn'}">
          <div class="pc-stat-head"><span class="pc-stat-label">local_knowledge</span><span class="badge ${lkOk ? 'badge-ok' : 'badge-danger'}">${lkOk ? '在线' : '离线'}</span></div>
          <div class="pc-stat-val">127.0.0.1:${esc(lk.port ?? 18975)}</div>
          <div class="pc-stat-sub">零显存 FTS5 知识库守护</div>
        </div>
        <div class="pc-stat-tile">
          <div class="pc-stat-head"><span class="pc-stat-label">邮件接收器（可选）</span><span class="badge ${grOk ? 'badge-ok' : 'badge-locked'}">${esc(grBadgeText)}</span></div>
          <div class="pc-stat-val">${esc(gr.name || 'MyAITeam-Mail-Receiver')}</div>
          <div class="pc-stat-sub">只读状态核查</div>
        </div>
        <div class="pc-stat-tile">
          <div class="pc-stat-head"><span class="pc-stat-label">GPU / 显存</span><span class="badge ${gpu.available ? 'badge-ok' : 'badge-locked'}">${gpu.available ? '0-VRAM' : 'N/A'}</span></div>
          <div class="pc-stat-val">${esc(gpuText)}</div>
          <div class="pc-stat-sub">${esc(gpuSub)}</div>
        </div>
        <div class="pc-stat-tile ${wowTileCls}">
          <div class="pc-stat-head"><span class="pc-stat-label">200ms 游戏显存护栏</span><span class="badge ${wowRunning ? 'badge-danger' : (wowUnknown ? 'badge-locked' : 'badge-ok')}">${wowRunning ? '保护中' : (wowUnknown ? '未知' : '空闲')}</span></div>
          <div class="pc-stat-val">${esc(wowText)}</div>
          <div class="pc-stat-sub">${Array.isArray(wg.matched) && wg.matched.length ? `命中：${esc(wg.matched.join(', '))}` : '未检测到游戏进程'}</div>
        </div>
        <div class="pc-stat-tile">
          <div class="pc-stat-head"><span class="pc-stat-label">访客沙箱</span><span class="badge badge-ok">${esc(gl.activeCount ?? 0)} 生效</span></div>
          <div class="pc-stat-val">活跃链接 ${esc(gl.activeCount ?? 0)}</div>
          <div class="pc-stat-sub">可推送至已激活访客群</div>
        </div>
        <div class="pc-stat-tile">
          <div class="pc-stat-head"><span class="pc-stat-label">Android APK</span><span class="badge badge-ok">v${esc(apk.versionName || '-')}</span></div>
          <div class="pc-stat-val">Code ${esc(apk.versionCode ?? '-')} · ${esc(apkStaged)}</div>
          <div class="pc-stat-sub">最近探测 ${esc(checkedStr)}${st.cached ? '（缓存）' : ''}</div>
        </div>
      </div>
    </details>
  `;
}

function renderPcConsoleDropboxHtml() {
  const st = appState.pcConsoleStatus;
  const files = Array.isArray(st?.dropbox?.files) ? st.dropbox.files : [];
  const dirLabel = st?.dropbox?.dirName || 'dropbox';
  const targetLabel = getPcConsoleSelectedRoomLabel();
  if (!files.length) {
    return `<div class="tasks-card-sub">待发目录（<code>${esc(dirLabel)}</code>）暂无文件。</div>`;
  }
  return files.map(f => {
    const name = String(f?.name || '');
    const busy = appState.pcConsolePushingDropbox.has(name);
    const sizeText = formatByteSize(f?.size) || '0 B';
    const timeText = f?.mtimeMs ? fmtTime(f.mtimeMs) : '';
    const actionLabel = busy ? '发送中…' : `发到「${targetLabel}」`;
    return `
      <div class="pc-queue-row">
        <div class="pc-queue-info">
          <div class="pc-queue-name" title="${esc(name)}">${esc(name)}</div>
          <div class="pc-queue-meta">${esc([sizeText, timeText].filter(Boolean).join(' · '))}</div>
        </div>
        <button type="button" class="btn btn-xs btn-primary" ${busy ? 'disabled' : ''} data-action="pc-push-dropbox" data-file-name="${esc(name)}">${esc(actionLabel)}</button>
      </div>
    `;
  }).join('');
}

function updatePcUploadProgressUi() {
  const wrap = document.getElementById('pcUploadProgressWrap');
  const bar = document.getElementById('pcUploadProgressBar');
  const textEl = document.getElementById('pcUploadProgressText');
  if (!wrap) return;
  const u = appState.pcConsoleUpload;
  const show = Boolean(u.active || u.statusText || u.error);
  wrap.hidden = !show;
  if (show) wrap.classList?.remove('hidden');
  else wrap.classList?.add('hidden');
  const pct = Math.max(0, Math.min(100, Math.round(Number(u.pct || 0))));
  if (bar && bar.style) {
    bar.style.width = `${pct}%`;
  }
  if (textEl) {
    if (u.error) {
      textEl.textContent = `推送失败：${u.error}`;
    } else if (u.active) {
      const loadedStr = formatByteSize(u.loaded) || `${u.loaded} B`;
      const totalStr = formatByteSize(u.total) || `${u.total} B`;
      textEl.textContent = `${u.fileName || '文件'} · ${pct}% (${loadedStr} / ${totalStr})`;
    } else {
      textEl.textContent = u.statusText || '';
    }
  }
}

function getPcDesktopNotifyStatusText() {
  if (typeof Notification !== 'function') return '当前环境不支持 Notification API';
  if (appState.desktopNotifyEnabled && Notification.permission === 'granted') {
    return '已开启（仅窗口失焦时提醒新回复与操作卡）';
  }
  if (Notification.permission === 'denied') return '浏览器已拒绝通知权限';
  return '未开启（点击开启并授权浏览器通知）';
}

function updatePcDesktopNotifyUi() {
  const btn = document.getElementById('pcDesktopNotifyBtn');
  const statusEl = document.getElementById('pcDesktopNotifyStatus');
  if (btn) {
    btn.textContent = appState.desktopNotifyEnabled ? '已开启通知' : '开启桌面通知';
    if (appState.desktopNotifyEnabled) btn.classList?.add('btn-primary');
    else btn.classList?.remove('btn-primary');
  }
  if (statusEl) {
    statusEl.textContent = getPcDesktopNotifyStatusText();
  }
}

function updatePcConsoleDynamicUi() {
  const dashEl = document.getElementById('pcConsoleDashboard');
  if (dashEl) dashEl.innerHTML = renderPcConsoleDashboardHtml();
  const dropboxEl = document.getElementById('pcConsoleDropboxList');
  if (dropboxEl) dropboxEl.innerHTML = renderPcConsoleDropboxHtml();
  const refreshBtn = document.getElementById('pcConsoleRefreshBtn');
  if (refreshBtn) {
    refreshBtn.disabled = Boolean(appState.pcConsoleLoading);
    refreshBtn.textContent = appState.pcConsoleLoading ? '刷新中…' : '刷新状态';
  }
  const guestCountEl = document.getElementById('pcConsoleGuestCount');
  if (guestCountEl) {
    guestCountEl.textContent = String(Number(appState.pcConsoleStatus?.guestLinks?.activeCount ?? 0));
  }
  syncPcPushRoomSelectOptions();
  updatePcDesktopNotifyUi();
  const u = appState.pcConsoleUpload;
  if (u.active || u.statusText || u.error) {
    updatePcUploadProgressUi();
  }
}

function renderPcConsoleShellHtml() {
  const selectedRoomId = getPcConsoleSelectedRoomId();
  const options = getPcConsoleRoomOptions();
  const optionsSig = options.map(o => `${o.room_id}:${o.label}`).join('|');
  const roomOptionsHtml = options.map(opt => (
    `<option value="${esc(opt.room_id)}"${opt.room_id === selectedRoomId ? ' selected' : ''}>${esc(opt.label)}</option>`
  )).join('');
  const guestCount = Number(appState.pcConsoleStatus?.guestLinks?.activeCount ?? 0);
  const notifyStatusText = getPcDesktopNotifyStatusText();
  const targetLabel = String(
    options.find(o => o.room_id === selectedRoomId)?.label || selectedRoomId || '总群'
  ).replace(/^访客群 · /, '').trim();
  const dropZoneLabel = `拖入或点击选择文件，直接发到「${targetLabel}」`;

  return `
    <div class="panel-card pc-console-section">
      <div class="pc-console-head">
        <span class="pc-console-title">运行状态</span>
        <button id="pcConsoleRefreshBtn" type="button" class="btn btn-xs" ${appState.pcConsoleLoading ? 'disabled' : ''} data-action="pc-refresh-status">${appState.pcConsoleLoading ? '刷新中…' : '刷新状态'}</button>
      </div>
      <div id="pcConsoleDashboard">${renderPcConsoleDashboardHtml()}</div>
    </div>
    <div class="panel-card pc-console-section">
      <div class="pc-console-title">发文件到手机</div>
      <div class="pc-push-form">
        <label class="pc-push-field-label">目标群聊
          <select id="pcPushRoomSelect" data-action="pc-room-select" data-options-sig="${esc(optionsSig)}" aria-label="目标群聊">${roomOptionsHtml}</select>
        </label>
        <label class="pc-push-field-label">附言（可选）
          <input id="pcPushCaptionInput" type="text" maxlength="200" placeholder="例如：设计稿或待审文件…" />
        </label>
        <div id="pcDropZone" class="pc-dropzone" data-dropzone="pc-push" data-action="pc-pick-file" role="button" tabindex="0" aria-label="${esc(dropZoneLabel)}">
          <div id="pcDropZoneTitle" class="pc-dropzone-title">${esc(dropZoneLabel)}</div>
          <div class="pc-dropzone-sub">上限 500 MB，禁止脚本与可执行文件</div>
        </div>
        <input id="pcPushFileInput" type="file" data-action="pc-file-input" hidden />
      </div>
      <div id="pcUploadProgressWrap" class="pc-upload-progress-wrap hidden" hidden>
        <div class="pc-progress-track">
          <div id="pcUploadProgressBar" class="pc-progress-fill" style="width:0%;"></div>
        </div>
        <div id="pcUploadProgressText" class="pc-progress-text"></div>
      </div>
    </div>
    <div class="panel-card pc-console-section">
      <div class="pc-console-head">
        <span class="pc-console-title">待发文件队列（dropbox）</span>
      </div>
      <div id="pcConsoleDropboxList" class="pc-queue-list">${renderPcConsoleDropboxHtml()}</div>
    </div>
    <div class="panel-card pc-console-section">
      <div class="pc-console-title">常用操作</div>
      <div class="pc-actions-grid">
        <button type="button" class="btn btn-xs" data-action="pc-copy-remote-url">复制公网域名</button>
        <button type="button" class="btn btn-xs" data-action="pc-open-guest-links">打开访客沙箱（<span id="pcConsoleGuestCount">${esc(guestCount)}</span>）</button>
        <button type="button" class="btn btn-xs" data-action="pc-run-routine" data-routine-id="shadow-memory-sync">只读同步共同记忆</button>
        <button type="button" class="btn btn-xs" data-action="pc-run-routine" data-routine-id="quota-health-check">零额度配额自检</button>
      </div>
      <div class="pc-notify-row">
        <div class="pc-notify-meta">
          <span style="font-size:12.5px;font-weight:600;">桌面系统通知</span>
          <span id="pcDesktopNotifyStatus" style="font-size:11px;color:var(--muted);">${esc(notifyStatusText)}</span>
        </div>
        <button id="pcDesktopNotifyBtn" type="button" class="btn btn-xs ${appState.desktopNotifyEnabled ? 'btn-primary' : ''}" data-action="pc-toggle-notify">${appState.desktopNotifyEnabled ? '已开启通知' : '开启桌面通知'}</button>
      </div>
    </div>
  `;
}

async function loadPcConsoleStatus({ refresh = false } = {}) {
  if (!isPcConsoleAllowed()) return null;
  appState.pcConsoleLoading = true;
  appState.pcConsoleError = '';
  if (appState.activeDrawer === 'pc-console') {
    updatePcConsoleDynamicUi();
  }
  try {
    const path = refresh ? '/api/desktop/console-status?refresh=1' : '/api/desktop/console-status';
    const res = await api(path, { timeoutMs: 15_000 });
    if (!res?.ok) {
      appState.pcConsoleError = res?.error || `HTTP ${res?._httpStatus || 500}`;
      return null;
    }
    appState.pcConsoleStatus = res;
    return res;
  } catch (err) {
    if (err?.message !== 'Unauthorized') {
      appState.pcConsoleError = err?.message || '状态探测失败';
    }
    return null;
  } finally {
    appState.pcConsoleLoading = false;
    if (appState.activeDrawer === 'pc-console') {
      updatePcConsoleDynamicUi();
    }
  }
}

function pcPushReplyError(reply, status) {
  const httpOk = Number.isInteger(status) && status >= 200 && status < 300;
  if (httpOk && reply?.ok === true) return '';
  if (typeof reply?.error === 'string' && reply.error) return reply.error;
  return !httpOk && Number.isInteger(status) ? `HTTP ${status}` : '未收到服务端推送成功确认';
}

async function uploadFileToPcConsole(file) {
  if (!isPcConsoleAllowed()) {
    showToast('电脑控制台仅限本机桌面端环回访问', 'warn', 3200);
    return;
  }
  if (appState.pcConsoleUpload.active) {
    showToast('已有文件正在推送，请稍候', 'warn', 2600);
    return;
  }
  const size = Number(file?.size || 0);
  const fileName = String(file?.name || '').trim() || 'upload.bin';
  if (!file || !Number.isFinite(size) || size <= 0) {
    showToast('不能推送空文件（0 字节）', 'warn', 3000);
    return;
  }
  if (size > MAX_PC_PUSH_BYTES) {
    showToast('文件超过 500 MB 大小限制', 'error', 3600);
    return;
  }
  if (DANGEROUS_PC_PUSH_EXT_RE.test(fileName)) {
    showToast('安全策略禁止推送可执行或脚本文件', 'error', 3600);
    return;
  }
  const roomId = getPcConsoleSelectedRoomId();
  if (!roomId) {
    showToast('请选择目标群聊后再推送文件', 'warn', 3000);
    return;
  }
  const captionEl = document.getElementById('pcPushCaptionInput');
  const captionValue = captionEl?.value;
  const caption = String(captionValue || '').trim();
  const url = `/api/desktop/push-file?roomId=${encodeURIComponent(roomId)}${caption ? `&caption=${encodeURIComponent(caption)}` : ''}`;
  const encodedName = encodeURIComponent(fileName);
  const rawType = String(file?.type || '').trim();
  const baseType = rawType.split(';')[0].trim().toLowerCase();
  const contentType = (!rawType || baseType === 'application/json' || baseType === 'multipart/form-data')
    ? 'application/octet-stream'
    : rawType;

  appState.pcConsoleUpload = {
    active: true,
    fileName,
    pct: 0,
    loaded: 0,
    total: size,
    statusText: '',
    error: ''
  };
  updatePcUploadProgressUi();

  const onSuccess = (res) => {
    appState.pcConsoleUpload = {
      active: false,
      fileName,
      pct: 100,
      loaded: size,
      total: size,
      statusText: `已推送：${fileName} -> ${roomId}${res?.deduped ? '（去重复用）' : ''}`,
      error: ''
    };
    if (captionEl && document.getElementById('pcPushCaptionInput') === captionEl && captionEl.value === captionValue) {
      captionEl.value = '';
    }
    updatePcUploadProgressUi();
    showToast(`已推送 ${fileName} 到群聊 ${roomId}`, 'ok', 3000);
    void loadPcConsoleStatus({ refresh: true });
    void pollDeltaSync();
  };

  const onFailure = (errMsg) => {
    appState.pcConsoleUpload = {
      active: false,
      fileName,
      pct: 0,
      loaded: 0,
      total: size,
      statusText: '',
      error: errMsg || '推送失败'
    };
    updatePcUploadProgressUi();
    showToast(`推送失败：${errMsg || '推送失败'}`, 'error', 4000);
  };

  if (typeof XMLHttpRequest === 'function') {
    await new Promise(resolve => {
      try {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url, true);
        xhr.withCredentials = true;
        xhr.setRequestHeader('X-File-Name', encodedName);
        xhr.setRequestHeader('Content-Type', contentType);
        xhr.upload?.addEventListener?.('progress', evt => {
          const total = Number(evt?.total || size) || size;
          const loaded = Number(evt?.loaded || 0);
          const pct = evt?.lengthComputable !== false && total > 0
            ? Math.min(100, Math.round((loaded / total) * 100))
            : appState.pcConsoleUpload.pct;
          appState.pcConsoleUpload.loaded = loaded;
          appState.pcConsoleUpload.total = total;
          appState.pcConsoleUpload.pct = pct;
          updatePcUploadProgressUi();
        });
        xhr.addEventListener('load', () => {
          if (xhr.status === 401) {
            lastAuthError = true;
            stopAllRealtime();
            document.getElementById('loginOverlay')?.classList.add('show');
            onFailure('未授权，请重新登录');
            resolve();
            return;
          }
          const parsed = safeJsonParse(String(xhr.responseText || ''), null);
          const error = pcPushReplyError(parsed, xhr.status);
          if (error) onFailure(error);
          else onSuccess(parsed);
          resolve();
        });
        xhr.addEventListener('error', () => {
          onFailure('网络传输异常');
          resolve();
        });
        xhr.addEventListener('abort', () => {
          onFailure('推送已取消');
          resolve();
        });
        xhr.send(file);
      } catch (err) {
        onFailure(err?.message || '上传初始化失败');
        resolve();
      }
    });
    return;
  }

  try {
    const res = await api(url, {
      method: 'POST',
      headers: {
        'X-File-Name': encodedName,
        'Content-Type': contentType
      },
      body: file,
      timeoutMs: 120_000
    });
    const error = pcPushReplyError(res, res?._httpStatus);
    if (error) {
      onFailure(error);
      return;
    }
    onSuccess(res);
  } catch (err) {
    onFailure(err?.message === 'Unauthorized' ? '未授权，请重新登录' : (err?.message || '推送失败'));
  }
}

async function pushDropboxFile(fileName) {
  const name = String(fileName || '').trim();
  if (!name || !isPcConsoleAllowed()) return;
  if (appState.pcConsolePushingDropbox.has(name)) return;
  const roomId = getPcConsoleSelectedRoomId();
  if (!roomId) {
    showToast('请选择目标群聊后再推送文件', 'warn', 3000);
    return;
  }
  const captionEl = document.getElementById('pcPushCaptionInput');
  const captionValue = captionEl?.value;
  const caption = String(captionValue || '').trim();
  appState.pcConsolePushingDropbox.add(name);
  if (appState.activeDrawer === 'pc-console') updatePcConsoleDynamicUi();
  try {
    const res = await api('/api/desktop/push-file', {
      method: 'POST',
      body: JSON.stringify({ dropboxFileName: name, roomId, caption }),
      timeoutMs: 30_000
    });
    const error = pcPushReplyError(res, res?._httpStatus);
    if (error) {
      showToast(`推送失败：${error}`, 'error', 3600);
      return;
    }
    if (captionEl && document.getElementById('pcPushCaptionInput') === captionEl && captionEl.value === captionValue) {
      captionEl.value = '';
    }
    showToast(`已从待推目录推送 ${name} 至 ${roomId}`, 'ok', 3000);
    void loadPcConsoleStatus({ refresh: true });
    void pollDeltaSync();
  } catch (err) {
    const error = err?.message === 'Unauthorized' ? '未授权，请重新登录' : (err?.message || '网络异常');
    showToast(`推送失败：${error}`, 'error', 3600);
  } finally {
    appState.pcConsolePushingDropbox.delete(name);
    if (appState.activeDrawer === 'pc-console') updatePcConsoleDynamicUi();
  }
}

async function runPcConsoleRoutine(routineId, btnEl = null) {
  const id = String(routineId || '').trim();
  if (!id || !isPcConsoleAllowed()) return;
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await api(`/api/routines/${encodeURIComponent(id)}/run`, {
      method: 'POST',
      body: '{}'
    });
    if (!res?.ok) {
      showToast(`例程执行失败：${res?.error || '未知错误'}`, 'error');
    } else {
      showToast(`已触发后台例程：${id}`, 'ok');
    }
    await refreshState({ preserveScroll: true });
  } catch (err) {
    if (err?.message !== 'Unauthorized') showToast(`例程异常：${err?.message || '网络异常'}`, 'error');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function toggleDesktopNotifications() {
  if (appState.desktopNotifyEnabled) {
    appState.desktopNotifyEnabled = false;
    try { localStorage.setItem(DESKTOP_NOTIFY_STORAGE_KEY, '0'); } catch {}
    updatePcDesktopNotifyUi();
    showToast('已关闭桌面系统通知', 'ok', 2200);
    return;
  }
  if (typeof Notification !== 'function') {
    showToast('当前环境不支持桌面系统通知', 'warn', 2800);
    return;
  }
  let perm = Notification.permission;
  if (perm === 'default' && typeof Notification.requestPermission === 'function') {
    try {
      perm = await Notification.requestPermission();
    } catch {
      perm = 'denied';
    }
  }
  if (perm !== 'granted') {
    appState.desktopNotifyEnabled = false;
    try { localStorage.setItem(DESKTOP_NOTIFY_STORAGE_KEY, '0'); } catch {}
    updatePcDesktopNotifyUi();
    showToast('未授予桌面通知权限', 'warn', 3000);
    return;
  }
  appState.desktopNotifyEnabled = true;
  try { localStorage.setItem(DESKTOP_NOTIFY_STORAGE_KEY, '1'); } catch {}
  updatePcDesktopNotifyUi();
  showToast('已开启桌面系统通知（仅窗口失焦时提醒）', 'ok', 2600);
}

function isWindowUnfocusedForNotify() {
  if (typeof document !== 'object' || !document) return false;
  if (document.visibilityState === 'hidden') return true;
  if (typeof document.hasFocus === 'function') {
    try {
      return !document.hasFocus();
    } catch {
      return false;
    }
  }
  return false;
}

function maybeNotifyDesktopEvent({ key, title, body, roomId = '' }) {
  if (!appState.desktopNotifyEnabled || appState.isGuest) return false;
  if (typeof Notification !== 'function' || Notification.permission !== 'granted') return false;
  if (!isWindowUnfocusedForNotify()) return false;
  const dedupKey = String(key || '').trim();
  if (!dedupKey || appState.notifiedEventKeys.has(dedupKey)) return false;
  appState.notifiedEventKeys.add(dedupKey);
  if (appState.notifiedEventKeys.size > 200) {
    const oldest = appState.notifiedEventKeys.values().next().value;
    if (oldest !== undefined) appState.notifiedEventKeys.delete(oldest);
  }
  try {
    const notif = new Notification(String(title || '我的AI小队'), {
      body: String(body || ''),
      icon: '/avatars/chief.png',
      tag: dedupKey
    });
    notif.addEventListener?.('click', () => {
      try {
        if (typeof window === 'object' && typeof window.focus === 'function') {
          window.focus();
        }
      } catch {}
      if (roomId && appState.rooms.some(r => r.room_id === roomId)) {
        selectRoom(roomId);
      }
      try { notif.close?.(); } catch {}
    });
    return true;
  } catch {
    return false;
  }
}

function notifyForIncomingMessage(msg) {
  if (!msg || appState.isGuest) return;
  if (msg.sender_kind === 'agent') {
    const sender = msg.sender_name || msg.display_name || msg.role_id || '团队成员';
    const snippet = String(msg.content || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    maybeNotifyDesktopEvent({
      key: `msg:${msg.seq}`,
      title: `${sender} 发来新回复`,
      body: snippet || '请查看群聊消息',
      roomId: msg.room_id || ''
    });
  } else if (msg.sender_kind === 'action_card') {
    const actionId = msg.meta?.actionId || msg.meta?.action_id || msg.action_id || msg.seq;
    const snippet = String(msg.meta?.title || msg.content || '待确认操作卡').replace(/\s+/g, ' ').trim().slice(0, 80);
    maybeNotifyDesktopEvent({
      key: `action:${actionId}`,
      title: '有新的待审批操作卡',
      body: snippet,
      roomId: msg.room_id || ''
    });
  }
}

function openDrawer(kind) {
  if (appState.isGuest && kind !== 'guest-diag') {
    kind = 'guest-diag';
  }
  if (kind === 'pc-console' && !isPcConsoleAllowed()) {
    if (appState.activeDrawer === 'pc-console') closeDrawer();
    showToast('电脑控制台仅限本机桌面端环回访问', 'warn', 3200);
    return;
  }
  const panel = document.getElementById('drawerPanel') || document.getElementById('drawerBackdrop');
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  if (!appState.activeDrawer && activeEl && (!panel || typeof panel.contains !== 'function' || !panel.contains(activeEl))) {
    drawerReturnFocusEl = activeEl;
  }
  appState.activeDrawer = kind;
  closeMentionPopup();
  closeSlashPopup();
  closeTopbarMoreMenu({ restoreFocus: false });
  closeMsgMoreMenu({ restoreFocus: false });
  document.getElementById('drawerBackdrop')?.classList.add('open');
  closeMobileSidebar({ restoreFocus: false });
  renderDrawer(kind);
  focusFirstInContainer(panel, document.getElementById('closeDrawerBtn'));
  if (kind === 'tasks') {
    void loadTasksDrawerData();
  } else if (kind === 'memory') {
    void loadShadowMemoryData();
  } else if (kind === 'guest-links') {
    void loadGuestLinksData();
  } else if (kind === 'pc-console') {
    void loadPcConsoleStatus({ refresh: false });
  }
}

function closeDrawer({ restoreFocus = true } = {}) {
  const wasOpen = Boolean(appState.activeDrawer);
  appState.activeDrawer = null;
  document.getElementById('drawerBackdrop')?.classList.remove('open');
  if (restoreFocus && wasOpen) {
    const ret = drawerReturnFocusEl;
    drawerReturnFocusEl = null;
    restoreSavedFocus(ret);
  } else if (!restoreFocus) {
    drawerReturnFocusEl = null;
  }
}

function normalizeQuotaPctValue(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function renderQuotaBarHtml(label, pct, resetAt = null) {
  const safePct = normalizeQuotaPctValue(pct);
  if (safePct === null) return '';
  const levelCls = safePct <= 15 ? 'is-danger' : (safePct <= 40 ? 'is-warn' : 'is-ok');
  const resetText = resetAt ? `重置 ${fmtDateTime(resetAt) || fmtTime(resetAt) || String(resetAt)}` : '';
  return `
    <div class="quota-bar-row">
      <div class="quota-bar-head">
        <span>${esc(label)}</span>
        <strong>${safePct}%</strong>
      </div>
      <div class="quota-bar-track" role="progressbar" aria-label="${esc(label)}" aria-valuenow="${safePct}" aria-valuemin="0" aria-valuemax="100">
        <div class="quota-bar-fill ${levelCls}" style="width:${safePct}%;"></div>
      </div>
      ${resetText ? `<div class="quota-bar-sub">${esc(resetText)}</div>` : ''}
    </div>
  `;
}

async function saveQuietHoursSettings() {
  if (appState.quietHoursPending) return;
  const enabledEl = document.getElementById('quietEnabledChk');
  const startEl = document.getElementById('quietStartInput');
  const endEl = document.getElementById('quietEndInput');
  const enabled = Boolean(enabledEl?.checked);
  const start = String(startEl?.value || appState.quietHours?.start || '23:00').trim();
  const end = String(endEl?.value || appState.quietHours?.end || '08:00').trim();
  const timezoneOffsetMin = new Date().getTimezoneOffset();

  appState.quietHoursPending = true;
  if (appState.activeDrawer === 'routines') renderDrawer('routines', { fromRefresh: true });
  try {
    const res = await api('/api/settings/quiet-hours', {
      method: 'PATCH',
      body: JSON.stringify({ enabled, start, end, timezoneOffsetMin })
    });
    if (!res?.ok) {
      showToast(`保存免打扰失败：${res?.error || '参数无效'}`, 'error');
      return;
    }
    if (res.quietHours && typeof res.quietHours === 'object') {
      appState.quietHours = { ...appState.quietHours, ...res.quietHours };
    }
    showToast(appState.quietHours.enabled ? '已启用服务端夜间免打扰' : '已关闭夜间免打扰', 'ok', 2400);
  } catch (err) {
    if (err?.message !== 'Unauthorized') {
      showToast(`保存免打扰失败：${err.message || '网络异常'}`, 'error');
    }
  } finally {
    appState.quietHoursPending = false;
    if (appState.activeDrawer === 'routines') renderDrawer('routines', { fromRefresh: true });
  }
}

function renderDrawer(kind, { fromRefresh = false } = {}) {
  const title = document.getElementById('drawerTitle');
  const body = document.getElementById('drawerBody');
  if (!title || !body) return;
  if (kind === 'team') {
    if (fromRefresh) {
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      if (activeEl && (activeEl.tagName === 'SELECT' || activeEl.dataset?.action === 'switch-backend')) {
        return;
      }
    }
    title.textContent = '团队分工与一键换底模';
    const backendOpts = Object.entries(appState.backends);
    const roleCards = appState.roles.filter(r => r.status !== 'external').map(r => {
      const canSee = r.supportsImages === true;
      const capBadge = `<span class="badge ${canSee ? 'badge-vision-ok' : 'badge-vision-off'}">${canSee ? '支持识图' : '仅文字'}</span>`;
      return `
        <div class="panel-card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <div style="display:flex;align-items:center;gap:8px;min-width:0;">
              ${renderAvatarHtml(r, 'sm')}
              <strong>${esc(r.display_name)}</strong>
              <span style="font-size:12px;color:var(--muted);">${esc(r.title)} · Epoch #${esc(r.epoch)}</span>
            </div>
            ${capBadge}
          </div>
          <select data-action="switch-backend" data-role-id="${esc(r.role_id)}">
            ${backendOpts.map(([bid, b]) => `<option value="${esc(bid)}" ${bid === r.active_backend ? 'selected' : ''}>${esc(b.label)}${b.supportsImages === true ? '（支持识图）' : '（仅文字）'}</option>`).join('')}
          </select>
        </div>
      `;
    }).join('');
    const bucketCards = appState.buckets.map(b => {
      const pct5h = normalizeQuotaPctValue(b.pct_5h ?? b.pct5h ?? b.quota_5h_pct ?? b.quota5hPct);
      const pctWeekly = normalizeQuotaPctValue(b.pct_weekly ?? b.pctWeekly ?? b.quota_weekly_pct ?? b.quotaWeeklyPct);
      const reset5h = b.reset_5h ?? b.reset5h ?? b.quota_reset_5h_at ?? b.quotaReset5hAt ?? null;
      const resetWeekly = b.reset_weekly ?? b.resetWeekly ?? b.quota_reset_weekly_at ?? b.quotaResetWeeklyAt ?? null;
      const checkedAt = b.quota_updated_at ?? b.quotaUpdatedAt ?? b.quota_checked_at ?? b.quotaCheckedAt ?? null;
      const barsHtml = [
        renderQuotaBarHtml('5h 窗口余量', pct5h, reset5h),
        renderQuotaBarHtml('周配额余量', pctWeekly, resetWeekly)
      ].filter(Boolean).join('');
      const metaText = [
        b.cooldown_until ? `冷却至 ${fmtTime(b.cooldown_until)}` : '正常可用',
        checkedAt ? `探测 ${fmtTime(checkedAt)}` : ''
      ].filter(Boolean).join(' · ');
      return `
        <div class="panel-card quota-card">
          <div class="quota-card-head">
            <div style="min-width:0;">
              <div style="font-weight:600;font-size:13px;">${esc(b.label)}</div>
              <div style="font-size:11px;color:var(--muted);">${esc(metaText)}</div>
            </div>
            <span class="badge ${b.state === 'healthy' ? 'badge-ok' : 'badge-danger'}">${b.state === 'healthy' ? '健康' : '冷却中'}</span>
          </div>
          ${barsHtml ? `<div class="quota-bar-list">${barsHtml}</div>` : '<div style="font-size:11px;color:var(--muted);">暂无定量余量百分比（按健康状态监控）</div>'}
          ${b.last_error ? `<div style="font-size:11px;color:var(--danger);word-break:break-word;">${esc(b.last_error)}</div>` : ''}
        </div>
      `;
    }).join('');
    body.innerHTML = `<div style="font-size:12px;color:var(--muted);">任一成员可随时无缝更换底层订阅模型，角色名字与上下文保持不变。</div>${roleCards}<div style="font-weight:700;font-size:13px;margin-top:6px;">配额池状态</div>${bucketCards}`;
  } else if (kind === 'memory') {
    title.textContent = '共同记忆与知识库（0-VRAM）';
    const k = appState.knowledge || {};
    const safeCount = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
    };
    const totalDocs = safeCount(k.totalDocs);
    const totalChunks = safeCount(k.totalChunks);
    const activeClaims = safeCount(k.activeClaims);
    const totalClaims = safeCount(k.totalClaims);
    const statsHtml = `
      已纳管非私密笔记：<strong>${esc(totalDocs)}</strong> 篇（${esc(totalChunks)} 分片）<br/>
      已迁入活跃共同记忆：<strong>${esc(activeClaims)}</strong> 条（共 ${esc(totalClaims)} 条含历史溯源）
    `;
    if (fromRefresh) {
      const existingStatsEl = document.getElementById('memIndexStats');
      if (existingStatsEl && body.innerHTML.includes('id="memSearchInput"')) {
        existingStatsEl.innerHTML = statsHtml;
        renderShadowMemorySection();
        return;
      }
    }
    let savedQuery = '';
    let savedOptIn = false;
    let savedSearchOutHtml = '';
    let hadFocusOnSearch = false;
    if (fromRefresh) {
      const prevSearchInput = document.getElementById('memSearchInput');
      const prevOptInChk = document.getElementById('memOptInChk');
      const prevSearchOut = document.getElementById('memSearchOut');
      savedQuery = prevSearchInput ? String(prevSearchInput.value ?? '') : '';
      savedOptIn = prevOptInChk ? Boolean(prevOptInChk.checked) : false;
      savedSearchOutHtml = prevSearchOut ? String(prevSearchOut.innerHTML ?? '') : '';
      hadFocusOnSearch = typeof document !== 'undefined' && Boolean(prevSearchInput) && document.activeElement === prevSearchInput;
    }
    body.innerHTML = `
      <div class="panel-card">
        <div style="font-weight:600;">影子索引概览（原件零修改）</div>
        <div id="memIndexStats" style="font-size:12px;color:var(--muted);line-height:1.6;">
          ${statsHtml}
        </div>
        <button type="button" class="btn" data-action="run-routine" data-routine-id="shadow-memory-sync">立即只读刷新索引</button>
      </div>
      <div class="panel-card">
        <input id="memSearchInput" data-action="mem-search-input" value="${esc(savedQuery)}" placeholder="输入中文或英文关键词，零显存秒查…" />
        <label class="chk-label"><input id="memOptInChk" type="checkbox"${savedOptIn ? ' checked' : ''} /> 包含 opt-in 归档/旧笔记</label>
        <button type="button" class="btn btn-primary" data-action="run-memory-search">搜索共同记忆与笔记</button>
      </div>
      <div id="memSearchOut" style="display:flex;flex-direction:column;gap:8px;">${savedSearchOutHtml}</div>
      <div id="memShadowOut" style="display:flex;flex-direction:column;gap:8px;">${renderShadowMemoryHtml()}</div>
    `;
    if (fromRefresh) {
      const nextSearchInput = document.getElementById('memSearchInput');
      const nextOptInChk = document.getElementById('memOptInChk');
      const nextSearchOut = document.getElementById('memSearchOut');
      if (nextSearchInput) nextSearchInput.value = savedQuery;
      if (nextOptInChk) nextOptInChk.checked = savedOptIn;
      if (nextSearchOut) nextSearchOut.innerHTML = savedSearchOutHtml;
      if (hadFocusOnSearch) nextSearchInput?.focus?.();
    }
  } else if (kind === 'routines') {
    title.textContent = '后台例程（Routines）';
    const qh = appState.quietHours || { enabled: false, start: '23:00', end: '08:00' };
    const quietCardHtml = `
      <div class="panel-card quiet-hours-card">
        <div class="quota-card-head">
          <div style="font-weight:600;font-size:13px;">夜间免打扰时段（服务端静默推送）</div>
          <span class="badge ${qh.enabled ? (qh.activeNow ? 'badge-locked' : 'badge-ok') : ''}">${qh.enabled ? (qh.activeNow ? '静默生效中' : '已开启') : '未开启'}</span>
        </div>
        <div style="font-size:12px;color:var(--muted);line-height:1.45;">健康零额度巡检默认不发聊天消息；免打扰时段内服务端将静默拦截锁屏告警推送，仍完整落库。</div>
        <label class="chk-label"><input id="quietEnabledChk" type="checkbox"${qh.enabled ? ' checked' : ''} /> 启用夜间免打扰</label>
        <div class="quiet-hours-row">
          <label style="font-size:12px;color:var(--muted);">开始 <input id="quietStartInput" type="time" value="${esc(qh.start || '23:00')}" /></label>
          <label style="font-size:12px;color:var(--muted);">结束 <input id="quietEndInput" type="time" value="${esc(qh.end || '08:00')}" /></label>
          <button type="button" class="btn btn-primary btn-xs" ${appState.quietHoursPending ? 'disabled' : ''} data-action="save-quiet-hours">${appState.quietHoursPending ? '保存中…' : '保存免打扰'}</button>
        </div>
      </div>
    `;
    const items = appState.routines.map(rt => `
      <div class="panel-card">
        <div style="font-weight:600;font-size:13px;">${esc(rt.title)}</div>
        <div style="font-size:12px;color:var(--muted);line-height:1.5;">${esc(rt.description)}</div>
        <button type="button" class="btn btn-primary" data-action="run-routine" data-routine-id="${esc(rt.routineId)}">立即运行并播报到群里</button>
      </div>
    `).join('');

    const recentHtml = (appState.recentRoutines || []).length
      ? appState.recentRoutines.map(run => {
          const ok = run.status === 'ok' || run.status === 'success' || run.status === 'completed';
          const statusLabel = ok ? '已完成' : (run.status === 'running' ? '执行中' : '需关注');
          return `
            <div class="panel-card">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <strong style="font-size:12px;">${esc(run.routine_id)}</strong>
                <span class="badge ${ok ? 'badge-ok' : 'badge-locked'}">${esc(statusLabel)} · ${fmtTime(run.started_at)}</span>
              </div>
              <div style="font-size:12px;color:var(--muted);line-height:1.45;white-space:pre-wrap;">${esc(run.summary || '无摘要')}</div>
            </div>
          `;
        }).join('')
      : '<div style="font-size:12px;color:var(--muted);">暂无后台例程执行记录。</div>';

    body.innerHTML = `${quietCardHtml}${items}<div style="font-weight:700;font-size:13px;margin-top:6px;">最近运行动态</div>${recentHtml}`;
  } else if (kind === 'tasks') {
    title.textContent = '任务台账 · 义务 · 主控验收箱';
    body.innerHTML = renderTasksDrawerHtml();
  } else if (kind === 'guest-diag') {
    title.textContent = 'Mode 1 只读诊断与配置包';
    body.innerHTML = renderGuestDiagDrawerHtml();
  } else if (kind === 'guest-links') {
    title.textContent = '访客沙箱链接管理';
    body.innerHTML = renderGuestLinksDrawerHtml();
  } else if (kind === 'pc-console') {
    if (!isPcConsoleAllowed()) {
      closeDrawer();
      return;
    }
    title.textContent = '电脑控制台（本机环回）';
    if (
      fromRefresh &&
      document.getElementById('pcConsoleDashboard') &&
      document.getElementById('pcDropZone') &&
      document.getElementById('pcPushRoomSelect') &&
      document.getElementById('pcPushCaptionInput') &&
      document.getElementById('pcUploadProgressWrap')
    ) {
      updatePcConsoleDynamicUi();
      return;
    }
    body.innerHTML = renderPcConsoleShellHtml();
    syncPcPushRoomSelectOptions();
  }
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme');
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('my_ai_team_theme', next);
  renderNativeShellTopbarUi();
  syncNativeShellTheme();
}

function formatVoiceDuration(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function getSelectedVoiceLanguage() {
  const sel = document.getElementById('voiceLangSelect');
  const val = String(sel?.value || voiceLanguage || 'zh').trim().toLowerCase();
  return ALLOWED_VOICE_LANGS.has(val) ? val : 'zh';
}

function setVoiceLanguage(lang) {
  const norm = String(lang || '').trim().toLowerCase();
  voiceLanguage = ALLOWED_VOICE_LANGS.has(norm) ? norm : 'zh';
  const sel = document.getElementById('voiceLangSelect');
  if (sel && sel.value !== voiceLanguage) sel.value = voiceLanguage;
  try {
    if (typeof localStorage !== 'undefined' && localStorage) {
      localStorage.setItem('my_ai_team_voice_lang', voiceLanguage);
    }
  } catch {}
}

let lastFailedVoiceRoomId = null;

function clearFailedVoiceBlob() {
  lastFailedVoiceBlob = null;
  lastFailedVoiceMime = '';
  lastFailedVoiceRoomId = null;
}

function setVoiceUiState(phase, statusText = '') {
  voicePhase = phase;
  const bar = document.getElementById('voiceBar');
  const btn = document.getElementById('voiceBtn');
  const textEl = document.getElementById('voiceStatusText');
  const timerEl = document.getElementById('voiceTimer');
  const cancelBtn = document.getElementById('voiceCancelBtn');
  const stopBtn = document.getElementById('voiceStopBtn');
  const retryBtn = document.getElementById('voiceRetryBtn');
  const langSel = document.getElementById('voiceLangSelect');
  const meterFill = document.getElementById('voiceMeterFill');

  if (btn) {
    btn.classList.remove('recording', 'transcribing');
    if (phase === 'recording') btn.classList.add('recording');
    else if (phase === 'transcribing') btn.classList.add('transcribing');
    btn.disabled = phase === 'transcribing' || phase === 'requesting';
  }
  if (langSel) {
    langSel.disabled = phase === 'transcribing';
  }

  if (!bar) return;
  if (phase === 'idle') {
    bar.classList.remove('show', 'transcribing', 'failed');
    if (timerEl) timerEl.textContent = '00:00';
    if (meterFill && meterFill.style) meterFill.style.width = '12%';
    if (cancelBtn) cancelBtn.disabled = false;
    if (retryBtn) retryBtn.disabled = false;
    if (stopBtn) {
      stopBtn.disabled = false;
      stopBtn.textContent = '完成识别';
    }
    return;
  }

  bar.classList.add('show');
  if (phase === 'transcribing') {
    bar.classList.add('transcribing');
    bar.classList.remove('failed');
    if (textEl) textEl.textContent = statusText || '正在本地转文字…';
    if (cancelBtn) cancelBtn.disabled = true;
    if (retryBtn) retryBtn.disabled = true;
    if (stopBtn) {
      stopBtn.disabled = true;
      stopBtn.textContent = '识别中…';
    }
  } else if (phase === 'failed') {
    bar.classList.remove('transcribing');
    bar.classList.add('failed');
    if (textEl) textEl.textContent = statusText || '识别失败，可点「重试识别」手动重试';
    if (cancelBtn) cancelBtn.disabled = false;
    if (retryBtn) retryBtn.disabled = false;
    if (stopBtn) {
      stopBtn.disabled = true;
      stopBtn.textContent = '完成识别';
    }
  } else {
    bar.classList.remove('transcribing', 'failed');
    if (textEl) textEl.textContent = statusText || '正在录音，说完点「完成识别」';
    if (cancelBtn) cancelBtn.disabled = false;
    if (retryBtn) retryBtn.disabled = false;
    if (stopBtn) {
      stopBtn.disabled = false;
      stopBtn.textContent = '完成识别';
    }
  }
}

function cleanupVoiceCaptureResources() {
  if (voiceTickTimer) {
    clearInterval(voiceTickTimer);
    voiceTickTimer = null;
  }
  if (voiceMaxTimer) {
    clearTimeout(voiceMaxTimer);
    voiceMaxTimer = null;
  }
  if (voiceMeterRaf && typeof cancelAnimationFrame === 'function') {
    try { cancelAnimationFrame(voiceMeterRaf); } catch {}
    voiceMeterRaf = null;
  }
  if (voiceAudioCtx) {
    try { voiceAudioCtx.close?.(); } catch {}
    voiceAudioCtx = null;
  }
  if (voiceMediaStream) {
    try {
      for (const track of voiceMediaStream.getTracks?.() || []) {
        try { track.stop(); } catch {}
      }
    } catch {}
    voiceMediaStream = null;
  }
  voiceMediaRecorder = null;
}

function pickVoiceRecorderMime() {
  if (typeof MediaRecorder !== 'function' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/ogg'
  ];
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c)) return c;
    } catch {}
  }
  return '';
}

function extForAudioMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('mp4') || m.includes('m4a')) return 'm4a';
  if (m.includes('wav')) return 'wav';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  return 'webm';
}

function insertTranscriptIntoInput(transcript, roomId = appState.activeRoom) {
  const clean = String(transcript || '').trim();
  const active = roomId === appState.activeRoom;
  const input = active ? document.getElementById('chatInput') : null;
  if (!clean || (active && !input)) return;
  const cur = input ? String(input.value || '') : loadRoomDraft(roomId);
  const needSpace = Boolean(cur) && /[A-Za-z0-9]$/.test(cur) && /^[A-Za-z0-9]/.test(clean);
  const value = cur ? `${cur}${needSpace ? ' ' : ''}${clean}` : clean;
  saveRoomDraft(roomId, value);
  if (!input) return;
  input.value = value;
  autoResizeChatInput();
  updateMentionPopupFromInput();
  renderDraftTargets();
  input.focus?.();
}

async function transcribeVoiceBlob(blob, mimeType, roomId = appState.activeRoom) {
  const generation = appState.voiceCaptureGeneration;
  const isCurrent = () => generation === appState.voiceCaptureGeneration;
  setVoiceUiState('transcribing', '正在本地转文字…');
  let keepRetryableFailure = false;
  try {
    const ext = extForAudioMime(mimeType || blob?.type);
    const lang = getSelectedVoiceLanguage();
    const fd = new FormData();
    fd.append('audio', blob, `voice.${ext}`);
    fd.append('language', lang);
    const res = await api('/api/stt/transcribe', {
      method: 'POST',
      body: fd,
      timeoutMs: 45_000
    });
    if (!isCurrent()) return;
    if (!res?.ok) {
      lastFailedVoiceBlob = blob;
      lastFailedVoiceMime = mimeType || blob?.type || 'audio/webm';
      keepRetryableFailure = true;
      showToast(`语音识别失败：${res?.error || '服务端处理异常'}（可手动点「重试识别」）`, 'error', 4200);
      return;
    }
    clearFailedVoiceBlob();
    const text = String(res.text || '').trim();
    if (!text) {
      showToast('未识别到清晰人声，请贴近麦克风再试', 'warn', 3600);
      return;
    }
    insertTranscriptIntoInput(text, roomId);
    const secLabel = Number(res.elapsedMs || 0) > 0 ? `（${(res.elapsedMs / 1000).toFixed(1)}s）` : '';
    showToast(`语音已转文字${secLabel}`, 'ok', 2600);
  } catch (err) {
    if (!isCurrent()) return;
    if (err?.message === 'Unauthorized') {
      clearFailedVoiceBlob();
    } else {
      lastFailedVoiceBlob = blob;
      lastFailedVoiceMime = mimeType || blob?.type || 'audio/webm';
      keepRetryableFailure = true;
      showToast(`语音识别失败：${err?.message || '请稍后重试'}（可手动点「重试识别」）`, 'error', 4200);
    }
  } finally {
    if (isCurrent()) {
      if (keepRetryableFailure && lastFailedVoiceBlob) {
        lastFailedVoiceRoomId = roomId;
        setVoiceUiState('failed', '识别失败，可点「重试识别」手动重试');
      } else {
        setVoiceUiState('idle');
      }
    }
  }
}

function retryLastVoiceTranscription() {
  if (!lastFailedVoiceBlob || voicePhase === 'requesting' || voicePhase === 'recording' || voicePhase === 'transcribing') return;
  const blob = lastFailedVoiceBlob;
  const mime = lastFailedVoiceMime || blob?.type || 'audio/webm';
  void transcribeVoiceBlob(blob, mime, lastFailedVoiceRoomId);
}

function stopVoiceRecording() {
  if (voiceRecognition) {
    try { voiceRecognition.stop(); } catch {}
    voiceRecognition = null;
    setVoiceUiState('idle');
    return;
  }
  if (voiceMediaRecorder && voicePhase === 'recording') {
    voiceCancelled = false;
    try {
      if (voiceMediaRecorder.state !== 'inactive') {
        voiceMediaRecorder.stop();
      }
    } catch {
      cleanupVoiceCaptureResources();
      setVoiceUiState('idle');
    }
  }
}

function cancelVoiceRecording() {
  appState.voiceCaptureGeneration = (appState.voiceCaptureGeneration || 0) + 1;
  clearFailedVoiceBlob();
  if (voicePhase === 'transcribing') {
    setVoiceUiState('idle');
    return;
  }
  if (voicePhase === 'requesting') {
    voiceCancelled = true;
    setVoiceUiState('idle');
    showToast('已取消录音', 'ok', 2000);
    return;
  }
  if (voiceRecognition) {
    try { voiceRecognition.abort?.(); } catch {}
    try { voiceRecognition.stop?.(); } catch {}
    voiceRecognition = null;
    setVoiceUiState('idle');
    showToast('已取消语音输入', 'ok', 2000);
    return;
  }
  if (voiceMediaRecorder && voicePhase === 'recording') {
    voiceCancelled = true;
    try {
      if (voiceMediaRecorder.state !== 'inactive') voiceMediaRecorder.stop();
    } catch {}
    voiceChunks = [];
    cleanupVoiceCaptureResources();
    setVoiceUiState('idle');
    showToast('已取消录音', 'ok', 2000);
    return;
  }
  if (voicePhase === 'failed') {
    setVoiceUiState('idle');
    showToast('已清除未识别录音', 'ok', 2000);
  }
}

function startWebSpeechFallback(roomId = appState.activeRoom) {
  const input = document.getElementById('chatInput');
  const SR = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition);
  if (!SR) {
    input?.focus?.();
    showToast('已唤起键盘：请授予麦克风权限或使用输入法语音', 'warn', 3800);
    return false;
  }
  try {
    const rec = new SR();
    const generation = appState.voiceCaptureGeneration;
    const isCurrent = () => generation === appState.voiceCaptureGeneration;
    rec.lang = getSelectedVoiceLanguage() === 'en' ? 'en-US' : 'zh-CN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    voiceRecognition = rec;
    setVoiceUiState('recording', '浏览器语音聆听中…');
    showToast('正在聆听语音，请说话…', 'ok', 3000);

    rec.onresult = evt => {
      if (!isCurrent()) return;
      const transcript = evt.results?.[0]?.[0]?.transcript?.trim();
      if (transcript) {
        insertTranscriptIntoInput(transcript, roomId);
      }
    };
    rec.onerror = () => {
      if (!isCurrent()) return;
      showToast('浏览器语音识别未就绪，请检查麦克风权限', 'error', 3600);
    };
    rec.onend = () => {
      if (!isCurrent()) return;
      voiceRecognition = null;
      setVoiceUiState('idle');
    };
    rec.start();
    return true;
  } catch {
    voiceRecognition = null;
    setVoiceUiState('idle');
    input?.focus?.();
    showToast('语音识别初始化失败，请直接使用键盘输入法麦克风', 'warn', 3600);
    return false;
  }
}

function promptWebSpeechFallback(reasonText, roomId = appState.activeRoom) {
  const input = document.getElementById('chatInput');
  const SR = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition);
  if (!SR) {
    input?.focus?.();
    showToast(`${reasonText}，且当前浏览器不支持语音识别；请直接使用键盘输入法语音`, 'warn', 4200);
    return false;
  }
  const msg = `${reasonText}。\n\n是否临时改用浏览器自带语音识别？（注意：浏览器语音识别可能经由浏览器厂商云端服务处理音频，而非本地离线 Whisper）`;
  const confirmed = typeof window !== 'undefined' && typeof window.confirm === 'function'
    ? window.confirm(msg)
    : false;
  if (!confirmed) {
    showToast('已保持纯离线模式，未启用浏览器云端语音识别', 'ok', 3200);
    return false;
  }
  return startWebSpeechFallback(roomId);
}

async function startLocalVoiceRecording() {
  if (voicePhase !== 'idle') return;
  const roomId = appState.activeRoom;
  return captureLocalVoice(roomId, (blob, mimeType) => transcribeVoiceBlob(blob, mimeType, roomId));
}

// The recorder's stop callback retains this capture's transcriber, not the visible room.
async function captureLocalVoice(roomId, transcribeVoiceBlob) {
  const generation = (appState.voiceCaptureGeneration || 0) + 1;
  appState.voiceCaptureGeneration = generation;
  const isCurrent = () => generation === appState.voiceCaptureGeneration;
  clearFailedVoiceBlob();
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== 'function' ||
    typeof MediaRecorder !== 'function' ||
    typeof FormData === 'undefined'
  ) {
    promptWebSpeechFallback('当前环境不支持本地离线录音（缺少 MediaRecorder 或麦克风接口）', roomId);
    return;
  }

  voiceCancelled = false;
  voicePhase = 'requesting';
  const voiceBtnEl = document.getElementById('voiceBtn');
  if (voiceBtnEl) voiceBtnEl.disabled = true;

  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
  } catch (err) {
    if (!isCurrent()) return;
    setVoiceUiState('idle');
    const errName = String(err?.name || '');
    if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
      showToast('未检测到可用麦克风设备', 'error', 3800);
      return;
    }
    if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError' || errName === 'SecurityError') {
      showToast('麦克风权限未开启：请在弹窗允许录音（旧版 App 请更新安装包）', 'error', 4600);
      return;
    }
    promptWebSpeechFallback('本地离线录音启动失败', roomId);
    return;
  }

  if (!isCurrent() || voiceCancelled || voicePhase !== 'requesting') {
    try {
      for (const track of stream?.getTracks?.() || []) {
        try { track.stop(); } catch {}
      }
    } catch {}
    if (isCurrent() && voicePhase === 'requesting') setVoiceUiState('idle');
    return;
  }

  voiceMediaStream = stream;
  voiceChunks = [];
  voiceCancelled = false;
  voiceStartedAt = Date.now();

  const chosenMime = pickVoiceRecorderMime();
  let recorder;
  try {
    recorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
  } catch {
    try {
      recorder = new MediaRecorder(stream);
    } catch {
      cleanupVoiceCaptureResources();
      setVoiceUiState('idle');
      promptWebSpeechFallback('本地离线录音器初始化失败', roomId);
      return;
    }
  }

  voiceMediaRecorder = recorder;
  const ownsRecorder = () => isCurrent() && voiceMediaRecorder === recorder;
  recorder.ondataavailable = evt => {
    if (ownsRecorder() && evt?.data && evt.data.size > 0) {
      voiceChunks.push(evt.data);
    }
  };
  recorder.onerror = () => {
    if (!ownsRecorder()) return;
    cleanupVoiceCaptureResources();
    setVoiceUiState('idle');
    showToast('录音异常中断，请重试', 'error', 3400);
  };
  recorder.onstop = () => {
    if (!ownsRecorder()) return;
    const elapsedMs = Date.now() - voiceStartedAt;
    const chunks = voiceChunks.slice();
    const wasCancelled = voiceCancelled;
    const finalMime = recorder.mimeType || chosenMime || 'audio/webm';
    voiceChunks = [];
    cleanupVoiceCaptureResources();

    if (wasCancelled) {
      setVoiceUiState('idle');
      return;
    }
    const blob = new Blob(chunks, { type: finalMime });
    if (elapsedMs < VOICE_MIN_DURATION_MS || blob.size < VOICE_MIN_BYTES) {
      setVoiceUiState('idle');
      showToast('说话时间太短，请再试一次', 'warn', 2800);
      return;
    }
    void transcribeVoiceBlob(blob, finalMime);
  };

  // Optional live volume meter (safe no-op if AudioContext is unavailable)
  try {
    const AC = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
    if (AC && typeof Uint8Array === 'function') {
      const ctx = new AC();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      voiceAudioCtx = ctx;
      const samples = new Uint8Array(analyser.frequencyBinCount);
      const tickMeter = () => {
        if (!ownsRecorder() || voicePhase !== 'recording' || !voiceAudioCtx) return;
        analyser.getByteTimeDomainData(samples);
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) {
          const v = (samples[i] - 128) / 128;
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / samples.length);
        const pct = Math.min(100, Math.max(12, Math.round(rms * 340)));
        const fill = document.getElementById('voiceMeterFill');
        if (fill && fill.style) fill.style.width = `${pct}%`;
        if (typeof requestAnimationFrame === 'function') {
          voiceMeterRaf = requestAnimationFrame(tickMeter);
        }
      };
      tickMeter();
    }
  } catch {}

  setVoiceUiState('recording', '正在录音，说完点「完成识别」');
  const timerEl = document.getElementById('voiceTimer');
  if (timerEl) timerEl.textContent = '00:00';
  if (typeof setInterval === 'function') {
    voiceTickTimer = setInterval(() => {
      const el = document.getElementById('voiceTimer');
      if (el) el.textContent = formatVoiceDuration(Date.now() - voiceStartedAt);
    }, 250);
  }
  voiceMaxTimer = setTimeout(() => {
    if (voicePhase === 'recording') {
      showToast('已达到单段 2 分钟上限，自动开始识别…', 'ok', 2800);
      stopVoiceRecording();
    }
  }, VOICE_MAX_DURATION_MS);

  try {
    recorder.start(250);
  } catch {
    try {
      recorder.start();
    } catch {
      cleanupVoiceCaptureResources();
      setVoiceUiState('idle');
      showToast('启动录音失败，请重试', 'error', 3600);
      return;
    }
  }
}

function toggleVoiceInput() {
  if (voicePhase === 'requesting') {
    return;
  }
  if (voicePhase === 'transcribing') {
    showToast('正在本地识别语音，请稍候…', 'ok', 2000);
    return;
  }
  if (voicePhase === 'recording' || voiceRecognition) {
    stopVoiceRecording();
    return;
  }
  if (voicePhase === 'failed') {
    clearFailedVoiceBlob();
    setVoiceUiState('idle');
  }
  void startLocalVoiceRecording();
}

function stripSensitiveParamsFromLocation() {
  let invite = '';
  try {
    const loc = window.location;
    if (!loc) return invite;
    let changed = false;
    const clean = (raw, prefix, separator) => {
      if (!raw) return '';
      const parts = raw.slice(1).split(separator);
      let kept = '';
      for (let i = 0; i < parts.length; i += 2) {
        const entry = new URLSearchParams(parts[i]).entries().next().value;
        const key = entry?.[0]?.toLowerCase();
        if (key === 'guest' || key === 'token') {
          if (key === 'guest' && !invite) invite = entry[1].trim();
          changed = true;
        } else {
          kept += (kept ? parts[i - 1] : prefix) + parts[i];
        }
      }
      return kept;
    };
    // Prefer a fragment invite; retain unrelated fields and their delimiters verbatim.
    const hash = clean(loc.hash, '#', /([&#])/);
    const search = clean(loc.search, '?', /(&)/);
    if (changed) window.history.replaceState(window.history.state, '', loc.pathname + search + hash);
  } catch {
    const errEl = document.getElementById('guestLoginErr');
    if (errEl) errEl.textContent = '无法安全清理地址栏，请移除敏感参数后重新打开页面。';
    return null;
  }
  return invite;
}

let initialGuestLinkToken = stripSensitiveParamsFromLocation();
// A failed cleanup (null) opens the guest gate without importing the token.
if (initialGuestLinkToken !== '' || String(window.location?.pathname || '').startsWith('/guest')) {
  pendingGuestInviteGate = true;
  const gInput = document.getElementById('guestTokenInput');
  if (gInput && initialGuestLinkToken) gInput.value = initialGuestLinkToken;
  setAuthMode('guest');
}

// Init listeners (container-scoped delegation; safe when optional elements are absent)
document.getElementById('menuBtn')?.addEventListener('click', () => {
  openMobileSidebar();
});
document.getElementById('closeSidebarBtn')?.addEventListener('click', () => {
  closeMobileSidebar({ restoreFocus: true });
});
document.getElementById('sidebarBackdrop')?.addEventListener('click', () => {
  closeMobileSidebar({ restoreFocus: true });
});
document.getElementById('sidebar')?.addEventListener('click', () => {
  if (appState.mentionState.open) closeMentionPopup();
});
document.getElementById('voiceBtn')?.addEventListener('click', toggleVoiceInput);
document.getElementById('voiceCancelBtn')?.addEventListener('click', cancelVoiceRecording);
document.getElementById('voiceStopBtn')?.addEventListener('click', stopVoiceRecording);
document.getElementById('voiceRetryBtn')?.addEventListener('click', retryLastVoiceTranscription);
document.getElementById('voiceLangSelect')?.addEventListener('change', e => {
  setVoiceLanguage(e.target?.value);
});
document.getElementById('sendBtn')?.addEventListener('click', sendMessage);

document.getElementById('attachBtn')?.addEventListener('click', () => {
  document.getElementById('attachInput')?.click();
});
document.getElementById('attachInput')?.addEventListener('change', e => {
  const files = Array.from(e.target?.files || []);
  if (files.length > 0) handleSelectedFiles(files);
  if (e.target) e.target.value = '';
});
document.getElementById('attachBar')?.addEventListener('click', e => {
  const removeImgBtn = e.target?.closest?.('[data-action="remove-attachment"]');
  if (removeImgBtn) {
    const uploadId = removeImgBtn.dataset?.uploadId;
    if (uploadId) removeUploadedImage(uploadId);
    return;
  }
  const removeDocBtn = e.target?.closest?.('[data-action="remove-doc-attachment"]');
  if (removeDocBtn) {
    const docId = removeDocBtn.dataset?.docId;
    if (docId) removeUploadedDoc(docId);
  }
});

document.getElementById('replyModeBar')?.addEventListener('click', e => {
  if (appState.mentionState.open) closeMentionPopup();
  if (appState.slashState.open) closeSlashPopup();
  const btn = e.target?.closest?.('[data-action="set-reply-mode"]');
  if (!btn || btn.disabled) return;
  const mode = btn.dataset?.mode;
  if (mode) setRoomReplyMode(mode);
});

document.getElementById('mentionPopup')?.addEventListener('mousedown', e => {
  if (e.target?.closest?.('[data-action="pick-mention"]')) {
    e.preventDefault();
  }
});
document.getElementById('mentionPopup')?.addEventListener('click', e => {
  const btn = e.target?.closest?.('[data-action="pick-mention"]');
  if (!btn) return;
  const tag = btn.dataset?.mentionTag;
  if (tag) applyMentionTag(tag);
});

document.getElementById('slashPopup')?.addEventListener('mousedown', e => {
  if (e.target?.closest?.('[data-action="pick-slash"]')) {
    e.preventDefault();
  }
});
document.getElementById('slashPopup')?.addEventListener('click', e => {
  const btn = e.target?.closest?.('[data-action="pick-slash"]');
  if (!btn) return;
  const idx = Number(btn.dataset?.slashIndex);
  const item = Number.isFinite(idx) ? appState.slashState.items[idx] : null;
  if (item) applySlashCommand(item);
});

document.getElementById('lightboxModal')?.addEventListener('click', e => {
  const btn = e.target?.closest?.('[data-action]');
  if (btn) {
    const action = btn.dataset?.action;
    if (action === 'close-lightbox') {
      closeLightbox();
    } else if (action === 'lightbox-prev') {
      navigateLightbox(-1);
    } else if (action === 'lightbox-next') {
      navigateLightbox(1);
    } else if (action === 'lightbox-zoom') {
      toggleLightboxZoom();
    } else if (action === 'lightbox-save') {
      const item = lightboxState.items[lightboxState.index];
      if (item?.url) saveMediaToGalleryOrDownload(item.url, item.name || 'image.png', 'image', item.mime || '');
    } else if (action === 'lightbox-share') {
      const item = lightboxState.items[lightboxState.index];
      if (item?.url) shareMediaOrFallback(item.url, item.name || 'image.png', 'image', item.mime || '');
    }
    return;
  }
  if (e.target === e.currentTarget || e.target === document.getElementById('lightboxStage')) {
    closeLightbox();
  }
});
document.getElementById('lightboxModal')?.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeLightbox();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    navigateLightbox(-1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    navigateLightbox(1);
  }
});
const lightboxImgEl = document.getElementById('lightboxImg');
if (lightboxImgEl) {
  lightboxImgEl.addEventListener('dblclick', () => {
    toggleLightboxZoom();
  });
  lightboxImgEl.addEventListener('touchstart', e => {
    const touches = e?.touches;
    if (!touches) return;
    if (touches.length === 2) {
      const dx = (touches[1].clientX || 0) - (touches[0].clientX || 0);
      const dy = (touches[1].clientY || 0) - (touches[0].clientY || 0);
      lightboxState.pinchStartDist = Math.hypot(dx, dy);
      lightboxState.pinchStartScale = lightboxState.scale || 1;
      lightboxState.trackingSwipe = false;
    } else if (touches.length === 1) {
      const now = Date.now();
      if (now - lightboxState.lastTapAt < 300) {
        lightboxState.lastTapAt = 0;
        lightboxState.trackingSwipe = false;
        toggleLightboxZoom();
        return;
      }
      lightboxState.lastTapAt = now;
      lightboxState.swipeStartX = touches[0].clientX || 0;
      lightboxState.swipeStartY = touches[0].clientY || 0;
      lightboxState.trackingSwipe = lightboxState.scale <= 1.05;
    }
  });
  lightboxImgEl.addEventListener('touchmove', e => {
    const touches = e?.touches;
    if (!touches) return;
    if (touches.length === 2 && lightboxState.pinchStartDist > 0) {
      e.preventDefault?.();
      const dx = (touches[1].clientX || 0) - (touches[0].clientX || 0);
      const dy = (touches[1].clientY || 0) - (touches[0].clientY || 0);
      const dist = Math.hypot(dx, dy);
      if (dist > 0) {
        lightboxState.scale = lightboxState.pinchStartScale * (dist / lightboxState.pinchStartDist);
        applyLightboxTransform();
      }
    }
  });
  lightboxImgEl.addEventListener('touchend', e => {
    const remaining = e?.touches?.length || 0;
    if (remaining < 2) {
      lightboxState.pinchStartDist = 0;
    }
    if (lightboxState.trackingSwipe && remaining === 0) {
      lightboxState.trackingSwipe = false;
      const changed = e?.changedTouches?.[0];
      if (changed && lightboxState.scale <= 1.05) {
        const dx = (changed.clientX || 0) - lightboxState.swipeStartX;
        const dy = (changed.clientY || 0) - lightboxState.swipeStartY;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          navigateLightbox(dx < 0 ? 1 : -1);
        }
      }
    }
  });
}

document.getElementById('sidebarNav')?.addEventListener('click', e => {
  const btn = e.target?.closest?.('[data-action="open-drawer"]');
  if (!btn) return;
  const drawer = btn.dataset?.drawer;
  if (drawer) openDrawer(drawer);
});

document.getElementById('topbarActions')?.addEventListener('click', e => {
  const btn = e.target?.closest?.('[data-action]');
  if (!btn) return;
  const action = btn.dataset?.action;
  if (action === 'toggle-topbar-more') {
    toggleTopbarMoreMenu();
    return;
  }
  if (appState.topbarMoreOpen) {
    closeTopbarMoreMenu({ restoreFocus: false });
  }
  if (action === 'open-drawer' && btn.dataset?.drawer) {
    openDrawer(btn.dataset.drawer);
  } else if (action === 'open-guest-diag') {
    openDrawer('guest-diag');
  } else if (action === 'guest-logout') {
    guestLogout();
  } else if (action === 'pause-all') {
    pauseAllNow();
  } else if (action === 'toggle-theme') {
    toggleTheme();
  } else if (action === 'toggle-room-search') {
    toggleRoomSearch();
  } else if (action === 'native-battery-whitelist') {
    postNativeShellAction({ action: 'request_battery_whitelist' });
  } else if (action === 'native-open-settings') {
    postNativeShellAction({ action: 'open_settings' });
  } else if (action === 'native-hard-reload') {
    setPageLoadState('reloading');
    if (!postNativeShellAction({ action: 'hard_reload' })) {
      window.location?.reload?.();
    }
  } else if (action === 'check-app-update') {
    showInstalledAppVersion();
  }
});

document.getElementById('roomSearchBar')?.addEventListener('keydown', e => {
  if (e.key === 'Escape' && appState.roomSearch.open) {
    e.preventDefault();
    e.stopPropagation?.();
    closeRoomSearch({ restoreFocus: true });
  }
});

document.getElementById('roomSearchBar')?.addEventListener('click', e => {
  const btn = e.target?.closest?.('[data-action]');
  if (!btn || btn.disabled) return;
  const action = btn.dataset?.action;
  if (action === 'run-room-search') {
    runRoomSearch();
  } else if (action === 'close-room-search') {
    closeRoomSearch({ restoreFocus: true });
  } else if (action === 'jump-search-result') {
    jumpToSearchResult(Number(btn.dataset?.seq));
  } else if (action === 'back-search-results') {
    appState.roomSearch.detailSeq = null;
    renderRoomSearchBar();
  } else if (action === 'copy-search-result') {
    copyMessageContent(Number(btn.dataset?.seq));
  } else if (action === 'copy-code') {
    const codeId = btn.dataset?.codeId;
    if (codeId) copyCodeBlock(codeId);
  } else if (action === 'quote-search-result') {
    setQuoteBySeq(Number(btn.dataset?.seq));
    closeRoomSearch();
  }
});

document.getElementById('roomSearchInput')?.addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    e.preventDefault();
    runRoomSearch();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation?.();
    closeRoomSearch({ restoreFocus: true });
  }
});

document.getElementById('quoteBar')?.addEventListener('click', e => {
  const btn = e.target?.closest?.('[data-action="clear-quote"]');
  if (btn) clearQuote();
});

document.getElementById('quickChips')?.addEventListener('pointerdown', e => {
  if (document.activeElement === chatInputEl && e.target?.closest?.('[data-role-id]')) e.preventDefault();
});
document.getElementById('quickChips')?.addEventListener('click', e => {
  const diagBtn = e.target?.closest?.('[data-action="open-guest-diag"]');
  if (diagBtn) {
    openDrawer('guest-diag');
    return;
  }
  const btn = e.target?.closest?.('[data-tag]');
  if (!btn) return;
  const tag = btn.dataset?.tag;
  if (tag) insertTag(tag, btn.dataset.roleId);
});

document.getElementById('roomList')?.addEventListener('click', e => {
  const btn = e.target?.closest?.('[data-action="select-room"]');
  if (!btn) return;
  const roomId = btn.dataset?.roomId;
  if (roomId) selectRoom(roomId);
});

document.getElementById('messages')?.addEventListener('click', e => {
  if (appState.mentionState.open) closeMentionPopup();
  if (appState.slashState.open) closeSlashPopup();
  if (appState.topbarMoreOpen) closeTopbarMoreMenu({ restoreFocus: false });
  const btn = e.target?.closest?.('[data-action]');
  if (!btn || btn.disabled) {
    if (appState.openMsgMoreSeq !== null) closeMsgMoreMenu({ restoreFocus: false });
    return;
  }
  const action = btn.dataset?.action;
  if (action === 'toggle-msg-more') {
    const rawSeq = btn.dataset?.seq;
    if (rawSeq !== undefined && rawSeq !== '') toggleMsgMoreMenu(Number(rawSeq), btn);
    return;
  }
  if (appState.openMsgMoreSeq !== null) {
    closeMsgMoreMenu({ restoreFocus: false });
  }
  if (action === 'resolve-action') {
    const actionId = btn.dataset?.actionId;
    const decision = btn.dataset?.decision;
    const rawEpoch = btn.dataset?.epoch;
    const expectedEpoch = rawEpoch !== undefined && rawEpoch !== '' && Number.isFinite(Number(rawEpoch))
      ? Number(rawEpoch)
      : null;
    if (actionId && (decision === 'approve' || decision === 'deny')) {
      resolveAction(actionId, decision, expectedEpoch);
    }
  } else if (action === 'remember-snippet') {
    const rawSeq = btn.dataset?.seq;
    if (rawSeq !== undefined && rawSeq !== '') {
      const seq = Number(rawSeq);
      if (Number.isFinite(seq)) rememberSnippet(seq);
    }
  } else if (action === 'handoff-controller') {
    const rawSeq = btn.dataset?.seq;
    if (rawSeq !== undefined && rawSeq !== '') {
      const seq = Number(rawSeq);
      if (Number.isFinite(seq)) handoffToController(seq);
    }
  } else if (action === 'copy-message') {
    const rawSeq = btn.dataset?.seq;
    if (rawSeq !== undefined && rawSeq !== '') {
      const seq = Number(rawSeq);
      if (Number.isFinite(seq)) copyMessageContent(seq);
    }
  } else if (action === 'copy-code') {
    const codeId = btn.dataset?.codeId;
    if (codeId) copyCodeBlock(codeId);
  } else if (action === 'expand-full-message') {
    const rawSeq = btn.dataset?.seq;
    if (rawSeq !== undefined && rawSeq !== '') {
      const seq = Number(rawSeq);
      if (Number.isFinite(seq)) expandFullMessage(seq);
    }
  } else if (action === 'download-message-md') {
    const rawSeq = btn.dataset?.seq;
    if (rawSeq !== undefined && rawSeq !== '') {
      const seq = Number(rawSeq);
      if (Number.isFinite(seq)) downloadMessageMarkdown(seq);
    }
  } else if (action === 'quote-message') {
    const rawSeq = btn.dataset?.seq;
    if (rawSeq !== undefined && rawSeq !== '') {
      const seq = Number(rawSeq);
      if (Number.isFinite(seq)) setQuoteBySeq(seq);
    }
  } else if (action === 'load-older') {
    loadOlderMessages();
  } else if (action === 'pause-all') {
    pauseAllNow();
  } else if (action === 'retry-failed-send') {
    const failedId = btn.dataset?.failedId;
    if (failedId) retryFailedSend(failedId);
  } else if (action === 'restore-failed-send') {
    const failedId = btn.dataset?.failedId;
    if (failedId) restoreFailedSend(failedId);
  } else if (action === 'dismiss-failed-send') {
    const failedId = btn.dataset?.failedId;
    if (failedId) dismissFailedSend(failedId);
  } else if (action === 'open-lightbox') {
    const url = btn.dataset?.url;
    const name = btn.dataset?.name || '';
    if (url) openLightbox(url, name);
  } else if (action === 'save-media') {
    const url = btn.dataset?.url;
    const name = btn.dataset?.name || '';
    const kind = btn.dataset?.kind || 'image';
    const mime = btn.dataset?.mime || '';
    if (url) saveMediaToGalleryOrDownload(url, name, kind, mime);
  } else if (action === 'share-media') {
    const url = btn.dataset?.url;
    const name = btn.dataset?.name || '';
    const kind = btn.dataset?.kind || 'image';
    const mime = btn.dataset?.mime || '';
    if (url) shareMediaOrFallback(url, name, kind, mime);
  } else if (action === 'open-guest-diag') {
    openDrawer('guest-diag');
  }
});

document.getElementById('streamPreview')?.addEventListener('click', e => {
  if (appState.mentionState.open) closeMentionPopup();
  if (appState.slashState.open) closeSlashPopup();
  const btn = e.target?.closest?.('[data-action]');
  if (!btn || btn.disabled) return;
  if (btn.dataset?.action === 'pause-all') {
    pauseAllNow();
  }
});

document.getElementById('drawerBackdrop')?.addEventListener('click', e => {
  if (e.target === e.currentTarget || e.target?.closest?.('[data-action="close-drawer"]')) {
    closeDrawer();
  }
});

const drawerBodyEl = document.getElementById('drawerBody');
drawerBodyEl?.addEventListener('click', e => {
  const btn = e.target?.closest?.('[data-action]');
  if (!btn || btn.disabled) return;
  const action = btn.dataset?.action;
  if (action === 'run-routine') {
    const routineId = btn.dataset?.routineId;
    if (routineId) runRoutineNow(routineId, btn);
  } else if (action === 'run-memory-search') {
    runMemorySearch();
  } else if (action === 'dry-run-obligations') {
    runObligationsDryRun();
  } else if (action === 'refresh-tasks-drawer') {
    loadTasksDrawerData();
  } else if (action === 'refresh-shadow-memory') {
    loadShadowMemoryData();
  } else if (action === 'retire-shadow-claim') {
    const claimId = btn.dataset?.claimId;
    if (claimId) retireShadowClaim(claimId);
  } else if (action === 'decide-consolidation') {
    const candidateId = btn.dataset?.candidateId;
    const decision = btn.dataset?.decision;
    if (candidateId && (decision === 'approve' || decision === 'dismiss')) {
      decideConsolidationCandidate(candidateId, decision);
    }
  } else if (action === 'save-quiet-hours') {
    saveQuietHoursSettings();
  } else if (action === 'copy-diag-template') {
    const tplId = btn.dataset?.templateId;
    const tpl = GUEST_DIAG_TEMPLATES.find(t => t.id === tplId);
    if (tpl) void copyTextToClipboard(tpl.text, '已复制只读诊断模板');
  } else if (action === 'fill-diag-template') {
    const tplId = btn.dataset?.templateId;
    if (tplId) fillDiagTemplateIntoDraft(tplId);
  } else if (action === 'create-guest-link') {
    void createGuestLinkFromDrawer();
  } else if (action === 'refresh-guest-links') {
    void loadGuestLinksData();
  } else if (action === 'clear-guest-invite') {
    appState.guestLinks.created = null;
    renderDrawer('guest-links', { fromRefresh: true });
  } else if (action === 'copy-guest-invite') {
    const cr = appState.guestLinks.created;
    if (cr) {
      const originPrefix = (typeof location === 'object' && location?.origin) ? location.origin : '';
      const url = `${originPrefix}${cr.shareUrl || `/guest#guest=${encodeURIComponent(cr.token || '')}`}`;
      void copyTextToClipboard(`访客沙箱链接：${url}\n6位口令：${cr.passcode}`, '已复制访客链接与 6 位口令');
    }
  } else if (action === 'revoke-guest-link') {
    const linkId = btn.dataset?.linkId;
    if (linkId) void revokeGuestLinkFromDrawer(linkId);
  } else if (action === 'pc-refresh-status') {
    void loadPcConsoleStatus({ refresh: true });
  } else if (action === 'pc-pick-file') {
    document.getElementById('pcPushFileInput')?.click?.();
  } else if (action === 'pc-push-dropbox') {
    const fileName = String(btn.dataset?.fileName ?? btn.getAttribute?.('data-file-name') ?? '').trim();
    if (fileName) void pushDropboxFile(fileName);
  } else if (action === 'pc-copy-remote-url') {
    const url = appState.pcConsoleStatus?.tunnel?.httpsUrl || appState.pcConsoleStatus?.gateway?.remoteDomain || PC_CONSOLE_DEFAULT_REMOTE_DOMAIN || '';
    if (!url) {
      showToast('尚未配置公网访问域名（当前仅本机回环可用）', 'warn', 3200);
    } else {
      void copyTextToClipboard(url, '已复制公网访问域名');
    }
  } else if (action === 'pc-open-guest-links') {
    openDrawer('guest-links');
  } else if (action === 'pc-run-routine') {
    const routineId = String(btn.dataset?.routineId ?? btn.getAttribute?.('data-routine-id') ?? '').trim();
    if (routineId) void runPcConsoleRoutine(routineId, btn);
  } else if (action === 'pc-toggle-notify') {
    void toggleDesktopNotifications();
  }
});
drawerBodyEl?.addEventListener('change', e => {
  const pcRoomSel = e.target?.closest?.('[data-action="pc-room-select"]');
  if (pcRoomSel) {
    appState.pcConsolePushRoomId = String(pcRoomSel.value || '').trim();
    updatePcDropZoneTargetLabel();
    const dropboxEl = document.getElementById('pcConsoleDropboxList');
    if (dropboxEl) dropboxEl.innerHTML = renderPcConsoleDropboxHtml();
    return;
  }
  const pcFileInput = e.target?.closest?.('[data-action="pc-file-input"]');
  if (pcFileInput || e.target?.id === 'pcPushFileInput') {
    const inputEl = pcFileInput || e.target;
    const file = inputEl?.files?.[0] || null;
    try { inputEl.value = ''; } catch {}
    if (file) void uploadFileToPcConsole(file);
    return;
  }
  const sel = e.target?.closest?.('[data-action="switch-backend"]');
  if (!sel) return;
  const roleId = sel.dataset?.roleId;
  if (roleId && sel.value) {
    switchBackend(roleId, sel.value);
  }
});
drawerBodyEl?.addEventListener('keydown', e => {
  const input = e.target?.closest?.('[data-action="mem-search-input"]');
  if (input && e.key === 'Enter') {
    e.preventDefault();
    runMemorySearch();
    return;
  }
  const dz = e.target?.closest?.('[data-dropzone="pc-push"]');
  if (dz && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    document.getElementById('pcPushFileInput')?.click?.();
  }
});
drawerBodyEl?.addEventListener('dragover', e => {
  const dz = e.target?.closest?.('[data-dropzone="pc-push"]');
  if (!dz) return;
  const types = Array.from(e.dataTransfer?.types || []);
  const items = Array.from(e.dataTransfer?.items || []);
  if (types.includes('Files') || items.some(item => item.kind === 'file') || (e.dataTransfer?.files?.length ?? 0) > 0) {
    e.preventDefault();
    dz.classList?.add('drag-active');
  }
});
drawerBodyEl?.addEventListener('dragleave', e => {
  const dz = e.target?.closest?.('[data-dropzone="pc-push"]');
  if (dz && e.target === dz) {
    dz.classList?.remove('drag-active');
  }
});
drawerBodyEl?.addEventListener('drop', e => {
  const dz = e.target?.closest?.('[data-dropzone="pc-push"]');
  if (!dz) return;
  dz.classList?.remove('drag-active');
  const files = extractFilesFromTransfer(e.dataTransfer);
  if (files.length > 0) {
    e.preventDefault();
    void uploadFileToPcConsole(files[0]);
  }
});

function handleFileDropOrPaste(files, evt) {
  if (!files.length) return false;
  evt.preventDefault();
  handleSelectedFiles(files);
  return true;
}

const chatInputEl = document.getElementById('chatInput');
if (chatInputEl) {
  chatInputEl.addEventListener('focus', () => {
    clearMentionBlurTimer();
    clearSlashBlurTimer();
  });
  chatInputEl.addEventListener('input', () => {
    saveRoomDraft(appState.activeRoom, chatInputEl.value);
    if (!chatInputEl.value.trim()) {
      appState.pendingRetryClientMsgId = null;
      appState.pendingRetryRoomId = null;
    }
    autoResizeChatInput();
    updateMentionPopupFromInput();
    updateSlashPopupFromInput();
    renderDraftTargets();
  });
  chatInputEl.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    const st = appState.mentionState;
    if (st.open && st.items.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        st.activeIndex = (st.activeIndex + 1) % st.items.length;
        renderMentionPopup();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        st.activeIndex = (st.activeIndex - 1 + st.items.length) % st.items.length;
        renderMentionPopup();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const chosen = st.items[st.activeIndex] || st.items[0];
        if (chosen) applyMentionTag(chosen.tag);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMentionPopup();
        return;
      }
    }
    const sl = appState.slashState;
    if (sl.open && sl.items.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        sl.activeIndex = (sl.activeIndex + 1) % sl.items.length;
        renderSlashPopup();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        sl.activeIndex = (sl.activeIndex - 1 + sl.items.length) % sl.items.length;
        renderSlashPopup();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const chosen = sl.items[sl.activeIndex] || sl.items[0];
        if (chosen) applySlashCommand(chosen);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSlashPopup();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });
  chatInputEl.addEventListener('blur', e => {
    const rel = e?.relatedTarget;
    if (appState.mentionState.open && !(rel && rel.closest?.('#mentionPopup'))) {
      clearMentionBlurTimer();
      mentionBlurTimer = setTimeout(() => {
        mentionBlurTimer = null;
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        if (appState.mentionState.open && activeEl !== chatInputEl) {
          closeMentionPopup();
        }
      }, 120);
    }
    if (appState.slashState.open && !(rel && rel.closest?.('#slashPopup'))) {
      clearSlashBlurTimer();
      slashBlurTimer = setTimeout(() => {
        slashBlurTimer = null;
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        if (appState.slashState.open && activeEl !== chatInputEl) {
          closeSlashPopup();
        }
      }, 120);
    }
  });
  chatInputEl.addEventListener('paste', e => {
    const files = extractFilesFromTransfer(e.clipboardData);
    if (files.length > 0) {
      handleFileDropOrPaste(files, e);
    }
  });
  chatInputEl.addEventListener('dragover', e => {
    const types = Array.from(e.dataTransfer?.types || []);
    const items = Array.from(e.dataTransfer?.items || []);
    if (types.includes('Files') || items.some(item => item.kind === 'file') || (e.dataTransfer?.files?.length ?? 0) > 0) {
      e.preventDefault();
      document.getElementById('composer')?.classList.add('drag-active');
    }
  });
  chatInputEl.addEventListener('dragleave', () => {
    document.getElementById('composer')?.classList.remove('drag-active');
  });
  chatInputEl.addEventListener('drop', e => {
    document.getElementById('composer')?.classList.remove('drag-active');
    const files = extractFilesFromTransfer(e.dataTransfer);
    if (files.length > 0) {
      handleFileDropOrPaste(files, e);
    }
  });
}

const composerEl = document.getElementById('composer');
if (composerEl) {
  composerEl.addEventListener('dragover', e => {
    const types = Array.from(e.dataTransfer?.types || []);
    const items = Array.from(e.dataTransfer?.items || []);
    if (types.includes('Files') || items.some(item => item.kind === 'file') || (e.dataTransfer?.files?.length ?? 0) > 0) {
      e.preventDefault();
      composerEl.classList.add('drag-active');
    }
  });
  composerEl.addEventListener('dragleave', e => {
    if (e.target === composerEl) composerEl.classList.remove('drag-active');
  });
  composerEl.addEventListener('drop', e => {
    composerEl.classList.remove('drag-active');
    if (e.target === chatInputEl) return;
    const files = extractFilesFromTransfer(e.dataTransfer);
    if (files.length > 0) {
      handleFileDropOrPaste(files, e);
    }
  });
}

document.getElementById('authModeTabs')?.addEventListener('click', e => {
  const btn = e.target?.closest?.('[data-action="set-auth-mode"]');
  if (!btn) return;
  setAuthMode(btn.dataset?.mode);
});

document.getElementById('guestLoginForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const tokenVal = String(document.getElementById('guestTokenInput')?.value || '').trim();
  const passcodeVal = String(document.getElementById('guestPasscodeInput')?.value || '').trim();
  const errEl = document.getElementById('guestLoginErr');
  const btnEl = document.getElementById('guestLoginBtn');
  if (errEl) errEl.textContent = '';
  if (!tokenVal || !passcodeVal) {
    if (errEl) errEl.textContent = '请输入访客链接令牌与 6 位数字口令';
    return;
  }
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await fetch('/api/guest/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tokenVal, passcode: passcodeVal })
    });
    const text = await res.text();
    const data = safeJsonParse(text, {});
    if (res.status === 429) {
      const waitSec = data?.retryAfterSec || res.headers?.get?.('Retry-After') || 60;
      if (errEl) errEl.textContent = `尝试次数过多，请等待 ${waitSec} 秒后再试`;
      return;
    }
    if (!res.ok || !data?.ok) {
      const rem = Number.isInteger(data?.remainingAttempts) ? `（剩余 ${data.remainingAttempts} 次机会）` : '';
      if (errEl) errEl.textContent = `${data?.error || '访客令牌或口令不正确'}${rem}`;
      return;
    }
    const gTok = document.getElementById('guestTokenInput');
    const gPass = document.getElementById('guestPasscodeInput');
    if (gTok) gTok.value = '';
    if (gPass) gPass.value = '';
    if (stripSensitiveParamsFromLocation() === null) return;
    pendingGuestInviteGate = false;
    await bootstrap();
  } catch (err) {
    if (errEl) errEl.textContent = err.message;
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
});

document.getElementById('loginForm')?.addEventListener('submit', async e => {
  e.preventDefault();
  const token = document.getElementById('tokenInput').value.trim();
  const errEl = document.getElementById('loginErr');
  const loginBtn = document.getElementById('loginBtn');
  errEl.textContent = '';
  if (!token) {
    errEl.textContent = '请输入访问口令';
    return;
  }
  loginBtn.disabled = true;
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    const text = await res.text();
    const data = safeJsonParse(text, {});
    if (res.status === 429) {
      const waitSec = data?.retryAfterSec || res.headers.get('Retry-After') || 60;
      errEl.textContent = `尝试次数过多，请等待 ${waitSec} 秒后再试`;
      return;
    }
    if (!res.ok || !data?.ok) {
      errEl.textContent = data?.error || '访问口令不正确，请核对本机 data/session.token';
      return;
    }
    document.getElementById('tokenInput').value = '';
    pendingGuestInviteGate = false;
    await bootstrap();
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    loginBtn.disabled = false;
  }
});

function handleLayeredOverlayBack() {
  const lightboxEl = document.getElementById('lightboxModal');
  if (lightboxEl?.classList?.contains?.('open')) {
    closeLightbox();
    return true;
  }
  if (appState.openMsgMoreSeq !== null) {
    closeMsgMoreMenu({ restoreFocus: true });
    return true;
  }
  if (appState.topbarMoreOpen) {
    closeTopbarMoreMenu({ restoreFocus: true });
    return true;
  }
  if (appState.activeDrawer || document.getElementById('drawerBackdrop')?.classList?.contains?.('open')) {
    closeDrawer({ restoreFocus: true });
    return true;
  }
  if (appState.roomSearch.open) {
    closeRoomSearch({ restoreFocus: true });
    return true;
  }
  const sidebarEl = document.getElementById('sidebar');
  if (sidebarEl?.classList?.contains?.('mobile-open')) {
    closeMobileSidebar({ restoreFocus: true });
    return true;
  }
  return false;
}

if (HAS_BROWSER_EVENTS) {
  window.addEventListener('keydown', e => {
    if (e.key === 'Tab') {
      const lightboxEl = document.getElementById('lightboxModal');
      if (lightboxEl?.classList?.contains?.('open')) {
        trapTabInContainer(e, lightboxEl);
        return;
      }
      const drawerBackdropEl = document.getElementById('drawerBackdrop');
      if (appState.activeDrawer || drawerBackdropEl?.classList?.contains?.('open')) {
        const panel = document.getElementById('drawerPanel') || drawerBackdropEl;
        trapTabInContainer(e, panel);
        return;
      }
      const sidebarEl = document.getElementById('sidebar');
      if (sidebarEl?.classList?.contains?.('mobile-open')) {
        trapTabInContainer(e, sidebarEl);
        return;
      }
      return;
    }
    if (e.key === 'Escape') {
      if (appState.mentionState.open) {
        e.preventDefault();
        closeMentionPopup();
        return;
      }
      if (appState.slashState.open) {
        e.preventDefault();
        closeSlashPopup();
        return;
      }
      if (handleLayeredOverlayBack()) {
        e.preventDefault();
      }
    }
  });

  const scrollEl = getChatScrollEl();
  if (scrollEl && typeof scrollEl.addEventListener === 'function') {
    scrollEl.addEventListener('scroll', () => {
      const dist = (scrollEl.scrollHeight || 0) - (scrollEl.scrollTop || 0) - (scrollEl.clientHeight || 0);
      appState.chatPinnedNearBottom = dist <= 64;
    });
  }

  let lastViewportH = Number(window.innerHeight || 0);
  const syncViewportScrollAnchor = () => {
    const sc = getChatScrollEl();
    const vv = window.visualViewport;
    const curH = Number(vv?.height || window.innerHeight || 0);
    const baseH = Math.max(lastViewportH, Number(window.innerHeight || 0));
    if (curH > lastViewportH) lastViewportH = curH;
    const isNarrow = Number(window.innerWidth || 0) > 0 && Number(window.innerWidth || 0) <= 780;
    const imeVisible = isNarrow && vv && baseH > 0 && (baseH - curH) > 120;
    if (document.body?.classList) {
      if (imeVisible) document.body.classList.add('ime-open');
      else document.body.classList.remove('ime-open');
    }
    if (sc && appState.chatPinnedNearBottom) {
      const pin = () => {
        sc.scrollTop = sc.scrollHeight;
      };
      pin();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(pin);
      }
    }
  };
  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    window.visualViewport.addEventListener('resize', syncViewportScrollAnchor);
  }
  window.addEventListener('resize', syncViewportScrollAnchor);
  if (typeof ResizeObserver === 'function' && scrollEl) {
    try {
      let prevScrollBoxH = scrollEl.clientHeight || 0;
      const ro = new ResizeObserver(() => {
        const nextH = scrollEl.clientHeight || 0;
        if (nextH !== prevScrollBoxH) {
          prevScrollBoxH = nextH;
          if (appState.chatPinnedNearBottom) {
            scrollEl.scrollTop = scrollEl.scrollHeight;
          }
        }
      });
      ro.observe(scrollEl);
    } catch {}
  }

  window.addEventListener('online', () => {
    isOffline = false;
    sseErrorCount = 0;
    setConnState('resyncing', '网络已恢复，正在自动重连并同步消息…');
    renderReplyModeBar();
    void handleNetworkOrForegroundResume(true);
  });
  window.addEventListener('offline', () => {
    isOffline = true;
    stopFallbackPoller();
    setConnState('reconnecting', '网络已断开，等待恢复…');
    renderReplyModeBar();
  });
  window.addEventListener('pageshow', () => {
    if (!isOffline) void handleNetworkOrForegroundResume(false);
  });
  window.addEventListener('focus', () => {
    if (!isOffline) void handleNetworkOrForegroundResume(false);
  });
  window.addEventListener('hashchange', () => {
    applyRoomHashIfPresent();
  });
}

if (typeof window !== 'undefined') {
  window.__myAiTeamSelectRoom = (roomId) => {
    const id = String(roomId || '').trim();
    if (!id) return false;
    if (!appState.rooms.length) {
      pendingRoomDeepLink = id;
      return true;
    }
    if (!appState.rooms.some(r => r.room_id === id)) return false;
    selectRoom(id);
    return true;
  };
  window.__myAiTeamReceiveShare = (rawPayload) => receiveNativeShare(rawPayload);
  window.__myAiTeamReceiveRoomShare = (rawPayload) => receiveNativeShare(rawPayload, true);
  window.__myAiTeamGetImageShareRoomId = getNativeImageShareRoomId;
  window.__myAiTeamReceiveShareImages = (rawPayload) => receiveNativeShareImages(rawPayload);
  window.__myAiTeamHandleBack = () => handleLayeredOverlayBack();
  window.__myAiTeamOnNativeShellSync = (info) => {
    if (info && typeof info === 'object') {
      appState.nativeShell = { ...info };
    }
    renderNativeShellTopbarUi();
    syncNativeShellTheme();
    postNativeShellAction({ action: 'native_ready' });
  };
  if (window.__myAiTeamNativeShell && typeof window.__myAiTeamNativeShell === 'object') {
    appState.nativeShell = { ...window.__myAiTeamNativeShell };
  }
}

if (typeof document !== 'undefined') {
  document.onvisibilitychange = () => {
    if (document.visibilityState === 'hidden' && (voicePhase === 'recording' || voicePhase === 'requesting')) {
      cancelVoiceRecording();
    } else if (document.visibilityState === 'visible' && !isOffline) {
      void handleNetworkOrForegroundResume(false);
    }
  };
}

const savedTheme = localStorage.getItem('my_ai_team_theme');
if (savedTheme) document.documentElement.setAttribute('data-theme', savedTheme);
const savedVoiceLang = localStorage.getItem('my_ai_team_voice_lang');
if (savedVoiceLang && ALLOWED_VOICE_LANGS.has(savedVoiceLang)) {
  setVoiceLanguage(savedVoiceLang);
}
try {
  const savedDesktopNotify = localStorage.getItem(DESKTOP_NOTIFY_STORAGE_KEY);
  if (savedDesktopNotify === '1') {
    appState.desktopNotifyEnabled = typeof Notification === 'function'
      ? Notification.permission === 'granted'
      : true;
  }
} catch {}
renderNativeShellTopbarUi();
syncSendButtonState();
bootstrap();
