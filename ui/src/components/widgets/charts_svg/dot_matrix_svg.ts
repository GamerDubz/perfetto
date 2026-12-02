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

// Pure SVG interactive Dot-Matrix (Waffle) Chart widget for proportional
// hierarchical data (such as process memory breakdowns). Each dot represents
// a clean, human-readable unit of value (e.g. 1 MiB), grouped contiguously by
// category and sub-category, with multi-level click-to-zoom exploration,
// breadcrumb navigation with contextual page links, rich cursor tooltips, and
// a synchronized breakdown legend.

import m from 'mithril';
import {classNames} from '../../../base/classnames';
import {CursorTooltip} from '../../../widgets/cursor_tooltip';
import {Icon} from '../../../widgets/icon';
import {PopupPosition} from '../../../widgets/popup';
import type {SunburstSegment, SunburstSegmentAction} from './sunburst_svg';
import './sunburst_svg.scss';
import './dot_matrix_svg.scss';

export type DotMatrixSegment = SunburstSegment;
export type DotMatrixSegmentAction = SunburstSegmentAction;

const TOOLTIP_OFFSET_PX = 14;
const DEFAULT_COLS = 50;
const DEFAULT_MAX_DOTS = 500;
const DEFAULT_TILE_SIZE = 6;
const DEFAULT_TILE_GAP = 2;
const GRID_PAD_X = 8;
const GRID_PAD_Y = 8;

// Clean binary unit ladder (1 B up to 16 GiB) so every dot represents an exact
// power-of-two memory unit (e.g. 64 KiB, 256 KiB, 1 MiB, 4 MiB).
const BINARY_UNIT_LADDER: readonly number[] = (() => {
  const ladder: number[] = [];
  let v = 1;
  for (let i = 0; i < 35; i++) {
    ladder.push(v);
    v *= 2;
  }
  return ladder;
})();

export interface DotMatrixSvgAttrs {
  readonly data: DotMatrixSegment;
  // Formats a value (e.g. bytes -> "1 MiB") for unit legend, totals, and
  // default tooltip.
  readonly formatValue?: (value: number) => string;
  // Number of dots per row (default: 50, so 1 row = 50 × unit).
  readonly columns?: number;
  // Fixed value represented by each dot (e.g. 1024 * 1024 for 1 MiB).
  // When omitted, automatically picks a power-of-two unit so the grid stays
  // at or below `maxDots`.
  readonly unitSize?: number;
  // Upper bound on dot count when automatically picking the unit per dot
  // (default: 500, yielding 250-500 dots on a power-of-two unit ladder).
  readonly maxDots?: number;
  // Square tile side length in SVG px (default: 6).
  readonly tileSize?: number;
  // Gap between tiles in SVG px (default: 2).
  readonly tileGap?: number;
  // Invoked when a dot or legend segment is clicked.
  readonly onSegmentClick?: (seg: DotMatrixSegment) => void;
  // When true (default), clicking a segment with children zooms into it.
  readonly zoomable?: boolean;
  // Show a synchronized interactive breakdown list beside the dot grid
  // (default: true).
  readonly showLegend?: boolean;
  readonly className?: string;
}

interface ResolvedNode {
  readonly id: string;
  readonly parentId?: string;
  readonly seg: DotMatrixSegment;
  readonly depth: 1 | 2;
  readonly shareOfFocus: number;
  readonly shareOfRoot: number;
  readonly pathKeys: readonly string[];
  readonly dotCount: number;
  readonly hasChildren: boolean;
}

interface PlacedDot {
  readonly index: number;
  readonly col: number;
  readonly row: number;
  readonly color: string;
  // The specific leaf/sub-category node this dot represents (depth 2 if parent
  // had children, otherwise depth 1).
  readonly node: ResolvedNode;
  // The depth-1 parent group this dot belongs to.
  readonly parentNode: ResolvedNode;
}

function segmentKey(
  seg: DotMatrixSegment,
  index: number,
  dup: boolean,
): string {
  const base = seg.key ?? seg.name;
  return dup ? `${base}#${index}` : base;
}

function uniqueKeys(
  children: readonly DotMatrixSegment[],
): readonly {readonly seg: DotMatrixSegment; readonly key: string}[] {
  const positive = children
    .filter((c) => c.value > 0)
    .slice()
    .sort((a, b) => b.value - a.value);
  const counts = new Map<string, number>();
  for (const c of positive) {
    const raw = c.key ?? c.name;
    counts.set(raw, (counts.get(raw) ?? 0) + 1);
  }
  return positive.map((seg, i) => {
    const raw = seg.key ?? seg.name;
    return {seg, key: segmentKey(seg, i, (counts.get(raw) ?? 0) > 1)};
  });
}

// Resolve the current zoom breadcrumb path against `root`. Drops stale path
// segments if the underlying tree changed (e.g. snapshot or process switched).
function resolveTrail(
  root: DotMatrixSegment,
  zoomPath: readonly string[],
): DotMatrixSegment[] {
  const trail: DotMatrixSegment[] = [root];
  let cur = root;
  for (const key of zoomPath) {
    const keyed = uniqueKeys(cur.children);
    const match = keyed.find((item) => item.key === key);
    if (match === undefined) break;
    trail.push(match.seg);
    cur = match.seg;
  }
  return trail;
}

// Picks the unit and dot count: uses `fixedUnit` verbatim when supplied, or
// picks the smallest power-of-two unit so `round(total / unit) <= maxDots`.
function pickUnitAndDots(
  total: number,
  maxDots: number,
  fixedUnit?: number,
): {readonly unit: number; readonly totalDots: number} {
  if (total <= 0) return {unit: fixedUnit ?? 1, totalDots: 0};
  if (fixedUnit !== undefined && fixedUnit > 0) {
    return {
      unit: fixedUnit,
      totalDots: Math.max(1, Math.round(total / fixedUnit)),
    };
  }
  for (const u of BINARY_UNIT_LADDER) {
    const dots = Math.round(total / u);
    if (dots <= maxDots) {
      return {unit: u, totalDots: Math.max(1, dots)};
    }
  }
  const largest = BINARY_UNIT_LADDER[BINARY_UNIT_LADDER.length - 1] ?? 1;
  return {unit: largest, totalDots: Math.max(1, Math.round(total / largest))};
}

// Largest-remainder (Hamilton) apportionment: allocates `totalDots` integer
// dots proportionally to `weights` so counts sum strictly to `totalDots`.
function apportionDots(
  weights: readonly number[],
  totalDots: number,
): number[] {
  const n = weights.length;
  if (n === 0 || totalDots <= 0) return weights.map(() => 0);
  const sum = weights.reduce((s, w) => s + Math.max(0, w), 0);
  if (sum <= 0) return weights.map(() => 0);

  const floors: number[] = [];
  const remainders: {readonly idx: number; readonly rem: number}[] = [];
  let allocated = 0;
  for (let i = 0; i < n; i++) {
    const exact = (Math.max(0, weights[i] ?? 0) / sum) * totalDots;
    const fl = Math.floor(exact);
    floors.push(fl);
    allocated += fl;
    remainders.push({idx: i, rem: exact - fl});
  }
  remainders.sort((a, b) => b.rem - a.rem);
  let left = totalDots - allocated;
  for (let i = 0; i < remainders.length && left > 0; i++) {
    const r = remainders[i];
    if (r === undefined) break;
    floors[r.idx] = (floors[r.idx] ?? 0) + 1;
    left--;
  }
  return floors;
}

function defaultFormatValue(v: number): string {
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}G`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return v.toLocaleString();
}

function formatUnitCompact(
  unit: number,
  formatValue: (v: number) => string,
): string {
  // Trim trailing ".0" / ".00" from clean units like "1.00 MiB" -> "1 MiB".
  return formatValue(unit).replace(/\.0+(\s*[A-Za-z%]+)$/, '$1');
}

function defaultTooltip(
  seg: DotMatrixSegment,
  shareOfRoot: number,
  formatValue: (v: number) => string,
): m.Children {
  return [
    m('.pf-sunburst-tooltip__name', seg.name),
    m(
      '.pf-sunburst-tooltip__value',
      `${formatValue(seg.value)} · ${(shareOfRoot * 100).toFixed(1)}%`,
    ),
  ];
}

export class DotMatrixSvg implements m.ClassComponent<DotMatrixSvgAttrs> {
  private hoveredId?: string;
  private zoomPath: string[] = [];

  view({attrs}: m.CVnode<DotMatrixSvgAttrs>): m.Children {
    const {
      data,
      formatValue = defaultFormatValue,
      columns = DEFAULT_COLS,
      unitSize,
      maxDots = DEFAULT_MAX_DOTS,
      tileSize = DEFAULT_TILE_SIZE,
      tileGap = DEFAULT_TILE_GAP,
      onSegmentClick,
      zoomable = true,
      showLegend = true,
      className,
    } = attrs;

    const dotStep = tileSize + tileGap;
    const tileRx = Math.max(1, Number((tileSize * 0.25).toFixed(2)));

    const trail = resolveTrail(data, this.zoomPath);
    if (trail.length - 1 !== this.zoomPath.length) {
      this.zoomPath = this.zoomPath.slice(0, trail.length - 1);
    }
    const focus = trail[trail.length - 1] ?? data;
    const isZoomed = trail.length > 1;
    const rootTotal = Math.max(0, data.value);
    const focusTotal = Math.max(0, focus.value);

    const {unit, totalDots} = pickUnitAndDots(focusTotal, maxDots, unitSize);

    // Build depth-1 groups and depth-2 sub-groups, apportioning dots strictly
    // so every parent's dots equal the sum of its sub-children's dots.
    const parentItems = uniqueKeys(focus.children);
    const parentDotCounts = apportionDots(
      parentItems.map((p) => p.seg.value),
      totalDots,
    );

    const parentNodes: ResolvedNode[] = [];
    const childrenByParentId = new Map<string, ResolvedNode[]>();
    const nodeById = new Map<string, ResolvedNode>();
    const dots: PlacedDot[] = [];

    const pushDots = (
      count: number,
      node: ResolvedNode,
      parentNode: ResolvedNode,
    ) => {
      for (let k = 0; k < count; k++) {
        const index = dots.length;
        dots.push({
          index,
          col: index % columns,
          row: Math.floor(index / columns),
          color: node.seg.cssColor,
          node,
          parentNode,
        });
      }
    };

    for (let i = 0; i < parentItems.length; i++) {
      const pItem = parentItems[i];
      if (pItem === undefined) continue;
      const pDots = parentDotCounts[i] ?? 0;
      const pId = `d1/${pItem.key}`;
      const pSubItems = uniqueKeys(pItem.seg.children);
      const parentNode: ResolvedNode = {
        id: pId,
        seg: pItem.seg,
        depth: 1,
        shareOfFocus: focusTotal > 0 ? pItem.seg.value / focusTotal : 0,
        shareOfRoot: rootTotal > 0 ? pItem.seg.value / rootTotal : 0,
        pathKeys: [pItem.key],
        dotCount: pDots,
        hasChildren: pSubItems.length > 0,
      };
      parentNodes.push(parentNode);
      nodeById.set(pId, parentNode);

      if (pSubItems.length > 0) {
        const subDotCounts = apportionDots(
          pSubItems.map((c) => c.seg.value),
          pDots,
        );
        const childList: ResolvedNode[] = [];
        for (let j = 0; j < pSubItems.length; j++) {
          const cItem = pSubItems[j];
          if (cItem === undefined) continue;
          const cDots = subDotCounts[j] ?? 0;
          const cId = `${pId}/${cItem.key}`;
          const childNode: ResolvedNode = {
            id: cId,
            parentId: pId,
            seg: cItem.seg,
            depth: 2,
            shareOfFocus: focusTotal > 0 ? cItem.seg.value / focusTotal : 0,
            shareOfRoot: rootTotal > 0 ? cItem.seg.value / rootTotal : 0,
            pathKeys: [pItem.key, cItem.key],
            dotCount: cDots,
            hasChildren: cItem.seg.children.some((g) => g.value > 0),
          };
          childList.push(childNode);
          nodeById.set(cId, childNode);
          pushDots(cDots, childNode, parentNode);
        }
        childrenByParentId.set(pId, childList);
      } else {
        pushDots(pDots, parentNode, parentNode);
      }
    }

    const numRows = Math.max(1, Math.ceil(dots.length / columns));
    const svgW = GRID_PAD_X * 2 + (columns - 1) * dotStep + tileSize;
    const svgH = GRID_PAD_Y * 2 + (numRows - 1) * dotStep + tileSize;

    const hoveredNode =
      this.hoveredId !== undefined ? nodeById.get(this.hoveredId) : undefined;

    const activateNode = (node: ResolvedNode) => {
      if (zoomable && node.hasChildren) {
        this.zoomPath = [
          ...this.zoomPath.slice(0, trail.length - 1),
          ...node.pathKeys,
        ];
        this.hoveredId = undefined;
      } else if (!node.hasChildren && node.seg.actions?.[0] !== undefined) {
        node.seg.actions[0].onclick();
      }
      onSegmentClick?.(node.seg);
    };

    const stepOut = () => {
      if (!isZoomed) return;
      this.zoomPath = this.zoomPath.slice(0, trail.length - 2);
      this.hoveredId = undefined;
    };

    // Contextual navigation actions for the focused zoomed subtree (falling
    // back to the nearest zoomed ancestor that defines actions).
    let focusActions: readonly DotMatrixSegmentAction[] = [];
    for (let i = trail.length - 1; i >= 1; i--) {
      const candidate = trail[i]?.actions;
      if (candidate !== undefined && candidate.length > 0) {
        focusActions = candidate;
        break;
      }
    }

    const dotAtPointer = (e: MouseEvent): PlacedDot | undefined => {
      const svg = e.currentTarget as SVGSVGElement;
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return undefined;
      const sx = ((e.clientX - rect.left) / rect.width) * svgW;
      const sy = ((e.clientY - rect.top) / rect.height) * svgH;
      const col = Math.floor((sx - GRID_PAD_X + tileGap / 2) / dotStep);
      const row = Math.floor((sy - GRID_PAD_Y + tileGap / 2) / dotStep);
      if (col < 0 || col >= columns || row < 0 || row >= numRows) {
        return undefined;
      }
      return dots[row * columns + col];
    };

    const unitLabel = formatUnitCompact(unit, formatValue);
    const rowLabel = formatUnitCompact(unit * columns, formatValue);
    const focusSharePct =
      rootTotal > 0 ? ((focusTotal / rootTotal) * 100).toFixed(1) : '100.0';

    const hoveredDotIsClickable =
      hoveredNode !== undefined &&
      ((zoomable && hoveredNode.hasChildren) ||
        (!hoveredNode.hasChildren &&
          hoveredNode.seg.actions?.[0] !== undefined));

    return m('.pf-dot-matrix', {className}, [
      // Zoom breadcrumb trail (shown when zoomed into a subtree)
      isZoomed &&
        m('.pf-dot-matrix__crumbs', [
          trail.map((node, idx) => {
            const isLast = idx === trail.length - 1;
            return m(
              'span.pf-dot-matrix__crumb-item',
              {key: `${idx}-${node.key ?? node.name}`},
              [
                idx > 0 &&
                  m(Icon, {
                    icon: 'chevron_right',
                    className: 'pf-dot-matrix__crumb-sep',
                  }),
                m(
                  'button.pf-dot-matrix__crumb',
                  {
                    type: 'button',
                    disabled: isLast,
                    className: classNames(
                      isLast && 'pf-dot-matrix__crumb--current',
                    ),
                    onclick: () => {
                      this.zoomPath = this.zoomPath.slice(0, idx);
                      this.hoveredId = undefined;
                    },
                  },
                  node.name,
                ),
              ],
            );
          }),
          m('.pf-dot-matrix__crumb-tail', [
            focusActions.map((act, i) =>
              m(
                'button.pf-dot-matrix__crumb-action',
                {
                  key: `${act.label}-${i}`,
                  type: 'button',
                  title: act.label,
                  onclick: act.onclick,
                },
                [
                  m(Icon, {icon: act.icon ?? 'open_in_new'}),
                  m('span', act.label),
                ],
              ),
            ),
            m(
              'button.pf-dot-matrix__crumb-reset',
              {
                type: 'button',
                onclick: () => {
                  this.zoomPath = [];
                  this.hoveredId = undefined;
                },
              },
              'Reset zoom',
            ),
          ]),
        ]),

      m('.pf-dot-matrix__layout', [
        // Left: Unit Dot-Matrix Block Card
        m('.pf-dot-matrix__card', [
          m('.pf-dot-matrix__card-header', [
            m('.pf-dot-matrix__focus-meta', [
              isZoomed &&
                m(
                  'button.pf-dot-matrix__back-btn',
                  {
                    type: 'button',
                    title: 'Zoom out one level',
                    onclick: stepOut,
                  },
                  m(Icon, {icon: 'arrow_back'}),
                ),
              m('span.pf-dot-matrix__focus-name', focus.name),
              m('span.pf-dot-matrix__focus-val', formatValue(focusTotal)),
              isZoomed &&
                m('span.pf-dot-matrix__focus-pct', `${focusSharePct}%`),
            ]),
            dots.length > 0 &&
              m(
                '.pf-dot-matrix__unit-badge',
                {
                  title: `Each dot represents ${unitLabel} (${columns} dots = ${rowLabel} per row)`,
                },
                [
                  m('span.pf-dot-matrix__unit-dot'),
                  m('span', `= ${unitLabel}`),
                  m('span.pf-dot-matrix__unit-sep', '·'),
                  m('span.pf-dot-matrix__unit-row', `1 row = ${rowLabel}`),
                ],
              ),
          ]),

          m('.pf-dot-matrix__grid-wrap', [
            m(
              'svg.pf-dot-matrix__svg',
              {
                width: svgW,
                height: svgH,
                viewBox: `0 0 ${svgW} ${svgH}`,
                className: classNames(
                  hoveredDotIsClickable && 'pf-dot-matrix__svg--clickable',
                ),
                onmousemove: (e: MouseEvent) => {
                  const hit = dotAtPointer(e);
                  this.hoveredId = hit?.node.id;
                },
                onmouseleave: () => {
                  this.hoveredId = undefined;
                },
                onclick: (e: MouseEvent) => {
                  const hit = dotAtPointer(e);
                  if (hit === undefined) return;
                  activateNode(hit.node);
                },
              },
              dots.map((dot) => {
                const x = GRID_PAD_X + dot.col * dotStep;
                const y = GRID_PAD_Y + dot.row * dotStep;
                let stateClass: string | undefined;
                if (hoveredNode !== undefined) {
                  if (hoveredNode.depth === 1) {
                    stateClass =
                      dot.parentNode.id === hoveredNode.id
                        ? 'pf-dot-matrix__dot--active'
                        : 'pf-dot-matrix__dot--dimmed';
                  } else {
                    if (dot.node.id === hoveredNode.id) {
                      stateClass = 'pf-dot-matrix__dot--active';
                    } else if (dot.parentNode.id === hoveredNode.parentId) {
                      stateClass = 'pf-dot-matrix__dot--sibling';
                    } else {
                      stateClass = 'pf-dot-matrix__dot--dimmed';
                    }
                  }
                }
                return m('rect.pf-dot-matrix__dot', {
                  key: dot.index,
                  x,
                  y,
                  width: tileSize,
                  height: tileSize,
                  rx: tileRx,
                  ry: tileRx,
                  fill: dot.color,
                  class: stateClass,
                });
              }),
            ),
          ]),

          // Compact live readout footer inside the dot card
          m(
            '.pf-dot-matrix__card-footer',
            hoveredNode !== undefined
              ? [
                  m('span.pf-dot-matrix__swatch', {
                    style: {background: hoveredNode.seg.cssColor},
                  }),
                  m('span.pf-dot-matrix__footer-name', hoveredNode.seg.name),
                  m(
                    'span.pf-dot-matrix__footer-val',
                    `${formatValue(hoveredNode.seg.value)} (${(hoveredNode.shareOfRoot * 100).toFixed(1)}%)`,
                  ),
                  m(
                    'span.pf-dot-matrix__footer-dots',
                    hoveredNode.dotCount > 0
                      ? `${hoveredNode.dotCount} ${hoveredNode.dotCount === 1 ? 'dot' : 'dots'}`
                      : `< 1 dot`,
                  ),
                ]
              : [
                  m(
                    'span.pf-dot-matrix__footer-hint',
                    `${dots.length.toLocaleString()} dots · hover to highlight · click to drill down`,
                  ),
                ],
          ),
        ]),

        // Right: Synchronized Breakdown Legend
        showLegend &&
          parentNodes.length > 0 &&
          m('.pf-dot-matrix__legend', [
            parentNodes.map((pNode) => {
              const subs = childrenByParentId.get(pNode.id) ?? [];
              const parentHovered =
                hoveredNode !== undefined &&
                (hoveredNode.id === pNode.id ||
                  hoveredNode.parentId === pNode.id);
              const canZoomParent = zoomable && pNode.hasChildren;
              const parentAction = pNode.seg.actions?.[0];

              return m('.pf-dot-matrix__legend-group', {key: pNode.id}, [
                m(
                  '.pf-dot-matrix__legend-item',
                  {
                    onmouseenter: () => {
                      this.hoveredId = pNode.id;
                    },
                    onmouseleave: () => {
                      if (this.hoveredId === pNode.id) {
                        this.hoveredId = undefined;
                      }
                    },
                  },
                  [
                    m(
                      'button.pf-dot-matrix__legend-row.pf-dot-matrix__legend-row--parent',
                      {
                        type: 'button',
                        className: classNames(
                          parentHovered && 'pf-dot-matrix__legend-row--active',
                          (canZoomParent || parentAction !== undefined) &&
                            'pf-dot-matrix__legend-row--zoomable',
                        ),
                        onclick: () => activateNode(pNode),
                      },
                      [
                        m('span.pf-dot-matrix__swatch', {
                          style: {background: pNode.seg.cssColor},
                        }),
                        m('span.pf-dot-matrix__legend-name', pNode.seg.name),
                        m(
                          'span.pf-dot-matrix__legend-bar',
                          m('span.pf-dot-matrix__legend-bar-fill', {
                            style: {
                              width: `${Math.min(100, Math.max(2, pNode.shareOfFocus * 100)).toFixed(1)}%`,
                              background: pNode.seg.cssColor,
                            },
                          }),
                        ),
                        m(
                          'span.pf-dot-matrix__legend-val',
                          formatValue(pNode.seg.value),
                        ),
                        pNode.seg.delta !== undefined &&
                          m(
                            'span.pf-dot-matrix__legend-delta',
                            pNode.seg.delta,
                          ),
                        m(
                          'span.pf-dot-matrix__legend-pct',
                          `${(pNode.shareOfRoot * 100).toFixed(1)}%`,
                        ),
                        canZoomParent &&
                          m(Icon, {
                            icon: 'chevron_right',
                            className: 'pf-dot-matrix__legend-chevron',
                          }),
                      ],
                    ),
                    parentAction !== undefined &&
                      m(
                        'button.pf-dot-matrix__legend-action',
                        {
                          type: 'button',
                          title: parentAction.label,
                          onclick: () => parentAction.onclick(),
                        },
                        m(Icon, {icon: parentAction.icon ?? 'open_in_new'}),
                      ),
                  ],
                ),
                subs.length > 0 &&
                  m(
                    '.pf-dot-matrix__legend-children',
                    subs.map((cNode) => {
                      const subHovered =
                        hoveredNode !== undefined &&
                        hoveredNode.id === cNode.id;
                      const canZoomSub = zoomable && cNode.hasChildren;
                      const subAction = cNode.seg.actions?.[0];
                      return m(
                        '.pf-dot-matrix__legend-item',
                        {
                          key: cNode.id,
                          onmouseenter: () => {
                            this.hoveredId = cNode.id;
                          },
                          onmouseleave: () => {
                            if (this.hoveredId === cNode.id) {
                              this.hoveredId = undefined;
                            }
                          },
                        },
                        [
                          m(
                            'button.pf-dot-matrix__legend-row.pf-dot-matrix__legend-row--child',
                            {
                              type: 'button',
                              className: classNames(
                                subHovered &&
                                  'pf-dot-matrix__legend-row--active',
                                (canZoomSub || subAction !== undefined) &&
                                  'pf-dot-matrix__legend-row--zoomable',
                              ),
                              onclick: () => activateNode(cNode),
                            },
                            [
                              m(
                                'span.pf-dot-matrix__swatch.pf-dot-matrix__swatch--sm',
                                {
                                  style: {background: cNode.seg.cssColor},
                                },
                              ),
                              m(
                                'span.pf-dot-matrix__legend-name',
                                cNode.seg.name,
                              ),
                              m(
                                'span.pf-dot-matrix__legend-val',
                                formatValue(cNode.seg.value),
                              ),
                              cNode.seg.delta !== undefined &&
                                m(
                                  'span.pf-dot-matrix__legend-delta',
                                  cNode.seg.delta,
                                ),
                              m(
                                'span.pf-dot-matrix__legend-pct',
                                `${(cNode.shareOfRoot * 100).toFixed(1)}%`,
                              ),
                              canZoomSub &&
                                m(Icon, {
                                  icon: 'chevron_right',
                                  className: 'pf-dot-matrix__legend-chevron',
                                }),
                            ],
                          ),
                          subAction !== undefined &&
                            m(
                              'button.pf-dot-matrix__legend-action',
                              {
                                type: 'button',
                                title: subAction.label,
                                onclick: () => subAction.onclick(),
                              },
                              m(Icon, {icon: subAction.icon ?? 'open_in_new'}),
                            ),
                        ],
                      );
                    }),
                  ),
              ]);
            }),
          ]),
      ]),

      // Cursor-following rich tooltip
      hoveredNode !== undefined &&
        m(
          CursorTooltip,
          {
            position: PopupPosition.BottomStart,
            offset: TOOLTIP_OFFSET_PX,
            skidOffset: TOOLTIP_OFFSET_PX,
          },
          m('.pf-sunburst-tooltip', [
            hoveredNode.seg.tooltip ??
              defaultTooltip(
                hoveredNode.seg,
                hoveredNode.shareOfRoot,
                formatValue,
              ),
            m(
              '.pf-sunburst-tooltip__meta',
              hoveredNode.dotCount > 0
                ? `${hoveredNode.dotCount.toLocaleString()} ${hoveredNode.dotCount === 1 ? 'dot' : 'dots'} × ${unitLabel}`
                : `< 1 dot (${unitLabel}/dot)`,
            ),
            hoveredNode.hasChildren && zoomable
              ? m('.pf-sunburst-tooltip__hint', 'Click to drill down further')
              : !hoveredNode.hasChildren &&
                hoveredNode.seg.actions?.[0] !== undefined &&
                m(
                  '.pf-sunburst-tooltip__hint',
                  `Click to open: ${hoveredNode.seg.actions[0].label} ↗`,
                ),
          ]),
        ),
    ]);
  }
}
