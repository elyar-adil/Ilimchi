/**
 * Rich paper notes are stored as sanitized HTML. The editor exposes Markdown
 * source mode and import/export; LaTeX is rendered with native MathML.
 */
const SAFE_TAGS = new Set([
  'P', 'BR', 'H1', 'H2', 'H3', 'H4', 'BLOCKQUOTE', 'UL', 'OL', 'LI',
  'STRONG', 'B', 'EM', 'I', 'U', 'S', 'STRIKE', 'CODE', 'PRE', 'A',
  'IMG', 'HR', 'SPAN', 'DIV', 'SUP', 'SUB', 'TABLE', 'THEAD', 'TBODY',
  'TR', 'TH', 'TD', 'MATH', 'MROW', 'MI', 'MN', 'MO', 'MFRAC', 'MSQRT',
  'MSUP', 'MSUB', 'MSUBSUP', 'MTEXT', 'MUNDER', 'MOVER', 'MUNDEROVER',
  'MSTYLE', 'MSPACE', 'MFENCED', 'MPADDED',
]);
const DROP_CONTENT = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG', 'VIDEO', 'AUDIO']);
const MATH_ATTRS = new Set([
  'xmlns', 'display', 'mathvariant', 'stretchy', 'fence', 'separator', 'accent',
  'accentunder', 'width', 'height', 'depth', 'linethickness', 'notation',
  'columnalign', 'rowalign', 'rowspan', 'columnspan', 'lspace', 'rspace',
  'voffset', 'displaystyle',
]);
const MAX_IMAGE_CHARS = 2_400_000;
const TICK = String.fromCharCode(96);
const FENCE = TICK.repeat(3);

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeHref(value: string): string | null {
  try {
    const url = new URL(value, typeof location === 'undefined' ? 'https://ilimchi.invalid' : location.href);
    return ['https:', 'http:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/** Remove executable markup and keep only editor-owned formatting and data. */
export function sanitizeNoteHtml(source: string): string {
  if (typeof document === 'undefined') return '';
  const template = document.createElement('template');
  template.innerHTML = source;
  const clean = (parent: Node) => {
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as HTMLElement;
      const tag = el.tagName;
      if (DROP_CONTENT.has(tag)) {
        el.remove();
        continue;
      }
      if (!SAFE_TAGS.has(tag)) {
        const children = Array.from(el.childNodes);
        el.replaceWith(...children);
        for (const child of children) {
          if (child.nodeType === Node.ELEMENT_NODE) clean(child);
        }
        continue;
      }
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const isMath = tag === 'MATH' || tag.startsWith('M');
        const allowed = name === 'alt' || name === 'title' ||
          (name === 'href' && tag === 'A') ||
          (name === 'src' && tag === 'IMG') ||
          (name === 'colspan' && (tag === 'TD' || tag === 'TH')) ||
          (name === 'rowspan' && (tag === 'TD' || tag === 'TH')) ||
          (name === 'data-latex' && (tag === 'SPAN' || tag === 'DIV')) ||
          (name === 'class' && (tag === 'SPAN' || tag === 'DIV') && ['note-math', 'note-math-block'].includes(attr.value)) ||
          (isMath && MATH_ATTRS.has(name));
        if (!allowed) el.removeAttribute(attr.name);
      }
      if (tag === 'A') {
        const href = el.getAttribute('href');
        const safe = href ? safeHref(href) : null;
        if (safe) {
          el.setAttribute('href', safe);
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        } else {
          el.removeAttribute('href');
          el.removeAttribute('target');
          el.removeAttribute('rel');
        }
      }
      if (tag === 'IMG') {
        const src = el.getAttribute('src') ?? '';
        const embedded = /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i.test(src) && src.length <= MAX_IMAGE_CHARS;
        let trustedRemoteImage = '';
        try {
          const url = new URL(src, typeof location === 'undefined' ? 'https://ilimchi.invalid' : location.href);
          const trustedArxiv = url.hostname === 'arxiv.org';
          const trustedProjectFigure = url.hostname === 'byeongjun-park.github.io' &&
            url.pathname.startsWith('/FlashRender/files/');
          if (url.protocol === 'https:' && (trustedArxiv || trustedProjectFigure)) {
            trustedRemoteImage = url.href;
          }
        } catch {
          /* invalid image URL */
        }
        if (!embedded && !trustedRemoteImage) {
          el.remove();
          continue;
        }
        if (trustedRemoteImage) el.setAttribute('src', trustedRemoteImage);
      }
      if ((tag === 'SPAN' || tag === 'DIV') && el.hasAttribute('data-latex')) {
        const latex = (el.getAttribute('data-latex') ?? '').slice(0, 2000);
        el.setAttribute('data-latex', latex);
        el.setAttribute('contenteditable', 'false');
        el.className = tag === 'DIV' ? 'note-math-block' : 'note-math';
      }
      clean(el);
    }
  };
  clean(template.content);
  return template.innerHTML.trim();
}

const GREEK: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ', rho: 'ρ',
  sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'ϕ', varphi: 'φ', chi: 'χ',
  psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ',
  Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
};
const OPERATORS: Record<string, string> = {
  times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', le: '≤', leq: '≤',
  ge: '≥', geq: '≥', neq: '≠', ne: '≠', approx: '≈', equiv: '≡',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', superset: '⊃',
  infinity: '∞', partial: '∂', nabla: '∇', forall: '∀', exists: '∃',
  rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐',
  mapsto: '↦', sum: '∑', prod: '∏', int: '∫', oint: '∮',
  ldots: '…', cdots: '⋯', ell: 'ℓ', infty: '∞', angle: '∠',
  land: '∧', lor: '∨', neg: '¬', perp: '⊥', parallel: '∥',
};

function readMathText(tokens: string[], state: { i: number }): string {
  const token = tokens[state.i++];
  if (token !== '{') return token ?? '';
  const out: string[] = [];
  let depth = 1;
  while (state.i < tokens.length && depth > 0) {
    const next = tokens[state.i++];
    if (next === '{') depth++;
    else if (next === '}') depth--;
    else if (depth > 0) out.push(next);
  }
  return out.join('');
}

function mathAtom(tokens: string[], state: { i: number }): string {
  const token = tokens[state.i++];
  if (token === undefined) return '<mi></mi>';
  if (token === '{') {
    const inner = mathSequence(tokens, state, true);
    if (tokens[state.i] === '}') state.i++;
    return '<mrow>' + inner + '</mrow>';
  }
  if (token.startsWith('\\')) {
    const command = token.slice(1);
    if (command === 'frac' || command === 'dfrac' || command === 'tfrac') {
      return '<mfrac>' + mathAtom(tokens, state) + mathAtom(tokens, state) + '</mfrac>';
    }
    if (command === 'sqrt') return '<msqrt>' + mathAtom(tokens, state) + '</msqrt>';
    if (command === 'text' || command === 'operatorname') return '<mtext>' + escapeHtml(readMathText(tokens, state)) + '</mtext>';
    if (command === 'left' || command === 'right' || command === 'displaystyle' || command === 'textstyle' || command === 'limits' || command === 'nolimits') return '';
    if (GREEK[command]) return '<mi>' + GREEK[command] + '</mi>';
    if (OPERATORS[command]) return '<mo>' + OPERATORS[command] + '</mo>';
    if (command === 'overline' || command === 'bar') return '<mover>' + mathAtom(tokens, state) + '<mo>¯</mo></mover>';
    if (command === 'underline') return '<munder>' + mathAtom(tokens, state) + '<mo>_</mo></munder>';
    if (command === 'mathbf' || command === 'boldsymbol' || command === 'mathrm' || command === 'mathit' || command === 'mathcal') {
      const inner = mathAtom(tokens, state);
      const variant = command === 'mathbf' || command === 'boldsymbol' ? 'bold' : command === 'mathcal' ? 'script' : command === 'mathrm' ? 'normal' : 'italic';
      return inner.replace(/<(mi|mn)(>)/g, '<$1 mathvariant="' + variant + '"$2');
    }
    if (command === ',') return '<mspace width="0.2em"/>';
    if (command === ';') return '<mspace width="0.35em"/>';
    if (command === '!') return '<mspace width="-0.15em"/>';
    return '<mi>' + escapeHtml(command) + '</mi>';
  }
  if (/^\d+(?:\.\d+)?$/.test(token)) return '<mn>' + token + '</mn>';
  if (/^[a-zA-Z]+$/.test(token)) return '<mi>' + token + '</mi>';
  if (/^\s+$/.test(token)) return '<mspace width="0.25em"/>';
  return '<mo>' + escapeHtml(token) + '</mo>';
}

function mathSequence(tokens: string[], state: { i: number }, grouped = false): string {
  const nodes: string[] = [];
  while (state.i < tokens.length) {
    if (tokens[state.i] === '}' && grouped) break;
    if (tokens[state.i] === '}' && !grouped) { state.i++; continue; }
    if (/^\s+$/.test(tokens[state.i])) { state.i++; continue; }
    let base = mathAtom(tokens, state);
    let sub = '';
    let sup = '';
    while (tokens[state.i] === '_' || tokens[state.i] === '^') {
      const marker = tokens[state.i++];
      const part = mathAtom(tokens, state);
      if (marker === '_') sub = part;
      else sup = part;
    }
    if (sub && sup) base = '<msubsup>' + base + sub + sup + '</msubsup>';
    else if (sub) base = '<msub>' + base + sub + '</msub>';
    else if (sup) base = '<msup>' + base + sup + '</msup>';
    nodes.push(base);
  }
  return nodes.join('');
}

/** Convert common research notation to browser-native MathML. */
export function latexToMathML(latex: string, display = false): string {
  const tokens = latex.match(/\\[a-zA-Z]+|\\.|[{}_^]|[0-9]+(?:\.[0-9]+)?|[a-zA-Z]+|\s+|./gs) ?? [];
  const state = { i: 0 };
  return '<math xmlns="http://www.w3.org/1998/Math/MathML"' + (display ? ' display="block"' : '') + '><mrow>' +
    mathSequence(tokens, state) + '</mrow></math>';
}

export function latexMathHtml(latex: string, block = false): string {
  const tag = block ? 'div' : 'span';
  const cls = block ? 'note-math-block' : 'note-math';
  const clipped = latex.slice(0, 2000);
  return '<' + tag + ' class="' + cls + '" data-latex="' + escapeHtml(clipped) + '" contenteditable="false">' +
    latexToMathML(clipped, block) + '</' + tag + '>';
}

function inlineMarkdown(input: string): string {
  const held: string[] = [];
  const hold = (html: string) => {
    const key = '\u0000' + held.length + '\u0000';
    held.push(html);
    return key;
  };
  let text = input;
  const codePattern = new RegExp(TICK + '([^' + TICK + ']+)' + TICK, 'g');
  text = text.replace(codePattern, (_m, code: string) => hold('<code>' + escapeHtml(code) + '</code>'));
  text = text.replace(/\\\((.+?)\\\)/g, (_m, latex: string) => hold(latexMathHtml(latex)));
  text = text.replace(/(^|[^$])\$(?!\$)(.+?)\$(?!\$)/g, (_m, before: string, latex: string) => before + hold(latexMathHtml(latex)));
  text = text.replace(/!\[([^\]]*)\]\(((?:data:image\/[^)]+|https:\/\/(?:arxiv\.org\/|byeongjun-park\.github\.io\/FlashRender\/files\/)[^)\s]+))\)/g, (_m, alt: string, src: string) => hold('<img alt="' + escapeHtml(alt) + '" src="' + escapeHtml(src) + '">'));
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|mailto:[^)\s]+)\)/g, (_m, label: string, href: string) => hold('<a href="' + escapeHtml(href) + '">' + escapeHtml(label) + '</a>'));
  text = escapeHtml(text);
  text = text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/__(.+?)__/g, '<strong>$1</strong>');
  text = text.replace(/~~(.+?)~~/g, '<s>$1</s>');
  text = text.replace(/\*(.+?)\*/g, '<em>$1</em>').replace(/_(.+?)_/g, '<em>$1</em>');
  return text.replace(/\u0000(\d+)\u0000/g, (_m, index: string) => held[Number(index)] ?? '');
}

/** Markdown importer for headings, emphasis, lists, quotes, code and math. */
export function markdownToNoteHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (line.trim().startsWith(FENCE)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(FENCE)) code.push(lines[i++]);
      if (i < lines.length) i++;
      out.push('<pre><code>' + escapeHtml(code.join('\n')) + '</code></pre>');
      continue;
    }
    if (line.trim() === '$$') {
      const formula: string[] = [];
      i++;
      while (i < lines.length && lines[i].trim() !== '$$') formula.push(lines[i++]);
      if (i < lines.length) i++;
      out.push(latexMathHtml(formula.join('\n'), true));
      continue;
    }
    const display = line.trim().match(/^\$\$(.+)\$\$$/);
    if (display) { out.push(latexMathHtml(display[1], true)); i++; continue; }
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) { const n = heading[1].length; out.push('<h' + n + '>' + inlineMarkdown(heading[2]) + '</h' + n + '>'); i++; continue; }
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push('<blockquote><p>' + quote.map(inlineMarkdown).join('<br>') + '</p></blockquote>');
      continue;
    }
    const listMatch = line.match(/^\s*([-+*]|\d+[.)])\s+(.+)$/);
    if (listMatch) {
      const ordered = /^\d/.test(listMatch[1]);
      const items: string[] = [];
      while (i < lines.length) {
        const item = lines[i].match(/^\s*([-+*]|\d+[.)])\s+(.+)$/);
        if (!item || /^\d/.test(item[1]) !== ordered) break;
        items.push('<li>' + inlineMarkdown(item[2]) + '</li>');
        i++;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push('<' + tag + '>' + items.join('') + '</' + tag + '>');
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^#{1,4}\s/.test(lines[i]) && !lines[i].trim().startsWith(FENCE) && lines[i].trim() !== '$$' && !/^\s*(?:[-+*]|\d+[.)])\s+/.test(lines[i]) && !/^\s*>/.test(lines[i]) && !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i])) {
      para.push(lines[i++]);
    }
    out.push('<p>' + inlineMarkdown(para.join('<br>')) + '</p>');
  }
  return sanitizeNoteHtml(out.join(''));
}

/** Export sanitized editor HTML as readable Markdown source. */
export function noteHtmlToMarkdown(source: string): string {
  if (typeof document === 'undefined') return '';
  const box = document.createElement('div');
  box.innerHTML = sanitizeNoteHtml(source);
  const render = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const el = node as HTMLElement;
    const latex = el.getAttribute('data-latex');
    if (latex !== null) return el.classList.contains('note-math-block') ? '\n$$\n' + latex + '\n$$\n' : '\\(' + latex + '\\)';
    const children = () => Array.from(el.childNodes).map(render).join('');
    switch (el.tagName) {
      case 'H1': return '# ' + children() + '\n\n';
      case 'H2': return '## ' + children() + '\n\n';
      case 'H3': return '### ' + children() + '\n\n';
      case 'H4': return '#### ' + children() + '\n\n';
      case 'P': return children() + '\n\n';
      case 'BR': return '\n';
      case 'STRONG': case 'B': return '**' + children() + '**';
      case 'EM': case 'I': return '*' + children() + '*';
      case 'S': case 'STRIKE': return '~~' + children() + '~~';
      case 'U': return '<u>' + children() + '</u>';
      case 'CODE': return TICK + children() + TICK;
      case 'PRE': return '\n' + FENCE + '\n' + children() + '\n' + FENCE + '\n\n';
      case 'BLOCKQUOTE': return children().trim().split('\n').map((s) => '> ' + s).join('\n') + '\n\n';
      case 'UL': return Array.from(el.children).map((child) => '- ' + render(child).trim()).join('\n') + '\n\n';
      case 'OL': return Array.from(el.children).map((child, index) => String(index + 1) + '. ' + render(child).trim()).join('\n') + '\n\n';
      case 'LI': return children();
      case 'HR': return '\n---\n\n';
      case 'IMG': return '![' + (el.getAttribute('alt') ?? '') + '](' + (el.getAttribute('src') ?? '') + ')';
      case 'A': return '[' + children() + '](' + (el.getAttribute('href') ?? '') + ')';
      case 'DIV': case 'SPAN': return children() + (el.classList.contains('note-math-block') ? '\n\n' : '');
      default: return children();
    }
  };
  return Array.from(box.childNodes).map(render).join('').replace(/\n{3,}/g, '\n\n').trim();
}
