import { useContext, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { createRoot } from 'react-dom/client';
import {
  addEdge, Background, Controls, Handle, MiniMap, Position, ReactFlow, SelectionMode,
  useEdgesState, useNodeConnections, useNodesData, useNodesState, useReactFlow,
} from '@xyflow/react';
import type { Connection, NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './style.css';
import { audioModels, canConnect, connectedPromptNodes, createNode, defaultAudioModel, definitions, duplicateNodes, planPromptOutput, promptOutput, snapshot } from './blueprint';
import type { AudioClip, AudioModel, BlueprintNode, BlueprintNodeData, NodeKind, RewriteResult } from './blueprint';
import { acceptsAudioDrop, AudioActionsContext, AudioContents } from './audio';
import { PromptActionsContext, RewriteContents } from './rewrites';
import { nodeKinds, Workbench } from './workbench';
import type { EditorProps } from './workbench';

type Point = { x: number; y: number };
const MAX_COUNT = 32;
const PAN_MOUSE_BUTTONS = [2];

function BlueprintCard({ id, data }: NodeProps<BlueprintNode>) {
  const definition = definitions[data.kind];
  const { updateNodeData } = useReactFlow<BlueprintNode>();
  const { writePrompt } = useContext(PromptActionsContext);
  const titleColor = (definition.outputs[0] ?? definition.inputs[0]).type;
  return (
    <article className="node-card" data-audio-node={data.kind === 'audio' ? id : undefined}>
      <h2 className={titleColor}>{definition.label}</h2>
      {definition.inputs.map((port) => (
        <div key={port.id} className={data.promptMode === 'generate' && port.id === 'original' ? 'port inactive-port' : 'port'}>
          <Handle
            id={port.id}
            type="target"
            position={Position.Left}
            className={port.type}
            isConnectable={data.promptMode !== 'generate' || port.id !== 'original'}
          />
          {port.label}
        </div>
      ))}
      {'field' in definition && (
        <textarea
          className="nodrag nowheel"
          aria-label={definition.field}
          placeholder={definition.field}
          value={data.value}
          onChange={(event) => {
            if (data.kind === 'prompt' || data.kind === 'userInput') writePrompt(id, event.target.value);
            else updateNodeData(id, { value: event.target.value });
          }}
        />
      )}
      {data.kind === 'parameters' && (
        <label className="count-field nodrag">
          生成数量
          <input
            type="number" min={1} max={MAX_COUNT}
            value={data.count ?? 1}
            onChange={(event) => {
              const value = event.target.valueAsNumber;
              if (Number.isFinite(value)) {
                updateNodeData(id, { count: Math.max(1, Math.min(MAX_COUNT, Math.floor(value))) });
              }
            }}
          />
        </label>
      )}
      {data.kind === 'audio' && <AudioContents nodeId={id} clips={data.clips ?? []} />}
      {data.kind === 'rewrite' && <RewriteContents nodeId={id} data={data} />}
      {data.kind === 'generate' && <GenerateContents nodeId={id} data={data} />}
      {definition.outputs.map((port) => (
        <div key={port.id} className="port output">
          {port.label}
          <Handle id={port.id} type="source" position={Position.Right} className={port.type} />
        </div>
      ))}
    </article>
  );
}

function GenerateContents({ nodeId, data }: { nodeId: string; data: BlueprintNodeData }) {
  const { updateNodeData } = useReactFlow<BlueprintNode>();
  const { generate } = useContext(AudioActionsContext);
  const [reference] = useNodeConnections({ id: nodeId, handleType: 'target', handleId: 'reference' });
  const source = useNodesData<BlueprintNode>(reference?.source ?? '');
  const clips = source?.data.clips ?? [];
  const { referenceClipId, audioModel = defaultAudioModel } = data;
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    try {
      await generate(nodeId);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rewrite-fields nodrag nowheel">
      <label className="prompt-mode">
        模型
        <select
          value={audioModel}
          disabled={busy}
          onChange={(event) => updateNodeData(nodeId, { audioModel: event.target.value as AudioModel })}
        >
          {Object.entries(audioModels).map(([id, { label }]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
      {reference && (
        <label className="prompt-mode">
          参考片段
          <select
            className="reference-select"
            value={clips.some((clip) => clip.id === referenceClipId) ? referenceClipId : clips[0]?.id ?? ''}
            disabled={busy || !clips.length}
            onChange={(event) => updateNodeData(nodeId, { referenceClipId: event.target.value })}
          >
            {!clips.length && <option value="">没有可用音频</option>}
            {clips.map((clip) => <option key={clip.id} value={clip.id}>{clip.name}</option>)}
          </select>
        </label>
      )}
      <button disabled={busy} onClick={run}>{busy ? '正在生成…' : '生成音效'}</button>
    </section>
  );
}

const nodeTypes = { blueprint: BlueprintCard };

type MenuTarget =
  | { kind: 'pane' }
  | { kind: 'nodes'; ids: string[] }
  | { kind: 'edge'; id: string };

type ContextMenu = {
  target: MenuTarget;
  x: number;
  y: number;
};

function Editor({ blueprint, blueprintId, active, onDirtyChange, ref }: EditorProps) {
  const [nodes, setNodes, onNodesChange] = useNodesState(blueprint.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(blueprint.edges);
  const [savedDocument, setSavedDocument] = useState(() => JSON.stringify(snapshot(blueprint.nodes, blueprint.edges)));
  const savedImmediately = useRef(savedDocument);
  const currentDocument = useMemo(() => snapshot(nodes, edges), [nodes, edges]);
  const serialized = useMemo(() => JSON.stringify(currentDocument), [currentDocument]);
  const dirty = serialized !== savedDocument;
  const [status, setStatus] = useState('');
  const pendingSave = useRef<Promise<boolean> | null>(null);
  const [menu, setMenu] = useState<ContextMenu>();
  const menuTarget = menu?.target;
  const menuRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const importLocation = useRef<{ target?: string; position: Point }>({ position: { x: 0, y: 0 } });
  const { screenToFlowPosition, deleteElements, getNodes, getEdges } = useReactFlow<BlueprintNode>();
  useImperativeHandle(ref, () => ({
    addNode,
    save,
    hasUnsavedChanges: () => serialized !== savedImmediately.current,
    unsavedDocument: () => serialized !== savedImmediately.current ? currentDocument : null,
    markExitSaved: (saved) => {
      const content = JSON.stringify(saved);
      if (content === serialized) {
        savedImmediately.current = content;
        setSavedDocument(content);
      }
    },
  }));
  useEffect(() => { onDirtyChange(blueprintId, dirty); }, [blueprintId, dirty, onDirtyChange]);

  useEffect(() => {
    if (!menu || !active) return;
    menuRef.current?.querySelector('button')?.focus({ preventScroll: true });

    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) {
        setMenu(undefined);
      }
    }

    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setMenu(undefined);
    }

    function dismissOnResize() {
      setMenu(undefined);
    }

    window.addEventListener('pointerdown', dismissOutside);
    window.addEventListener('keydown', dismissOnEscape);
    window.addEventListener('resize', dismissOnResize);
    return () => {
      window.removeEventListener('pointerdown', dismissOutside);
      window.removeEventListener('keydown', dismissOnEscape);
      window.removeEventListener('resize', dismissOnResize);
    };
  }, [active, menu]);

  function openMenu(event: { clientX: number; clientY: number; preventDefault(): void }, target: MenuTarget) {
    event.preventDefault();
    setMenu({ target, x: event.clientX, y: event.clientY });
  }

  function addNode(kind: NodeKind, point?: { x: number; y: number }) {
    const canvas = canvasRef.current!.getBoundingClientRect();
    const position = screenToFlowPosition(point ?? {
      x: canvas.left + canvas.width / 2,
      y: canvas.top + canvas.height / 2,
    });
    setMenu(undefined);
    if (kind === 'audio') {
      chooseFiles(undefined, position);
      return;
    }
    setNodes((current) => [...current, createNode(kind, position)]);
  }

  function copyNodes(ids: string[]) {
    const copies = duplicateNodes(new Set(ids), getNodes(), getEdges());
    if (copies.nodes.length) {
      setNodes((current) => [...current.map((node) => node.selected ? { ...node, selected: false } : node), ...copies.nodes]);
      setEdges((current) => [...current.map((edge) => edge.selected ? { ...edge, selected: false } : edge), ...copies.edges]);
    }
    setMenu(undefined);
  }

  function removeElement(target: Exclude<MenuTarget, { kind: 'pane' }>) {
    void deleteElements(target.kind === 'nodes'
      ? { nodes: target.ids.map((id) => ({ id })) }
      : { edges: [{ id: target.id }] });
    setMenu(undefined);
  }

  function createAudioNode(position: Point, clips: AudioClip[]): BlueprintNode {
    const node = createNode('audio', position);
    return { ...node, data: { ...node.data, clips } };
  }

  function addClips(node: BlueprintNode, clips: AudioClip[]): BlueprintNode {
    const unique = new Map((node.data.clips ?? []).map((clip) => [clip.id, clip]));
    clips.forEach((clip) => unique.set(clip.id, clip));
    return { ...node, data: { ...node.data, clips: [...unique.values()] } };
  }

  function removeClip(nodeId: string, clipId: string) {
    const node = getNodes().find(({ id }) => id === nodeId);
    if (!node?.data.clips?.some((clip) => clip.id === clipId)) return;
    const clips = node.data.clips.filter((clip) => clip.id !== clipId);
    if (!clips.length) {
      void deleteElements({ nodes: [node] });
    } else {
      setNodes((current) => current.map((item) =>
        item.id === nodeId ? { ...item, data: { ...item.data, clips } } : item,
      ));
    }
  }

  function chooseFiles(target?: string, position?: Point) {
    importLocation.current = { target, position: position ?? getNodes().find(({ id }) => id === target)?.position ?? { x: 0, y: 0 } };
    fileInput.current?.click();
  }

  async function importFiles(files: File[], target: string | undefined, position: Point) {
    if (!files.length) return;
    setStatus('正在导入音频…');
    const results = await Promise.allSettled(files.map(async (file): Promise<AudioClip> => {
      const response = await fetch(`/api/audio/upload?name=${encodeURIComponent(file.name)}`, {
        method: 'POST', body: file,
      });
      if (!response.ok) throw new Error(file.name);
      return response.json();
    }));
    const clips = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
    if (clips.length) {
      setNodes((current) => current.some(({ id }) => id === target)
        ? current.map((node) => node.id === target ? addClips(node, clips) : node)
        : [...current, createAudioNode(position, clips)]);
    }
    const failures = files.filter((_, index) => results[index].status === 'rejected');
    setStatus(failures.length ? `已导入 ${clips.length} 条，导入失败：${failures.map((file) => file.name).join('、')}` : `已导入 ${clips.length} 条音频`);
  }

  function moveClip(sourceId: string, clipId: string, point: Point) {
    const element = document.elementFromPoint(point.x, point.y);
    if (!element) return;
    const target = findDropTarget(element);
    if (target === null || sourceId === target) return;
    const source = getNodes().find(({ id }) => id === sourceId);
    const clip = source?.data.clips?.find(({ id }) => id === clipId);
    if (!source || !clip) return;
    const remaining = source.data.clips!.filter(({ id }) => id !== clip.id);
    const destination = target ? undefined : createAudioNode(screenToFlowPosition(point), [clip]);

    setNodes((current) => {
      const updated = current.flatMap((node) => {
        if (node.id === target) return [addClips(node, [clip])];
        if (node.id !== source.id) return [node];
        return remaining.length ? [{ ...node, data: { ...node.data, clips: remaining } }] : [];
      });
      return destination ? [...updated, destination] : updated;
    });
    if (!remaining.length) {
      setEdges((current) => current.filter((edge) => edge.source !== source.id && edge.target !== source.id));
    }
  }

  function findDropTarget(element: Element) {
    if (!canvasRef.current?.contains(element)) return null;
    const audio = element.closest<HTMLElement>('[data-audio-node]');
    if (audio) return audio.dataset.audioNode;
    return element.closest('.react-flow__node') ? null : undefined;
  }

  function dropClips(event: DragEvent) {
    const target = findDropTarget(event.target as Element);
    if (target === null || !acceptsAudioDrop(event)) return;
    event.preventDefault();
    const position = screenToFlowPosition({ x: event.clientX, y: event.clientY });
    void importFiles(Array.from(event.dataTransfer.files), target, position);
  }

  function writePrompt(nodeId: string, value: string) {
    const targets = connectedPromptNodes(nodeId, getNodes(), getEdges());
    targets.add(nodeId);
    setNodes((current) => current.map((node) =>
      targets.has(node.id) ? { ...node, data: { ...node.data, value } } : node,
    ));
  }

  function connect(connection: Connection) {
    setEdges((current) => addEdge(connection, current));
    const current = getNodes();
    const target = current.find(({ id }) => id === connection.target);
    if (target?.data.kind !== 'prompt') return;
    const value = promptOutput(current.find(({ id }) => id === connection.source)?.data);
    if (value !== undefined) writePrompt(target.id, value);
  }

  function publishPrompt(nodeId: string, result: RewriteResult) {
    const plan = planPromptOutput(nodeId, result.prompt, getNodes(), getEdges());
    if (!plan) return;
    const { targets, output, connection } = plan;

    setNodes((latest) => {
      const updated = latest.map((node) => {
        if (node.id === nodeId) return { ...node, data: { ...node.data, rewrite: result } };
        if (targets.has(node.id)) return { ...node, data: { ...node.data, value: result.prompt } };
        return node;
      });
      return output ? [...updated, output] : updated;
    });
    if (connection) setEdges((latest) => addEdge(connection, latest));
  }

  async function generate(nodeId: string) {
    const nodes = getNodes();
    const inputs = getEdges().filter((edge) => edge.target === nodeId);
    const data = nodes.find(({ id }) => id === nodeId)?.data;
    if (!data) return;
    const input = (handle: string) =>
      nodes.find(({ id }) => id === inputs.find((edge) => edge.targetHandle === handle)?.source)?.data;
    const prompt = promptOutput(input('prompt'))?.trim();
    if (!prompt) {
      setStatus('请接入有内容的提示词节点');
      return;
    }
    if (prompt.length > 10_000) {
      setStatus('提示词不能超过 10000 字符');
      return;
    }
    const references = input('reference')?.clips ?? [];
    const reference = references.find((clip) => clip.id === data.referenceClipId) ?? references[0];
    if (inputs.some((edge) => edge.targetHandle === 'reference') && !reference) {
      setStatus('参考音频节点没有可用音频');
      return;
    }
    const count = input('parameters')?.count ?? 1;
    const model = audioModels[data.audioModel ?? defaultAudioModel];
    setStatus(`正在用 ${model.label} 生成 ${count} 条音效…`);
    try {
      const response = await fetch(model.endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count, prompt, reference_id: reference?.id }),
      });
      if (!response.ok) {
        const { detail } = await response.json();
        setStatus(typeof detail === 'string' ? `生成失败 · ${detail}` : '生成失败，请检查参数');
        return;
      }
      const { clips, duration_ms, failures }: {
        clips: AudioClip[]; duration_ms: number | null; failures: string[];
      } = await response.json();
      const generator = getNodes().find(({ id }) => id === nodeId);
      if (!generator) return;
      const connectedOutputs = new Set(getEdges().filter((edge) =>
        edge.source === nodeId && edge.sourceHandle === 'audio' && edge.targetHandle === 'audio',
      ).map((edge) => edge.target));
      if (connectedOutputs.size) {
        setNodes((current) => current.map((node) =>
          connectedOutputs.has(node.id) ? addClips(node, clips) : node,
        ));
      } else {
        const output = createAudioNode({ x: generator.position.x + 285, y: generator.position.y }, clips);
        setNodes((current) => [...current, output]);
        setEdges((current) => addEdge({
          source: nodeId, sourceHandle: 'audio', target: output.id, targetHandle: 'audio',
        }, current));
      }
      const usage = duration_ms === null ? '' : ` · 计费时长 ${duration_ms / 1000} 秒`;
      const failed = failures.length ? ` · ${failures.length} 条失败（${failures[0]}）` : '';
      setStatus(`已生成 ${clips.length} 条音效${usage}${failed}`);
    } catch {
      setStatus('生成失败，请重试');
    }
  }

  function save() {
    if (pendingSave.current) return pendingSave.current;
    setStatus('正在保存…');
    const request = fetch(`/api/blueprints/${blueprintId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: serialized,
    }).then((response) => {
      if (!response.ok) throw new Error(String(response.status));
      savedImmediately.current = serialized;
      setSavedDocument(serialized);
      setStatus((current) => current === '正在保存…' ? '' : current);
      return true;
    }).catch(() => {
      setStatus('保存失败，请重试');
      return false;
    }).finally(() => { pendingSave.current = null; });
    pendingSave.current = request;
    return request;
  }

  return (
    <AudioActionsContext.Provider value={{ chooseFiles, removeClip, moveClip, generate }}>
    <PromptActionsContext.Provider value={{ reportStatus: setStatus, writePrompt, publishPrompt }}>
    <div className="workspace">
      {status && <div className="canvas-status" role="status">{status}</div>}
      <input
        ref={fileInput} type="file" multiple hidden accept="audio/*,.ogg,.opus,.flac,.m4a,.aif,.aiff,.webm"
        onChange={(event) => {
          const { target, position } = importLocation.current;
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          void importFiles(files, target, position);
        }}
      />
      <main
        className="canvas" ref={canvasRef}
        onDragOverCapture={(event) => {
          if (!acceptsAudioDrop(event) || findDropTarget(event.target as Element) === null) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
        }}
        onDropCapture={dropClips}
      >
        <ReactFlow
          id={`blueprint-${blueprintId}`}
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={connect}
          onPaneContextMenu={(event) => openMenu(event, { kind: 'pane' })}
          onNodeContextMenu={(event, node) => {
            const selectedIds = node.selected ? getNodes().filter((item) => item.selected).map((item) => item.id) : [];
            openMenu(event, { kind: 'nodes', ids: selectedIds.length ? selectedIds : [node.id] });
          }}
          onSelectionContextMenu={(event, selectedNodes) =>
            openMenu(event, { kind: 'nodes', ids: selectedNodes.map(({ id }) => id) })
          }
          onEdgeContextMenu={(event, edge) => openMenu(event, { kind: 'edge', id: edge.id })}
          isValidConnection={(connection) => canConnect(connection, nodes, edges)}
          deleteKeyCode={active ? ['Backspace', 'Delete'] : null}
          edgesReconnectable={false}
          panOnDrag={PAN_MOUSE_BUTTONS}
          panActivationKeyCode={null}
          selectionOnDrag
          selectionMode={SelectionMode.Partial}
          fitView={blueprint.nodes.length > 0}
          fitViewOptions={{ padding: 0.25, maxZoom: 1 }}
        >
          <Background color="#d4d4d4" gap={20} />
          <Controls showInteractive={false} />
          <MiniMap pannable zoomable />
        </ReactFlow>
        {!nodes.length && (
          <div className="empty-canvas">
            <button onClick={() => addNode('prompt')}>添加第一个提示词节点</button>
          </div>
        )}
      </main>
      {menu && (
        <div
          ref={menuRef}
          className="context-menu"
          role="group"
          aria-label={menu.target.kind === 'pane' ? '添加节点' : '编辑选中项'}
          style={{ left: `min(${menu.x}px, calc(100vw - var(--menu-width) - 8px))`, top: menu.y }}
          data-align={menu.y > window.innerHeight / 2 ? 'up' : 'down'}
          onContextMenu={(event) => event.preventDefault()}
        >
          {menuTarget?.kind === 'pane' && nodeKinds.map((kind) => (
            <button key={kind} onClick={() => addNode(kind, menu)}>添加{definitions[kind].label}</button>
          ))}
          {menuTarget?.kind === 'nodes' && (
            <>
              <button onClick={() => copyNodes(menuTarget.ids)}>{menuTarget.ids.length > 1 ? '复制选中节点' : '复制节点'}</button>
              <button onClick={() => removeElement(menuTarget)}>{menuTarget.ids.length > 1 ? '删除选中节点' : '删除节点'}</button>
            </>
          )}
          {menuTarget?.kind === 'edge' && (
            <button onClick={() => removeElement(menuTarget)}>删除连线</button>
          )}
        </div>
      )}
    </div>
    </PromptActionsContext.Provider>
    </AudioActionsContext.Provider>
  );
}

createRoot(document.getElementById('root')!).render(<Workbench Editor={Editor} />);
