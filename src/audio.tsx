import { createContext, useContext, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { createPortal } from 'react-dom';
import type { AudioClip } from './blueprint';

type Point = { x: number; y: number };
export type AudioActions = {
  chooseFiles: (target: string) => void;
  removeClip: (target: string, clipId: string) => void;
  moveClip: (source: string, clipId: string, point: Point) => void;
  generate: (target: string) => Promise<void>;
};

export const AudioActionsContext = createContext<AudioActions>(null!);

export function acceptsAudioDrop(event: DragEvent) {
  return event.dataTransfer.types.includes('Files');
}

function ClipName({ nodeId, clip }: { nodeId: string; clip: AudioClip }) {
  const { moveClip } = useContext(AudioActionsContext);
  const start = useRef<Point | null>(null);
  const [ghost, setGhost] = useState<Point>();
  return (
    <>
      <span
        className="clip-name"
        title={`拖动 ${clip.name}`}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          start.current = { x: event.clientX, y: event.clientY };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (start.current && Math.hypot(event.clientX - start.current.x, event.clientY - start.current.y) > 5) {
            setGhost({ x: event.clientX, y: event.clientY });
          }
        }}
        onPointerUp={(event) => {
          if (start.current && Math.hypot(event.clientX - start.current.x, event.clientY - start.current.y) > 5) {
            moveClip(nodeId, clip.id, { x: event.clientX, y: event.clientY });
          }
          start.current = null;
          setGhost(undefined);
        }}
        onLostPointerCapture={() => {
          start.current = null;
          setGhost(undefined);
        }}
      >{clip.name}</span>
      {ghost && createPortal(
        <span className="clip-ghost" style={{ left: ghost.x + 12, top: ghost.y + 12 }}>{clip.name}</span>,
        document.body,
      )}
    </>
  );
}

export function AudioContents({ nodeId, clips }: { nodeId: string; clips: AudioClip[] }) {
  const actions = useContext(AudioActionsContext);
  return (
    <section className="clip-list nodrag nowheel" aria-label="节点音频">
      {clips.map((clip) => (
        <div className="clip" key={clip.id}>
          <div className="clip-heading">
            <ClipName nodeId={nodeId} clip={clip} />
            <button aria-label={`移除 ${clip.name}`} onClick={() => actions.removeClip(nodeId, clip.id)}>×</button>
          </div>
          <audio controls preload="none" src={clip.url} aria-label={`试听 ${clip.name}`} />
        </div>
      ))}
      <button onClick={() => actions.chooseFiles(nodeId)}>＋ 添加音频</button>
    </section>
  );
}
