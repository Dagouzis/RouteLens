/**
 * Sensitive data detection & interactive redaction engine for MemoryPanel.
 *
 * Levels:
 * - "standard": proxy share links, UUIDs, passwords, tokens, keys, ShortIds, high-entropy secrets
 * - "strict": standard + IPv4 addresses + email addresses (safe for screenshots / demos)
 * - "off": no redaction
 */

(function (global) {
  'use strict';

  const RULES = [
    {
      kind: 'private-key', label: '私钥', level: 'standard', priority: 105,
      regex: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/gi,
      valueGroup: 0,
    },
    {
      kind: 'access', label: '访问凭据', level: 'standard', priority: 102,
      regex: /(?:sk-(?:proj-)?|gh[pousr]_|github_pat_)[a-z0-9_-]{20,}|(?:https?|socks5h?):\/\/[^/\s:@]+:[^/\s@]+@/gi,
      valueGroup: 0,
    },
    {
      kind: 'secret', label: '凭据', level: 'standard', priority: 91,
      regex: /(?:密码|口令|password|passwd)[ \t]+(?=[!-~]{8,})(?=[^ \t\n]{0,48}[\d@!#$%*])([!-~]{8,})/gi,
      valueGroup: 1,
    },
    // 1. Proxy / node share links (highest priority, covers whole URI)
    {
      kind: 'link',
      label: '节点链接',
      level: 'standard',
      priority: 100,
      regex: /\b(?:vless|vmess|trojan|ss|ssr|hysteria2|hy2|tuic):\/\/[^\s<>"'`]+/gi,
      valueGroup: 0,
    },
    // 2. Bearer / API tokens inline
    {
      kind: 'token',
      label: '令牌',
      level: 'standard',
      priority: 95,
      regex: /\bBearer\s+([A-Za-z0-9_\-\.=]{12,})/gi,
      valueGroup: 1,
    },
    // 3. Explicit Chinese/English sensitive key-value pairs
    {
      kind: 'secret',
      label: '凭据',
      level: 'standard',
      priority: 90,
      regex:
        /(?:(?:root\s*)?密码|口令|密钥|私钥|公钥|ShortId|short_id|\bsid|\bpbk|password|passwd|pwd|api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|token)["']?[ \t]*[:：=][ \t]*["']?([A-Za-z0-9_\-+/=.!@#$%^&*~]{6,300})/gi,
      valueGroup: 1,
      skipValues: /^(?:redacted$|masked$|https?:|\/|[A-Z]:\\)/i,
    },
    // 4. Standard UUID
    {
      kind: 'uuid',
      label: 'UUID',
      level: 'standard',
      priority: 80,
      regex: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      valueGroup: 0,
    },
    // 5. Long hex secrets (32+ hex chars, e.g. Bearer tokens / hashes)
    {
      kind: 'token',
      label: '长密钥',
      level: 'standard',
      priority: 75,
      regex: /\b[0-9a-f]{32,128}\b/gi,
      valueGroup: 0,
    },
    // 6. Strict mode: Email addresses
    {
      kind: 'email',
      label: '邮箱',
      level: 'strict',
      priority: 60,
      regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      valueGroup: 0,
    },
    // 7. Strict mode: IPv4 addresses (skip common localhost/mask or version-like strings)
    {
      kind: 'ip',
      label: 'IP地址',
      level: 'strict',
      priority: 55,
      regex: /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g,
      valueGroup: 0,
      skipValues: /^(?:127\.0\.0\.1|0\.0\.0\.0|255\.255\.255\.\d+)$/,
    },
  ];

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function isRuleActive(rule, level) {
    if (level === 'off') return false;
    if (level === 'strict') return true;
    return rule.level === 'standard';
  }

  function findSpans(text, level) {
    if (!text || level === 'off') return [];
    const candidates = [];

    for (const rule of RULES) {
      if (!isRuleActive(rule, level)) continue;
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(text)) !== null) {
        const fullText = match[0];
        const val = rule.valueGroup > 0 ? match[rule.valueGroup] : fullText;
        if (!val) continue;

        // Trim trailing Chinese punctuation / closing parens if accidentally caught
        const cleaned = val.replace(/[）)】,，。；;]+$/, '');
        if (cleaned.length < 6 && rule.kind !== 'ip') continue;
        if (rule.skipValues && rule.skipValues.test(cleaned)) continue;

        // Avoid masking pure file paths like /home/ubuntu/mem-token.txt
        if (cleaned.startsWith('/') || cleaned.includes(':\\') || cleaned.endsWith('.txt') || cleaned.endsWith('.json')) {
          continue;
        }

        const groupOffset = rule.valueGroup > 0 ? fullText.lastIndexOf(val) : 0;
        const start = match.index + Math.max(0, groupOffset);
        const end = start + cleaned.length;

        candidates.push({
          start,
          end,
          text: cleaned,
          kind: rule.kind,
          label: rule.label,
          priority: rule.priority,
        });
      }
    }

    // Sort by priority desc, length desc, start asc -> keep non-overlapping spans
    candidates.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      const lenDiff = (b.end - b.start) - (a.end - a.start);
      if (lenDiff !== 0) return lenDiff;
      return a.start - b.start;
    });

    const accepted = [];
    for (const c of candidates) {
      const overlaps = accepted.some((a) => !(c.end <= a.start || c.start >= a.end));
      if (!overlaps) {
        accepted.push(c);
      }
    }

    accepted.sort((a, b) => a.start - b.start);
    return accepted;
  }

  function detectSensitive(text, level) {
    const spans = findSpans(text, level || 'standard');
    const kindCounts = {};
    for (const s of spans) {
      kindCounts[s.label] = (kindCounts[s.label] || 0) + 1;
    }
    return {
      count: spans.length,
      kindCounts,
      spans,
    };
  }

  function formatMaskedPreview(span) {
    const len = span.text.length;
    if (span.kind === 'link') {
      const proto = span.text.split('://')[0];
      return `${proto}://••••••••`;
    }
    if (span.kind === 'ip') {
      const parts = span.text.split('.');
      return `${parts[0]}.•••.•••.${parts[3]}`;
    }
    if (span.kind === 'email') {
      const atIdx = span.text.indexOf('@');
      const domain = atIdx >= 0 ? span.text.slice(atIdx) : '';
      return `••••${domain}`;
    }
    if (len <= 10) return '••••••••';
    return `${span.text.slice(0, 3)}••••••${span.text.slice(-2)}`;
  }

  function redactText(text, level) {
    if (!text || level === 'off') return text || '';
    const spans = findSpans(text, level || 'standard');
    if (!spans.length) return text;
    let out = '';
    let cursor = 0;
    for (const span of spans) {
      out += text.slice(cursor, span.start);
      out += `[已打码:${span.label}]`;
      cursor = span.end;
    }
    out += text.slice(cursor);
    return out;
  }

  function highlightPlainSegment(rawText, query) {
    const escaped = escapeHtml(rawText);
    if (!query || !query.trim()) return escaped;
    const tokens = query
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 1)
      .slice(0, 6);
    if (!tokens.length) return escaped;
    const pattern = new RegExp(`(${tokens.map(escapeRegExp).join('|')})`, 'gi');
    return escaped.replace(pattern, '<mark class="hl">$1</mark>');
  }

  /**
   * Render a line/block of text with search highlighting + interactive secret pills.
   */
  function renderTextHtml(text, options) {
    const opts = options || {};
    const maskLevel = opts.maskLevel || 'standard';
    const query = opts.query || '';
    const revealedSet = opts.revealedSet || null;
    const scopeKey = opts.scopeKey || 'item';

    if (!text) return '';
    const spans = findSpans(text, maskLevel);
    if (!spans.length) {
      return highlightPlainSegment(text, query);
    }

    let html = '';
    let cursor = 0;
    spans.forEach((span, idx) => {
      if (span.start > cursor) {
        html += highlightPlainSegment(text.slice(cursor, span.start), query);
      }
      const tokenId = `${scopeKey}:${idx}:${span.start}`;
      const isRevealed = revealedSet ? revealedSet.has(tokenId) : false;
      const preview = formatMaskedPreview(span);
      const display = isRevealed ? escapeHtml(span.text) : escapeHtml(preview);
      const cls = isRevealed ? 'secret-pill revealed' : 'secret-pill';
      const title = isRevealed
        ? `${span.label}（点击重新隐藏）`
        : `已隐藏${span.label}（点击临时显示）`;

      html +=
        `<button type="button" class="${cls}" data-secret-id="${escapeHtml(tokenId)}" ` +
        `data-secret-raw="${escapeHtml(span.text)}" data-secret-mask="${escapeHtml(preview)}" ` +
        `data-secret-label="${escapeHtml(span.label)}" title="${escapeHtml(title)}">` +
        `<span class="secret-tag">${escapeHtml(span.label)}</span>` +
        `<span class="secret-val">${display}</span>` +
        `</button>`;
      cursor = span.end;
    });

    if (cursor < text.length) {
      html += highlightPlainSegment(text.slice(cursor), query);
    }
    return html;
  }

  global.MemoryRedactor = {
    blocksWrite(value, key) {
      return findSpans(value, 'standard').some(s => {
        if (s.kind === 'uuid') return /^node\./i.test(key) || /uuid["']?[ \t:=：]+["']?$/i.test(value.slice(0,s.start));
        if (s.kind === 'token') return /bearer[ \t]+$/i.test(value.slice(0,s.start));
        return ['private-key','link','secret','access'].includes(s.kind);
      });
    },
    escapeHtml,
    findSpans,
    detectSensitive,
    redactText,
    renderTextHtml,
    highlightPlainSegment,
  };
})(window);
