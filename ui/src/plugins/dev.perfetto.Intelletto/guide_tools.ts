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
import type {HdeNavView} from '../dev.perfetto.Memscope/views/landing_page/workspace_controller';
import type {ToolRegistry} from './tools';
import type {GuideStepAction, UiGuideController} from './ui_guide';

const GUIDE_ACTION_SCHEMA = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('memory_set_process'),
    upid: z.number().int().optional(),
    name: z.string().optional(),
  }),
  z.object({
    type: z.literal('memory_set_timeline'),
    mode: z.enum(['latest', 'point', 'range', 'full_trace']),
    sec: z.number().optional(),
    base_sec: z.number().optional(),
    sel_sec: z.number().optional(),
  }),
  z.object({
    type: z.literal('memory_navigate'),
    page: z.enum([
      'overview',
      'smaps',
      'java-overview',
      'java-bitmaps',
      'java-hde',
      'native-overview',
      'native-flamegraph',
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
      .optional(),
    dashboard_id: z.string().optional(),
  }),
  z.object({
    type: z.literal('navigate_route'),
    route: z.string(),
  }),
  z.object({
    type: z.literal('click_target'),
  }),
]);

/**
 * Register Intelletto UI-guidance tools (ui_list_landmarks, ui_highlight,
 * ui_start_walkthrough, ui_clear_guide) backed by UiGuideController.
 */
export function registerGuideTools(
  tools: ToolRegistry,
  trace: Trace,
  guide: UiGuideController,
): void {
  const mem = trace.plugins.getPlugin(MemscopePlugin);
  const ws = mem.getWorkspaceController();

  const executeStepAction = async (
    action: GuideStepAction,
    targetId?: string,
  ): Promise<void> => {
    switch (action.type) {
      case 'memory_set_process':
        await ws.setProcess({upid: action.upid, name: action.name});
        return;
      case 'memory_set_timeline': {
        const start = trace.traceInfo.start;
        const toTime = (sec?: number) =>
          sec !== undefined
            ? Time.fromRaw(start + BigInt(Math.round(sec * 1e9)))
            : undefined;
        await ws.setTimelineSelection({
          mode: action.mode,
          selTs:
            action.mode === 'point'
              ? toTime(action.sec ?? action.sel_sec)
              : toTime(action.sel_sec),
          baseTs: toTime(action.base_sec),
        });
        return;
      }
      case 'memory_navigate':
        await ws.ensureProcs();
        ws.navigateTo(action.page, {
          hdeView: action.hde_view as HdeNavView | undefined,
          dashboardId: action.dashboard_id,
        });
        return;
      case 'navigate_route':
        trace.navigate(
          action.route.startsWith('#!') ? action.route : `#!${action.route}`,
        );
        return;
      case 'click_target':
        if (targetId !== undefined) {
          const el = document.querySelector(
            `[data-guide-id="${targetId.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`,
          );
          if (el instanceof HTMLElement) {
            el.click();
          }
        }
        return;
    }
  };

  tools.registerTool({
    name: 'ui_list_landmarks',
    description:
      'List all highlightable UI landmarks currently mounted on screen ' +
      '(their stable target_id, human label, and visibility). Call this ' +
      'before ui_highlight or ui_start_walkthrough so you point to exact, ' +
      'live controls.',
    shape: {},
    callback: async () => JSON.stringify(guide.listLandmarks()),
  });

  tools.registerTool({
    name: 'ui_highlight',
    description:
      'Spotlight a specific UI control with a pulsing ring and a floating ' +
      'explanation card to show the user where to click, drag, or look. ' +
      'Use this when teaching the user how to do something themselves or ' +
      'calling attention to a control/visualization on screen. Call ' +
      'ui_list_landmarks first if unsure of the exact target_id.',
    mutating: true,
    shape: {
      target_id: z
        .string()
        .describe(
          'Landmark id from ui_list_landmarks (e.g. "memory.timeline", ' +
            '"memory.process-picker", "memory.nav.java-hde.flamegraph").',
        ),
      title: z
        .string()
        .optional()
        .describe('Short headline for the callout card.'),
      message: z
        .string()
        .describe(
          'Clear 1-2 sentence explanation telling the user what to do or look at.',
        ),
      dismiss_on_click: z
        .boolean()
        .optional()
        .describe(
          'Auto-dismiss once the user clicks the highlighted control (default true).',
        ),
    },
    callback: async ({target_id, title, message, dismiss_on_click}) => {
      const visible = guide.highlight({
        targetId: target_id,
        title,
        message,
        dismissOnClick: dismiss_on_click,
      });
      if (!visible) {
        return (
          `Spotlight opened for "${target_id}", though that control is not ` +
          'currently visible on screen (shown as a floating banner instead). ' +
          'Navigate to its page first or check ui_list_landmarks.'
        );
      }
      return `Highlighted "${target_id}" on screen.`;
    },
  });

  tools.registerTool({
    name: 'ui_start_walkthrough',
    description:
      'Launch an interactive step-by-step guided walkthrough in the UI that ' +
      'spotlights each control in sequence and teaches the user how to ' +
      'perform a workflow themselves — OR lets them click "Do step" / ' +
      '"Play demo" to watch Intelletto drive each step at human pace. ' +
      'Use this whenever the user asks "show me how to...", "walk me through...", ' +
      'or wants to follow along as you investigate.',
    mutating: true,
    shape: {
      title: z.string().describe('Short name of the walkthrough.'),
      auto_play: z
        .boolean()
        .optional()
        .describe(
          'If true, automatically plays through each step with a highlight ' +
            'pause and executes each action so the user can watch live.',
        ),
      steps: z
        .array(
          z.object({
            target_id: z
              .string()
              .optional()
              .describe('Landmark id to spotlight for this step.'),
            title: z.string().describe('Short imperative step title.'),
            message: z
              .string()
              .describe(
                'Explanation of what this step does and what to notice.',
              ),
            action: GUIDE_ACTION_SCHEMA.optional().describe(
              'Optional UI action executed when the user clicks "Do step" or during "Play demo".',
            ),
            advance_on_click: z
              .boolean()
              .optional()
              .describe(
                'Auto-advance when the user clicks the highlighted control (default true).',
              ),
          }),
        )
        .min(1),
    },
    callback: async ({title, auto_play, steps}) => {
      guide.startWalkthrough({
        title,
        autoPlay: auto_play,
        steps: steps.map((s) => ({
          targetId: s.target_id,
          title: s.title,
          message: s.message,
          action: s.action,
          advanceOnClick: s.advance_on_click,
        })),
        executeAction: executeStepAction,
      });
      return (
        `Started interactive walkthrough "${title}" (${steps.length} steps` +
        (auto_play ? ', auto-playing demo' : ', interactive guide mode') +
        ').'
      );
    },
  });

  tools.registerTool({
    name: 'ui_clear_guide',
    description: 'Dismiss any active UI spotlight or walkthrough overlay.',
    mutating: true,
    shape: {},
    callback: async () => {
      guide.clear();
      return 'Cleared UI guide overlay.';
    },
  });
}
