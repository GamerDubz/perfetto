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

// Declarative schema, reactive SQL context binding, and query/validation
// helpers for user- and Intelletto-authored custom Memory dashboard pages.

import {z} from 'zod';
import {Time, type time} from '../../../../base/time';
import type {
  BarChartData,
  BarChartItem,
} from '../../../../components/widgets/charts/bar_chart';
import type {DatagridChartData} from '../../../../components/widgets/charts/datagrid_chart';
import type {
  LineChartData,
  LineChartSeries,
} from '../../../../components/widgets/charts/line_chart';
import type {
  PieChartData,
  PieChartSlice,
} from '../../../../components/widgets/charts/pie_chart';
import type {
  TreemapData,
  TreemapNode,
} from '../../../../components/widgets/charts/treemap';
import type {SunburstSegment} from '../../../../components/widgets/charts_svg/sunburst_svg';
import type {Trace} from '../../../../public/trace';
import {
  LONG,
  type Row,
  type SqlValue,
} from '../../../../trace_processor/query_result';
import {formatBytes, formatDelta} from './mem_format';
import {type MemSelection, nearestByTs} from './selection';

export const VALUE_FORMAT_SCHEMA = z.enum([
  'auto',
  'bytes',
  'delta_bytes',
  'count',
  'percent',
  'duration_ms',
  'seconds',
  'number',
]);

export type ValueFormat = z.infer<typeof VALUE_FORMAT_SCHEMA>;

export const WIDGET_KIND_SCHEMA = z.enum([
  'callout',
  'markdown',
  'kpi',
  'line',
  'bar',
  'pie',
  'treemap',
  'sunburst',
  'table',
]);

export type CustomWidgetKind = z.infer<typeof WIDGET_KIND_SCHEMA>;

export const CALLOUT_INTENT_SCHEMA = z.enum([
  'none',
  'primary',
  'success',
  'warning',
  'danger',
]);

export type CalloutIntentKind = z.infer<typeof CALLOUT_INTENT_SCHEMA>;

export const CUSTOM_WIDGET_SCHEMA = z.object({
  id: z.string().min(1),
  kind: WIDGET_KIND_SCHEMA,
  title: z.string().min(1),
  subtitle: z.string().optional(),
  // 12-column responsive grid span (default: 12 for full width, 6 for half).
  colSpan: z.number().int().min(1).max(12).optional(),
  height: z.number().int().min(120).max(800).optional(),
  // Text content for `markdown` and `callout` widgets.
  markdown: z.string().optional(),
  intent: CALLOUT_INTENT_SCHEMA.optional(),
  // SQL query for data-backed widgets (supports $upid, $ts_start, $ts_end,
  // $sel_ts, $base_ts, $trace_start, $trace_end, $is_delta, $smaps_ts,
  // $smaps_base_ts, $java_dump_ts, $java_base_dump_ts).
  sql: z.string().optional(),
  // Optional alternate SQL executed when the timeline has a [base -> sel] Δ
  // range selected ($is_delta = 1).
  deltaSql: z.string().optional(),
  // PerfettoSQL modules to INCLUDE before running sql/deltaSql.
  includes: z.array(z.string()).optional(),
  // Formatting & presentation options.
  valueFormat: VALUE_FORMAT_SCHEMA.optional(),
  xFormat: z.enum(['seconds', 'number']).optional(),
  xAxisLabel: z.string().optional(),
  yAxisLabel: z.string().optional(),
  orientation: z.enum(['vertical', 'horizontal']).optional(),
  donut: z.boolean().optional(),
  columnFormats: z.record(z.string(), VALUE_FORMAT_SCHEMA).optional(),
});

export type CustomWidgetSpec = z.infer<typeof CUSTOM_WIDGET_SCHEMA>;

export const CUSTOM_DASHBOARD_SCHEMA = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  icon: z.string().optional(),
  description: z.string().optional(),
  widgets: z.array(CUSTOM_WIDGET_SCHEMA),
});

export type CustomDashboardSpec = z.infer<typeof CUSTOM_DASHBOARD_SCHEMA>;

export const MEMSCOPE_STORAGE_SCHEMA = z
  .object({
    dashboards: z.array(CUSTOM_DASHBOARD_SCHEMA).optional(),
  })
  .readonly();

export type MemscopeStorageState = z.infer<typeof MEMSCOPE_STORAGE_SCHEMA>;

export const DEFAULT_MEMSCOPE_STORAGE: MemscopeStorageState = {
  dashboards: [],
};

// Resolved reactive SQL context for a process + timeline selection.
export interface DashboardSqlContext {
  readonly upid: number;
  readonly traceStart: time;
  readonly traceEnd: time;
  readonly selTs: time;
  readonly baseTs?: time;
  readonly tsStart: time;
  readonly tsEnd: time;
  readonly isDelta: boolean;
  readonly smapsTs?: time;
  readonly smapsBaseTs?: time;
  readonly javaDumpTs?: time;
  readonly javaBaseDumpTs?: time;
}

const CHART_PALETTE = [
  '#6366f1',
  '#3b82f6',
  '#22c55e',
  '#f59e0b',
  '#ec4899',
  '#14b8a6',
  '#a855f7',
  '#ef4444',
  '#06b6d4',
  '#84cc16',
];

const MAX_WIDGET_ROWS = 500;

export function formatMetricValue(
  val: number,
  format: ValueFormat = 'auto',
): string {
  if (!Number.isFinite(val)) return '—';
  switch (format) {
    case 'bytes':
      return formatBytes(val);
    case 'delta_bytes':
      return formatDelta(val);
    case 'count':
      return Math.round(val).toLocaleString();
    case 'percent':
      return `${val.toFixed(1)}%`;
    case 'duration_ms':
      return val >= 1000
        ? `${(val / 1000).toFixed(2)}s`
        : `${val.toFixed(1)}ms`;
    case 'seconds':
      return `${val.toFixed(1)}s`;
    case 'number':
      return Number.isInteger(val) ? val.toLocaleString() : val.toFixed(2);
    case 'auto':
    default:
      if (Number.isInteger(val)) return val.toLocaleString();
      return Math.abs(val) >= 100 ? val.toFixed(1) : val.toFixed(2);
  }
}

export async function loadDashboardSqlContext(
  trace: Trace,
  upid: number,
  selection?: MemSelection,
): Promise<DashboardSqlContext> {
  const traceStart = trace.traceInfo.start;
  const traceEnd = trace.traceInfo.end;

  // Resolve available smaps & java heap dump timestamps for nearest-snapshot
  // variables ($smaps_ts, $java_dump_ts, etc.).
  const smapsList: {ts: time}[] = [];
  const javaList: {ts: time}[] = [];
  try {
    const sRes = await trace.engine.query(
      `SELECT DISTINCT ts FROM profiler_smaps WHERE upid = ${upid} ORDER BY ts ASC`,
    );
    for (const it = sRes.iter({ts: LONG}); it.valid(); it.next()) {
      smapsList.push({ts: Time.fromRaw(it.ts)});
    }
  } catch {
    // Table unavailable.
  }
  try {
    const jRes = await trace.engine.query(
      `SELECT DISTINCT ts FROM heap_graph WHERE upid = ${upid} ORDER BY ts ASC`,
    );
    for (const it = jRes.iter({ts: LONG}); it.valid(); it.next()) {
      javaList.push({ts: Time.fromRaw(it.ts)});
    }
  } catch {
    // Table unavailable.
  }

  const selTs = selection?.sel ?? traceEnd;
  const baseTs = selection?.base;
  const isDelta = baseTs !== undefined;
  const tsStart =
    baseTs !== undefined ? (baseTs < selTs ? baseTs : selTs) : traceStart;
  const tsEnd =
    baseTs !== undefined ? (baseTs < selTs ? selTs : baseTs) : selTs;

  const smapsSel = nearestByTs(smapsList, selection?.sel);
  const smapsBase =
    baseTs !== undefined ? nearestByTs(smapsList, baseTs) : undefined;
  const javaSel = nearestByTs(javaList, selection?.sel);
  const javaBase =
    baseTs !== undefined ? nearestByTs(javaList, baseTs) : undefined;

  return {
    upid,
    traceStart,
    traceEnd,
    selTs,
    baseTs,
    tsStart,
    tsEnd,
    isDelta,
    smapsTs: smapsSel?.ts,
    smapsBaseTs:
      smapsBase !== undefined && smapsBase.ts !== smapsSel?.ts
        ? smapsBase.ts
        : undefined,
    javaDumpTs: javaSel?.ts,
    javaBaseDumpTs:
      javaBase !== undefined && javaBase.ts !== javaSel?.ts
        ? javaBase.ts
        : undefined,
  };
}

function sqlBigInt(ts: time | undefined): string {
  return ts !== undefined ? ts.toString() : 'NULL';
}

// Replaces $context placeholders with safe numeric literals bound to the
// active process and timeline selection.
export function substituteSqlContext(
  rawSql: string,
  ctx: DashboardSqlContext,
): string {
  const vars: Record<string, string> = {
    upid: String(Math.trunc(ctx.upid)),
    trace_start: sqlBigInt(ctx.traceStart),
    trace_end: sqlBigInt(ctx.traceEnd),
    sel_ts: sqlBigInt(ctx.selTs),
    base_ts: sqlBigInt(ctx.baseTs),
    ts_start: sqlBigInt(ctx.tsStart),
    ts_end: sqlBigInt(ctx.tsEnd),
    is_delta: ctx.isDelta ? '1' : '0',
    smaps_ts: sqlBigInt(ctx.smapsTs),
    smaps_base_ts: sqlBigInt(ctx.smapsBaseTs),
    java_dump_ts: sqlBigInt(ctx.javaDumpTs),
    java_base_dump_ts: sqlBigInt(ctx.javaBaseDumpTs),
  };

  return rawSql.replace(/\$([a-z_][a-z0-9_]*)\b/gi, (match, name: string) => {
    const key = name.toLowerCase();
    return Object.prototype.hasOwnProperty.call(vars, key) ? vars[key]! : match;
  });
}

export function effectiveWidgetSql(
  widget: CustomWidgetSpec,
  ctx: DashboardSqlContext,
): string | undefined {
  const raw =
    ctx.isDelta &&
    widget.deltaSql !== undefined &&
    widget.deltaSql.trim() !== ''
      ? widget.deltaSql
      : widget.sql;
  if (raw === undefined || raw.trim() === '') return undefined;
  return substituteSqlContext(raw, ctx);
}

export interface KpiRow {
  readonly label: string;
  readonly value: string | number | undefined;
  readonly sub?: string;
}

export type WidgetQueryData =
  | {readonly kind: 'kpi'; readonly items: readonly KpiRow[]}
  | {readonly kind: 'line'; readonly data: LineChartData}
  | {readonly kind: 'bar'; readonly data: BarChartData}
  | {readonly kind: 'pie'; readonly data: PieChartData}
  | {readonly kind: 'treemap'; readonly data: TreemapData}
  | {readonly kind: 'sunburst'; readonly root?: SunburstSegment}
  | {readonly kind: 'table'; readonly data: DatagridChartData};

function toNum(v: SqlValue | undefined): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function toStr(v: SqlValue | undefined): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Uint8Array) return `<${v.byteLength}B>`;
  return String(v);
}

export async function runWidgetQuery(
  trace: Trace,
  widget: CustomWidgetSpec,
  ctx: DashboardSqlContext,
): Promise<WidgetQueryData> {
  if (widget.includes !== undefined) {
    for (const mod of widget.includes) {
      const clean = mod.trim().replace(/;+$/, '');
      if (clean !== '' && /^[a-zA-Z0-9_.*]+$/.test(clean)) {
        await trace.engine.query(`INCLUDE PERFETTO MODULE ${clean};`);
      }
    }
  }

  const sql = effectiveWidgetSql(widget, ctx);
  if (sql === undefined) {
    throw new Error('Widget has no SQL query defined.');
  }

  const res = await trace.engine.query(sql);
  const columns = res.columns();
  const rows: Row[] = [];
  for (const it = res.iter({}); it.valid(); it.next()) {
    if (rows.length >= MAX_WIDGET_ROWS) break;
    const row: Record<string, SqlValue> = {};
    for (const col of columns) {
      row[col] = it.get(col);
    }
    rows.push(row);
  }

  return shapeWidgetData(widget, columns, rows);
}

function findCol(
  columns: readonly string[],
  candidates: readonly string[],
): string | undefined {
  const lower = new Map(columns.map((c) => [c.toLowerCase(), c]));
  for (const cand of candidates) {
    const hit = lower.get(cand.toLowerCase());
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function shapeWidgetData(
  widget: CustomWidgetSpec,
  columns: readonly string[],
  rows: readonly Row[],
): WidgetQueryData {
  switch (widget.kind) {
    case 'kpi': {
      const labelCol = findCol(columns, ['label', 'name', 'metric', 'title']);
      const valCol = findCol(columns, ['value', 'val', 'bytes', 'count']);
      const subCol = findCol(columns, ['sub', 'subtitle', 'detail', 'note']);
      if (labelCol !== undefined && valCol !== undefined) {
        const items: KpiRow[] = rows.map((r) => {
          const rawVal = r[valCol];
          const num = toNum(rawVal);
          return {
            label: toStr(r[labelCol]) || 'Metric',
            value:
              num !== undefined
                ? num
                : rawVal === null || rawVal === undefined
                  ? undefined
                  : toStr(rawVal),
            sub:
              subCol !== undefined ? toStr(r[subCol]) || undefined : undefined,
          };
        });
        return {kind: 'kpi', items};
      }
      // Single-row multi-column fallback: each column becomes a KPI tile!
      const first = rows[0];
      if (first === undefined) return {kind: 'kpi', items: []};
      const items: KpiRow[] = columns.map((c) => {
        const rawVal = first[c];
        const num = toNum(rawVal);
        return {
          label: c.replace(/_/g, ' '),
          value:
            num !== undefined
              ? num
              : rawVal === null || rawVal === undefined
                ? undefined
                : toStr(rawVal),
        };
      });
      return {kind: 'kpi', items};
    }

    case 'line': {
      const xCol =
        findCol(columns, ['x', 'sec', 't', 'ts', 'time']) ?? columns[0];
      const yCol =
        findCol(columns, ['y', 'value', 'bytes', 'val', 'count']) ?? columns[1];
      const seriesCol = findCol(columns, [
        'series',
        'name',
        'category',
        'label',
      ]);
      if (xCol === undefined || yCol === undefined) {
        throw new Error(
          `Line chart query must return columns (x, y[, series]). Got: [${columns.join(', ')}]`,
        );
      }
      const bySeries = new Map<string, {x: number; y: number}[]>();
      for (const r of rows) {
        const x = toNum(r[xCol]);
        const y = toNum(r[yCol]);
        if (x === undefined || y === undefined) continue;
        const sName =
          seriesCol !== undefined
            ? toStr(r[seriesCol]) || 'Series'
            : (widget.yAxisLabel ?? widget.title);
        let pts = bySeries.get(sName);
        if (pts === undefined) {
          pts = [];
          bySeries.set(sName, pts);
        }
        pts.push({x, y});
      }
      const series: LineChartSeries[] = Array.from(bySeries.entries()).map(
        ([name, points], i) => ({
          name,
          points: points.sort((a, b) => a.x - b.x),
          color: CHART_PALETTE[i % CHART_PALETTE.length],
        }),
      );
      return {kind: 'line', data: {series}};
    }

    case 'bar': {
      const labelCol =
        findCol(columns, ['label', 'name', 'category', 'x', 'dim']) ??
        columns[0];
      const valCol =
        findCol(columns, ['value', 'bytes', 'y', 'count', 'val']) ?? columns[1];
      const seriesCol = findCol(columns, ['series', 'group', 'stack']);
      if (labelCol === undefined || valCol === undefined) {
        throw new Error(
          `Bar chart query must return columns (label, value[, series]). Got: [${columns.join(', ')}]`,
        );
      }
      if (seriesCol !== undefined) {
        const bySeries = new Map<string, BarChartItem[]>();
        for (const r of rows) {
          const val = toNum(r[valCol]);
          if (val === undefined) continue;
          const sName = toStr(r[seriesCol]) || 'Series';
          let list = bySeries.get(sName);
          if (list === undefined) {
            list = [];
            bySeries.set(sName, list);
          }
          list.push({label: toStr(r[labelCol]) || '—', value: val});
        }
        return {
          kind: 'bar',
          data: {
            items: [],
            series: Array.from(bySeries.entries()).map(([name, items]) => ({
              name,
              items,
            })),
          },
        };
      }
      const items: BarChartItem[] = [];
      for (const r of rows) {
        const val = toNum(r[valCol]);
        if (val === undefined) continue;
        items.push({label: toStr(r[labelCol]) || '—', value: val});
      }
      return {kind: 'bar', data: {items}};
    }

    case 'pie': {
      const labelCol =
        findCol(columns, ['label', 'name', 'category']) ?? columns[0];
      const valCol =
        findCol(columns, ['value', 'bytes', 'count', 'val']) ?? columns[1];
      if (labelCol === undefined || valCol === undefined) {
        throw new Error(
          `Pie chart query must return columns (label, value). Got: [${columns.join(', ')}]`,
        );
      }
      const slices: PieChartSlice[] = [];
      let colorIdx = 0;
      for (const r of rows) {
        const val = toNum(r[valCol]);
        if (val === undefined || val <= 0) continue;
        slices.push({
          label: toStr(r[labelCol]) || '—',
          value: val,
          color: CHART_PALETTE[colorIdx++ % CHART_PALETTE.length],
        });
      }
      return {kind: 'pie', data: {slices}};
    }

    case 'treemap': {
      const nameCol =
        findCol(columns, ['name', 'label', 'category']) ?? columns[0];
      const valCol =
        findCol(columns, ['value', 'bytes', 'size', 'count']) ?? columns[1];
      const parentCol = findCol(columns, ['parent', 'group']);
      if (nameCol === undefined || valCol === undefined) {
        throw new Error(
          `Treemap query must return columns (name, value[, parent]). Got: [${columns.join(', ')}]`,
        );
      }
      if (parentCol !== undefined) {
        const groups = new Map<string, TreemapNode[]>();
        for (const r of rows) {
          const val = toNum(r[valCol]);
          if (val === undefined || val <= 0) continue;
          const pName = toStr(r[parentCol]) || 'Other';
          let kids = groups.get(pName);
          if (kids === undefined) {
            kids = [];
            groups.set(pName, kids);
          }
          kids.push({name: toStr(r[nameCol]) || '—', value: val});
        }
        const nodes: TreemapNode[] = Array.from(groups.entries()).map(
          ([name, children]) => ({
            name,
            value: children.reduce((acc, c) => acc + c.value, 0),
            children,
          }),
        );
        return {kind: 'treemap', data: {nodes}};
      }
      const nodes: TreemapNode[] = [];
      for (const r of rows) {
        const val = toNum(r[valCol]);
        if (val === undefined || val <= 0) continue;
        nodes.push({name: toStr(r[nameCol]) || '—', value: val});
      }
      return {kind: 'treemap', data: {nodes}};
    }

    case 'sunburst': {
      const idCol = findCol(columns, ['id', 'label', 'name']) ?? columns[0];
      const parentCol = findCol(columns, ['parent_id', 'parent', 'group']);
      const labelCol = findCol(columns, ['label', 'name']) ?? idCol;
      const valCol =
        findCol(columns, ['value', 'bytes', 'size', 'count']) ??
        columns[columns.length - 1];
      if (
        idCol === undefined ||
        valCol === undefined ||
        labelCol === undefined
      ) {
        throw new Error(
          `Sunburst query must return (label, value[, parent]) or (id, parent_id, label, value). Got: [${columns.join(', ')}]`,
        );
      }

      if (parentCol === undefined) {
        const children: SunburstSegment[] = [];
        let idx = 0;
        let total = 0;
        for (const r of rows) {
          const val = toNum(r[valCol]);
          if (val === undefined || val <= 0) continue;
          total += val;
          children.push({
            name: toStr(r[labelCol]) || '—',
            value: val,
            cssColor: CHART_PALETTE[idx++ % CHART_PALETTE.length]!,
            children: [],
          });
        }
        return {
          kind: 'sunburst',
          root:
            children.length > 0
              ? {
                  name: widget.title,
                  value: total,
                  cssColor: '#6366f1',
                  children,
                }
              : undefined,
        };
      }

      // Build hierarchy from (id/label, parent, value) rows.
      interface MutableNode {
        readonly key: string;
        readonly name: string;
        readonly parentKey: string;
        value: number;
        readonly children: MutableNode[];
      }
      const byKey = new Map<string, MutableNode>();
      for (const r of rows) {
        const val = toNum(r[valCol]) ?? 0;
        if (val <= 0) continue;
        const key = toStr(r[idCol]) || toStr(r[labelCol]) || '—';
        const parentKey = toStr(r[parentCol]);
        const name = toStr(r[labelCol]) || key;
        const existing = byKey.get(key);
        if (existing !== undefined) {
          existing.value += val;
        } else {
          byKey.set(key, {key, name, parentKey, value: val, children: []});
        }
      }
      // Ensure parent group nodes exist even if not explicitly listed as rows.
      for (const node of Array.from(byKey.values())) {
        if (node.parentKey !== '' && !byKey.has(node.parentKey)) {
          byKey.set(node.parentKey, {
            key: node.parentKey,
            name: node.parentKey,
            parentKey: '',
            value: 0,
            children: [],
          });
        }
      }
      const roots: MutableNode[] = [];
      for (const node of byKey.values()) {
        const parent =
          node.parentKey !== '' ? byKey.get(node.parentKey) : undefined;
        if (parent !== undefined && parent !== node) {
          parent.children.push(node);
        } else {
          roots.push(node);
        }
      }
      const toSeg = (n: MutableNode, cssColor: string): SunburstSegment => {
        const kids = n.children
          .map((c) => toSeg(c, cssColor))
          .sort((a, b) => b.value - a.value);
        const kidsSum = kids.reduce((acc, c) => acc + c.value, 0);
        const value = Math.max(n.value, kidsSum);
        return {
          name: n.name,
          value,
          cssColor,
          children: kids,
        };
      };
      const topSegments = roots
        .map((r, i) => toSeg(r, CHART_PALETTE[i % CHART_PALETTE.length]!))
        .filter((s) => s.value > 0)
        .sort((a, b) => b.value - a.value);
      const total = topSegments.reduce((acc, s) => acc + s.value, 0);
      return {
        kind: 'sunburst',
        root:
          topSegments.length > 0
            ? {
                name: widget.title,
                value: total,
                cssColor: '#6366f1',
                children: topSegments,
              }
            : undefined,
      };
    }

    case 'table':
    default:
      return {kind: 'table', data: {columns, rows}};
  }
}

export interface WidgetValidationError {
  readonly widgetId: string;
  readonly title: string;
  readonly error: string;
}

// Dry-runs every SQL-backed widget in a dashboard against the active process
// and timeline context so Intelletto gets immediate actionable SQL feedback.
export async function validateDashboardWidgets(
  trace: Trace,
  widgets: ReadonlyArray<CustomWidgetSpec>,
  ctx: DashboardSqlContext,
): Promise<readonly WidgetValidationError[]> {
  const errors: WidgetValidationError[] = [];
  for (const w of widgets) {
    if (w.kind === 'markdown' || w.kind === 'callout') {
      if (w.markdown === undefined || w.markdown.trim() === '') {
        errors.push({
          widgetId: w.id,
          title: w.title,
          error: `${w.kind} widget requires non-empty "markdown" content.`,
        });
      }
      continue;
    }
    try {
      await runWidgetQuery(trace, w, ctx);
    } catch (e) {
      errors.push({
        widgetId: w.id,
        title: w.title,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return errors;
}

export interface StarterWidgetPreset {
  readonly key: string;
  readonly label: string;
  readonly icon: string;
  readonly description: string;
  readonly build: (id: string) => CustomWidgetSpec;
}

export const STARTER_WIDGET_PRESETS: ReadonlyArray<StarterWidgetPreset> = [
  {
    key: 'rss-split',
    label: 'RSS Anon vs File Trend',
    icon: 'show_chart',
    description: 'Line chart tracking mem.rss.anon, mem.rss.file, and mem.swap',
    build: (id) => ({
      id,
      kind: 'line',
      title: 'RSS Breakdown Over Time',
      subtitle: 'Tracks selected process; drag on chart to update timeline Δ',
      colSpan: 12,
      height: 240,
      xFormat: 'seconds',
      valueFormat: 'bytes',
      xAxisLabel: 'Seconds from trace start',
      yAxisLabel: 'Bytes',
      sql: `
SELECT
  (c.ts - $trace_start) / 1e9 AS x,
  CAST(c.value AS REAL) AS y,
  t.name AS series
FROM counter c
JOIN process_counter_track t ON c.track_id = t.id
WHERE t.upid = $upid
  AND t.name IN ('mem.rss.anon', 'mem.rss.file', 'mem.swap', 'mem.rss.shmem')
ORDER BY c.ts ASC
      `.trim(),
    }),
  },
  {
    key: 'top-smaps-bar',
    label: 'Top Smaps Mappings (Bar)',
    icon: 'bar_chart',
    description: 'Top 12 mapped paths at the selected Smaps snapshot (or Δ)',
    build: (id) => ({
      id,
      kind: 'bar',
      title: 'Top Mapped Paths (RSS + Swap)',
      subtitle:
        'Synced to selected Smaps snapshot (switches to Δ in range mode)',
      colSpan: 6,
      height: 280,
      orientation: 'horizontal',
      valueFormat: 'bytes',
      sql: `
SELECT
  s.path AS label,
  CAST(SUM(s.rss_kb + s.swap_kb) * 1024 AS INT) AS value
FROM profiler_smaps s
WHERE s.upid = $upid AND s.ts = $smaps_ts
GROUP BY s.path
HAVING value > 0
ORDER BY value DESC
LIMIT 12
      `.trim(),
      deltaSql: `
WITH
  sel AS (
    SELECT path, SUM(rss_kb + swap_kb) * 1024 AS b
    FROM profiler_smaps WHERE upid = $upid AND ts = $smaps_ts
    GROUP BY path
  ),
  base AS (
    SELECT path, SUM(rss_kb + swap_kb) * 1024 AS b
    FROM profiler_smaps WHERE upid = $upid AND ts = $smaps_base_ts
    GROUP BY path
  )
SELECT
  sel.path AS label,
  CAST(sel.b - ifnull(base.b, 0) AS INT) AS value
FROM sel
LEFT JOIN base USING (path)
WHERE sel.b - ifnull(base.b, 0) != 0
ORDER BY ABS(value) DESC
LIMIT 12
      `.trim(),
    }),
  },
  {
    key: 'java-classes-table',
    label: 'Java Top Classes (Table)',
    icon: 'table_rows',
    description: 'Top reachable Java classes by shallow + native size',
    build: (id) => ({
      id,
      kind: 'table',
      title: 'Top Reachable Java Classes',
      subtitle: 'Synced to nearest Java heap dump on the timeline',
      colSpan: 6,
      height: 280,
      columnFormats: {
        instances: 'count',
        shallow_bytes: 'bytes',
        native_bytes: 'bytes',
        total_bytes: 'bytes',
      },
      sql: `
SELECT
  c.name AS class_name,
  COUNT(*) AS instances,
  CAST(SUM(o.self_size) AS INT) AS shallow_bytes,
  CAST(SUM(o.native_size) AS INT) AS native_bytes,
  CAST(SUM(o.self_size + o.native_size) AS INT) AS total_bytes
FROM heap_graph_object o
JOIN heap_graph_class c ON o.type_id = c.id
WHERE o.upid = $upid
  AND o.graph_sample_ts = $java_dump_ts
  AND o.reachable != 0
GROUP BY c.name
ORDER BY total_bytes DESC
LIMIT 25
      `.trim(),
    }),
  },
  {
    key: 'process-kpis',
    label: 'Process Snapshot KPIs',
    icon: 'speed',
    description: 'Headline RSS, Swap, and VMA count at the selected snapshot',
    build: (id) => ({
      id,
      kind: 'kpi',
      title: 'Selected Snapshot Summary',
      colSpan: 12,
      valueFormat: 'bytes',
      sql: `
SELECT 'Total RSS + Swap' AS label, CAST(SUM(rss_kb + swap_kb) * 1024 AS INT) AS value, 'smaps' AS sub
FROM profiler_smaps WHERE upid = $upid AND ts = $smaps_ts
UNION ALL
SELECT 'Anonymous + Swap' AS label, CAST(SUM(anonymous_kb + swap_kb) * 1024 AS INT) AS value, 'private dirty + swap' AS sub
FROM profiler_smaps WHERE upid = $upid AND ts = $smaps_ts
UNION ALL
SELECT 'PSS' AS label, CAST(SUM(proportional_resident_kb) * 1024 AS INT) AS value, 'proportional share' AS sub
FROM profiler_smaps WHERE upid = $upid AND ts = $smaps_ts
      `.trim(),
    }),
  },
  {
    key: 'notes',
    label: 'Notes / Finding Card',
    icon: 'notes',
    description: 'Markdown narrative card for hypotheses and findings',
    build: (id) => ({
      id,
      kind: 'markdown',
      title: 'Investigation Notes',
      colSpan: 12,
      markdown:
        'Summarize your hypothesis, key findings, or ask **Intelletto** to populate this dashboard with custom SQL charts.',
    }),
  },
];

// Concise spec documentation embedded in Intelletto tool descriptions.
export const DASHBOARD_WIDGET_FORMAT_DOC = `
Custom Memory Dashboard Widget Spec:
Every widget runs in a 12-column responsive CSS grid and AUTOMATICALLY re-runs
whenever the user switches processes or scrubs/selects a range on the Memory
top-bar timeline.

Reactive SQL placeholders (automatically bound to current process + timeline):
  $upid             - selected process upid (integer)
  $trace_start      - trace start timestamp in ns
  $trace_end        - trace end timestamp in ns
  $sel_ts           - selected timeline point in ns (or trace_end when latest)
  $base_ts          - range baseline timestamp in ns (NULL when not in Δ mode)
  $ts_start         - min(base_ts, sel_ts) in range mode, else trace_start
  $ts_end           - max(base_ts, sel_ts) in range mode, else sel_ts
  $is_delta         - 1 when a [base -> sel] range is selected, else 0
  $smaps_ts         - nearest profiler_smaps.ts for $upid to $sel_ts (or NULL)
  $smaps_base_ts    - nearest profiler_smaps.ts to $base_ts if different (or NULL)
  $java_dump_ts     - nearest heap_graph.ts for $upid to $sel_ts (or NULL)
  $java_base_dump_ts - nearest heap_graph.ts to $base_ts if different (or NULL)

Widget kinds & required SQL result columns:
  - "callout":  {markdown, intent?: "none"|"primary"|"success"|"warning"|"danger"}
  - "markdown": {markdown}
  - "kpi":      SQL returning (label, value[, sub]) rows, OR a single row of columns.
  - "line":     SQL returning (x, y[, series]). Set xFormat: "seconds" when x is
                (ts - $trace_start) / 1e9 so the top-bar timeline selection shades
                automatically and users can drag on the line chart to select Δ!
  - "bar":      SQL returning (label, value[, series]). Use orientation: "horizontal"
                for long labels (paths, class names, symbols).
  - "pie":      SQL returning (label, value). Set donut: true for donut style.
  - "treemap":  SQL returning (name, value[, parent]).
  - "sunburst": SQL returning (label, value[, parent]) or (id, parent_id, label, value).
  - "table":    Any SQL query; use columnFormats: {col: "bytes"|"delta_bytes"|"count"|...}.

Optional per-widget fields:
  - colSpan: 1..12 (default 12; use 6 for two side-by-side cards, 4 for three)
  - height: px (120..800, default ~260)
  - deltaSql: alternate SQL used automatically when $is_delta = 1
  - includes: PerfettoSQL module names to INCLUDE before running sql
  - valueFormat: "auto"|"bytes"|"delta_bytes"|"count"|"percent"|"duration_ms"|"seconds"|"number"
`.trim();
