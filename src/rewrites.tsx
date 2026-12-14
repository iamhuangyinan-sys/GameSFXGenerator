import { createContext, useContext, useState } from 'react';
import { useNodeConnections, useNodesData, useReactFlow } from '@xyflow/react';
import { promptModels, promptOutput } from './blueprint';
import type { BlueprintNode, BlueprintNodeData, PromptMode, PromptModel, RewriteResult } from './blueprint';

export const PromptActionsContext = createContext<{
  reportStatus: (status: string) => void;
  writePrompt: (nodeId: string, value: string) => void;
  publishPrompt: (nodeId: string, result: RewriteResult) => void;
}>(null!);

export function RewriteContents({ nodeId, data }: { nodeId: string; data: BlueprintNodeData }) {
  const { updateNodeData } = useReactFlow<BlueprintNode>();
  const { reportStatus, publishPrompt } = useContext(PromptActionsContext);
  const [edge] = useNodeConnections({ id: nodeId, handleType: 'target', handleId: 'original' });
  const source = useNodesData<BlueprintNode>(edge?.source ?? '');
  const reference = promptOutput(source?.data);
  const userInput = data.direction ?? '';
  const [busy, setBusy] = useState(false);
  const mode = data.promptMode ?? 'rewrite';
  const model = data.promptModel ?? 'deepseek-flash';
  const isRewrite = mode === 'rewrite';

  async function rewrite() {
    setBusy(true);
    reportStatus('');
    try {
      const response = await fetch('/api/prompts/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, mode, original: isRewrite ? reference : undefined, user_input: userInput }),
      });
      if (!response.ok) {
        reportStatus(response.status === 412 ? '未正确配置 API' : '生成失败');
        return;
      }
      const result: RewriteResult = await response.json();
      publishPrompt(nodeId, result);
    } catch {
      reportStatus('生成失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rewrite-fields nodrag nowheel">
      <label className="prompt-mode">
        模式
        <select
          value={mode}
          disabled={busy}
          onChange={(event) => {
            updateNodeData(nodeId, { promptMode: event.target.value as PromptMode, rewrite: undefined });
          }}
        >
          <option value="generate">直接生成提示词</option>
          <option value="rewrite">修改提示词</option>
        </select>
      </label>
      <label className="prompt-mode">
        模型
        <select
          value={model}
          disabled={busy}
          onChange={(event) => updateNodeData(nodeId, { promptModel: event.target.value as PromptModel })}
        >
          {Object.entries(promptModels).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
      <textarea
        aria-label="用户输入"
        placeholder={isRewrite ? '例如：起音更干脆，尾音减半' : '例如：像触碰一块活的玻璃'}
        value={userInput}
        readOnly={busy}
        onChange={(event) => updateNodeData(nodeId, { direction: event.target.value })}
      />
      <button
        onClick={rewrite}
        disabled={busy || (isRewrite && !reference?.trim()) || !userInput.trim()}
        title={isRewrite && !reference?.trim() ? '请连接含有文本的参考提示词节点' : undefined}
      >
        {busy ? '正在生成…' : '生成新提示词'}
      </button>
    </section>
  );
}
