// The 3D views pull in three.js (~490 KB). Loading them on demand keeps it out of the first
// paint: the landing page's text and buttons appear at once and the scene streams in after.
import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import type { ModelMap as ModelMapType } from './ModelMap';
import type { DepGraph3D as DepGraph3DType } from './DepGraph3D';

const ModelMapImpl = lazy(() => import('./ModelMap').then((m) => ({ default: m.ModelMap })));
const DepGraphImpl = lazy(() => import('./DepGraph3D').then((m) => ({ default: m.DepGraph3D })));

export const Skeleton = React.forwardRef<HTMLDivElement, { ambient?: boolean }>(({ ambient }, ref) => (
  <div ref={ref} className={`map-skel${ambient ? ' ambient' : ''}`} role="status" aria-label="Loading the 3D view" />
));
Skeleton.displayName = 'Skeleton';

/**
 * True once the placeholder is on screen (or near it) AND the browser is idle. Building a scene
 * for a large model blocks the main thread for seconds, so the findings and tables paint first,
 * and a map that is scrolled out of view or on a hidden tab is never built at all.
 */
function useWhenNeeded(ref: React.RefObject<HTMLElement>): boolean {
  const [go, setGo] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (go || !ref.current) return;
    let idle = 0;
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (h: number) => void };
    const io = new IntersectionObserver(([en]) => {
      if (!en.isIntersecting) return;
      io.disconnect();
      if (w.requestIdleCallback) idle = w.requestIdleCallback(() => setGo(true), { timeout: 800 });
      else idle = window.setTimeout(() => setGo(true), 120);
    }, { rootMargin: '200px' });
    io.observe(ref.current);
    return () => { io.disconnect(); if (w.cancelIdleCallback && idle) w.cancelIdleCallback(idle); else window.clearTimeout(idle); };
  }, [go, ref]);
  return go;
}

export const ModelMap: React.FC<React.ComponentProps<typeof ModelMapType>> = (props) => {
  const ref = useRef<HTMLDivElement>(null);
  const go = useWhenNeeded(ref);
  if (!go) return <Skeleton ref={ref} ambient={props.ambient} />;
  return <Suspense fallback={<Skeleton ambient={props.ambient} />}><ModelMapImpl {...props} /></Suspense>;
};

export const DepGraph3D: React.FC<React.ComponentProps<typeof DepGraph3DType>> = (props) => {
  const ref = useRef<HTMLDivElement>(null);
  const go = useWhenNeeded(ref);
  if (!go) return <Skeleton ref={ref} />;
  return <Suspense fallback={<Skeleton />}><DepGraphImpl {...props} /></Suspense>;
};

/** Start downloading the 3D chunk without rendering it (e.g. while the user is dropping a folder). */
export const preload3D = () => { void import('./ModelMap'); };
