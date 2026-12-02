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

import m from 'mithril';
import {AsyncMemo} from '../../../../base/async_memo';
import {classNames} from '../../../../base/classnames';
import {Icons} from '../../../../base/semantic_icons';
import {Time, type time} from '../../../../base/time';
import type {Trace} from '../../../../public/trace';
import {LONG, NUM_NULL} from '../../../../trace_processor/query_result';
import {Anchor} from '../../../../widgets/anchor';
import {Button, ButtonVariant} from '../../../../widgets/button';
import {Intent} from '../../../../widgets/common';
import {EmptyState} from '../../../../widgets/empty_state';
import {Icon} from '../../../../widgets/icon';
import {MenuItem, PopupMenu} from '../../../../widgets/menu';
import {PopupPosition} from '../../../../widgets/popup';
import {HeapDumpContentView} from '../../../com.android.HeapDumpExplorer/heap_dump_page';
import type {NavView} from '../../../com.android.HeapDumpExplorer/nav_state';
import type {HeapDumpExplorerSession} from '../../../com.android.HeapDumpExplorer/session';
import type {HeapDump} from '../../../com.android.HeapDumpExplorer/types';
import {
  loadOomeDetails,
  OOME_DETAILS_TITLE,
  type OomeDetails,
  renderOomeDetailsGrid,
} from '../../../dev.perfetto.HeapProfile/oome_callstack_common';
import {ColorChip} from '../../components/color_chip';
import {Panel} from '../../components/panel';
import {oomBucketLabel, oomScoreBucket} from '../../process_data';
import {CustomDashboardView} from './custom_dashboard_view';
import {formatBytes} from './mem_format';
import {MemoryTimelineHero} from './memory_timeline_hero';
import {type CaptureInfo, loadCaptureInfo} from './proc_mem_overview';
import {
  loadProcessMemoryStats,
  type ProcMemStat,
  type ProcWithMem,
} from './proc_mem_stats';
import type {MemSelection} from './selection';
import {SmapsDetail} from './smaps_detail';
import {BitmapsSection} from './summary/bitmaps_section';
import {JavaSection} from './summary/java_section';
import {MemoryMap} from './summary/memory_map';
import {NativeFlamegraphView} from './summary/native_flamegraph';
import {NativeSection} from './summary/native_section';
import {TraceOverview} from './summary/trace_overview';
import type {
  MemoryTreePage,
  MemoryWorkspaceController,
} from './workspace_controller';
import './memory_overview_page.scss';

export type {MemoryTreePage};

export interface MemoryOverviewPageAttrs {
  readonly trace: Trace;
  readonly upid?: number;
  readonly activePage: MemoryTreePage;
  readonly workspace: MemoryWorkspaceController;
  readonly hdeSession?: HeapDumpExplorerSession;
  readonly hdeSubpage?: string;
  readonly dashboardId?: string;
  readonly onUpidChange: (upid: number) => void;
  readonly onNavigatePage: (
    page: MemoryTreePage,
    opts?: {readonly hdeSubpage?: string; readonly dashboardId?: string},
  ) => void;
  readonly onOpenJavaHeap: (
    ts: time,
    view: NavView,
    params?: Record<string, unknown>,
  ) => void;
}

interface StaticHdeTreeItem {
  readonly key: string;
  readonly view: NavView;
  readonly params?: Record<string, unknown>;
  readonly flamegraphMode?: 'flamegraph' | 'tree' | 'flat';
  readonly label: string;
  readonly icon: string;
}

const HDE_JAVA_TREE_ITEMS: ReadonlyArray<StaticHdeTreeItem> = [
  {
    key: 'flamegraph',
    view: 'flamegraph',
    flamegraphMode: 'flamegraph',
    label: 'Flamegraph',
    icon: 'local_fire_department',
  },
  {
    key: 'flamegraph_tree',
    view: 'flamegraph',
    params: {mode: 'tree'},
    flamegraphMode: 'tree',
    label: 'Retention Tree',
    icon: 'schema',
  },
  {
    key: 'flamegraph_flat',
    view: 'flamegraph',
    params: {mode: 'flat'},
    flamegraphMode: 'flat',
    label: 'Top Retainers',
    icon: 'leaderboard',
  },
  {key: 'classes', view: 'classes', label: 'Classes', icon: 'category'},
  {key: 'objects', view: 'objects', label: 'Objects', icon: 'data_object'},
  {
    key: 'dominators',
    view: 'dominators',
    label: 'Dominators',
    icon: 'account_tree',
  },
  {key: 'bitmaps', view: 'bitmaps', label: 'Bitmaps', icon: 'photo_library'},
  {key: 'strings', view: 'strings', label: 'Strings', icon: 'text_fields'},
  {key: 'arrays', view: 'arrays', label: 'Arrays', icon: 'view_array'},
  {
    key: 'callstack',
    view: 'callstack',
    label: 'Callstack',
    icon: 'format_list_numbered',
  },
];

function formatUptimeShort(ns: number): string {
  const secs = Math.max(0, ns) / 1e9;
  if (secs < 60) return `${secs.toFixed(0)}s`;
  const mins = secs / 60;
  if (mins < 60) return `${Math.floor(mins)}m ${Math.round(secs % 60)}s`;
  return `${Math.floor(mins / 60)}h ${Math.round(mins % 60)}m`;
}

interface ProcessHeaderMeta {
  readonly uptimeNs?: number;
  readonly oomScoreAdj?: number;
  readonly dmabufRssSize?: number;
  readonly oome?: OomeDetails;
  readonly oomeDumpTs?: time;
}

async function loadProcessHeaderMeta(
  trace: Trace,
  upid: number,
): Promise<ProcessHeaderMeta> {
  try {
    await trace.engine.query(
      'INCLUDE PERFETTO MODULE android.memory.heap_graph.heap_graph_stats;',
    );
    const res = await trace.engine.query(`
      SELECT
        s.graph_sample_ts AS dump_ts,
        s.process_uptime AS uptime,
        s.oom_score_adj AS oom_score_adj,
        s.dmabuf_rss_size AS dmabuf_rss_size,
        s.is_out_of_memory_error AS is_oome
      FROM android_heap_graph_stats s
      WHERE s.upid = ${upid}
      ORDER BY s.graph_sample_ts DESC
      LIMIT 1
    `);
    const it = res.iter({
      dump_ts: LONG,
      uptime: NUM_NULL,
      oom_score_adj: NUM_NULL,
      dmabuf_rss_size: NUM_NULL,
      is_oome: NUM_NULL,
    });
    if (!it.valid()) return {};
    const dumpTs = Time.fromRaw(it.dump_ts);
    const uptimeNs = it.uptime ?? undefined;
    const oomScoreAdj = it.oom_score_adj ?? undefined;
    const dmabufRssSize = it.dmabuf_rss_size ?? undefined;
    const isOome = it.is_oome !== null && it.is_oome !== 0;
    let oome: OomeDetails | undefined;
    if (isOome) {
      try {
        oome = await loadOomeDetails(trace.engine, dumpTs);
      } catch {
        // OOME module or table unavailable.
      }
    }
    return {
      uptimeNs,
      oomScoreAdj,
      dmabufRssSize,
      oome,
      oomeDumpTs: oome !== undefined ? dumpTs : undefined,
    };
  } catch {
    return {};
  }
}

export class MemoryOverviewPage implements m.ClassComponent<MemoryOverviewPageAttrs> {
  private readonly procsSlot = new AsyncMemo<ProcWithMem>();
  private readonly captureSlot = new AsyncMemo<CaptureInfo>();
  private readonly headerMetaSlot = new AsyncMemo<ProcessHeaderMeta>();
  private javaExpanded = true;
  private nativeExpanded = true;
  private customExpanded = true;
  private pendingSmapsFilter?: string;
  private smapsFilterNonce = 0;

  onremove() {
    this.procsSlot.dispose();
    this.captureSlot.dispose();
    this.headerMetaSlot.dispose();
  }

  view({attrs}: m.Vnode<MemoryOverviewPageAttrs>) {
    const {
      trace,
      upid,
      activePage,
      workspace,
      hdeSession,
      hdeSubpage,
      dashboardId,
      onUpidChange,
      onNavigatePage,
      onOpenJavaHeap,
    } = attrs;

    const procs = this.procsSlot.use({
      key: trace.traceInfo.uuid,
      compute: () => loadProcessMemoryStats(trace.engine),
    }).data;

    if (procs !== undefined) {
      workspace.setProcsCache(procs);
    }

    if (procs === undefined) {
      return m(
        '.pf-memscope-page.pf-memtree-page',
        m(
          '.pf-memtl-page__empty',
          m(EmptyState, {icon: 'hourglass', title: 'Loading processes...'}),
        ),
      );
    }

    if (procs.length === 0) {
      return m(
        '.pf-memscope-page.pf-memtree-page',
        m(
          '.pf-memtl-page__empty',
          m(EmptyState, {
            icon: 'memory',
            title: 'No processes with memory data in this trace',
          }),
        ),
      );
    }

    const validUpid =
      upid !== undefined && !Number.isNaN(upid) ? upid : undefined;
    const selectedProc =
      validUpid !== undefined
        ? procs.find((p) => p.upid === validUpid)
        : undefined;

    let capture: CaptureInfo | undefined;
    let captureError: string | undefined;
    let headerMeta: ProcessHeaderMeta | undefined;
    if (validUpid !== undefined) {
      try {
        capture = this.captureSlot.use({
          key: {traceId: trace.traceInfo.uuid, upid: validUpid},
          compute: () => loadCaptureInfo(trace, validUpid),
        }).data;
      } catch (e) {
        captureError = String(e);
      }
      headerMeta = this.headerMetaSlot.use({
        key: {traceId: trace.traceInfo.uuid, upid: validUpid},
        compute: () => loadProcessHeaderMeta(trace, validUpid),
      }).data;
    }

    const procDumps =
      validUpid !== undefined && hdeSession !== undefined
        ? hdeSession.getDumpsForProcess(validUpid)
        : [];
    const currentSelection = workspace.getSelection(validUpid);

    // Keep HDE route state synced before reading active nav/tabs for the tree.
    if (activePage === 'java-hde' && hdeSession !== undefined) {
      hdeSession.syncFromSubpage(hdeSubpage);
      hdeSession.syncInstanceTabFromNav();
      hdeSession.syncFlamegraphTabFromNav();
    }

    const smapsAvailable = capture === undefined || capture.smaps.samples > 0;
    const dumpsAvailable =
      procDumps.length > 0 || (capture !== undefined && capture.dumps > 0);
    const nativeAvailable = capture === undefined || capture.native.samples > 0;

    const handleSelectTimeline = (next: MemSelection | undefined) => {
      if (validUpid === undefined) return;
      workspace.setSelection(validUpid, next);
    };

    const handleOpenHdeView = (
      view: NavView,
      params?: Record<string, unknown>,
    ) => {
      if (validUpid === undefined) return;
      if (hdeSession !== undefined && procDumps.length > 0) {
        const targetTs =
          currentSelection?.sel ?? procDumps[procDumps.length - 1]?.ts;
        hdeSession.selectDumpForProcess(validUpid, targetTs);
        hdeSession.navigateWithTabs(view, params);
      } else {
        onNavigatePage('java-hde', {hdeSubpage: view});
      }
    };

    const smapsCount =
      selectedProc?.smapsSnapshots ?? capture?.smaps.samples ?? 0;
    const javaCount = Math.max(
      selectedProc?.heapDumps ?? 0,
      procDumps.length,
      capture?.dumps ?? 0,
    );
    const nativeCount =
      selectedProc?.nativeDumps ?? capture?.native.samples ?? 0;
    const totalDumps = smapsCount + javaCount + nativeCount;

    const inlineTimeline =
      validUpid !== undefined && captureError === undefined && totalDumps > 1
        ? m(MemoryTimelineHero, {
            trace,
            upid: validUpid,
            procDumps,
            activeDump: hdeSession?.activeDump ?? null,
            selection: currentSelection,
            onSelect: handleSelectTimeline,
          })
        : undefined;

    return m('.pf-memscope-page.pf-memtree-page', [
      // Single compact top bar: Process selector + inline Memory Timeline
      m('.pf-memtree-header', [
        this.renderTopBar(
          trace,
          procs,
          selectedProc,
          validUpid,
          capture,
          headerMeta,
          inlineTimeline,
          onUpidChange,
        ),
        captureError !== undefined && m('p.pf-error', `Error: ${captureError}`),
      ]),

      // Main Split Body: Left Tree Sidebar + Synced Right Page View
      validUpid === undefined
        ? m(
            '.pf-memtl-page__empty',
            m(EmptyState, {
              icon: 'error_outline',
              title: 'Unable to resolve process from URL',
            }),
          )
        : captureError === undefined &&
          m('.pf-memtree-workspace', [
            this.renderTreeSidebar({
              activePage,
              workspace,
              dashboardId,
              hdeSession,
              procDumps,
              smapsAvailable,
              dumpsAvailable,
              nativeAvailable,
              onNavigatePage,
              onOpenHdeView: handleOpenHdeView,
            }),
            this.renderMainContent({
              trace,
              upid: validUpid,
              activePage,
              workspace,
              dashboardId,
              hdeSession,
              hdeSubpage,
              procDumps,
              dumpsAvailable,
              nativeAvailable,
              headerMeta,
              selection: currentSelection,
              onSelectTimeline: handleSelectTimeline,
              onNavigatePage,
              onOpenJavaHeap,
            }),
          ]),
    ]);
  }

  private renderTreeSidebar(opts: {
    readonly activePage: MemoryTreePage;
    readonly workspace: MemoryWorkspaceController;
    readonly dashboardId?: string;
    readonly hdeSession?: HeapDumpExplorerSession;
    readonly procDumps: ReadonlyArray<HeapDump>;
    readonly smapsAvailable: boolean;
    readonly dumpsAvailable: boolean;
    readonly nativeAvailable: boolean;
    readonly onNavigatePage: (
      page: MemoryTreePage,
      opts?: {readonly hdeSubpage?: string; readonly dashboardId?: string},
    ) => void;
    readonly onOpenHdeView: (
      view: NavView,
      params?: Record<string, unknown>,
    ) => void;
  }): m.Children {
    const {
      activePage,
      workspace,
      dashboardId,
      hdeSession,
      procDumps,
      smapsAvailable,
      dumpsAvailable,
      nativeAvailable,
      onNavigatePage,
      onOpenHdeView,
    } = opts;

    const hdeNav = hdeSession?.nav;
    const isHdeActive = activePage === 'java-hde';
    const activeHdeView = isHdeActive ? hdeNav?.view : undefined;
    const activeFlamegraphMode =
      isHdeActive && hdeNav?.view === 'flamegraph'
        ? (hdeNav.params.mode ?? 'flamegraph')
        : undefined;
    const activeFg =
      isHdeActive && hdeSession !== undefined
        ? hdeSession.activeFlamegraph
        : null;
    const activeInstId =
      isHdeActive && hdeSession !== undefined
        ? hdeSession.activeInstanceObjId
        : null;

    const treeItem = (item: {
      readonly key?: string;
      readonly guideId?: string;
      readonly guideLabel?: string;
      readonly label: string;
      readonly icon: string;
      readonly active: boolean;
      readonly nested?: boolean;
      readonly muted?: boolean;
      readonly onClose?: () => void;
      readonly onclick: () => void;
    }) =>
      m(
        '.pf-memtree-node',
        {
          ...(item.key !== undefined ? {key: item.key} : {}),
          ...(item.guideId !== undefined
            ? {'data-guide-id': item.guideId}
            : {}),
          ...(item.guideLabel !== undefined
            ? {'data-guide-label': item.guideLabel}
            : {}),
          className: classNames(
            item.nested && 'pf-memtree-node--nested',
            item.active && 'pf-memtree-node--active',
            item.muted && 'pf-memtree-node--muted',
          ),
        },
        [
          m(
            'button.pf-memtree-node__btn',
            {type: 'button', title: item.label, onclick: item.onclick},
            [
              m(Icon, {icon: item.icon, className: 'pf-memtree-node__icon'}),
              m('span.pf-memtree-node__label', item.label),
            ],
          ),
          item.onClose !== undefined &&
            m(
              'button.pf-memtree-node__close',
              {
                type: 'button',
                title: `Close ${item.label}`,
                onclick: (e: Event) => {
                  e.stopPropagation();
                  item.onClose?.();
                },
              },
              m(Icon, {icon: 'close'}),
            ),
        ],
      );

    const fgTabs = hdeSession?.flamegraphTabs ?? [];
    const instTabs = hdeSession?.instanceTabs ?? [];

    return m(
      'aside.pf-memtree-sidebar',
      {
        'aria-label': 'Memory navigation',
        'data-guide-id': 'memory.sidebar',
        'data-guide-label': 'Memory navigation tree',
      },
      [
        m('nav.pf-memtree-nav', [
          // Top-level Overview & Smaps (VMAs)
          treeItem({
            guideId: 'memory.nav.overview',
            guideLabel: 'Overview (Memory Breakdown)',
            label: 'Overview',
            icon: 'donut_large',
            active: activePage === 'overview',
            onclick: () => onNavigatePage('overview'),
          }),
          treeItem({
            guideId: 'memory.nav.smaps',
            guideLabel: 'Smaps (VMAs)',
            label: 'Smaps (VMAs)',
            icon: 'table_rows',
            active: activePage === 'smaps',
            muted: !smapsAvailable,
            onclick: () => onNavigatePage('smaps'),
          }),

          // Java Branch
          m('.pf-memtree-group.pf-memtree-group--java', [
            m(
              'button.pf-memtree-group__header',
              {
                type: 'button',
                className: classNames(
                  !dumpsAvailable && 'pf-memtree-group__header--muted',
                ),
                onclick: () => {
                  this.javaExpanded = !this.javaExpanded;
                },
              },
              [
                m(Icon, {
                  icon: this.javaExpanded ? 'expand_more' : 'chevron_right',
                  className: 'pf-memtree-group__caret',
                }),
                m(Icon, {icon: 'coffee', className: 'pf-memtree-group__icon'}),
                m('span.pf-memtree-group__label', 'Java'),
              ],
            ),
            this.javaExpanded &&
              m('.pf-memtree-group__children', [
                HDE_JAVA_TREE_ITEMS.map((item) =>
                  treeItem({
                    key: `hde-${item.key}`,
                    guideId: `memory.nav.java-hde.${item.key}`,
                    guideLabel: `Java → ${item.label}`,
                    label: item.label,
                    icon: item.icon,
                    nested: true,
                    active:
                      item.flamegraphMode !== undefined
                        ? activeHdeView === 'flamegraph' &&
                          activeFlamegraphMode === item.flamegraphMode
                        : activeHdeView === item.view,
                    muted: procDumps.length === 0,
                    onclick: () => onOpenHdeView(item.view, item.params),
                  }),
                ),
                hdeSession?.hasFieldValues &&
                  treeItem({
                    guideId: 'memory.nav.java-hde.overview',
                    guideLabel: 'Java → Duplicates',
                    label: 'Duplicates',
                    icon: 'content_copy',
                    nested: true,
                    active: activeHdeView === 'overview',
                    muted: procDumps.length === 0,
                    onclick: () => onOpenHdeView('overview'),
                  }),
                // Dynamic HDE Flamegraph Objects drill-down items
                fgTabs.map((fg) =>
                  treeItem({
                    key: `fg-${fg.isDominator ? 'd' : 'n'}:${fg.pathHashes}`,
                    label:
                      fg.count !== null
                        ? `Objects (${fg.count.toLocaleString()})`
                        : 'Flamegraph objects',
                    icon: 'filter_list',
                    nested: true,
                    active:
                      activeFg !== null &&
                      activeFg.pathHashes === fg.pathHashes &&
                      activeFg.isDominator === fg.isDominator,
                    onClose: () =>
                      hdeSession?.closeFlamegraph(
                        fg.pathHashes,
                        fg.isDominator,
                      ),
                    onclick: () =>
                      onOpenHdeView('flamegraph-objects', {
                        pathHashes: fg.pathHashes,
                        isDominator: fg.isDominator,
                      }),
                  }),
                ),
                // Dynamic HDE Instance inspector items
                instTabs.map((inst) =>
                  treeItem({
                    key: `inst-${inst.objId}`,
                    label: inst.label,
                    icon: 'data_object',
                    nested: true,
                    active: activeInstId === inst.objId,
                    onClose: () => hdeSession?.closeInstanceTab(inst.objId),
                    onclick: () =>
                      onOpenHdeView('object', {
                        id: inst.objId,
                        label: inst.label,
                      }),
                  }),
                ),
              ]),
          ]),

          // Native Branch
          m('.pf-memtree-group.pf-memtree-group--native', [
            m(
              'button.pf-memtree-group__header',
              {
                type: 'button',
                className: classNames(
                  !nativeAvailable && 'pf-memtree-group__header--muted',
                ),
                onclick: () => {
                  this.nativeExpanded = !this.nativeExpanded;
                },
              },
              [
                m(Icon, {
                  icon: this.nativeExpanded ? 'expand_more' : 'chevron_right',
                  className: 'pf-memtree-group__caret',
                }),
                m(Icon, {
                  icon: 'memory_alt',
                  className: 'pf-memtree-group__icon',
                }),
                m('span.pf-memtree-group__label', 'Native'),
              ],
            ),
            this.nativeExpanded &&
              m('.pf-memtree-group__children', [
                treeItem({
                  guideId: 'memory.nav.native-flamegraph',
                  guideLabel: 'Native → Flamegraph',
                  label: 'Flamegraph',
                  icon: 'local_fire_department',
                  nested: true,
                  active: activePage === 'native-flamegraph',
                  muted: !nativeAvailable,
                  onclick: () => onNavigatePage('native-flamegraph'),
                }),
                treeItem({
                  guideId: 'memory.nav.native-tree',
                  guideLabel: 'Native → Allocation Tree',
                  label: 'Allocation Tree',
                  icon: 'account_tree',
                  nested: true,
                  active: activePage === 'native-tree',
                  muted: !nativeAvailable,
                  onclick: () => onNavigatePage('native-tree'),
                }),
                treeItem({
                  guideId: 'memory.nav.native-allocators',
                  guideLabel: 'Native → Top Allocators',
                  label: 'Top Allocators',
                  icon: 'leaderboard',
                  nested: true,
                  active: activePage === 'native-allocators',
                  muted: !nativeAvailable,
                  onclick: () => onNavigatePage('native-allocators'),
                }),
              ]),
          ]),

          // Custom Dashboards Branch (user- or Intelletto-authored pages)
          m('.pf-memtree-group.pf-memtree-group--custom', [
            m('.pf-memtree-group__header-row', [
              m(
                'button.pf-memtree-group__header',
                {
                  type: 'button',
                  onclick: () => {
                    this.customExpanded = !this.customExpanded;
                  },
                },
                [
                  m(Icon, {
                    icon: this.customExpanded ? 'expand_more' : 'chevron_right',
                    className: 'pf-memtree-group__caret',
                  }),
                  m(Icon, {
                    icon: 'dashboard_customize',
                    className: 'pf-memtree-group__icon',
                  }),
                  m('span.pf-memtree-group__label', 'Custom'),
                ],
              ),
              m(
                'button.pf-memtree-group__add',
                {
                  'type': 'button',
                  'title': 'New custom dashboard page',
                  'data-guide-id': 'memory.nav.custom.new',
                  'data-guide-label': 'Create new custom dashboard (+)',
                  'onclick': () => {
                    this.customExpanded = true;
                    const count = workspace.listDashboards().length + 1;
                    workspace.createDashboard({title: `Custom Page ${count}`});
                  },
                },
                m(Icon, {icon: 'add'}),
              ),
            ]),
            this.customExpanded &&
              m('.pf-memtree-group__children', [
                workspace.listDashboards().map((dash) =>
                  treeItem({
                    key: `dash-${dash.id}`,
                    guideId: `memory.nav.custom.${dash.id}`,
                    guideLabel: `Custom → ${dash.title}`,
                    label: dash.title,
                    icon: dash.icon ?? 'dashboard_customize',
                    nested: true,
                    active: activePage === 'custom' && dashboardId === dash.id,
                    onClose: () => workspace.deleteDashboard(dash.id),
                    onclick: () =>
                      onNavigatePage('custom', {dashboardId: dash.id}),
                  }),
                ),
                workspace.listDashboards().length === 0 &&
                  treeItem({
                    guideId: 'memory.nav.custom.blank',
                    guideLabel: 'New custom canvas',
                    label: 'New canvas',
                    icon: 'add_chart',
                    nested: true,
                    active: false,
                    muted: true,
                    onclick: () => {
                      workspace.createDashboard({title: 'Custom Page 1'});
                    },
                  }),
              ]),
          ]),
        ]),
      ],
    );
  }

  private renderMainContent(opts: {
    readonly trace: Trace;
    readonly upid: number;
    readonly activePage: MemoryTreePage;
    readonly workspace: MemoryWorkspaceController;
    readonly dashboardId?: string;
    readonly hdeSession?: HeapDumpExplorerSession;
    readonly hdeSubpage?: string;
    readonly procDumps: ReadonlyArray<HeapDump>;
    readonly dumpsAvailable: boolean;
    readonly nativeAvailable: boolean;
    readonly headerMeta?: ProcessHeaderMeta;
    readonly selection?: MemSelection;
    readonly onSelectTimeline: (selection: MemSelection | undefined) => void;
    readonly onNavigatePage: (
      page: MemoryTreePage,
      opts?: {readonly hdeSubpage?: string; readonly dashboardId?: string},
    ) => void;
    readonly onOpenJavaHeap: (
      ts: time,
      view: NavView,
      params?: Record<string, unknown>,
    ) => void;
  }): m.Children {
    const {
      trace,
      upid,
      activePage,
      workspace,
      dashboardId,
      hdeSession,
      hdeSubpage,
      procDumps,
      dumpsAvailable,
      nativeAvailable,
      headerMeta,
      selection,
      onSelectTimeline,
      onNavigatePage,
      onOpenJavaHeap,
    } = opts;

    // Full-height explorer views (HDE views + Native Heap explorer) fill 100%
    // of the right pane without double scrollbars.
    if (
      activePage === 'native-flamegraph' ||
      activePage === 'native-tree' ||
      activePage === 'native-allocators'
    ) {
      const displayMode =
        activePage === 'native-tree'
          ? 'tree'
          : activePage === 'native-allocators'
            ? 'flat'
            : 'flamegraph';
      return m(
        'main.pf-memtree-main.pf-memtree-main--fill',
        m(NativeFlamegraphView, {
          trace,
          upid,
          selTs: selection?.sel,
          baseTs: selection?.base,
          displayMode,
        }),
      );
    }

    if (activePage === 'java-hde') {
      if (hdeSession === undefined || procDumps.length === 0) {
        return m(
          'main.pf-memtree-main.pf-memtree-main--scroll',
          m(
            '.pf-memtree-empty',
            m(
              EmptyState,
              {
                icon: 'account_tree',
                title: 'No Java heap dumps for this process',
              },
              'Capture a java_hprof dump to inspect Java flamegraphs, classes, ' +
                'objects, dominators, bitmaps, and strings.',
            ),
          ),
        );
      }

      return m(
        'main.pf-memtree-main.pf-memtree-main--fill',
        m(HeapDumpContentView, {
          session: hdeSession,
          subpage: hdeSubpage,
          active: true,
        }),
      );
    }

    // Scrollable panel-based pages: Overview, Smaps, Custom.
    return m('main.pf-memtree-main.pf-memtree-main--scroll', [
      activePage === 'overview' &&
        m('.pf-memtree-stack', [
          headerMeta?.oome !== undefined &&
            this.renderOomeBanner(
              headerMeta.oome,
              headerMeta.oomeDumpTs,
              procDumps.length > 0 ? onOpenJavaHeap : undefined,
            ),
          m(TraceOverview, {trace, upid}),
          m(MemoryMap, {
            trace,
            upid,
            selTs: selection?.sel,
            baseTs: selection?.base,
            onInspectSmaps: (filter?: string) => {
              this.pendingSmapsFilter = filter ?? '';
              this.smapsFilterNonce++;
              onNavigatePage('smaps');
            },
            onNavigatePage: (page) => onNavigatePage(page),
            onOpenJavaHeap: procDumps.length > 0 ? onOpenJavaHeap : undefined,
          }),
          dumpsAvailable &&
            m(JavaSection, {
              trace,
              upid,
              selTs: selection?.sel,
              baseTs: selection?.base,
              onOpenJavaHeap: procDumps.length > 0 ? onOpenJavaHeap : undefined,
            }),
          dumpsAvailable &&
            m(BitmapsSection, {
              trace,
              upid,
              selTs: selection?.sel,
              baseTs: selection?.base,
              onOpenBitmapsGallery:
                procDumps.length > 0
                  ? (ts: time, filter) =>
                      onOpenJavaHeap(
                        ts,
                        'bitmaps',
                        filter !== undefined ? {...filter} : undefined,
                      )
                  : undefined,
            }),
          nativeAvailable &&
            m(NativeSection, {
              trace,
              upid,
              selTs: selection?.sel,
              baseTs: selection?.base,
              onOpenFlamegraph: () => onNavigatePage('native-flamegraph'),
            }),
        ]),

      activePage === 'smaps' &&
        m(
          '.pf-memtree-stack',
          m(SmapsDetail, {
            trace,
            upid,
            selTs: selection?.sel,
            baseTs: selection?.base,
            hideSnapshotPicker: true,
            initialFilter: this.pendingSmapsFilter,
            filterNonce: this.smapsFilterNonce,
          }),
        ),

      activePage === 'custom' &&
        (() => {
          const dash =
            dashboardId !== undefined
              ? workspace.getDashboard(dashboardId)
              : undefined;
          if (dash === undefined) {
            return m(
              '.pf-memtree-empty',
              m(
                EmptyState,
                {
                  icon: 'dashboard_customize',
                  title: 'Custom page not found',
                },
                m(Button, {
                  label: 'Create blank custom page',
                  icon: 'add',
                  variant: ButtonVariant.Filled,
                  intent: Intent.Primary,
                  onclick: () => {
                    workspace.createDashboard({
                      title: `Custom Page ${workspace.listDashboards().length + 1}`,
                    });
                  },
                }),
              ),
            );
          }
          return m(
            '.pf-memtree-stack',
            m(CustomDashboardView, {
              key: dash.id,
              trace,
              upid,
              selection,
              dashboard: dash,
              onUpdateDashboard: (next) => workspace.updateDashboard(next),
              onDeleteDashboard: (id) => workspace.deleteDashboard(id),
              onSelectTimeline,
            }),
          );
        })(),
    ]);
  }

  private renderTopBar(
    trace: Trace,
    procs: ProcWithMem,
    selectedProc: ProcMemStat | undefined,
    validUpid: number | undefined,
    capture: CaptureInfo | undefined,
    headerMeta: ProcessHeaderMeta | undefined,
    inlineTimeline: m.Children,
    onUpidChange: (upid: number) => void,
  ): m.Children {
    const procName = selectedProc?.procName ?? capture?.processName ?? '…';
    const pid = selectedProc?.pid ?? capture?.pid;
    const durationS = Number(trace.traceInfo.end - trace.traceInfo.start) / 1e9;
    const oomBucket =
      headerMeta?.oomScoreAdj !== undefined
        ? oomScoreBucket(headerMeta.oomScoreAdj)
        : undefined;

    const hasTimeline = inlineTimeline !== undefined;
    const canSwitchProc = procs.length > 1;

    return m(
      'header.pf-memtl-topbar',
      {className: classNames(!hasTimeline && 'pf-memtl-topbar--no-timeline')},
      [
        m('.pf-memtl-topbar__left', [
          m('.pf-memtl-topbar__identity', [
            m(
              '.pf-memtl-brand__icon',
              {title: 'Memory Explorer'},
              m(Icon, {icon: 'memory'}),
            ),
            canSwitchProc
              ? m(
                  PopupMenu,
                  {
                    position: PopupPosition.BottomStart,
                    trigger: m(
                      'button.pf-memtl-proc-btn',
                      {
                        'type': 'button',
                        'title': `${procName} (PID ${pid ?? '?'})`,
                        'data-guide-id': 'memory.process-picker',
                        'data-guide-label': 'Process switcher',
                      },
                      [
                        m('span.pf-memtl-proc-btn__name', procName),
                        pid !== undefined &&
                          m('span.pf-memtl-proc-btn__pid', `PID ${pid}`),
                        m(Icon, {
                          icon: 'arrow_drop_down',
                          className: 'pf-memtl-proc-btn__caret',
                        }),
                      ],
                    ),
                  },
                  procs.map((p) =>
                    m(MenuItem, {
                      label: renderProcMenuLabel(p),
                      active: p.upid === validUpid,
                      onclick: () => onUpidChange(p.upid),
                    }),
                  ),
                )
              : m(
                  '.pf-memtl-proc-label',
                  {title: `${procName} (PID ${pid ?? '?'})`},
                  [
                    m('span.pf-memtl-proc-btn__name', procName),
                    pid !== undefined &&
                      m('span.pf-memtl-proc-btn__pid', `PID ${pid}`),
                  ],
                ),
          ]),
          m('.pf-memtl-topbar__meta-row', [
            headerMeta?.uptimeNs !== undefined &&
              m(
                'span.pf-memtl-topbar__meta',
                {title: 'Process uptime at heap dump'},
                [
                  m(Icon, {icon: 'schedule'}),
                  formatUptimeShort(headerMeta.uptimeNs),
                ],
              ),
            headerMeta?.oomScoreAdj !== undefined &&
              oomBucket !== undefined &&
              m(
                'span.pf-memtl-topbar__meta',
                {title: `OOM adjustment score: ${headerMeta.oomScoreAdj}`},
                [
                  m(
                    ColorChip,
                    {color: oomBucket.color},
                    `${oomBucketLabel(oomBucket)} (${headerMeta.oomScoreAdj})`,
                  ),
                ],
              ),
            headerMeta?.dmabufRssSize !== undefined &&
              headerMeta.dmabufRssSize > 0 &&
              m(
                'span.pf-memtl-topbar__meta',
                {title: 'DMA-BUF RSS at heap dump'},
                [
                  m(Icon, {icon: 'developer_board'}),
                  `DMA ${formatBytes(headerMeta.dmabufRssSize)}`,
                ],
              ),
            m(
              'span.pf-memtl-topbar__trace',
              {title: trace.traceInfo.traceTitle},
              `${trace.traceInfo.traceTitle} · ${durationS.toFixed(1)}s`,
            ),
          ]),
        ]),
        inlineTimeline !== undefined &&
          m('.pf-memtl-topbar__timeline', inlineTimeline),
        m('.pf-memtl-topbar__right', [
          m(
            'span',
            {
              'data-guide-id': 'memory.open-timeline',
              'data-guide-label': 'Open main Perfetto timeline',
            },
            m(Button, {
              label: 'Timeline',
              icon: 'timeline',
              variant: ButtonVariant.Minimal,
              compact: true,
              title: 'Open Perfetto trace timeline',
              onclick: () => trace.navigate('#!/viewer'),
            }),
          ),
          m(
            Anchor,
            {
              href: trace.policy.bugReportUrl,
              target: '_blank',
              icon: Icons.ExternalLink,
              className: 'pf-memtl-topbar__feedback',
            },
            'Feedback',
          ),
        ]),
      ],
    );
  }

  private renderOomeBanner(
    oome: OomeDetails,
    dumpTs: time | undefined,
    onOpenJavaHeap:
      | ((ts: time, view: NavView, params?: Record<string, unknown>) => void)
      | undefined,
  ): m.Children {
    const grid = renderOomeDetailsGrid(oome);
    if (grid === undefined) return undefined;
    return m(
      Panel,
      {className: 'pf-memtl-oome-panel'},
      m(Panel.Header, {
        title: OOME_DETAILS_TITLE,
        subtitle: 'Heap dump triggered by an OutOfMemoryError',
        controls:
          dumpTs !== undefined &&
          onOpenJavaHeap !== undefined &&
          m(Button, {
            label: 'Inspect OOME Callstack',
            icon: 'bug_report',
            variant: ButtonVariant.Outlined,
            intent: Intent.Danger,
            compact: true,
            onclick: () => onOpenJavaHeap(dumpTs, 'callstack'),
          }),
      }),
      m(Panel.Body, grid),
    );
  }
}

function renderProcMenuLabel(p: ProcMemStat): m.Children {
  const tags: m.Children[] = [];
  if (p.smapsSnapshots > 0) {
    tags.push(
      m('span.pf-memtl-proc-opt__tag', [
        m('span.pf-memscope-capture__dot.pf-memscope-capture__dot--smaps'),
        `${p.smapsSnapshots} smaps`,
      ]),
    );
  }
  if (p.heapDumps > 0) {
    tags.push(
      m('span.pf-memtl-proc-opt__tag', [
        m('span.pf-memscope-capture__dot.pf-memscope-capture__dot--dump'),
        `${p.heapDumps} java`,
      ]),
    );
  }
  if (p.nativeDumps > 0) {
    tags.push(
      m('span.pf-memtl-proc-opt__tag', [
        m('span.pf-memscope-capture__dot.pf-memscope-capture__dot--native'),
        `${p.nativeDumps} native`,
      ]),
    );
  }
  return m('.pf-memtl-proc-opt', [
    m('.pf-memtl-proc-opt__main', [
      m('span.pf-memtl-proc-opt__name', p.procName),
      m('span.pf-memtl-proc-opt__pid', `PID ${p.pid}`),
    ]),
    tags.length > 0 && m('.pf-memtl-proc-opt__tags', tags),
  ]);
}
