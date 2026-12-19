function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderWebHtml(csrfToken: string): string {
  return WEB_HTML_TEMPLATE.replaceAll('__ARI_CSRF_TOKEN__', escapeHtmlAttr(csrfToken));
}

const WEB_HTML_TEMPLATE = `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="ari-csrf" content="__ARI_CSRF_TOKEN__" />
  <title>Ari</title>
  <style>
    :root,
    [data-theme="light"] {
      color-scheme: light;
      --bg-canvas: #F5F4F0;
      --bg-stage: #FAF9F5;
      --bg-stage-alt: #F3F1EC;
      --surface-subtle: #ECEAE4;
      --surface-subtle-hover: #E3E0D8;
      --surface-user: rgba(22, 22, 21, 0.046);
      --pill-active: #FAF9F5;
      --pill-shadow: 0 1px 2px rgba(20, 20, 19, 0.07);
      --popover-bg: #FAF9F5;
      --popover-shadow: 0 10px 28px -8px rgba(20, 20, 19, 0.14), 0 1px 2px rgba(20, 20, 19, 0.06);
      --hairline: rgba(22, 22, 21, 0.065);
      --hairline-strong: rgba(22, 22, 21, 0.12);
      --ink-1: #161615;
      --ink-2: #2E2D2A;
      --ink-3: #5C5B56;
      --ink-muted: #686762;
      --accent: #2454FF;
      --accent-soft: rgba(36, 84, 255, 0.10);
      --ok: #126E35;
      --warn: #9A5B0A;
      --danger: #B91C1C;
      --diff-add-bg: rgba(21, 128, 61, 0.075);
      --diff-add-fg: #14532D;
      --diff-add-bar: #126E35;
      --diff-del-bg: rgba(185, 28, 28, 0.068);
      --diff-del-fg: #7F1D1D;
      --diff-del-bar: #B91C1C;
      --code-bg: rgba(22, 22, 21, 0.038);
      --backdrop: rgba(20, 20, 19, 0.36);
      --send-bg: #161615;
      --send-fg: #F5F4F0;
    }

    [data-theme="dark"] {
      color-scheme: dark;
      --bg-canvas: #0C0C0E;
      --bg-stage: #111114;
      --bg-stage-alt: #151519;
      --surface-subtle: #18181C;
      --surface-subtle-hover: #202026;
      --surface-user: rgba(255, 255, 255, 0.048);
      --pill-active: #24242B;
      --pill-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.07), 0 1px 2px rgba(0, 0, 0, 0.35);
      --popover-bg: #16161A;
      --popover-shadow: 0 14px 34px -8px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      --hairline: rgba(255, 255, 255, 0.065);
      --hairline-strong: rgba(255, 255, 255, 0.12);
      --ink-1: #EDEDEF;
      --ink-2: #D4D4D8;
      --ink-3: #9A9AA3;
      --ink-muted: #8E8E98;
      --accent: #688BFF;
      --accent-soft: rgba(104, 139, 255, 0.14);
      --ok: #34D399;
      --warn: #FBBF24;
      --danger: #F87171;
      --diff-add-bg: rgba(52, 211, 153, 0.085);
      --diff-add-fg: #A7F3D0;
      --diff-add-bar: #34D399;
      --diff-del-bg: rgba(248, 113, 113, 0.085);
      --diff-del-fg: #FECACA;
      --diff-del-bar: #F87171;
      --code-bg: rgba(255, 255, 255, 0.042);
      --backdrop: rgba(0, 0, 0, 0.62);
      --send-bg: #EDEDEF;
      --send-fg: #0C0C0E;
    }

    *, *::before, *::after {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    html, body {
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--bg-canvas);
      color: var(--ink-1);
      font-family: 'Plus Jakarta Sans', 'Inter', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif;
      font-size: 14px;
      font-weight: 400;
      letter-spacing: -0.015em;
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
    }

    button, input, select, textarea {
      font-family: inherit;
      font-size: inherit;
      color: inherit;
      background: none;
      border: none;
      outline: none;
    }

    button {
      cursor: pointer;
    }

    button:disabled {
      opacity: 0.36;
      cursor: not-allowed;
    }

    button:focus-visible,
    input:focus-visible,
    select:focus-visible {
      outline: 1.5px solid var(--accent);
      outline-offset: 2px;
    }

    [hidden] {
      display: none !important;
    }

    .mono {
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, Menlo, Monaco, monospace;
      font-variant-numeric: tabular-nums;
    }

    /* Micro-tooltips for icon-first buttons */
    [data-tip] {
      position: relative;
    }

    [data-tip]::after {
      content: attr(data-tip);
      position: absolute;
      bottom: calc(100% + 6px);
      left: 50%;
      transform: translateX(-50%) translateY(2px);
      padding: 3px 7px;
      border-radius: 5px;
      background: var(--ink-1);
      color: var(--bg-canvas);
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11px;
      font-weight: 400;
      line-height: 1.3;
      white-space: nowrap;
      opacity: 0;
      pointer-events: none;
      transition: opacity 130ms ease, transform 130ms cubic-bezier(0.22, 1, 0.36, 1);
      z-index: 80;
    }

    .topbar [data-tip]::after,
    .stage-head [data-tip]::after {
      bottom: auto;
      top: calc(100% + 6px);
    }

    .icon-rail [data-tip]::after {
      bottom: auto;
      top: 50%;
      left: calc(100% + 8px);
      transform: translateY(-50%) translateX(-2px);
    }

    [data-tip]:hover:not(:disabled)::after {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }

    .icon-rail [data-tip]:hover:not(:disabled)::after {
      transform: translateY(-50%) translateX(0);
    }

    /* ---------- Root Unified Workspace Grid ---------- */
    .workspace {
      display: grid;
      grid-template-columns: 44px minmax(0, 52fr) minmax(0, 48fr);
      width: 100vw;
      height: 100vh;
      background: var(--bg-canvas);
      transition: grid-template-columns 280ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .workspace.stage-collapsed {
      grid-template-columns: 44px minmax(0, 1fr) 0px;
    }

    /* ---------- Far-Left 44px Quiet Icon Rail ---------- */
    .icon-rail {
      position: relative;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: space-between;
      padding: 10px 0 12px;
      border-right: 1px solid var(--hairline);
      background: var(--bg-canvas);
      z-index: 30;
      user-select: none;
    }

    .rail-stack {
      position: relative;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 4px;
      width: 100%;
    }

    .brand-mark {
      width: 32px;
      height: 30px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--ink-1);
      margin-bottom: 4px;
    }

    .rail-nav {
      position: relative;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 4px;
      width: 100%;
    }

    .rail-pill {
      position: absolute;
      left: 6px;
      top: 0;
      width: 32px;
      height: 32px;
      border-radius: 8px;
      background: var(--surface-subtle);
      transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease;
      pointer-events: none;
      z-index: 0;
    }

    .rail-bar {
      position: absolute;
      left: 0;
      top: 9px;
      width: 2px;
      height: 14px;
      border-radius: 0 2px 2px 0;
      background: var(--accent);
      transition: transform 260ms cubic-bezier(0.22, 1, 0.36, 1);
      pointer-events: none;
      z-index: 2;
    }

    .icon-btn {
      position: relative;
      z-index: 1;
      width: 32px;
      height: 32px;
      border-radius: 8px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--ink-3);
      transition: color 140ms ease, background-color 140ms ease, transform 110ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .icon-btn:hover:not(:disabled),
    .icon-btn.is-active {
      color: var(--ink-1);
    }

    .topbar .icon-btn:hover:not(:disabled),
    .stage-head .icon-btn:hover:not(:disabled) {
      background: var(--surface-subtle);
    }

    .icon-btn:active:not(:disabled) {
      transform: scale(0.93);
    }

    .rail-dot {
      position: absolute;
      top: 6px;
      right: 6px;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--accent);
    }

    /* ---------- Left Dialogue Column (52%) ---------- */
    .stream-col {
      position: relative;
      display: flex;
      flex-direction: column;
      height: 100vh;
      min-width: 0;
      background: var(--bg-canvas);
    }

    .topbar {
      position: relative;
      height: 46px;
      padding: 0 28px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-shrink: 0;
    }

    .topbar-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }

    .session-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 28px;
      padding: 0 8px;
      margin-left: -8px;
      border-radius: 7px;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12.5px;
      font-weight: 500;
      color: var(--ink-1);
      max-width: 240px;
      transition: background-color 140ms ease;
    }

    .session-pill span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .session-pill:hover,
    .session-pill[aria-expanded="true"] {
      background: var(--surface-subtle);
    }

    .sep {
      color: var(--ink-muted);
      opacity: 0.55;
      font-size: 12px;
      user-select: none;
    }

    .meta-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 24px;
      padding: 0 7px;
      border-radius: 6px;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      font-weight: 400;
      color: var(--ink-3);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      transition: background-color 130ms ease, color 130ms ease;
    }

    button.meta-chip:hover {
      background: var(--surface-subtle);
      color: var(--ink-1);
    }

    .meta-chip.is-warn {
      color: var(--warn);
      background: rgba(154, 91, 10, 0.08);
    }

    .topbar-actions {
      display: flex;
      align-items: center;
      gap: 2px;
      flex-shrink: 0;
    }

    .topbar-actions .icon-btn {
      width: 28px;
      height: 28px;
      border-radius: 7px;
    }

    .icon-btn.is-danger-live {
      color: var(--danger);
    }

    .live-indicator {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--accent);
      padding-right: 4px;
    }

    /* Session Switcher Popover */
    .session-popover {
      position: absolute;
      top: 44px;
      left: 20px;
      width: 280px;
      max-height: 320px;
      overflow-y: auto;
      background: var(--popover-bg);
      border: 1px solid var(--hairline-strong);
      border-radius: 11px;
      box-shadow: var(--popover-shadow);
      padding: 5px;
      z-index: 60;
    }

    .session-item {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 9px;
      border-radius: 7px;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12px;
      color: var(--ink-2);
      text-align: left;
      transition: background-color 120ms ease;
    }

    .session-item:hover {
      background: var(--surface-subtle);
      color: var(--ink-1);
    }

    .session-item.is-current {
      color: var(--ink-1);
      font-weight: 500;
      background: var(--surface-user);
    }

    .session-item-title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .session-item-count {
      font-size: 11px;
      color: var(--ink-3);
      flex-shrink: 0;
    }

    /* ---------- Clean Dialogue Stream (Zero Turn Numbers, Borderless Surface Blocks) ---------- */
    main#log {
      flex: 1;
      overflow-y: auto;
      padding: 16px 28px 24px;
      display: flex;
      flex-direction: column;
    }

    .stream-inner {
      width: 100%;
      max-width: 640px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }

    /* User Turn: Quiet Borderless Warm-Stone / Obsidian Micro-Luminance Block */
    .user-turn {
      position: relative;
      background: var(--surface-user);
      border-radius: 10px;
      padding: 10px 14px;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
    }

    .user-turn-text {
      font-size: 14.5px;
      line-height: 1.56;
      font-weight: 400;
      color: var(--ink-1);
      white-space: pre-wrap;
      word-break: break-word;
      min-width: 0;
      flex: 1;
    }

    .turn-hover-tools {
      position: absolute;
      top: 6px;
      right: 8px;
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2px;
      border-radius: 7px;
      background: var(--bg-stage);
      opacity: 0;
      pointer-events: none;
      transition: opacity 140ms ease;
    }

    .user-turn:hover .turn-hover-tools,
    .user-turn:focus-within .turn-hover-tools {
      opacity: 1;
      pointer-events: auto;
    }

    .mini-icon-btn {
      width: 24px;
      height: 24px;
      border-radius: 5px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--ink-3);
      transition: background-color 120ms ease, color 120ms ease;
    }

    .mini-icon-btn:hover {
      background: var(--surface-subtle);
      color: var(--ink-1);
    }

    /* Assistant Turn: Directly on Paper Canvas */
    .assistant-turn {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 0 2px;
    }

    .steps-container {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .step-box {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    /* Spring Collapsible Thought */
    .thought-wrap {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
    }

    .thought-toggle {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 7px;
      margin-left: -7px;
      border-radius: 6px;
      font-size: 12.5px;
      color: var(--ink-3);
      transition: color 130ms ease, background-color 130ms ease;
    }

    .thought-toggle:hover {
      color: var(--ink-1);
      background: var(--surface-user);
    }

    .thought-chev {
      display: inline-flex;
      transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .thought-toggle[aria-expanded="true"] .thought-chev {
      transform: rotate(90deg);
    }

    .thought-collapse {
      display: grid;
      grid-template-rows: 0fr;
      width: 100%;
      transition: grid-template-rows 280ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .thought-collapse.is-open {
      grid-template-rows: 1fr;
    }

    .thought-collapse-inner {
      overflow: hidden;
    }

    .thought-body {
      margin: 4px 0 6px 2px;
      padding-left: 11px;
      border-left: 1.5px solid var(--hairline-strong);
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12px;
      line-height: 1.58;
      color: var(--ink-3);
      white-space: pre-wrap;
      max-height: 220px;
      overflow-y: auto;
    }

    /* 1-Line Clickable Tool Anchors */
    .tools-list {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 2px;
    }

    .tool-anchor {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      max-width: 100%;
      padding: 4px 9px;
      margin-left: -9px;
      border-radius: 7px;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12px;
      line-height: 1.4;
      color: var(--ink-3);
      text-align: left;
      transition: background-color 140ms ease, color 140ms ease;
    }

    .tool-anchor:hover {
      background: var(--surface-user);
      color: var(--ink-1);
    }

    .tool-anchor.is-selected {
      background: var(--surface-subtle);
      color: var(--ink-1);
    }

    .tool-anchor.is-selected .t-name {
      color: var(--ink-1);
      font-weight: 500;
    }

    .t-lead {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 13px;
      height: 13px;
      flex-shrink: 0;
    }

    .t-dot-live {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--accent);
    }

    .t-dot-done {
      color: var(--ok);
      display: inline-flex;
    }

    .t-dot-err {
      color: var(--danger);
      display: inline-flex;
    }

    .t-name {
      color: var(--ink-3);
      flex-shrink: 0;
    }

    .t-arg {
      color: var(--ink-2);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .t-stat-add {
      color: var(--ok);
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }

    .t-stat-del {
      color: var(--danger);
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }

    .t-queue-tag {
      color: var(--accent);
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }

    .tool-sources {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      margin-top: 2px;
    }

    .source-chip {
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11px;
      color: var(--ink-3);
      background: var(--surface-user);
      padding: 2px 8px;
      border-radius: 6px;
      text-decoration: none;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .source-chip:hover {
      color: var(--ink-1);
      background: var(--surface-subtle);
    }

    /* Markdown Typography */
    .md-root {
      display: flex;
      flex-direction: column;
      gap: 9px;
      font-size: 14px;
      line-height: 1.64;
      color: var(--ink-1);
      word-break: break-word;
    }

    .md-p { margin: 0; }
    .md-h1, .md-h2, .md-h3, .md-h4 {
      margin: 4px 0 1px;
      line-height: 1.32;
      font-weight: 500;
      letter-spacing: -0.02em;
    }
    .md-h1 { font-size: 17px; }
    .md-h2 { font-size: 15.5px; }
    .md-h3 { font-size: 14.5px; }
    .md-h4 { font-size: 13.5px; color: var(--ink-3); }
    .md-list {
      margin: 0;
      padding-left: 19px;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .md-quote {
      padding: 3px 11px;
      border-left: 2px solid var(--hairline-strong);
      color: var(--ink-3);
    }
    .md-hr {
      border: 0;
      border-top: 1px solid var(--hairline);
      margin: 4px 0;
    }
    .md-inline-code {
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12.5px;
      background: var(--code-bg);
      padding: 1.5px 5px;
      border-radius: 5px;
      color: var(--ink-1);
    }
    .md-link {
      color: var(--accent);
      text-decoration: underline;
      text-underline-offset: 2px;
    }

    .code-frame {
      border-radius: 9px;
      background: var(--code-bg);
      overflow: hidden;
      margin: 2px 0;
    }

    .code-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 5px 10px;
      border-bottom: 1px solid var(--hairline);
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--ink-3);
    }

    .code-frame pre {
      padding: 10px 12px;
      overflow-x: auto;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12.5px;
      line-height: 1.55;
      color: var(--ink-1);
    }

    .error-banner,
    .notice-banner {
      padding: 8px 11px;
      border-radius: 8px;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12px;
      line-height: 1.5;
      white-space: pre-wrap;
    }

    .error-banner {
      background: var(--diff-del-bg);
      color: var(--danger);
    }

    .notice-banner {
      background: var(--surface-user);
      color: var(--ink-2);
    }

    /* ---------- Recessed Bottom Composer (--surface-subtle) ---------- */
    footer.composer-dock {
      padding: 8px 28px 16px;
      flex-shrink: 0;
    }

    form.composer-box {
      width: 100%;
      max-width: 640px;
      margin: 0 auto;
      background: var(--surface-subtle);
      border-radius: 12px;
      padding: 9px 10px 8px 11px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      transition: box-shadow 150ms ease;
    }

    form.composer-box:focus-within {
      box-shadow: 0 0 0 1.5px var(--accent-soft);
    }

    .composer-row-top {
      display: flex;
      align-items: center;
      gap: 7px;
    }

    .at-trigger {
      width: 24px;
      height: 24px;
      border-radius: 6px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--ink-3);
      flex-shrink: 0;
      transition: background-color 120ms ease, color 120ms ease;
    }

    .at-trigger:hover {
      background: var(--pill-active);
      color: var(--ink-1);
    }

    .ctx-token-chip {
      display: inline-flex;
      align-items: center;
      height: 22px;
      padding: 0 7px;
      border-radius: 5.5px;
      background: var(--pill-active);
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--ink-1);
      flex-shrink: 0;
    }

    #prompt {
      flex: 1;
      min-width: 0;
      height: 26px;
      font-size: 14px;
      color: var(--ink-1);
    }

    #prompt::placeholder {
      color: var(--ink-3);
      opacity: 1;
    }

    .composer-row-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }

    .composer-bar-left {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    /* Shared Segmented MotionHighlight Track */
    .seg-track {
      position: relative;
      display: inline-flex;
      align-items: center;
      padding: 2px;
      border-radius: 7.5px;
      background: rgba(22, 22, 21, 0.045);
    }

    [data-theme="dark"] .seg-track {
      background: rgba(255, 255, 255, 0.045);
    }

    .seg-pill {
      position: absolute;
      top: 2px;
      left: 2px;
      height: calc(100% - 4px);
      border-radius: 6px;
      background: var(--pill-active);
      box-shadow: var(--pill-shadow);
      transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1), width 240ms cubic-bezier(0.22, 1, 0.36, 1);
      pointer-events: none;
      z-index: 0;
    }

    .mode-btn {
      position: relative;
      z-index: 1;
      width: 28px;
      height: 22px;
      border-radius: 6px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--ink-3);
      transition: color 130ms ease;
    }

    .mode-btn.is-active,
    .mode-btn:hover {
      color: var(--ink-1);
    }

    .mode-readout {
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--ink-3);
    }

    .send-circle {
      width: 28px;
      height: 28px;
      border-radius: 50%;
      background: var(--send-bg);
      color: var(--send-fg);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      transition: transform 120ms cubic-bezier(0.22, 1, 0.36, 1), opacity 140ms ease;
    }

    .send-circle:hover:not(:disabled) {
      transform: scale(1.04);
    }

    .send-circle:active:not(:disabled) {
      transform: scale(0.94);
    }

    .send-circle.is-streaming {
      background: var(--ink-1);
      color: var(--bg-canvas);
    }

    /* ---------- Right Unified Inspector Stage (48% — Same Warm Editorial Sheet) ---------- */
    aside.inspector-stage {
      display: flex;
      flex-direction: column;
      height: 100vh;
      min-width: 0;
      background: var(--bg-stage);
      border-left: 1px solid var(--hairline);
      overflow: hidden;
    }

    .workspace.stage-collapsed aside.inspector-stage {
      border-left-color: transparent;
    }

    .stage-head {
      height: 46px;
      padding: 0 14px;
      border-bottom: 1px solid var(--hairline);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-shrink: 0;
    }

    /* Icon + Live Metric ONLY Stage Tabs inside Recessed Track */
    .stage-tabs {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2px;
      border-radius: 8px;
      background: var(--surface-subtle);
    }

    .stage-tab-pill {
      position: absolute;
      top: 2px;
      left: 2px;
      height: 26px;
      border-radius: 6px;
      background: var(--pill-active);
      box-shadow: var(--pill-shadow);
      transition: transform 250ms cubic-bezier(0.22, 1, 0.36, 1), width 250ms cubic-bezier(0.22, 1, 0.36, 1);
      pointer-events: none;
      z-index: 0;
    }

    .stage-tab {
      position: relative;
      z-index: 1;
      height: 26px;
      padding: 0 9px;
      border-radius: 6px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      font-weight: 400;
      color: var(--ink-3);
      font-variant-numeric: tabular-nums;
      transition: color 140ms ease;
    }

    .stage-tab:hover,
    .stage-tab.is-active {
      color: var(--ink-1);
    }

    .stage-tab.is-active {
      font-weight: 500;
    }

    .stage-tab.has-alert .tab-metric {
      color: var(--accent);
    }

    .stage-head-right {
      display: flex;
      align-items: center;
      gap: 4px;
    }

    .stage-head-right .icon-btn {
      width: 28px;
      height: 28px;
      border-radius: 7px;
    }

    .stage-body {
      position: relative;
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .stage-panel {
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
      width: 100%;
    }

    .stage-panel.slide-right {
      animation: stageSlideRight 250ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .stage-panel.slide-left {
      animation: stageSlideLeft 250ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    @keyframes stageSlideRight {
      from { opacity: 0; transform: translateX(18px); }
      to { opacity: 1; transform: translateX(0); }
    }

    @keyframes stageSlideLeft {
      from { opacity: 0; transform: translateX(-18px); }
      to { opacity: 1; transform: translateX(0); }
    }

    /* Panel 1: Diff & Tool Inspector */
    .inspector-subbar {
      height: 38px;
      padding: 0 16px;
      border-bottom: 1px solid var(--hairline);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-shrink: 0;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12px;
    }

    .inspector-path-group {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .inspector-tool-tag {
      color: var(--ink-3);
      font-size: 11.5px;
      flex-shrink: 0;
    }

    .inspector-file-path {
      color: var(--ink-1);
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .inspector-stats-group {
      display: flex;
      align-items: center;
      gap: 9px;
      flex-shrink: 0;
      font-variant-numeric: tabular-nums;
    }

    .inspector-pager {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      color: var(--ink-3);
    }

    .pager-icon-btn {
      width: 22px;
      height: 22px;
      border-radius: 5px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--ink-3);
    }

    .pager-icon-btn:hover:not(:disabled) {
      background: var(--surface-subtle);
      color: var(--ink-1);
    }

    .inspector-canvas {
      flex: 1;
      overflow: auto;
      padding: 4px 0;
    }

    .empty-stage {
      height: 100%;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 8px;
      color: var(--ink-3);
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12px;
      opacity: 0.72;
    }

    /* Harmonized Editorial Diff Table */
    .diff-table {
      width: 100%;
      border-collapse: collapse;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12px;
      line-height: 1.68;
      font-variant-numeric: tabular-nums;
    }

    .diff-table td {
      padding: 0;
      vertical-align: top;
      white-space: pre;
    }

    .diff-hunk-row td {
      padding: 4px 16px;
      background: var(--bg-stage-alt);
      color: var(--ink-3);
      font-size: 11.5px;
    }

    .d-ln {
      width: 38px;
      padding-right: 8px !important;
      text-align: right;
      color: var(--ink-3);
      user-select: none;
    }

    .d-ln-old {
      padding-left: 12px !important;
    }

    .d-sig {
      width: 18px;
      text-align: center;
      color: var(--ink-3);
      user-select: none;
    }

    .d-code {
      padding-right: 16px !important;
      color: var(--ink-2);
    }

    .d-row-add {
      background: var(--diff-add-bg);
    }

    .d-row-add .d-ln-old {
      box-shadow: inset 2px 0 0 var(--diff-add-bar);
    }

    .d-row-add .d-sig {
      color: var(--diff-add-bar);
    }

    .d-row-add .d-code {
      color: var(--diff-add-fg);
    }

    .d-row-del {
      background: var(--diff-del-bg);
    }

    .d-row-del .d-ln-old {
      box-shadow: inset 2px 0 0 var(--diff-del-bar);
    }

    .d-row-del .d-sig {
      color: var(--diff-del-bar);
    }

    .d-row-del .d-code {
      color: var(--diff-del-fg);
    }

    .diff-omitted-row td {
      padding: 6px 16px;
      color: var(--ink-3);
      font-size: 11.5px;
    }

    /* Non-Diff Tool Inspector View */
    .tool-detail-pane {
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12px;
    }

    .tool-io-block {
      padding: 11px 13px;
      border-radius: 9px;
      background: var(--code-bg);
      color: var(--ink-2);
      line-height: 1.58;
      white-space: pre-wrap;
      word-break: break-word;
      overflow-x: auto;
    }

    .tool-io-block.is-err {
      background: var(--diff-del-bg);
      color: var(--danger);
    }

    /* ---------- Unified Recessed Approval Dock (#approvalDrawer) ---------- */
    footer.approval-drawer {
      padding: 10px 16px 16px;
      flex-shrink: 0;
      background: var(--bg-stage);
    }

    .approval-surface {
      background: var(--surface-subtle);
      border-radius: 12px;
      padding: 9px 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .approval-meta-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 0 3px;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--ink-3);
    }

    .approval-rule-token {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      color: var(--ink-1);
      min-width: 0;
    }

    .approval-rule-token span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .approval-meta-right {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }

    /* Icon + Micro-Keycap Segmented Action Track */
    .approval-track {
      position: relative;
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      padding: 2px;
      border-radius: 8.5px;
      background: rgba(22, 22, 21, 0.045);
    }

    [data-theme="dark"] .approval-track {
      background: rgba(255, 255, 255, 0.045);
    }

    .approval-pill {
      position: absolute;
      top: 2px;
      left: 2px;
      height: calc(100% - 4px);
      border-radius: 6.5px;
      background: var(--pill-active);
      box-shadow: var(--pill-shadow);
      transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1), width 220ms cubic-bezier(0.22, 1, 0.36, 1);
      pointer-events: none;
      z-index: 0;
    }

    .gate-btn {
      position: relative;
      z-index: 1;
      height: 30px;
      border-radius: 6.5px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      color: var(--ink-2);
      transition: color 130ms ease, transform 100ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .gate-btn:hover:not(:disabled),
    .gate-btn.is-focused {
      color: var(--ink-1);
    }

    .gate-btn:active:not(:disabled) {
      transform: scale(0.96);
    }

    .gate-btn.is-allow svg {
      color: var(--ok);
    }

    .gate-btn.is-deny:hover svg {
      color: var(--danger);
    }

    .keycap-tag {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 17px;
      height: 17px;
      padding: 0 4px;
      border-radius: 4px;
      background: var(--surface-user);
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11px;
      font-weight: 500;
      color: var(--ink-3);
      line-height: 1;
    }

    .gate-btn.is-focused .keycap-tag,
    .gate-btn:hover .keycap-tag {
      color: var(--ink-1);
    }

    /* ---------- Panel 2: KV-Cache Proportional HUD ---------- */
    .cache-pane {
      padding: 22px 20px;
      display: flex;
      flex-direction: column;
      gap: 20px;
      overflow-y: auto;
    }

    .cache-hero-row {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 12px;
    }

    .cache-big-num {
      font-size: 32px;
      font-weight: 400;
      letter-spacing: -0.03em;
      line-height: 1.1;
      color: var(--ink-1);
      font-variant-numeric: tabular-nums;
    }

    .cache-tags {
      display: flex;
      align-items: center;
      gap: 8px;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--ink-3);
      font-variant-numeric: tabular-nums;
    }

    .quant-wrap {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .quant-track {
      display: flex;
      gap: 2px;
      width: 100%;
      height: 6px;
    }

    .quant-read {
      background: var(--accent);
      border-radius: 3px 1px 1px 3px;
      transition: flex-grow 300ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .quant-fresh {
      background: var(--surface-subtle-hover);
      border-radius: 1px 3px 3px 1px;
      transition: flex-grow 300ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .quant-scale {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--ink-3);
      font-variant-numeric: tabular-nums;
    }

    .quant-scale-strong {
      color: var(--ink-1);
    }

    .kv-list {
      display: flex;
      flex-direction: column;
      border-top: 1px solid var(--hairline);
    }

    .kv-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 10px 2px;
      border-bottom: 1px solid var(--hairline);
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12px;
    }

    .kv-k {
      color: var(--ink-3);
      flex-shrink: 0;
    }

    .kv-v {
      color: var(--ink-1);
      text-align: right;
      font-variant-numeric: tabular-nums;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* ---------- Panel 3: Turn Checkpoints & Environment ---------- */
    .history-pane {
      padding: 12px 20px 20px;
      display: flex;
      flex-direction: column;
      gap: 16px;
      overflow-y: auto;
    }

    .checkpoint-list {
      display: flex;
      flex-direction: column;
    }

    .checkpoint-row {
      display: grid;
      grid-template-columns: 32px minmax(0, 1fr) auto;
      column-gap: 10px;
      align-items: center;
      padding: 11px 0;
      border-bottom: 1px solid var(--hairline);
    }

    .cp-idx {
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--ink-3);
      font-variant-numeric: tabular-nums;
    }

    .checkpoint-row.is-head .cp-idx {
      color: var(--accent);
      font-weight: 500;
    }

    .cp-body {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }

    .cp-title {
      font-size: 13px;
      color: var(--ink-1);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .cp-meta {
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--ink-3);
    }

    .cp-actions {
      display: inline-flex;
      align-items: center;
      gap: 2px;
    }

    /* ---------- Zero-Prose Settings & OAuth Modal ---------- */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: var(--backdrop);
      display: none;
      place-items: center;
      padding: 20px;
      z-index: 90;
    }

    .modal-backdrop.open {
      display: grid;
    }

    .modal-sheet {
      width: 100%;
      max-width: 440px;
      background: var(--bg-stage);
      border: 1px solid var(--hairline-strong);
      border-radius: 14px;
      box-shadow: var(--popover-shadow);
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 13px;
    }

    .modal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .modal-title {
      font-size: 14.5px;
      font-weight: 500;
      color: var(--ink-1);
    }

    .field-group {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .field-label {
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--ink-3);
    }

    .field-input,
    .field-select {
      width: 100%;
      height: 34px;
      padding: 0 10px;
      border-radius: 8px;
      background: var(--surface-subtle);
      color: var(--ink-1);
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12.5px;
    }

    .status-mono {
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--ink-3);
    }

    .oauth-card {
      padding: 10px 12px;
      border-radius: 9px;
      background: var(--surface-user);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .oauth-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 12px;
    }

    .oauth-card a {
      color: var(--accent);
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 11.5px;
      word-break: break-all;
    }

    .device-code {
      font-family: 'JetBrains Mono', 'SF Mono', ui-monospace, monospace;
      font-size: 16px;
      font-weight: 500;
      letter-spacing: 0.12em;
      color: var(--ink-1);
      background: var(--surface-subtle);
      padding: 6px 10px;
      border-radius: 7px;
      display: inline-block;
      margin-top: 4px;
    }

    .modal-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .pill-action-btn {
      height: 32px;
      padding: 0 12px;
      border-radius: 8px;
      background: var(--surface-subtle);
      color: var(--ink-1);
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12.5px;
      font-weight: 500;
      transition: background-color 130ms ease, transform 100ms ease;
    }

    .pill-action-btn:hover:not(:disabled) {
      background: var(--surface-subtle-hover);
    }

    .pill-action-btn.is-primary {
      background: var(--send-bg);
      color: var(--send-fg);
    }

    .pill-action-btn.is-danger {
      color: var(--danger);
    }

    @media (max-width: 960px) {
      .workspace {
        grid-template-columns: 44px minmax(0, 1fr) 0px;
      }
      .workspace.mobile-stage-open {
        grid-template-columns: 44px 0px minmax(0, 1fr);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        animation-duration: 0.01ms !important;
        transition-duration: 0.01ms !important;
      }
    }
  </style>
</head>
<body>
  <div id="workspaceRoot" class="workspace">
    <!-- Far-Left 44px Quiet Icon Rail -->
    <nav class="icon-rail" aria-label="Workspace">
      <div class="rail-stack">
        <div id="brandMark" class="brand-mark" aria-hidden="true"></div>
        <div id="railNav" class="rail-nav">
          <div id="railPill" class="rail-pill"></div>
          <div id="railBar" class="rail-bar"></div>
          <button id="clearBtn" class="icon-btn" type="button" data-rail="new" data-tip="New" aria-label="New session"></button>
          <button id="sessionsRailBtn" class="icon-btn" type="button" data-rail="sessions" data-tip="Sessions" aria-label="Sessions"></button>
          <button id="stageRailBtn" class="icon-btn is-active" type="button" data-rail="stage" data-tip="Inspector" aria-label="Toggle inspector">
            <span id="railPendingDot" class="rail-dot" hidden></span>
          </button>
          <button id="settingsBtn" class="icon-btn" type="button" data-rail="settings" data-tip="Credentials" aria-label="Settings"></button>
        </div>
      </div>

      <div class="rail-stack">
        <button id="themeBtn" class="icon-btn" type="button" data-tip="Theme" aria-label="Toggle theme"></button>
      </div>
    </nav>

    <!-- Left Column: Dialogue Stream + Recessed Composer -->
    <div class="stream-col">
      <header class="topbar">
        <div class="topbar-left">
          <button id="sessionTriggerBtn" class="session-pill" type="button" aria-haspopup="true" aria-expanded="false">
            <span id="sessionLabel">session</span>
          </button>
          <select id="sessionSelect" hidden aria-hidden="true"></select>
          <span class="sep" aria-hidden="true">·</span>
          <button id="modelBadge" class="meta-chip" type="button" title="Model">…</button>
          <span id="contextBadge" class="meta-chip" title="Context">0%</span>
          <button id="trustBadge" class="meta-chip is-warn" type="button" hidden data-tip="Trust" aria-label="Trust workspace"></button>
        </div>

        <div class="topbar-actions">
          <span id="status" class="live-indicator" hidden></span>
          <button id="forkBtn" class="icon-btn" type="button" data-tip="Fork" aria-label="Fork session"></button>
          <button id="rewindBtn" class="icon-btn" type="button" data-tip="Rewind" aria-label="Rewind turn"></button>
          <button id="compactBtn" class="icon-btn" type="button" data-tip="Compact" aria-label="Compact context"></button>
          <button id="stopBtn" class="icon-btn" type="button" disabled hidden data-tip="Stop" aria-label="Stop turn"></button>
        </div>

        <div id="sessionPopover" class="session-popover" role="menu" hidden></div>
      </header>

      <main id="log">
        <div id="streamInner" class="stream-inner"></div>
      </main>

      <footer class="composer-dock">
        <form id="chatForm" class="composer-box" autocomplete="off">
          <div class="composer-row-top">
            <button id="atBtn" class="at-trigger" type="button" data-tip="@file" aria-label="Mention file"></button>
            <span id="fileMentionChip" class="ctx-token-chip" hidden></span>
            <input id="prompt" placeholder="Message…" autocomplete="off" aria-label="Prompt" />
          </div>
          <div class="composer-row-bar">
            <div class="composer-bar-left">
              <div id="modeTrack" class="seg-track" role="radiogroup" aria-label="Mode">
                <div id="modePill" class="seg-pill"></div>
                <button type="button" class="mode-btn is-active" role="radio" aria-checked="true" data-mode="ask" data-tip="Ask" aria-label="Ask mode"></button>
                <button type="button" class="mode-btn" role="radio" aria-checked="false" data-mode="auto" data-tip="Auto" aria-label="Auto mode"></button>
                <button type="button" class="mode-btn" role="radio" aria-checked="false" data-mode="read" data-tip="Read" aria-label="Read mode"></button>
              </div>
              <span id="modeReadout" class="mode-readout">ask</span>
            </div>
            <button id="sendBtn" class="send-circle" type="submit" aria-label="Send"></button>
          </div>
        </form>
      </footer>
    </div>

    <!-- Right Column: Unified Warm Editorial Inspector Stage -->
    <aside id="inspectorStage" class="inspector-stage" aria-label="Inspector">
      <div class="stage-head">
        <div id="stageTablist" class="stage-tabs" role="tablist" aria-label="Inspector views">
          <div id="stageTabPill" class="stage-tab-pill"></div>
          <button id="stageTabDiff" class="stage-tab is-active" type="button" role="tab" aria-selected="true" data-tab="diff" data-idx="0" data-tip="Diff" aria-label="Diff inspector">
            <span class="tab-icon" data-icon-slot="file-diff"></span>
            <span id="diffTabMetric" class="tab-metric">0</span>
          </button>
          <button id="cacheHudBadge" class="stage-tab" type="button" role="tab" aria-selected="false" data-tab="cache" data-idx="1" data-tip="Cache" aria-label="KV-Cache HUD">
            <span class="tab-icon" data-icon-slot="zap"></span>
            <span id="cacheTabMetric" class="tab-metric">--</span>
          </button>
          <button id="stageTabHistory" class="stage-tab" type="button" role="tab" aria-selected="false" data-tab="history" data-idx="2" data-tip="History" aria-label="Turn history">
            <span class="tab-icon" data-icon-slot="history"></span>
            <span id="historyTabMetric" class="tab-metric">0</span>
          </button>
        </div>

        <div class="stage-head-right">
          <span id="rulesBadge" class="meta-chip" hidden></span>
          <span id="mcpBadge" class="meta-chip" hidden></span>
          <button id="collapseStageBtn" class="icon-btn" type="button" data-tip="Close" aria-label="Collapse inspector"></button>
        </div>
      </div>

      <div class="stage-body">
        <!-- Tab 1: Unified Diff & Tool Output -->
        <section id="panelDiff" class="stage-panel" role="tabpanel">
          <div id="inspectorSubbar" class="inspector-subbar" hidden>
            <div class="inspector-path-group">
              <span id="inspToolTag" class="inspector-tool-tag"></span>
              <span id="inspFilePath" class="inspector-file-path"></span>
            </div>
            <div class="inspector-stats-group">
              <span id="inspDiffStats"></span>
              <div id="inspPager" class="inspector-pager" hidden>
                <button id="inspPrevBtn" class="pager-icon-btn" type="button" aria-label="Previous tool"></button>
                <span id="inspPagerText">1/1</span>
                <button id="inspNextBtn" class="pager-icon-btn" type="button" aria-label="Next tool"></button>
              </div>
            </div>
          </div>

          <div id="inspectorCanvas" class="inspector-canvas"></div>

          <!-- Unified Recessed Approval Control Bar -->
          <footer id="approvalDrawer" class="approval-drawer" hidden></footer>
        </section>

        <!-- Tab 2: Proportional KV-Cache & Prefix Stability -->
        <section id="panelCache" class="stage-panel" role="tabpanel" hidden>
          <div class="cache-pane">
            <div class="cache-hero-row">
              <span id="cacheBigNum" class="cache-big-num">--</span>
              <div id="cacheHeroTags" class="cache-tags"></div>
            </div>

            <div class="quant-wrap">
              <div class="quant-track" aria-hidden="true">
                <div id="quantReadBar" class="quant-read" style="flex-grow: 0;"></div>
                <div id="quantFreshBar" class="quant-fresh" style="flex-grow: 100;"></div>
              </div>
              <div class="quant-scale">
                <span id="quantReadLabel" class="quant-scale-strong">0 read</span>
                <span id="quantInputLabel">0 in</span>
              </div>
            </div>

            <div id="hudGrid" class="kv-list"></div>
          </div>
        </section>

        <!-- Tab 3: Interactive Turn Checkpoints & Rules/MCP -->
        <section id="panelHistory" class="stage-panel" role="tabpanel" hidden>
          <div class="history-pane">
            <div id="checkpointList" class="checkpoint-list"></div>
            <div id="envKvList" class="kv-list" hidden></div>
          </div>
        </section>
      </div>
    </aside>
  </div>

  <!-- Zero-Prose Credentials & OAuth Modal -->
  <div id="settingsModal" class="modal-backdrop">
    <div class="modal-sheet" role="dialog" aria-modal="true" aria-labelledby="modalTitle">
      <div class="modal-head">
        <span id="modalTitle" class="modal-title">Credentials</span>
        <button id="closeSettingsBtn" class="icon-btn" type="button" aria-label="Close"></button>
      </div>

      <div class="field-group">
        <label class="field-label" for="providerSelect">provider</label>
        <select id="providerSelect" class="field-select"></select>
      </div>

      <div id="providerStatusHint" class="status-mono"></div>

      <div id="oauthSection" class="oauth-card" hidden>
        <div class="oauth-top">
          <span>oauth</span>
          <button id="oauthStartBtn" class="pill-action-btn" type="button">OAuth</button>
        </div>
        <div id="oauthState" class="status-mono" hidden></div>
        <div id="oauthManual" class="modal-row" hidden>
          <input id="oauthCodeInput" class="field-input" placeholder="code / url" />
          <button id="oauthSubmitCodeBtn" class="pill-action-btn" type="button">OK</button>
        </div>
      </div>

      <div class="field-group">
        <label class="field-label" for="apiKeyInput">api_key</label>
        <input id="apiKeyInput" class="field-input" type="password" placeholder="sk-…" autocomplete="off" />
      </div>

      <div id="baseUrlField" class="field-group">
        <label class="field-label" for="baseUrlInput">base_url</label>
        <input id="baseUrlInput" class="field-input" placeholder="https://…" />
      </div>

      <div class="field-group">
        <label class="field-label" for="modelInput">model</label>
        <input id="modelInput" class="field-input" placeholder="model-id" />
      </div>

      <div class="modal-row">
        <button id="logoutProviderBtn" class="pill-action-btn is-danger" type="button" aria-label="Logout provider"></button>
        <button id="saveProviderBtn" class="pill-action-btn is-primary" type="button"></button>
      </div>
    </div>
  </div>

  <script type="module">
    /* ---------------- Pure-DOM SVG Icon System (createElementNS only) ---------------- */
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const ICON_DEFS = {
      brand: [
        ['path', { d: 'M12 3.2 20.2 19.5H3.8L12 3.2Z' }],
        ['path', { d: 'M8.2 14h7.6' }],
      ],
      plus: [['path', { d: 'M12 5v14M5 12h14' }]],
      layers: [
        ['path', { d: 'm12 2.5 8.5 4.7-8.5 4.7-8.5-4.7L12 2.5Z' }],
        ['path', { d: 'm3.5 12 8.5 4.7 8.5-4.7' }],
        ['path', { d: 'm3.5 16.6 8.5 4.7 8.5-4.7' }],
      ],
      'panel-right': [
        ['rect', { x: '3', y: '3.5', width: '18', height: '17', rx: '2.5' }],
        ['path', { d: 'M14.5 3.5v17' }],
      ],
      'panel-right-close': [
        ['rect', { x: '3', y: '3.5', width: '18', height: '17', rx: '2.5' }],
        ['path', { d: 'M14.5 3.5v17' }],
        ['path', { d: 'm8 9.5 2.8 2.5L8 14.5' }],
      ],
      key: [
        ['circle', { cx: '7.5', cy: '15.5', r: '4.5' }],
        ['path', { d: 'm20.5 2.5-9.4 9.4' }],
        ['path', { d: 'm15.5 7.5 2.5 2.5 3-3-2.5-2.5' }],
      ],
      sun: [
        ['circle', { cx: '12', cy: '12', r: '4' }],
        ['path', { d: 'M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2.5 12h2m15 0h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4' }],
      ],
      moon: [['path', { d: 'M12 3.2a6.2 6.2 0 0 0 8.8 8.8A8.8 8.8 0 1 1 12 3.2Z' }]],
      'git-branch': [
        ['line', { x1: '6', y1: '3', x2: '6', y2: '15' }],
        ['circle', { cx: '18', cy: '6', r: '2.8' }],
        ['circle', { cx: '6', cy: '18', r: '2.8' }],
        ['path', { d: 'M18 8.8a8.8 8.8 0 0 1-9.2 9' }],
      ],
      'rotate-ccw': [
        ['path', { d: 'M3.2 12a8.8 8.8 0 1 0 8.8-8.8 9.5 9.5 0 0 0-6.5 2.6L3.2 8' }],
        ['path', { d: 'M3.2 3.2V8H8' }],
      ],
      'fold-vertical': [
        ['path', { d: 'M12 21.5v-5.5M12 8V2.5M4 12h2.5m4.2 0h2.6m4.2 0H20' }],
        ['path', { d: 'm15 18.8-3-3-3 3M15 5.2l-3 3-3-3' }],
      ],
      square: [['rect', { x: '6.5', y: '6.5', width: '11', height: '11', rx: '2' }]],
      'chevron-down': [['path', { d: 'm6.5 9.5 5.5 5.5 5.5-5.5' }]],
      'chevron-right': [['path', { d: 'm9.5 17.5 5.5-5.5-5.5-5.5' }]],
      'chevron-left': [['path', { d: 'm14.5 17.5-5.5-5.5 5.5-5.5' }]],
      'file-diff': [
        ['path', { d: 'M14.5 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8Z' }],
        ['path', { d: 'M14 2.5V8h5.5' }],
        ['path', { d: 'M9.2 11.5h5.6M12 8.7v5.6M9.2 17h5.6' }],
      ],
      zap: [['path', { d: 'M13 2.5 3.8 13.8h7.7l-.9 7.7 9.6-11.3h-7.7l.5-7.7Z' }]],
      history: [
        ['circle', { cx: '12', cy: '12', r: '8.8' }],
        ['polyline', { points: '12 7.2 12 12 15.4 14' }],
      ],
      check: [['path', { d: 'M19.5 6.5 9.2 16.8 4.5 12.1' }]],
      repeat: [
        ['path', { d: 'm17 2.5 3.5 3.5L17 9.5' }],
        ['path', { d: 'M3.5 11v-1a4 4 0 0 1 4-4h13' }],
        ['path', { d: 'm7 21.5-3.5-3.5L7 14.5' }],
        ['path', { d: 'M20.5 13v1a4 4 0 0 1-4 4h-13' }],
      ],
      shield: [
        ['path', { d: 'M19.5 12.8c0 4.8-3.3 7.2-7.2 8.6a.9.9 0 0 1-.6 0c-3.9-1.4-7.2-3.8-7.2-8.6V6.2a1 1 0 0 1 1-1c1.9 0 4.3-1.1 6-2.6a1.1 1.1 0 0 1 1.4 0c1.7 1.5 4.1 2.6 6 2.6a1 1 0 0 1 1 1Z' }],
      ],
      'shield-alert': [
        ['path', { d: 'M19.5 12.8c0 4.8-3.3 7.2-7.2 8.6a.9.9 0 0 1-.6 0c-3.9-1.4-7.2-3.8-7.2-8.6V6.2a1 1 0 0 1 1-1c1.9 0 4.3-1.1 6-2.6a1.1 1.1 0 0 1 1.4 0c1.7 1.5 4.1 2.6 6 2.6a1 1 0 0 1 1 1Z' }],
        ['path', { d: 'M12 8.2v4M12 15.8h.01' }],
      ],
      x: [['path', { d: 'M17.5 6.5 6.5 17.5M6.5 6.5l11 11' }]],
      copy: [
        ['rect', { x: '9', y: '9', width: '11.5', height: '11.5', rx: '2' }],
        ['path', { d: 'M5.5 15H4.5a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2H13a2 2 0 0 1 2 2v1' }],
      ],
      'at-sign': [
        ['circle', { cx: '12', cy: '12', r: '3.8' }],
        ['path', { d: 'M15.8 8.2v4.6a2.7 2.7 0 0 0 5.4 0V12a9.2 9.2 0 1 0-3.7 7.4' }],
      ],
      eye: [
        ['path', { d: 'M2.3 12.3a.9.9 0 0 1 0-.6C4 7.7 7.7 5.2 12 5.2s8 2.5 9.7 6.5a.9.9 0 0 1 0 .6c-1.7 4-5.4 6.5-9.7 6.5s-8-2.5-9.7-6.5Z' }],
        ['circle', { cx: '12', cy: '12', r: '2.8' }],
      ],
      'arrow-up': [
        ['path', { d: 'M12 18.5v-13' }],
        ['path', { d: 'm6 11.2 6-6 6 6' }],
      ],
      terminal: [
        ['polyline', { points: '4.5 16.5 9.5 11.5 4.5 6.5' }],
        ['line', { x1: '12', y1: '18', x2: '19.5', y2: '18' }],
      ],
      'file-text': [
        ['path', { d: 'M14.5 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8Z' }],
        ['path', { d: 'M14 2.5V8h5.5' }],
        ['path', { d: 'M8.5 13h7M8.5 16.8h5' }],
      ],
      search: [
        ['circle', { cx: '11', cy: '11', r: '7.2' }],
        ['path', { d: 'm20 20-3.9-3.9' }],
      ],
      'log-out': [
        ['path', { d: 'M9 20.5H5.2a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2H9' }],
        ['polyline', { points: '15.5 16.5 20 12 15.5 7.5' }],
        ['line', { x1: '20', y1: '12', x2: '9', y2: '12' }],
      ],
    };

    function svgIcon(name, size = 16) {
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('width', String(size));
      svg.setAttribute('height', String(size));
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.5');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const shapes = ICON_DEFS[name] || ICON_DEFS['file-text'];
      for (const [tag, attrs] of shapes) {
        const node = document.createElementNS(SVG_NS, tag);
        for (const [k, v] of Object.entries(attrs)) {
          node.setAttribute(k, v);
        }
        svg.appendChild(node);
      }
      return svg;
    }

    function setButtonIcon(btn, name, size = 16) {
      const keepDot = btn.querySelector('.rail-dot');
      btn.textContent = '';
      btn.appendChild(svgIcon(name, size));
      if (keepDot) btn.appendChild(keepDot);
    }

    /* ---------------- DOM References ---------------- */
    const workspaceRoot = document.getElementById('workspaceRoot');
    const log = document.getElementById('log');
    const streamInner = document.getElementById('streamInner');
    const form = document.getElementById('chatForm');
    const input = document.getElementById('prompt');
    const atBtn = document.getElementById('atBtn');
    const fileMentionChip = document.getElementById('fileMentionChip');
    const sendBtn = document.getElementById('sendBtn');
    const stopBtn = document.getElementById('stopBtn');
    const clearBtn = document.getElementById('clearBtn');
    const sessionsRailBtn = document.getElementById('sessionsRailBtn');
    const stageRailBtn = document.getElementById('stageRailBtn');
    const railPendingDot = document.getElementById('railPendingDot');
    const themeBtn = document.getElementById('themeBtn');
    const forkBtn = document.getElementById('forkBtn');
    const rewindBtn = document.getElementById('rewindBtn');
    const compactBtn = document.getElementById('compactBtn');
    const statusEl = document.getElementById('status');
    const sessionTriggerBtn = document.getElementById('sessionTriggerBtn');
    const sessionLabel = document.getElementById('sessionLabel');
    const sessionPopover = document.getElementById('sessionPopover');
    const sessionSelect = document.getElementById('sessionSelect');
    const modelBadge = document.getElementById('modelBadge');
    const contextBadge = document.getElementById('contextBadge');
    const trustBadge = document.getElementById('trustBadge');
    const rulesBadge = document.getElementById('rulesBadge');
    const mcpBadge = document.getElementById('mcpBadge');

    const stageTablist = document.getElementById('stageTablist');
    const stageTabPill = document.getElementById('stageTabPill');
    const stageTabDiff = document.getElementById('stageTabDiff');
    const cacheHudBadge = document.getElementById('cacheHudBadge');
    const stageTabHistory = document.getElementById('stageTabHistory');
    const diffTabMetric = document.getElementById('diffTabMetric');
    const cacheTabMetric = document.getElementById('cacheTabMetric');
    const historyTabMetric = document.getElementById('historyTabMetric');
    const collapseStageBtn = document.getElementById('collapseStageBtn');

    const panelDiff = document.getElementById('panelDiff');
    const panelCache = document.getElementById('panelCache');
    const panelHistory = document.getElementById('panelHistory');
    const inspectorSubbar = document.getElementById('inspectorSubbar');
    const inspToolTag = document.getElementById('inspToolTag');
    const inspFilePath = document.getElementById('inspFilePath');
    const inspDiffStats = document.getElementById('inspDiffStats');
    const inspPager = document.getElementById('inspPager');
    const inspPrevBtn = document.getElementById('inspPrevBtn');
    const inspNextBtn = document.getElementById('inspNextBtn');
    const inspPagerText = document.getElementById('inspPagerText');
    const inspectorCanvas = document.getElementById('inspectorCanvas');
    const approvalDrawer = document.getElementById('approvalDrawer');

    const cacheBigNum = document.getElementById('cacheBigNum');
    const cacheHeroTags = document.getElementById('cacheHeroTags');
    const quantReadBar = document.getElementById('quantReadBar');
    const quantFreshBar = document.getElementById('quantFreshBar');
    const quantReadLabel = document.getElementById('quantReadLabel');
    const quantInputLabel = document.getElementById('quantInputLabel');
    const hudGrid = document.getElementById('hudGrid');

    const checkpointList = document.getElementById('checkpointList');
    const envKvList = document.getElementById('envKvList');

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

    /* Mount static icons */
    document.getElementById('brandMark').appendChild(svgIcon('brand', 17));
    setButtonIcon(clearBtn, 'plus', 17);
    setButtonIcon(sessionsRailBtn, 'layers', 16);
    setButtonIcon(stageRailBtn, 'panel-right', 16);
    setButtonIcon(settingsBtn, 'key', 15);
    sessionTriggerBtn.appendChild(svgIcon('chevron-down', 13));
    setButtonIcon(forkBtn, 'git-branch', 15);
    setButtonIcon(rewindBtn, 'rotate-ccw', 15);
    setButtonIcon(compactBtn, 'fold-vertical', 15);
    setButtonIcon(stopBtn, 'square', 14);
    setButtonIcon(atBtn, 'at-sign', 14);
    setButtonIcon(sendBtn, 'arrow-up', 15);
    setButtonIcon(collapseStageBtn, 'panel-right-close', 16);
    setButtonIcon(inspPrevBtn, 'chevron-left', 14);
    setButtonIcon(inspNextBtn, 'chevron-right', 14);
    setButtonIcon(closeSettingsBtn, 'x', 16);
    logoutProviderBtn.appendChild(svgIcon('log-out', 14));
    saveProviderBtn.append(svgIcon('check', 14), document.createTextNode('Save'));

    for (const slot of document.querySelectorAll('[data-icon-slot]')) {
      slot.appendChild(svgIcon(slot.getAttribute('data-icon-slot'), 14));
    }

    const modeTrack = document.getElementById('modeTrack');
    const modePill = document.getElementById('modePill');
    const modeReadout = document.getElementById('modeReadout');
    const modeIcons = { ask: 'shield', auto: 'zap', read: 'eye' };
    const modeButtons = [...modeTrack.querySelectorAll('.mode-btn')];
    for (const mb of modeButtons) {
      mb.appendChild(svgIcon(modeIcons[mb.dataset.mode] || 'shield', 13.5));
    }

    /* ---------------- Theme Management (Light <-> Dark) ---------------- */
    function readInitialTheme() {
      const q = new URLSearchParams(window.location.search).get('theme');
      if (q === 'dark' || q === 'light') return q;
      try {
        const saved = localStorage.getItem('ari_theme');
        if (saved === 'dark' || saved === 'light') return saved;
      } catch {}
      return 'light';
    }

    let currentTheme = readInitialTheme();
    function applyTheme(theme) {
      currentTheme = theme === 'dark' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', currentTheme);
      setButtonIcon(themeBtn, currentTheme === 'dark' ? 'sun' : 'moon', 16);
      try {
        localStorage.setItem('ari_theme', currentTheme);
      } catch {}
    }
    applyTheme(currentTheme);
    themeBtn.addEventListener('click', () => {
      applyTheme(currentTheme === 'dark' ? 'light' : 'dark');
    });

    /* ---------------- Animate-UI MotionHighlight Primitives ---------------- */
    const railNav = document.getElementById('railNav');
    const railPill = document.getElementById('railPill');
    const railBar = document.getElementById('railBar');
    const railButtons = [...railNav.querySelectorAll('.icon-btn')];
    let activeRailBtn = stageRailBtn;

    function syncRailIndicator(targetBtn, moveBar = false) {
      if (!targetBtn) return;
      railPill.style.transform = 'translateY(' + targetBtn.offsetTop + 'px)';
      if (moveBar) {
        activeRailBtn = targetBtn;
        for (const b of railButtons) b.classList.toggle('is-active', b === targetBtn);
        railBar.style.transform = 'translateY(' + targetBtn.offsetTop + 'px)';
      }
    }

    for (const rb of railButtons) {
      rb.addEventListener('mouseenter', () => syncRailIndicator(rb, false));
    }
    railNav.addEventListener('mouseleave', () => syncRailIndicator(activeRailBtn, false));

    let currentMode = 'ask';
    function syncModePill(targetBtn, immediate = false) {
      if (!targetBtn) return;
      if (immediate) modePill.style.transition = 'none';
      modePill.style.width = targetBtn.offsetWidth + 'px';
      modePill.style.transform = 'translateX(' + (targetBtn.offsetLeft - 2) + 'px)';
      if (immediate) {
        void modePill.offsetWidth;
        modePill.style.transition = '';
      }
    }

    for (const mb of modeButtons) {
      mb.addEventListener('click', () => {
        currentMode = mb.dataset.mode || 'ask';
        modeReadout.textContent = currentMode;
        for (const b of modeButtons) {
          const on = b === mb;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-checked', String(on));
        }
        syncModePill(mb);
      });
    }

    /* ---------------- Right Stage Collapse & Cult-UI Direction-Aware Tabs ---------------- */
    const stageTabs = [stageTabDiff, cacheHudBadge, stageTabHistory];
    const stagePanels = { diff: panelDiff, cache: panelCache, history: panelHistory };
    let activeStageTabIdx = 0;
    let stageCollapsed = false;

    function syncStageTabPill(targetBtn, immediate = false) {
      if (!targetBtn || stageCollapsed) return;
      if (immediate) stageTabPill.style.transition = 'none';
      stageTabPill.style.width = targetBtn.offsetWidth + 'px';
      stageTabPill.style.transform = 'translateX(' + (targetBtn.offsetLeft - 2) + 'px)';
      if (immediate) {
        void stageTabPill.offsetWidth;
        stageTabPill.style.transition = '';
      }
    }

    function setStageCollapsed(collapsed) {
      stageCollapsed = Boolean(collapsed);
      workspaceRoot.classList.toggle('stage-collapsed', stageCollapsed);
      workspaceRoot.classList.toggle('mobile-stage-open', !stageCollapsed);
      stageRailBtn.classList.toggle('is-active', !stageCollapsed);
      if (!stageCollapsed) {
        syncRailIndicator(stageRailBtn, true);
        requestAnimationFrame(() => syncStageTabPill(stageTabs[activeStageTabIdx], true));
      }
    }

    function switchStageTab(tabName) {
      if (stageCollapsed) setStageCollapsed(false);
      const nextBtn = stageTabs.find((b) => b.dataset.tab === tabName);
      if (!nextBtn) return;
      const nextIdx = Number(nextBtn.dataset.idx);
      const slideClass = nextIdx >= activeStageTabIdx ? 'slide-right' : 'slide-left';

      for (const b of stageTabs) {
        const on = b === nextBtn;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-selected', String(on));
      }

      for (const [key, panel] of Object.entries(stagePanels)) {
        panel.classList.remove('slide-right', 'slide-left');
        if (key === tabName) {
          const wasHidden = panel.hidden;
          panel.hidden = false;
          if (wasHidden && nextIdx !== activeStageTabIdx) {
            void panel.offsetWidth;
            panel.classList.add(slideClass);
          }
        } else {
          panel.hidden = true;
        }
      }

      activeStageTabIdx = nextIdx;
      requestAnimationFrame(() => syncStageTabPill(nextBtn));
      if (tabName === 'cache') void refreshSessionMetrics();
    }

    for (const tb of stageTabs) {
      tb.addEventListener('click', () => switchStageTab(tb.dataset.tab));
    }
    stageRailBtn.addEventListener('click', () => setStageCollapsed(!stageCollapsed));
    collapseStageBtn.addEventListener('click', () => setStageCollapsed(true));

    /* ---------------- Session State, Security Helpers & Tool Registry ---------------- */
    const csrfToken = document.querySelector('meta[name="ari-csrf"]')?.getAttribute('content') || '';
    const mutatingHeaders = () => ({ 'content-type': 'application/json', 'x-ari-token': csrfToken });

    function safeHttpUrl(raw) {
      try {
        const u = new URL(String(raw), window.location.origin);
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
      } catch {
        return null;
      }
    }

    function readInitialSessionId() {
      const fromQuery = new URLSearchParams(window.location.search).get('session');
      if (fromQuery && /^[A-Za-z0-9._-]{1,128}$/.test(fromQuery)) return fromQuery;
      try {
        const stored = sessionStorage.getItem('ari_active_session');
        if (stored && /^[A-Za-z0-9._-]{1,128}$/.test(stored)) return stored;
      } catch {}
      return null;
    }

    function persistCurrentSessionId(id) {
      try {
        sessionStorage.setItem('ari_active_session', id);
        const url = new URL(window.location.href);
        url.searchParams.set('session', id);
        window.history.replaceState(null, '', url.toString());
      } catch {}
    }

    let sessionId = readInitialSessionId() || ('web-' + crypto.randomUUID().slice(0, 8));
    persistCurrentSessionId(sessionId);

    let activeRunId = null;
    let streamAbortController = null;
    let approvalPollTimer = null;
    let renderedApprovalKey = '';
    let currentPendingApproval = null;
    let activeApprovalBtns = [];
    let permissionsSnapshot = null;
    let latestMetrics = null;
    let authStatus = null;
    let activeOAuthAttempt = null;
    let oauthPollTimer = null;
    let rulesSnapshot = null;
    let mcpSnapshot = null;

    const toolRecords = new Map();
    const toolOrder = [];
    let selectedToolId = null;
    const turnRecords = [];

    function formatTok(n) {
      const val = Number(n) || 0;
      if (val >= 1_000_000) {
        const m = val / 1_000_000;
        return Math.abs(m - Math.round(m)) < 0.06 ? Math.round(m) + 'M' : m.toFixed(1) + 'M';
      }
      if (val < 1000) return String(val);
      const k = val / 1000;
      return k >= 100 || Number.isInteger(k) ? Math.round(k) + 'k' : k.toFixed(1) + 'k';
    }

    /* ---------------- Pure-DOM Markdown & Editorial Unified Diff ---------------- */
    const INLINE_MD_RE = /(\`[^\`\\n]+\`)|(\\*\\*[^*\\n]+\\*\\*)|(\\*[^*\\n]+\\*)|(\\[[^\\]\\n]+\\]\\([^)\\s]+\\))/g;

    function appendInlineMarkdown(parent, text) {
      const src = String(text || '');
      let lastIdx = 0;
      INLINE_MD_RE.lastIndex = 0;
      let match;
      while ((match = INLINE_MD_RE.exec(src)) !== null) {
        if (match.index > lastIdx) {
          parent.appendChild(document.createTextNode(src.slice(lastIdx, match.index)));
        }
        const token = match[0];
        if (match[1]) {
          const code = document.createElement('code');
          code.className = 'md-inline-code';
          code.textContent = token.slice(1, -1);
          parent.appendChild(code);
        } else if (match[2]) {
          const strong = document.createElement('strong');
          strong.style.fontWeight = '500';
          strong.textContent = token.slice(2, -2);
          parent.appendChild(strong);
        } else if (match[3]) {
          const em = document.createElement('em');
          em.textContent = token.slice(1, -1);
          parent.appendChild(em);
        } else if (match[4]) {
          const closeBracket = token.indexOf('](');
          const label = token.slice(1, closeBracket);
          const rawHref = token.slice(closeBracket + 2, -1);
          const safeHref = safeHttpUrl(rawHref);
          if (safeHref) {
            const a = document.createElement('a');
            a.className = 'md-link';
            a.href = safeHref;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.textContent = label;
            parent.appendChild(a);
          } else {
            parent.appendChild(document.createTextNode(token));
          }
        }
        lastIdx = match.index + token.length;
      }
      if (lastIdx < src.length) {
        parent.appendChild(document.createTextNode(src.slice(lastIdx)));
      }
    }

    function createCodeBlockNode(lang, codeText) {
      const frame = document.createElement('div');
      frame.className = 'code-frame';
      const bar = document.createElement('div');
      bar.className = 'code-bar';
      const langSpan = document.createElement('span');
      langSpan.textContent = lang || 'text';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'mini-icon-btn';
      copyBtn.setAttribute('aria-label', 'Copy code');
      copyBtn.setAttribute('data-tip', 'Copy');
      copyBtn.appendChild(svgIcon('copy', 13));
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(codeText);
          copyBtn.textContent = '';
          copyBtn.appendChild(svgIcon('check', 13));
          setTimeout(() => {
            copyBtn.textContent = '';
            copyBtn.appendChild(svgIcon('copy', 13));
          }, 1200);
        } catch {}
      });
      bar.append(langSpan, copyBtn);
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = codeText;
      pre.appendChild(code);
      frame.append(bar, pre);
      return frame;
    }

    function renderMarkdownInto(container, rawText) {
      container.textContent = '';
      const normalized = String(rawText || '').replace(/\\r\\n/g, '\\n');
      if (!normalized.trim()) return;

      const root = document.createElement('div');
      root.className = 'md-root';
      const lines = normalized.split('\\n');
      let i = 0;

      while (i < lines.length) {
        const line = lines[i];
        if (line.trim() === '') {
          i += 1;
          continue;
        }
        const fenceMatch = /^\\s*\`\`\`([A-Za-z0-9_+.-]*)\\s*$/.exec(line);
        if (fenceMatch) {
          const lang = fenceMatch[1] || '';
          const codeLines = [];
          i += 1;
          while (i < lines.length && !/^\\s*\`\`\`\\s*$/.test(lines[i])) {
            codeLines.push(lines[i]);
            i += 1;
          }
          if (i < lines.length) i += 1;
          root.appendChild(createCodeBlockNode(lang, codeLines.join('\\n')));
          continue;
        }
        const headingMatch = /^(#{1,4})\\s+(.+)$/.exec(line);
        if (headingMatch) {
          const level = headingMatch[1].length;
          const h = document.createElement('h' + level);
          h.className = 'md-h' + level;
          appendInlineMarkdown(h, headingMatch[2]);
          root.appendChild(h);
          i += 1;
          continue;
        }
        if (/^(?:---+|\\*\\*\\*+)$/.test(line.trim())) {
          const hr = document.createElement('hr');
          hr.className = 'md-hr';
          root.appendChild(hr);
          i += 1;
          continue;
        }
        if (/^>\\s?/.test(line)) {
          const quote = document.createElement('blockquote');
          quote.className = 'md-quote';
          const qLines = [];
          while (i < lines.length && /^>\\s?/.test(lines[i])) {
            qLines.push(lines[i].replace(/^>\\s?/, ''));
            i += 1;
          }
          qLines.forEach((ql, idx) => {
            if (idx > 0) quote.appendChild(document.createElement('br'));
            appendInlineMarkdown(quote, ql);
          });
          root.appendChild(quote);
          continue;
        }
        if (/^\\s*[-*+]\\s+/.test(line)) {
          const ul = document.createElement('ul');
          ul.className = 'md-list';
          while (i < lines.length && /^\\s*[-*+]\\s+/.test(lines[i])) {
            const li = document.createElement('li');
            appendInlineMarkdown(li, lines[i].replace(/^\\s*[-*+]\\s+/, ''));
            ul.appendChild(li);
            i += 1;
          }
          root.appendChild(ul);
          continue;
        }
        if (/^\\s*\\d+\\.\\s+/.test(line)) {
          const ol = document.createElement('ol');
          ol.className = 'md-list';
          while (i < lines.length && /^\\s*\\d+\\.\\s+/.test(lines[i])) {
            const li = document.createElement('li');
            appendInlineMarkdown(li, lines[i].replace(/^\\s*\\d+\\.\\s+/, ''));
            ol.appendChild(li);
            i += 1;
          }
          root.appendChild(ol);
          continue;
        }
        const pLines = [];
        while (
          i < lines.length &&
          lines[i].trim() !== '' &&
          !/^\\s*\`\`\`/.test(lines[i]) &&
          !/^(#{1,4})\\s+/.test(lines[i]) &&
          !/^>\\s?/.test(lines[i]) &&
          !/^\\s*[-*+]\\s+/.test(lines[i]) &&
          !/^\\s*\\d+\\.\\s+/.test(lines[i])
        ) {
          pLines.push(lines[i]);
          i += 1;
        }
        const p = document.createElement('p');
        p.className = 'md-p';
        pLines.forEach((pl, idx) => {
          if (idx > 0) p.appendChild(document.createElement('br'));
          appendInlineMarkdown(p, pl);
        });
        root.appendChild(p);
      }
      container.appendChild(root);
    }

    function isFileDiffDetails(val) {
      return (
        val &&
        typeof val === 'object' &&
        val.kind === 'file_diff' &&
        typeof val.path === 'string' &&
        Array.isArray(val.hunks)
      );
    }

    function buildDiffTableNode(diff) {
      const table = document.createElement('table');
      table.className = 'diff-table';
      const tbody = document.createElement('tbody');

      for (const hunk of diff.hunks || []) {
        const hTr = document.createElement('tr');
        hTr.className = 'diff-hunk-row';
        const hTd = document.createElement('td');
        hTd.colSpan = 4;
        hTd.textContent = String(hunk.header || '');
        hTr.appendChild(hTd);
        tbody.appendChild(hTr);

        for (const l of hunk.lines || []) {
          const kind = l.kind === 'add' ? 'add' : l.kind === 'del' ? 'del' : 'ctx';
          const tr = document.createElement('tr');
          if (kind === 'add') tr.className = 'd-row-add';
          else if (kind === 'del') tr.className = 'd-row-del';

          const oldTd = document.createElement('td');
          oldTd.className = 'd-ln d-ln-old';
          oldTd.textContent = l.oldLine !== undefined ? String(l.oldLine) : '';

          const newTd = document.createElement('td');
          newTd.className = 'd-ln';
          newTd.textContent = l.newLine !== undefined ? String(l.newLine) : '';

          const sigTd = document.createElement('td');
          sigTd.className = 'd-sig';
          sigTd.textContent = kind === 'add' ? '+' : kind === 'del' ? '−' : ' ';

          const codeTd = document.createElement('td');
          codeTd.className = 'd-code';
          codeTd.textContent = String(l.text ?? '');

          tr.append(oldTd, newTd, sigTd, codeTd);
          tbody.appendChild(tr);
        }
      }

      if (diff.omittedLines && diff.omittedLines > 0) {
        const omTr = document.createElement('tr');
        omTr.className = 'diff-omitted-row';
        const omTd = document.createElement('td');
        omTd.colSpan = 4;
        omTd.textContent = '… +' + diff.omittedLines;
        omTr.appendChild(omTd);
        tbody.appendChild(omTr);
      }

      table.appendChild(tbody);
      return table;
    }

    function summarizeToolInput(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
      if (typeof input.path === 'string') {
        if (typeof input.startLine === 'number' && typeof input.endLine === 'number') {
          return input.path + ':' + input.startLine + '-' + input.endLine;
        }
        return input.path;
      }
      if (typeof input.command === 'string') return input.command;
      if (typeof input.query === 'string') return input.query;
      if (typeof input.pattern === 'string') return input.pattern;
      if (typeof input.url === 'string') return input.url;
      if (typeof input.task === 'string') return input.task;
      return '';
    }

    function unpackToolOutput(output) {
      if (typeof output === 'string') return { content: output, details: null };
      if (output && typeof output === 'object' && !Array.isArray(output)) {
        const content =
          typeof output.content === 'string' ? output.content : JSON.stringify(output, null, 2);
        return { content, details: output.details ?? null };
      }
      return { content: output === undefined ? '' : String(output), details: null };
    }

    /* ---------------- Right Stage Inspector Rendering ---------------- */
    function setDiffStatsNodes(container, additions, deletions) {
      container.textContent = '';
      if (additions === null && deletions === null) return;
      const addEl = document.createElement('span');
      addEl.className = 't-stat-add';
      addEl.textContent = '+' + (additions ?? 0);
      const sp = document.createTextNode(' ');
      const delEl = document.createElement('span');
      delEl.className = 't-stat-del';
      delEl.textContent = '−' + (deletions ?? 0);
      container.append(addEl, sp, delEl);
    }

    function updateToolAnchorSelection() {
      for (const [id, rec] of toolRecords.entries()) {
        rec.anchorEl.classList.toggle('is-selected', id === selectedToolId);
      }
    }

    function renderInspectorStage() {
      inspectorCanvas.textContent = '';

      if (currentPendingApproval) {
        const ap = currentPendingApproval;
        const total = (ap.queuedCount || 0) + 1;
        diffTabMetric.textContent = '1/' + total;
        stageTabDiff.classList.add('has-alert');
        railPendingDot.hidden = false;

        const matchingId =
          [...toolOrder]
            .reverse()
            .find((id) => {
              const r = toolRecords.get(id);
              return r && r.name === ap.toolName && !r.outputText && !r.isError;
            }) ||
          [...toolOrder].reverse().find((id) => toolRecords.get(id)?.name === ap.toolName) ||
          null;
        if (matchingId) {
          selectedToolId = matchingId;
          const mRec = toolRecords.get(matchingId);
          if (mRec && isFileDiffDetails(ap.diff)) {
            setDiffStatsNodes(mRec.statsWrap, ap.diff.additions ?? 0, ap.diff.deletions ?? 0);
          }
        }
        updateToolAnchorSelection();

        inspectorSubbar.hidden = false;
        inspToolTag.textContent = ap.toolName;
        const parsedPreview = (() => {
          try {
            return summarizeToolInput(JSON.parse(ap.inputPreview || '{}'));
          } catch {
            return '';
          }
        })();
        inspFilePath.textContent =
          (isFileDiffDetails(ap.diff) ? ap.diff.path : parsedPreview) || ap.suggestedRule || ap.toolName;

        if (isFileDiffDetails(ap.diff)) {
          setDiffStatsNodes(inspDiffStats, ap.diff.additions ?? 0, ap.diff.deletions ?? 0);
          inspectorCanvas.appendChild(buildDiffTableNode(ap.diff));
        } else {
          setDiffStatsNodes(inspDiffStats, null, null);
          const pane = document.createElement('div');
          pane.className = 'tool-detail-pane';
          const pre = document.createElement('pre');
          pre.className = 'tool-io-block';
          pre.textContent = parsedPreview ? '$ ' + parsedPreview : (ap.inputPreview || '{}');
          pane.appendChild(pre);
          inspectorCanvas.appendChild(pane);
        }

        inspPager.hidden = total <= 1;
        inspPagerText.textContent = '1/' + total;
        inspPrevBtn.disabled = true;
        inspNextBtn.disabled = true;
        return;
      }

      stageTabDiff.classList.remove('has-alert');
      railPendingDot.hidden = true;
      diffTabMetric.textContent = String(toolOrder.length);

      if (!selectedToolId && toolOrder.length > 0) {
        const lastDiff = [...toolOrder].reverse().find((id) => isFileDiffDetails(toolRecords.get(id)?.diff));
        selectedToolId = lastDiff || toolOrder[toolOrder.length - 1];
      }
      updateToolAnchorSelection();

      const rec = selectedToolId ? toolRecords.get(selectedToolId) : null;
      if (!rec) {
        inspectorSubbar.hidden = true;
        const empty = document.createElement('div');
        empty.className = 'empty-stage';
        empty.appendChild(svgIcon('file-diff', 20));
        const tag = document.createElement('span');
        tag.textContent = '0';
        empty.appendChild(tag);
        inspectorCanvas.appendChild(empty);
        return;
      }

      const idx = toolOrder.indexOf(rec.id);
      inspectorSubbar.hidden = false;
      inspToolTag.textContent = rec.name;
      inspFilePath.textContent =
        (isFileDiffDetails(rec.diff) ? rec.diff.path : rec.summary) || rec.name;

      if (isFileDiffDetails(rec.diff)) {
        setDiffStatsNodes(inspDiffStats, rec.diff.additions ?? 0, rec.diff.deletions ?? 0);
        inspectorCanvas.appendChild(buildDiffTableNode(rec.diff));
      } else {
        setDiffStatsNodes(inspDiffStats, null, null);
        const pane = document.createElement('div');
        pane.className = 'tool-detail-pane';
        if (rec.inputText) {
          const inPre = document.createElement('pre');
          inPre.className = 'tool-io-block';
          inPre.textContent = rec.inputText;
          pane.appendChild(inPre);
        }
        if (rec.outputText) {
          const outPre = document.createElement('pre');
          outPre.className = rec.isError ? 'tool-io-block is-err' : 'tool-io-block';
          outPre.textContent = rec.outputText;
          pane.appendChild(outPre);
        }
        inspectorCanvas.appendChild(pane);
      }

      inspPager.hidden = toolOrder.length <= 1;
      inspPagerText.textContent = (idx + 1) + '/' + toolOrder.length;
      inspPrevBtn.disabled = idx <= 0;
      inspNextBtn.disabled = idx >= toolOrder.length - 1;
    }

    inspPrevBtn.addEventListener('click', () => {
      if (currentPendingApproval) return;
      const idx = toolOrder.indexOf(selectedToolId);
      if (idx > 0) {
        selectedToolId = toolOrder[idx - 1];
        renderInspectorStage();
      }
    });

    inspNextBtn.addEventListener('click', () => {
      if (currentPendingApproval) return;
      const idx = toolOrder.indexOf(selectedToolId);
      if (idx >= 0 && idx < toolOrder.length - 1) {
        selectedToolId = toolOrder[idx + 1];
        renderInspectorStage();
      }
    });

    /* ---------------- Turn Checkpoints Panel (Tab 3) ---------------- */
    async function rewindTurnsCount(turns) {
      if (activeRunId || turns < 1) return;
      rewindBtn.disabled = true;
      try {
        const res = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/rewind', {
          method: 'POST',
          headers: mutatingHeaders(),
          body: JSON.stringify({ turns }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          appendSystemBanner('error', data.error || ('HTTP ' + res.status));
          return;
        }
        if (data.rewoundTurns === 0) return;
        await loadSession(sessionId);
        await refreshSessions();
      } finally {
        if (!activeRunId) rewindBtn.disabled = false;
      }
    }

    async function forkSessionAt(upToMessageId) {
      if (activeRunId) return;
      forkBtn.disabled = true;
      try {
        const payload = upToMessageId ? { upToMessageId } : {};
        const res = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/fork', {
          method: 'POST',
          headers: mutatingHeaders(),
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          appendSystemBanner('error', data.error || ('HTTP ' + res.status));
          return;
        }
        await refreshSessions();
        await loadSession(data.id);
        await refreshSessions();
      } finally {
        if (!activeRunId) forkBtn.disabled = false;
      }
    }

    function renderHistoryPanel() {
      historyTabMetric.textContent = String(turnRecords.length);
      checkpointList.textContent = '';

      for (let i = turnRecords.length - 1; i >= 0; i -= 1) {
        const tr = turnRecords[i];
        const isHead = i === turnRecords.length - 1;
        const row = document.createElement('div');
        row.className = isHead ? 'checkpoint-row is-head' : 'checkpoint-row';

        const idxEl = document.createElement('span');
        idxEl.className = 'cp-idx';
        idxEl.textContent = '#' + (i + 1);

        const bodyEl = document.createElement('div');
        bodyEl.className = 'cp-body';
        const titleEl = document.createElement('span');
        titleEl.className = 'cp-title';
        titleEl.textContent = tr.text;
        const metaEl = document.createElement('span');
        metaEl.className = 'cp-meta';
        metaEl.textContent = tr.meta || (isHead ? 'HEAD' : 'turn ' + (i + 1));
        bodyEl.append(titleEl, metaEl);

        const acts = document.createElement('div');
        acts.className = 'cp-actions';

        const forkTurnBtn = document.createElement('button');
        forkTurnBtn.type = 'button';
        forkTurnBtn.className = 'mini-icon-btn';
        forkTurnBtn.setAttribute('aria-label', 'Fork from turn ' + (i + 1));
        forkTurnBtn.setAttribute('data-tip', 'Fork');
        forkTurnBtn.appendChild(svgIcon('git-branch', 13));
        forkTurnBtn.addEventListener('click', () => forkSessionAt(tr.messageId));
        acts.appendChild(forkTurnBtn);

        const turnsToRewind = turnRecords.length - i;
        const rewTurnBtn = document.createElement('button');
        rewTurnBtn.type = 'button';
        rewTurnBtn.className = 'mini-icon-btn';
        rewTurnBtn.setAttribute('aria-label', 'Rewind ' + turnsToRewind);
        rewTurnBtn.setAttribute('data-tip', 'Rewind');
        rewTurnBtn.appendChild(svgIcon('rotate-ccw', 13));
        rewTurnBtn.addEventListener('click', () => rewindTurnsCount(turnsToRewind));
        acts.appendChild(rewTurnBtn);

        row.append(idxEl, bodyEl, acts);
        checkpointList.appendChild(row);
      }

      envKvList.textContent = '';
      const envRows = [];
      if (rulesSnapshot && rulesSnapshot.count > 0) {
        envRows.push(['rules', String(rulesSnapshot.count)]);
      }
      if (mcpSnapshot && Array.isArray(mcpSnapshot.servers) && mcpSnapshot.servers.length > 0) {
        const connected = mcpSnapshot.servers.filter((s) => s.status === 'connected');
        const toolSum = connected.reduce((acc, s) => acc + (s.toolCount || 0), 0);
        envRows.push(['mcp', connected.length + ' · ' + toolSum + ' tools']);
      }
      envKvList.hidden = envRows.length === 0;
      for (const [k, v] of envRows) {
        const item = document.createElement('div');
        item.className = 'kv-item';
        const kEl = document.createElement('span');
        kEl.className = 'kv-k';
        kEl.textContent = k;
        const vEl = document.createElement('span');
        vEl.className = 'kv-v';
        vEl.textContent = v;
        item.append(kEl, vEl);
        envKvList.appendChild(item);
      }
    }

    /* ---------------- Dialogue Stream Views (Zero Turn Numbers, Hover-Only Icons) ---------------- */
    function createUserMessage(text, messageId = null) {
      const turnIndex = turnRecords.length;
      turnRecords.push({ text, messageId, meta: '' });
      renderHistoryPanel();

      const el = document.createElement('div');
      el.className = 'user-turn';

      const bodyEl = document.createElement('div');
      bodyEl.className = 'user-turn-text';
      bodyEl.textContent = text;

      const hoverBar = document.createElement('div');
      hoverBar.className = 'turn-hover-tools';

      const rBtn = document.createElement('button');
      rBtn.type = 'button';
      rBtn.className = 'mini-icon-btn';
      rBtn.setAttribute('aria-label', 'Rewind turn');
      rBtn.appendChild(svgIcon('rotate-ccw', 13));
      rBtn.addEventListener('click', () => {
        const delta = Math.max(1, turnRecords.length - turnIndex);
        void rewindTurnsCount(delta);
      });

      const fBtn = document.createElement('button');
      fBtn.type = 'button';
      fBtn.className = 'mini-icon-btn';
      fBtn.setAttribute('aria-label', 'Fork here');
      fBtn.appendChild(svgIcon('git-branch', 13));
      fBtn.addEventListener('click', () => void forkSessionAt(messageId));

      const cBtn = document.createElement('button');
      cBtn.type = 'button';
      cBtn.className = 'mini-icon-btn';
      cBtn.setAttribute('aria-label', 'Copy prompt');
      cBtn.appendChild(svgIcon('copy', 13));
      cBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(text);
          cBtn.textContent = '';
          cBtn.appendChild(svgIcon('check', 13));
          setTimeout(() => {
            cBtn.textContent = '';
            cBtn.appendChild(svgIcon('copy', 13));
          }, 1100);
        } catch {}
      });

      hoverBar.append(rBtn, fBtn, cBtn);
      el.append(bodyEl, hoverBar);
      streamInner.appendChild(el);
      log.scrollTop = log.scrollHeight;
      return el;
    }

    function appendSystemBanner(kind, text) {
      const el = document.createElement('div');
      el.className = kind === 'error' ? 'error-banner' : 'notice-banner';
      el.textContent = text;
      streamInner.appendChild(el);
      log.scrollTop = log.scrollHeight;
      return el;
    }

    function createStepView(parentEl) {
      const stepEl = document.createElement('div');
      stepEl.className = 'step-box';

      const thoughtWrap = document.createElement('div');
      thoughtWrap.className = 'thought-wrap';
      thoughtWrap.hidden = true;

      const thoughtToggle = document.createElement('button');
      thoughtToggle.type = 'button';
      thoughtToggle.className = 'thought-toggle';
      thoughtToggle.setAttribute('aria-expanded', 'false');
      const chevSpan = document.createElement('span');
      chevSpan.className = 'thought-chev';
      chevSpan.appendChild(svgIcon('chevron-right', 12));
      const thoughtLabel = document.createElement('span');
      thoughtLabel.textContent = 'Thought';
      thoughtToggle.append(chevSpan, thoughtLabel);

      const thoughtCollapse = document.createElement('div');
      thoughtCollapse.className = 'thought-collapse';
      const thoughtInner = document.createElement('div');
      thoughtInner.className = 'thought-collapse-inner';
      const thoughtBody = document.createElement('div');
      thoughtBody.className = 'thought-body';
      thoughtInner.appendChild(thoughtBody);
      thoughtCollapse.appendChild(thoughtInner);
      thoughtWrap.append(thoughtToggle, thoughtCollapse);

      thoughtToggle.addEventListener('click', () => {
        thoughtWrap.dataset.userToggled = '1';
        const open = thoughtCollapse.classList.toggle('is-open');
        thoughtToggle.setAttribute('aria-expanded', String(open));
      });

      const toolsEl = document.createElement('div');
      toolsEl.className = 'tools-list';

      const sourcesEl = document.createElement('div');
      sourcesEl.className = 'tool-sources';
      sourcesEl.hidden = true;

      const mdEl = document.createElement('div');

      stepEl.append(thoughtWrap, toolsEl, sourcesEl, mdEl);
      parentEl.appendChild(stepEl);

      let reasoningRaw = '';
      let reasoningStartMs = 0;
      let textRaw = '';

      function ensureToolRecord(toolCallId, toolName) {
        let rec = toolRecords.get(toolCallId);
        if (rec) {
          if (toolName && rec.name !== toolName) {
            rec.name = toolName;
            rec.nameEl.textContent = toolName;
          }
          return rec;
        }

        const anchorEl = document.createElement('button');
        anchorEl.type = 'button';
        anchorEl.className = 'tool-anchor';

        const leadEl = document.createElement('span');
        leadEl.className = 't-lead';
        const liveDot = document.createElement('span');
        liveDot.className = 't-dot-live';
        leadEl.appendChild(liveDot);

        const nameEl = document.createElement('span');
        nameEl.className = 't-name';
        nameEl.textContent = toolName || 'tool';

        const argEl = document.createElement('span');
        argEl.className = 't-arg';

        const statsWrap = document.createElement('span');
        statsWrap.style.display = 'inline-flex';
        statsWrap.style.gap = '6px';

        anchorEl.append(leadEl, nameEl, argEl, statsWrap);
        toolsEl.appendChild(anchorEl);

        rec = {
          id: toolCallId,
          name: toolName || 'tool',
          summary: '',
          inputText: '',
          outputText: '',
          diff: null,
          isError: false,
          anchorEl,
          leadEl,
          nameEl,
          argEl,
          statsWrap,
        };
        toolRecords.set(toolCallId, rec);
        toolOrder.push(toolCallId);

        anchorEl.addEventListener('click', () => {
          selectedToolId = toolCallId;
          switchStageTab('diff');
          renderInspectorStage();
        });

        selectedToolId = toolCallId;
        renderInspectorStage();
        return rec;
      }

      return {
        el: stepEl,
        reset() {
          reasoningRaw = '';
          textRaw = '';
          thoughtBody.textContent = '';
          thoughtWrap.hidden = true;
          thoughtCollapse.classList.remove('is-open');
          thoughtToggle.setAttribute('aria-expanded', 'false');
          toolsEl.textContent = '';
          sourcesEl.textContent = '';
          sourcesEl.hidden = true;
          mdEl.textContent = '';
        },
        appendReasoning(delta, openWhileStreaming = false) {
          if (!delta) return;
          if (!reasoningStartMs) reasoningStartMs = performance.now();
          reasoningRaw += delta;
          thoughtWrap.hidden = false;
          if (openWhileStreaming && !thoughtWrap.dataset.userToggled) {
            thoughtCollapse.classList.add('is-open');
            thoughtToggle.setAttribute('aria-expanded', 'true');
          }
          thoughtBody.textContent = reasoningRaw;
        },
        finishReasoning() {
          if (reasoningStartMs) {
            const sec = Math.max(0.1, (performance.now() - reasoningStartMs) / 1000);
            thoughtLabel.textContent = 'Thought · ' + sec.toFixed(1) + 's';
          }
          if (!thoughtWrap.dataset.userToggled) {
            thoughtCollapse.classList.remove('is-open');
            thoughtToggle.setAttribute('aria-expanded', 'false');
          }
        },
        appendText(delta) {
          if (!delta) return;
          textRaw += delta;
          renderMarkdownInto(mdEl, textRaw);
        },
        setText(fullText) {
          textRaw = fullText || '';
          renderMarkdownInto(mdEl, textRaw);
        },
        onToolInputStart(toolCallId, toolName) {
          ensureToolRecord(toolCallId, toolName);
        },
        onToolInputDelta(toolCallId, delta) {
          const rec = ensureToolRecord(toolCallId, '');
          rec.inputText += delta || '';
          if (selectedToolId === toolCallId) renderInspectorStage();
        },
        onToolInputAvailable(toolCallId, toolName, toolInput) {
          const rec = ensureToolRecord(toolCallId, toolName);
          rec.summary = summarizeToolInput(toolInput);
          rec.argEl.textContent = rec.summary;
          rec.inputText =
            typeof toolInput?.command === 'string'
              ? '$ ' + toolInput.command
              : JSON.stringify(toolInput ?? {}, null, 2);
          if (turnRecords.length > 0 && rec.summary) {
            turnRecords[turnRecords.length - 1].meta = rec.name + ' · ' + rec.summary;
            renderHistoryPanel();
          }
          if (selectedToolId === toolCallId) renderInspectorStage();
        },
        onToolProgress(toolCallId, toolName, message, progress) {
          const rec = ensureToolRecord(toolCallId, toolName);
          const pct =
            typeof progress === 'number' && Number.isFinite(progress)
              ? ' ' + Math.round(Math.max(0, Math.min(1, progress)) * 100) + '%'
              : '';
          rec.outputText = String(message || '') + pct;
          if (selectedToolId === toolCallId) renderInspectorStage();
        },
        onToolOutputAvailable(toolCallId, output) {
          const rec = ensureToolRecord(toolCallId, '');
          rec.leadEl.textContent = '';
          const okSpan = document.createElement('span');
          okSpan.className = 't-dot-done';
          okSpan.appendChild(svgIcon('check', 12));
          rec.leadEl.appendChild(okSpan);

          const unpacked = unpackToolOutput(output);
          rec.outputText = unpacked.content || '';
          if (isFileDiffDetails(unpacked.details)) {
            rec.diff = unpacked.details;
            rec.argEl.textContent = unpacked.details.path;
            setDiffStatsNodes(
              rec.statsWrap,
              unpacked.details.additions ?? 0,
              unpacked.details.deletions ?? 0,
            );
            selectedToolId = toolCallId;
            if (turnRecords.length > 0) {
              turnRecords[turnRecords.length - 1].meta =
                unpacked.details.path +
                ' +' +
                (unpacked.details.additions ?? 0) +
                ' −' +
                (unpacked.details.deletions ?? 0);
              renderHistoryPanel();
            }
          }
          renderInspectorStage();
        },
        onToolOutputError(toolCallId, errorText) {
          const rec = ensureToolRecord(toolCallId, '');
          rec.isError = true;
          rec.outputText = String(errorText || 'error');
          rec.leadEl.textContent = '';
          const errSpan = document.createElement('span');
          errSpan.className = 't-dot-err';
          errSpan.appendChild(svgIcon('x', 12));
          rec.leadEl.appendChild(errSpan);
          selectedToolId = toolCallId;
          renderInspectorStage();
        },
        onSources(_toolCallId, items) {
          if (!Array.isArray(items) || items.length === 0) return;
          sourcesEl.textContent = '';
          sourcesEl.hidden = false;
          for (const src of items) {
            const href = safeHttpUrl(src.url);
            if (!href) continue;
            const a = document.createElement('a');
            a.className = 'source-chip';
            a.href = href;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.textContent = (src.domain ? src.domain + ' · ' : '') + (src.title || href);
            a.title = href;
            sourcesEl.appendChild(a);
          }
        },
      };
    }

    function createAssistantTurnMessage() {
      const el = document.createElement('div');
      el.className = 'assistant-turn';
      const stepsEl = document.createElement('div');
      stepsEl.className = 'steps-container';
      const errorsEl = document.createElement('div');
      errorsEl.style.display = 'flex';
      errorsEl.style.flexDirection = 'column';
      errorsEl.style.gap = '6px';
      el.append(stepsEl, errorsEl);
      streamInner.appendChild(el);

      let currentStep = null;
      const ensureStep = () => {
        if (!currentStep) currentStep = createStepView(stepsEl);
        return currentStep;
      };

      return {
        el,
        startStep() {
          currentStep = createStepView(stepsEl);
          return currentStep;
        },
        ensureStep,
        finishStep() {
          if (currentStep) currentStep.finishReasoning();
          currentStep = null;
        },
        resetCurrentStep() {
          if (currentStep) currentStep.reset();
        },
        addErrorBanner(text) {
          const err = document.createElement('div');
          err.className = 'error-banner';
          err.textContent = String(text || 'error');
          errorsEl.appendChild(err);
        },
        addNoticeBanner(text) {
          const n = document.createElement('div');
          n.className = 'notice-banner';
          n.textContent = String(text || '');
          errorsEl.appendChild(n);
        },
      };
    }

    /* ---------------- KV-Cache & Prefix-Drift HUD (Tab 2) ---------------- */
    function renderContextBadge(usage) {
      if (!usage) {
        contextBadge.textContent = '0%';
        contextBadge.className = 'meta-chip';
        contextBadge.title = '0 / 0';
        return;
      }
      contextBadge.textContent = usage.percent + '%';
      contextBadge.title = formatTok(usage.usedTokens) + ' / ' + formatTok(usage.windowTokens);
      contextBadge.className = usage.percent >= 80 ? 'meta-chip is-warn' : 'meta-chip';
    }

    function appendKvRow(container, key, value) {
      const row = document.createElement('div');
      row.className = 'kv-item';
      const kEl = document.createElement('span');
      kEl.className = 'kv-k';
      kEl.textContent = key;
      const vEl = document.createElement('span');
      vEl.className = 'kv-v';
      vEl.textContent = value;
      row.append(kEl, vEl);
      container.appendChild(row);
    }

    function renderCacheHud(metrics) {
      latestMetrics = metrics;
      hudGrid.textContent = '';
      cacheHeroTags.textContent = '';

      if (!metrics || (metrics.stepsObserved === 0 && metrics.cacheHitRatio === null)) {
        cacheTabMetric.textContent = '--';
        cacheBigNum.textContent = '--';
        quantReadBar.style.flexGrow = '0';
        quantFreshBar.style.flexGrow = '100';
        quantReadLabel.textContent = '0 read';
        quantInputLabel.textContent = '0 in';
        appendKvRow(hudGrid, 'steps', '0');
        requestAnimationFrame(() => syncStageTabPill(stageTabs[activeStageTabIdx], true));
        return;
      }

      const ratio =
        metrics.cacheHitRatio !== null && Number.isFinite(metrics.cacheHitRatio)
          ? Math.max(0, Math.min(1, metrics.cacheHitRatio))
          : null;
      const pctText = ratio !== null ? (Math.round(ratio * 1000) / 10) + '%' : 'n/a';
      cacheTabMetric.textContent = pctText;
      cacheBigNum.textContent = pctText;

      const drifted = (metrics.withinTurnDrifts || 0) > 0 || (metrics.acrossTurnDrifts || 0) > 0;
      const driftTag = document.createElement('span');
      driftTag.textContent = drifted
        ? 'drift ' + ((metrics.lastDriftedComponents || []).join(',') || '1')
        : '0 drift';
      const warmTag = document.createElement('span');
      warmTag.textContent = metrics.sharedPrefixWarm ? 'warm' : 'cold';
      const replayTag = document.createElement('span');
      replayTag.textContent = metrics.reasoningReplay || 'default';
      cacheHeroTags.append(driftTag, document.createTextNode('·'), warmTag, document.createTextNode('·'), replayTag);

      const readTok = metrics.totals?.cacheReadTokens || 0;
      const inTok = metrics.totals?.inputTokens || 0;
      const writeTok = metrics.totals?.cacheWriteTokens || 0;
      const totalPool = Math.max(1, readTok + Math.max(0, inTok - readTok));
      const readPct = ratio !== null ? ratio * 100 : (readTok / totalPool) * 100;
      quantReadBar.style.flexGrow = String(Math.max(0, Math.min(100, readPct)));
      quantFreshBar.style.flexGrow = String(Math.max(0, 100 - Math.min(100, readPct)));
      quantReadLabel.textContent = formatTok(readTok) + ' cached';
      quantInputLabel.textContent =
        formatTok(Math.max(0, inTok - readTok)) + ' fresh · ' + formatTok(writeTok) + ' write';

      if (metrics.currentHashes) {
        appendKvRow(hudGrid, 'sys', metrics.currentHashes.systemHash || '--');
        appendKvRow(hudGrid, 'tools', metrics.currentHashes.toolsHash || '--');
        appendKvRow(hudGrid, 'pin', metrics.currentHashes.pinnedHash || '--');
      } else {
        appendKvRow(hudGrid, 'sys · tools · pin', '--');
      }
      appendKvRow(
        hudGrid,
        'drift',
        (metrics.withinTurnDrifts || 0) + ' / ' + (metrics.acrossTurnDrifts || 0),
      );
      appendKvRow(hudGrid, 'steps', String(metrics.stepsObserved || 0));
      appendKvRow(hudGrid, 'replay', metrics.reasoningReplay || 'default');
      if (permissionsSnapshot) {
        appendKvRow(
          hudGrid,
          'trust',
          permissionsSnapshot.workspaceTrusted
            ? 'trusted'
            : 'clamped (' + (permissionsSnapshot.clampedRules?.length || 0) + ')',
        );
      }
      requestAnimationFrame(() => syncStageTabPill(stageTabs[activeStageTabIdx], true));
    }

    async function refreshSessionMetrics() {
      try {
        const res = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/metrics');
        if (!res.ok) {
          renderCacheHud(null);
          return;
        }
        const data = await res.json();
        if (data.contextUsage) renderContextBadge(data.contextUsage);
        renderCacheHud(data);
      } catch {
        renderCacheHud(null);
      }
    }

    /* ---------------- Permissions, Workspace Trust & Unified Approval Bar ---------------- */
    async function refreshPermissions() {
      try {
        const res = await fetch('/api/permissions?sessionId=' + encodeURIComponent(sessionId));
        if (!res.ok) return;
        permissionsSnapshot = await res.json();
        const hasClamped =
          !permissionsSnapshot.workspaceTrusted &&
          Array.isArray(permissionsSnapshot.clampedRules) &&
          permissionsSnapshot.clampedRules.length > 0;
        trustBadge.hidden = !hasClamped;
        if (hasClamped) {
          trustBadge.textContent = '';
          trustBadge.append(
            svgIcon('shield-alert', 13),
            document.createTextNode(String(permissionsSnapshot.clampedRules.length)),
          );
        }
        if (latestMetrics) renderCacheHud(latestMetrics);
      } catch {}
    }

    async function trustCurrentWorkspace() {
      const res = await fetch('/api/workspace/trust', {
        method: 'POST',
        headers: { 'x-ari-token': csrfToken },
      });
      if (res.ok) {
        await refreshPermissions();
        if (activeRunId) await pollPendingApprovals();
      }
    }

    trustBadge.addEventListener('click', trustCurrentWorkspace);

    function clearApprovalDrawer() {
      approvalDrawer.hidden = true;
      approvalDrawer.textContent = '';
      renderedApprovalKey = '';
      currentPendingApproval = null;
      activeApprovalBtns = [];
      renderInspectorStage();
    }

    function stopApprovalPolling() {
      if (approvalPollTimer) {
        clearInterval(approvalPollTimer);
        approvalPollTimer = null;
      }
      clearApprovalDrawer();
    }

    function startApprovalPolling(runId) {
      stopApprovalPolling();
      void pollPendingApprovals(runId);
      approvalPollTimer = setInterval(() => {
        void pollPendingApprovals(runId);
      }, 320);
    }

    async function submitApprovalDecision(runId, approvalId, decision, buttons) {
      for (const b of buttons) b.disabled = true;
      try {
        await fetch(
          '/api/runs/' + encodeURIComponent(runId) + '/approvals/' + encodeURIComponent(approvalId),
          {
            method: 'POST',
            headers: mutatingHeaders(),
            body: JSON.stringify({ decision }),
          },
        );
        renderedApprovalKey = '';
        await Promise.all([pollPendingApprovals(runId), refreshPermissions()]);
      } finally {
        for (const b of buttons) b.disabled = false;
      }
    }

    async function pollPendingApprovals(targetRunId = activeRunId) {
      if (!targetRunId || targetRunId !== activeRunId) {
        clearApprovalDrawer();
        return;
      }
      try {
        const res = await fetch('/api/runs/' + encodeURIComponent(targetRunId) + '/approvals');
        if (!res.ok) return;
        const data = await res.json();
        const first = Array.isArray(data.approvals) ? data.approvals[0] : null;
        if (!first) {
          clearApprovalDrawer();
          return;
        }

        if (currentMode === 'auto') {
          await submitApprovalDecision(targetRunId, first.approvalId, 'once', []);
          return;
        }

        const hasClamped =
          permissionsSnapshot &&
          !permissionsSnapshot.workspaceTrusted &&
          Array.isArray(permissionsSnapshot.clampedRules) &&
          permissionsSnapshot.clampedRules.length > 0;
        const nextKey =
          first.approvalId + ':' + (first.queuedCount || 0) + ':' + (hasClamped ? '1' : '0');
        if (nextKey === renderedApprovalKey) return;
        renderedApprovalKey = nextKey;
        currentPendingApproval = first;

        if (stageCollapsed) setStageCollapsed(false);
        if (activeStageTabIdx !== 0) switchStageTab('diff');
        renderInspectorStage();
        requestAnimationFrame(() => syncStageTabPill(stageTabDiff, true));

        approvalDrawer.textContent = '';
        approvalDrawer.hidden = false;

        const surface = document.createElement('div');
        surface.className = 'approval-surface';

        const metaBar = document.createElement('div');
        metaBar.className = 'approval-meta-bar';

        const ruleTok = document.createElement('div');
        ruleTok.className = 'approval-rule-token';
        ruleTok.appendChild(svgIcon('shield', 13));
        const ruleSpan = document.createElement('span');
        ruleSpan.textContent = first.suggestedRule || first.toolName;
        ruleTok.appendChild(ruleSpan);

        const metaRight = document.createElement('div');
        metaRight.className = 'approval-meta-right';
        if (hasClamped) {
          const trustIconBtn = document.createElement('button');
          trustIconBtn.type = 'button';
          trustIconBtn.className = 'mini-icon-btn';
          trustIconBtn.setAttribute('data-tip', 'Trust');
          trustIconBtn.setAttribute('aria-label', 'Trust workspace');
          trustIconBtn.appendChild(svgIcon('shield-alert', 13));
          trustIconBtn.addEventListener('click', trustCurrentWorkspace);
          metaRight.appendChild(trustIconBtn);
        }
        const totalQueued = (first.queuedCount || 0) + 1;
        const qCountEl = document.createElement('span');
        qCountEl.textContent = '1/' + totalQueued;
        metaRight.appendChild(qCountEl);

        metaBar.append(ruleTok, metaRight);

        const track = document.createElement('div');
        track.className = 'approval-track';
        const pill = document.createElement('div');
        pill.className = 'approval-pill';
        track.appendChild(pill);

        const specs = [
          { decision: 'once', icon: 'check', key: 'y', tip: 'Allow', cls: 'gate-btn is-allow is-focused' },
          { decision: 'session_rule', icon: 'repeat', key: 'a', tip: 'Session', cls: 'gate-btn' },
          { decision: 'save_local', icon: 'shield', key: 's', tip: 'Local', cls: 'gate-btn' },
          { decision: 'deny', icon: 'x', key: 'n', tip: 'Deny', cls: 'gate-btn is-deny' },
        ];

        const btns = [];
        function moveApprovalPill(btn, immediate = false) {
          if (!btn) return;
          if (immediate) pill.style.transition = 'none';
          pill.style.width = btn.offsetWidth + 'px';
          pill.style.transform = 'translateX(' + (btn.offsetLeft - 2) + 'px)';
          if (immediate) {
            void pill.offsetWidth;
            pill.style.transition = '';
          }
        }

        for (const sp of specs) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = sp.cls;
          b.dataset.key = sp.key;
          b.dataset.decision = sp.decision;
          b.setAttribute('data-tip', sp.tip);
          b.setAttribute('aria-label', sp.tip + ' (' + sp.key + ')');
          b.appendChild(svgIcon(sp.icon, 14));
          const kbd = document.createElement('kbd');
          kbd.className = 'keycap-tag';
          kbd.textContent = sp.key;
          b.appendChild(kbd);

          b.addEventListener('mouseenter', () => {
            for (const x of btns) x.classList.toggle('is-focused', x === b);
            moveApprovalPill(b);
          });
          b.addEventListener('focus', () => {
            for (const x of btns) x.classList.toggle('is-focused', x === b);
            moveApprovalPill(b);
          });
          b.addEventListener('click', () =>
            submitApprovalDecision(targetRunId, first.approvalId, sp.decision, btns),
          );

          btns.push(b);
          track.appendChild(b);
        }

        track.addEventListener('mouseleave', () => {
          for (const x of btns) x.classList.toggle('is-focused', x === btns[0]);
          moveApprovalPill(btns[0]);
        });

        activeApprovalBtns = btns;
        surface.append(metaBar, track);
        approvalDrawer.appendChild(surface);
        requestAnimationFrame(() => moveApprovalPill(btns[0], true));
      } catch {}
    }

    document.addEventListener('keydown', (e) => {
      if (!currentPendingApproval || activeApprovalBtns.length === 0) return;
      if (e.target && e.target.matches && e.target.matches('input, textarea, select')) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      const target = activeApprovalBtns.find((b) => b.dataset.key === k);
      if (target && !target.disabled) {
        e.preventDefault();
        target.click();
      }
    });

    /* ---------------- Streaming SSE Consumer & Auto-Reconnect ---------------- */
    function setStreamingUiState(streaming, label) {
      stopBtn.disabled = !streaming;
      stopBtn.hidden = !streaming;
      stopBtn.classList.toggle('is-danger-live', streaming);
      rewindBtn.disabled = streaming;
      compactBtn.disabled = streaming;
      forkBtn.disabled = streaming;

      sendBtn.classList.toggle('is-streaming', streaming);
      setButtonIcon(sendBtn, streaming ? 'square' : 'arrow-up', streaming ? 12 : 15);
      sendBtn.setAttribute('aria-label', streaming ? 'Stop' : 'Send');

      if (streaming) {
        statusEl.hidden = false;
        statusEl.textContent = label || 'live';
      } else {
        statusEl.hidden = true;
        statusEl.textContent = '';
      }
    }

    function detachCurrentStreamClientOnly() {
      if (streamAbortController) {
        streamAbortController.abort();
        streamAbortController = null;
      }
      stopApprovalPolling();
      activeRunId = null;
    }

    async function consumeSseResponse(runId, res, turnView, localController) {
      activeRunId = runId;
      setStreamingUiState(true, 'live');
      startApprovalPolling(runId);

      try {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done || localController.signal.aborted) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\\n\\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const line = frame.split('\\n').find((l) => l.startsWith('data: '));
            if (!line) continue;
            const raw = line.slice(6).trim();
            if (raw === '[DONE]') continue;
            let chunk;
            try {
              chunk = JSON.parse(raw);
            } catch {
              continue;
            }
            const t = chunk.type;
            if (t === 'start-step') {
              turnView.startStep();
            } else if (t === 'finish-step') {
              turnView.finishStep();
            } else if (t === 'reset-step') {
              turnView.resetCurrentStep();
            } else if (t === 'text-delta') {
              turnView.ensureStep().appendText(chunk.delta);
            } else if (t === 'reasoning-delta') {
              turnView.ensureStep().appendReasoning(chunk.delta, true);
            } else if (t === 'reasoning-end') {
              turnView.ensureStep().finishReasoning();
            } else if (t === 'tool-input-start') {
              turnView.ensureStep().onToolInputStart(chunk.toolCallId, chunk.toolName);
            } else if (t === 'tool-input-delta') {
              turnView.ensureStep().onToolInputDelta(chunk.toolCallId, chunk.inputTextDelta);
            } else if (t === 'tool-input-available') {
              turnView.ensureStep().onToolInputAvailable(chunk.toolCallId, chunk.toolName, chunk.input);
            } else if (t === 'data-tool-progress' && chunk.data) {
              turnView
                .ensureStep()
                .onToolProgress(
                  chunk.data.toolCallId,
                  chunk.data.toolName,
                  chunk.data.message,
                  chunk.data.progress,
                );
            } else if (t === 'tool-output-available') {
              turnView.ensureStep().onToolOutputAvailable(chunk.toolCallId, chunk.output);
            } else if (t === 'tool-output-error') {
              turnView.ensureStep().onToolOutputError(chunk.toolCallId, chunk.errorText);
            } else if (t === 'data-sources' && chunk.data) {
              turnView.ensureStep().onSources(chunk.id || '', chunk.data.items);
            } else if (t === 'data-compaction' && chunk.data?.summary) {
              turnView.addNoticeBanner(chunk.data.summary);
            } else if (t === 'data-compaction-status' && chunk.data) {
              statusEl.textContent = chunk.data.state === 'running' ? 'compact' : 'live';
            } else if (t === 'data-retry' && chunk.data) {
              statusEl.textContent = chunk.data.attempt + '/' + chunk.data.maxAttempts;
            } else if (t === 'error') {
              turnView.addErrorBanner(chunk.errorText || 'error');
            }
            log.scrollTop = log.scrollHeight;
          }
        }
      } catch (err) {
        if (!localController.signal.aborted) {
          turnView.addErrorBanner(err?.message || String(err));
        }
      } finally {
        if (!localController.signal.aborted) {
          stopApprovalPolling();
          activeRunId = null;
          streamAbortController = null;
          setStreamingUiState(false, '');
          await Promise.all([refreshSessions(), refreshSessionMetrics(), refreshPermissions()]);
        }
      }
    }

    async function reconnectToActiveRun(runId) {
      const localController = new AbortController();
      streamAbortController = localController;
      const turnView = createAssistantTurnMessage();
      setStreamingUiState(true, 'sync');
      try {
        const res = await fetch('/api/runs/' + encodeURIComponent(runId) + '/stream', {
          signal: localController.signal,
        });
        if (!res.ok || !res.body) {
          setStreamingUiState(false, '');
          await refreshSessions();
          return;
        }
        await consumeSseResponse(runId, res, turnView, localController);
      } catch {
        if (!localController.signal.aborted) {
          setStreamingUiState(false, '');
        }
      }
    }

    /* ---------------- Session Loading & Switcher Popover ---------------- */
    function resetSessionStateDom() {
      streamInner.textContent = '';
      toolRecords.clear();
      toolOrder.length = 0;
      selectedToolId = null;
      turnRecords.length = 0;
      renderHistoryPanel();
      renderInspectorStage();
    }

    async function refreshSessions() {
      const list = await fetch('/api/sessions').then((r) => r.json()).catch(() => []);
      sessionSelect.textContent = '';
      sessionPopover.textContent = '';

      const activeEntry = Array.isArray(list) ? list.find((s) => s.id === sessionId) : null;
      sessionLabel.textContent = activeEntry ? (activeEntry.title || activeEntry.id) : sessionId;

      const entries = Array.isArray(list) ? [...list] : [];
      if (!entries.some((s) => s.id === sessionId)) {
        entries.unshift({ id: sessionId, title: sessionId, messageCount: 0, activeRunId: null });
      }

      for (const s of entries) {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = s.title || s.id;
        sessionSelect.appendChild(opt);

        const item = document.createElement('button');
        item.type = 'button';
        item.className = s.id === sessionId ? 'session-item is-current' : 'session-item';
        item.setAttribute('role', 'menuitem');

        const tSpan = document.createElement('span');
        tSpan.className = 'session-item-title';
        tSpan.textContent = s.title || s.id;

        const cSpan = document.createElement('span');
        cSpan.className = 'session-item-count';
        cSpan.textContent = (s.activeRunId ? '● ' : '') + String(s.messageCount ?? 0);

        item.append(tSpan, cSpan);
        item.addEventListener('click', () => {
          toggleSessionPopover(false);
          if (s.id !== sessionId) void loadSession(s.id);
        });
        sessionPopover.appendChild(item);
      }
      sessionSelect.value = sessionId;
      return list;
    }

    function toggleSessionPopover(force) {
      const open = typeof force === 'boolean' ? force : sessionPopover.hidden;
      sessionPopover.hidden = !open;
      sessionTriggerBtn.setAttribute('aria-expanded', String(open));
    }

    sessionTriggerBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleSessionPopover();
    });

    sessionsRailBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleSessionPopover();
    });

    document.addEventListener('click', (e) => {
      if (!sessionPopover.hidden && !sessionPopover.contains(e.target) && e.target !== sessionTriggerBtn) {
        toggleSessionPopover(false);
      }
    });

    function renderPersistedMessages(messages, skipTurnId) {
      let currentTurnView = null;
      let currentTurnKey = null;

      for (const m of messages || []) {
        const parts = Array.isArray(m.parts) ? m.parts : [];
        if (skipTurnId && m.role === 'assistant' && m.metadata?.turnId === skipTurnId) {
          continue;
        }

        const compaction = parts.find((p) => p.type === 'data-compaction');
        if (compaction?.data?.summary) {
          appendSystemBanner('notice', compaction.data.summary);
          currentTurnView = null;
          currentTurnKey = null;
          continue;
        }

        if (m.role === 'user') {
          const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('');
          if (!text) continue;
          createUserMessage(text, m.id || null);
          currentTurnView = null;
          currentTurnKey = null;
          continue;
        }

        const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('');
        const reasoning = parts.filter((p) => p.type === 'reasoning').map((p) => p.text).join('');
        const toolParts = parts.filter((p) => typeof p.type === 'string' && p.type.startsWith('tool-'));
        const sourceParts = parts.filter((p) => p.type === 'data-sources');
        if (!text && !reasoning && toolParts.length === 0) continue;

        const turnId = m.metadata?.turnId || m.id;
        if (!currentTurnView || currentTurnKey !== turnId) {
          currentTurnView = createAssistantTurnMessage();
          currentTurnKey = turnId;
        }
        const step = currentTurnView.startStep();
        if (reasoning) {
          step.appendReasoning(reasoning, false);
          step.finishReasoning();
        }
        for (const tp of toolParts) {
          const toolName = tp.toolName || tp.type.slice(5);
          const callId = tp.toolCallId || crypto.randomUUID();
          step.onToolInputAvailable(callId, toolName, tp.input ?? {});
          if (tp.state === 'output-error' || tp.errorText) {
            step.onToolOutputError(callId, tp.errorText || 'error');
          } else if (tp.output !== undefined || tp.state === 'output-available') {
            step.onToolOutputAvailable(callId, tp.output ?? '');
          }
        }
        for (const sp of sourceParts) {
          if (sp.data?.items) {
            step.onSources(sp.id || '', sp.data.items);
          }
        }
        if (text) {
          step.setText(text);
        }
        if (m.metadata?.interrupted) {
          currentTurnView.addErrorBanner('interrupted: ' + m.metadata.interrupted);
        }
      }
    }

    async function loadSession(id) {
      detachCurrentStreamClientOnly();
      sessionId = id;
      persistCurrentSessionId(id);
      resetSessionStateDom();

      const res = await fetch('/api/sessions/' + encodeURIComponent(id));
      if (!res.ok) {
        sessionLabel.textContent = id;
        renderContextBadge(null);
        renderCacheHud(null);
        setStreamingUiState(false, '');
        await refreshPermissions();
        return;
      }
      const data = await res.json();
      sessionLabel.textContent = data.title || data.id || id;
      renderContextBadge(data.contextUsage);
      renderPersistedMessages(data.messages || [], data.activeRunId || null);

      if (data.activeRunId && data.pendingUserMessage) {
        const pText = (data.pendingUserMessage.parts || [])
          .filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join('');
        if (pText) createUserMessage(pText, data.pendingUserMessage.id || null);
      }

      await Promise.all([refreshSessionMetrics(), refreshPermissions()]);

      if (data.activeRunId) {
        void reconnectToActiveRun(data.activeRunId);
      } else {
        setStreamingUiState(false, '');
      }
    }

    sessionSelect.addEventListener('change', () => loadSession(sessionSelect.value));

    /* ---------------- Session & Composer Actions ---------------- */
    async function stopActiveRun() {
      if (!activeRunId) return;
      stopBtn.disabled = true;
      await fetch('/api/runs/' + encodeURIComponent(activeRunId) + '/stop', {
        method: 'POST',
        headers: { 'x-ari-token': csrfToken },
      });
    }

    stopBtn.addEventListener('click', stopActiveRun);

    clearBtn.addEventListener('click', async () => {
      detachCurrentStreamClientOnly();
      sessionId = 'web-' + crypto.randomUUID().slice(0, 8);
      persistCurrentSessionId(sessionId);
      resetSessionStateDom();
      sessionLabel.textContent = sessionId;
      renderContextBadge(null);
      renderCacheHud(null);
      setStreamingUiState(false, '');
      await Promise.all([refreshSessions(), refreshPermissions()]);
    });

    forkBtn.addEventListener('click', () => void forkSessionAt(null));
    rewindBtn.addEventListener('click', () => void rewindTurnsCount(1));

    compactBtn.addEventListener('click', async () => {
      if (activeRunId) return;
      compactBtn.disabled = true;
      setStreamingUiState(true, 'compact');
      try {
        const res = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/compact', {
          method: 'POST',
          headers: mutatingHeaders(),
          body: JSON.stringify({}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          appendSystemBanner('error', data.error || ('HTTP ' + res.status));
          return;
        }
        if (data.kind === 'applied') {
          renderContextBadge(data.after);
          appendSystemBanner(
            'notice',
            formatTok(data.before.usedTokens) + ' -> ' + formatTok(data.after.usedTokens) + '\\n' + data.summary,
          );
          await Promise.all([refreshSessions(), refreshSessionMetrics()]);
        } else if (data.reason) {
          appendSystemBanner('notice', data.reason);
        }
      } finally {
        if (!activeRunId) {
          compactBtn.disabled = false;
          setStreamingUiState(false, '');
        }
      }
    });

    atBtn.addEventListener('click', () => {
      const val = input.value;
      input.value = val && !val.endsWith(' ') ? val + ' @' : val + '@';
      input.focus();
      syncMentionChip();
    });

    function syncMentionChip() {
      const m = /(?:^|\\s)(@[A-Za-z0-9._/-]+)\\b/.exec(input.value);
      if (m?.[1]) {
        fileMentionChip.hidden = false;
        fileMentionChip.textContent = m[1];
      } else {
        fileMentionChip.hidden = true;
        fileMentionChip.textContent = '';
      }
    }

    input.addEventListener('input', syncMentionChip);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (activeRunId) {
        await stopActiveRun();
        return;
      }
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      syncMentionChip();
      persistCurrentSessionId(sessionId);
      createUserMessage(text);
      const turnView = createAssistantTurnMessage();
      const localController = new AbortController();
      streamAbortController = localController;
      setStreamingUiState(true, 'live');

      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: mutatingHeaders(),
          body: JSON.stringify({
            sessionId,
            text,
            interactiveApprovals: currentMode !== 'read',
          }),
          signal: localController.signal,
        });
        const runId = res.headers.get('x-ari-run-id');
        if (!res.ok || !res.body || !runId) {
          const err = await res.json().catch(() => ({}));
          turnView.addErrorBanner(err.error || ('HTTP ' + res.status));
          streamAbortController = null;
          setStreamingUiState(false, '');
          return;
        }
        await consumeSseResponse(runId, res, turnView, localController);
      } catch (err) {
        if (!localController.signal.aborted) {
          turnView.addErrorBanner(err?.message || String(err));
          streamAbortController = null;
          setStreamingUiState(false, '');
        }
      }
    });

    /* ---------------- MCP, Rules & Credentials Modal ---------------- */
    async function refreshMcpStatus() {
      const data = await fetch('/api/mcp/status').then((r) => r.json()).catch(() => ({ servers: [] }));
      mcpSnapshot = data;
      const connected = (data.servers || []).filter((s) => s.status === 'connected');
      if (connected.length > 0) {
        const tools = connected.reduce((sum, s) => sum + s.toolCount, 0);
        mcpBadge.textContent = 'mcp ' + connected.length + '/' + tools;
        mcpBadge.hidden = false;
      } else {
        mcpBadge.hidden = true;
      }
      renderHistoryPanel();
    }

    async function refreshRulesStatus() {
      try {
        const res = await fetch('/api/rules');
        if (!res.ok) return;
        const data = await res.json();
        rulesSnapshot = data;
        if (data.count > 0) {
          rulesBadge.hidden = false;
          rulesBadge.textContent = 'rules ' + data.count;
          rulesBadge.title = (data.files || []).map((f) => f.displayPath).join('\\n');
        } else {
          rulesBadge.hidden = true;
        }
        renderHistoryPanel();
      } catch {}
    }

    function renderSelectedProvider() {
      if (!authStatus) return;
      const p = authStatus.providers.find((x) => x.id === providerSelect.value);
      if (!p) return;
      providerStatusHint.textContent = p.configured
        ? p.authType + ' · ' + p.source + (p.masked ? ' · ' + p.masked : '')
        : 'unset · ' + (p.envVars.join(', ') || 'api_key');
      apiKeyInput.value = '';
      baseUrlInput.value = p.baseURL;
      baseUrlField.hidden = !p.allowCustomBaseUrl;
      modelInput.value =
        p.id === authStatus.defaultProvider && authStatus.defaultModel
          ? authStatus.defaultModel
          : p.defaultModel;
      oauthSection.hidden = !p.supportsOAuth;
      logoutProviderBtn.disabled = !p.configured;
    }

    async function refreshAuthStatus() {
      const data = await fetch('/api/auth/status').then((r) => r.json()).catch(() => null);
      if (!data) return;
      authStatus = data;
      const prevSelected = providerSelect.value;
      providerSelect.textContent = '';
      for (const p of data.providers || []) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.name + (p.configured ? ' ✓' : '') + (p.supportsOAuth ? ' · oauth' : '');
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
        modelBadge.textContent = data.active.modelId || (data.active.providerId + '/' + data.active.modelId);
        modelBadge.title = data.active.providerId + '/' + data.active.modelId;
        modelBadge.className = 'meta-chip';
      } else {
        modelBadge.textContent = 'auth';
        modelBadge.className = 'meta-chip is-warn';
      }
      renderSelectedProvider();
    }

    providerSelect.addEventListener('change', renderSelectedProvider);
    settingsBtn.addEventListener('click', () => {
      settingsModal.classList.add('open');
      void refreshAuthStatus();
    });
    modelBadge.addEventListener('click', () => {
      settingsModal.classList.add('open');
      void refreshAuthStatus();
    });
    closeSettingsBtn.addEventListener('click', () => settingsModal.classList.remove('open'));
    settingsModal.addEventListener('click', (e) => {
      if (e.target === settingsModal) settingsModal.classList.remove('open');
    });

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
        providerStatusHint.textContent = String(err.error || res.status);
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
      if (oauthPollTimer) {
        clearInterval(oauthPollTimer);
        oauthPollTimer = null;
      }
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
          const href = safeHttpUrl(deviceNotice.verificationUri);
          if (href) {
            const link = document.createElement('a');
            link.href = href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = href;
            line.appendChild(link);
          } else {
            line.textContent = String(deviceNotice.verificationUri || '');
          }
          const codeEl = document.createElement('div');
          codeEl.className = 'device-code';
          codeEl.textContent = String(deviceNotice.userCode || '');
          oauthState.append(line, codeEl);
        } else if (urlNotice) {
          const href = safeHttpUrl(urlNotice.url);
          if (href) {
            const link = document.createElement('a');
            link.href = href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = href;
            oauthState.appendChild(link);
          } else {
            oauthState.textContent = String(urlNotice.url || '');
          }
        } else if (snap.prompt) {
          oauthState.textContent = snap.prompt.prompt.message;
        } else if (progressNotice) {
          oauthState.textContent = progressNotice.message;
        } else {
          oauthState.textContent = 'pending…';
        }
        oauthManual.hidden = !snap.prompt;
        if (snap.prompt?.prompt?.placeholder) {
          oauthCodeInput.placeholder = snap.prompt.prompt.placeholder;
        }
      } else if (snap.status === 'succeeded') {
        stopOAuthPoll();
        oauthManual.hidden = true;
        oauthState.textContent = 'ok';
        void refreshAuthStatus();
      } else {
        stopOAuthPoll();
        oauthManual.hidden = true;
        oauthState.textContent = snap.status + (snap.error ? ': ' + snap.error : '');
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
        oauthState.textContent = snap.error || ('HTTP ' + res.status);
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

    /* ---------------- Initial Layout Sync & Boot ---------------- */
    syncRailIndicator(stageRailBtn, true);
    syncModePill(modeButtons[0], true);
    syncStageTabPill(stageTabDiff, true);

    window.addEventListener('resize', () => {
      syncModePill(modeTrack.querySelector('.mode-btn.is-active'), true);
      syncStageTabPill(stageTabs[activeStageTabIdx], true);
    });

    async function boot() {
      renderInspectorStage();
      const [, list] = await Promise.all([
        refreshAuthStatus(),
        refreshSessions(),
        refreshMcpStatus(),
        refreshRulesStatus(),
        refreshPermissions(),
      ]);

      const known = Array.isArray(list) ? list : [];
      const matching = known.find((s) => s.id === sessionId);
      if (matching) {
        await loadSession(matching.id);
      } else {
        const liveSession = known.find((s) => s.activeRunId);
        if (liveSession) {
          await loadSession(liveSession.id);
          await refreshSessions();
        }
      }
    }

    void boot();
  </script>
</body>
</html>
`;
