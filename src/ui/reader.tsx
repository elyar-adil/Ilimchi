import { tr } from '../core/i18n';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { arxivRef, normalizeVersion, parseArxivId, withVersion } from '../core/ids';
import { fetchArxivMeta, isNewerVersion } from '../core/arxivmeta';
import {
  addAnnotation, addShape, liveAnnotations, liveShapes, newId, removeAnnotation, removeShape,
  setField, setProgress, updateAnnotation, updateShape, displayTitle, setPaperNote,
} from '../core/model';
import { contextOf, locateQuote } from '../core/anchor';
import { loadPdf, importLocalPdf, PdfLoadError } from '../core/pdfsource';
import { cacheKey } from '../core/pdfcache';
import { idb, pdfCache } from '../core/services';
import { AI_CHANGED_EVENT, getAiConfig, hasAiKey, loadAiKey, resolveTargetLang } from '../core/ai';
import { clearPaperTranslation, loadPageTranslation, translatePaper, type TransBlock } from '../core/translate';
import { getPrefs, setPrefs, subscribePrefs } from '../core/prefs';
import { guessMeta, type TextItem } from '../core/titleguess';
import type { PaperStore } from '../core/store';
import type { Annotation, AnnotationDecoration, HighlightColor, InkColor, InkShape, PaperDoc, Rect, Shape, TextShape } from '../core/types';
import { HIGHLIGHT_COLORS, MARKER_COLORS, PEN_COLORS } from '../core/types';
import { openPdf, type PDFDoc } from '../pdf/engine';
import { geometricOffsetAtPoint, rawText, readableSlice, rectsForOffsets, selectionToPending, anchorsForRects, type PendingSelection } from '../pdf/text';
import { useStoreRerender } from './nav';
import { restoreSnapshot, snapshotOf, type Snapshot } from '../core/undo';
import { sourceLabel } from './shared';
import { EditableText, TagEditor } from './fields';
import { TEXT_SIDE_PX, type HlPatch } from './pdfpage';
import { PdfPage, type DraftText } from './pdfpage';
import { TopBar, FloatingTools, type TabItem, type Tool } from './toolbar';
import { Reflow, type ReflowSelection } from './reflow';
import { HtmlReflow } from './htmlreflow';
import { ArxivHtmlBlocked, arxivIdOf, loadArxivHtml, type ArxivHtml } from '../core/arxivhtml';
import type { TransMarkSpan } from './translayer';
import { pageLayout } from '../pdf/layoutcache';
import { rangesInBlock, transByBlock } from '../core/reflowmap';
import { aiAlign, alignCacheKey, heuristicAlign, loadAligned, saveAligned, type AlignReq, type Span } from '../core/hlalign';
import { Icon } from './icons';
import { PaperNotes } from './paper-notes';
import { sanitizeNoteHtml } from '../core/paper-note';
import { askConfirm } from './confirm';
import 'pdfjs-dist/web/pdf_viewer.css';

const GAP = 16;

/** Capture a rendered PDF crop as a small, self-contained note image. */
function canvasNoteImage(
  source: HTMLCanvasElement,
  crop?: { x: number; y: number; w: number; h: number },
): string | null {
  const sx = Math.max(0, Math.floor(crop?.x ?? 0));
  const sy = Math.max(0, Math.floor(crop?.y ?? 0));
  const sw = Math.min(source.width - sx, Math.ceil(crop?.w ?? source.width));
  const sh = Math.min(source.height - sy, Math.ceil(crop?.h ?? source.height));
  if (sw < 8 || sh < 8) return null;

  try {
    // Skip white margins / blank fallback crops so right-clicking empty paper does not add a blank image.
    const probe = document.createElement('canvas');
    probe.width = Math.min(96, sw);
    probe.height = Math.min(96, sh);
    const probeCtx = probe.getContext('2d', { willReadFrequently: true });
    if (!probeCtx) return null;
    probeCtx.drawImage(source, sx, sy, sw, sh, 0, 0, probe.width, probe.height);
    const pixels = probeCtx.getImageData(0, 0, probe.width, probe.height).data;
    let ink = 0;
    for (let i = 0; i < pixels.length; i += 16) {
      if (pixels[i] < 235 || pixels[i + 1] < 235 || pixels[i + 2] < 235) ink++;
    }
    if (ink < (pixels.length / 16) * 0.004) return null;

    for (let attempt = 0; attempt < 4; attempt++) {
      const scale = Math.min(1, 1600 / Math.max(sw, sh)) * Math.pow(0.78, attempt);
      const output = document.createElement('canvas');
      output.width = Math.max(1, Math.round(sw * scale));
      output.height = Math.max(1, Math.round(sh * scale));
      const ctx = output.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(source, sx, sy, sw, sh, 0, 0, output.width, output.height);
      const data = output.toDataURL('image/webp', Math.max(0.62, 0.82 - attempt * 0.06));
      if (data.length <= 2_350_000) return data;
    }
  } catch {
    return null;
  }
  return null;
}

function escapeNoteText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}


const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

/** 切换标签页时保留每篇论文各自的视图状态（缩放、侧栏、工具）。 */
type ViewState = { zoom: number; showSide: boolean; showPaperNotes: boolean; tool: Tool };
const viewStates = new Map<string, ViewState>();
const defaultView = (): ViewState => ({ zoom: 1, showSide: false, showPaperNotes: false, tool: 'select' });

interface Loaded {
  pdf: PDFDoc;
  fp: string;
  sizes: { w: number; h: number }[];
  via: string;
}

type LoadState =
  | { kind: 'loading'; done?: number; total?: number }
  | { kind: 'ready'; loaded: Loaded }
  | { kind: 'error'; message: string; code?: string };

interface TouchTextSelection {
  page: number;
  layer: HTMLElement;
  pageEl: HTMLElement;
  start: number;
  end: number;
  rects: Rect[];
}

interface TouchPointerCandidate {
  pointerId: number;
  startX: number;
  startY: number;
  layer: HTMLElement;
  pageEl: HTMLElement;
  page: number;
  mode: 'pending' | 'selecting' | 'adjusting';
  start: number;
  end: number;
  edge?: 'start' | 'end';
  timer?: number;
  handleEl?: HTMLElement;
  grabX?: number;
  grabY?: number;
  wordStart?: number;
  wordEnd?: number;
}

/** Long-press selects a word without invoking the browser's native text selection UI. */
function wordRangeAt(text: string, offset: number): { start: number; end: number } {
  if (!text.length) return { start: 0, end: 0 };
  const at = Math.max(0, Math.min(text.length - 1, offset));
  const char = text[at];
  // CJK scripts are not space-delimited; select a single character as a predictable starting point.
  if (/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/.test(char)) {
    return { start: at, end: at + 1 };
  }
  const word = /[\p{L}\p{N}_]/u;
  if (!word.test(char)) return { start: at, end: at + 1 };
  let start = at;
  let end = at + 1;
  while (start > 0 && word.test(text[start - 1])) start--;
  while (end < text.length && word.test(text[end])) end++;
  return { start, end };
}

function makeTouchSelection(layer: HTMLElement, pageEl: HTMLElement, page: number, a: number, b: number): TouchTextSelection | null {
  const length = rawText(layer).length;
  const start = Math.max(0, Math.min(length, Math.min(a, b)));
  const end = Math.max(0, Math.min(length, Math.max(a, b)));
  if (end <= start) return null;
  const rects = rectsForOffsets(layer, pageEl, start, end);
  return rects.length ? { page, layer, pageEl, start, end, rects } : null;
}

/**
 * 选区工具条的纵向位置：默认贴在选区首行上方；
 * 上方放不下（会被顶栏遮住）时改放到选区末行下方，而不是压在选区上或跑到页面顶部。
 */
function selectionBarTop(top: number, bottom: number): number {
  // 选区已整块滚出视口时（top 很负），钳到可见范围，避免工具条飞到屏幕顶端被裁掉
  if (bottom < 56) return 56;
  if (top > window.innerHeight - 8) return Math.max(56, window.innerHeight - 56);
  const height = window.matchMedia('(any-pointer: coarse)').matches ? 56 : 44;
  const viewportBottom = (window.visualViewport?.height ?? window.innerHeight) + (window.visualViewport?.offsetTop ?? 0);
  const above = top - height - 16;
  if (above >= 56) return above;
  const below = bottom + 24;
  if (below + height <= viewportBottom - 8) return below;
  // A large selection has no free space next to it: dock at the reader edge.
  return Math.max(56, viewportBottom - height - 12);
}

/** Convert the app-owned touch range to the same data shape used by desktop selection. */
function touchSelectionToPending(selection: TouchTextSelection): PendingSelection | null {
  const raw = rawText(selection.layer);
  const quote = readableSlice(selection.layer, selection.start, selection.end);
  if (!quote) return null;
  const context = contextOf(raw, selection.start, selection.end);
  const rects = selection.rects;
  const anchors = anchorsForRects(selection.pageEl, rects);
  if (!anchors) return null;
  return {
    page: selection.page,
    pageEl: selection.pageEl,
    layer: selection.layer,
    start: selection.start,
    end: selection.end,
    quote,
    prefix: context.prefix,
    suffix: context.suffix,
    rects,
    anchorTop: anchors.top,
    anchorBottom: anchors.bottom,
    anchorLeft: anchors.left,
  };
}

export function Reader({ store, paperId, tabs, onSwitchTab, onCloseTab, onNewTab, onReorderTabs, onOpenSettings }: {
  store: PaperStore;
  paperId: string;
  tabs: TabItem[];
  onSwitchTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onNewTab: () => void;
  onReorderTabs: (ids: string[]) => void;
  onOpenSettings: () => void;
}) {
  useStoreRerender(store);
  const doc = store.get(paperId) as PaperDoc;
  const docRef = useRef(doc);
  docRef.current = doc;
  const prefs = usePrefs();
  const initialView = viewStates.get(paperId) ?? defaultView();

  const [load, setLoad] = useState<LoadState>({ kind: 'loading' });
  const [reloadKey, setReloadKey] = useState(0);
  /** 相对“适宽”的缩放倍数；1 = 适宽 */
  const [zoom, setZoom] = useState(initialView.zoom);
  const zoomRef = useRef(1);
  zoomRef.current = zoom;
  /** 缩放提交后要还原的锚点：纵向按文档比例，横向按相对页面中心的偏移（已按新倍数换算） */
  const zoomAnchor = useRef<{ ratio: number; y: number; ax: number; dx: number } | null>(null);
  const [width, setWidth] = useState(800);
  const [showSide, setShowSide] = useState(initialView.showSide);
  const [showPaperNotes, setShowPaperNotes] = useState(initialView.showPaperNotes);
  const [screenshotMode, setScreenshotMode] = useState(false);
  const [screenshotRect, setScreenshotRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const screenshotModeRef = useRef(false);
  screenshotModeRef.current = screenshotMode;
  const screenshotDrag = useRef<{ pointerId: number; startX: number; startY: number; canvas: HTMLCanvasElement; page: number } | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  /** 当前点选、可调整端点的高亮 */
  const [hlSel, setHlSel] = useState<string | null>(null);
  const [hlMenu, setHlMenu] = useState<{ pageEl: HTMLElement; rects: Rect[]; top: number; bottom: number; left: number } | null>(null);
  const [pageNoteDraft, setPageNoteDraft] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingSelection | null>(null);
  const [markMode, setMarkMode] = useState<AnnotationDecoration>('highlight');
  const [touchSelection, setTouchSelection] = useState<TouchTextSelection | null>(null);
  const touchSelectionRef = useRef<TouchTextSelection | null>(null);
  touchSelectionRef.current = touchSelection;
  const writeTouchSelection = (next: TouchTextSelection | null) => {
    touchSelectionRef.current = next;
    setTouchSelection(next);
  };
  const [unanchored, setUnanchored] = useState<Set<string>>(new Set());
  const [currentPage, setCurrentPage] = useState(1);
  const [newVersion, setNewVersion] = useState<string | null>(null);
  // AI 翻译：默认隐藏，配置好服务与 Key 后才出现
  const [aiReady, setAiReady] = useState(false);
  const [trans, setTrans] = useState<Record<number, TransBlock[]>>({});
  const [showTrans, setShowTrans] = useState(true);
  const [transJob, setTransJob] = useState<{ done: number; total: number } | null>(null);
  const [transErr, setTransErr] = useState<string | null>(null);
  const transAbort = useRef<AbortController | null>(null);
  // 译文中的高亮位置：页码 → { 译文块序号 k → 区间, 版面块序号 → 区间 }
  const [transMarks, setTransMarks] = useState<Record<number, { byK: Map<number, TransMarkSpan[]>; byBlock: Map<number, TransMarkSpan[]> }>>({});
  const [alignTick, setAlignTick] = useState(0);
  const alignTried = useRef(new Set<string>());
  // 重排视图
  const reflow = prefs.view === 'reflow';
  const [rfJump, setRfJump] = useState<{ page: number; id: string | null; seq: number } | null>(null);
  const [rfHl, setRfHl] = useState<{ id: string; x: number; y: number } | null>(null);
  // arXiv 官方 HTML 版（有则优先用于重排）
  const [arxivHtml, setArxivHtml] = useState<ArxivHtml | null>(null);
  const [preferPdfReflow, setPreferPdfReflow] = useState(false);
  const [arxivHtmlBlocked, setArxivHtmlBlocked] = useState(false);
  const htmlTried = useRef<string | null>(null);
  const [noteDraft, setNoteDraft] = useState<string | null>(null);
  const [tool, setTool] = useState<Tool>(initialView.tool);
  const [focus, setFocus] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(() => localStorage.getItem('paper-reader.toolsHidden') !== '1');
  const toolRef = useRef(tool);
  toolRef.current = tool;
  const viewRef = useRef(initialView);
  viewRef.current = { zoom, showSide, showPaperNotes, tool };
  useEffect(() => () => { viewStates.set(paperId, viewRef.current); }, [paperId]);
  const [draft, setDraft] = useState<DraftText | null>(null);
  // 撤销 / 重做：只记录用户对标注的修改，快照包含墓碑
  const undoStack = useRef<Snapshot[]>([]);
  const redoStack = useRef<Snapshot[]>([]);
  const [history, setHistory] = useState({ undo: 0, redo: 0 });
  const syncHistory = () => setHistory({ undo: undoStack.current.length, redo: redoStack.current.length });

  const scrollRef = useRef<HTMLDivElement>(null);
  const restoredRef = useRef(false);
  const progressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingProgress = useRef<{ page: number; offset: number; pages: number } | null>(null);
  const flushProgressRef = useRef<() => void>(() => {});
  const relocating = useRef(new Set<string>());

  // 打开时单独记录时间，不依赖翻页进度；刚打开但尚未滚动的论文也排在最前。
  useEffect(() => {
    const openedAt = Date.now();
    void store.mutate(paperId, (d) => ({ ...d, lastOpenedAt: Math.max(d.lastOpenedAt ?? 0, openedAt) }), { lowPriority: true }).catch(() => undefined);
  }, [store, paperId]);

  // 只累计 PDF 已就绪且标签页可见的时间。每次打开产生独立 session ID，合并时不会互相覆盖。
  useEffect(() => {
    if (load.kind !== 'ready') return;
    const sessionId = newId();
    let activeSince: number | null = document.visibilityState === 'visible' ? performance.now() : null;
    let pendingMs = 0;
    const flush = () => {
      if (activeSince !== null) {
        pendingMs += Math.max(0, performance.now() - activeSince);
        activeSince = performance.now();
      }
      const elapsed = Math.floor(pendingMs);
      if (elapsed < 1) return;
      pendingMs -= elapsed;
      void store.mutate(paperId, (d) => {
        const sessions = d.readingSessions ?? {};
        return { ...d, readingSessions: { ...sessions, [sessionId]: (sessions[sessionId] ?? 0) + elapsed } };
      }, { lowPriority: true }).catch(() => undefined);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flush();
        activeSince = null;
      } else if (activeSince === null) {
        activeSince = performance.now();
      }
    };
    const timer = window.setInterval(() => { if (activeSince !== null) flush(); }, 15_000);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (activeSince !== null) flush();
    };
  }, [store, paperId, load.kind]);

  // 工具切换时清理未完成的操作
  useEffect(() => {
    setDraft(null);
    setPending(null);
    setHlSel(null);
    setHlMenu(null);
    setPageNoteDraft(null);
    writeTouchSelection(null);
  }, [tool]);

  /** 记录修改前的快照后再写入；新的修改会清空重做栈。 */
  const edit = (mut: (d: PaperDoc) => PaperDoc) => {
    const cur = store.get(paperId);
    if (cur) {
      undoStack.current = [...undoStack.current.slice(-49), snapshotOf(cur)];
      redoStack.current = [];
      syncHistory();
    }
    return store.mutate(paperId, mut);
  };
  const undo = () => {
    const snap = undoStack.current.pop();
    if (!snap) return;
    const cur = store.get(paperId);
    if (cur) redoStack.current.push(snapshotOf(cur));
    syncHistory();
    void store.mutate(paperId, (d) => restoreSnapshot(d, snap, Date.now()));
  };
  const redo = () => {
    const snap = redoStack.current.pop();
    if (!snap) return;
    const cur = store.get(paperId);
    if (cur) undoStack.current.push(snapshotOf(cur));
    syncHistory();
    void store.mutate(paperId, (d) => restoreSnapshot(d, snap, Date.now()));
  };
  const undoRef2 = useRef({ undo, redo });
  undoRef2.current = { undo, redo };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (screenshotModeRef.current) {
          screenshotDrag.current = null;
          setScreenshotMode(false);
          setScreenshotRect(null);
          setTransErr(null);
          return;
        }
        setFocus(false);
        setTool('select');
        setHlSel(null);
      }
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
      if ((e.metaKey || e.ctrlKey) && !typing && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) undoRef2.current.redo();
        else undoRef2.current.undo();
      } else if ((e.metaKey || e.ctrlKey) && !typing && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        undoRef2.current.redo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ---------- 加载 PDF ----------
  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    restoredRef.current = false;
    (async () => {
      setLoad({ kind: 'loading' });
      try {
        const d = docRef.current;
        let bytes: ArrayBuffer;
        let via = 'cache';
        if (d.url) {
          const r = await loadPdf({
            paperId: d.id,
            version: d.version,
            url: d.url,
            proxyTemplate: getPrefs().proxy,
            cache: pdfCache,
            signal: ctrl.signal,
            onProgress: (done, total) => alive && setLoad({ kind: 'loading', done, total }),
            refresh: reloadKey > 0,
          });
          bytes = r.data;
          via = r.via;
        } else {
          const hit = await pdfCache.get(cacheKey(d.id, ''));
          if (!hit) throw new PdfLoadError(tr('这篇论文的 PDF 不在本设备上，请重新选择对应的文件'), 'blocked');
          bytes = hit.data;
        }
        const pdf = await openPdf(bytes);
        const fp = pdf.fingerprints?.[0] ?? `${bytes.byteLength}:${pdf.numPages}`;
        const sizes: { w: number; h: number }[] = [];
        for (let i = 1; i <= pdf.numPages; i++) {
          const p = await pdf.getPage(i);
          const vp = p.getViewport({ scale: 1 });
          sizes.push({ w: vp.width, h: vp.height });
        }
        if (!alive) return;
        setLoad({ kind: 'ready', loaded: { pdf, fp, sizes, via } });
        void enrich(pdf, d.id, d.version, d.url);
      } catch (e) {
        if (!alive || (e instanceof DOMException && e.name === 'AbortError')) return;
        setLoad({ kind: 'error', message: e instanceof Error ? e.message : String(e), code: e instanceof PdfLoadError ? e.code : undefined });
      }
    })();
    return () => {
      alive = false;
      ctrl.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paperId, doc.url, doc.version, reloadKey]);

  /** 首次打开时补全标题与作者；发现 arXiv 新版本则提示。 */
  async function enrich(pdf: PDFDoc, id: string, version: string, url: string) {
    try {
      // 先从 PDF 第一页推断标题与作者（不依赖网络）
      const first = await pdf.getPage(1);
      const vp = first.getViewport({ scale: 1 });
      const tc = await first.getTextContent();
      const items = tc.items.filter((it) => 'str' in it).map((it) => it as unknown as TextItem);
      const guess = guessMeta(items, vp.height);
      if (pdf.numPages !== docRef.current.progress.pages) {
        await store.mutate(id, (d) => ({ ...d, progress: { ...d.progress, pages: pdf.numPages } }), { lowPriority: true });
      }
      const ax = parseArxivId(url.replace(/^https?:\/\/arxiv\.org\/pdf\//, ''))?.id ?? (id.startsWith('arxiv-') ? id.slice(6).replace('_', '/') : null);
      // arXiv 元数据优先（若可取得），否则用 PDF 推断结果；只填空字段，不覆盖用户已有内容
      const meta = ax ? await fetchArxivMeta(ax) : null;
      await store.mutate(id, (d) => {
        let n = d;
        if (!n.title.trim()) {
          const t = meta?.title || guess.title;
          if (t) n = setField(n, 'title', t);
        }
        if (!n.authors.trim()) {
          const a = meta?.authors || guess.authors;
          if (a) n = setField(n, 'authors', a);
        }
        return n;
      });
      if (meta && isNewerVersion(meta.latestVersion, version)) setNewVersion(meta.latestVersion);
    } catch {
      /* 元数据补全是尽力而为 */
    }
  }

  // ---------- 布局 ----------
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, [load.kind]);

  // 墨色模式是否实际生效（考虑“自动”时的系统深色设置）
  const inkOn = prefs.darkStyle === 'ink' && (prefs.theme === 'dark' || (prefs.theme === 'system' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches));
  // 宽屏时页面两侧留白，文字框可以拖进去；窄屏（手机）不留白
  const sideRoom = width >= 640 ? TEXT_SIDE_PX : 0;
  const baseScale = load.kind === 'ready' ? fitScale(load.loaded.sizes, width, sideRoom) : 1;
  const scale = baseScale * zoom;
  const layout = useMemo(() => {
    if (load.kind !== 'ready') return { tops: [] as number[], heights: [] as number[], widths: [] as number[], total: 0 };
    // 页面间距随缩放同比变化：整篇文档严格等比，缩放预览与提交后的布局才逐像素一致
    const gap = GAP * zoom;
    let y = gap;
    const tops: number[] = [];
    const heights: number[] = [];
    const widths: number[] = [];
    for (const s of load.loaded.sizes) {
      tops.push(y);
      heights.push(s.h * scale);
      widths.push(s.w * scale);
      y += s.h * scale + gap;
    }
    return { tops, heights, widths, total: y };
  }, [load, scale, zoom]);
  // 页面宽于视口时要能横向滚动：内容区最小宽度 = 最宽页面 + 两侧留白（缩放 1 时恰好等于视口宽度）
  const pageExtra = 48 + 2 * sideRoom;
  const maxPageW = layout.widths.reduce((m, w) => Math.max(m, w), 0);
  const geomRef = useRef({ maxW: 0, extra: 0 });
  geomRef.current = { maxW: maxPageW, extra: pageExtra };

  const layoutTotal = layout.total;
  const layoutTotalRef = useRef(0);
  layoutTotalRef.current = layoutTotal;
  const pagesRef = useRef<HTMLDivElement>(null);

  /**
   * 缩放分两步：手势进行中只改变 .pages 的 CSS 变换（不重排、不重新栅格化），
   * 手势结束（或滚轮停止）后按最终倍数重新排版，并保持锚点位置不动。
   */
  const gesture = useRef<{ z0: number; k: number; ox: number; oy: number; ax: number; sl0: number; anchorY: number } | null>(null);
  const commitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTransform = () => {
    const p = pagesRef.current;
    if (!p) return;
    p.style.transform = '';
    p.style.transformOrigin = '';
    p.style.willChange = '';
  };

  /**
   * 以视口坐标 (ax, ay) 为中心，把缩放目标设为 target（仅变换）。
   * 预览必须与提交后的真实布局一致，否则提交那一帧内容会跳：
   * - 纵向：以指针所在点为不动点缩放；
   * - 横向：页面始终在内容区正中，内容区宽度 = max(视口宽, 最宽页面 + 留白)，
   *   提交后滚动位置被限制在 [0, 内容宽 - 视口宽]，这里提前按同样的规则算出偏移。
   */
  const zoomLive = (target: number, ax: number, ay: number) => {
    const el = scrollRef.current;
    const p = pagesRef.current;
    if (!el || !p) return;
    if (!gesture.current) {
      gesture.current = { z0: zoomRef.current, k: 1, ox: el.scrollLeft + ax, oy: el.scrollTop + ay, ax, sl0: el.scrollLeft, anchorY: ay };
    }
    const g = gesture.current;
    g.k = clampZoom(target) / g.z0;
    const { maxW, extra } = geomRef.current;
    const cw = el.clientWidth;
    const w0 = Math.max(cw, maxW + extra);
    const w1 = Math.max(cw, maxW * g.k + extra);
    const sl1 = Math.min(Math.max(0, w1 / 2 + (g.ox - w0 / 2) * g.k - g.ax), Math.max(0, w1 - cw));
    const tx = w1 / 2 - (g.k * w0) / 2 + (g.sl0 - sl1);
    const ty = g.oy * (1 - g.k);
    p.style.willChange = 'transform';
    p.style.transformOrigin = '0 0';
    p.style.transform = `translate(${tx}px, ${ty}px) scale(${g.k})`;
    scheduleCommit(160);
  };

  const scheduleCommit = (delay: number) => {
    if (commitTimer.current) clearTimeout(commitTimer.current);
    commitTimer.current = setTimeout(commitZoom, delay);
  };

  /** 结束缩放手势：按最终倍数排版，并把锚点放回原位。 */
  const commitZoom = () => {
    if (commitTimer.current) {
      clearTimeout(commitTimer.current);
      commitTimer.current = null;
    }
    const g = gesture.current;
    gesture.current = null;
    if (!g) return;
    const z = clampZoom(g.z0 * g.k);
    if (z === zoomRef.current) {
      clearTransform();
      return;
    }
    const el = scrollRef.current;
    const { maxW, extra } = geomRef.current;
    const w0 = Math.max(el?.clientWidth ?? 0, maxW + extra);
    zoomAnchor.current = { ratio: g.oy / Math.max(1, layoutTotalRef.current), y: g.anchorY, ax: g.ax, dx: (g.ox - w0 / 2) * (z / g.z0) };
    zoomRef.current = z;
    setZoom(z);
  };

  const zoomCenter = (next: number) => {
    const el = scrollRef.current;
    if (!el) return;
    zoomLive(next, el.clientWidth / 2, el.clientHeight / 2);
    commitZoom();
  };

  // 布局变化后：恢复锚点滚动位置，并移除临时变换（同一帧完成，不会闪烁）
  useLayoutEffect(() => {
    const a = zoomAnchor.current;
    const el = scrollRef.current;
    if (a && el) {
      zoomAnchor.current = null;
      el.scrollTop = Math.max(0, a.ratio * layoutTotal - a.y);
      const w1 = pagesRef.current?.offsetWidth ?? el.scrollWidth;
      el.scrollLeft = Math.min(Math.max(0, w1 / 2 + a.dx - a.ax), Math.max(0, w1 - el.clientWidth));
    }
    clearTransform();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scale]);

  /**
   * 触控与触控板手势（只作用于阅读区，不影响鼠标）：
   * - 手指单指拖动：完全交给浏览器原生滚动。这里绝不能在 pointerdown 上 preventDefault()，
   *   否则 iOS / iPadOS 的 WebKit 会把整片区域判定为“不可滚动”，手指就完全滑不动了
   *   （双指捏合与手写笔不受影响，所以很容易误判成“只有缩放能用”）。
   * - 手指长按文字（静止约 0.4 秒）：进入自绘选区，从这一刻起才阻止原生滚动
   * - 双指捏合：缩放（以双指中点为中心）；Safari 用其专有的 gesture 事件，其他浏览器用 Touch 事件
   * - 手写笔：按下即选中一个词，拖动扩展选区
   * - 笔处于使用中（1.5 秒内）或大面积接触（手掌）：忽略触摸，防止误触
   * - 触控板捏合 / Ctrl+滚轮：缩放阅读区，而不是整个浏览器界面
   */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const candidates = new Map<number, TouchPointerCandidate>();
    const activePens = new Set<number>();
    const PALM_PX = 60;
    let inkPan: { id: number; x: number; y: number } | null = null;
    const LONG_PRESS_MS = 430;
    const MOVE_SLOP = 9;
    // Safari（iOS / iPadOS / macOS）提供 gesture 事件，捏合缩放用它最可靠
    const safariGestures = 'ongesturestart' in window;
    let gestureBase: { zoom: number; x: number; y: number } | null = null;
    /** 手指的长按 / 拖手柄候选；同一时间只有一根手指参与选区 */
    let finger: TouchPointerCandidate | null = null;
    let fingerId = -1;
    /** 非 Safari 的双指捏合 */
    let pinch: { dist: number; zoom: number } | null = null;

    const rootOf = () => el.closest('.reader') as HTMLElement | null;

    const selectionOffsetAt = (c: TouchPointerCandidate, x: number, y: number): number | null => {
      return geometricOffsetAtPoint(c.layer, x + (c.grabX ?? 0), y + (c.grabY ?? 0), c.mode === 'pending');
    };

    const rememberGrab = (c: TouchPointerCandidate, rects: Rect[]) => {
      const r = c.edge === 'start' ? rects[0] : rects[rects.length - 1];
      if (!r) return;
      const box = c.pageEl.getBoundingClientRect();
      c.grabX = box.left + (r.x + (c.edge === 'end' ? r.w : 0)) * box.width - c.startX;
      c.grabY = box.top + (r.y + r.h / 2) * box.height - c.startY;
    };

    const dropCandidate = (c: TouchPointerCandidate) => {
      if (c.timer !== undefined) window.clearTimeout(c.timer);
      c.timer = undefined;
      if (c.handleEl) c.handleEl.style.pointerEvents = '';
    };
    const dropFinger = () => {
      if (finger) dropCandidate(finger);
      finger = null;
      fingerId = -1;
    };

    const extendSelection = (c: TouchPointerCandidate, x: number, y: number) => {
      const offset = selectionOffsetAt(c, x, y);
      if (offset === null) return;
      if (c.mode === 'selecting') {
        const first = c.wordStart ?? c.start;
        const last = c.wordEnd ?? c.end;
        c.start = Math.min(first, offset);
        c.end = Math.max(last, offset);
      } else if (c.edge === 'start') c.start = Math.min(offset, c.end - 1);
      else c.end = Math.max(offset, c.start + 1);
      const next = makeTouchSelection(c.layer, c.pageEl, c.page, c.start, c.end);
      if (next) writeTouchSelection(next);
    };

    const commitSelection = () => {
      const selection = touchSelectionRef.current;
      const next = selection ? touchSelectionToPending(selection) : null;
      setPending(next);
      if (!next) writeTouchSelection(null);
    };

    /** 长按到期：选中手指下的词，进入自绘选区 */
    const beginFingerSelection = (c: TouchPointerCandidate) => {
      dropCandidate(c);
      const offset = selectionOffsetAt(c, c.startX, c.startY);
      if (offset === null) {
        dropFinger();
        return;
      }
      const word = wordRangeAt(rawText(c.layer), offset);
      c.start = word.start;
      c.end = word.end;
      c.wordStart = word.start;
      c.wordEnd = word.end;
      c.mode = 'selecting';
      setPending(null);
      const next = makeTouchSelection(c.layer, c.pageEl, c.page, c.start, c.end);
      if (next) writeTouchSelection(next);
      else dropFinger();
    };

    // ---------- 手写笔（Pointer 事件） ----------
    const onDown = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const root = rootOf();
      // 手指全部交给 Touch 事件处理，这里只管鼠标与笔
      if (e.pointerType !== 'pen') {
        if (e.pointerType === 'mouse') {
          if (root) root.dataset.touchSelect = 'false';
          if (target?.closest('.textLayer')) {
            setPending(null);
            writeTouchSelection(null);
          }
        }
        return;
      }
      activePens.add(e.pointerId);
      inkPan = null;
      dropFinger();

      const handle = target?.closest('[data-touch-selection-handle]') as HTMLElement | null;
      const existing = touchSelectionRef.current;
      if (handle && existing && toolRef.current === 'select' && candidates.size === 0) {
        if (root) root.dataset.touchSelect = 'true';
        const edge = handle.dataset.touchSelectionHandle === 'start' ? 'start' : 'end';
        const candidate: TouchPointerCandidate = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          layer: existing.layer,
          pageEl: existing.pageEl,
          page: existing.page,
          mode: 'adjusting',
          start: existing.start,
          end: existing.end,
          edge,
          handleEl: handle,
        };
        rememberGrab(candidate, existing.rects);
        handle.style.pointerEvents = 'none';
        setPending(null);
        candidates.set(e.pointerId, candidate);
        try { el.setPointerCapture(e.pointerId); } catch { /* implicit pointer capture is sufficient */ }
        e.preventDefault();
        return;
      }

      const layer = target?.closest('.textLayer') as HTMLElement | null;
      const pageEl = layer?.closest('[data-page]') as HTMLElement | null;
      if (layer && pageEl && toolRef.current === 'select' && candidates.size === 0) {
        const candidate: TouchPointerCandidate = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          layer,
          pageEl,
          page: Number(pageEl.dataset.page),
          mode: 'pending',
          start: 0,
          end: 0,
        };
        const offset = selectionOffsetAt(candidate, e.clientX, e.clientY);
        if (offset === null) {
          if (root) root.dataset.touchSelect = 'false';
          return;
        }
        const word = wordRangeAt(rawText(layer), offset);
        candidate.start = word.start;
        candidate.end = word.end;
        candidate.wordStart = word.start;
        candidate.wordEnd = word.end;
        candidate.mode = 'selecting';
        const next = makeTouchSelection(layer, pageEl, candidate.page, candidate.start, candidate.end);
        if (!next) {
          if (root) root.dataset.touchSelect = 'false';
          return;
        }
        if (root) root.dataset.touchSelect = 'true';
        setPending(null);
        writeTouchSelection(next);
        candidates.set(e.pointerId, candidate);
        try { el.setPointerCapture(e.pointerId); } catch { /* implicit pointer capture is sufficient */ }
        e.preventDefault();
        return;
      }

      if (root) root.dataset.touchSelect = 'false';
    };
    const onMove = (e: PointerEvent) => {
      const candidate = candidates.get(e.pointerId);
      if (!candidate) return;
      extendSelection(candidate, e.clientX, e.clientY);
      e.preventDefault();
    };
    const onUp = (e: PointerEvent) => {
      activePens.delete(e.pointerId);
      const candidate = candidates.get(e.pointerId);
      if (!candidate) return;
      dropCandidate(candidate);
      candidates.delete(e.pointerId);
      if (candidate.mode === 'selecting' || candidate.mode === 'adjusting') commitSelection();
    };

    // ---------- 手指（Touch 事件） ----------
    const touchDist = (list: TouchList) =>
      Math.hypot(list[0].clientX - list[1].clientX, list[0].clientY - list[1].clientY) || 1;
    const touchMid = (list: TouchList) => ({
      x: (list[0].clientX + list[1].clientX) / 2,
      y: (list[0].clientY + list[1].clientY) / 2,
    });

    const onTouchStart = (e: TouchEvent) => {
      const root = rootOf();
      // Large contacts and touches while the pen is down must not scroll or pinch.
      if (activePens.size || Array.from(e.touches).some(t => t.radiusX * 2 > PALM_PX || t.radiusY * 2 > PALM_PX)) {
        inkPan = null;
        dropFinger();
        if (e.cancelable) e.preventDefault();
        return;
      }
      if (e.touches.length >= 2) {
        inkPan = null;
        // 第二根手指落下：放弃长按选词，改为捏合缩放
        dropFinger();
        writeTouchSelection(null);
        setPending(null);
        if (!safariGestures) {
          const base = gesture.current ? gesture.current.z0 * gesture.current.k : zoomRef.current;
          pinch = { dist: touchDist(e.touches), zoom: base };
        }
        return;
      }
      if (e.touches.length !== 1 || finger) return;
      const t = e.touches[0];
      const target = e.target instanceof Element ? e.target : null;
      // The ink surface uses touch-action:none for reliable pen strokes; pan it ourselves with a finger.
      if (toolRef.current === 'pen' || toolRef.current === 'marker') {
        if (target?.closest('.surface.pen')) inkPan = { id: t.identifier, x: t.clientX, y: t.clientY };
        return;
      }
      if (toolRef.current !== 'select' || screenshotModeRef.current) return;
      if (target?.closest('.hl-ctl, .page-margin-note, button, input, textarea') && !target.closest('[data-touch-selection-handle]')) return;
      if (root) root.dataset.touchSelect = 'true';
      window.getSelection()?.removeAllRanges();

      const existing = touchSelectionRef.current;
      const handle = target?.closest('[data-touch-selection-handle]') as HTMLElement | null;
      if (handle && existing) {
        if (root) root.dataset.touchSelect = 'true';
        handle.style.pointerEvents = 'none';
        finger = {
          pointerId: t.identifier,
          startX: t.clientX,
          startY: t.clientY,
          layer: existing.layer,
          pageEl: existing.pageEl,
          page: existing.page,
          mode: 'adjusting',
          start: existing.start,
          end: existing.end,
          edge: handle.dataset.touchSelectionHandle === 'start' ? 'start' : 'end',
          handleEl: handle,
        };
        rememberGrab(finger, existing.rects);
        fingerId = t.identifier;
        setPending(null);
        e.preventDefault();
        return;
      }

      const layer = target?.closest('.textLayer') as HTMLElement | null;
      const pageEl = layer?.closest('[data-page]') as HTMLElement | null;
      if (!layer || !pageEl) {
        if (!target?.closest('.selection-bar, .hl-ctl, button, input, textarea')) {
          setPending(null);
          writeTouchSelection(null);
          window.getSelection()?.removeAllRanges();
        }
        return;
      }
      // 只记录候选并启动长按计时；这里不能 preventDefault，否则原生滚动会被禁掉
      if (root) root.dataset.touchSelect = 'true';
      const c: TouchPointerCandidate = {
        pointerId: t.identifier,
        startX: t.clientX,
        startY: t.clientY,
        layer,
        pageEl,
        page: Number(pageEl.dataset.page),
        mode: 'pending',
        start: 0,
        end: 0,
      };
      finger = c;
      fingerId = t.identifier;
      c.timer = window.setTimeout(() => {
        if (finger !== c || c.mode !== 'pending') return;
        beginFingerSelection(c);
      }, LONG_PRESS_MS);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (activePens.size || Array.from(e.touches).some(t => t.radiusX * 2 > PALM_PX || t.radiusY * 2 > PALM_PX)) {
        inkPan = null;
        if (e.cancelable) e.preventDefault();
        return;
      }
      if (inkPan && e.touches.length === 1) {
        const t = e.touches[0];
        if (t.identifier === inkPan.id) {
          if (e.cancelable) e.preventDefault();
          el.scrollLeft += inkPan.x - t.clientX;
          el.scrollTop += inkPan.y - t.clientY;
          inkPan.x = t.clientX;
          inkPan.y = t.clientY;
          return;
        }
      }
      if (e.touches.length >= 2) {
        dropFinger();
        if (pinch) {
          e.preventDefault();
          const box = el.getBoundingClientRect();
          const mid = touchMid(e.touches);
          zoomLive(pinch.zoom * (touchDist(e.touches) / pinch.dist), mid.x - box.left, mid.y - box.top);
        }
        return;
      }
      const c = finger;
      // 没有候选：什么都不做，交给浏览器原生滚动
      if (!c) return;
      let t: Touch | null = null;
      for (let i = 0; i < e.touches.length; i++) if (e.touches[i].identifier === fingerId) t = e.touches[i];
      if (!t) return;
      if (c.mode === 'pending') {
        // 手指开始移动：放弃长按选词，交给原生滚动（这里绝不能 preventDefault）
        if (Math.hypot(t.clientX - c.startX, t.clientY - c.startY) < MOVE_SLOP) return;
        dropFinger();
        return;
      }
      // 已经在选区里：从这一刻起阻止原生滚动
      e.preventDefault();
      extendSelection(c, t.clientX, t.clientY);
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length === 0) inkPan = null;
      if (e.type === 'touchcancel') {
        dropFinger();
        setPending(null);
        writeTouchSelection(null);
      }
      if (e.touches.length < 2 && pinch) {
        pinch = null;
        if (!safariGestures) commitZoom();
      }
      if (e.touches.length > 0) return;
      const c = finger;
      dropFinger();
      if (!c) return;
      if (c.mode === 'pending') {
        setPending(null);
        writeTouchSelection(null);
        window.getSelection()?.removeAllRanges();
        return;
      }
      commitSelection();
    };

    type GestureEvt = Event & { scale: number; clientX: number; clientY: number };
    const onGestureStart = (ev: Event) => {
      const e = ev as GestureEvt;
      e.preventDefault();
      const box = el.getBoundingClientRect();
      gestureBase = {
        zoom: gesture.current ? gesture.current.z0 * gesture.current.k : zoomRef.current,
        x: (e.clientX ?? box.left + box.width / 2) - box.left,
        y: (e.clientY ?? box.top + box.height / 2) - box.top,
      };
      dropFinger();
    };
    const onGestureChange = (ev: Event) => {
      const e = ev as GestureEvt;
      e.preventDefault();
      if (gestureBase) zoomLive(gestureBase.zoom * e.scale, gestureBase.x, gestureBase.y);
    };
    const onGestureEnd = (ev: Event) => {
      ev.preventDefault();
      if (!gestureBase) return;
      gestureBase = null;
      commitZoom();
    };

    const onContextMenu = (e: Event) => {
      const root = rootOf();
      if (root?.dataset.touchSelect === 'true' && (e.target as Element)?.closest('.pdf-page') && !(e.target as Element)?.closest('textarea, input')) e.preventDefault();
    };
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const box = el.getBoundingClientRect();
      const base = gesture.current ? gesture.current.z0 * gesture.current.k : zoomRef.current;
      zoomLive(base * Math.exp(-e.deltaY * 0.0025), e.clientX - box.left, e.clientY - box.top);
    };

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    // Ordinary single-finger reading never cancels touchstart; only palm/active-pen and handles do.
    el.addEventListener('touchstart', onTouchStart, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd);
    el.addEventListener('touchcancel', onTouchEnd);
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('contextmenu', onContextMenu);
    if (safariGestures) {
      el.addEventListener('gesturestart', onGestureStart);
      el.addEventListener('gesturechange', onGestureChange);
      el.addEventListener('gestureend', onGestureEnd);
    }
    return () => {
      dropFinger();
      for (const candidate of candidates.values()) dropCandidate(candidate);
      candidates.clear();
      const root = rootOf();
      if (root) root.dataset.touchSelect = 'false';
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('contextmenu', onContextMenu);
      el.removeEventListener('gesturestart', onGestureStart);
      el.removeEventListener('gesturechange', onGestureChange);
      el.removeEventListener('gestureend', onGestureEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load.kind]);

  // ---------- 恢复阅读位置 ----------
  useEffect(() => {
    if (load.kind !== 'ready' || restoredRef.current || !scrollRef.current) return;
    restoredRef.current = true;
    const p = docRef.current.progress;
    if (p.page > 1 || p.offset > 0) {
      const idx = Math.min(p.page, layout.tops.length) - 1;
      const top = (layout.tops[idx] ?? 0) + p.offset * (layout.heights[idx] ?? 0);
      scrollRef.current.scrollTop = Math.max(0, top - 8);
    }
  }, [load.kind, layout]);

  // ---------- 翻页进度（防抖写入；切换标签页时立即落盘） ----------
  const scheduleProgress = (page: number, offset: number, pages: number) => {
    const value = { page, offset: round3(offset), pages };
    const write = (v: { page: number; offset: number; pages: number }) => {
      void store.mutate(paperId, (d) => setProgress(d, v), { lowPriority: true }).catch(() => undefined);
    };
    pendingProgress.current = value;
    if (progressTimer.current) clearTimeout(progressTimer.current);
    progressTimer.current = setTimeout(() => {
      pendingProgress.current = null;
      write(value);
    }, 1500);
    flushProgressRef.current = () => {
      if (progressTimer.current) clearTimeout(progressTimer.current);
      progressTimer.current = null;
      const pending = pendingProgress.current;
      pendingProgress.current = null;
      if (pending) write(pending);
    };
  };
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el || load.kind !== 'ready') return;
    const y = el.scrollTop + el.clientHeight * 0.25;
    let idx = 0;
    while (idx + 1 < layout.tops.length && layout.tops[idx + 1] <= y) idx++;
    const offset = Math.min(1, Math.max(0, (y - layout.tops[idx]) / (layout.heights[idx] || 1)));
    setCurrentPage(idx + 1);
    scheduleProgress(idx + 1, offset, layout.tops.length);
  };
  useEffect(() => () => flushProgressRef.current(), []);

  // 重排视图中的阅读位置：同样写入进度（页 + 页内位置），切回原版时可以接着读
  const onReflowPage = (page: number, offset: number) => {
    setCurrentPage(page);
    scheduleProgress(page, offset, docRef.current.progress.pages || page);
  };

  const onReflowSelect = (sel: ReflowSelection | null) => {
    if (!sel) {
      setPending((p) => (p?.approx ? null : p));
      return;
    }
    setRfHl(null);
    setPending({ ...sel, pageEl: document.body, layer: document.body, approx: true });
  };

  // 重排模式下尝试取 arXiv HTML 版（每篇论文每个版本只尝试一次）
  useEffect(() => {
    const ax = arxivIdOf(doc.id);
    const key = `${doc.id}:${doc.version}`;
    if (!reflow || !ax || htmlTried.current === key) return;
    htmlTried.current = key;
    setArxivHtml(null);
    let cancelled = false;
    setArxivHtmlBlocked(false);
    void loadArxivHtml(idb, ax, doc.version, getPrefs().proxy)
      .then((h) => !cancelled && setArxivHtml(h))
      .catch((e) => !cancelled && setArxivHtmlBlocked(e instanceof ArxivHtmlBlocked));
    return () => {
      cancelled = true;
    };
  }, [reflow, doc.id, doc.version]);

  // 切换视图：回到当前页
  const toggleView = () => {
    setPending(null);
    setRfHl(null);
    window.getSelection()?.removeAllRanges();
    setTool('select');
    setPrefs({ view: reflow ? 'pdf' : 'reflow' });
  };

  const startPaperScreenshot = () => {
    setShowPaperNotes(false);
    setPending(null);
    setRfHl(null);
    setTool('select');
    screenshotDrag.current = null;
    setScreenshotRect(null);
    if (reflow) setPrefs({ view: 'pdf' });
    setScreenshotMode(true);
  };

  const cancelPaperScreenshot = () => {
    screenshotDrag.current = null;
    setScreenshotRect(null);
    setScreenshotMode(false);
    setTransErr(null);
  };
  useEffect(() => {
    if (reflow || load.kind !== 'ready') return;
    const el = scrollRef.current;
    if (!el) return;
    const idx = Math.max(0, Math.min(currentPage, layout.tops.length) - 1);
    requestAnimationFrame(() => {
      el.scrollTop = Math.max(0, (layout.tops[idx] ?? 0) + docRef.current.progress.offset * (layout.heights[idx] ?? 0) - el.clientHeight * 0.25);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reflow]);

  useEffect(() => {
    if (!hlMenu) return;
    const el = scrollRef.current;
    const dismiss = () => { setHlMenu(null); setHlSel(null); };
    el?.addEventListener('scroll', dismiss, { passive: true });
    window.addEventListener('resize', dismiss);
    return () => {
      el?.removeEventListener('scroll', dismiss);
      window.removeEventListener('resize', dismiss);
    };
  }, [hlMenu]);

  // ---------- 选择 → 高亮 / 批注 ----------
  const onMouseUp = () => {
    if (screenshotModeRef.current || tool !== 'select' || touchSelectionRef.current || scrollRef.current?.closest('.reader')?.getAttribute('data-touch-select') === 'true') return;
    setTimeout(() => {
      const p = selectionToPending(window.getSelection()!);
      const el = scrollRef.current;
      if (!p || !el) return;
      // 选区工具条位于滚动容器之外，使用视口坐标，避免被 PDF 页面和工具栏遮挡。
      setPending(p);
    }, 0);
  };

  // 工具条跟随滚动：矩形是页面归一化坐标，滚动或缩放后重新换算成视口位置。
  // 重排视图（approx）没有 pageEl 可换算，改从当前浏览器选区实时取视口矩形——
  // 否则滚动后锚点停在旧位置，工具条会飘到屏幕顶端被裁掉。
  useEffect(() => {
    if (!pending) return;
    const el = scrollRef.current;
    const update = () => {
      if (pending.approx) {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
        const r = sel.getRangeAt(0).getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return;
        const top = r.top;
        const bottom = r.bottom;
        const left = r.left + r.width / 2;
        setPending((p) =>
          p && p.approx && (Math.abs(p.anchorTop - top) > 0.5 || Math.abs(p.anchorBottom - bottom) > 0.5 || Math.abs(p.anchorLeft - left) > 0.5)
            ? { ...p, anchorTop: top, anchorBottom: bottom, anchorLeft: left }
            : p,
        );
        return;
      }
      const a = anchorsForRects(pending.pageEl, pending.rects);
      if (!a) return;
      setPending((p) =>
        p && !p.approx && (Math.abs(p.anchorTop - a.top) > 0.5 || Math.abs(p.anchorBottom - a.bottom) > 0.5 || Math.abs(p.anchorLeft - a.left) > 0.5)
          ? { ...p, anchorTop: a.top, anchorBottom: a.bottom, anchorLeft: a.left }
          : p,
      );
    };
    el?.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      el?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [pending]);

  const copySelectedText = async () => {
    if (!pending) return;
    try {
      await navigator.clipboard.writeText(pending.quote);
    } catch {
      const fallback = document.createElement('textarea');
      fallback.value = pending.quote;
      fallback.setAttribute('readonly', '');
      fallback.style.position = 'fixed';
      fallback.style.opacity = '0';
      fallback.style.pointerEvents = 'none';
      document.body.appendChild(fallback);
      fallback.select();
      const copied = document.execCommand('copy');
      fallback.remove();
      if (!copied) {
        alert(tr('复制失败，请检查浏览器剪贴板权限'));
        return;
      }
    }
    setPending(null);
    writeTouchSelection(null);
    window.getSelection()?.removeAllRanges();
  };

  const addSelectedTextToPaperNotes = async () => {
    if (!pending) return;
    const quote = pending.quote;
    const source = tr('来源：PDF 第 {page} 页', { page: pending.page });
    const addition = '<blockquote><p>' + escapeNoteText(quote) + '</p></blockquote><p><em>' + escapeNoteText(source) + '</em></p>';
    try {
      await store.mutate(paperId, (d) => {
        const existing = d.paperNote ?? '';
        const separator = existing.trim() ? '<p><br></p>' : '';
        return setPaperNote(d, sanitizeNoteHtml(existing + separator + addition));
      });
      setPending(null);
      writeTouchSelection(null);
      window.getSelection()?.removeAllRanges();
      setShowPaperNotes(true);
    } catch {
      setTransErr(tr('添加到论文笔记失败'));
    }
  };

  const onScreenshotPointerDown = (event: PointerEvent) => {
    if (!screenshotModeRef.current || event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    const pageEl = target?.closest('.pdf-page[data-page]') as HTMLElement | null;
    const canvas = pageEl?.querySelector('canvas') ?? null;
    if (!pageEl || !canvas || canvas.width < 8 || canvas.height < 8) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return;
    const startX = Math.max(rect.left, Math.min(rect.right, event.clientX));
    const startY = Math.max(rect.top, Math.min(rect.bottom, event.clientY));
    screenshotDrag.current = {
      pointerId: event.pointerId,
      startX,
      startY,
      canvas,
      page: Number(pageEl.dataset.page) || currentPage,
    };
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch { /* pointer capture is not available in every embedded browser */ }
    event.preventDefault();
    event.stopPropagation();
    setPending(null);
    setScreenshotRect({ left: startX, top: startY, width: 0, height: 0 });
  };

  const onScreenshotPointerMove = (event: PointerEvent) => {
    const drag = screenshotDrag.current;
    if (!screenshotModeRef.current || !drag || drag.pointerId !== event.pointerId) return;
    const rect = drag.canvas.getBoundingClientRect();
    const x = Math.max(rect.left, Math.min(rect.right, event.clientX));
    const y = Math.max(rect.top, Math.min(rect.bottom, event.clientY));
    setScreenshotRect({
      left: Math.min(drag.startX, x),
      top: Math.min(drag.startY, y),
      width: Math.abs(x - drag.startX),
      height: Math.abs(y - drag.startY),
    });
    event.preventDefault();
  };

  const onScreenshotPointerUp = async (event: PointerEvent) => {
    const drag = screenshotDrag.current;
    if (!screenshotModeRef.current || !drag || drag.pointerId !== event.pointerId) return;
    screenshotDrag.current = null;
    event.preventDefault();
    const rect = drag.canvas.getBoundingClientRect();
    const endX = Math.max(rect.left, Math.min(rect.right, event.clientX));
    const endY = Math.max(rect.top, Math.min(rect.bottom, event.clientY));
    const left = Math.min(drag.startX, endX);
    const top = Math.min(drag.startY, endY);
    const width = Math.abs(endX - drag.startX);
    const height = Math.abs(endY - drag.startY);
    setScreenshotRect(null);
    if (width < 12 || height < 12 || rect.width < 1 || rect.height < 1) {
      setTransErr(tr('截图范围太小'));
      return;
    }
    const image = canvasNoteImage(drag.canvas, {
      x: (left - rect.left) * drag.canvas.width / rect.width,
      y: (top - rect.top) * drag.canvas.height / rect.height,
      w: width * drag.canvas.width / rect.width,
      h: height * drag.canvas.height / rect.height,
    });
    if (!image) {
      setTransErr(tr('截图失败'));
      return;
    }
    const source = tr('来源：PDF 第 {page} 页', { page: drag.page });
    const addition = '<p><img src="' + escapeNoteText(image) + '" alt="' + escapeNoteText(tr('论文截图')) + '"></p><p><em>' + escapeNoteText(source) + '</em></p>';
    try {
      await store.mutate(paperId, (d) => {
        const existing = d.paperNote ?? '';
        const separator = existing.trim() ? '<p><br></p>' : '';
        return setPaperNote(d, sanitizeNoteHtml(existing + separator + addition));
      });
      setScreenshotMode(false);
      setTransErr(null);
      setShowPaperNotes(true);
    } catch {
      setTransErr(tr('截图失败'));
    }
  };

  const onScreenshotPointerCancel = (event: PointerEvent) => {
    if (screenshotDrag.current?.pointerId !== event.pointerId) return;
    screenshotDrag.current = null;
    setScreenshotRect(null);
  };

  const createHighlight = async (color: HighlightColor, withNote: boolean) => {
    if (!pending || load.kind !== 'ready') return;
    const ann: Annotation = {
      id: newId(),
      page: pending.page,
      color,
      decoration: markMode,
      quote: pending.quote,
      prefix: pending.prefix,
      suffix: pending.suffix,
      start: pending.start,
      rects: pending.rects,
      note: '',
      // 重排视图中的矩形是估算值：留空指纹，原版页面渲染时会按文本层重新精确定位
      fingerprint: pending.approx && !pending.trust ? '' : load.loaded.fp,
      version: docRef.current.version,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    setPending(null);
    writeTouchSelection(null);
    window.getSelection()?.removeAllRanges();
    await edit((d) => addAnnotation(d, ann));
    setFocusId(ann.id);
    // 只有“批注”需要编辑内容，才打开右侧栏；普通高亮不打扰阅读
    if (withNote) {
      if (reflow) {
        setNoteDraft(ann.id);
        setShowSide(true);
      } else {
        setPageNoteDraft(ann.id);
      }
    }
  };

  /** 拖动高亮端点结束：更新范围、原文与上下文（可撤销） */
  const adjustHl = (id: string, patch: HlPatch) => {
    void edit((d) => updateAnnotation(d, id, patch));
  };
  /** 删除高亮前确认，删除后同步到其他设备 */
  const deleteHl = async (id: string) => {
    const ok = await askConfirm({ title: tr('删除这条高亮？'), message: tr('高亮及其批注会从所有设备中移除。'), danger: true });
    if (!ok) return;
    setHlSel(null);
    setHlMenu(null);
    setPageNoteDraft(null);
    void edit((d) => removeAnnotation(d, id));
  };

  const onRendered = (page: number, pageEl: HTMLElement, layer: HTMLElement) => {
    if (load.kind !== 'ready') return;
    const fp = load.loaded.fp;
    const raw = rawText(layer);
    for (const a of liveAnnotations(docRef.current)) {
      if (a.page !== page || a.fingerprint === fp || relocating.current.has(a.id)) continue;
      relocating.current.add(a.id);
      const m = locateQuote(raw, { quote: a.quote, prefix: a.prefix, suffix: a.suffix, start: a.start });
      if (m && m.score >= 0.85) {
        const rects = rectsForOffsets(layer, pageEl, m.start, m.end);
        void store.mutate(paperId, (d) => updateAnnotation(d, a.id, { rects, start: m.start, fingerprint: fp }));
        setUnanchored((s) => without(s, a.id));
      } else {
        setUnanchored((s) => new Set(s).add(a.id));
      }
    }
  };

  const jumpTo = (page: number, yRatio: number, id: string | null) => {
    if (reflow) {
      setRfJump((j) => ({ page, id, seq: (j?.seq ?? 0) + 1 }));
      setFocusId(id);
      return;
    }
    const el = scrollRef.current;
    if (!el || load.kind !== 'ready') return;
    const idx = page - 1;
    const top = (layout.tops[idx] ?? 0) + yRatio * (layout.heights[idx] ?? 0) - 120;
    el.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    setFocusId(id);
  };

  // ---------- 手绘与文字 ----------
  const addInk = (page: number, points: [number, number][], marker: boolean) => {
    const now = Date.now();
    const p = getPrefs();
    const s: InkShape = {
      kind: 'ink',
      id: newId(),
      page,
      color: marker ? p.markerColor : p.penColor,
      points,
      ...(marker ? { marker: true } : {}),
      createdAt: now,
      updatedAt: now,
    };
    void edit((d) => addShape(d, s));
  };

  const commitDraft = (text: string) => {
    const dr = draft;
    setDraft(null);
    if (!dr) return;
    const now = Date.now();
    const s: TextShape = {
      kind: 'text', id: newId(), page: dr.page, x: dr.x, y: dr.y, w: 0.32, size: 0.017,
      color: getPrefs().penColor, text, createdAt: now, updatedAt: now,
    };
    void edit((d) => addShape(d, s));
  };

  const updateText = (id: string, text: string) => void edit((d) => updateShape(d, id, { text }));
  const deleteShape = (id: string) => void edit((d) => removeShape(d, id));
  const updateTextGeom = (id: string, g: { x: number; y: number; w: number }) => void edit((d) => updateShape(d, id, g));

  // ---------- 元数据 ----------
  const setMeta = (patch: Partial<Pick<PaperDoc, 'title' | 'authors' | 'tags'>>) =>
    store.mutate(paperId, (d) => {
      let n = d;
      for (const [k, v] of Object.entries(patch)) n = setField(n, k as 'title' | 'authors' | 'tags', v as never);
      return n;
    });

  const changeVersion = async (raw: string) => {
    let v: string;
    try {
      v = normalizeVersion(raw);
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
      return;
    }
    const d = docRef.current;
    if (v === d.version) return;
    const ax = d.id.startsWith('arxiv-') ? d.id.slice(6).replace('_', '/') : null;
    await store.mutate(paperId, (x) => {
      let n = setField(x, 'version', v);
      if (ax) n = setField(n, 'url', withVersion(arxivRef(ax, v), v).pdfUrl);
      return n;
    });
  };

  const onAttachLocal = async (file: File) => {
    try {
      await importLocalPdf(file, pdfCache, paperId, docRef.current.version);
      setReloadKey((k) => k + 1);
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    }
  };

  // ---------- AI 翻译 ----------
  const checkAi = async () => {
    const cfg = getAiConfig();
    setAiReady(!!cfg.baseUrl && !!cfg.model && (await hasAiKey(idb)));
  };
  useEffect(() => {
    void checkAi();
    window.addEventListener(AI_CHANGED_EVENT, checkAi);
    return () => window.removeEventListener(AI_CHANGED_EVENT, checkAi);
  }, [paperId]);

  // 离开阅读页时停止翻译（已完成的页面都已缓存，之后可以继续）
  useEffect(() => () => transAbort.current?.abort(), [paperId]);

  // 打开论文时读取本地缓存的译文（按当前目标语言）
  const loadedPdf = load.kind === 'ready' ? load.loaded.pdf : null;
  useEffect(() => {
    if (!loadedPdf) return;
    let cancelled = false;
    const lang = resolveTargetLang(getAiConfig());
    void (async () => {
      const found: Record<number, TransBlock[]> = {};
      for (let n = 1; n <= loadedPdf.numPages; n++) {
        const blocks = await loadPageTranslation(idb, doc.id, doc.version, lang, n);
        if (cancelled) return;
        if (blocks) found[n] = blocks;
      }
      if (!cancelled) setTrans(found);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadedPdf, doc.id, doc.version]);

  // ---------- 译文中的高亮位置 ----------
  // 先用启发式立即给出位置；配置了 AI 时再请模型精确对齐（结果缓存在本机）
  const annsKey = liveAnnotations(doc).map((a) => `${a.id}:${a.updatedAt}:${a.color}:${a.decoration}:${a.note}`).join('|');
  useEffect(() => {
    if (!loadedPdf || !showTrans || !Object.keys(trans).length) {
      setTransMarks({});
      return;
    }
    let cancelled = false;
    const all = liveAnnotations(docRef.current);
    const lang = resolveTargetLang(getAiConfig());
    void (async () => {
      const result: Record<number, { byK: Map<number, TransMarkSpan[]>; byBlock: Map<number, TransMarkSpan[]> }> = {};
      const reqs: AlignReq[] = [];
      for (const [pg, tbs] of Object.entries(trans)) {
        const n = Number(pg);
        const pageAnns = all.filter((a) => a.page === n);
        if (!pageAnns.length || !tbs.length) continue;
        const layout = await pageLayout(loadedPdf, n);
        if (cancelled) return;
        const tmap = transByBlock(layout, tbs);
        const pm = { byK: new Map<number, TransMarkSpan[]>(), byBlock: new Map<number, TransMarkSpan[]>() };
        for (const a of pageAnns) {
          const m = locateQuote(layout.raw, { quote: a.quote, prefix: a.prefix, suffix: a.suffix, start: a.start });
          if (!m) continue;
          for (const [i, { tb, k }] of tmap) {
            const rs = rangesInBlock(layout.blocks[i], m.start, m.end);
            if (!rs.length) continue;
            const src = layout.blocks[i].text;
            const cs = rs[0][0];
            const ce = rs[rs.length - 1][1];
            const key = alignCacheKey(doc.id, doc.version, lang, n, i, cs, ce, tb.t);
            let span: Span | null = await loadAligned(idb, key);
            if (cancelled) return;
            if (!span) {
              span = heuristicAlign(src, cs, ce, tb.t);
              if (aiReady && !alignTried.current.has(key)) reqs.push({ key, src, cs, ce, tr: tb.t });
            }
            const mark = { id: a.id, ts: span.ts, te: span.te };
            pm.byK.set(k, [...(pm.byK.get(k) ?? []), mark]);
            pm.byBlock.set(i, [...(pm.byBlock.get(i) ?? []), mark]);
          }
        }
        if (pm.byK.size) result[n] = pm;
      }
      if (cancelled) return;
      setTransMarks(result);
      if (!reqs.length) return;
      const key = await loadAiKey(idb);
      if (!key || cancelled) return;
      for (const r of reqs) alignTried.current.add(r.key);
      let changed = false;
      for (let i = 0; i < reqs.length; i += 8) {
        try {
          const got = await aiAlign(getAiConfig(), key, reqs.slice(i, i + 8));
          for (const [k, span] of got) {
            await saveAligned(idb, k, span);
            changed = true;
          }
        } catch {
          /* 对齐失败时保留启发式位置 */
        }
      }
      if (changed && !cancelled) setAlignTick((t) => t + 1);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadedPdf, trans, showTrans, annsKey, aiReady, alignTick]);

  const startTranslate = async () => {
    if (!loadedPdf || transAbort.current) return;
    const cfg = getAiConfig();
    const key = await loadAiKey(idb);
    if (!key) return setTransErr(tr('尚未设置 API Key'));
    setTransErr(null);
    const ctrl = new AbortController();
    transAbort.current = ctrl;
    setShowTrans(true);
    setTransJob({ done: Object.keys(trans).length, total: loadedPdf.numPages });
    try {
      const res = await translatePaper({
        pdf: loadedPdf,
        idb,
        paperId: doc.id,
        version: doc.version,
        cfg,
        apiKey: key,
        signal: ctrl.signal,
        title: displayTitle(doc),
        startPage: currentPage,
        onPage: (n, blocks) => setTrans((m) => ({ ...m, [n]: blocks })),
        onProgress: (done, total) => setTransJob({ done, total }),
      });
      if (res.failed.length) {
        setTransErr(tr('{n} 页翻译失败，可点“继续翻译”重试', { n: res.failed.length }) + (res.lastError ? `：${res.lastError}` : ''));
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) setTransErr(e instanceof Error ? e.message : String(e));
    } finally {
      transAbort.current = null;
      setTransJob(null);
    }
  };

  const retranslate = async () => {
    if (!loadedPdf || transAbort.current) return;
    const ok = await askConfirm({
      title: tr('重新翻译这篇论文？'),
      message: tr('已有译文会被删除，然后重新调用 AI 翻译整篇论文。'),
      confirmLabel: tr('重新翻译'),
    });
    if (!ok) return;
    await clearPaperTranslation(idb, doc.id, doc.version, resolveTargetLang(getAiConfig()), loadedPdf.numPages);
    setTrans({});
    // 等状态清空后再开始，避免进度从旧数值起算
    setTimeout(() => void startTranslate(), 0);
  };
  const transPages = Object.keys(trans).length;
  const hasTrans = transPages > 0;
  const transComplete = !!loadedPdf && transPages >= loadedPdf.numPages;

  // annsKey 已在上方按内容生成：用它稳定引用，避免每次渲染都产生新数组，
  // 否则 HtmlReflow 的重建 effect 会在拖选途中被触发、打断浏览器原生选区。
  const anns = useMemo(
    () => liveAnnotations(doc).sort((a, b) => a.page - b.page || a.start - b.start),
    [doc, annsKey],
  );
  const shapes = liveShapes(doc).sort((a, b) => a.page - b.page || a.createdAt - b.createdAt);
  const loaded = load.kind === 'ready' ? load.loaded : null;
  const pageCount = loaded?.pdf.numPages ?? doc.progress.pages;

  return (
    <div class="reader" data-tool={tool} data-focus={focus ? 'true' : undefined} data-screenshot={screenshotMode ? 'true' : undefined}>
      {focus && (
        <button class="focus-exit" onClick={() => setFocus(false)} title={tr('退出专注')} aria-label={tr('退出专注')}>
          <Icon name="close" size={14} />
        </button>
      )}
      {!focus && <TopBar
        tabs={tabs}
        activeId={paperId}
        onSwitchTab={onSwitchTab}
        onCloseTab={onCloseTab}
        onNewTab={onNewTab}
        onReorderTabs={onReorderTabs}
        page={currentPage}
        pages={pageCount}
        zoomLabel={reflow ? `${prefs.reflowFont}` : zoom === 1 ? tr('适宽') : `${Math.round(zoom * 100)}%`}
        onBack={onNewTab}
        onZoomIn={() => (reflow ? setPrefs({ reflowFont: Math.min(30, prefs.reflowFont + 1) }) : zoomCenter(zoomRef.current * 1.25))}
        onZoomOut={() => (reflow ? setPrefs({ reflowFont: Math.max(12, prefs.reflowFont - 1) }) : zoomCenter(zoomRef.current / 1.25))}
        onFit={() => (reflow ? setPrefs({ reflowFont: 18 }) : zoomCenter(1))}
        reflow={reflow}
        onToggleView={toggleView}
        sidebarOpen={showSide}
        onToggleSide={() => {
          setShowSide((s) => !s);
          setPrefs({ sidebar: !showSide });
        }}
        paperNoteOpen={showPaperNotes}
        onTogglePaperNote={() => setShowPaperNotes((v) => !v)}
        onOpenSettings={onOpenSettings}
        onFocus={() => setFocus(true)}
        toolsOpen={toolsOpen}
        onToggleTools={() => {
          const v = !toolsOpen;
          setToolsOpen(v);
          if (!v) setTool('select');
          try { localStorage.setItem('paper-reader.toolsHidden', v ? '0' : '1'); } catch { /* ignore */ }
        }}
        ai={
          aiReady ? (
            transJob ? (
              <button class="ghost small" onClick={() => transAbort.current?.abort()} title={tr('停止翻译')}>
                {tr('翻译中 {done}/{total}', { done: transJob.done, total: transJob.total })}
              </button>
            ) : (
              <>
                {hasTrans && (
                  <button class="ghost small" onClick={() => setShowTrans((v) => !v)} title={tr('切换译文与原文')}>
                    {showTrans ? tr('查看原文') : tr('查看译文')}
                  </button>
                )}
                {!transComplete ? (
                  <button class="ghost small" onClick={() => void startTranslate()} title={hasTrans ? tr('翻译剩余的页面') : tr('用 AI 翻译整篇论文')}>
                    {hasTrans ? tr('继续翻译 {done}/{total}', { done: transPages, total: loadedPdf?.numPages ?? 0 }) : tr('翻译')}
                  </button>
                ) : (
                  <button class="ghost small" onClick={() => void retranslate()} title={tr('删除译文并重新翻译')}>{tr('重译')}</button>
                )}
              </>
            )
          ) : null
        }
      />}

      {newVersion && (
        <div class="banner">
          <span>{tr('arXiv 有新版本 {v}', { v: newVersion })}</span>
          <div class="grow" />
          <button class="ghost small" onClick={() => setNewVersion(null)}>{tr('忽略')}</button>
          <button class="small" onClick={() => { void changeVersion(newVersion); setNewVersion(null); }}>{tr('切换')}</button>
        </div>
      )}

      {transErr && (
        <div class="banner">
          <span class="error">{transErr}</span>
          <div class="grow" />
          <button class="ghost small" onClick={() => setTransErr(null)}>{tr('忽略')}</button>
        </div>
      )}

      <div class="body">
        <div class="stage">
        {reflow && loaded && arxivHtml && !preferPdfReflow && !(showTrans && hasTrans) && (
          <HtmlReflow
            doc={arxivHtml}
            pdf={loaded.pdf}
            anns={anns}
            focusId={focusId}
            fontSize={prefs.reflowFont}
            jump={rfJump}
            onSelect={onReflowSelect}
            onAnchorFail={() => setTransErr(tr('所选文字在 PDF 中找不到对应位置（例如含公式），换个范围试试'))}
            onUsePdf={() => setPreferPdfReflow(true)}
            onTapHl={(id, x, top, bottom) => {
              setPending(null);
              setFocusId(id);
              setRfHl({ id, x, y: bottom + 120 < window.innerHeight ? bottom + 8 : Math.max(8, top - 112) });
            }}
          />
        )}
        {reflow && loaded && !(arxivHtml && !preferPdfReflow && !(showTrans && hasTrans)) && (
          <Reflow
            topBar={arxivHtml ? (
              <div class="rf-source">
                <span>{showTrans && hasTrans ? tr('显示译文时使用 PDF 重排') : tr('PDF 重排')}</span>
                {!(showTrans && hasTrans) && <button class="ghost small" onClick={() => setPreferPdfReflow(false)}>{tr('改用 arXiv HTML 版')}</button>}
              </div>
            ) : arxivHtmlBlocked ? (
              <div class="rf-source">
                <span>{tr('无法直接读取 arXiv HTML 版，可在设置中配置 PDF 代理后使用')}</span>
              </div>
            ) : undefined}
            pdf={loaded.pdf}
            pages={loaded.pdf.numPages}
            anns={anns}
            trans={trans}
            showTrans={showTrans}
            marks={Object.fromEntries(Object.entries(transMarks).map(([k, v]) => [k, v.byBlock]))}
            focusId={focusId}
            fontSize={prefs.reflowFont}
            lang={resolveTargetLang(getAiConfig())}
            startPage={currentPage === 1 ? doc.progress.page || 1 : currentPage}
            jump={rfJump}
            onPage={onReflowPage}
            onSelect={onReflowSelect}
            onTapHl={(id, x, top, bottom) => {
              setPending(null);
              setFocusId(id);
              setRfHl({ id, x, y: bottom + 120 < window.innerHeight ? bottom + 8 : Math.max(8, top - 112) });
            }}
          />
        )}
        <div
          class={screenshotMode ? 'viewer screenshot-active' : 'viewer'}
          style={reflow && loaded ? { display: 'none' } : undefined}
          ref={scrollRef}
          onScroll={onScroll}
          onMouseUp={onMouseUp}
          onPointerDown={onScreenshotPointerDown}
          onPointerMove={onScreenshotPointerMove}
          onPointerUp={onScreenshotPointerUp}
          onPointerCancel={onScreenshotPointerCancel}
        >
          {load.kind === 'loading' && (
            <div class="status">
              <p>{tr('正在打开')}</p>
              <span class="muted small">
                {load.total ? `${Math.round(((load.done ?? 0) / load.total) * 100)}%` : tr('直接从原站读取，不经过任何第三方服务器')}
              </span>
            </div>
          )}

          {load.kind === 'error' && (
            <div class="status">
              <p class="error">{load.message}</p>
              <div class="row center">
                <button class="ghost" onClick={() => setReloadKey((k) => k + 1)}>{tr('重试')}</button>
                <label class="file-btn">
                  {tr('选择本地 PDF')}
                  <input type="file" accept="application/pdf,.pdf" hidden onChange={(e) => {
                    const f = (e.target as HTMLInputElement).files?.[0];
                    if (f) void onAttachLocal(f);
                  }} />
                </label>
                {doc.sourceUrl && <a class="ghost btn" href={doc.sourceUrl} target="_blank" rel="noreferrer noopener">{tr('原文')}</a>}
              </div>
            </div>
          )}

          {loaded && (
            <div class="pages" ref={pagesRef} style={{ height: `${layout.total}px`, minWidth: `${maxPageW + pageExtra}px` }}>
              {loaded.sizes.map((_, i) => (
                <PdfPage
                  key={i}
                  pdf={loaded.pdf}
                  num={i + 1}
                  top={layout.tops[i]}
                  width={layout.widths[i]}
                  height={layout.heights[i]}
                  scale={scale}
                  scrollRef={scrollRef}
                  sideRoom={sideRoom}
                  ink={inkOn}
                  trans={showTrans ? trans[i + 1] ?? null : null}
                  transMarks={showTrans ? transMarks[i + 1]?.byK ?? null : null}
                  anns={anns.filter((a) => a.page === i + 1)}
                  shapes={shapes.filter((s) => s.page === i + 1)}
                  unanchored={unanchored}
                  focusId={focusId}
                  tool={tool}
                  penColor={prefs.penColor}
                  markerColor={prefs.markerColor}
                  draft={draft}
                  touchSelection={touchSelection?.page === i + 1 ? touchSelection : null}
                  showTouchSelectionHandles={touchSelection?.page === i + 1}
                  onRendered={onRendered}
                  onAddInk={addInk}
                  onStartText={(page, x, y) => setDraft({ page, x, y })}
                  onCommitDraft={commitDraft}
                  onCancelDraft={() => setDraft(null)}
                  onUpdateText={updateText}
                  onUpdateTextGeom={updateTextGeom}
                  onDeleteShape={deleteShape}
                  selectedId={hlSel}
                  onSelectHl={(id, pageEl, rects) => {
                    setHlSel(id);
                    setPending(null);
                    writeTouchSelection(null);
                    const a = pageEl && rects ? anchorsForRects(pageEl, rects) : null;
                    setHlMenu(a && pageEl && rects ? { ...a, pageEl, rects } : null);
                  }}
                  noteEditingId={pageNoteDraft}
                  onEditNote={setPageNoteDraft}
                  onSaveNote={(id, note) => {
                    setPageNoteDraft(null);
                    void edit(d => updateAnnotation(d, id, { note }));
                  }}
                  onAdjustHl={adjustHl}
                  onDeleteHl={deleteHl}
                />
              ))}
            </div>
          )}

        </div>
        {!reflow && !focus && toolsOpen && <FloatingTools
          tool={tool}
          onTool={setTool}
          color={tool === 'marker' ? prefs.markerColor : prefs.penColor}
          palette={tool === 'marker' ? MARKER_COLORS : PEN_COLORS}
          canUndo={history.undo > 0}
          canRedo={history.redo > 0}
          onUndo={undo}
          onRedo={redo}
          onColor={(c: InkColor) => setPrefs(tool === 'marker' ? { markerColor: c } : { penColor: c })}
        />}
        </div>

        {showSide && !focus && (
          <aside class="side">
            <section class="cite">
              <EditableText cls="cite-title" label={tr('标题')} value={doc.title} placeholder={tr('未识别到标题')} onSave={(v) => setMeta({ title: v })} />
              <EditableText cls="cite-authors" label={tr('作者')} value={doc.authors} placeholder={tr('添加作者')} onSave={(v) => setMeta({ authors: v })} />
              <div class="cite-line">
                <span class="cite-source">{sourceLabel(doc)}</span>
                <EditableText cls="cite-version" label={tr('版本')} value={doc.version} placeholder={tr('最新版')} onSave={(v) => void changeVersion(v)} />
              </div>
              <TagEditor tags={doc.tags} onChange={(tags) => void setMeta({ tags })} />
              {doc.url === '' && <p class="cite-note">{tr('本机文件：笔记会同步，PDF 需在每台设备上单独打开。')}</p>}
            </section>

            <section class="notes-section">
              <div class="section-head">
                <span>{tr('笔记')}</span>
                <span class="count">{anns.length + shapes.length}</span>
              </div>
              {anns.length + shapes.length === 0 && (
                <p class="empty-note">{tr('选中文字即可高亮或写批注；也可以用文字、画笔工具直接在页面上书写。')}</p>
              )}
              <ul class="notes">
                {marginItems(anns, shapes).map((it) =>
                  it.kind === 'ann' ? (
                    <NoteItem
                      key={it.a.id}
                      ann={it.a}
                      focused={focusId === it.a.id}
                      unanchored={unanchored.has(it.a.id)}
                      autoEdit={noteDraft === it.a.id}
                      onJump={() => jumpTo(it.a.page, rectsTop(it.a.rects), it.a.id)}
                      onSave={(patch) => edit((d) => updateAnnotation(d, it.a.id, patch))}
                      onDelete={() => edit((d) => removeAnnotation(d, it.a.id))}
                      onEdited={() => setNoteDraft(null)}
                    />
                  ) : (
                    <ShapeItem
                      key={it.s.id}
                      shape={it.s}
                      onJump={() => jumpTo(it.s.page, it.s.kind === 'text' ? it.s.y : shapeTop(it.s), it.s.id)}
                      onDelete={() => deleteShape(it.s.id)}
                    />
                  ),
                )}
              </ul>
            </section>
          </aside>
        )}
      </div>
      {screenshotMode && (
        <div class="paper-screenshot-layer" aria-live="polite">
          <div class="paper-screenshot-hint">
            <span>{tr('拖动框选论文区域')}</span>
            <button type="button" class="ghost small" onClick={cancelPaperScreenshot}>{tr('取消截图')}</button>
          </div>
          {screenshotRect && (
            <div
              class="paper-screenshot-selection"
              style={{
                left: `${screenshotRect.left}px`,
                top: `${screenshotRect.top}px`,
                width: `${screenshotRect.width}px`,
                height: `${screenshotRect.height}px`,
              }}
            />
          )}
        </div>
      )}
      {pending && tool === 'select' && (
        <div
          class="selection-bar"
          style={{
            top: `${selectionBarTop(pending.anchorTop, pending.anchorBottom)}px`,
            left: `${Math.max(Math.min(220, window.innerWidth / 2), Math.min(window.innerWidth - Math.min(220, window.innerWidth / 2), pending.anchorLeft))}px`,
          }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <div class="selection-modes" role="group" aria-label={tr('标记模式')}>
            <button type="button" class={`selection-mode ${markMode === 'highlight' ? 'on' : ''}`} aria-pressed={markMode === 'highlight'} onClick={() => setMarkMode('highlight')} title={tr('高亮')} aria-label={tr('高亮')}><Icon name="marker" size={18} /></button>
            <button type="button" class={`selection-mode ${markMode === 'underline' ? 'on' : ''}`} aria-pressed={markMode === 'underline'} onClick={() => setMarkMode('underline')} title={tr('下划线')} aria-label={tr('下划线')}><Icon name="underline" size={18} /></button>
          </div>
          <span class="sel-sep" />
          {HIGHLIGHT_COLORS.map((c) => (
            <button class={`swatch ${c}`} title={colorName(c)} aria-label={tr('{color}{mode}', { color: colorName(c), mode: tr(markMode === 'underline' ? '下划线' : '高亮') })} onClick={() => createHighlight(c, false)} />
          ))}
          <span class="sel-sep" />
          <button class="ghost small on-dark" onClick={copySelectedText} title={tr('复制')} aria-label={tr('复制')}><Icon name="copy" size={18} /></button>
          <button class="ghost small on-dark" onClick={() => void addSelectedTextToPaperNotes()} title={tr('添加到论文笔记')} aria-label={tr('添加到论文笔记')}><Icon name="notebook" size={18} /></button>
          <button class="ghost small on-dark" onClick={() => createHighlight(prefs.color, true)} title={tr('批注')} aria-label={tr('批注')}><Icon name="comment" size={18} /></button>
        </div>
      )}
      {hlMenu && hlSel && !pending && !reflow && tool === 'select' && (() => {
        const a = anns.find(x => x.id === hlSel);
        if (!a) return null;
        return (
          <div class="selection-bar pdf-mark-menu" style={{
            top: `${selectionBarTop(hlMenu.top, hlMenu.bottom)}px`,
            left: `${Math.max(Math.min(220, window.innerWidth / 2), Math.min(window.innerWidth - Math.min(220, window.innerWidth / 2), hlMenu.left))}px`,
          }} onMouseDown={e => e.preventDefault()}>
            <div class="selection-modes" role="group" aria-label={tr('标记模式')}>
              {(['highlight', 'underline'] as const).map(decoration => (
                <button class={`selection-mode ${(a.decoration ?? 'highlight') === decoration ? 'on' : ''}`}
                  aria-label={tr(decoration === 'highlight' ? '高亮' : '下划线')}
                  aria-pressed={(a.decoration ?? 'highlight') === decoration}
                  onClick={() => void edit(d => updateAnnotation(d, a.id, { decoration }))}>
                  <Icon name={decoration === 'highlight' ? 'marker' : 'underline'} size={18} />
                </button>
              ))}
            </div>
            {HIGHLIGHT_COLORS.map(color => <button class={`swatch ${color}${a.color === color ? ' on' : ''}`} aria-label={colorName(color)} title={colorName(color)} onClick={() => void edit(d => updateAnnotation(d, a.id, { color }))} />)}
            <button class="ghost small on-dark" aria-label={tr('批注')} title={tr('批注')} onClick={() => { setPageNoteDraft(a.id); setHlMenu(null); setHlSel(null); }}><Icon name="comment" size={18} /></button>
            <button class="ghost small on-dark" aria-label={tr('删除')} title={tr('删除')} onClick={() => void deleteHl(a.id)}><Icon name="trash" size={18} /></button>
            <button class="ghost small on-dark" aria-label={tr('关闭')} onClick={() => { setHlSel(null); setHlMenu(null); }}><Icon name="close" size={18} /></button>
          </div>
        );
      })()}
      {rfHl && reflow && (() => {
        const a = anns.find((x) => x.id === rfHl.id);
        if (!a) return null;
        return (
          <div
            class="selection-bar"
            style={{
              top: `${rfHl.y}px`,
              left: `${Math.max(Math.min(200, window.innerWidth / 2), Math.min(window.innerWidth - Math.min(200, window.innerWidth / 2), rfHl.x))}px`,
            }}
          >
            {HIGHLIGHT_COLORS.map((c) => (
              <button class={`swatch ${c}${a.color === c ? ' on' : ''}`} title={colorName(c)} aria-label={colorName(c)} onClick={() => void edit((d) => updateAnnotation(d, a.id, { color: c }))} />
            ))}
            <span class="sel-sep" />
            <button class="ghost small on-dark" onClick={() => { setNoteDraft(a.id); setShowSide(true); setRfHl(null); }} title={tr('批注')} aria-label={tr('批注')}><Icon name="comment" size={18} /></button>
            <button class="ghost small on-dark" onClick={() => { setRfHl(null); void deleteHl(a.id); }} title={tr('删除')} aria-label={tr('删除')}><Icon name="trash" size={18} /></button>
            <button class="ghost small on-dark" onClick={() => setRfHl(null)} aria-label={tr('关闭')}>×</button>
          </div>
        );
      })()}
      {showPaperNotes && (
        <PaperNotes
          title={displayTitle(doc)}
          initialHtml={doc.paperNote ?? ''}
          onSave={(html) => store.mutate(paperId, (d) => setPaperNote(d, html))}
          onClose={() => setShowPaperNotes(false)}
          onScreenshot={startPaperScreenshot}
        />
      )}
    </div>
  );
}

/** 笔记按页面顺序排列：同一页内按纵向位置。 */
function marginItems(anns: Annotation[], shapes: Shape[]) {
  type Item = { kind: 'ann'; a: Annotation; page: number; top: number } | { kind: 'shape'; s: Shape; page: number; top: number };
  const items: Item[] = [
    ...anns.map((a) => ({ kind: 'ann' as const, a, page: a.page, top: rectsTop(a.rects) })),
    ...shapes.map((s) => ({ kind: 'shape' as const, s, page: s.page, top: s.kind === 'text' ? s.y : shapeTop(s) })),
  ];
  return items.sort((x, y) => x.page - y.page || x.top - y.top);
}

function NoteItem(props: {
  ann: Annotation;
  focused: boolean;
  unanchored: boolean;
  autoEdit: boolean;
  onJump: () => void;
  onSave: (patch: Partial<Omit<Annotation, 'id'>>) => void;
  onDelete: () => void;
  onEdited: () => void;
}) {
  const { ann: a } = props;
  const [note, setNote] = useState(a.note);
  const [editing, setEditing] = useState(props.autoEdit);
  useEffect(() => setNote(a.note), [a.note]);
  useEffect(() => {
    if (props.autoEdit) setEditing(true);
  }, [props.autoEdit]);
  return (
    <li class={`note c-${a.color} ${props.focused ? 'focused' : ''}`} id={`ann-${a.id}`}>
      <button class="note-page" onClick={props.onJump} title={tr('跳到第 {page} 页', { page: a.page })} aria-label={tr('跳到第 {page} 页', { page: a.page })}>
        {a.page}
      </button>
      <div class="note-main">
        <blockquote onClick={props.onJump}>{a.quote.length > 240 ? `${a.quote.slice(0, 240)}…` : a.quote}</blockquote>
        {editing ? (
          <textarea
            value={note}
            autoFocus
            rows={2}
            placeholder={tr('写下批注')}
            aria-label={tr('批注')}
            onInput={(e) => setNote((e.target as HTMLTextAreaElement).value)}
            onBlur={() => {
              if (note !== a.note) props.onSave({ note });
              setEditing(false);
              props.onEdited();
            }}
          />
        ) : a.note ? (
          <div class="note-body" onClick={() => setEditing(true)}>{a.note}</div>
        ) : null}
        {props.unanchored && <p class="warn" title={tr('PDF 版本可能不同，原文位置未能精确匹配')}>{tr('位置待确认')}</p>}
      </div>
      <div class="note-actions">
        {!a.note && !editing && (
          <button class="icon-btn tiny" title={tr('写批注')} aria-label={tr('写批注')} onClick={() => setEditing(true)}>
            <Icon name="edit" size={12} />
          </button>
        )}
        <button
          class="icon-btn tiny"
          title={tr('删除')}
          aria-label={tr('删除批注')}
          onClick={async () => (await askConfirm({ title: tr('删除这条批注？'), message: tr('批注及其高亮会从所有设备中移除。'), danger: true })) && props.onDelete()}
        >
          <Icon name="close" size={12} />
        </button>
      </div>
    </li>
  );
}

function ShapeItem({ shape, onJump, onDelete }: { shape: Shape; onJump: () => void; onDelete: () => void }) {
  const kind = shape.kind === 'text' ? tr('文字') : shape.marker ? tr('荧光笔') : tr('画笔');
  const text = shape.kind === 'text' ? shape.text : '';
  return (
    <li class="note shape">
      <button class="note-page" onClick={onJump} title={tr('跳到第 {page} 页', { page: shape.page })} aria-label={tr('跳到第 {page} 页', { page: shape.page })}>
        {shape.page}
      </button>
      <div class="note-main">
        <p class="shape-kind">{kind}</p>
        {text && <div class="shape-label">{text.length > 120 ? `${text.slice(0, 120)}…` : text}</div>}
      </div>
      <button
        class="icon-btn tiny note-actions"
        title={tr('删除')}
        aria-label={tr('删除')}
        onClick={async () => (await askConfirm({ title: tr('删除这项{kind}标注？', { kind }), message: tr('删除后会从所有设备中移除。'), danger: true })) && onDelete()}
      >
        <Icon name="close" size={12} />
      </button>
    </li>
  );
}

function shapeTop(s: Shape): number {
  if (s.kind !== 'ink' || s.points.length === 0) return 0;
  return Math.min(...s.points.map((p) => p[1]));
}

// ---------- 工具 ----------

function usePrefs() {
  const [p, setP] = useState(getPrefs());
  useEffect(() => subscribePrefs(() => setP(getPrefs())), []);
  return p;
}

function fitScale(sizes: { w: number }[], width: number, side: number): number {
  const w = sizes[0]?.w || 612;
  return Math.max(0.5, Math.min(3, (width - 48 - 2 * side) / w));
}

function round3(n: number) {
  return Math.round(n * 1000) / 1000;
}

function rectsTop(rects: { y: number }[]) {
  return rects.length ? Math.min(...rects.map((r) => r.y)) : 0;
}

function without(s: Set<string>, id: string) {
  const n = new Set(s);
  n.delete(id);
  return n;
}

function colorName(c: HighlightColor) {
  return { yellow: tr('黄色'), green: tr('绿色'), blue: tr('蓝色'), pink: tr('粉色'), purple: tr('紫色') }[c];
}

