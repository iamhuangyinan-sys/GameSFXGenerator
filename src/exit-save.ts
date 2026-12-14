import type { Blueprint } from './blueprint';

export type BlueprintChange = { id: string; document: Blueprint };
type ExitSave = { id: string; changes: BlueprintChange[] };

const endpoint = '/api/blueprints/exit-save';
const prefix = 'game-sfx:exit-save:';

export function saveOnExit(changes: BlueprintChange[]) {
  if (!changes.length) return;
  const batch: ExitSave = { id: crypto.randomUUID(), changes };
  const key = `${prefix}${Date.now()}:${batch.id}`;
  const body = JSON.stringify(batch);
  try {
    // Browsers can reject a beacon if its body exceeds the pending keepalive budget.
    localStorage.setItem(key, body);
  } catch {
    // Still try to deliver the batch if browser storage is unavailable.
  }
  try {
    navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }));
  } catch {
    // The stored batch will be retried when the workspace opens.
  }
}

export async function recoverExitSaves(onSaved?: (change: BlueprintChange) => void) {
  let keys: string[];
  try {
    keys = Object.keys(localStorage).filter((key) => key.startsWith(prefix)).sort();
  } catch {
    return;
  }
  for (const key of keys) {
    const body = localStorage.getItem(key);
    if (!body) continue;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    if (!response.ok) throw new Error(String(response.status));
    localStorage.removeItem(key);
    if (onSaved) {
      const batch: ExitSave = JSON.parse(body);
      batch.changes.forEach(onSaved);
    }
  }
}
