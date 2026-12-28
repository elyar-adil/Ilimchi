import { tr } from '../core/i18n';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { moveTab } from '../core/tabs';
import { Icon, type IconName } from './icons';
import { INK_HEX, type InkColor } from '../core/types';

export type Tool = 'select' | 'text' | 'pen' | 'marker' | 'eraser';

const TOOLS: { id: Tool; icon: IconName; label: string }[] = [
  { id: 'select', icon: 'select', label: tr('选择') },
  { id: 'text', icon: 'text', label: tr('文字') },
  { id: 'pen', icon: 'pen', label: tr('画笔') },
  { id: 'marker', icon: 'marker', label: tr('荧光笔') },
  { id: 'eraser', icon: 'eraser', label: tr('橡皮') },
];

export interface TabItem {
  id: string;
  title: string;
}

interface TopProps {
  /** 已打开的论文标签页；当前论文由 activeId 标识。 */
  tabs: TabItem[];
  activeId: string;
  onSwitchTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onNewTab: () => void;
  /** 拖动排序后回传新的标签顺序 */
  onReorderTabs: (ids: string[]) => void;
  page: number;
  pages: number;
  zoomLabel: string;
  onBack: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFit: () => void;
  sidebarOpen: boolean;
  onToggleSide: () => void;
  paperNoteOpen: boolean;
  onTogglePaperNote: () => void;
  onOpenSettings: () => void;
  /** 专注模式：隐藏所有界面，只留正文 */
  onFocus: () => void;
  /** 标注工具条的显示开关（重排视图下没有工具条，不显示开关） */
  toolsOpen: boolean;
  onToggleTools: () => void;
  /** 是否处于重排视图 */
  reflow: boolean;
  onToggleView: () => void;
  /** AI 功能入口（仅在配置好 AI 后出现） */
  ai?: ComponentChildren;
}

interface StripProps {
  tabs: TabItem[];
  /** 当前论文；在论文库里没有激活标签时为 null */
  activeId: string | null;
  onSwitchTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  /** 拖动排序后回传新的标签顺序 */
  onReorderTabs: (ids: string[]) => void;
  /** 提供时在末尾显示「新建标签页」按钮 */
  onNewTab?: () => void;
}

/** 标签条：切换、关闭、拖动排序。阅读器顶栏与论文库顶栏共用。 */
export function TabStrip(p: StripProps) {
  const stripRef = useRef<HTMLDivElement>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const dragRef = useRef<{ id: string; startX: number; active: boolean } | null>(null);
  const suppressClick = useRef(false);
  const tabsRef = useRef(p.tabs);
  tabsRef.current = p.tabs;
  const reorderRef = useRef(p.onReorderTabs);
  reorderRef.current = p.onReorderTabs;

  // Feather only the edges that actually hide more tabs. The fade width
  // follows the remaining scroll distance, so the first/last tab is crisp
  // when fully visible. Use an alpha mask rather than a tinted overlay,
  // which keeps the paper silhouette consistent in both themes.
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const update = () => {
      const remaining = Math.max(0, strip.scrollWidth - strip.clientWidth);
      const left = Math.max(0, Math.min(remaining, strip.scrollLeft));
      const maxFade = Math.min(24, strip.clientWidth / 4);
      strip.style.setProperty('--tab-fade-left', `${Math.min(maxFade, left)}px`);
      strip.style.setProperty('--tab-fade-right', `${Math.min(maxFade, remaining - left)}px`);
    };
    update();
    strip.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(strip);
    for (const child of Array.from(strip.children)) observer?.observe(child);
    return () => {
      strip.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      observer?.disconnect();
    };
  }, [p.tabs.length, !!p.onNewTab]);

  const beginDrag = (e: PointerEvent, id: string) => {
    suppressClick.current = false;
    // 触屏保留横向滚动，只有鼠标与笔可以拖动排序
    if (e.pointerType === 'touch' || e.button !== 0) return;
    dragRef.current = { id, startX: e.clientX, active: false };
  };

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (!d.active) {
        if (Math.abs(e.clientX - d.startX) < 5) return;
        d.active = true;
        setDragId(d.id);
      }
      const strip = stripRef.current;
      if (!strip) return;
      const box = strip.getBoundingClientRect();
      if (e.clientX < box.left + 24) strip.scrollLeft -= 16;
      else if (e.clientX > box.right - 24) strip.scrollLeft += 16;
      const nodes = [...strip.querySelectorAll<HTMLElement>('.tab')];
      if (nodes.length === 0) return;
      let to = nodes.length - 1;
      for (let i = 0; i < nodes.length; i++) {
        const r = nodes[i].getBoundingClientRect();
        if (e.clientX < r.left + r.width / 2) {
          to = i;
          break;
        }
      }
      const ids = tabsRef.current.map((t) => t.id);
      const next = moveTab(ids, d.id, to);
      if (next !== ids) reorderRef.current(next);
    };
    const onUp = () => {
      const d = dragRef.current;
      dragRef.current = null;
      if (!d) return;
      if (d.active) suppressClick.current = true;
      setDragId(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, []);

  return (
    <div class="tabstrip" role="tablist" aria-label={tr('已打开的论文')} ref={stripRef}>
      {p.tabs.map((tab) => (
        <div
          class={`tab ${tab.id === p.activeId ? 'active' : ''} ${dragId === tab.id ? 'dragging' : ''}`}
          key={tab.id}
          role="presentation"
        >
          <button
            class="tab-main"
            role="tab"
            aria-selected={tab.id === p.activeId}
            title={tab.title}
            onPointerDown={(e) => beginDrag(e, tab.id)}
            onClick={() => {
              if (suppressClick.current) {
                suppressClick.current = false;
                return;
              }
              p.onSwitchTab(tab.id);
            }}
          >
            {tab.title}
          </button>
          <button
            class="tab-close icon-btn tiny"
            title={tr('关闭标签页')}
            aria-label={tr('关闭标签页')}
            onClick={() => p.onCloseTab(tab.id)}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      ))}
      {p.onNewTab && (
        <button class="icon-btn tab-add" title={tr('新建标签页')} aria-label={tr('新建标签页')} onClick={p.onNewTab}>
          <Icon name="plus" size={14} />
        </button>
      )}
    </div>
  );
}

/** 顶部一行：返回、标签页、缩放、侧栏、设置。 */
export function TopBar(p: TopProps) {
  return (
    <header class="topbar">
      <button class="icon-btn" onClick={p.onBack} title={tr('返回论文库')} aria-label={tr('返回论文库')}>
        <Icon name="back" />
      </button>
      <TabStrip
        tabs={p.tabs}
        activeId={p.activeId}
        onSwitchTab={p.onSwitchTab}
        onCloseTab={p.onCloseTab}
        onReorderTabs={p.onReorderTabs}
        onNewTab={p.onNewTab}
      />
      {p.pages > 0 && <span class="pager">{p.page} / {p.pages}</span>}
      <button class={`icon-btn ${p.reflow ? 'on' : ''}`} onClick={p.onToggleView} title={p.reflow ? tr('原版') : tr('重排')} aria-label={tr('切换重排视图')} aria-pressed={p.reflow}>
        <Icon name="reflow" />
      </button>
      <div class="segmented" role="group" aria-label={p.reflow ? tr('字号') : tr('缩放')}>
        <button onClick={p.onZoomOut} title={p.reflow ? tr('字号减小') : tr('缩小')} aria-label={p.reflow ? tr('字号减小') : tr('缩小')}><Icon name="minus" size={14} /></button>
        <button onClick={p.onFit} title={p.reflow ? tr('默认字号') : tr('适应宽度')} class="seg-label">{p.zoomLabel}</button>
        <button onClick={p.onZoomIn} title={p.reflow ? tr('字号增大') : tr('放大')} aria-label={p.reflow ? tr('字号增大') : tr('放大')}><Icon name="plus" size={14} /></button>
      </div>
      {!p.reflow && (
        <button class={`icon-btn ${p.toolsOpen ? 'on' : ''}`} onClick={p.onToggleTools} title={p.toolsOpen ? tr('隐藏标注工具') : tr('显示标注工具')} aria-label={tr('标注工具')} aria-pressed={p.toolsOpen}>
          <Icon name="pen" />
        </button>
      )}
      <button class={`icon-btn ${p.sidebarOpen ? 'on' : ''}`} onClick={p.onToggleSide} title={tr('笔记')} aria-label={tr('显示或隐藏笔记')}>
        <Icon name="sidebar" />
      </button>
      <button class={`icon-btn ${p.paperNoteOpen ? 'on' : ''}`} onClick={p.onTogglePaperNote} title={tr('论文笔记')} aria-label={tr('打开论文笔记')} aria-pressed={p.paperNoteOpen}>
        <Icon name="notebook" />
      </button>
      {p.ai}
      <button class="icon-btn" onClick={p.onFocus} title={tr('专注阅读')} aria-label={tr('专注阅读')}>
        <Icon name="focus" />
      </button>
      <button class="icon-btn" onClick={p.onOpenSettings} title={tr('设置')} aria-label={tr('设置')}>
        <Icon name="gear" />
      </button>
    </header>
  );
}

interface FloatProps {
  tool: Tool;
  onTool: (t: Tool) => void;
  color: InkColor;
  palette: InkColor[];
  onColor: (c: InkColor) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}

/** 底部中间的浮动工具条：只在阅读区域出现。 */
export function FloatingTools(p: FloatProps) {
  return (
    <div class="float-dock">
      {(p.tool === 'pen' || p.tool === 'marker' || p.tool === 'text') && (
        <div class="float-palette" role="group" aria-label={tr('颜色')}>
          {p.palette.map((c) => (
            <button
              class={`ink-dot ${p.color === c ? 'on' : ''}`}
              style={{ '--c': INK_HEX[c] }}
              aria-label={tr('颜色 {c}', { c })}
              aria-pressed={p.color === c}
              onClick={() => p.onColor(c)}
            />
          ))}
        </div>
      )}
    <div class="float-tools" role="toolbar" aria-label={tr('标注工具')}>
      <button class="float-btn" onClick={p.onUndo} disabled={!p.canUndo} title={tr('撤销 ⌘Z')} aria-label={tr('撤销')}>
        <Icon name="undo" size={17} />
      </button>
      <button class="float-btn" onClick={p.onRedo} disabled={!p.canRedo} title={tr('重做 ⇧⌘Z')} aria-label={tr('重做')}>
        <Icon name="redo" size={17} />
      </button>
      <span class="float-sep" />
      {TOOLS.map((t) => (
        <button
          class={`float-btn ${p.tool === t.id ? 'on' : ''}`}
          aria-pressed={p.tool === t.id}
          title={t.label}
          aria-label={t.label}
          onClick={() => p.onTool(t.id)}
        >
          <Icon name={t.icon} size={18} />
        </button>
      ))}
    </div>
    </div>
  );
}
