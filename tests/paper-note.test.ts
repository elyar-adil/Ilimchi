// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { latexMathHtml, latexToMathML, markdownToNoteHtml, noteHtmlToMarkdown, sanitizeNoteHtml } from '../src/core/paper-note';

describe('paper note formatting', () => {
  it('imports headings, lists, emphasis, quotes and inline code as rich HTML', () => {
    const tick = String.fromCharCode(96);
    const markdown = '# Method\n\nA **careful** and *reproducible* experiment.\n\n- first\n- second\n\n1. measure\n2. compare\n\n> Key observation\n\n' + tick + 'loss.backward()' + tick;
    const html = markdownToNoteHtml(markdown);
    expect(html).toContain('<h1>Method</h1>');
    expect(html).toContain('<strong>careful</strong>');
    expect(html).toContain('<em>reproducible</em>');
    expect(html).toContain('<ul>');
    expect(html).toContain('<ol>');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('<code>loss.backward()</code>');
  });

  it('renders common LaTeX constructs to native MathML', () => {
    const math = latexToMathML("\\frac{1}{N}\\sum_{i=1}^{N} x_i^2", true);
    expect(math).toContain('<math');
    expect(math).toContain('<mfrac>');
    expect(math).toContain('<munderover>');
    expect(math).toContain('<msubsup>');
    expect(latexToMathML('x^2')).toContain('<msup>');
    expect(latexMathHtml('E=mc^2')).toContain('data-latex="E=mc^2"');
  });

  it('round-trips Markdown structures and LaTeX source', () => {
    const source = '# Results\n\n- one\n- two\n\n$$\nE = mc^2\n$$';
    const html = markdownToNoteHtml(source);
    const exported = noteHtmlToMarkdown(html);
    expect(exported).toContain('# Results');
    expect(exported).toContain('- one');
    expect(exported).toContain('- two');
    expect(exported).toContain('E = mc^2');
  });

  it('removes executable markup, unsafe URLs and non-data image sources', () => {
    const html = sanitizeNoteHtml(
      '<p onclick="alert(1)">safe<script>alert(2)</script></p>' +
      '<img src="https://attacker.invalid/pixel" onerror="alert(3)">' +
      '<a href="javascript:alert(4)">bad link</a>',
    );
    expect(html).toContain('<p>safe</p>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('attacker.invalid');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('onerror');
  });

  it('keeps trusted arXiv figure URLs but rejects other remote hosts', () => {
    const trusted = sanitizeNoteHtml('<p><img src="https://arxiv.org/html/2401.12345/x1.png" alt="figure"></p>');
    const untrusted = sanitizeNoteHtml('<p><img src="https://example.com/figure.png" alt="figure"></p>');
    expect(trusted).toContain('https://arxiv.org/html/2401.12345/x1.png');
    expect(untrusted).not.toContain('example.com');
  });

  it('imports trusted arXiv image links from Markdown', () => {
    const html = markdownToNoteHtml('![plot](https://arxiv.org/html/2401.12345/x1.png)');
    expect(html).toContain('https://arxiv.org/html/2401.12345/x1.png');
  });

  it('keeps a bounded embedded image data URL', () => {
    const html = sanitizeNoteHtml('<p><img src="data:image/png;base64,aGVsbG8=" alt="figure"></p>');
    expect(html).toContain('data:image/png;base64,aGVsbG8=');
    expect(html).toContain('alt="figure"');
  });
  it('keeps the exact FlashRender paper figure host and path but rejects untrusted images', () => {
    const trusted = sanitizeNoteHtml('<p><img src="https://paper-assets.alphaxiv.org/figures-normalized/figures/2609.03563v1/overview_FlashRender.png" alt="architecture"></p>');
    const untrustedHost = sanitizeNoteHtml('<p><img src="https://example.com/figures-normalized/figures/2609.03563v1/overview.png" alt="bad"></p>');
    const untrustedPath = sanitizeNoteHtml('<p><img src="https://paper-assets.alphaxiv.org/other/overview.png" alt="bad"></p>');
    expect(trusted).toContain('https://paper-assets.alphaxiv.org/figures-normalized/figures/2609.03563v1/overview_FlashRender.png');
    expect(untrustedHost).not.toContain('example.com');
    expect(untrustedPath).not.toContain('overview.png');
  });

  it('re-renders legacy formulas through KaTeX MathML when notes are loaded', () => {
    const html = sanitizeNoteHtml('<div class="note-math-block" data-latex="\\frac{1}{2}\\sum_{i=1}^{N} x_i^2">old output</div>');
    expect(html).toContain('<mfrac>');
    expect(html).toContain('<math');
    expect(html).toContain('<munderover>');
    expect(html).toContain('<msubsup>');
    expect(html).not.toContain('old output');
  });

});
