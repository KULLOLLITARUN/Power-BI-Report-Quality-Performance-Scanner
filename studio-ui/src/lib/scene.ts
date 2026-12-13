// The 3D "data city": tables stand on a floor as boxes (footprint and height
// grow with column count; colour = role), relationships are arcs between box
// tops, and dots on the arcs travel the way filters propagate (one side to many
// side). An optional report layer floats a page above the model with a thread
// from every visual down to each table it reads.
import * as THREE from 'three';
import type { PageInfo, RelationshipInfo, TableInfo } from '../types';
import { cardinalityLabel, isBidirectional, isManySide, relKey, type TableRole } from './model';
import { SEV, type Severity } from './severity';
import { anime, prefersReducedMotion } from './motion';
import { boxSize, layoutTables, persistentLabels } from './layout';
import {
  applyEnvironment, makeGlow, makeRing, makeTrails, pulsePhase, setGlowBlend, trailParam,
  type GlowSprite, type TrailLayer,
} from './fx';

export interface ReportLayer {
  page: PageInfo;
  /** For each visual (same order as page.visuals), the model tables it reads. */
  visualTables: string[][];
  /** Indexes of visuals beyond the per-page limit, in reading order. */
  overLimit: Set<number>;
}

export interface SceneData {
  tables: TableInfo[];
  relationships: RelationshipInfo[];
  roles: Map<string, TableRole>;
  tableSeverity: Map<string, Severity>;
  relSeverity: Map<string, Severity>;
  findingCounts: Map<string, number>;
  report?: ReportLayer | null;
}

export interface SceneCallbacks {
  onTableClick?: (name: string | null) => void;
  onVisualClick?: (index: number | null) => void;
  /** Start turning at once instead of waiting for the usual idle pause. */
  spinFromStart?: boolean;
  /** Decorative use (landing hero): cheaper shadows and pixel ratio so it starts fast. */
  lite?: boolean;
}

interface Node {
  t: TableInfo; role: TableRole; i: number;
  mesh: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  edges: THREE.LineSegments<THREE.EdgesGeometry, THREE.LineBasicMaterial>;
  flag: THREE.Mesh<THREE.OctahedronGeometry, THREE.MeshStandardMaterial> | null;
  /** Floor ring that pulses outward under a table that has findings. */
  ring: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial> | null;
  glow: GlowSprite | null;
  label: HTMLDivElement;
  x: number; z: number; w: number; h: number; d: number;
  s: number; L: { v: number };
  r0: number; inFocus: boolean;
}

interface Link {
  r: RelationshipInfo; key: string;
  line: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial | THREE.LineDashedMaterial>;
  curve: THREE.QuadraticBezierCurve3;
  sev: Severity | null;
  inFocus: boolean;
  cards: [HTMLDivElement, number][];
}

interface Tile {
  i: number;
  mesh: THREE.Mesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;
  edges: THREE.LineSegments<THREE.EdgesGeometry, THREE.LineBasicMaterial>;
  threads: { table: string; line: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial> }[];
  slicer: boolean; over: boolean; hidden: boolean;
}

const GRID_Y = 0.003;
const IDLE_BEFORE_SPIN = 3;
/** Above this many tables the scene drops shadows, reflections, floor rings and glow sprites. It
 *  blocked the page for seconds on 400 tables; the boxes, arcs, flags and labels stay the same. */
const BIG_MODEL = 150;

export class ModelScene {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(32, 1, 0.1, 500);
  private home = { theta: 0.62, phi: 0.98, r: 25, tx: 0, ty: 0.4, tz: 0 };
  private cam = { ...this.home };
  private ground: THREE.Mesh<THREE.PlaneGeometry, THREE.ShadowMaterial>;
  private grid: THREE.GridHelper;
  private nodes: Node[] = [];
  private byId = new Map<string, Node>();
  private links: Link[] = [];
  private linkFade = { o: 0 };
  private flows: { l: Link; rev: boolean }[] = [];
  private points: THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial>;
  private trails: TrailLayer[] = [];
  private envFx: { dispose(): void } | null = null;
  private pPos: Float32Array; private pCol: Float32Array;
  private plate: { group: THREE.Group; mesh: THREE.Mesh; edges: THREE.LineSegments; label: HTMLDivElement; y: number; s: { v: number } } | null = null;
  private tiles: Tile[] = [];
  private focusTables: Set<string> | null = null;
  private focusRels = new Set<string>();
  private marked: string | null = null;
  private hovered: string | null = null;
  private hoveredTile: number | null = null;
  private selectedTile: number | null = null;
  private flow = true;
  private reduce = prefersReducedMotion();
  private raf = 0; private tPrev = performance.now(); private clock = 0; private idle = 0;
  private visible = true;
  private drag: { x: number; y: number; moved: number; id: number } | null = null;
  private ray = new THREE.Raycaster(); private ndc = new THREE.Vector2();
  private v = new THREE.Vector3(); private tmp = new THREE.Vector3();
  private observers: { disconnect(): void }[] = [];
  private cleanups: (() => void)[] = [];
  private maxH = 1;
  readonly ok: boolean;

  static supported(): boolean {
    try {
      const c = document.createElement('canvas');
      return !!(c.getContext('webgl2') || c.getContext('webgl'));
    } catch {
      return false;
    }
  }

  constructor(
    private stage: HTMLElement,
    private labels: HTMLElement,
    private tip: HTMLElement,
    private data: SceneData,
    private cb: SceneCallbacks = {},
  ) {
    const big = data.tables.length > BIG_MODEL;
    this.renderer = new THREE.WebGLRenderer({ antialias: !big, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, big ? 1 : cb.lite ? 1.5 : 2));
    this.renderer.shadowMap.enabled = !big;
    this.renderer.shadowMap.type = cb.lite ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
    this.renderer.domElement.setAttribute('aria-hidden', 'true');
    stage.prepend(this.renderer.domElement);
    this.ok = true;

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x9aa6b4, 0.55));
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.28));
    const sun = new THREE.DirectionalLight(0xffffff, 0.75);
    sun.position.set(10, 22, 8);
    sun.castShadow = !big;
    sun.shadow.mapSize.set(cb.lite ? 1024 : 2048, cb.lite ? 1024 : 2048);
    sun.shadow.bias = -0.0008;
    this.scene.add(sun);
    // Soft studio reflections: the plain lights above stay, this only adds depth and a faint sheen.
    this.envFx = big ? null : applyEnvironment(this.renderer, this.scene, 0.3);

    // ---- tables
    const pos = layoutTables(data.tables, data.relationships, data.roles);
    let extent = 4;
    data.tables.forEach((t, i) => {
      const role = data.roles.get(t.name) ?? 'dim';
      const { w, d, h } = boxSize(t, role);
      const p = pos.get(t.name)!;
      extent = Math.max(extent, Math.abs(p.x) + w, Math.abs(p.z) + d);
      this.maxH = Math.max(this.maxH, h);
      const geo = new THREE.BoxGeometry(w, h, d); geo.translate(0, h / 2, 0);
      const mesh = new THREE.Mesh(geo, big
        ? new THREE.MeshStandardMaterial({ roughness: 0.66, metalness: 0.03, transparent: true })
        : new THREE.MeshPhysicalMaterial({ roughness: 0.66, metalness: 0.03, clearcoat: 0.22, clearcoatRoughness: 0.45, transparent: true }));
      mesh.castShadow = !big; mesh.receiveShadow = !big;
      mesh.position.set(p.x, 0, p.z);
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ transparent: true }));
      mesh.add(edges);
      this.scene.add(mesh);
      let flag: Node['flag'] = null;
      if (data.tableSeverity.get(t.name)) {
        flag = new THREE.Mesh(new THREE.OctahedronGeometry(0.2), new THREE.MeshStandardMaterial({ roughness: 0.5, transparent: true }));
        flag.castShadow = !big;
        this.scene.add(flag);
      }
      let ring: Node['ring'] = null, glow: Node['glow'] = null;
      if (flag && !big) {
        ring = makeRing();
        ring.position.set(p.x, GRID_Y + 0.01, p.z);
        this.scene.add(ring);
        glow = makeGlow();
        this.scene.add(glow);
      }
      const label = document.createElement('div');
      label.className = 'tlabel' + (role === 'fact' ? ' fact' : '');
      label.textContent = t.name;
      if (role === 'fact') {
        const small = document.createElement('small');
        small.textContent = `${t.column_count} cols · ${t.measures_count} measures`;
        label.appendChild(small);
      }
      labels.appendChild(label);
      const node: Node = {
        t, role, i, mesh, edges, flag, ring, glow, label, x: p.x, z: p.z, w, h, d,
        s: this.reduce ? 1 : 0, L: { v: 0 }, r0: Math.max(w, d) * 0.62, inFocus: true,
      };
      mesh.userData.node = node;
      this.nodes.push(node);
      this.byId.set(t.name, node);
    });

    const labelled = persistentLabels(data.tables, data.relationships, data.roles);
    this.nodes.forEach((n) => { if (!labelled.has(n.t.name)) n.label.dataset.quiet = '1'; });

    const groundSize = Math.max(40, extent * 4);
    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(groundSize, groundSize), new THREE.ShadowMaterial({ opacity: 0.14 }));
    this.ground.rotation.x = -Math.PI / 2; this.ground.receiveShadow = true;
    this.scene.add(this.ground);
    const gridSize = Math.ceil(extent * 2.6 / 2) * 2;
    this.grid = new THREE.GridHelper(gridSize, gridSize);
    this.grid.position.y = GRID_Y;
    (this.grid.material as THREE.LineBasicMaterial).transparent = true;
    (this.grid.material as THREE.LineBasicMaterial).opacity = 0.6;
    this.scene.add(this.grid);
    Object.assign(sun.shadow.camera, { left: -extent - 4, right: extent + 4, top: extent + 4, bottom: -extent - 4, near: 1, far: 80 });

    // ---- relationships
    for (const r of data.relationships) {
      const A = this.byId.get(r.from_table), B = this.byId.get(r.to_table);
      if (!A || !B || A === B) continue;
      const a = new THREE.Vector3(A.x, A.h + 0.02, A.z);
      const b = new THREE.Vector3(B.x, B.h + 0.02, B.z);
      const mid = a.clone().add(b).multiplyScalar(0.5);
      mid.y = Math.max(a.y, b.y) + a.distanceTo(b) * 0.22 + 0.6;
      const curve = new THREE.QuadraticBezierCurve3(a, mid, b);
      const geo = new THREE.BufferGeometry().setFromPoints(curve.getPoints(48));
      const m2m = (r.cardinality || '').toLowerCase() === 'manytomany';
      const inactive = r.is_active === false;
      const mat = m2m || inactive
        ? new THREE.LineDashedMaterial({ dashSize: inactive ? 0.12 : 0.26, gapSize: inactive ? 0.18 : 0.16, transparent: true })
        : new THREE.LineBasicMaterial({ transparent: true });
      const line = new THREE.Line(geo, mat);
      if (m2m || inactive) line.computeLineDistances();
      this.scene.add(line);
      const [cf, ct] = cardinalityLabel(r);
      const mk = (txt: string) => {
        const el = document.createElement('div');
        el.className = 'clabel'; el.textContent = txt; el.hidden = true;
        labels.appendChild(el);
        return el;
      };
      const key = relKey(r);
      this.links.push({ r, key, line, curve, sev: data.relSeverity.get(key) ?? null, inFocus: true, cards: [[mk(cf), 0.1], [mk(ct), 0.9]] });
    }
    for (const l of this.links) {
      if (l.r.is_active === false) continue;
      const fromMany = isManySide(l.r, 'from'), toMany = isManySide(l.r, 'to');
      // filters flow from the one side to the many side; curve t=0 is the "from" table
      if (!fromMany || toMany || isBidirectional(l.r)) this.flows.push({ l, rev: false });
      if (fromMany || isBidirectional(l.r)) this.flows.push({ l, rev: true });
    }
    const PER = 3;
    this.pPos = new Float32Array(Math.max(1, this.flows.length * PER) * 3);
    this.pCol = new Float32Array(this.pPos.length);
    const pGeo = new THREE.BufferGeometry();
    pGeo.setAttribute('position', new THREE.BufferAttribute(this.pPos, 3));
    pGeo.setAttribute('color', new THREE.BufferAttribute(this.pCol, 3));
    this.points = new THREE.Points(pGeo, new THREE.PointsMaterial({ size: 0.17, vertexColors: true, transparent: true }));
    this.scene.add(this.points);
    this.trails = makeTrails(this.flows.length * PER, pGeo.attributes.color as THREE.BufferAttribute);
    this.trails.forEach((tl) => this.scene.add(tl.points));

    // ---- report layer
    if (data.report) this.buildReport(data.report, extent);

    // ---- camera framing
    const R = extent * 2.5 + 7;
    this.home = data.report
      ? { theta: 0.62, phi: 1.12, r: R + 6, tx: 0, ty: (this.plate?.y ?? 4) * 0.5, tz: 0 }
      : { theta: 0.62, phi: 0.98, r: R, tx: 0, ty: 0.4, tz: 0 };
    this.cam = { ...this.home };
    if (cb.spinFromStart) this.idle = IDLE_BEFORE_SPIN;

    this.bindEvents();
    this.paint();
    this.intro();
    this.raf = requestAnimationFrame(this.frame);
  }

  // ---------------------------------------------------------------- report layer
  private buildReport(rep: ReportLayer, extent: number) {
    const pw = rep.page.width || 1280, ph = rep.page.height || 720;
    const plateW = Math.min(24, Math.max(9, extent * 1.7));
    const plateD = plateW * (ph / pw);
    const y = this.maxH + 4.2;
    const group = new THREE.Group();
    group.position.set(0, y, 0);
    const geo = new THREE.BoxGeometry(plateW, 0.06, plateD);
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.55, roughness: 0.9 }));
    mesh.receiveShadow = true;
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ transparent: true }));
    group.add(mesh); group.add(edges);
    this.scene.add(group);
    const label = document.createElement('div');
    label.className = 'tlabel page';
    label.textContent = rep.page.display_name;
    this.labels.appendChild(label);
    this.plate = { group, mesh, edges, label, y, s: { v: this.reduce ? 1 : 0 } };

    (rep.page.visuals || []).forEach((v, i) => {
      const vw = Math.max(0.15, (v.width / pw) * plateW), vd = Math.max(0.15, (v.height / ph) * plateD);
      const refs = rep.visualTables[i] || [];
      const vh = 0.1 + Math.min(refs.length, 8) * 0.05;
      const tgeo = new THREE.BoxGeometry(vw * 0.96, vh, vd * 0.96);
      tgeo.translate(0, vh / 2 + 0.03, 0);
      const tmesh = new THREE.Mesh(tgeo, new THREE.MeshStandardMaterial({ roughness: 0.7, transparent: true }));
      tmesh.castShadow = true;
      tmesh.position.set((v.x / pw) * plateW - plateW / 2 + vw / 2, 0, (v.y / ph) * plateD - plateD / 2 + vd / 2);
      const tedges = new THREE.LineSegments(new THREE.EdgesGeometry(tgeo), new THREE.LineBasicMaterial({ transparent: true }));
      tmesh.add(tedges);
      tmesh.userData.tile = i;
      group.add(tmesh);
      const threads = refs.flatMap((table) => {
        const n = this.byId.get(table);
        if (!n) return [];
        const from = new THREE.Vector3(tmesh.position.x, y - 0.03, tmesh.position.z);
        const to = new THREE.Vector3(n.x, n.h + 0.05, n.z);
        const lgeo = new THREE.BufferGeometry().setFromPoints([from, to]);
        const line = new THREE.Line(lgeo, new THREE.LineBasicMaterial({ transparent: true }));
        this.scene.add(line);
        return [{ table, line }];
      });
      this.tiles.push({ i, mesh: tmesh, edges: tedges, threads, slicer: v.is_slicer, over: rep.overLimit.has(i), hidden: v.hidden });
    });
  }

  // ---------------------------------------------------------------- colours
  private cssCache = new Map<string, string>();
  private col(name: string) {
    // paint() asks for the same few tokens once per table; a style read each time was slow on big models.
    let v = this.cssCache.get(name);
    if (v === undefined) { v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); this.cssCache.set(name, v); }
    return new THREE.Color(v || '#888888');
  }
  private isDark() {
    const t = document.documentElement.getAttribute('data-theme');
    return t ? t === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  paint = () => {
    this.cssCache.clear();
    const ink = this.col('--ink'), ink3 = this.col('--ink-3'), ruleStrong = this.col('--rule-strong'), rule = this.col('--rule');
    const accent = this.col('--accent');
    const grid = this.grid.material as THREE.LineBasicMaterial;
    if (grid.vertexColors) { grid.vertexColors = false; grid.needsUpdate = true; }
    grid.color = rule;
    this.ground.material.opacity = this.isDark() ? 0.42 : 0.13;
    const reportFocus = this.selectedTile !== null || this.hoveredTile !== null;
    const tileTables = new Set<string>();
    if (reportFocus) {
      const t = this.tiles[(this.hoveredTile ?? this.selectedTile)!];
      t?.threads.forEach((th) => tileTables.add(th.table));
    }
    for (const n of this.nodes) {
      const focus = this.focusTables;
      const inFocus = (!focus || focus.has(n.t.name)) && (!reportFocus || tileTables.has(n.t.name));
      const hot = (focus?.has(n.t.name) ?? false) || this.marked === n.t.name || this.hovered === n.t.name || (reportFocus && tileTables.has(n.t.name));
      const base = n.role === 'other' ? 'other' : n.role;
      const fill = this.col(`--t-${base}`);
      n.mesh.material.color = fill;
      n.mesh.material.emissive = hot ? fill.clone().multiplyScalar(this.isDark() ? 0.45 : 0.3) : new THREE.Color(0);
      n.mesh.material.opacity = (inFocus ? 1 : 0.2) * (n.t.hidden ? 0.55 : 1);
      n.mesh.material.depthWrite = inFocus;
      n.edges.material.color = hot ? ink : this.col(`--t-${base}-edge`);
      n.edges.material.opacity = inFocus ? 1 : 0.22;
      const sev = this.data.tableSeverity.get(n.t.name);
      n.inFocus = inFocus;
      if (n.flag && sev) {
        const sc = this.col(SEV[sev].token);
        n.flag.material.color = sc; n.flag.material.opacity = inFocus ? 1 : 0.25;
        if (n.ring) { n.ring.material.color = sc; setGlowBlend(n.ring.material, this.isDark()); }
        if (n.glow) { n.glow.material.color = sc; setGlowBlend(n.glow.material, this.isDark()); }
      }
      n.label.classList.toggle('dim', !inFocus);
      n.label.classList.toggle('hot', hot);
      n.label.style.display = n.label.dataset.quiet && !hot ? 'none' : '';
    }
    for (const l of this.links) {
      l.inFocus = reportFocus ? false : !this.focusTables || this.focusRels.has(l.key);
      l.line.material.color = l.sev ? this.col(SEV[l.sev].token) : ruleStrong;
      const showCards = this.focusRels.has(l.key);
      l.cards.forEach(([el]) => { el.hidden = !showCards; });
    }
    const PER = 3;
    this.flows.forEach((f, fi) => {
      const c = f.l.sev ? this.col(SEV[f.l.sev].token) : ink3;
      for (let k = 0; k < PER; k++) { const o = (fi * PER + k) * 3; this.pCol[o] = c.r; this.pCol[o + 1] = c.g; this.pCol[o + 2] = c.b; }
    });
    this.points.geometry.attributes.color.needsUpdate = true;
    this.trails.forEach((tl) => setGlowBlend(tl.points.material, this.isDark()));

    if (this.plate) {
      (this.plate.mesh.material as THREE.MeshStandardMaterial).color = this.col('--panel-2');
      (this.plate.edges.material as THREE.LineBasicMaterial).color = ruleStrong;
      const slicer = this.col('--t-slicer'), visual = this.col('--t-visual'), over = this.col('--sev-medium');
      for (const t of this.tiles) {
        const sel = this.selectedTile === t.i || this.hoveredTile === t.i;
        const linkedToMarked = !!this.marked && t.threads.some((th) => th.table === this.marked);
        const lit = sel || linkedToMarked;
        t.mesh.material.color = lit ? accent : t.slicer ? slicer : visual;
        t.mesh.material.opacity = t.hidden ? 0.35 : 1;
        t.edges.material.color = t.over ? over : lit ? ink : ruleStrong;
        for (const th of t.threads) {
          const on = sel || (this.marked ? th.table === this.marked : false);
          th.line.material.color = on ? accent : ink3;
          th.line.material.opacity = on ? 0.95 : (reportFocus || this.marked ? 0.06 : 0.28);
        }
      }
    }
    this.settle();
  };

  private settle() {
    for (const n of this.nodes) {
      const target = (this.focusTables?.has(n.t.name) ? 0.3 : 0) + (this.hovered === n.t.name ? 0.2 : 0);
      if (Math.abs(n.L.v - target) < 0.001) continue;
      if (this.reduce) { n.L.v = target; continue; }
      anime.remove(n.L);
      anime({ targets: n.L, v: target, duration: 420, easing: 'easeOutBack' });
    }
  }

  private intro() {
    if (this.reduce) { this.linkFade.o = 1; return; }
    const order = [...this.nodes].sort((a, b) => Math.hypot(a.x, a.z) - Math.hypot(b.x, b.z));
    const step = Math.min(70, 1200 / Math.max(1, order.length));
    order.forEach((n, k) => anime({ targets: n, s: [0, 1], delay: 120 + k * step, duration: 900, easing: 'easeOutElastic(1, .75)' }));
    const after = 120 + order.length * step;
    anime({ targets: this.linkFade, o: [0, 1], delay: after, duration: 700, easing: 'easeOutQuad' });
    if (this.plate) anime({ targets: this.plate.s, v: [0, 1], delay: after + 200, duration: 900, easing: 'easeOutCubic' });
  }

  // ---------------------------------------------------------------- public API
  /** Highlight tables/relationships for a finding; pass null to clear, [] to dim everything (model-wide finding). */
  setFocus(tables: string[] | null, rels: string[] = []) {
    this.focusTables = tables ? new Set(tables) : null;
    this.focusRels = new Set(rels);
    if (!tables || !tables.length) {
      this.tween({ tx: this.home.tx, ty: this.home.ty, tz: this.home.tz, r: this.home.r });
    } else {
      const ns = tables.map((t) => this.byId.get(t)).filter(Boolean) as Node[];
      if (ns.length) {
        const cx = ns.reduce((s, n) => s + n.x, 0) / ns.length;
        const cz = ns.reduce((s, n) => s + n.z, 0) / ns.length;
        const spread = Math.max(...ns.map((n) => Math.hypot(n.x - cx, n.z - cz)));
        // Move most of the way toward the focused tables but keep the rest of the model in view.
        const k = 0.65;
        this.tween({
          tx: this.home.tx + (cx - this.home.tx) * k, ty: ns[0].h * 0.5, tz: this.home.tz + (cz - this.home.tz) * k,
          r: Math.min(this.home.r, Math.max(this.home.r * 0.72, 10 + spread * 2.6)),
        });
      }
    }
    this.paint();
  }
  setMarked(name: string | null) { this.marked = name; this.paint(); }
  setSelectedVisual(i: number | null) { this.selectedTile = i; this.paint(); }
  setFlow(on: boolean) { this.flow = on; }
  zoom(dir: 1 | -1) { this.tween({ r: Math.min(this.home.r * 2, Math.max(7, this.cam.r - dir * 4)) }); }
  reset() { this.focusTables = null; this.focusRels.clear(); this.tween({ ...this.home }); this.paint(); }

  private tween(to: Partial<typeof this.cam>) {
    if (this.reduce) { Object.assign(this.cam, to); return; }
    anime.remove(this.cam);
    anime({ targets: this.cam, ...to, duration: 1000, easing: 'easeInOutCubic' });
  }

  // ---------------------------------------------------------------- events
  private bindEvents() {
    const s = this.stage;
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      s.addEventListener(type, fn as EventListener);
      this.cleanups.push(() => s.removeEventListener(type, fn as EventListener));
    };
    on('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('.map-tools')) return;
      this.drag = { x: e.clientX, y: e.clientY, moved: 0, id: e.pointerId };
    });
    on('pointermove', (e) => {
      if (this.drag && this.drag.id === e.pointerId) {
        const dx = e.clientX - this.drag.x, dy = e.clientY - this.drag.y;
        this.drag.moved += Math.abs(dx) + Math.abs(dy);
        if (this.drag.moved > 4) {
          try { s.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
          this.cam.theta -= dx * 0.008;
          this.cam.phi = Math.min(1.38, Math.max(0.3, this.cam.phi - dy * 0.006));
          this.idle = 0;
          this.tip.hidden = true;
        }
        this.drag.x = e.clientX; this.drag.y = e.clientY;
      } else if (e.pointerType === 'mouse') {
        this.pick(e);
      }
    });
    on('pointerup', (e) => {
      if (this.drag && this.drag.moved < 5) {
        const hit = this.hit(e);
        if (hit?.tile !== undefined) {
          this.selectedTile = this.selectedTile === hit.tile ? null : hit.tile;
          this.cb.onVisualClick?.(this.selectedTile);
          this.paint();
        } else {
          const id = hit?.table ?? null;
          this.marked = id && this.marked !== id ? id : null;
          this.cb.onTableClick?.(this.marked);
          this.paint();
        }
      }
      this.drag = null;
    });
    on('pointercancel', () => { this.drag = null; });
    on('pointerleave', () => {
      this.tip.hidden = true;
      if (this.hovered || this.hoveredTile !== null) { this.hovered = null; this.hoveredTile = null; this.paint(); }
    });

    const ro = new ResizeObserver(() => this.resize());
    ro.observe(s); this.observers.push(ro);
    const io = new IntersectionObserver(([en]) => { this.visible = en.isIntersecting; });
    io.observe(s); this.observers.push(io);
    const mo = new MutationObserver(() => this.paint());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    this.observers.push(mo);
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', this.paint);
    this.cleanups.push(() => mq.removeEventListener('change', this.paint));
    this.resize();
  }

  private hit(e: PointerEvent): { table?: string; tile?: number } | null {
    const rect = this.stage.getBoundingClientRect();
    this.ndc.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    this.ray.setFromCamera(this.ndc, this.camera);
    const targets: THREE.Object3D[] = [...this.tiles.map((t) => t.mesh), ...this.nodes.map((n) => n.mesh)];
    const h = this.ray.intersectObjects(targets, false)[0];
    if (!h) return null;
    if (h.object.userData.tile !== undefined) return { tile: h.object.userData.tile as number };
    return { table: (h.object.userData.node as Node).t.name };
  }

  private pick(e: PointerEvent) {
    const hit = this.hit(e);
    const table = hit?.table ?? null, tile = hit?.tile ?? null;
    if (table !== this.hovered || tile !== this.hoveredTile) {
      this.hovered = table; this.hoveredTile = tile;
      this.stage.style.cursor = table || tile !== null ? 'pointer' : '';
      this.paint();
    }
    if (!table && tile === null) { this.tip.hidden = true; return; }
    const rect = this.stage.getBoundingClientRect();
    this.tip.replaceChildren();
    const add = (text: string, bold = false) => {
      const el = document.createElement(bold ? 'b' : 'div');
      el.textContent = text;
      this.tip.appendChild(el);
    };
    if (table) {
      const n = this.byId.get(table)!;
      const t = n.t;
      add(t.name, true);
      add(`${n.role === 'other' ? 'unrelated table' : n.role === 'dim' ? 'dimension' : n.role}${t.hidden ? ' · hidden' : ''}`);
      add(`${t.column_count} columns · ${t.measures_count} measures · ${t.calc_cols_count} calculated`);
      const c = this.data.findingCounts.get(table) ?? 0;
      add(c ? `${c} finding${c > 1 ? 's' : ''} · click to filter` : 'no findings');
    } else if (tile !== null && this.data.report) {
      const v = (this.data.report.page.visuals || [])[tile];
      const refs = this.data.report.visualTables[tile] || [];
      add(v.visual_type, true);
      add(refs.length ? `reads ${refs.join(', ')}` : 'reads no model tables');
      add(`${(v.measure_refs || []).length} measures${v.is_slicer ? ' · slicer' : ''}${v.hidden ? ' · hidden' : ''}`);
      if (this.tiles[tile]?.over) add('over the per-page visual limit');
    }
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    this.tip.hidden = false;
    const tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
    this.tip.style.left = `${Math.min(x + 12, rect.width - tw - 6)}px`;
    this.tip.style.top = `${Math.min(y + 12, rect.height - th - 6)}px`;
  }

  private resize() {
    const w = this.stage.clientWidth, h = this.stage.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private place(el: HTMLElement, pos: THREE.Vector3, w: number, h: number) {
    this.v.copy(pos).project(this.camera);
    if (this.v.z > 1 || this.v.z < -1) { el.style.visibility = 'hidden'; return; }
    el.style.visibility = 'visible';
    el.style.transform = `translate(${((this.v.x + 1) / 2) * w}px, ${((1 - this.v.y) / 2) * h}px) translate(-50%, -100%)`;
  }

  private frame = (now: number) => {
    this.raf = requestAnimationFrame(this.frame);
    const dt = Math.min(0.05, (now - this.tPrev) / 1000);
    this.tPrev = now;
    if (!this.visible || document.hidden) return;
    this.idle += dt; this.clock += dt;
    if (!this.reduce && !this.drag && this.idle > IDLE_BEFORE_SPIN) this.cam.theta += dt * 0.045;

    const c = this.cam;
    this.camera.position.set(
      c.tx + c.r * Math.sin(c.phi) * Math.sin(c.theta),
      c.ty + c.r * Math.cos(c.phi),
      c.tz + c.r * Math.sin(c.phi) * Math.cos(c.theta));
    this.camera.lookAt(c.tx, c.ty, c.tz);

    const w = this.stage.clientWidth, h = this.stage.clientHeight;
    for (const n of this.nodes) {
      n.mesh.scale.y = Math.max(0.002, n.s);
      n.mesh.position.y = n.L.v;
      const top = n.h * n.s + n.L.v;
      if (n.flag) {
        n.flag.scale.setScalar(Math.max(0.001, n.s));
        n.flag.position.set(n.x, top + 0.5 + (this.reduce ? 0 : Math.sin(this.clock * 2.2 + n.i) * 0.07), n.z);
        if (!this.reduce) n.flag.rotation.y += dt * 0.9;
        const grow = Math.max(0.001, n.s);
        if (n.ring) {
          const ph = pulsePhase(this.clock, n.i * 0.31, this.reduce);
          n.ring.scale.setScalar(Math.max(0.001, n.r0 * (1 + ph * 0.9) * n.s));
          n.ring.material.opacity = (1 - ph) * 0.6 * (n.inFocus ? 1 : 0.12) * n.s;
        }
        if (n.glow) {
          const breathe = this.reduce ? 1 : 1 + Math.sin(this.clock * 2.2 + n.i) * 0.12;
          n.glow.position.copy(n.flag.position);
          n.glow.scale.setScalar(1.5 * breathe * grow);
          n.glow.material.opacity = 0.5 * (n.inFocus ? 1 : 0.1) * n.s;
        }
      }
      this.tmp.set(n.x, top + (n.flag ? 0.85 : 0.15), n.z);
      this.place(n.label, this.tmp, w, h);
    }
    for (const l of this.links) {
      l.line.material.opacity = this.linkFade.o * (l.inFocus ? 1 : 0.13);
      for (const [el, t] of l.cards) if (!el.hidden) this.place(el, l.curve.getPoint(t), w, h);
    }
    const PER = 3;
    this.points.visible = this.flow && this.linkFade.o > 0.5;
    if (this.points.visible) {
      this.flows.forEach((f, fi) => {
        for (let k = 0; k < PER; k++) {
          const base = ((this.reduce ? 0 : this.clock * 0.2) + k / PER + fi * 0.13) % 1;
          const o = (fi * PER + k) * 3;
          if (!f.l.inFocus) {
            this.pPos[o] = this.pPos[o + 1] = this.pPos[o + 2] = 1e5;
            for (const tl of this.trails) tl.pos[o] = tl.pos[o + 1] = tl.pos[o + 2] = 1e5;
            continue;
          }
          const head = f.rev ? 1 - base : base;
          f.l.curve.getPoint(head, this.tmp);
          this.pPos[o] = this.tmp.x; this.pPos[o + 1] = this.tmp.y; this.pPos[o + 2] = this.tmp.z;
          for (const tl of this.trails) {
            f.l.curve.getPoint(trailParam(head, f.rev, tl.lag), this.tmp);
            tl.pos[o] = this.tmp.x; tl.pos[o + 1] = this.tmp.y; tl.pos[o + 2] = this.tmp.z;
          }
        }
      });
      this.points.geometry.attributes.position.needsUpdate = true;
      for (const tl of this.trails) tl.points.geometry.attributes.position.needsUpdate = true;
    }
    // Trails only make sense while the dots move.
    for (const tl of this.trails) tl.points.visible = this.points.visible && !this.reduce;
    if (this.plate) {
      const s = this.plate.s.v;
      this.plate.group.position.y = this.plate.y + (1 - s) * 3;
      this.plate.group.scale.setScalar(0.6 + 0.4 * s);
      (this.plate.mesh.material as THREE.MeshStandardMaterial).opacity = 0.55 * s;
      for (const t of this.tiles) for (const th of t.threads) th.line.visible = s > 0.95;
      const p = this.plate.mesh.geometry as THREE.BoxGeometry;
      this.tmp.set(-p.parameters.width / 2 + 0.2, this.plate.group.position.y + 0.25, -p.parameters.depth / 2);
      this.place(this.plate.label, this.tmp, w, h);
      this.plate.label.style.transform += ' translate(50%, 0)';
    }
    this.renderer.render(this.scene, this.camera);
  };

  dispose() {
    cancelAnimationFrame(this.raf);
    anime.remove([this.cam, this.linkFade, ...this.nodes, ...this.nodes.map((n) => n.L), ...(this.plate ? [this.plate.s] : [])]);
    this.observers.forEach((o) => o.disconnect());
    this.cleanups.forEach((fn) => fn());
    this.envFx?.dispose();
    this.scene.traverse((obj) => {
      const o = obj as THREE.Mesh;
      o.geometry?.dispose?.();
      const m = o.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(m)) m.forEach((x) => x.dispose()); else m?.dispose?.();
    });
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.labels.replaceChildren();
    this.tip.hidden = true;
  }
}
