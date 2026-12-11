/**
 * Zero-dependency linear-scan HTML-to-Markdown converter designed for LLM reading:
 * - Strips `<script>`, `<style>`, `<noscript>`, `<template>`, `<svg>`, `<canvas>`, `<iframe>` subtrees
 * - Converts headings, code blocks, inline code, links (sanitizing `javascript:`/`data:`), lists,
 *   blockquotes, emphasis, and tables into clean Markdown
 * - Safe HTML entity decoder rejecting lone UTF-16 surrogates and out-of-range code points
 */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

const SKIP_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'iframe',
  'head',
]);

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Decodes named and numeric HTML entities safely (never produces lone surrogates). */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const cp = Number.parseInt(body.slice(2), 16);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return '';
    }
    if (body.startsWith('#')) {
      const cp = Number.parseInt(body.slice(1), 10);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return '';
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full;
  });
}

function parseTagAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const m of attrSource.matchAll(re)) {
    const key = (m[1] ?? '').toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    if (key) attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

function resolveSafeHref(rawHref: string | undefined, baseUrl: string | undefined): string | null {
  const trimmed = rawHref?.trim();
  if (!trimmed) return null;
  // Reject dangerous pseudo-protocols
  const lower = trimmed.toLowerCase().replace(/\s+/g, '');
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:')
  ) {
    return null;
  }
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return null;
  }
}

export interface HtmlToMarkdownResult {
  title?: string;
  markdown: string;
  truncated: boolean;
}

/**
 * Converts HTML into compact, well-structured Markdown using a single-pass tag scanner.
 */
export function htmlToMarkdown(
  html: string,
  options: { baseUrl?: string; maxChars?: number } = {},
): HtmlToMarkdownResult {
  const maxChars = Math.max(512, options.maxChars ?? 32_768);
  let title: string | undefined;
  let inTitle = false;
  let titleBuf = '';

  const chunks: string[] = [];
  let skipDepth = 0;
  let skipTag = '';
  let inPre = false;
  let inInlineCode = false;
  let blockquoteDepth = 0;
  const listStack: { ordered: boolean; count: number }[] = [];
  const linkStack: { href: string | null; startChunkIdx: number }[] = [];

  // Table accumulator
  let inTable = false;
  let currentTable: string[][] = [];
  let currentRow: string[] | null = null;
  let currentCellBuf = '';
  let inCell = false;

  const pushText = (s: string) => {
    if (inCell) {
      currentCellBuf += s;
    } else {
      chunks.push(s);
    }
  };

  const flushTable = () => {
    if (currentTable.length === 0) return;
    const colCount = Math.max(...currentTable.map((r) => r.length));
    if (colCount === 0) return;
    const norm = currentTable.map((r) => {
      const padded = [...r];
      while (padded.length < colCount) padded.push('');
      return padded.map((c) => c.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
    });
    const header = norm[0] as string[];
    const sepRow = header.map(() => '---');
    const lines = [
      `| ${header.join(' | ')} |`,
      `| ${sepRow.join(' | ')} |`,
      ...norm.slice(1).map((r) => `| ${r.join(' | ')} |`),
    ];
    chunks.push(`\n\n${lines.join('\n')}\n\n`);
    currentTable = [];
  };

  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf('<', i);
    const textSlice = lt < 0 ? html.slice(i) : html.slice(i, lt);

    if (textSlice) {
      if (inTitle) {
        titleBuf += decodeHtmlEntities(textSlice);
      } else if (skipDepth === 0) {
        const decoded = decodeHtmlEntities(textSlice);
        if (inPre) {
          pushText(decoded);
        } else {
          const collapsed = decoded.replace(/[ \t\r\n]+/g, ' ');
          if (collapsed) pushText(collapsed);
        }
      }
    }

    if (lt < 0) break;

    // Comment `<!-- ... -->`
    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      i = endComment < 0 ? len : endComment + 3;
      continue;
    }

    // DOCTYPE / processing instruction
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const gt = html.indexOf('>', lt + 2);
      i = gt < 0 ? len : gt + 1;
      continue;
    }

    // Find tag close `>` respecting quoted attribute values
    let gt = lt + 1;
    let attrQuote: "'" | '"' | null = null;
    while (gt < len) {
      const c = html[gt] as string;
      if (attrQuote) {
        if (c === attrQuote) attrQuote = null;
      } else if (c === "'" || c === '"') {
        attrQuote = c;
      } else if (c === '>') {
        break;
      }
      gt += 1;
    }
    if (gt >= len) break;

    const rawTag = html.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;

    const isClosing = rawTag.startsWith('/');
    const isSelfClosing = !isClosing && rawTag.endsWith('/');
    const cleaned = (
      isClosing ? rawTag.slice(1) : isSelfClosing ? rawTag.slice(0, -1) : rawTag
    ).trim();
    const spaceIdx = cleaned.search(/\s/);
    const tagName = (spaceIdx < 0 ? cleaned : cleaned.slice(0, spaceIdx)).toLowerCase();
    const attrStr = spaceIdx < 0 ? '' : cleaned.slice(spaceIdx + 1);

    // Track `<title>` even inside `<head>`
    if (tagName === 'title') {
      if (!isClosing && !isSelfClosing) {
        inTitle = true;
        titleBuf = '';
      } else if (isClosing) {
        inTitle = false;
        const cleanTitle = titleBuf.replace(/\s+/g, ' ').trim();
        if (cleanTitle && !title) title = cleanTitle;
      }
      continue;
    }

    // Subtree skipping (`<script>`, `<style>`, `<svg>`, `<head>`, etc.)
    if (skipDepth > 0) {
      if (tagName === skipTag) {
        if (isClosing) {
          skipDepth -= 1;
          if (skipDepth === 0) skipTag = '';
        } else if (!isSelfClosing) {
          skipDepth += 1;
        }
      }
      continue;
    }

    if (!isClosing && !isSelfClosing && SKIP_SUBTREE_TAGS.has(tagName)) {
      skipDepth = 1;
      skipTag = tagName;
      continue;
    }

    if (VOID_TAGS.has(tagName)) {
      if (tagName === 'br') pushText('\n');
      else if (tagName === 'hr') pushText('\n\n---\n\n');
      else if (tagName === 'img') {
        const attrs = parseTagAttributes(attrStr);
        const alt = attrs.alt?.trim();
        if (alt) pushText(`[image: ${alt}]`);
      }
      continue;
    }

    // Headings `h1`-`h6`
    if (/^h[1-6]$/.test(tagName)) {
      const level = Number(tagName[1]);
      if (!isClosing) pushText(`\n\n${'#'.repeat(level)} `);
      else pushText('\n\n');
      continue;
    }

    // Paragraphs & blocks
    if (
      tagName === 'p' ||
      tagName === 'section' ||
      tagName === 'article' ||
      tagName === 'main' ||
      tagName === 'div'
    ) {
      pushText(isClosing ? '\n\n' : '\n\n');
      continue;
    }

    // Preformatted code blocks
    if (tagName === 'pre') {
      if (!isClosing) {
        inPre = true;
        pushText('\n\n```\n');
      } else {
        inPre = false;
        pushText('\n```\n\n');
      }
      continue;
    }

    if (tagName === 'code') {
      if (!inPre) {
        if (!isClosing) {
          inInlineCode = true;
          pushText('`');
        } else if (inInlineCode) {
          inInlineCode = false;
          pushText('`');
        }
      }
      continue;
    }

    if (tagName === 'strong' || tagName === 'b') {
      pushText('**');
      continue;
    }
    if (tagName === 'em' || tagName === 'i') {
      pushText('*');
      continue;
    }

    if (tagName === 'blockquote') {
      if (!isClosing) {
        blockquoteDepth += 1;
        pushText(`\n\n${'> '.repeat(blockquoteDepth)}`);
      } else {
        blockquoteDepth = Math.max(0, blockquoteDepth - 1);
        pushText('\n\n');
      }
      continue;
    }

    if (tagName === 'ul' || tagName === 'ol') {
      if (!isClosing) {
        listStack.push({ ordered: tagName === 'ol', count: 0 });
        pushText('\n');
      } else {
        listStack.pop();
        pushText('\n\n');
      }
      continue;
    }

    if (tagName === 'li') {
      if (!isClosing) {
        const top = listStack[listStack.length - 1];
        const indent = '  '.repeat(Math.max(0, listStack.length - 1));
        if (top?.ordered) {
          top.count += 1;
          pushText(`\n${indent}${top.count}. `);
        } else {
          pushText(`\n${indent}- `);
        }
      }
      continue;
    }

    // Anchor links
    if (tagName === 'a') {
      if (!isClosing) {
        const attrs = parseTagAttributes(attrStr);
        const href = resolveSafeHref(attrs.href, options.baseUrl);
        linkStack.push({ href, startChunkIdx: chunks.length });
        if (href && !inCell) pushText('[');
      } else {
        const link = linkStack.pop();
        if (link?.href && !inCell) {
          pushText(`](${link.href})`);
        }
      }
      continue;
    }

    // Tables
    if (tagName === 'table') {
      if (!isClosing) {
        inTable = true;
        currentTable = [];
      } else {
        if (currentRow && currentRow.length > 0) {
          currentTable.push(currentRow);
          currentRow = null;
        }
        flushTable();
        inTable = false;
      }
      continue;
    }
    if (inTable && tagName === 'tr') {
      if (!isClosing) {
        currentRow = [];
      } else if (currentRow) {
        if (currentRow.length > 0) currentTable.push(currentRow);
        currentRow = null;
      }
      continue;
    }
    if (inTable && (tagName === 'td' || tagName === 'th')) {
      if (!isClosing) {
        inCell = true;
        currentCellBuf = '';
      } else {
        inCell = false;
        currentRow?.push(currentCellBuf.trim());
        currentCellBuf = '';
      }
    }
  }

  let markdown = chunks
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  let truncated = false;
  if (markdown.length > maxChars) {
    let cut = maxChars;
    const code = markdown.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    markdown = `${markdown.slice(0, cut).trimEnd()}\n\n[... truncated at ${maxChars} chars ...]`;
    truncated = true;
  }

  return {
    ...(title ? { title } : {}),
    markdown,
    truncated,
  };
}
