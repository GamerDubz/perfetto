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

// Reactive 12-column custom dashboard canvas for the unified Memory workspace.
// Every SQL-backed widget automatically tracks the top bar's selected process
// and timeline selection ([baseTs, selTs]).

import markdownit from 'markdown-it';
import m from 'mithril';
import {AsyncMemo} from '../../../../base/async_memo';
import {classNames} from '../../../../base/classnames';
import {Time} from '../../../../base/time';
import {BarChart} from '../../../../components/widgets/charts/bar_chart';
import {DatagridChart} from '../../../../components/widgets/charts/datagrid_chart';
import {LineChart} from '../../../../components/widgets/charts/line_chart';
import {PieChart} from '../../../../components/widgets/charts/pie_chart';
import {Scorecard} from '../../../../components/widgets/charts/scorecard';
import {Treemap} from '../../../../components/widgets/charts/treemap';
import {SunburstSvg} from '../../../../components/widgets/charts_svg/sunburst_svg';
import type {CellFormatter} from '../../../../components/widgets/datagrid/datagrid_schema';
import type {Trace} from '../../../../public/trace';
import type {SqlValue} from '../../../../trace_processor/query_result';
import {Button, ButtonVariant} from '../../../../widgets/button';
import {Intent} from '../../../../widgets/common';
import {EmptyState} from '../../../../widgets/empty_state';
import {Icon} from '../../../../widgets/icon';
import {MenuItem, PopupMenu} from '../../../../widgets/menu';
import {PopupPosition} from '../../../../widgets/popup';
import {Spinner} from '../../../../widgets/spinner';
import {Callout} from '../../components/callout';
import {Panel} from '../../components/panel';
import {
  type CalloutIntentKind,
  type CustomDashboardSpec,
  type CustomWidgetSpec,
  type DashboardSqlContext,
  effectiveWidgetSql,
  formatMetricValue,
  loadDashboardSqlContext,
  runWidgetQuery,
  STARTER_WIDGET_PRESETS,
  type ValueFormat,
  type WidgetQueryData,
} from './custom_dashboard';
import {formatBytes} from './mem_format';
import type {MemSelection} from './selection';
import './custom_dashboard_view.scss';

// Hardened markdown renderer: raw HTML and external images disabled.
const SAFE_MD = markdownit({html: false, linkify: false}).disable(['image']);

function toIntent(kind: CalloutIntentKind | undefined): Intent {
  switch (kind) {
    case 'primary':
      return Intent.Primary;
    case 'success':
      return Intent.Success;
    case 'warning':
      return Intent.Warning;
    case 'danger':
      return Intent.Danger;
    case 'none':
    default:
      return Intent.None;
  }
}

function makeCellFormatters(
  formats: Readonly<Record<string, ValueFormat>> | undefined,
): Readonly<Record<string, CellFormatter>> | undefined {
  if (formats === undefined) return undefined;
  const out: Record<string, CellFormatter> = {};
  for (const [col, fmt] of Object.entries(formats)) {
    out[col] = (val: SqlValue) => {
      if (val === null) return '—';
      if (typeof val === 'number') return formatMetricValue(val, fmt);
      if (typeof val === 'bigint') return formatMetricValue(Number(val), fmt);
      return String(val);
    };
  }
  return out;
}

export interface CustomDashboardViewAttrs {
  readonly trace: Trace;
  readonly upid: number;
  readonly selection?: MemSelection;
  readonly dashboard: CustomDashboardSpec;
  readonly onUpdateDashboard: (next: CustomDashboardSpec) => void;
  readonly onDeleteDashboard: (id: string) => void;
  readonly onSelectTimeline: (selection: MemSelection | undefined) => void;
}

export class CustomDashboardView implements m.ClassComponent<CustomDashboardViewAttrs> {
  private readonly ctxSlot = new AsyncMemo<DashboardSqlContext>();
  private editingTitle = false;
  private titleDraft = '';
  private copiedJson = false;

  onremove() {
    this.ctxSlot.dispose();
  }

  view({attrs}: m.Vnode<CustomDashboardViewAttrs>): m.Children {
    const {
      trace,
      upid,
      selection,
      dashboard,
      onUpdateDashboard,
      onDeleteDashboard,
      onSelectTimeline,
    } = attrs;

    const ctx = this.ctxSlot.use({
      key: {
        traceId: trace.traceInfo.uuid,
        upid,
        sel: selection?.sel.toString() ?? null,
        base: selection?.base?.toString() ?? null,
      },
      compute: () => loadDashboardSqlContext(trace, upid, selection),
      retainOn: ['sel', 'base'],
    }).data;

    const canOpenIntelletto = trace.commands.hasCommand(
      'dev.perfetto.Intelletto#Open',
    );

    const addWidget = (spec: CustomWidgetSpec) => {
      onUpdateDashboard({
        ...dashboard,
        widgets: [...dashboard.widgets, spec],
      });
    };

    const updateWidget = (updated: CustomWidgetSpec) => {
      onUpdateDashboard({
        ...dashboard,
        widgets: dashboard.widgets.map((w) =>
          w.id === updated.id ? updated : w,
        ),
      });
    };

    const removeWidget = (widgetId: string) => {
      onUpdateDashboard({
        ...dashboard,
        widgets: dashboard.widgets.filter((w) => w.id !== widgetId),
      });
    };

    const openIntelletto = () => {
      if (canOpenIntelletto) {
        trace.commands.runCommand('dev.perfetto.Intelletto#Open');
      }
    };

    const copyJson = () => {
      void navigator.clipboard?.writeText(JSON.stringify(dashboard, null, 2));
      this.copiedJson = true;
      setTimeout(() => {
        this.copiedJson = false;
        m.redraw();
      }, 1500);
    };

    const commitTitle = () => {
      const trimmed = this.titleDraft.trim();
      this.editingTitle = false;
      if (trimmed !== '' && trimmed !== dashboard.title) {
        onUpdateDashboard({...dashboard, title: trimmed});
      }
    };

    return m('.pf-memdash', [
      // Dashboard header bar
      m('.pf-memdash__header', [
        m('.pf-memdash__title-block', [
          m(Icon, {
            icon: dashboard.icon ?? 'dashboard_customize',
            className: 'pf-memdash__icon',
          }),
          this.editingTitle
            ? m('input.pf-memdash__title-input', {
                type: 'text',
                value: this.titleDraft,
                oncreate: ({dom}: m.VnodeDOM) => {
                  (dom as HTMLInputElement).focus();
                  (dom as HTMLInputElement).select();
                },
                oninput: (e: InputEvent) => {
                  this.titleDraft = (e.target as HTMLInputElement).value;
                },
                onblur: commitTitle,
                onkeydown: (e: KeyboardEvent) => {
                  if (e.key === 'Enter') commitTitle();
                  if (e.key === 'Escape') this.editingTitle = false;
                },
              })
            : m(
                'button.pf-memdash__title-btn',
                {
                  type: 'button',
                  title: 'Click to rename page',
                  onclick: () => {
                    this.titleDraft = dashboard.title;
                    this.editingTitle = true;
                  },
                },
                [
                  m('h2.pf-memdash__title', dashboard.title),
                  m(Icon, {icon: 'edit', className: 'pf-memdash__title-edit'}),
                ],
              ),
          dashboard.description !== undefined &&
            dashboard.description !== '' &&
            m('span.pf-memdash__desc', dashboard.description),
        ]),
        m('.pf-memdash__actions', [
          m(
            'span',
            {
              'data-guide-id': 'memory.custom.add-widget',
              'data-guide-label': 'Add widget to custom dashboard',
            },
            m(
              PopupMenu,
              {
                position: PopupPosition.BottomEnd,
                trigger: m(Button, {
                  label: 'Add widget',
                  icon: 'add',
                  variant: ButtonVariant.Outlined,
                }),
              },
              STARTER_WIDGET_PRESETS.map((preset) =>
                m(MenuItem, {
                  label: preset.label,
                  icon: preset.icon,
                  onclick: () => {
                    const nextId = `${preset.key}-${Date.now().toString(36)}`;
                    addWidget(preset.build(nextId));
                  },
                }),
              ),
            ),
          ),
          canOpenIntelletto &&
            m(
              'span',
              {
                'data-guide-id': 'memory.custom.ask-intelletto',
                'data-guide-label': 'Ask Intelletto assistant',
              },
              m(Button, {
                label: 'Ask Intelletto',
                icon: 'psychology',
                variant: ButtonVariant.Filled,
                intent: Intent.Primary,
                onclick: openIntelletto,
              }),
            ),
          m(Button, {
            icon: this.copiedJson ? 'check' : 'content_copy',
            title: this.copiedJson
              ? 'Copied dashboard JSON'
              : 'Copy dashboard JSON',
            variant: ButtonVariant.Minimal,
            onclick: copyJson,
          }),
          m(Button, {
            icon: 'delete_outline',
            title: 'Delete custom page',
            variant: ButtonVariant.Minimal,
            onclick: () => onDeleteDashboard(dashboard.id),
          }),
        ]),
      ]),

      // Blank canvas onboarding state or live 12-column widget grid
      dashboard.widgets.length === 0
        ? m('.pf-memdash__blank', [
            m(
              EmptyState,
              {
                icon: 'dashboard_customize',
                title: 'Blank Memory Canvas',
              },
              [
                m(
                  'p.pf-memdash__blank-copy',
                  'Ask Intelletto to build custom SQL charts, KPIs, and tables ' +
                    'here — or drop in a starter widget below. Every widget ' +
                    'automatically tracks the selected process and top-bar timeline.',
                ),
                m('.pf-memdash__blank-actions', [
                  canOpenIntelletto &&
                    m(Button, {
                      label: 'Build with Intelletto',
                      icon: 'psychology',
                      variant: ButtonVariant.Filled,
                      intent: Intent.Primary,
                      onclick: openIntelletto,
                    }),
                  STARTER_WIDGET_PRESETS.slice(0, 3).map((preset) =>
                    m(Button, {
                      key: preset.key,
                      label: `+ ${preset.label}`,
                      icon: preset.icon,
                      variant: ButtonVariant.Outlined,
                      onclick: () =>
                        addWidget(
                          preset.build(
                            `${preset.key}-${Date.now().toString(36)}`,
                          ),
                        ),
                    }),
                  ),
                ]),
                m('.pf-memdash__prompt-hints', [
                  m('span.pf-memdash__prompt-label', 'Try asking Intelletto:'),
                  m(
                    'code',
                    '"Add an RSS breakdown line chart and a table of the largest Bitmaps to this page"',
                  ),
                  m(
                    'code',
                    '"Compare top growing Smaps paths and native allocations across the selected range"',
                  ),
                ]),
              ],
            ),
          ])
        : m(
            '.pf-memdash__grid',
            dashboard.widgets.map((widget) =>
              m(CustomWidgetCard, {
                key: `${dashboard.id}:${widget.id}`,
                trace,
                widget,
                ctx,
                onUpdate: updateWidget,
                onRemove: () => removeWidget(widget.id),
                onSelectTimeline,
              }),
            ),
          ),
    ]);
  }
}

interface CustomWidgetCardAttrs {
  readonly trace: Trace;
  readonly widget: CustomWidgetSpec;
  readonly ctx?: DashboardSqlContext;
  readonly onUpdate: (next: CustomWidgetSpec) => void;
  readonly onRemove: () => void;
  readonly onSelectTimeline: (selection: MemSelection | undefined) => void;
}

class CustomWidgetCard implements m.ClassComponent<CustomWidgetCardAttrs> {
  private readonly querySlot = new AsyncMemo<WidgetQueryData>();
  private editing = false;
  private sqlDraft = '';
  private deltaSqlDraft = '';
  private markdownDraft = '';
  private titleDraft = '';
  private colSpanDraft = 12;

  onremove() {
    this.querySlot.dispose();
  }

  view({attrs}: m.Vnode<CustomWidgetCardAttrs>): m.Children {
    const {trace, widget, ctx, onUpdate, onRemove, onSelectTimeline} = attrs;
    const span = widget.colSpan ?? (widget.kind === 'kpi' ? 12 : 12);
    const isTextWidget =
      widget.kind === 'markdown' || widget.kind === 'callout';

    const openEditor = () => {
      this.editing = !this.editing;
      if (this.editing) {
        this.titleDraft = widget.title;
        this.sqlDraft = widget.sql ?? '';
        this.deltaSqlDraft = widget.deltaSql ?? '';
        this.markdownDraft = widget.markdown ?? '';
        this.colSpanDraft = span;
      }
    };

    const saveEdit = () => {
      onUpdate({
        ...widget,
        title: this.titleDraft.trim() || widget.title,
        colSpan: Math.min(12, Math.max(1, this.colSpanDraft)),
        ...(isTextWidget
          ? {markdown: this.markdownDraft}
          : {
              sql: this.sqlDraft,
              deltaSql:
                this.deltaSqlDraft.trim() !== ''
                  ? this.deltaSqlDraft
                  : undefined,
            }),
      });
      this.editing = false;
    };

    // Callout widget renders as a compact full-bleed Callout banner unless editing.
    if (widget.kind === 'callout' && !this.editing) {
      return m(
        '.pf-memdash__cell',
        {
          'style': {gridColumn: `span ${span}`},
          'data-guide-id': `memory.custom.widget.${widget.id}`,
          'data-guide-label': `Widget: ${widget.title}`,
        },
        m(
          Callout,
          {
            intent: toIntent(widget.intent),
            className: 'pf-memdash__callout',
          },
          m('.pf-memdash__callout-inner', [
            m('.pf-memdash__callout-content', [
              m('strong.pf-memdash__callout-title', widget.title),
              m(
                '.pf-memdash__md',
                m.trust(SAFE_MD.render(widget.markdown ?? '')),
              ),
            ]),
            m('.pf-memdash__card-tools', [
              m(Button, {
                icon: 'edit',
                title: 'Edit callout',
                variant: ButtonVariant.Minimal,
                onclick: openEditor,
              }),
              m(Button, {
                icon: 'close',
                title: 'Remove widget',
                variant: ButtonVariant.Minimal,
                onclick: onRemove,
              }),
            ]),
          ]),
        ),
      );
    }

    let queryData: WidgetQueryData | undefined;
    let queryError: string | undefined;
    let isLoading = false;

    if (!isTextWidget && ctx !== undefined) {
      const resolvedSql = effectiveWidgetSql(widget, ctx);
      if (resolvedSql === undefined) {
        queryError = 'No SQL query configured for this widget.';
      } else {
        try {
          const res = this.querySlot.use({
            key: {
              traceId: trace.traceInfo.uuid,
              kind: widget.kind,
              sql: resolvedSql,
              includes: widget.includes?.join(',') ?? '',
            },
            compute: () => runWidgetQuery(trace, widget, ctx),
          });
          queryData = res.data;
          isLoading = res.isPending;
        } catch (e) {
          queryError = e instanceof Error ? e.message : String(e);
        }
      }
    }

    const usingDeltaSql =
      ctx?.isDelta === true &&
      widget.deltaSql !== undefined &&
      widget.deltaSql.trim() !== '';

    return m(
      '.pf-memdash__cell',
      {
        'style': {gridColumn: `span ${span}`},
        'data-guide-id': `memory.custom.widget.${widget.id}`,
        'data-guide-label': `Widget: ${widget.title}`,
      },
      m(Panel, {className: 'pf-memdash__card'}, [
        m(Panel.Header, {
          title: widget.title,
          subtitle: widget.subtitle,
          controls: [
            usingDeltaSql && m('span.pf-memdash__delta-tag', 'Δ query'),
            m(Button, {
              icon: isTextWidget ? 'edit' : 'code',
              title: this.editing
                ? 'Close editor'
                : isTextWidget
                  ? 'Edit markdown'
                  : 'Inspect / edit SQL',
              variant: ButtonVariant.Minimal,
              active: this.editing,
              onclick: openEditor,
            }),
            m(Button, {
              icon: 'close',
              title: 'Remove widget',
              variant: ButtonVariant.Minimal,
              onclick: onRemove,
            }),
          ],
        }),

        // Optional inline SQL / Markdown editor drawer
        this.editing &&
          m('.pf-memdash__editor', [
            m('.pf-memdash__editor-row', [
              m('label', [
                'Title',
                m('input', {
                  type: 'text',
                  value: this.titleDraft,
                  oninput: (e: InputEvent) => {
                    this.titleDraft = (e.target as HTMLInputElement).value;
                  },
                }),
              ]),
              m('label.pf-memdash__editor-span', [
                'Width (1–12 cols)',
                m('input', {
                  type: 'number',
                  min: 1,
                  max: 12,
                  value: this.colSpanDraft,
                  oninput: (e: InputEvent) => {
                    this.colSpanDraft = Number(
                      (e.target as HTMLInputElement).value,
                    );
                  },
                }),
              ]),
            ]),
            isTextWidget
              ? m('label.pf-memdash__editor-field', [
                  'Markdown',
                  m('textarea', {
                    rows: 5,
                    value: this.markdownDraft,
                    oninput: (e: InputEvent) => {
                      this.markdownDraft = (
                        e.target as HTMLTextAreaElement
                      ).value;
                    },
                  }),
                ])
              : [
                  m('label.pf-memdash__editor-field', [
                    'SQL (supports $upid, $ts_start, $ts_end, $smaps_ts, $java_dump_ts, $is_delta)',
                    m('textarea.pf-memdash__sql-input', {
                      rows: 6,
                      value: this.sqlDraft,
                      oninput: (e: InputEvent) => {
                        this.sqlDraft = (e.target as HTMLTextAreaElement).value;
                      },
                    }),
                  ]),
                  m('label.pf-memdash__editor-field', [
                    'Optional Δ-mode SQL (runs when a timeline range is selected)',
                    m('textarea.pf-memdash__sql-input', {
                      rows: 3,
                      placeholder: 'Leave blank to reuse the main SQL above',
                      value: this.deltaSqlDraft,
                      oninput: (e: InputEvent) => {
                        this.deltaSqlDraft = (
                          e.target as HTMLTextAreaElement
                        ).value;
                      },
                    }),
                  ]),
                ],
            m('.pf-memdash__editor-actions', [
              m(Button, {
                label: 'Apply',
                variant: ButtonVariant.Filled,
                intent: Intent.Primary,
                onclick: saveEdit,
              }),
              m(Button, {
                label: 'Cancel',
                variant: ButtonVariant.Minimal,
                onclick: () => {
                  this.editing = false;
                },
              }),
            ]),
          ]),

        m(
          Panel.Body,
          {
            className: classNames(
              widget.kind === 'table' && 'pf-memdash__body--table',
            ),
          },
          isTextWidget
            ? m(
                '.pf-memdash__md',
                m.trust(SAFE_MD.render(widget.markdown ?? '')),
              )
            : queryError !== undefined
              ? m('.pf-memdash__error', [
                  m(Icon, {icon: 'error_outline'}),
                  m('div', [m('strong', 'Query error'), m('pre', queryError)]),
                ])
              : ctx === undefined || (queryData === undefined && isLoading)
                ? m('.pf-memdash__loading', m(Spinner))
                : queryData !== undefined &&
                  this.renderWidgetBody(
                    widget,
                    queryData,
                    ctx,
                    onSelectTimeline,
                  ),
        ),
      ]),
    );
  }

  private renderWidgetBody(
    widget: CustomWidgetSpec,
    result: WidgetQueryData,
    ctx: DashboardSqlContext,
    onSelectTimeline: (selection: MemSelection | undefined) => void,
  ): m.Children {
    const height = widget.height ?? 260;
    const valFmt = widget.valueFormat ?? 'auto';
    const formatVal = (v: number) => formatMetricValue(v, valFmt);

    switch (result.kind) {
      case 'kpi': {
        if (result.items.length === 0) {
          return m(
            '.pf-memdash__nodata',
            'No data for the selected process / time.',
          );
        }
        return m(
          '.pf-memdash__kpi-grid',
          result.items.map((item, i) =>
            m('.pf-memdash__kpi-tile', {key: `${item.label}-${i}`}, [
              m(Scorecard, {
                label: item.label,
                value: item.value,
                formatValue: formatVal,
              }),
              item.sub !== undefined && m('.pf-memdash__kpi-sub', item.sub),
            ]),
          ),
        );
      }

      case 'line': {
        if (result.data.series.length === 0) {
          return m(
            '.pf-memdash__nodata',
            'No series points for the selected process.',
          );
        }
        const isSeconds = widget.xFormat === 'seconds';
        const traceStart = ctx.traceStart;
        const selRange =
          isSeconds && ctx.isDelta
            ? {
                start: Number(ctx.tsStart - traceStart) / 1e9,
                end: Number(ctx.tsEnd - traceStart) / 1e9,
              }
            : undefined;
        return m(LineChart, {
          data: result.data,
          height,
          xAxisLabel: widget.xAxisLabel,
          yAxisLabel: widget.yAxisLabel,
          formatXValue: isSeconds ? (v) => `${v.toFixed(1)}s` : undefined,
          formatYValue: formatVal,
          selection: selRange,
          onBrush: isSeconds
            ? ({start, end}) => {
                const lo = Math.min(start, end);
                const hi = Math.max(start, end);
                const tBase = Time.fromRaw(
                  traceStart + BigInt(Math.round(lo * 1e9)),
                );
                const tSel = Time.fromRaw(
                  traceStart + BigInt(Math.round(hi * 1e9)),
                );
                onSelectTimeline({base: tBase, sel: tSel});
              }
            : undefined,
        });
      }

      case 'bar': {
        const empty =
          result.data.items.length === 0 &&
          (result.data.series === undefined || result.data.series.length === 0);
        if (empty) {
          return m(
            '.pf-memdash__nodata',
            'No rows returned for this selection.',
          );
        }
        return m(BarChart, {
          data: result.data,
          height,
          orientation: widget.orientation ?? 'horizontal',
          dimensionLabel: widget.xAxisLabel,
          measureLabel: widget.yAxisLabel,
          formatMeasure: formatVal,
          gridLines:
            (widget.orientation ?? 'horizontal') === 'horizontal'
              ? 'vertical'
              : 'horizontal',
        });
      }

      case 'pie': {
        if (result.data.slices.length === 0) {
          return m(
            '.pf-memdash__nodata',
            'No positive slices for this selection.',
          );
        }
        return m(PieChart, {
          data: result.data,
          height,
          formatValue: formatVal,
          innerRadiusRatio: widget.donut ? 0.52 : 0,
        });
      }

      case 'treemap': {
        if (result.data.nodes.length === 0) {
          return m(
            '.pf-memdash__nodata',
            'No positive nodes for this selection.',
          );
        }
        return m(Treemap, {
          data: result.data,
          height,
          formatValue: formatVal,
          showLabels: true,
        });
      }

      case 'sunburst': {
        if (result.root === undefined) {
          return m(
            '.pf-memdash__nodata',
            'No hierarchy data for this selection.',
          );
        }
        return m(SunburstSvg, {
          data: result.root,
          formatValue:
            widget.valueFormat === 'bytes' || widget.valueFormat === undefined
              ? formatBytes
              : formatVal,
          size: Math.min(340, Math.max(220, height)),
          maxVisibleDepth: 4,
        });
      }

      case 'table': {
        if (result.data.rows.length === 0) {
          return m(
            '.pf-memdash__nodata',
            'No rows returned for this selection.',
          );
        }
        return m(
          '.pf-memdash__table-wrap',
          {style: {height: `${height}px`}},
          m(DatagridChart, {
            data: result.data,
            fillParent: true,
            cellFormatters: makeCellFormatters(widget.columnFormats),
          }),
        );
      }
    }
  }
}
