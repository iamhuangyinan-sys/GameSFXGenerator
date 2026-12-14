import type { Connection, Edge, Node } from '@xyflow/react';

type PortType = 'text' | 'parameters' | 'audio';
type Port = { id: string; label: string; type: PortType };
type NodeDefinition = { label: string; inputs: Port[]; outputs: Port[]; field?: string };

export const definitions = {
  prompt: {
    label: '提示词', field: '描述想要的声音',
    inputs: [{ id: 'prompt', label: '提示词输入', type: 'text' }],
    outputs: [{ id: 'prompt', label: '提示词输出', type: 'text' }],
  },
  userInput: {
    label: '用户输入', field: '输入想法或修改要求',
    inputs: [],
    outputs: [{ id: 'text', label: '用户输入', type: 'text' }],
  },
  rewrite: {
    label: '生成提示词',
    inputs: [{ id: 'original', label: '参考提示词', type: 'text' }],
    outputs: [{ id: 'prompt', label: '提示词输出', type: 'text' }],
  },
  parameters: {
    label: '参数', field: '参数备注',
    inputs: [],
    outputs: [{ id: 'parameters', label: '生成参数', type: 'parameters' }],
  },
  audio: {
    label: '音频',
    inputs: [{ id: 'audio', label: '音频输入', type: 'audio' }],
    outputs: [{ id: 'audio', label: '音频输出', type: 'audio' }],
  },
  generate: {
    label: '生成音效',
    inputs: [
      { id: 'prompt', label: '提示词', type: 'text' },
      { id: 'parameters', label: '生成参数', type: 'parameters' },
      { id: 'reference', label: '参考音频', type: 'audio' },
    ],
    outputs: [{ id: 'audio', label: '音效', type: 'audio' }],
  },
} satisfies Record<string, NodeDefinition>;

export type NodeKind = keyof typeof definitions;
export type AudioClip = { id: string; name: string; url: string };
export const audioModels = {
  'seed-audio-1-5': { label: 'Seed-Audio 1.5', endpoint: '/api/audio/seed-audio/generate' },
} as const;
export type AudioModel = keyof typeof audioModels;
export const defaultAudioModel: AudioModel = 'seed-audio-1-5';
export type PromptMode = 'generate' | 'rewrite';
export const promptModels = {
  'deepseek-flash': 'DeepSeek Flash',
  'deepseek-v4-pro': 'DeepSeek V4 Pro',
} as const;
export type PromptModel = keyof typeof promptModels;
export type RewriteResult = { prompt: string; mode: 'deepseek' | 'draft' };
export type BlueprintNodeData = {
  kind: NodeKind;
  value: string;
  clips?: AudioClip[];
  audioModel?: AudioModel;
  referenceClipId?: string;
  count?: number;
  direction?: string;
  promptMode?: PromptMode;
  promptModel?: PromptModel;
  rewrite?: RewriteResult;
};
export type BlueprintNode = Node<BlueprintNodeData, 'blueprint'>;
export type Blueprint = { version: 1; nodes: BlueprintNode[]; edges: Edge[] };
export type SavedBlueprint = Omit<Blueprint, 'nodes'> & {
  nodes: Node<Omit<BlueprintNodeData, 'kind'> & { kind: NodeKind | 'reference' | 'preview' }, 'blueprint'>[];
};

export function restoreBlueprint(document: SavedBlueprint): Blueprint {
  const nodes = document.nodes.map((node): BlueprintNode => {
    const { kind } = node.data;
    return {
      ...node,
      data: { ...node.data, kind: kind === 'reference' || kind === 'preview' ? 'audio' : kind },
    };
  });
  const populatedNodes = nodes.filter((node) => node.data.kind !== 'audio' || node.data.clips?.length);
  const ids = new Set(populatedNodes.map(({ id }) => id));
  const edges = document.edges.filter(({ source, target }) => ids.has(source) && ids.has(target));
  return migratePromptInputs(populatedNodes, edges);
}

function migratePromptInputs(nodes: BlueprintNode[], edges: Edge[]): Blueprint {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const legacyInputs = new Map<string, string>();
  const references = new Set<string>();
  const connections = edges.filter((edge) => {
    if (byId.get(edge.target)?.data.kind !== 'rewrite') return true;
    if (edge.targetHandle === 'original') references.add(edge.target);
    if (edge.targetHandle !== 'direction') return true;
    const text = promptOutput(byId.get(edge.source)?.data);
    if (text !== undefined) legacyInputs.set(edge.target, text);
    return false;
  });
  const added: BlueprintNode[] = [];
  const migrated = nodes.map((node) => {
    if (node.data.kind !== 'rewrite') return node;
    const data = { ...node.data };
    const text = legacyInputs.get(node.id);
    if (text !== undefined) data.direction = text;
    if (data.value.trim()) {
      const alreadyConnected = references.has(node.id);
      let id = `reference-${node.id}`;
      while (byId.has(id)) id = `reference-${id}`;
      const reference = createNode('prompt', {
        x: node.position.x - 285,
        y: node.position.y + (alreadyConnected ? 160 : 0),
      }, id, data.value);
      added.push(reference);
      byId.set(id, reference);
      if (!alreadyConnected) {
        connections.push({
          id: `${id}-to-${node.id}`, source: id, sourceHandle: 'prompt', target: node.id, targetHandle: 'original',
        });
      }
      data.value = '';
    }
    return { ...node, data };
  });
  return {
    version: 1,
    nodes: [...migrated, ...added],
    edges: connections,
  };
}

export function createNode(
  kind: NodeKind,
  position: BlueprintNode['position'],
  id: string = crypto.randomUUID(),
  value = '',
): BlueprintNode {
  const data: BlueprintNodeData = { kind, value };
  if (kind === 'rewrite') data.promptMode = 'generate';
  return { id, type: 'blueprint', position, data };
}

export function promptOutput(data: BlueprintNodeData | undefined): string | undefined {
  if (data?.kind === 'rewrite') return data.rewrite?.prompt;
  if (data?.kind === 'prompt' || data?.kind === 'userInput') return data.value;
  return undefined;
}

export function connectedPromptNodes(source: string, nodes: BlueprintNode[], edges: Edge[]): Set<string> {
  const promptIds = new Set(nodes.filter((node) => node.data.kind === 'prompt').map(({ id }) => id));
  const connected = new Set<string>();
  const pending = [source];
  while (pending.length) {
    const parent = pending.pop()!;
    for (const edge of edges) {
      if (edge.source !== parent || edge.targetHandle !== 'prompt' || !promptIds.has(edge.target)
        || edge.target === source || connected.has(edge.target)) continue;
      connected.add(edge.target);
      pending.push(edge.target);
    }
  }
  return connected;
}

export function planPromptOutput(source: string, value: string, nodes: BlueprintNode[], edges: Edge[]) {
  const generator = nodes.find(({ id }) => id === source);
  if (!generator) return undefined;
  const targets = connectedPromptNodes(source, nodes, edges);
  if (targets.size) return { targets };
  const position = { x: generator.position.x + 285, y: generator.position.y };
  const output = createNode('prompt', position, undefined, value);
  const connection: Connection = {
    source, sourceHandle: 'prompt', target: output.id, targetHandle: 'prompt',
  };
  return { targets, output, connection };
}

export function duplicateNodes(ids: ReadonlySet<string>, nodes: BlueprintNode[], edges: Edge[]) {
  const copies = new Map<string, BlueprintNode>();
  for (const node of nodes) {
    if (!ids.has(node.id)) continue;
    const position = { x: node.position.x + 28, y: node.position.y + 28 };
    copies.set(node.id, {
      ...createNode(node.data.kind, position),
      data: structuredClone(node.data),
      selected: true,
    });
  }

  const copiedEdges: Edge[] = [];
  for (const edge of edges) {
    const source = copies.get(edge.source);
    const target = copies.get(edge.target);
    if (source && target) {
      copiedEdges.push({ ...edge, id: crypto.randomUUID(), source: source.id, target: target.id, selected: false });
    }
  }
  return { nodes: [...copies.values()], edges: copiedEdges };
}

export const initialBlueprint: Blueprint = {
  version: 1,
  nodes: [
    createNode('prompt', { x: 0, y: 0 }, 'prompt', '短促、柔和的科幻按钮确认音'),
    createNode('generate', { x: 285, y: 0 }, 'generate'),
  ],
  edges: [
    { id: 'prompt-generate', source: 'prompt', target: 'generate', sourceHandle: 'prompt', targetHandle: 'prompt' },
  ],
};

export function canConnect(connection: Connection | Edge, nodes: BlueprintNode[], edges: Edge[]) {
  const source = nodes.find((node) => node.id === connection.source);
  const target = nodes.find((node) => node.id === connection.target);
  if (!source || !target || source.id === target.id) return false;
  if (target.data.promptMode === 'generate' && connection.targetHandle === 'original') return false;

  const output = definitions[source.data.kind].outputs.find((port) => port.id === connection.sourceHandle);
  const input = definitions[target.data.kind].inputs.find((port) => port.id === connection.targetHandle);
  if (!output || output.type !== input?.type) return false;

  if (edges.some((edge) => edge.target === target.id && edge.targetHandle === input.id)) return false;

  const pending = [target.id];
  const visited = new Set<string>();
  while (pending.length) {
    const node = pending.pop()!;
    if (node === source.id) return false;
    if (visited.has(node)) continue;
    visited.add(node);
    for (const edge of edges) {
      if (edge.source === node) pending.push(edge.target);
    }
  }
  return true;
}

export function snapshot(nodes: BlueprintNode[], edges: Edge[]): Blueprint {
  return {
    version: 1,
    nodes: nodes.map(({ id, type, data, position }) => ({ id, type, data, position })),
    edges: edges.map(({ id, source, target, sourceHandle, targetHandle }) => ({
      id, source, target, sourceHandle, targetHandle,
    })),
  };
}
