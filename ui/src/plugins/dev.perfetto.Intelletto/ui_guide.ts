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

// Interactive UI guide & spotlight overlay for Intelletto. Lets the assistant
// highlight controls with a non-blocking spotlight ring, flash elements it
// mutates, and lead interactive step-by-step walkthroughs ("Guide me" or
// "Play demo").

import m from 'mithril';
import {classNames} from '../../base/classnames';
import {Button, ButtonVariant} from '../../widgets/button';
import {Intent} from '../../widgets/common';
import {Icon} from '../../widgets/icon';
import './ui_guide.scss';

export interface UiGuideLandmark {
  readonly id: string;
  readonly label: string;
  readonly visible: boolean;
}

export type GuideStepAction =
  | {
      readonly type: 'memory_set_process';
      readonly upid?: number;
      readonly name?: string;
    }
  | {
      readonly type: 'memory_set_timeline';
      readonly mode: 'latest' | 'point' | 'range' | 'full_trace';
      readonly sec?: number;
      readonly base_sec?: number;
      readonly sel_sec?: number;
    }
  | {
      readonly type: 'memory_navigate';
      readonly page:
        | 'overview'
        | 'smaps'
        | 'java-overview'
        | 'java-bitmaps'
        | 'java-hde'
        | 'native-overview'
        | 'native-flamegraph'
        | 'custom';
      readonly hde_view?:
        | 'flamegraph'
        | 'classes'
        | 'objects'
        | 'dominators'
        | 'strings'
        | 'arrays'
        | 'bitmaps'
        | 'callstack'
        | 'overview';
      readonly dashboard_id?: string;
    }
  | {readonly type: 'navigate_route'; readonly route: string}
  | {readonly type: 'click_target'};

export interface WalkthroughStep {
  readonly targetId?: string;
  readonly title: string;
  readonly message: string;
  readonly action?: GuideStepAction;
  readonly advanceOnClick?: boolean;
}

interface ActiveHighlight {
  readonly kind: 'highlight';
  readonly targetId: string;
  readonly title: string;
  readonly message: string;
  readonly dismissOnClick: boolean;
}

interface ActiveWalkthrough {
  readonly kind: 'walkthrough';
  readonly title: string;
  readonly steps: ReadonlyArray<WalkthroughStep>;
  readonly index: number;
  readonly playing: boolean;
  readonly busy: boolean;
  readonly executeAction: (
    action: GuideStepAction,
    targetId?: string,
  ) => Promise<void>;
}

interface ActiveFlash {
  readonly targetId: string;
  readonly caption?: string;
  readonly key: number;
}

interface RectBox {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

function escapeAttrValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function queryLandmarkElement(targetId: string): HTMLElement | undefined {
  const el = document.querySelector(
    `[data-guide-id="${escapeAttrValue(targetId)}"]`,
  );
  if (el instanceof HTMLElement) return el;
  return undefined;
}

function measureRect(el: HTMLElement | undefined): RectBox | undefined {
  if (el === undefined || !el.isConnected) return undefined;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return undefined;
  return {top: r.top, left: r.left, width: r.width, height: r.height};
}

function computeCardPosition(
  rect: RectBox | undefined,
  cardW = 330,
  cardH = 175,
): {
  readonly top?: number;
  readonly left?: number;
  readonly centered?: boolean;
} {
  if (rect === undefined) {
    return {centered: true};
  }
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 14;
  const gap = 12;

  const clampX = (x: number) =>
    Math.max(margin, Math.min(vw - cardW - margin, x));
  const clampY = (y: number) =>
    Math.max(margin, Math.min(vh - cardH - margin, y));

  // Prefer below, then above, then right, then left.
  if (rect.top + rect.height + gap + cardH + margin <= vh) {
    return {
      top: rect.top + rect.height + gap,
      left: clampX(rect.left + rect.width / 2 - cardW / 2),
    };
  }
  if (rect.top - gap - cardH >= margin) {
    return {
      top: rect.top - gap - cardH,
      left: clampX(rect.left + rect.width / 2 - cardW / 2),
    };
  }
  if (rect.left + rect.width + gap + cardW + margin <= vw) {
    return {
      top: clampY(rect.top + rect.height / 2 - cardH / 2),
      left: rect.left + rect.width + gap,
    };
  }
  if (rect.left - gap - cardW >= margin) {
    return {
      top: clampY(rect.top + rect.height / 2 - cardH / 2),
      left: rect.left - gap - cardW,
    };
  }
  return {centered: true};
}

export class UiGuideController {
  private container?: HTMLElement;
  private active?: ActiveHighlight | ActiveWalkthrough;
  private flashState?: ActiveFlash;
  private flashCounter = 0;
  private rippleKey = 0;
  private rippleActive = false;

  private activeRect?: RectBox;
  private flashRect?: RectBox;
  private lastScrolledTarget?: string;

  private rafId?: number;
  private dismissTimer?: ReturnType<typeof setTimeout>;
  private flashTimer?: ReturnType<typeof setTimeout>;
  private playTimer?: ReturnType<typeof setTimeout>;
  private rippleTimer?: ReturnType<typeof setTimeout>;

  private readonly onDocClick = (e: MouseEvent) => this.handleDocumentClick(e);
  private readonly onDocKeyDown = (e: KeyboardEvent) => this.handleKeyDown(e);

  mount(): void {
    if (typeof document === 'undefined') return;
    const host =
      document.querySelector('.pf-overlay-container') ??
      document.querySelector('.pf-theme-provider') ??
      document.body;
    if (this.container !== undefined && this.container.isConnected) {
      if (this.container.parentElement !== host) {
        host.appendChild(this.container);
      }
      return;
    }
    if (this.container !== undefined) {
      m.mount(this.container, null);
      this.container = undefined;
    }
    const div = document.createElement('div');
    div.className = 'pf-intelletto-guide-root';
    host.appendChild(div);
    this.container = div;
    document.addEventListener('click', this.onDocClick, true);
    document.addEventListener('keydown', this.onDocKeyDown);
    m.mount(div, {
      view: () => this.render(),
    });
  }

  dispose(): void {
    this.clearTimers();
    this.stopTracking();
    this.active = undefined;
    this.flashState = undefined;
    if (typeof document !== 'undefined') {
      document.removeEventListener('click', this.onDocClick, true);
      document.removeEventListener('keydown', this.onDocKeyDown);
    }
    if (this.container !== undefined) {
      m.mount(this.container, null);
      this.container.remove();
      this.container = undefined;
    }
  }

  listLandmarks(): UiGuideLandmark[] {
    if (typeof document === 'undefined') return [];
    const out: UiGuideLandmark[] = [];
    const seen = new Set<string>();
    const nodes = document.querySelectorAll('[data-guide-id]');
    nodes.forEach((node) => {
      if (!(node instanceof HTMLElement)) return;
      const id = node.dataset.guideId;
      if (!id || seen.has(id)) return;
      seen.add(id);
      const rect = measureRect(node);
      const label =
        node.dataset.guideLabel ||
        node.getAttribute('aria-label') ||
        node.getAttribute('title') ||
        node.textContent?.trim().slice(0, 60) ||
        id;
      out.push({id, label, visible: rect !== undefined});
    });
    return out;
  }

  highlight(opts: {
    readonly targetId: string;
    readonly title?: string;
    readonly message: string;
    readonly autoDismissMs?: number;
    readonly dismissOnClick?: boolean;
  }): boolean {
    this.mount();
    this.clearTimers();
    this.active = {
      kind: 'highlight',
      targetId: opts.targetId,
      title: opts.title ?? 'Intelletto Guide',
      message: opts.message,
      dismissOnClick: opts.dismissOnClick ?? true,
    };
    this.lastScrolledTarget = undefined;
    this.scrollTargetIntoView(opts.targetId);
    this.syncRects();
    this.startTracking();

    if (opts.autoDismissMs !== undefined && opts.autoDismissMs > 0) {
      this.dismissTimer = setTimeout(() => {
        if (this.active?.kind === 'highlight') {
          this.clear();
        }
      }, opts.autoDismissMs);
    }
    this.redrawOverlay();
    return this.activeRect !== undefined;
  }

  // Passive visual pulse whenever Intelletto mutates a UI control.
  flash(targetId: string, caption?: string, durationMs = 2000): void {
    this.mount();
    if (this.flashTimer !== undefined) {
      clearTimeout(this.flashTimer);
      this.flashTimer = undefined;
    }
    this.flashCounter++;
    this.flashState = {targetId, caption, key: this.flashCounter};
    this.syncRects();
    this.startTracking();
    this.flashTimer = setTimeout(() => {
      this.flashState = undefined;
      this.flashRect = undefined;
      this.maybeStopTracking();
      this.redrawOverlay();
    }, durationMs);
    this.redrawOverlay();
  }

  startWalkthrough(opts: {
    readonly title: string;
    readonly steps: ReadonlyArray<WalkthroughStep>;
    readonly autoPlay?: boolean;
    readonly executeAction: (
      action: GuideStepAction,
      targetId?: string,
    ) => Promise<void>;
  }): void {
    if (opts.steps.length === 0) return;
    this.mount();
    this.clearTimers();
    this.active = {
      kind: 'walkthrough',
      title: opts.title,
      steps: opts.steps,
      index: 0,
      playing: opts.autoPlay === true,
      busy: false,
      executeAction: opts.executeAction,
    };
    this.lastScrolledTarget = undefined;
    const firstTarget = opts.steps[0]?.targetId;
    if (firstTarget !== undefined) {
      this.scrollTargetIntoView(firstTarget);
    }
    this.syncRects();
    this.startTracking();
    if (opts.autoPlay === true) {
      this.scheduleAutoPlayStep();
    }
    this.redrawOverlay();
  }

  clear(): void {
    this.clearTimers();
    this.active = undefined;
    this.activeRect = undefined;
    this.lastScrolledTarget = undefined;
    this.maybeStopTracking();
    this.redrawOverlay();
  }

  private clearTimers(): void {
    if (this.dismissTimer !== undefined) {
      clearTimeout(this.dismissTimer);
      this.dismissTimer = undefined;
    }
    if (this.playTimer !== undefined) {
      clearTimeout(this.playTimer);
      this.playTimer = undefined;
    }
    if (this.rippleTimer !== undefined) {
      clearTimeout(this.rippleTimer);
      this.rippleTimer = undefined;
    }
  }

  private triggerRipple(): void {
    this.rippleKey++;
    this.rippleActive = true;
    if (this.rippleTimer !== undefined) {
      clearTimeout(this.rippleTimer);
    }
    this.rippleTimer = setTimeout(() => {
      this.rippleActive = false;
      this.redrawOverlay();
    }, 550);
    this.redrawOverlay();
  }

  private scrollTargetIntoView(targetId: string): void {
    if (this.lastScrolledTarget === targetId) return;
    const el = queryLandmarkElement(targetId);
    if (el === undefined) return;
    this.lastScrolledTarget = targetId;
    const r = el.getBoundingClientRect();
    const outOfView =
      r.top < 0 ||
      r.left < 0 ||
      r.bottom > window.innerHeight ||
      r.right > window.innerWidth;
    if (outOfView) {
      el.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
        behavior: 'smooth',
      });
    }
  }

  private currentTargetId(): string | undefined {
    if (this.active === undefined) return undefined;
    if (this.active.kind === 'highlight') return this.active.targetId;
    return this.active.steps[this.active.index]?.targetId;
  }

  private syncRects(): boolean {
    const targetId = this.currentTargetId();
    const nextActive =
      targetId !== undefined
        ? measureRect(queryLandmarkElement(targetId))
        : undefined;
    const nextFlash =
      this.flashState !== undefined
        ? measureRect(queryLandmarkElement(this.flashState.targetId))
        : undefined;

    const changed =
      !rectsEqual(this.activeRect, nextActive) ||
      !rectsEqual(this.flashRect, nextFlash);
    this.activeRect = nextActive;
    this.flashRect = nextFlash;
    return changed;
  }

  private startTracking(): void {
    if (this.rafId !== undefined) return;
    const tick = () => {
      if (this.active === undefined && this.flashState === undefined) {
        this.rafId = undefined;
        return;
      }
      if (this.syncRects()) {
        this.redrawOverlay();
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopTracking(): void {
    if (this.rafId !== undefined) {
      cancelAnimationFrame(this.rafId);
      this.rafId = undefined;
    }
  }

  private maybeStopTracking(): void {
    if (this.active === undefined && this.flashState === undefined) {
      this.stopTracking();
    }
  }

  private redrawOverlay(): void {
    if (this.container !== undefined) {
      m.redraw();
    }
  }

  private goToStep(nextIndex: number): void {
    if (this.active?.kind !== 'walkthrough') return;
    if (nextIndex < 0) return;
    if (nextIndex >= this.active.steps.length) {
      this.clear();
      return;
    }
    this.active = {...this.active, index: nextIndex};
    this.lastScrolledTarget = undefined;
    const targetId = this.active.steps[nextIndex]?.targetId;
    if (targetId !== undefined) {
      this.scrollTargetIntoView(targetId);
    }
    this.syncRects();
    this.redrawOverlay();
  }

  private async runCurrentStepActionAndAdvance(): Promise<void> {
    if (this.active?.kind !== 'walkthrough' || this.active.busy) return;
    const step = this.active.steps[this.active.index];
    if (step === undefined) return;

    this.active = {...this.active, busy: true};
    this.triggerRipple();
    this.redrawOverlay();

    try {
      if (step.action !== undefined) {
        await this.active.executeAction(step.action, step.targetId);
      } else if (step.targetId !== undefined) {
        queryLandmarkElement(step.targetId)?.click();
      }
    } catch {
      // Action failed (e.g. process/data unavailable); still allow continuing.
    }

    if (this.active?.kind !== 'walkthrough') return;
    const wasPlaying = this.active.playing;
    const nextIdx = this.active.index + 1;
    this.active = {...this.active, busy: false};

    if (nextIdx >= this.active.steps.length) {
      // Keep the final step visible for a beat if playing, or clear cleanly.
      if (wasPlaying) {
        this.active = {...this.active, playing: false};
        this.redrawOverlay();
      } else {
        this.clear();
      }
      return;
    }

    // Small settle pause so the user sees the new view before spotlight glides.
    await new Promise((resolve) => setTimeout(resolve, 260));
    if (this.active?.kind !== 'walkthrough') return;
    this.goToStep(nextIdx);
    if (this.active?.kind === 'walkthrough' && this.active.playing) {
      this.scheduleAutoPlayStep();
    }
  }

  private scheduleAutoPlayStep(): void {
    if (this.playTimer !== undefined) {
      clearTimeout(this.playTimer);
      this.playTimer = undefined;
    }
    if (this.active?.kind !== 'walkthrough' || !this.active.playing) return;
    this.playTimer = setTimeout(() => {
      this.playTimer = undefined;
      void this.runCurrentStepActionAndAdvance();
    }, 1500);
  }

  private togglePlayDemo(): void {
    if (this.active?.kind !== 'walkthrough') return;
    const nextPlaying = !this.active.playing;
    this.active = {...this.active, playing: nextPlaying};
    if (nextPlaying) {
      this.scheduleAutoPlayStep();
    } else if (this.playTimer !== undefined) {
      clearTimeout(this.playTimer);
      this.playTimer = undefined;
    }
    this.redrawOverlay();
  }

  private handleDocumentClick(e: MouseEvent): void {
    if (this.active === undefined) return;
    const target = e.target;
    if (!(target instanceof Node)) return;
    // Ignore clicks inside our own guide card.
    if (this.container?.contains(target)) return;

    const targetId = this.currentTargetId();
    if (targetId === undefined) return;
    const targetEl = queryLandmarkElement(targetId);
    if (targetEl === undefined || !targetEl.contains(target)) return;

    if (this.active.kind === 'highlight') {
      if (this.active.dismissOnClick) {
        setTimeout(() => this.clear(), 180);
      }
      return;
    }

    const step = this.active.steps[this.active.index];
    if (step !== undefined && step.advanceOnClick !== false) {
      // Let the user's real click execute, then glide to the next step!
      const nextIdx = this.active.index + 1;
      setTimeout(() => {
        if (this.active?.kind === 'walkthrough') {
          this.goToStep(nextIdx);
        }
      }, 260);
    }
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (this.active === undefined) return;
    const t = e.target;
    const inInput =
      t instanceof HTMLElement &&
      (t.tagName === 'INPUT' ||
        t.tagName === 'TEXTAREA' ||
        t.isContentEditable);

    if (e.key === 'Escape') {
      this.clear();
      return;
    }
    if (inInput || this.active.kind !== 'walkthrough') return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      this.goToStep(this.active.index + 1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      this.goToStep(this.active.index - 1);
    }
  }

  private render(): m.Children {
    const nodes: m.Children[] = [];

    // 1. Passive "Intelletto touched this" flash ring + micro-caption
    if (
      this.flashState !== undefined &&
      this.flashRect !== undefined &&
      this.currentTargetId() !== this.flashState.targetId
    ) {
      const r = this.flashRect;
      const pad = 4;
      const showAbove = r.top + r.height + 36 > window.innerHeight;
      nodes.push(
        m(
          '.pf-guide-flash',
          {
            key: `flash-${this.flashState.key}`,
            style: {
              top: `${r.top - pad}px`,
              left: `${r.left - pad}px`,
              width: `${r.width + pad * 2}px`,
              height: `${r.height + pad * 2}px`,
            },
          },
          this.flashState.caption !== undefined &&
            m(
              '.pf-guide-flash__tag',
              {
                className: classNames(
                  showAbove && 'pf-guide-flash__tag--above',
                ),
              },
              [
                m(Icon, {icon: 'psychology'}),
                m('span', this.flashState.caption),
              ],
            ),
        ),
      );
    }

    // 2. Active spotlight ring + floating coachmark card
    if (this.active !== undefined) {
      const rect = this.activeRect;
      if (rect !== undefined) {
        const pad = 5;
        nodes.push(
          m(
            '.pf-guide-ring',
            {
              key: 'active-ring',
              style: {
                top: `${rect.top - pad}px`,
                left: `${rect.left - pad}px`,
                width: `${rect.width + pad * 2}px`,
                height: `${rect.height + pad * 2}px`,
              },
            },
            this.rippleActive &&
              m('.pf-guide-ring__ripple', {key: `rip-${this.rippleKey}`}),
          ),
        );
      }

      const pos = computeCardPosition(rect);
      const cardStyle = pos.centered
        ? undefined
        : {top: `${pos.top}px`, left: `${pos.left}px`};

      if (this.active.kind === 'highlight') {
        const h = this.active;
        nodes.push(
          m(
            '.pf-guide-card',
            {
              key: 'active-card',
              className: classNames(pos.centered && 'pf-guide-card--centered'),
              style: cardStyle,
            },
            [
              m('.pf-guide-card__header', [
                m('.pf-guide-card__badge', [
                  m(Icon, {icon: 'psychology'}),
                  m('span', 'Intelletto Guide'),
                ]),
                m(Button, {
                  icon: 'close',
                  title: 'Dismiss guide (Esc)',
                  variant: ButtonVariant.Minimal,
                  onclick: () => this.clear(),
                }),
              ]),
              m('.pf-guide-card__title', h.title),
              m('.pf-guide-card__msg', h.message),
              m('.pf-guide-card__footer', [
                m(Button, {
                  label: 'Got it',
                  variant: ButtonVariant.Filled,
                  intent: Intent.Primary,
                  onclick: () => this.clear(),
                }),
              ]),
            ],
          ),
        );
      } else {
        const wt = this.active;
        const step = wt.steps[wt.index];
        if (step !== undefined) {
          const isFirst = wt.index === 0;
          const isLast = wt.index === wt.steps.length - 1;
          const hasAction =
            step.action !== undefined || step.targetId !== undefined;
          nodes.push(
            m(
              '.pf-guide-card.pf-guide-card--walkthrough',
              {
                key: 'active-card',
                className: classNames(
                  pos.centered && 'pf-guide-card--centered',
                ),
                style: cardStyle,
              },
              [
                m('.pf-guide-card__header', [
                  m('.pf-guide-card__badge', [
                    m(Icon, {icon: 'psychology'}),
                    m(
                      'span',
                      `${wt.title} · ${wt.index + 1}/${wt.steps.length}`,
                    ),
                  ]),
                  m(Button, {
                    icon: 'close',
                    title: 'Close walkthrough (Esc)',
                    variant: ButtonVariant.Minimal,
                    onclick: () => this.clear(),
                  }),
                ]),
                m('.pf-guide-card__progress', [
                  m('.pf-guide-card__progress-fill', {
                    style: {
                      width: `${((wt.index + 1) / wt.steps.length) * 100}%`,
                    },
                  }),
                ]),
                m('.pf-guide-card__title', step.title),
                m('.pf-guide-card__msg', step.message),
                step.targetId !== undefined &&
                  step.advanceOnClick !== false &&
                  rect !== undefined &&
                  m(
                    '.pf-guide-card__hint',
                    'Try clicking the highlighted control yourself, or let Intelletto do it:',
                  ),
                m('.pf-guide-card__footer', [
                  m('.pf-guide-card__footer-left', [
                    m(Button, {
                      label: wt.playing ? 'Pause' : 'Play demo',
                      icon: wt.playing ? 'pause' : 'play_arrow',
                      variant: ButtonVariant.Minimal,
                      onclick: () => this.togglePlayDemo(),
                    }),
                  ]),
                  m('.pf-guide-card__footer-right', [
                    !isFirst &&
                      m(Button, {
                        label: 'Back',
                        variant: ButtonVariant.Minimal,
                        onclick: () => this.goToStep(wt.index - 1),
                      }),
                    hasAction &&
                      m(Button, {
                        label: 'Do step',
                        icon: 'auto_awesome',
                        variant: ButtonVariant.Outlined,
                        disabled: wt.busy,
                        onclick: () =>
                          void this.runCurrentStepActionAndAdvance(),
                      }),
                    m(Button, {
                      label: isLast ? 'Done' : 'Next',
                      variant: ButtonVariant.Filled,
                      intent: Intent.Primary,
                      onclick: () => this.goToStep(wt.index + 1),
                    }),
                  ]),
                ]),
              ],
            ),
          );
        }
      }
    }

    return nodes;
  }
}

function rectsEqual(a: RectBox | undefined, b: RectBox | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return (
    Math.abs(a.top - b.top) < 0.5 &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  );
}
