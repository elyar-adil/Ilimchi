import { useEffect, useRef, useState } from 'preact/hooks';
import { tr } from '../core/i18n';
import { latexMathHtml, markdownToNoteHtml, noteHtmlToMarkdown, sanitizeNoteHtml } from '../core/paper-note';
import { Icon } from './icons';

interface Props {
  title: string;
  initialHtml: string;
  onSave: (html: string) => Promise<unknown>;
  onClose: () => void;
  onScreenshot: () => void;
}

type SaveState = 'saved' | 'saving' | 'error';

/** Full-page WYSIWYG notebook attached to the current paper. */
export function PaperNotes({ title, initialHtml, onSave, onClose, onScreenshot }: Props) {
  const editorRef = useRef<HTMLDivElement>(null);
  const markdownRef = useRef<HTMLTextAreaElement>(null);
  const saveTimer = useRef<number | null>(null);
  const savedHtml = useRef(sanitizeNoteHtml(initialHtml));
  const selectionRange = useRef<Range | null>(null);
  const editingMath = useRef<HTMLElement | null>(null);
  const [sourceMode, setSourceMode] = useState(false);
  const [markdown, setMarkdown] = useState('');
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [error, setError] = useState('');
  const [formula, setFormula] = useState<{ latex: string; block: boolean } | null>(null);
  const [formulaLatex, setFormulaLatex] = useState('');
  const [formulaBlock, setFormulaBlock] = useState(false);

  useEffect(() => {
    if (editorRef.current) editorRef.current.innerHTML = sanitizeNoteHtml(initialHtml);
    return () => {
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    };
  }, []);

  const currentHtml = () => sourceMode
    ? markdownToNoteHtml(markdownRef.current?.value ?? markdown)
    : sanitizeNoteHtml(editorRef.current?.innerHTML ?? '');

  const persist = async (raw: string): Promise<boolean> => {
    const html = sanitizeNoteHtml(raw);
    if (html === savedHtml.current) {
      setSaveState('saved');
      return true;
    }
    try {
      setSaveState('saving');
      setError('');
      await onSave(html);
      savedHtml.current = html;
      setSaveState('saved');
      return true;
    } catch (e) {
      setSaveState('error');
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  };

  const scheduleSave = (html = currentHtml()) => {
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    setSaveState('saving');
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      void persist(html);
    }, 650);
  };

  const flush = async (): Promise<boolean> => {
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    return persist(currentHtml());
  };

  const saveSelection = () => {
    const selection = window.getSelection();
    if (selection && selection.rangeCount && editorRef.current?.contains(selection.anchorNode)) {
      selectionRange.current = selection.getRangeAt(0).cloneRange();
    }
  };

  const restoreSelection = () => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();
    const selection = window.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    if (selectionRange.current) {
      try {
        selection.addRange(selectionRange.current);
        return;
      } catch {
        selectionRange.current = null;
      }
    }
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.addRange(range);
  };

  const insertHtml = (html: string) => {
    const editor = editorRef.current;
    if (!editor) return;
    restoreSelection();
    const safe = sanitizeNoteHtml(html);
    if (document.queryCommandSupported?.('insertHTML')) {
      document.execCommand('insertHTML', false, safe);
    } else {
      const selection = window.getSelection();
      if (selection?.rangeCount) {
        const range = selection.getRangeAt(0);
        range.deleteContents();
        const template = document.createElement('template');
        template.innerHTML = safe;
        const fragment = template.content.cloneNode(true);
        const last = fragment.lastChild;
        range.insertNode(fragment);
        if (last) {
          range.setStartAfter(last);
          range.collapse(true);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } else {
        editor.insertAdjacentHTML('beforeend', safe);
      }
    }
    saveSelection();
    scheduleSave();
  };

  const command = (name: string, value?: string) => {
    editorRef.current?.focus();
    document.execCommand(name, false, value);
    saveSelection();
    scheduleSave();
  };

  const toggleMarkdown = () => {
    if (!sourceMode) {
      saveSelection();
      const html = sanitizeNoteHtml(editorRef.current?.innerHTML ?? '');
      setMarkdown(noteHtmlToMarkdown(html));
      setSourceMode(true);
    } else {
      const html = markdownToNoteHtml(markdownRef.current?.value ?? markdown);
      if (editorRef.current) editorRef.current.innerHTML = html;
      setSourceMode(false);
      scheduleSave(html);
    }
  };

  const openFormula = (existing?: HTMLElement) => {
    saveSelection();
    editingMath.current = existing ?? null;
    const latex = existing?.getAttribute('data-latex') ?? '';
    const block = existing?.classList.contains('note-math-block') ?? false;
    setFormulaLatex(latex);
    setFormulaBlock(block);
    setFormula({ latex, block });
  };

  const commitFormula = () => {
    const latex = formulaLatex.trim();
    if (!latex) {
      setFormula(null);
      return;
    }
    const html = latexMathHtml(latex, formulaBlock);
    if (editingMath.current) {
      const template = document.createElement('template');
      template.innerHTML = sanitizeNoteHtml(html);
      const replacement = template.content.firstChild;
      if (replacement) editingMath.current.replaceWith(replacement);
      editingMath.current = null;
      scheduleSave();
    } else {
      insertHtml(html);
    }
    setFormula(null);
  };

  const onEditorClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target.closest('[data-latex]') : null;
    if (target instanceof HTMLElement) openFormula(target);
  };

  const addImage = async (file: File) => {
    if (!file.type.startsWith('image/')) return;
    if (file.size > 18 * 1024 * 1024) {
      setError(tr('图片太大，请选择小于 18 MB 的图片'));
      setSaveState('error');
      return;
    }
    try {
      let dataUrl: string;
      if (file.type === 'image/gif' && file.size < 1_700_000) {
        dataUrl = await readDataUrl(file);
      } else {
        dataUrl = await compressImage(file);
      }
      if (dataUrl.length > 2_350_000) throw new Error(tr('图片压缩后仍然太大，请换一张图片'));
      const alt = file.name.replace(/\.[^.]+$/, '').slice(0, 120);
      insertHtml('<p><img src="' + dataUrl + '" alt="' + escapeAttribute(alt) + '"></p>');
    } catch (e) {
      setSaveState('error');
      setError(e instanceof Error ? e.message : tr('图片处理失败'));
    }
  };

  const exportMarkdown = () => {
    const text = noteHtmlToMarkdown(currentHtml());
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeFilename(title) + '.md';
    a.click();
    URL.revokeObjectURL(url);
  };

  const importMarkdown = async (file?: File) => {
    if (!file) return;
    const text = await file.text();
    const html = markdownToNoteHtml(text);
    if (editorRef.current) editorRef.current.innerHTML = html;
    if (sourceMode) {
      setMarkdown(text);
      scheduleSave(html);
    } else {
      scheduleSave(html);
    }
  };

  const close = async () => {
    if (await flush()) onClose();
  };

  const startScreenshot = async () => {
    if (await flush()) onScreenshot();
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (formula) setFormula(null);
        else void close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [formula, sourceMode, markdown]);

  return (
    <div class="paper-note-overlay" role="presentation" onClick={() => void close()}>
      <section class="paper-note-window" role="dialog" aria-modal="true" aria-label={tr('论文笔记')} onClick={(e) => e.stopPropagation()}>
        <header class="paper-note-header">
          <div class="paper-note-heading">
            <span class="paper-note-eyebrow">{tr('PAPER NOTES')}</span>
            <h2>{tr('论文笔记')}</h2>
            <p title={title}>{title}</p>
          </div>
          <div class="paper-note-header-actions">
            <span class={'paper-note-save ' + saveState} aria-live="polite">
              {saveState === 'saving' ? tr('正在保存…') : saveState === 'error' ? tr('保存失败') : tr('已保存')}
            </span>
            <button class="icon-btn" onClick={() => void startScreenshot()} title={tr('截取论文区域')} aria-label={tr('截取论文区域')}><Icon name="crop" /></button>
            <button class="icon-btn" onClick={exportMarkdown} title={tr('导出 Markdown')} aria-label={tr('导出 Markdown')}>↓</button>
            <label class="icon-btn paper-note-import" title={tr('导入 Markdown')} aria-label={tr('导入 Markdown')}>
              ↑
              <input type="file" accept=".md,.markdown,text/markdown,text/plain" hidden onChange={(e) => {
                const file = (e.currentTarget as HTMLInputElement).files?.[0];
                void importMarkdown(file);
                (e.currentTarget as HTMLInputElement).value = '';
              }} />
            </label>
            <button class="icon-btn" onClick={() => void close()} title={tr('关闭')} aria-label={tr('关闭')}><Icon name="close" /></button>
          </div>
        </header>

        <div class="paper-note-toolbar" role="toolbar" aria-label={tr('论文笔记格式')}>
          <div class="paper-note-tools">
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => command('bold')} title={tr('粗体')}><strong>B</strong></button>
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => command('italic')} title={tr('斜体')}><em>I</em></button>
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => command('underline')} title={tr('下划线')}><u>U</u></button>
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => command('strikeThrough')} title={tr('删除线')}><s>S</s></button>
            <span class="paper-note-separator" />
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => command('formatBlock', 'h1')} title={tr('一级标题')}>H1</button>
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => command('formatBlock', 'h2')} title={tr('二级标题')}>H2</button>
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => command('formatBlock', 'blockquote')} title={tr('引用')}>❞</button>
            <span class="paper-note-separator" />
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => command('insertUnorderedList')} title={tr('无序列表')}>• List</button>
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => command('insertOrderedList')} title={tr('有序列表')}>1. List</button>
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => command('formatBlock', 'pre')} title={tr('代码块')}>{'{ }'}</button>
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => command('insertHorizontalRule')} title={tr('分割线')}>―</button>
            <span class="paper-note-separator" />
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => {
              const href = window.prompt(tr('输入链接地址'));
              if (href) {
                try {
                  const url = new URL(href, window.location.href);
                  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) throw new Error('unsafe');
                  command('createLink', url.href);
                } catch {
                  setError(tr('链接地址无效'));
                  setSaveState('error');
                }
              }
            }} title={tr('插入链接')}>↗</button>
            <label class="paper-note-tool-file" title={tr('插入图片')} onMouseDown={saveSelection}>
              <span>▧</span>
              <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => {
                const input = e.currentTarget as HTMLInputElement;
                const file = input.files?.[0];
                if (file) void addImage(file);
                input.value = '';
              }} />
            </label>
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => openFormula()} title={tr('插入公式')}>ƒx</button>
          </div>
          <div class="paper-note-toolbar-end">
            <button type="button" class={sourceMode ? 'active' : ''} onClick={toggleMarkdown}>{sourceMode ? tr('可视化编辑') : tr('Markdown')}</button>
          </div>
        </div>

        {error && <div class="paper-note-error" role="status">{error}<button onClick={() => setError('')}>{tr('忽略')}</button></div>}

        <div class="paper-note-content">
          <div
            ref={editorRef}
            class="paper-note-editor"
            contentEditable={!sourceMode}
            data-placeholder={tr('记录论文思路、方法、实验结果和疑问…')}
            role="textbox"
            aria-multiline="true"
            spellcheck={true}
            style={{ display: sourceMode ? 'none' : 'block' }}
            onInput={() => scheduleSave()}
            onMouseUp={saveSelection}
            onKeyUp={saveSelection}
            onClick={onEditorClick}
            onPaste={(event) => {
              const e = event as unknown as ClipboardEvent;
              const image = Array.from(e.clipboardData?.files ?? []).find((file) => file.type.startsWith('image/'));
              const html = e.clipboardData?.getData('text/html');
              const text = e.clipboardData?.getData('text/plain');
              if (image) { e.preventDefault(); void addImage(image); }
              else if (html) { e.preventDefault(); insertHtml(sanitizeNoteHtml(html)); }
              else if (text) { e.preventDefault(); editorRef.current?.focus(); document.execCommand('insertText', false, text); scheduleSave(); }
            }}
            onBlur={() => saveSelection()}
          />
          <textarea
            ref={markdownRef}
            class="paper-note-markdown"
            value={markdown}
            spellcheck={false}
            aria-label={tr('Markdown 源码')}
            style={{ display: sourceMode ? 'block' : 'none' }}
            onInput={(e) => {
              const value = (e.currentTarget as HTMLTextAreaElement).value;
              setMarkdown(value);
              scheduleSave(markdownToNoteHtml(value));
            }}
          />
        </div>
        <footer class="paper-note-footer">
          <span>{tr('支持 Markdown、LaTeX、图片、标题、列表、引用和代码块')}</span>
          <span>{tr('自动保存到本机，并同步到 GitHub')}</span>
        </footer>

        {formula && (
          <div class="paper-note-dialog-backdrop" onClick={() => setFormula(null)}>
            <div class="paper-note-formula-dialog" role="dialog" aria-modal="true" aria-label={tr('公式')} onClick={(e) => e.stopPropagation()}>
              <div class="paper-note-formula-head">
                <strong>{tr('LaTeX 公式')}</strong>
                <button class="icon-btn tiny" onClick={() => setFormula(null)}><Icon name="close" size={12} /></button>
              </div>
              <textarea
                autoFocus
                rows={3}
                value={formulaLatex}
                placeholder={tr('例如：\\frac{1}{N}\\sum_{i=1}^{N} x_i')}
                onInput={(e) => setFormulaLatex((e.currentTarget as HTMLTextAreaElement).value)}
              />
              <label class="paper-note-display-toggle">
                <input type="checkbox" checked={formulaBlock} onChange={(e) => setFormulaBlock((e.currentTarget as HTMLInputElement).checked)} />
                {tr('独立成行')}
              </label>
              <div class="paper-note-math-preview" dangerouslySetInnerHTML={{ __html: latexMathHtml(formulaLatex || 'E = mc^2', formulaBlock) }} />
              <div class="paper-note-formula-actions">
                <button class="ghost" onClick={() => setFormula(null)}>{tr('取消')}</button>
                <button onClick={commitFormula}>{tr('插入公式')}</button>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function safeFilename(value: string): string {
  return (value || 'paper-notes').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 100) || 'paper-notes';
}

function readDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error(tr('读取图片失败')));
    reader.onerror = () => reject(new Error(tr('读取图片失败')));
    reader.readAsDataURL(file);
  });
}

async function compressImage(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    const loaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error(tr('无法打开这张图片')));
    });
    image.src = objectUrl;
    await loaded;
    const scale = Math.min(1, 1800 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error(tr('图片处理失败'));
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error(tr('图片处理失败'))), 'image/webp', 0.82);
    });
    return await readDataUrl(blob);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
