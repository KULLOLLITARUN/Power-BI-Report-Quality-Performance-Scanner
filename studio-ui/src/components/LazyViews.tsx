// The 3D views pull in three.js (~490 KB). Loading them on demand keeps it out of the first
// paint: the landing page's text and buttons appear at once and the scene streams in after.
import React, { Suspense, lazy } from 'react';
import type { ModelMap as ModelMapType } from './ModelMap';
import type { DepGraph3D as DepGraph3DType } from './DepGraph3D';

const ModelMapImpl = lazy(() => import('./ModelMap').then((m) => ({ default: m.ModelMap })));
const DepGraphImpl = lazy(() => import('./DepGraph3D').then((m) => ({ default: m.DepGraph3D })));

export const Skeleton: React.FC<{ ambient?: boolean }> = ({ ambient }) => (
  <div className={`map-skel${ambient ? ' ambient' : ''}`} role="status" aria-label="Loading the 3D view" />
);

export const ModelMap: React.FC<React.ComponentProps<typeof ModelMapType>> = (props) => (
  <Suspense fallback={<Skeleton ambient={props.ambient} />}><ModelMapImpl {...props} /></Suspense>
);

export const DepGraph3D: React.FC<React.ComponentProps<typeof DepGraph3DType>> = (props) => (
  <Suspense fallback={<Skeleton />}><DepGraphImpl {...props} /></Suspense>
);

/** Start downloading the 3D chunk without rendering it (e.g. while the user is dropping a folder). */
export const preload3D = () => { void import('./ModelMap'); };
