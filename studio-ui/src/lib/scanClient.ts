// Scans dropped project files in a Web Worker, falling back to the main thread when workers
// are unavailable (old browsers, test environments) or fail to start.
import { parseDroppedPbip, type DroppedFile, type ScanProgress } from '../engine/clientScanner';
import type { ScanReply } from '../engine/scanWorker';
import type { ScanResult } from '../types';

let nextId = 1;

function inline(files: DroppedFile[], projectName: string, onProgress?: ScanProgress): ScanResult {
  return parseDroppedPbip(files, projectName, onProgress);
}

export function scanFilesOffThread(files: DroppedFile[], projectName: string, onProgress?: ScanProgress): Promise<ScanResult> {
  if (typeof Worker === 'undefined') return Promise.resolve().then(() => inline(files, projectName, onProgress));
  return new Promise<ScanResult>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('../engine/scanWorker.ts', import.meta.url), { type: 'module' });
    } catch {
      Promise.resolve().then(() => inline(files, projectName, onProgress)).then(resolve, reject);
      return;
    }
    const id = nextId++;
    let settled = false;
    const finish = (fn: () => void) => { if (settled) return; settled = true; worker.terminate(); fn(); };
    worker.onmessage = (e: MessageEvent<ScanReply>) => {
      const m = e.data;
      if (m.id !== id) return;
      if (m.type === 'progress') onProgress?.(m.fraction, m.label);
      else if (m.type === 'done') finish(() => resolve(m.result));
      else finish(() => reject(new Error(m.message)));
    };
    // The worker script failed to load or crashed: scan here instead so the user still gets a result.
    worker.onerror = () => finish(() => { Promise.resolve().then(() => inline(files, projectName, onProgress)).then(resolve, reject); });
    worker.postMessage({ id, files, projectName });
  });
}
