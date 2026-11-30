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

import {z} from 'zod';
import {Time} from '../../base/time';
import type {Trace} from '../../public/trace';
import MemscopePlugin from '../dev.perfetto.Memscope';
import {
  CUSTOM_WIDGET_SCHEMA,
  DASHBOARD_WIDGET_FORMAT_DOC,
  type WidgetValidationError,
} from '../dev.perfetto.Memscope/views/landing_page/custom_dashboard';
import type {HdeNavView} from '../dev.perfetto.Memscope/views/landing_page/workspace_controller';
import type {ContextRegistry} from './context';
import type {ToolRegistry} from './tools';
import type {UiGuideController} from './ui_guide';

function formatValidationErrors(
  errors: readonly WidgetValidationError[],
): string {
  return errors
    .map((e) => `- widget "${e.widgetId}" (${e.title}): ${e.error}`)
    .join('\n');
}

/**
 * Register Intelletto tools and context provider for the unified Memory
 * workspace (dev.perfetto.Memscope). Lets the assistant inspect and control
 * the active process, top-bar timeline selection, navigation, and author live
 * custom SQL dashboard pages that reactively track the timeline and process.
 */
export function registerMemoryTools(
  tools: ToolRegistry,
  context: ContextRegistry,
  trace: Trace,
  guide?: UiGuideController,
): void {
  const mem = trace.plugins.getPlugin(MemscopePlugin);
  const ws = mem.getWorkspaceController();

  context.registerContextProvider({
    id: 'dev.perfetto.Memscope#workspace',
    description: `Memory workspace context payloads (kind "memory_workspace"):
- Reflects the currently selected process (upid/processName/pid), active sidebar
  page, top-bar timeline selection ("latest", pinned "point", or Δ "range"),
  and existing custom dashboard pages.
- Custom dashboard widgets run SQL bound to $upid, $ts_start, $ts_end,
  $smaps_ts, $smaps_base_ts, $java_dump_ts, $java_base_dump_ts, and $is_delta.`,
    getContext() {
      const snap = ws.getContextSnapshot();
      if (!snap.onMemoryPage && snap.upid === undefined) {
        return undefined;
      }
      const proc =
        snap.processName ??
        (snap.upid !== undefined ? `upid ${snap.upid}` : 'no process');
      const selStr =
        snap.timelineSelection.mode === 'range'
          ? `Δ ${snap.timelineSelection.baseSec.toFixed(1)}s→${snap.timelineSelection.selSec.toFixed(1)}s`
          : snap.timelineSelection.mode === 'point'
            ? `@ ${snap.timelineSelection.selSec.toFixed(1)}s`
            : 'latest';
      return {
        summary: `Memory: ${proc} (${selStr})`,
        data: {kind: 'memory_workspace', ...snap},
      };
    },
  });

  tools.registerTool({
    name: 'memory_get_state',
    description:
      'Inspect the current Memory workspace state: selected process, all ' +
      'processes with memory data in this trace (smaps, Java heap dumps, ' +
      'native profiles), active timeline selection, active sidebar page, and ' +
      'custom dashboards. Call this before switching processes or building ' +
      'custom memory dashboards.',
    shape: {},
    callback: async () => {
      await ws.ensureProcs();
      return JSON.stringify(ws.getContextSnapshot(true));
    },
  });

  tools.registerTool({
    name: 'memory_set_process',
    description:
      'Switch the active process in the Memory workspace by upid or process ' +
      'name (exact or case-insensitive substring match). Preserves the ' +
      'current view or custom dashboard so all widgets immediately update.',
    mutating: true,
    shape: {
      upid: z.number().int().optional().describe('Target process upid.'),
      name: z
        .string()
        .optional()
        .describe('Target process name (exact or substring match).'),
    },
    callback: async ({upid, name}) => {
      if (upid === undefined && (name === undefined || name.trim() === '')) {
        throw new Error('Provide either upid or name.');
      }
      const proc = await ws.setProcess({upid, name});
      guide?.flash('memory.process-picker', `Process: ${proc.procName}`);
      return `Switched Memory workspace to ${proc.procName} (upid=${proc.upid}, pid=${proc.pid}).`;
    },
  });

  tools.registerTool({
    name: 'memory_set_timeline',
    description:
      'Control the Memory workspace top-bar timeline selection. Affects all ' +
      'built-in views (Overview, Smaps, Java, Native) and every reactive ' +
      'custom dashboard page. Use seconds from trace start (sec / base_sec / ' +
      'sel_sec) or raw trace timestamps in nanoseconds.',
    mutating: true,
    shape: {
      mode: z
        .enum(['latest', 'point', 'range', 'full_trace'])
        .describe(
          '"latest" clears selection; "point" pins a single timestamp; ' +
            '"range" selects a [base -> sel] Δ comparison window; ' +
            '"full_trace" compares first to last snapshot.',
        ),
      sec: z
        .number()
        .optional()
        .describe('For mode="point": seconds from trace start.'),
      ts_ns: z
        .number()
        .optional()
        .describe('For mode="point": raw trace timestamp in ns.'),
      base_sec: z
        .number()
        .optional()
        .describe('For mode="range": baseline seconds from trace start.'),
      sel_sec: z
        .number()
        .optional()
        .describe('For mode="range": target seconds from trace start.'),
      base_ts_ns: z
        .number()
        .optional()
        .describe('For mode="range": raw baseline timestamp in ns.'),
      sel_ts_ns: z
        .number()
        .optional()
        .describe('For mode="range": raw target timestamp in ns.'),
    },
    callback: async (args) => {
      const start = trace.traceInfo.start;
      const toTime = (sec?: number, ns?: number) => {
        if (ns !== undefined) return Time.fromRaw(BigInt(Math.round(ns)));
        if (sec !== undefined) {
          return Time.fromRaw(start + BigInt(Math.round(sec * 1e9)));
        }
        return undefined;
      };
      const selTs =
        args.mode === 'point'
          ? toTime(args.sec ?? args.sel_sec, args.ts_ns ?? args.sel_ts_ns)
          : toTime(args.sel_sec, args.sel_ts_ns);
      const baseTs = toTime(args.base_sec, args.base_ts_ns);
      const msg = await ws.setTimelineSelection({
        mode: args.mode,
        selTs,
        baseTs,
      });
      guide?.flash('memory.timeline', msg);
      return msg;
    },
  });

  tools.registerTool({
    name: 'memory_navigate',
    description:
      'Navigate the Memory workspace sidebar to a built-in page or a custom ' +
      'dashboard page. Built-in pages: "overview" (Memory Breakdown sunburst, ' +
      'Java Memory overview, Bitmaps summary/dimensions, and Native overview), ' +
      '"smaps" (VMAs table), "java-hde" (set hde_view to flamegraph/classes/' +
      'objects/dominators/strings/arrays/bitmaps/callstack/overview), ' +
      '"native-flamegraph", "native-tree" (Allocation Tree), ' +
      '"native-allocators" (Top Allocators), or "custom" (set dashboard_id).',
    mutating: true,
    shape: {
      page: z.enum([
        'overview',
        'smaps',
        'java-hde',
        'native-flamegraph',
        'native-tree',
        'native-allocators',
        'custom',
      ]),
      hde_view: z
        .enum([
          'flamegraph',
          'classes',
          'objects',
          'dominators',
          'strings',
          'arrays',
          'bitmaps',
          'callstack',
          'overview',
        ])
        .optional()
        .describe('Required when page="java-hde".'),
      dashboard_id: z
        .string()
        .optional()
        .describe('Required when page="custom".'),
    },
    callback: async ({page, hde_view, dashboard_id}) => {
      await ws.ensureProcs();
      ws.navigateTo(page, {
        hdeView: hde_view as HdeNavView | undefined,
        dashboardId: dashboard_id,
      });
      const targetId =
        page === 'java-hde' && hde_view !== undefined
          ? `memory.nav.java-hde.${hde_view}`
          : page === 'custom' && dashboard_id !== undefined
            ? `memory.nav.custom.${dashboard_id}`
            : `memory.nav.${page}`;
      setTimeout(() => {
        guide?.flash(targetId, `Opened ${hde_view ?? dashboard_id ?? page}`);
      }, 80);
      return (
        `Navigated Memory workspace to ${page}` +
        (hde_view ? ` (${hde_view})` : '') +
        (dashboard_id ? ` (${dashboard_id})` : '') +
        '.'
      );
    },
  });

  tools.registerTool({
    name: 'memory_create_dashboard',
    description:
      'Create a new custom Memory dashboard page (blank canvas or populated ' +
      'with reactive SQL charts, KPIs, tables, and markdown callouts), add it ' +
      'to the Memory sidebar under Custom, open it immediately, and validate ' +
      'every widget SQL query against the active process & timeline. If any ' +
      'widget has a SQL or column error, fix it with memory_upsert_widget.\n\n' +
      DASHBOARD_WIDGET_FORMAT_DOC,
    mutating: true,
    shape: {
      title: z.string().min(1).describe('Short title shown in the sidebar.'),
      id: z.string().optional().describe('Optional stable slug id.'),
      icon: z
        .string()
        .optional()
        .describe(
          'Optional Material icon name, e.g. "analytics" or "bug_report".',
        ),
      description: z
        .string()
        .optional()
        .describe('Optional subtitle shown in the dashboard header.'),
      widgets: z
        .array(CUSTOM_WIDGET_SCHEMA)
        .optional()
        .describe('Initial widgets (omit or [] to open a blank canvas).'),
    },
    callback: async ({title, id, icon, description, widgets}) => {
      await ws.ensureProcs();
      const created = ws.createDashboard(
        {title, id, icon, description, widgets: widgets ?? []},
        true,
      );
      setTimeout(() => {
        guide?.flash(
          `memory.nav.custom.${created.id}`,
          `Created "${created.title}"`,
        );
      }, 120);
      const errors = await ws.validateDashboard(created.id);
      if (errors.length === 0) {
        return (
          `Created and opened custom dashboard "${created.title}" ` +
          `(id="${created.id}", ${created.widgets.length} widget(s)). ` +
          'All queries ran cleanly.'
        );
      }
      return (
        `Created and opened custom dashboard "${created.title}" ` +
        `(id="${created.id}"), but some widgets reported errors. Fix them ` +
        'with memory_upsert_widget:\n' +
        formatValidationErrors(errors)
      );
    },
  });

  tools.registerTool({
    name: 'memory_get_dashboard',
    description:
      'Read the full JSON specification (including widget ids and SQL) of a ' +
      'custom Memory dashboard page before modifying it.',
    shape: {
      dashboard_id: z.string().describe('The custom dashboard id.'),
    },
    callback: async ({dashboard_id}) => {
      const dash = ws.getDashboard(dashboard_id);
      if (dash === undefined) {
        const ids = ws
          .listDashboards()
          .map((d) => d.id)
          .join(', ');
        throw new Error(
          `Dashboard "${dashboard_id}" not found. Existing: [${ids}]`,
        );
      }
      return JSON.stringify(dash);
    },
  });

  tools.registerTool({
    name: 'memory_upsert_widget',
    description:
      'Add a new widget card or replace an existing widget (matched by ' +
      'widget.id) on a custom Memory dashboard page, then validate its SQL ' +
      'against the currently selected process & timeline. Use this to ' +
      'incrementally populate a blank canvas or fix a widget query.\n\n' +
      DASHBOARD_WIDGET_FORMAT_DOC,
    mutating: true,
    shape: {
      dashboard_id: z.string().describe('Target custom dashboard id.'),
      widget: CUSTOM_WIDGET_SCHEMA.describe('Complete widget specification.'),
    },
    callback: async ({dashboard_id, widget}) => {
      await ws.ensureProcs();
      ws.upsertWidget(dashboard_id, widget);
      ws.navigateTo('custom', {dashboardId: dashboard_id});
      setTimeout(() => {
        guide?.flash(
          `memory.custom.widget.${widget.id}`,
          `Updated "${widget.title}"`,
        );
      }, 140);
      const errors = (await ws.validateDashboard(dashboard_id)).filter(
        (e) => e.widgetId === widget.id,
      );
      if (errors.length === 0) {
        return `OK: widget "${widget.id}" (${widget.kind}) applied to "${dashboard_id}" and ran cleanly.`;
      }
      return (
        `Widget "${widget.id}" applied to "${dashboard_id}", but failed to run:\n` +
        formatValidationErrors(errors)
      );
    },
  });

  tools.registerTool({
    name: 'memory_remove_widget',
    description: 'Remove a single widget card from a custom Memory dashboard.',
    mutating: true,
    shape: {
      dashboard_id: z.string().describe('Target custom dashboard id.'),
      widget_id: z.string().describe('Widget id to remove.'),
    },
    callback: async ({dashboard_id, widget_id}) => {
      ws.removeWidget(dashboard_id, widget_id);
      return `Removed widget "${widget_id}" from "${dashboard_id}".`;
    },
  });

  tools.registerTool({
    name: 'memory_delete_dashboard',
    description: 'Delete a custom Memory dashboard page from the sidebar.',
    mutating: true,
    shape: {
      dashboard_id: z.string().describe('Custom dashboard id to delete.'),
    },
    callback: async ({dashboard_id}) => {
      const removed = ws.deleteDashboard(dashboard_id);
      if (!removed) {
        throw new Error(`Dashboard "${dashboard_id}" not found.`);
      }
      return `Deleted custom dashboard "${dashboard_id}".`;
    },
  });
}
