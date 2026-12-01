import { esc } from '../html';

// This subset emits HTML only from recognized Markdown tokens. Every token's content is text.
const INLINE = /(!?)\[([^\[\]\n]*)\]\(([^()\s]*)\)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|_([^_\n]+)_/g;

function link(label: string, destination: string): string {
  if (!/^(https:\/\/|mailto:)/i.test(destination)) return esc(label);
  try {
    const target = new URL(destination);
    if (target.protocol === 'https:' && (target.username || target.password)) return esc(label);
    return `<a href="${esc(target.href)}" rel="nofollow noopener noreferrer">${esc(label)}</a>`;
  } catch {
    return esc(label);
  }
}

function inline(text: string): string {
  const result: string[] = [];
  let end = 0;
  for (const m of text.matchAll(INLINE)) {
    const [token, , label, destination, code, strong, underlineStrong, emphasis, underline] = m;
    result.push(esc(text.slice(end, m.index)));
    if (label !== undefined && destination !== undefined) result.push(link(label, destination));
    else if (code !== undefined) result.push(`<code>${esc(code)}</code>`);
    else if (strong !== undefined || underlineStrong !== undefined) result.push(`<strong>${esc(strong ?? underlineStrong ?? '')}</strong>`);
    else result.push(`<em>${esc(emphasis ?? underline ?? '')}</em>`);
    end = m.index + token.length;
  }
  result.push(esc(text.slice(end)));
  return result.join('');
}

const heading = /^ {0,3}(#{1,6})[ \t]+(.+)$/;
const fence = /^ {0,3}(`{3,}|~{3,}).*$/;
const quote = /^ {0,3}>[ \t]?(.*)$/;
const rule = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;
const list = /^ {0,3}([-*+]|\d{1,9}[.)])[ \t]+(.+)$/;

function cells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, '').split('|').map((s) => s.trim());
}

function tableHeaders(line: string, next: string): string[] | null {
  if (!line.includes('|') || !next.includes('-')) return null;
  const headers = cells(line);
  const separators = cells(next);
  return headers.length === separators.length && separators.every((separator) => /^:?-{3,}:?$/.test(separator)) ? headers : null;
}

// No recursive block parsing. Deeply indented lines remain paragraph text, and long
// lines are scanned directly. Heading ids use an ordinal local to the documentation.
export function renderMarkdown(markdown: string): string {
  const lines = markdown.split(/\r\n?|\n/);
  const blocks: string[] = [];
  const paragraph: string[] = [];
  let ordinal = 0;
  const flush = () => {
    if (paragraph.length > 0) blocks.push(`<p>${inline(paragraph.splice(0).join('\n'))}</p>`);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const startFence = fence.exec(line)?.[1];
    const header = heading.exec(line);
    const quoted = quote.exec(line);
    const bullet = list.exec(line);
    const headers = tableHeaders(line, lines[i + 1] ?? '');
    if (line.trim() === '') {
      flush();
    } else if (startFence !== undefined) {
      flush();
      const code: string[] = [];
      const closes = new RegExp(`^ {0,3}${startFence[0]}{${startFence.length},}[ \\t]*$`);
      while (++i < lines.length && !closes.test(lines[i] ?? '')) code.push(lines[i] ?? '');
      blocks.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
    } else if (header !== null) {
      flush();
      const level = Math.min(6, (header[1]?.length ?? 1) + 1);
      blocks.push(`<h${level} id="seed-doc-${++ordinal}">${inline(header[2] ?? '')}</h${level}>`);
    } else if (rule.test(line)) {
      flush();
      blocks.push('<hr>');
    } else if (quoted !== null) {
      flush();
      const body = [quoted[1] ?? ''];
      for (let next = quote.exec(lines[i + 1] ?? ''); next !== null; next = quote.exec(lines[i + 1] ?? '')) {
        body.push(next[1] ?? '');
        i++;
      }
      blocks.push(`<blockquote><p>${inline(body.join('\n'))}</p></blockquote>`);
    } else if (bullet !== null) {
      flush();
      const ordered = /^\d/.test(bullet[1] ?? '');
      const type = ordered ? 'ol' : 'ul';
      const items = [`<li>${inline(bullet[2] ?? '')}</li>`];
      for (let next = list.exec(lines[i + 1] ?? ''); next !== null && /^\d/.test(next[1] ?? '') === ordered; next = list.exec(lines[i + 1] ?? '')) {
        items.push(`<li>${inline(next[2] ?? '')}</li>`);
        i++;
      }
      blocks.push(`<${type}>${items.join('')}</${type}>`);
    } else if (headers !== null) {
      flush();
      const labels = headers.map((x) => `<th scope="col">${inline(x)}</th>`).join('');
      const table = [`<div class="table-scroll"><table><thead><tr>${labels}</tr></thead><tbody>`];
      i++;
      while (lines[i + 1]?.includes('|')) {
        const row = cells(lines[i + 1] ?? '');
        if (row.length !== headers.length) break;
        i++;
        table.push(`<tr>${row.map((value) => `<td>${inline(value)}</td>`).join('')}</tr>`);
      }
      table.push('</tbody></table></div>');
      blocks.push(table.join(''));
    } else {
      paragraph.push(line);
    }
  }
  flush();
  return blocks.join('\n');
}
