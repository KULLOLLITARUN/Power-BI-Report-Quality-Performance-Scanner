// Runs the in-browser scan off the main thread so the page stays responsive on large models.
import { parseDroppedPbip, type DroppedFile } from './clientScanner';

export interface ScanRequest { id: number; files: DroppedFile[]; projectName: string }
export type ScanReply =
  | { id: number; type: 'progress'; fraction: number; label: string }
  | { id: number; type: 'done'; result: ReturnType<typeof parseDroppedPbip> }
  | { id: number; type: 'error'; message: string };

const ctx = self as unknown as { onmessage: ((e: MessageEvent<ScanRequest>) => void) | null; postMessage(m: ScanReply): void };

ctx.onmessage = (e) => {
  const { id, files, projectName } = e.data;
  let last = 0;
  try {
    const result = parseDroppedPbip(files, projectName, (fraction, label) => {
      const now = performance.now();
      if (now - last < 40) return; // the page only needs ~25 updates a second
      last = now;
      ctx.postMessage({ id, type: 'progress', fraction, label });
    });
    ctx.postMessage({ id, type: 'done', result });
  } catch (err) {
    ctx.postMessage({ id, type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
