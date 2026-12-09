import { subscribeLanguage, tr } from '../core/i18n';
import { Component, type ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { restore, signOut, unlock, type Config, type Session } from '../core/auth';
import { endSession, idb, startSession, vault } from '../core/services';
import { applyTheme, applyAppIcon, subscribePrefs } from '../core/prefs';
import type { PaperStore } from '../core/store';
import { Login, Unlock } from './login';
import { Library } from './library';
import { Reader } from './reader';
import { Settings } from './settings';
import { ConfirmHost } from './confirm';
import { navigate, paperHash, paperIdFromHash, useHash } from './nav';
import { closeTab, loadTabs, openTab, saveTabs } from '../core/tabs';
import { displayTitle } from '../core/model';
import type { TabItem } from './toolbar';

type Boot = { kind: 'loading' } | { kind: 'login' } | { kind: 'locked'; config: Config } | { kind: 'ready' };

/** 阅读页出错时不要整页白屏：给出原因并允许回到论文库。 */
class Boundary extends Component<{ children: ComponentChildren; onReset: () => void }, { error: Error | null }> {
  override state = { error: null as Error | null };

  override componentDidCatch(error: Error) {
    console.error(error);
    this.setState({ error });
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div class="center">
        <div class="crash">
          <p>{tr('这个页面出错了')}</p>
          <p class="muted small">{String(this.state.error.message || this.state.error)}</p>
          <button
            class="ghost"
            onClick={() => {
              this.setState({ error: null });
              this.props.onReset();
            }}
          >
            {tr('返回论文库')}
          </button>
        </div>
      </div>
    );
  }
}

export function App() {
  const [boot, setBoot] = useState<Boot>({ kind: 'loading' });
  const [store, setStore] = useState<PaperStore | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [tabs, setTabs] = useState<string[]>(loadTabs);
  const [storeTick, setStoreTick] = useState(0);
  const hash = useHash();
  const [, setLanguageVersion] = useState(0);

  useEffect(() => {
    const applyAppearance = () => {
      applyTheme();
      applyAppIcon();
    };
    applyAppearance();
    return subscribePrefs(applyAppearance);
  }, []);

  useEffect(() => subscribeLanguage(() => setLanguageVersion((v) => v + 1)), []);

  // store 中的标题等信息会异步补全，标签页需要跟着刷新。
  useEffect(() => {
    if (!store) return;
    return store.subscribe(() => setStoreTick((v) => v + 1));
  }, [store]);

  // 从论文库点开、或直接访问 #/p/<id> 时，把论文加入标签页。
  useEffect(() => {
    const id = paperIdFromHash(hash);
    if (id && store?.get(id)) setTabs((prev) => openTab(prev, id));
  }, [hash, store]);

  useEffect(() => saveTabs(tabs), [tabs]);

  // 论文被移入回收站或清除后，对应标签页不再可用。
  useEffect(() => {
    if (!store) return;
    const valid = tabs.filter((id) => {
      const d = store.get(id);
      return !!d && !d.deletedAt;
    });
    if (valid.length === tabs.length) return;
    setTabs(valid);
    const active = paperIdFromHash(hash);
    if (active && !valid.includes(active)) navigate('');
  }, [store, storeTick, tabs, hash]);

  const enter = async (s: Session) => {
    const st = await startSession(s);
    setSession(s);
    setStore(st);
    setBoot({ kind: 'ready' });
  };

  useEffect(() => {
    (async () => {
      try {
        const r = await restore(vault);
        if (r.kind === 'ready') await enter(r.session);
        else if (r.kind === 'locked') setBoot({ kind: 'locked', config: r.config });
        else setBoot({ kind: 'login' });
      } catch (e) {
        setBootError(e instanceof Error ? e.message : String(e));
        setBoot({ kind: 'login' });
      }
    })();
    // 进入/离开登录态时清理 session 事件
    return () => void endSession();
  }, []);

  const onSignOut = async (clearLocal: boolean) => {
    await endSession();
    await signOut(vault, idb, clearLocal);
    setStore(null);
    setSession(null);
    setShowSettings(false);
    setTabs([]);
    saveTabs([]);
    setBoot({ kind: 'login' });
    navigate('');
  };

  if (boot.kind === 'loading') return <div class="center muted">{tr('正在加载…')}</div>;
  if (boot.kind === 'login') return <Login onConnected={enter} initialError={bootError} />;
  if (boot.kind === 'locked') {
    return (
      <Unlock
        config={boot.config}
        onUnlock={async (pass) => enter(await unlock(vault, pass))}
        onForget={() => onSignOut(false)}
      />
    );
  }
  if (!store || !session) return null;

  const paperId = paperIdFromHash(hash);
  const activeId = paperId && store.get(paperId) ? paperId : null;

  const switchTab = (id: string) => navigate(paperHash(id));
  const closeOneTab = (id: string) => {
    const next = closeTab(tabs, id, activeId);
    setTabs(next.tabs);
    if (next.active !== activeId) navigate(next.active ? paperHash(next.active) : '');
  };
  const openLibrary = () => navigate('');
  const reorderTabs = (ids: string[]) => setTabs(ids);
  const tabItems: TabItem[] = tabs.map((id) => {
    const d = store.get(id);
    return { id, title: d ? displayTitle(d) : id };
  });

  return (
    <>
      {activeId ? (
        <Boundary key={activeId} onReset={openLibrary}>
          <Reader
            key={activeId}
            store={store}
            paperId={activeId}
            tabs={tabItems}
            onSwitchTab={switchTab}
            onCloseTab={closeOneTab}
            onNewTab={openLibrary}
            onReorderTabs={reorderTabs}
            onOpenSettings={() => setShowSettings(true)}
          />
        </Boundary>
      ) : (
        <Boundary key="library" onReset={() => setStoreTick((v) => v + 1)}>
          <Library
            store={store}
            onOpenSettings={() => setShowSettings(true)}
            tabs={tabItems}
            onSwitchTab={switchTab}
            onCloseTab={closeOneTab}
            onReorderTabs={reorderTabs}
          />
        </Boundary>
      )}
      <ConfirmHost />
      {showSettings && (
        <Settings
          store={store}
          session={session}
          onClose={() => setShowSettings(false)}
          onSignOut={onSignOut}
        />
      )}
    </>
  );
}
