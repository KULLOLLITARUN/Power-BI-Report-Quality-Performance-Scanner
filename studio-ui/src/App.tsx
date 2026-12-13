import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, CircleX, FolderDown } from 'lucide-react';
import type { AuditFinding, ScanResult } from './types';
import { apiFetch, hasStudioToken } from './utils/api';
import { useTheme } from './hooks/useTheme';
import { scanFilesOffThread } from './lib/scanClient';
import { SAMPLE_BANANAS_REPORT, SAMPLE_ENTERPRISE_REPORT, sampleHistory } from './data/sampleReports';
import { readDataTransfer, readFileList, unsupportedFileMessage, type ReadFolderResult } from './lib/files';
import { recordScan, shortTime, type HistoryPoint } from './lib/history';
import { Rail, TabBar, TopBar, TABS, type TabId } from './components/Shell';
import { FileBrowserModal } from './components/FileBrowserModal';
import { ToastProvider, useToast } from './components/ui';
import { WaterFill } from './components/Water';
import { Landing } from './screens/Landing';
import { errorMessage } from './lib/errors';
import { Overview } from './screens/Overview';
import { ModelScreen } from './screens/ModelScreen';
import { MeasuresScreen } from './screens/MeasuresScreen';
import { PagesScreen } from './screens/PagesScreen';
import { FixesScreen } from './screens/FixesScreen';
import { CompareScreen } from './screens/CompareScreen';
import { AgentScreen } from './screens/AgentScreen';

type Mode = 'local' | 'browser' | 'demo';
const TAB_IDS = new Set<string>(TABS.map((t) => t.id));
const tabFromHash = (): TabId => {
  const h = window.location.hash.replace('#', '');
  return (TAB_IDS.has(h) ? h : 'overview') as TabId;
};

export const App: React.FC = () => (
  <ToastProvider>
    <Studio />
  </ToastProvider>
);

const Studio: React.FC = () => {
  const toast = useToast();
  const { theme, toggleTheme } = useTheme();
  const [hasBackend, setHasBackend] = useState(false);
  const [healthChecked, setHealthChecked] = useState(false);
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [path, setPath] = useState('');
  const [mode, setMode] = useState<Mode | null>(null);
  const [scannedAt, setScannedAt] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryPoint[]>([]);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<{ fraction: number; label: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTabState] = useState<TabId>(tabFromHash);
  const [dragging, setDragging] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [measureTarget, setMeasureTarget] = useState<string | null>(null);
  const [pageTarget, setPageTarget] = useState<string | null>(null);
  const [ruleCount, setRuleCount] = useState<number | null>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);

  const setTab = useCallback((t: TabId) => {
    setTabState(t);
    if (window.location.hash !== `#${t}`) history_replace(`#${t}`);
    window.scrollTo({ top: 0 });
  }, []);
  useEffect(() => {
    const onHash = () => setTabState(tabFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // ---- local engine detection
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/health');
        const ok = res.ok && (res.headers.get('content-type') || '').includes('application/json') && (await res.json())?.status === 'ok';
        // A server that answers but never handed this page its token (a hosted copy) cannot
        // serve folder calls, so treat it as no local engine and scan in the browser.
        setHasBackend(!!ok && hasStudioToken());
      } catch {
        setHasBackend(false);
      } finally {
        setHealthChecked(true);
      }
    })();
  }, []);

  useEffect(() => {
    if (!hasBackend) return;
    apiFetch('/api/mcp/rules').then((r) => (r.ok ? r.json() : null)).then((d) => d?.rules && setRuleCount(Object.keys(d.rules).length)).catch(() => {});
  }, [hasBackend]);

  const finishScan = useCallback((result: ScanResult, where: string, how: Mode, keepTab: boolean) => {
    setScan(result);
    setPath(where);
    setMode(how);
    setScannedAt(shortTime(new Date().toISOString()));
    setHistory(how === 'demo' ? sampleHistory(result) : recordScan(where, result));
    setError(null);
    if (!keepTab) setTab('overview');
  }, [setTab]);

  const scanPath = useCallback(async (target: string, keepTab = false) => {
    const p = target.trim();
    if (!p) return;
    setLoading(true); setError(null);
    try {
      const res = await apiFetch('/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p }) });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.detail || `The scan failed (${res.status}).`);
      if (!data) throw new Error('The local engine did not return a scan result.');
      finishScan(data, p, 'local', keepTab);
    } catch (e) {
      setError(errorMessage(e) || 'The scan failed.');
    } finally {
      setLoading(false);
    }
  }, [finishScan]);

  const scanFiles = useCallback(async (read: ReadFolderResult) => {
    if (!read.files.length) {
      setError(unsupportedFileMessage(read.unsupported)
        ?? 'That folder has no Power BI project files (.pbip, .tmdl, .bim or report JSON). Pick the folder that contains the .pbip file.');
      return;
    }
    setProgress({ fraction: 0, label: 'Reading project files' });
    try {
      // The parse runs in a worker, so the loading animation and the page stay responsive.
      const result = await scanFilesOffThread(read.files, read.projectName, (fraction, label) => setProgress({ fraction, label }));
      finishScan(result, read.projectName, 'browser', false);
    } catch (e) {
      setError(`Could not read this project: ${errorMessage(e)}`);
    } finally {
      setProgress(null);
    }
  }, [finishScan]);

  const loadDemo = (which: 'enterprise' | 'bananas', keepTab = false) => {
    const data = which === 'bananas' ? SAMPLE_BANANAS_REPORT : SAMPLE_ENTERPRISE_REPORT;
    finishScan(data, data.source_path, 'demo', keepTab);
  };

  // ---- initial URL. ?demo= loads at once; ?path= waits for the engine check, then scans.
  useEffect(() => {
    const demo = new URLSearchParams(window.location.search).get('demo');
    if (demo) loadDemo(demo.includes('banana') ? 'bananas' : 'enterprise', true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const booted = useRef(false);
  useEffect(() => {
    if (!healthChecked || booted.current) return;
    booted.current = true;
    const params = new URLSearchParams(window.location.search);
    const initialPath = params.get('path');
    if (initialPath && !params.get('demo')) {
      if (hasBackend) scanPath(initialPath, true);
      else setError('Scanning a path needs the local engine. Start Studio with `pbiscan studio <path>`, or open the folder here instead.');
    }
  }, [healthChecked, hasBackend, scanPath]);

  const goHome = () => { setScan(null); setMode(null); setPath(''); setError(null); setTab('overview'); };

  // ---- opening projects
  const openProject = async () => {
    if (!hasBackend) { folderInput.current?.click(); return; }
    try {
      const res = await apiFetch('/api/native-dialog', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'folder' }) });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.path && !data.canceled) { scanPath(data.path); return; }
      if (res.ok && data.canceled) return;
      setBrowserOpen(true); // no native dialog on this machine: use the in-app browser
    } catch {
      setBrowserOpen(true);
    }
  };

  const onFolderPicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const list = e.target.files;
    if (!list?.length) return;
    setLoading(true);
    try {
      const read = await readFileList(list);
      await scanFiles(read);
    } catch (err) {
      setError(`Could not read the folder: ${errorMessage(err)}`);
    } finally {
      setLoading(false);
      e.target.value = '';
    }
  };

  // ---- drag and drop anywhere on the page
  useEffect(() => {
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types || []).includes('Files');
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (tab === 'compare') return;
      dragDepth.current++;
      setDragging(true);
    };
    const over = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const leave = () => {
      if (tab === 'compare') return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    };
    const drop = async (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      if (tab === 'compare') {
        toast('Drop onto Baseline or Current to compare.', 'info');
        return;
      }
      if (!e.dataTransfer?.items) return;
      setLoading(true);
      try {
        const read = await readDataTransfer(e.dataTransfer.items);
        await scanFiles(read);
      } catch (err) {
        setError(`Could not read the dropped folder: ${errorMessage(err)}`);
      } finally {
        setLoading(false);
      }
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, [scanFiles, tab, toast]);

  useEffect(() => {
    if (tab === 'compare') {
      dragDepth.current = 0;
      setDragging(false);
    }
  }, [tab]);

  // ---- actions on a loaded scan
  const suppress = async (list: AuditFinding[]) => {
    try {
      // One request per finding, then a single rescan, so a group of 13 does not rescan 13 times.
      let message = '';
      let saved = 0;
      try {
      for (const f of list) {
        const res = await apiFetch('/api/suppress', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_path: path, rule_id: f.rule_id, location: f.location || '', reason: 'Suppressed in pbiscan Studio' }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || `Suppressing failed (${res.status}).`);
        message = data.message ?? '';
        saved += 1;
      }
      } finally {
        // Show what was saved even if a later request failed.
        if (saved > 0 && saved < list.length) await scanPath(path, true);
      }
      toast(list.length === 1 ? `Suppressed ${list[0].rule_id}. ${message}`.trim() : `Suppressed ${list.length} findings of ${list[0].rule_id}.`);
      await scanPath(path, true);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  const exportAs = async (format: string) => {
    try {
      const res = await apiFetch('/api/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project_path: path, format }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `Export failed (${res.status}).`);
      const url = URL.createObjectURL(new Blob([data.content], { type: data.mime || 'text/plain' }));
      const a = document.createElement('a');
      a.href = url; a.download = data.filename || `pbiscan.${format}`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(`Saved ${a.download}.`);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  const openFinding = useCallback(() => setTab('overview'), [setTab]);
  const openMeasure = useCallback((name: string) => { setMeasureTarget(name); setTab('measures'); }, [setTab]);
  const openPage = useCallback((name: string) => { setPageTarget(name); setTab('pages'); }, [setTab]);

  const openFindings = useMemo(() => (scan?.findings || []).filter((f) => !f.suppressed), [scan]);
  const counts = scan ? {
    overview: openFindings.length,
    model: (scan.tables || []).length,
    measures: (scan.measures || []).length,
    pages: (scan.pages || []).length,
  } : {};

  useEffect(() => {
    document.title = scan ? `${scan.report_name.replace(/\.pbip$/i, '')} · pbiscan Studio` : 'pbiscan Studio';
  }, [scan]);

  const projectName = scan ? scan.report_name.replace(/\.pbip$/i, '') : '';

  const standalone = !scan && (tab === 'compare' || tab === 'agent');

  let body: React.ReactNode;
  if (loading) {
    body = (
      <div className="loading" role="status">
        <div className="orb" aria-hidden="true"><WaterFill mode={progress ? 'level' : 'loop'} fraction={progress?.fraction} /></div>
        <strong>{progress ? `${progress.label}…` : 'Reading the model, DAX and report pages…'}</strong>
        <span className="muted">{progress ? `${Math.round(progress.fraction * 100)}%` : 'Large models can take a few seconds.'}</span>
      </div>
    );
  } else if (standalone) {
    body = (
      <>
        <div><button className="btn btn-ghost" onClick={() => setTab('overview')}><ArrowLeft aria-hidden="true" />Back</button></div>
        {tab === 'compare' ? <CompareScreen hasBackend={hasBackend} activeScan={scan} /> : <AgentScreen hasBackend={hasBackend} onRuleCount={setRuleCount} />}
      </>
    );
  } else if (!scan) {
    body = <Landing hasBackend={hasBackend} dragging={dragging} onOpen={openProject} onBrowse={() => setBrowserOpen(true)} onCompare={() => setTab('compare')} onDemo={(w) => loadDemo(w)} />;
  } else {
    const isLocal = mode === 'local';
    body = {
      overview: <Overview scan={scan} history={history} canSuppress={hasBackend && isLocal} onSuppress={suppress}
                          onOpenFixes={() => setTab('fixes')} onOpenMeasure={openMeasure} onOpenPage={openPage} />,
      model: <ModelScreen scan={scan} findings={openFindings} onOpenFinding={openFinding} onOpenMeasure={openMeasure} />,
      measures: <MeasuresScreen scan={scan} findings={openFindings} initial={measureTarget} hasBackend={hasBackend} onOpenFinding={openFinding} onOpenPage={openPage} />,
      pages: <PagesScreen scan={scan} findings={openFindings} initial={pageTarget} onOpenFinding={openFinding} />,
      fixes: <FixesScreen projectPath={path} findings={openFindings} hasBackend={hasBackend} isLocal={isLocal} onApplied={() => scanPath(path, true)} />,
      compare: <CompareScreen hasBackend={hasBackend} initialBaseline={isLocal ? path : ''} activeScan={scan} />,
      agent: <AgentScreen hasBackend={hasBackend} onRuleCount={setRuleCount} />,
    }[tab];
  }

  return (
    <div className={`shell${scan ? '' : ' no-rail'}`}>
      <input ref={folderInput} type="file" className="sr-only" tabIndex={-1} aria-hidden="true" onChange={onFolderPicked}
             webkitdirectory="" directory="" multiple />
      {scan && <Rail tab={tab} onTab={setTab} counts={counts} hasBackend={hasBackend} onHome={goHome} ruleCount={ruleCount} projectName={projectName} projectPath={path || scan.source_path} />}
      <div className="main-col">
        {mode === 'demo' && (
          <div className="demo-banner">Sample project with made-up data. Open your own project to scan it.
            <button className="btn" onClick={goHome}>Close sample</button>
          </div>
        )}
        <TopBar tab={tab} scan={scan} mode={mode} scannedAt={scannedAt} hasBackend={hasBackend} loading={loading} theme={theme}
                onOpen={openProject} onRescan={() => scanPath(path, true)} onExport={exportAs} onToggleTheme={toggleTheme} onHome={goHome} />
        <main className="content" id="main">
          {error && (
            <div className="notice error" role="alert">
              <CircleX aria-hidden="true" />
              <span className="grow"><strong>Scan failed.</strong> {error}</span>
              <button className="btn btn-sm" onClick={() => setError(null)}>Dismiss</button>
            </div>
          )}
          {body}
        </main>
      </div>
      {scan && <TabBar tab={tab} onTab={setTab} findings={openFindings.length} onOpen={openProject} projectName={projectName} scannedAt={scannedAt} theme={theme} onToggleTheme={toggleTheme} />}
      <FileBrowserModal open={browserOpen} onClose={() => setBrowserOpen(false)} onSelect={(p) => scanPath(p)} />
      {/* The landing page's drop box shows its own state; elsewhere the whole window is the target. */}
      {dragging && scan && tab !== 'compare' && (
        <div className="drop-overlay" role="status">
          <div><FolderDown aria-hidden="true" /><strong>Drop the project folder to scan it</strong>
            <span>It replaces the project open now. Files are read in this tab and never uploaded.</span></div>
        </div>
      )}
    </div>
  );
};

function history_replace(hash: string) {
  try {
    window.history.replaceState(window.history.state, '', hash);
  } catch {
    window.location.hash = hash;
  }
}

