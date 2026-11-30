// Copyright (C) 2026 The Android Open Source Project
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Trace-scoped controller for the unified Memory workspace. Owns the active
// process, per-process timeline selections, and persisted custom dashboard
// pages so both the UI and external controllers (like Intelletto) share a
// single live source of truth.

import m from 'mithril';
import {Time, type time} from '../../../../base/time';
import type {Storage, Trace} from '../../../../public/trace';
import type {NavView} from '../../../com.android.HeapDumpExplorer/nav_state';
import type {HeapDumpExplorerSession} from '../../../com.android.HeapDumpExplorer/session';

export type HdeNavView = NavView;
import {
  type CustomDashboardSpec,
  type CustomWidgetSpec,
  loadDashboardSqlContext,
  type MemscopeStorageState,
  validateDashboardWidgets,
  type WidgetValidationError,
} from './custom_dashboard';
import {
  loadProcessMemoryStats,
  type ProcMemStat,
  type ProcWithMem,
} from './proc_mem_stats';
import {type MemSelection, nearestByTs} from './selection';

export type MemoryTreePage =
  | 'overview'
  | 'smaps'
  | 'java-overview'
  | 'java-bitmaps'
  | 'java-hde'
  | 'native-overview'
  | 'native-flamegraph'
  | 'custom';

export interface MemoryWorkspaceSnapshot {
  readonly onMemoryPage: boolean;
  readonly traceStartNs: number;
  readonly traceEndNs: number;
  readonly traceDurationSec: number;
  readonly upid?: number;
  readonly processName?: string;
  readonly pid?: number;
  readonly activePage: MemoryTreePage;
  readonly hdeView?: string;
  readonly activeDashboardId?: string;
  readonly activeDashboardTitle?: string;
  readonly timelineSelection:
    | {readonly mode: 'latest'}
    | {readonly mode: 'point'; readonly selNs: number; readonly selSec: number}
    | {
        readonly mode: 'range';
        readonly baseNs: number;
        readonly selNs: number;
        readonly baseSec: number;
        readonly selSec: number;
      };
  readonly dashboards: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly widgetCount: number;
  }>;
  readonly availableProcesses?: ReadonlyArray<{
    readonly upid: number;
    readonly name: string;
    readonly pid: number;
    readonly smapsSnapshots: number;
    readonly heapDumps: number;
    readonly nativeDumps: number;
  }>;
}

export function formatMemorySubpage(
  upid: number,
  page: MemoryTreePage,
  opts?: {readonly hdeSubpage?: string; readonly dashboardId?: string},
): string {
  switch (page) {
    case 'overview':
      return `${upid}`;
    case 'smaps':
      return `${upid}/smaps`;
    case 'java-overview':
      return `${upid}/java`;
    case 'java-bitmaps':
      return `${upid}/java/bitmaps`;
    case 'native-overview':
      return `${upid}/native`;
    case 'native-flamegraph':
      return `${upid}/native/flamegraph`;
    case 'java-hde':
      return opts?.hdeSubpage
        ? `${upid}/heap/${opts.hdeSubpage}`
        : `${upid}/heap`;
    case 'custom':
      return opts?.dashboardId
        ? `${upid}/custom/${encodeURIComponent(opts.dashboardId)}`
        : `${upid}`;
  }
}

function slugifyId(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return base || 'page';
}

export class MemoryWorkspaceController {
  private readonly selectionByUpid = new Map<number, MemSelection>();
  private hdeSession?: HeapDumpExplorerSession;
  private bestUpid?: number;
  private currentUpid?: number;
  private currentPage: MemoryTreePage = 'overview';
  private currentHdeSubpage?: string;
  private currentDashboardId?: string;
  private procsCache?: ProcWithMem;

  constructor(
    readonly trace: Trace,
    private readonly storage: Storage<MemscopeStorageState>,
    readonly pageRoot: string,
  ) {}

  attachRuntime(opts: {
    readonly hdeSession?: HeapDumpExplorerSession;
    readonly bestUpid?: number;
  }): void {
    this.hdeSession = opts.hdeSession;
    this.bestUpid = opts.bestUpid;
    if (this.currentUpid === undefined && opts.bestUpid !== undefined) {
      this.currentUpid = opts.bestUpid;
    }
  }

  syncRouteState(opts: {
    readonly upid?: number;
    readonly page: MemoryTreePage;
    readonly hdeSubpage?: string;
    readonly dashboardId?: string;
  }): void {
    if (opts.upid !== undefined && !Number.isNaN(opts.upid)) {
      this.currentUpid = opts.upid;
    }
    this.currentPage = opts.page;
    this.currentHdeSubpage = opts.hdeSubpage;
    this.currentDashboardId = opts.dashboardId;
  }

  setProcsCache(procs: ProcWithMem): void {
    this.procsCache = procs;
  }

  async ensureProcs(): Promise<ProcWithMem> {
    if (this.procsCache === undefined) {
      this.procsCache = await loadProcessMemoryStats(this.trace.engine);
    }
    return this.procsCache;
  }

  getActiveUpid(): number | undefined {
    return this.currentUpid ?? this.bestUpid ?? this.procsCache?.[0]?.upid;
  }

  getSelection(upid: number | undefined): MemSelection | undefined {
    return upid !== undefined ? this.selectionByUpid.get(upid) : undefined;
  }

  setSelection(upid: number, next: MemSelection | undefined): void {
    if (next === undefined) {
      this.selectionByUpid.delete(upid);
    } else {
      this.selectionByUpid.set(upid, next);
    }

    if (this.hdeSession !== undefined) {
      const procDumps = this.hdeSession.getDumpsForProcess(upid);
      if (procDumps.length > 0) {
        const targetDump =
          next !== undefined
            ? nearestByTs(procDumps, next.sel)
            : procDumps[procDumps.length - 1];
        if (targetDump !== undefined) {
          if (this.currentPage === 'java-hde') {
            this.hdeSession.selectDump(targetDump);
          } else {
            this.hdeSession.selectDumpForProcess(upid, targetDump.ts);
          }
        }
      }
    }
    m.redraw();
  }

  async setTimelineSelection(opts: {
    readonly mode: 'latest' | 'point' | 'range' | 'full_trace';
    readonly selTs?: time;
    readonly baseTs?: time;
  }): Promise<string> {
    const upid = this.getActiveUpid();
    if (upid === undefined) {
      throw new Error('No process with memory data is currently available.');
    }
    if (opts.mode === 'latest') {
      this.setSelection(upid, undefined);
      return 'Timeline reset to latest snapshot.';
    }
    if (opts.mode === 'point') {
      if (opts.selTs === undefined) {
        throw new Error('mode="point" requires a target timestamp.');
      }
      this.setSelection(upid, {sel: opts.selTs});
      const sec = Number(opts.selTs - this.trace.traceInfo.start) / 1e9;
      return `Pinned timeline at t=${sec.toFixed(2)}s.`;
    }
    if (opts.mode === 'range') {
      if (opts.baseTs === undefined || opts.selTs === undefined) {
        throw new Error('mode="range" requires both start and end timestamps.');
      }
      const lo = opts.baseTs < opts.selTs ? opts.baseTs : opts.selTs;
      const hi = opts.baseTs < opts.selTs ? opts.selTs : opts.baseTs;
      this.setSelection(upid, {base: lo, sel: hi});
      const s1 = Number(lo - this.trace.traceInfo.start) / 1e9;
      const s2 = Number(hi - this.trace.traceInfo.start) / 1e9;
      return `Selected Δ range ${s1.toFixed(2)}s → ${s2.toFixed(2)}s.`;
    }

    // full_trace: span first → last snapshot across smaps / java / native / rss.
    const bounds = await this.findFullTraceBounds(upid);
    if (bounds === undefined) {
      throw new Error(
        'Need at least 2 memory samples for this process to compare full trace Δ.',
      );
    }
    this.setSelection(upid, {base: bounds.first, sel: bounds.last});
    const s1 = Number(bounds.first - this.trace.traceInfo.start) / 1e9;
    const s2 = Number(bounds.last - this.trace.traceInfo.start) / 1e9;
    return `Selected full-trace Δ range ${s1.toFixed(2)}s → ${s2.toFixed(2)}s.`;
  }

  private async findFullTraceBounds(
    upid: number,
  ): Promise<{readonly first: time; readonly last: time} | undefined> {
    const queries = [
      `SELECT MIN(ts) AS a, MAX(ts) AS b FROM profiler_smaps WHERE upid = ${upid}`,
      `SELECT MIN(ts) AS a, MAX(ts) AS b FROM heap_graph WHERE upid = ${upid}`,
      `SELECT MIN(ts) AS a, MAX(ts) AS b FROM heap_profile_allocation WHERE upid = ${upid}`,
      `SELECT MIN(c.ts) AS a, MAX(c.ts) AS b FROM counter c JOIN process_counter_track t ON c.track_id = t.id WHERE t.upid = ${upid} AND t.name IN ('mem.rss.anon','mem.rss.file','mem.rss','mem.swap')`,
    ];
    for (const q of queries) {
      try {
        const res = await this.trace.engine.query(q);
        const it = res.iter({});
        if (!it.valid()) continue;
        const a = it.get('a');
        const b = it.get('b');
        if (typeof a === 'bigint' && typeof b === 'bigint' && a < b) {
          return {first: Time.fromRaw(a), last: Time.fromRaw(b)};
        }
      } catch {
        // Ignore unavailable table.
      }
    }
    return undefined;
  }

  async setProcess(target: {
    readonly upid?: number;
    readonly name?: string;
  }): Promise<ProcMemStat> {
    const procs = await this.ensureProcs();
    if (procs.length === 0) {
      throw new Error('This trace has no processes with memory data.');
    }
    let found: ProcMemStat | undefined;
    if (target.upid !== undefined) {
      found = procs.find((p) => p.upid === target.upid);
    } else if (target.name !== undefined && target.name.trim() !== '') {
      const needle = target.name.trim().toLowerCase();
      found =
        procs.find((p) => p.procName.toLowerCase() === needle) ??
        procs.find((p) => p.procName.toLowerCase().includes(needle));
    }
    if (found === undefined) {
      const names = procs
        .slice(0, 10)
        .map((p) => `${p.procName} (upid=${p.upid}, pid=${p.pid})`)
        .join(', ');
      throw new Error(
        `Process not found. Available memory processes: ${names}`,
      );
    }

    this.currentUpid = found.upid;
    const nextDump = this.hdeSession?.selectDumpForProcess(
      found.upid,
      this.selectionByUpid.get(found.upid)?.sel,
    );

    let nextPage = this.currentPage;
    let nextHdeSub = this.currentHdeSubpage;
    const nextDashId = this.currentDashboardId;
    if (nextPage === 'java-hde') {
      if (nextDump === undefined) {
        nextPage = 'overview';
        nextHdeSub = undefined;
      } else if (
        nextHdeSub?.startsWith('object') ||
        nextHdeSub?.startsWith('flamegraph_objects')
      ) {
        nextHdeSub = 'flamegraph';
      }
    }
    this.trace.navigate(
      `#!${this.pageRoot}/${formatMemorySubpage(found.upid, nextPage, {
        hdeSubpage: nextHdeSub,
        dashboardId: nextDashId,
      })}`,
    );
    return found;
  }

  navigateTo(
    page: MemoryTreePage,
    opts?: {
      readonly hdeView?: NavView;
      readonly hdeParams?: Record<string, unknown>;
      readonly dashboardId?: string;
    },
  ): void {
    const upid = this.getActiveUpid();
    if (upid === undefined) {
      throw new Error('No process with memory data is currently available.');
    }

    if (page === 'custom') {
      const id = opts?.dashboardId;
      if (id === undefined || this.getDashboard(id) === undefined) {
        throw new Error(`Custom dashboard "${id ?? ''}" does not exist.`);
      }
      this.currentPage = 'custom';
      this.currentDashboardId = id;
      this.trace.navigate(
        `#!${this.pageRoot}/${formatMemorySubpage(upid, 'custom', {dashboardId: id})}`,
      );
      return;
    }

    if (page === 'java-hde' && opts?.hdeView !== undefined) {
      if (this.hdeSession !== undefined) {
        const procDumps = this.hdeSession.getDumpsForProcess(upid);
        if (procDumps.length > 0) {
          const sel = this.selectionByUpid.get(upid);
          const targetTs = sel?.sel ?? procDumps[procDumps.length - 1]?.ts;
          this.hdeSession.selectDumpForProcess(upid, targetTs);
          this.hdeSession.navigateWithTabs(opts.hdeView, opts.hdeParams);
          return;
        }
      }
      this.trace.navigate(
        `#!${this.pageRoot}/${formatMemorySubpage(upid, 'java-hde', {hdeSubpage: opts.hdeView})}`,
      );
      return;
    }

    this.currentPage = page;
    this.currentDashboardId = undefined;
    this.trace.navigate(
      `#!${this.pageRoot}/${formatMemorySubpage(upid, page)}`,
    );
  }

  // -------------------------------------------------------------------------
  // Custom Dashboards CRUD (persisted in trace.registerStorage → permalinks)
  // -------------------------------------------------------------------------

  listDashboards(): ReadonlyArray<CustomDashboardSpec> {
    return this.storage.get().dashboards ?? [];
  }

  getDashboard(id: string): CustomDashboardSpec | undefined {
    return this.listDashboards().find((d) => d.id === id);
  }

  createDashboard(
    input: {
      readonly id?: string;
      readonly title: string;
      readonly icon?: string;
      readonly description?: string;
      readonly widgets?: CustomWidgetSpec[];
    },
    navigate = true,
  ): CustomDashboardSpec {
    const existing = this.listDashboards();
    const usedIds = new Set(existing.map((d) => d.id));
    let id =
      input.id !== undefined && input.id.trim() !== ''
        ? slugifyId(input.id)
        : slugifyId(input.title);
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix++;
      id = `${id}-${suffix}`;
    }

    const created: CustomDashboardSpec = {
      id,
      title: input.title.trim() || 'Custom Dashboard',
      icon: input.icon ?? 'dashboard_customize',
      ...(input.description !== undefined && input.description !== ''
        ? {description: input.description}
        : {}),
      widgets: input.widgets ?? [],
    };

    this.storage.set({
      ...this.storage.get(),
      dashboards: [...existing, created],
    });

    if (navigate && this.getActiveUpid() !== undefined) {
      this.navigateTo('custom', {dashboardId: created.id});
    }
    m.redraw();
    return created;
  }

  updateDashboard(next: CustomDashboardSpec): void {
    const cur = this.storage.get();
    const list = cur.dashboards ?? [];
    const idx = list.findIndex((d) => d.id === next.id);
    const nextList =
      idx >= 0 ? list.map((d, i) => (i === idx ? next : d)) : [...list, next];
    this.storage.set({...cur, dashboards: nextList});
    m.redraw();
  }

  upsertWidget(
    dashboardId: string,
    widget: CustomWidgetSpec,
  ): CustomDashboardSpec {
    const existing = this.getDashboard(dashboardId);
    if (existing === undefined) {
      throw new Error(`Custom dashboard "${dashboardId}" not found.`);
    }
    const idx = existing.widgets.findIndex((w) => w.id === widget.id);
    const nextWidgets =
      idx >= 0
        ? existing.widgets.map((w, i) => (i === idx ? widget : w))
        : [...existing.widgets, widget];
    const updated: CustomDashboardSpec = {...existing, widgets: nextWidgets};
    this.updateDashboard(updated);
    return updated;
  }

  removeWidget(dashboardId: string, widgetId: string): CustomDashboardSpec {
    const existing = this.getDashboard(dashboardId);
    if (existing === undefined) {
      throw new Error(`Custom dashboard "${dashboardId}" not found.`);
    }
    const updated: CustomDashboardSpec = {
      ...existing,
      widgets: existing.widgets.filter((w) => w.id !== widgetId),
    };
    this.updateDashboard(updated);
    return updated;
  }

  deleteDashboard(id: string): boolean {
    const cur = this.storage.get();
    const before = cur.dashboards ?? [];
    if (!before.some((d) => d.id === id)) return false;
    this.storage.set({
      ...cur,
      dashboards: before.filter((d) => d.id !== id),
    });
    if (this.currentPage === 'custom' && this.currentDashboardId === id) {
      const upid = this.getActiveUpid();
      if (upid !== undefined) {
        this.navigateTo('overview');
      }
    }
    m.redraw();
    return true;
  }

  async validateDashboard(
    dashboardId: string,
  ): Promise<readonly WidgetValidationError[]> {
    const dash = this.getDashboard(dashboardId);
    if (dash === undefined) {
      return [
        {
          widgetId: dashboardId,
          title: dashboardId,
          error: `Custom dashboard "${dashboardId}" not found.`,
        },
      ];
    }
    const upid = this.getActiveUpid();
    if (upid === undefined) {
      return [];
    }
    const ctx = await loadDashboardSqlContext(
      this.trace,
      upid,
      this.getSelection(upid),
    );
    return validateDashboardWidgets(this.trace, dash.widgets, ctx);
  }

  getContextSnapshot(includeProcesses = false): MemoryWorkspaceSnapshot {
    const route = this.trace.getCurrentRoute();
    const onMemoryPage =
      route.page === this.pageRoot || route.page === '/memoryoverview';
    const upid = this.getActiveUpid();
    const proc =
      upid !== undefined
        ? this.procsCache?.find((p) => p.upid === upid)
        : undefined;
    const sel = this.getSelection(upid);
    const traceStart = this.trace.traceInfo.start;
    const traceEnd = this.trace.traceInfo.end;

    const timelineSelection: MemoryWorkspaceSnapshot['timelineSelection'] =
      sel === undefined
        ? {mode: 'latest'}
        : sel.base !== undefined
          ? {
              mode: 'range',
              baseNs: Number(sel.base),
              selNs: Number(sel.sel),
              baseSec: Number(sel.base - traceStart) / 1e9,
              selSec: Number(sel.sel - traceStart) / 1e9,
            }
          : {
              mode: 'point',
              selNs: Number(sel.sel),
              selSec: Number(sel.sel - traceStart) / 1e9,
            };

    const activeDash =
      this.currentPage === 'custom' && this.currentDashboardId !== undefined
        ? this.getDashboard(this.currentDashboardId)
        : undefined;

    return {
      onMemoryPage,
      traceStartNs: Number(traceStart),
      traceEndNs: Number(traceEnd),
      traceDurationSec: Number(traceEnd - traceStart) / 1e9,
      upid,
      processName: proc?.procName,
      pid: proc?.pid,
      activePage: this.currentPage,
      hdeView:
        this.currentPage === 'java-hde'
          ? (this.hdeSession?.nav.view ?? this.currentHdeSubpage)
          : undefined,
      activeDashboardId: activeDash?.id,
      activeDashboardTitle: activeDash?.title,
      timelineSelection,
      dashboards: this.listDashboards().map((d) => ({
        id: d.id,
        title: d.title,
        widgetCount: d.widgets.length,
      })),
      ...(includeProcesses && this.procsCache !== undefined
        ? {
            availableProcesses: this.procsCache.slice(0, 25).map((p) => ({
              upid: p.upid,
              name: p.procName,
              pid: p.pid,
              smapsSnapshots: p.smapsSnapshots,
              heapDumps: p.heapDumps,
              nativeDumps: p.nativeDumps,
            })),
          }
        : {}),
    };
  }
}
