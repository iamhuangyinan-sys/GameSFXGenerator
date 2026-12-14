import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, MouseEvent, ReactNode, Ref } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { definitions, initialBlueprint, restoreBlueprint } from './blueprint';
import type { Blueprint, NodeKind, SavedBlueprint } from './blueprint';
import { recoverExitSaves, saveOnExit } from './exit-save';

type BlueprintSummary = { id: string; name: string };
type BlueprintFile = BlueprintSummary & { document: SavedBlueprint | null };
type Menu = 'file' | 'settings' | 'nodes';
type Dialog = 'new' | 'open' | 'project' | 'api';
type TabDialog = { kind: 'rename' | 'close' | 'delete'; tab: BlueprintSummary };
type TabMenu = { source: 'tab' | 'file'; tab: BlueprintSummary; x: number; y: number };
type ProjectSettings = { name: string; style: string; requirements: string };
type ApiStatus = { deepseek: 'local' | 'environment' | 'none'; verified: boolean };
type SeedAudioStatus = { source: ApiStatus['deepseek']; verified: boolean };

export const nodeKinds = Object.keys(definitions) as NodeKind[];

export type EditorActions = {
  addNode: (kind: NodeKind) => void;
  save: () => Promise<boolean>;
  hasUnsavedChanges: () => boolean;
  unsavedDocument: () => Blueprint | null;
  markExitSaved: (document: Blueprint) => void;
};
export type EditorProps = {
  blueprint: Blueprint;
  blueprintId: string;
  active: boolean;
  onDirtyChange: (id: string, dirty: boolean) => void;
  ref?: Ref<EditorActions>;
};

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options);
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

function jsonRequest(method: 'POST' | 'PUT' | 'PATCH', value: object): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  return (
    <dialog ref={dialog} className="workspace-dialog" aria-labelledby="dialog-title" onClose={onClose}>
      <div className="dialog-header">
        <h2 id="dialog-title">{title}</h2>
        <button type="button" aria-label="关闭" onClick={() => dialog.current?.close()}>×</button>
      </div>
      {children}
    </dialog>
  );
}

function BlueprintNameForm({ tab, onSubmit }: {
  tab?: BlueprintSummary;
  onSubmit: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(tab?.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onSubmit(name.trim());
    } catch {
      setError(tab ? '重命名失败，请重试' : '新建蓝图失败，请重试');
      setBusy(false);
    }
  }

  return (
    <form className="dialog-form" onSubmit={submit}>
      <label>蓝图名称<input autoFocus required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} /></label>
      {error && <p role="alert">{error}</p>}
      <button disabled={busy || !name.trim() || name.trim() === tab?.name}>{tab ? '保存名称' : '新建蓝图'}</button>
    </form>
  );
}

function CloseBlueprint({ name, onSave, onDiscard, onCancel }: {
  name: string;
  onSave: () => Promise<boolean>;
  onDiscard: () => void;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  async function save() {
    setBusy(true);
    setFailed(false);
    const saved = await onSave();
    if (!mounted.current) return;
    if (saved) {
      onDiscard();
      return;
    }
    setBusy(false);
    setFailed(true);
  }
  return (
    <div className="dialog-form">
      <p>「{name}」有未保存的改动。</p>
      {failed && <p role="alert">还有改动未保存，请重试。</p>}
      <div className="dialog-actions">
        <button disabled={busy} onClick={save}>保存并关闭</button>
        <button disabled={busy} onClick={onDiscard}>放弃改动</button>
        <button autoFocus disabled={busy} onClick={onCancel}>取消</button>
      </div>
    </div>
  );
}

function DeleteBlueprint({ name, onDelete, onCancel }: {
  name: string;
  onDelete: () => Promise<void>;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function remove() {
    setBusy(true);
    setError('');
    try {
      await onDelete();
    } catch {
      setError('删除失败，请重试。');
      setBusy(false);
    }
  }

  return (
    <div className="dialog-form">
      <p>永久删除「{name}」的蓝图内容？</p>
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        <button autoFocus disabled={busy} onClick={onCancel}>取消</button>
        <button className="delete-action" disabled={busy} onClick={remove}>删除蓝图</button>
      </div>
    </div>
  );
}

function OpenBlueprint({ onOpen }: { onOpen: (id: string) => Promise<void> }) {
  const [files, setFiles] = useState<BlueprintSummary[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    request<BlueprintSummary[]>('/api/blueprints').then(setFiles).catch(() => setError('无法读取蓝图列表'));
  }, []);

  async function open(id: string) {
    setBusy(true);
    setError('');
    try {
      await onOpen(id);
    } catch {
      setError('打开蓝图失败，请重试');
      setBusy(false);
    }
  }

  return (
    <div className="dialog-form">
      {error && <p role="alert">{error}</p>}
      {!files && !error && <p role="status">正在读取蓝图…</p>}
      {files?.map((file) => (
        <button type="button" key={file.id} disabled={busy} onClick={() => open(file.id)}>{file.name}</button>
      ))}
    </div>
  );
}

function ProjectForm() {
  const [settings, setSettings] = useState<ProjectSettings>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    request<ProjectSettings>('/api/settings/project').then(setSettings).catch(() => setMessage('无法读取项目参数'));
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings) return;
    setBusy(true);
    setMessage('');
    try {
      setSettings(await request('/api/settings/project', jsonRequest('PUT', settings)));
      setMessage('项目参数已保存');
    } catch {
      setMessage('保存项目参数失败');
    } finally {
      setBusy(false);
    }
  }

  if (!settings) return <p role="status">{message || '正在读取项目参数…'}</p>;
  return (
    <form onSubmit={save} className="dialog-form">
      <label>项目名称<input required maxLength={80} value={settings.name} onChange={(event) => setSettings({ ...settings, name: event.target.value })} /></label>
      <label>整体风格<textarea maxLength={3000} value={settings.style} onChange={(event) => setSettings({ ...settings, style: event.target.value })} /></label>
      <label>通用音效要求<textarea maxLength={3000} value={settings.requirements} onChange={(event) => setSettings({ ...settings, requirements: event.target.value })} /></label>
      <button disabled={busy || !settings.name.trim()}>保存项目参数</button>
      {message && <p role="status">{message}</p>}
    </form>
  );
}

function ApiForm({ seedAudio = false }: { seedAudio?: boolean }) {
  const [settings, setSettings] = useState<SeedAudioStatus>();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [testing, setTesting] = useState(false);
  const endpoint = seedAudio ? '/api/settings/api/seed-audio' : '/api/settings/api';
  const provider = seedAudio ? 'Seed-Audio 1.5' : 'DeepSeek';
  useEffect(() => {
    request<ApiStatus | SeedAudioStatus>(endpoint).then((data) => {
      setSettings({ source: 'source' in data ? data.source : data.deepseek, verified: data.verified });
    }).catch(() => setMessage('无法读取 API 设置'));
  }, [endpoint]);

  async function updateSettings(options?: RequestInit, path = endpoint) {
    const response = await fetch(path, options);
    if (!response.ok) {
      const { detail } = await response.json();
      throw new Error(typeof detail === 'string' ? detail : 'API 请求失败');
    }
    const data: ApiStatus | SeedAudioStatus = await response.json();
    setSettings({ source: 'source' in data ? data.source : data.deepseek, verified: data.verified });
  }

  async function save(value: string | null) {
    setBusy(true);
    setMessage('');
    try {
      await updateSettings(jsonRequest('PUT', seedAudio ? { key: value } : { deepseek_key: value }));
      setKey('');
      setMessage(value ? `${provider} 密钥已保存` : '本地密钥已清除');
    } catch {
      setMessage('保存 API 设置失败');
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setTesting(true);
    setMessage('');
    try {
      await updateSettings({ method: 'POST' }, `${endpoint}/test`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'API 测试失败');
      try {
        await updateSettings();
      } catch {
        setSettings((current) => current && { ...current, verified: false });
      }
    } finally {
      setTesting(false);
    }
  }

  if (!settings) return <p role="status">{message || '正在读取 API 设置…'}</p>;
  const status = { local: '本地密钥', environment: '环境变量密钥', none: '未配置 API' };
  const disabled = busy || testing;
  const verified = seedAudio ? '密钥可访问模型列表，模型可见' : 'API 配置正确';
  return (
    <form className="dialog-form" onSubmit={(event) => { event.preventDefault(); void save(key.trim()); }}>
      <p role="status">
        {provider} · {settings.source === 'none' ? status.none : `${status[settings.source]} · ${settings.verified ? verified : '未通过测试'}`}
      </p>
      <label>{seedAudio ? '火山方舟 API 密钥' : 'DeepSeek API 密钥'}<input type="password" autoComplete="off" disabled={disabled} value={key} onChange={(event) => setKey(event.target.value)} /></label>
      {seedAudio && <p>测试只查询模型。生成音效使用方舟额度并按原始输出时长计费。</p>}
      <div className="dialog-actions">
        <button disabled={disabled || !key.trim()}>保存密钥</button>
        <button type="button" disabled={disabled || Boolean(key.trim()) || settings.source === 'none'} onClick={test}>
          {testing ? '正在测试…' : '测试 API'}
        </button>
        {settings.source === 'local' && <button type="button" disabled={disabled} onClick={() => save(null)}>清除本地密钥</button>}
      </div>
      {message && <p role="status">{message}</p>}
    </form>
  );
}

export function Workbench({ Editor }: { Editor: (props: EditorProps) => ReactNode }) {
  const [files, setFiles] = useState<BlueprintSummary[]>([]);
  const [tabs, setTabs] = useState<BlueprintFile[]>([]);
  const [active, setActive] = useState('');
  const [menu, setMenu] = useState<Menu>();
  const [dialog, setDialog] = useState<Dialog>();
  const [tabMenu, setTabMenu] = useState<TabMenu>();
  const [tabDialog, setTabDialog] = useState<TabDialog>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [showFiles, setShowFiles] = useState(true);
  const [fileError, setFileError] = useState('');
  const [dirtyIds, setDirtyIds] = useState(new Set<string>());
  const [savingAll, setSavingAll] = useState(false);
  const [saveStatus, setSaveStatus] = useState('');
  const header = useRef<HTMLElement>(null);
  const tabMenuRef = useRef<HTMLDivElement>(null);
  const editors = useRef(new Map<string, EditorActions>());
  const fileSelection = useRef(0);

  useEffect(() => {
    recoverExitSaves()
      .catch(() => setSaveStatus('上次退出的待保存改动暂未写入'))
      .then(() => request<BlueprintSummary[]>('/api/blueprints'))
      .then(setFiles)
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }, []);

  const onDirtyChange = useCallback((id: string, dirty: boolean) => {
    setDirtyIds((current) => {
      if (current.has(id) === dirty) return current;
      const changed = new Set(current);
      if (dirty) changed.add(id);
      else changed.delete(id);
      return changed;
    });
  }, []);

  useEffect(() => {
    function warnOnExit(event: BeforeUnloadEvent) {
      if (![...editors.current.values()].some((editor) => editor.hasUnsavedChanges())) return;
      event.preventDefault();
      event.returnValue = '';
    }
    // Avoid disabling the browser's back/forward cache while the workspace is clean.
    if (dirtyIds.size) window.addEventListener('beforeunload', warnOnExit);
    return () => window.removeEventListener('beforeunload', warnOnExit);
  }, [dirtyIds.size]);

  useEffect(() => {
    function saveOnPageHide() {
      const changes = [...editors.current].flatMap(([id, editor]) => {
        const document = editor.unsavedDocument();
        return document ? [{ id, document }] : [];
      });
      saveOnExit(changes);
    }
    function recoverOnPageShow(event: PageTransitionEvent) {
      if (!event.persisted) return;
      void recoverExitSaves(({ id, document }) => editors.current.get(id)?.markExitSaved(document))
        .catch(() => setSaveStatus('退出时暂存的改动尚未写入'));
    }
    window.addEventListener('pagehide', saveOnPageHide);
    window.addEventListener('pageshow', recoverOnPageShow);
    return () => {
      window.removeEventListener('pagehide', saveOnPageHide);
      window.removeEventListener('pageshow', recoverOnPageShow);
    };
  }, []);

  useEffect(() => {
    if (!menu && !tabMenu) return;
    tabMenuRef.current?.querySelector('button')?.focus({ preventScroll: true });
    function dismiss(event: PointerEvent) {
      if (!(event.target instanceof Node)) return;
      if (!header.current?.contains(event.target)) setMenu(undefined);
      if (!tabMenuRef.current?.contains(event.target)) setTabMenu(undefined);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMenu(undefined);
        setTabMenu(undefined);
      }
    }
    function resize() { setTabMenu(undefined); }
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('keydown', escape);
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('keydown', escape);
      window.removeEventListener('resize', resize);
    };
  }, [menu, tabMenu]);

  useEffect(() => {
    function saveShortcut(event: KeyboardEvent) {
      if (!event.ctrlKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      if (event.repeat || dialog || tabDialog) return;
      setMenu(undefined);
      setTabMenu(undefined);
      void editors.current.get(active)?.save();
    }
    window.addEventListener('keydown', saveShortcut);
    return () => window.removeEventListener('keydown', saveShortcut);
  }, [active, dialog, tabDialog]);

  function openFile(file: BlueprintFile) {
    setFiles((current) => current.some(({ id }) => id === file.id)
      ? current
      : [...current, { id: file.id, name: file.name }]);
    setTabs((current) => current.some((tab) => tab.id === file.id) ? current : [...current, file]);
    setActive(file.id);
    setDialog(undefined);
  }

  async function selectFile(id: string) {
    const selection = ++fileSelection.current;
    const open = tabs.find((tab) => tab.id === id);
    const file = open ?? await request<BlueprintFile>(`/api/blueprints/${id}`);
    if (fileSelection.current === selection) openFile(file);
  }

  async function openSidebarFile(id: string) {
    setFileError('');
    try {
      await selectFile(id);
    } catch {
      setFileError('打开蓝图失败，请重试。');
    }
  }

  function closeTab(id: string) {
    if (active === id) {
      const index = tabs.findIndex((tab) => tab.id === id);
      setActive(tabs[index + 1]?.id ?? tabs[index - 1]?.id ?? '');
    }
    setTabs((current) => current.filter((tab) => tab.id !== id));
    onDirtyChange(id, false);
    setTabDialog(undefined);
  }

  function requestTabClose(tab: BlueprintSummary) {
    setTabMenu(undefined);
    if (editors.current.get(tab.id)?.hasUnsavedChanges()) {
      setTabDialog({ kind: 'close', tab });
    } else {
      closeTab(tab.id);
    }
  }

  async function saveClosingTab(id: string): Promise<boolean> {
    const saved = await editors.current.get(id)?.save();
    return Boolean(saved && !editors.current.get(id)?.hasUnsavedChanges());
  }

  async function renameTab(id: string, name: string) {
    const result = await request<BlueprintSummary>(`/api/blueprints/${id}`, jsonRequest('PATCH', { name }));
    setFiles((current) => current.map((file) => file.id === id ? result : file));
    setTabs((current) => current.map((tab) => tab.id === id ? { ...tab, name: result.name } : tab));
    setTabDialog(undefined);
  }

  async function deleteFile(id: string) {
    fileSelection.current += 1;
    const response = await fetch(`/api/blueprints/${id}`, { method: 'DELETE' });
    if (!response.ok) throw new Error(String(response.status));
    setFiles((current) => current.filter((file) => file.id !== id));
    closeTab(id);
  }

  function openItemMenu(event: MouseEvent, tab: BlueprintSummary, source: TabMenu['source']) {
    event.preventDefault();
    setMenu(undefined);
    setTabMenu({ source, tab, x: event.clientX, y: event.clientY });
  }

  function showDialog(kind: Dialog) {
    setMenu(undefined);
    setDialog(kind);
  }

  function withEditor(action: (editor: EditorActions) => void) {
    setMenu(undefined);
    const editor = editors.current.get(active);
    if (editor) action(editor);
  }

  async function saveAll() {
    setMenu(undefined);
    if (savingAll) return;
    const dirtyEditors = [...editors.current.values()].filter((editor) => editor.hasUnsavedChanges());
    if (!dirtyEditors.length) return;
    setSavingAll(true);
    setSaveStatus('正在保存全部蓝图…');
    try {
      const outcomes = await Promise.all(dirtyEditors.map((editor) => editor.save()));
      const failures = outcomes.filter((saved) => !saved).length;
      setSaveStatus(failures ? `${failures} 张蓝图保存失败` : '');
    } finally {
      setSavingAll(false);
    }
  }

  const menuItems: Record<Menu, ReactNode> = {
    file: <>
      <button disabled={loading} onClick={() => showDialog('new')}>新建蓝图</button>
      <button disabled={loading} onClick={() => showDialog('open')}>打开蓝图</button>
      <button
        disabled={!active}
        aria-keyshortcuts="Control+S"
        onClick={() => withEditor((editor) => void editor.save())}
      >保存蓝图 <kbd>Ctrl+S</kbd></button>
      <button disabled={!dirtyIds.size || savingAll} onClick={saveAll}>保存全部</button>
    </>,
    settings: <>
      <button onClick={() => showDialog('project')}>项目总体参数</button>
      <button onClick={() => showDialog('api')}>API 设置</button>
    </>,
    nodes: nodeKinds.map((kind) => (
      <button key={kind} disabled={!active} onClick={() => withEditor((editor) => editor.addNode(kind))}>新建{definitions[kind].label}</button>
    )),
  };
  const titles = { new: '新建蓝图', open: '打开蓝图', project: '项目总体参数', api: 'API 设置' };

  return (
    <div className="workbench">
      <header className="toolbar" ref={header}>
        <h1>游戏音效蓝图</h1>
        <nav className="primary-menu" aria-label="主菜单">
          {([['file', '文件'], ['settings', '设置'], ['nodes', '节点']] as const).map(([key, label]) => (
            <div className="menu-section" key={key}>
              <button className="menu-trigger" aria-expanded={menu === key} onClick={() => setMenu(menu === key ? undefined : key)}>{label}</button>
              {menu === key && <div className="menu-items">{menuItems[key]}</div>}
            </div>
          ))}
        </nav>
        {saveStatus && <span className="workbench-save-status" role="status">{saveStatus}</span>}
      </header>
      <div className="workbench-body">
        <aside className="workspace-sidebar" aria-label="蓝图管理">
          <nav className="sidebar-menu" aria-label="侧栏菜单">
            <button aria-expanded={showFiles} aria-controls="blueprint-files" onClick={() => setShowFiles(!showFiles)}>蓝图</button>
          </nav>
          <section id="blueprint-files" className="blueprint-files" aria-labelledby="blueprint-files-title" hidden={!showFiles}>
            <h2 id="blueprint-files-title">蓝图文件</h2>
            {fileError && <p role="alert">{fileError}</p>}
            {loading && <p role="status">正在读取蓝图…</p>}
            {!loading && !failed && files.length === 0 && <p>还没有蓝图</p>}
            {!loading && failed && files.length === 0 && <p role="status">无法读取蓝图</p>}
            <ul>
              {files.map((file) => (
                <li key={file.id}>
                  <button
                    title={file.name}
                    aria-current={active === file.id ? 'page' : undefined}
                    onClick={() => void openSidebarFile(file.id)}
                    onContextMenu={(event) => openItemMenu(event, file, 'file')}
                  >{file.name}</button>
                </li>
              ))}
            </ul>
          </section>
        </aside>
        <div className="workspace-main">
          <nav className="blueprint-tabs" aria-label="已打开的蓝图">
            {tabs.map((tab) => (
              <div
                key={tab.id}
                className="blueprint-tab"
                data-active={active === tab.id}
                onContextMenu={(event) => openItemMenu(event, tab, 'tab')}
              >
                <button aria-current={active === tab.id ? 'page' : undefined} onClick={() => setActive(tab.id)}>{tab.name}</button>
                {dirtyIds.has(tab.id) && <span className="unsaved-dot" role="img" aria-label="未保存的改动" title="未保存的改动" />}
                <button className="tab-close" aria-label={`关闭${tab.name}`} onClick={() => requestTabClose(tab)}>×</button>
              </div>
            ))}
          </nav>
          <div className="editors">
            {tabs.map((tab) => (
              <div key={tab.id} className="editor-panel" hidden={active !== tab.id}>
                <ReactFlowProvider>
                  <Editor
                    blueprintId={tab.id}
                    active={active === tab.id}
                    onDirtyChange={onDirtyChange}
                    blueprint={tab.document ? restoreBlueprint(tab.document) : initialBlueprint}
                    ref={(value) => {
                      if (value) editors.current.set(tab.id, value);
                      else editors.current.delete(tab.id);
                    }}
                  />
                </ReactFlowProvider>
              </div>
            ))}
            {(loading || failed) && (
              <div className="loading">
                {failed ? <button onClick={() => location.reload()}>连接本地后端失败，重试</button>
                  : '正在读取蓝图…'}
              </div>
            )}
          </div>
        </div>
      </div>
      {tabMenu && (
        <div
          ref={tabMenuRef}
          className="context-menu tab-context-menu"
          role="group"
          aria-label={`${tabMenu.tab.name}的${tabMenu.source === 'tab' ? '标签' : '文件'}菜单`}
          style={{ left: `min(${tabMenu.x}px, calc(100vw - var(--menu-width) - 8px))`, top: tabMenu.y }}
          data-align={tabMenu.y > window.innerHeight / 2 ? 'up' : 'down'}
          onContextMenu={(event) => event.preventDefault()}
        >
          {tabMenu.source === 'tab' && <button onClick={() => requestTabClose(tabMenu.tab)}>关闭</button>}
          <button onClick={() => {
            setTabDialog({ kind: 'rename', tab: tabMenu.tab });
            setTabMenu(undefined);
          }}>重命名</button>
          {tabMenu.source === 'tab' ? <button onClick={() => {
            setActive(tabMenu.tab.id);
            void editors.current.get(tabMenu.tab.id)?.save();
            setTabMenu(undefined);
          }}>保存</button> : <button className="delete-action" onClick={() => {
            setTabDialog({ kind: 'delete', tab: tabMenu.tab });
            setTabMenu(undefined);
          }}>删除</button>}
        </div>
      )}
      {dialog && (
        <Modal title={titles[dialog]} onClose={() => setDialog(undefined)}>
          {dialog === 'new' && <BlueprintNameForm onSubmit={async (name) => openFile(
            await request('/api/blueprints', jsonRequest('POST', { name })),
          )} />}
          {dialog === 'open' && <OpenBlueprint onOpen={selectFile} />}
          {dialog === 'project' && <ProjectForm />}
          {dialog === 'api' && <div className="api-forms"><ApiForm /><ApiForm seedAudio /></div>}
        </Modal>
      )}
      {tabDialog && (
        <Modal
          title={{ rename: '重命名蓝图', close: '关闭蓝图', delete: '删除蓝图' }[tabDialog.kind]}
          onClose={() => setTabDialog(undefined)}
        >
          {tabDialog.kind === 'rename' && (
            <BlueprintNameForm tab={tabDialog.tab} onSubmit={(name) => renameTab(tabDialog.tab.id, name)} />
          )}
          {tabDialog.kind === 'close' && (
            <CloseBlueprint
              name={tabDialog.tab.name}
              onSave={() => saveClosingTab(tabDialog.tab.id)}
              onDiscard={() => closeTab(tabDialog.tab.id)}
              onCancel={() => setTabDialog(undefined)}
            />
          )}
          {tabDialog.kind === 'delete' && (
            <DeleteBlueprint
              name={tabDialog.tab.name}
              onDelete={() => deleteFile(tabDialog.tab.id)}
              onCancel={() => setTabDialog(undefined)}
            />
          )}
        </Modal>
      )}
    </div>
  );
}
