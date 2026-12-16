import { expect, type Locator, type Page } from '@playwright/test';

/** Allowed control-edge drift, in CSS pixels. */
export const ALIGNMENT_TOLERANCE = 2;

/** Viewport-relative geometry for one control, in CSS pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

export interface AlignedRowOptions {
  tolerance?: number;
  label?: string;
}

export interface AuditOptions {
  tolerance?: number;
  /** Include toggle/pill chips (segmented buttons, aria-pressed chips) in the audit. */
  includeChips?: boolean;
  label?: string;
}

interface ControlRect {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface ControlDescriptor {
  selector: string;
  testId: string | null;
  ariaLabel: string | null;
  text: string | null;
  kind: 'single' | 'textarea';
  rect: Rect;
}

interface AuditViolation {
  rule: string;
  detail: string;
  controls: ControlDescriptor[];
}

/** Bounding rectangle of a locator (waits for it to be visible first). */
export async function rectOf(locator: Locator): Promise<Rect> {
  await expect(locator).toBeVisible();
  return locator.evaluate((element) => {
    const { x, y, width, height, right, bottom } = element.getBoundingClientRect();
    return { x, y, width, height, right, bottom };
  });
}

function formatRect(rect: Rect): string {
  return `x=${rect.x.toFixed(1)} y=${rect.y.toFixed(1)} w=${rect.width.toFixed(1)} h=${rect.height.toFixed(1)}`;
}

/** Human-readable failure report; locator descriptions come from Playwright's own selector trace. */
function formatLocator(label: string, locator: Locator): string {
  return `${label} (${locator.toString()})`;
}

/**
 * Assert that single-line controls sharing a row have matching heights and top/bottom edges,
 * and do not overlap horizontally.
 */
export async function expectAlignedRow(
  locators: readonly Locator[],
  options: AlignedRowOptions = {},
): Promise<Rect[]> {
  const tolerance = options.tolerance ?? ALIGNMENT_TOLERANCE;
  const label = options.label ?? 'control row';
  expect(locators.length, `${label} needs at least two controls`).toBeGreaterThanOrEqual(2);
  const rects: Rect[] = [];
  for (const locator of locators) {
    rects.push(await rectOf(locator));
  }

  const problems: string[] = [];
  const reference = rects[0]!;
  for (let index = 1; index < rects.length; index += 1) {
    const current = rects[index]!;
    const locator = locators[index]!;
    const name = formatLocator(`${label} [${index}]`, locator);
    if (Math.abs(current.height - reference.height) > tolerance) {
      problems.push(
        `${name}: height ${current.height.toFixed(1)}px differs from ${reference.height.toFixed(1)}px (tolerance ${tolerance}px; ${formatRect(current)})`,
      );
    }
    if (Math.abs(current.y - reference.y) > tolerance) {
      problems.push(
        `${name}: top ${current.y.toFixed(1)}px differs from ${reference.y.toFixed(1)}px (tolerance ${tolerance}px; ${formatRect(current)})`,
      );
    }
    if (Math.abs(current.bottom - reference.bottom) > tolerance) {
      problems.push(
        `${name}: bottom ${current.bottom.toFixed(1)}px differs from ${reference.bottom.toFixed(1)}px (tolerance ${tolerance}px; ${formatRect(current)})`,
      );
    }
  }

  const ordered = rects
    .map((rect, index) => ({ rect, locator: locators[index]! }))
    .sort((a, b) => a.rect.x - b.rect.x);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1]!;
    const current = ordered[index]!;
    if (current.rect.x < previous.rect.right - 1) {
      problems.push(
        `${formatLocator(`${label} [${index}]`, current.locator)} overlaps horizontally with ${formatLocator(`${label} [${index - 1}]`, previous.locator)} (overlap ${(
          previous.rect.right - current.rect.x
        ).toFixed(1)}px; ${formatRect(current.rect)})`,
      );
    }
  }

  expect(
    problems,
    `${label} must align within ${tolerance}px:\n${problems.join('\n')}`,
  ).toEqual([]);
  return rects;
}

/**
 * Assert that a multi-line `<textarea>` sitting beside sibling controls is top-aligned with
 * them and does not overlap them horizontally.
 */
export async function expectTextareaRowAligned(
  textarea: Locator,
  siblings: readonly Locator[],
  options: AlignedRowOptions = {},
): Promise<void> {
  const tolerance = options.tolerance ?? ALIGNMENT_TOLERANCE;
  const label = options.label ?? 'textarea row';
  expect(siblings.length, `${label} needs at least one sibling control`).toBeGreaterThanOrEqual(1);
  const textareaRect = await rectOf(textarea);
  const problems: string[] = [];
  for (const sibling of siblings) {
    const siblingRect = await rectOf(sibling);
    const name = formatLocator(`${label} sibling`, sibling);
    if (Math.abs(siblingRect.y - textareaRect.y) > tolerance) {
      problems.push(
        `${name}: top ${siblingRect.y.toFixed(1)}px differs from textarea top ${textareaRect.y.toFixed(1)}px (tolerance ${tolerance}px; ${formatRect(siblingRect)})`,
      );
    }
    const overlapsHorizontally =
      siblingRect.x < textareaRect.right - 1 && textareaRect.x < siblingRect.right - 1;
    if (overlapsHorizontally) {
      problems.push(
        `${name}: overlaps the textarea horizontally (${formatRect(siblingRect)} vs textarea ${formatRect(textareaRect)})`,
      );
    }
  }
  expect(
    problems,
    `${label} must be top-aligned within ${tolerance}px and non-overlapping:\n${problems.join('\n')}`,
  ).toEqual([]);
}

/** Assert that the document does not scroll horizontally at the current viewport. */
export async function expectNoHorizontalOverflow(page: Page, label = 'page'): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(
    overflow.scrollWidth,
    `${label} must not overflow horizontally: scrollWidth ${overflow.scrollWidth} > clientWidth ${overflow.clientWidth}`,
  ).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

interface RawControl {
  element: Element;
  kind: 'single' | 'textarea';
  rect: ControlRect;
  descriptor: ControlDescriptor;
}

interface RawField {
  element: Element;
  label: Element | null;
  control: RawControl | null;
}

interface AuditPayload {
  violations: AuditViolation[];
  checkedControls: number;
  checkedBands: number;
}

/**
 * Cross-app control geometry auditor.
 *
 * Collects visible single-line controls (text inputs, selects, CurioSelect triggers, buttons)
 * and textareas under `rootSelector`, groups them by their nearest row/grid container, then
 * checks each visual band: single-line peers must share height/top/bottom and not overlap
 * horizontally; a textarea beside a control must be top-aligned and non-overlapping; and
 * labeled fields (`.console-field`, `.board-field`, `.share-field`) on the same grid row must
 * align their labels and controls.
 */
export async function auditControlAlignment(
  page: Page,
  rootSelector: string,
  options: AuditOptions = {},
): Promise<void> {
  const tolerance = options.tolerance ?? ALIGNMENT_TOLERANCE;
  const includeChips = options.includeChips ?? false;
  const label = options.label ?? rootSelector;
  const rootLocator = page.locator(rootSelector).first();
  await expect(rootLocator, `audit root ${rootSelector} must exist`).toBeVisible();

  const payload = await page.evaluate(
    ({ rootSelector: selector, includeChips: chips, tolerance }): AuditPayload => {
      const root = document.querySelector(selector);
      if (!root) return { violations: [], checkedControls: 0, checkedBands: 0 };

      const round = (value: number): number => Math.round(value * 100) / 100;
      const toRect = (rect: DOMRectReadOnly): ControlRect => ({
        x: round(rect.x),
        y: round(rect.y),
        width: round(rect.width),
        height: round(rect.height),
        top: round(rect.top),
        right: round(rect.right),
        bottom: round(rect.bottom),
        left: round(rect.left),
      });

      const isVisible = (element: Element): boolean => {
        if (!(element instanceof HTMLElement || element instanceof SVGElement)) return false;
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        if (element.closest('[hidden], .sr-only')) return false;
        const rect = element.getBoundingClientRect();
        return rect.width >= 2 && rect.height >= 2;
      };

      const isChip = (element: Element): boolean => {
        if (element.hasAttribute('aria-pressed')) return true;
        if (
          element.closest(
            '.segmented, .filter-toggles, .console-jump-link, .console-scope, .console-pill, .suggestion',
          )
        ) {
          return true;
        }
        return element.matches('[data-chip], [data-pill]');
      };

      const isExcludedButton = (element: Element): boolean => {
        if (element.closest('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"]')) {
          return true;
        }
        if (element.closest('.finder')) {
          const labelText = (element.getAttribute('aria-label') ?? '').trim();
          if (/clear|close|dismiss/i.test(labelText) || element.classList.contains('btn-icon')) return true;
        }
        if (!chips && isChip(element)) return true;
        const style = getComputedStyle(element);
        if (style.position === 'absolute' || style.position === 'fixed') return true;
        if (element.classList.contains('btn-icon')) return true;
        const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (text.length === 0 && (element.querySelector('svg, img') || element.getAttribute('aria-label'))) {
          return true;
        }
        if (/^[×✕✖]$/.test(text)) return true;
        return false;
      };

      const selectorFor = (element: Element): string => {
        const tag = element.tagName.toLowerCase();
        const testId = element.getAttribute('data-testid');
        if (testId) return `${tag}[data-testid="${testId}"]`;
        const id = element.getAttribute('id');
        if (id) return `${tag}#${id}`;
        const ariaLabel = element.getAttribute('aria-label');
        if (ariaLabel) return `${tag}[aria-label="${ariaLabel.replace(/"/g, '\\"')}"]`;
        const classes = Array.from(element.classList)
          .slice(0, 3)
          .map((name) => `.${name}`)
          .join('');
        return `${tag}${classes}`;
      };

      const describe = (element: Element, kind: 'single' | 'textarea', rect: ControlRect): ControlDescriptor => {
        const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim();
        const placeholder = element.getAttribute('placeholder');
        return {
          selector: selectorFor(element),
          testId: element.getAttribute('data-testid'),
          ariaLabel: element.getAttribute('aria-label'),
          text: text ? text.slice(0, 60) : placeholder ? `[placeholder] ${placeholder}` : null,
          kind,
          rect: {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            right: rect.right,
            bottom: rect.bottom,
          },
        };
      };

      const collectControls = (): RawControl[] => {
        const elements = new Set<Element>();
        const all = root.querySelectorAll(
          'input, select, textarea, button, [data-curio-select]',
        );
        for (const element of all) {
          if (!(element instanceof HTMLElement)) continue;
          if (element.closest('[role="menu"]') && element.closest('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')) {
            continue;
          }
          if (element.matches('[data-curio-select]')) {
            // CurioSelect renders a button with data-curio-select; keep the button handling.
            elements.add(element);
            continue;
          }
          if (element instanceof HTMLInputElement) {
            const type = (element.getAttribute('type') ?? 'text').toLowerCase();
            if (['checkbox', 'radio', 'hidden', 'file', 'range'].includes(type)) continue;
            elements.add(element);
            continue;
          }
          if (element instanceof HTMLSelectElement) {
            if (element.multiple || element.size > 1) continue;
            elements.add(element);
            continue;
          }
          if (element instanceof HTMLTextAreaElement) {
            elements.add(element);
            continue;
          }
          if (element instanceof HTMLButtonElement) {
            if (isExcludedButton(element)) continue;
            elements.add(element);
          }
        }

        const controls: RawControl[] = [];
        for (const element of elements) {
          if (!isVisible(element)) continue;
          const kind: 'single' | 'textarea' = element instanceof HTMLTextAreaElement ? 'textarea' : 'single';
          const rect = toRect(element.getBoundingClientRect());
          controls.push({ element, kind, rect, descriptor: describe(element, kind, rect) });
        }
        return controls;
      };

      const controls = collectControls();

      const rowContainerCache = new Map<Element, Element | null>();
      const rowContainerFor = (element: Element): Element | null => {
        const cached = rowContainerCache.get(element);
        if (cached !== undefined) return cached;
        let current: Element | null = element.parentElement;
        let found: Element | null = null;
        while (current) {
          const style = getComputedStyle(current);
          const display = style.display;
          const flexRow = display.includes('flex') && !style.flexDirection.startsWith('column');
          const isGrid = display.includes('grid');
          if ((flexRow || isGrid) && current !== element) {
            const inside = controls.filter((control) => current.contains(control.element));
            if (inside.length >= 2) {
              // A grid/flex region whose direct child holds multiple controls is a layout
              // region (e.g. two side-by-side panels), not a single control row.
              let isControlRow = true;
              for (const child of Array.from(current.children)) {
                if (inside.filter((control) => child.contains(control.element)).length >= 2) {
                  isControlRow = false;
                  break;
                }
              }
              if (isControlRow) {
                found = current;
                break;
              }
            }
          }
          if (current === root) break;
          current = current.parentElement;
          if (!current || !root.contains(current)) break;
        }
        rowContainerCache.set(element, found);
        return found;
      };

      const violations: AuditViolation[] = [];
      let checkedBands = 0;

      const addViolation = (rule: string, detail: string, members: RawControl[]): void => {
        const unique = Array.from(new Set(members));
        violations.push({ rule, detail, controls: unique.map((member) => member.descriptor) });
      };

      /* On phone widths the design system deliberately raises [data-touch-target] controls to
         44px while ordinary controls stay 36/30px. A mixed touch-target pair can only align its
         top, center, or bottom edge; accept any of those while still rejecting drift. */
      const narrowTouchTargets = window.innerWidth <= 640;
      const isTouchTarget = (control: RawControl): boolean =>
        narrowTouchTargets && control.element.matches('[data-touch-target]');
      const mixedTouchPair = (a: RawControl, b: RawControl): boolean =>
        isTouchTarget(a) !== isTouchTarget(b) &&
        Math.abs(a.rect.height - b.rect.height) > tolerance;
      const touchPairAligned = (a: RawControl, b: RawControl): boolean => {
        const topDiff = Math.abs(a.rect.top - b.rect.top);
        const bottomDiff = Math.abs(a.rect.bottom - b.rect.bottom);
        const centerDiff = Math.abs(
          a.rect.top + a.rect.height / 2 - (b.rect.top + b.rect.height / 2),
        );
        return Math.min(topDiff, bottomDiff, centerDiff) <= tolerance;
      };

      const bandsFor = (items: RawControl[]): RawControl[][] => {
        const sorted = [...items].sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
        const bands: RawControl[][] = [];
        for (const item of sorted) {
          const band = bands.find(
            (candidate) => item.rect.top < Math.max(...candidate.map((member) => member.rect.bottom)) - 0.5,
          );
          if (band) band.push(item);
          else bands.push([item]);
        }
        return bands;
      };

      const containers = new Map<Element, RawControl[]>();
      for (const control of controls) {
        const container = rowContainerFor(control.element);
        if (!container) continue;
        const bucket = containers.get(container) ?? [];
        bucket.push(control);
        containers.set(container, bucket);
      }

      for (const [container, items] of containers) {
        const singleItems = items.filter((item) => item.kind === 'single');
        const textareaItems = items.filter((item) => item.kind === 'textarea');

        for (const band of bandsFor(singleItems)) {
          if (band.length < 2) continue;
          checkedBands += 1;
          const reference = band[0]!;
          for (let index = 1; index < band.length; index += 1) {
            const current = band[index]!;
            if (mixedTouchPair(reference, current)) {
              if (!touchPairAligned(reference, current)) {
                addViolation(
                  'top-mismatch',
                  `Single-line controls in one band are not top-, center-, or bottom-aligned (tolerance ${tolerance}px)`,
                  [reference, current],
                );
              }
            } else {
              if (Math.abs(current.rect.height - reference.rect.height) > tolerance) {
                addViolation(
                  'height-mismatch',
                  `Single-line controls in one band differ in height by ${Math.abs(
                    current.rect.height - reference.rect.height,
                  ).toFixed(1)}px (tolerance ${tolerance}px)`,
                  [reference, current],
                );
              }
              if (Math.abs(current.rect.top - reference.rect.top) > tolerance) {
                addViolation(
                  'top-mismatch',
                  `Single-line controls in one band differ in top edge by ${Math.abs(
                    current.rect.top - reference.rect.top,
                  ).toFixed(1)}px (tolerance ${tolerance}px)`,
                  [reference, current],
                );
              }
              if (Math.abs(current.rect.bottom - reference.rect.bottom) > tolerance) {
                addViolation(
                  'bottom-mismatch',
                  `Single-line controls in one band differ in bottom edge by ${Math.abs(
                    current.rect.bottom - reference.rect.bottom,
                  ).toFixed(1)}px (tolerance ${tolerance}px)`,
                  [reference, current],
                );
              }
            }
          }
          const byX = [...band].sort((a, b) => a.rect.x - b.rect.x);
          for (let index = 1; index < byX.length; index += 1) {
            const previous = byX[index - 1]!;
            const current = byX[index]!;
            if (current.rect.x < previous.rect.right - 1) {
              addViolation(
                'horizontal-overlap',
                `Single-line controls overlap horizontally by ${(
                  previous.rect.right - current.rect.x
                ).toFixed(1)}px in ${selectorFor(container)}`,
                [previous, current],
              );
            }
          }
        }

        for (const textarea of textareaItems) {
          for (const single of singleItems) {
            const verticalOverlap =
              single.rect.top < textarea.rect.bottom - 0.5 && textarea.rect.top < single.rect.bottom - 0.5;
            if (!verticalOverlap) continue;
            checkedBands += 1;
            if (Math.abs(single.rect.top - textarea.rect.top) > tolerance) {
              addViolation(
                'textarea-top-mismatch',
                `Textarea and sibling control are not top-aligned (top differs by ${Math.abs(
                  single.rect.top - textarea.rect.top,
                ).toFixed(1)}px; tolerance ${tolerance}px)`,
                [textarea, single],
              );
            }
            const horizontalOverlap =
              single.rect.x < textarea.rect.right - 1 && textarea.rect.x < single.rect.right - 1;
            if (horizontalOverlap) {
              addViolation(
                'textarea-horizontal-overlap',
                'Textarea and sibling control overlap horizontally',
                [textarea, single],
              );
            }
          }
        }
      }

      // Labeled field grid peers: compare labels and controls on the same visual row.
      const fields: RawField[] = [];
      const fieldElements = root.querySelectorAll('.console-field, .board-field, .share-field');
      for (const field of fieldElements) {
        if (!isVisible(field)) continue;
        const control = controls.find((entry) => field.contains(entry.element));
        if (!control) continue;
        const labelSelector = '.board-field__label, .share-field__label, .console-label';
        let labelElement: Element | null = null;
        if (field.matches('label')) {
          labelElement = field.querySelector(labelSelector) ?? field;
        } else {
          labelElement = field.querySelector(labelSelector) ?? field.querySelector(':scope > label');
        }
        if (labelElement && !isVisible(labelElement)) labelElement = null;
        fields.push({ element: field, label: labelElement, control });
      }

      const fieldContainers = new Map<Element, RawField[]>();
      for (const field of fields) {
        if (!field.control) continue;
        const container = rowContainerFor(field.control.element);
        if (!container) continue;
        const bucket = fieldContainers.get(container) ?? [];
        bucket.push(field);
        fieldContainers.set(container, bucket);
      }

      for (const fieldsInContainer of fieldContainers.values()) {
        const sorted = [...fieldsInContainer].sort(
          (a, b) => (a.control?.rect.top ?? 0) - (b.control?.rect.top ?? 0),
        );
        const bands: RawField[][] = [];
        for (const field of sorted) {
          const control = field.control!;
          const band = bands.find((candidate) =>
            candidate.some((member) => {
              const other = member.control!;
              return control.rect.top < other.rect.bottom - 0.5 && other.rect.top < control.rect.bottom - 0.5;
            }),
          );
          if (band) band.push(field);
          else bands.push([field]);
        }
        for (const band of bands) {
          if (band.length < 2) continue;
          checkedBands += 1;
          const reference = band[0]!;
          for (let index = 1; index < band.length; index += 1) {
            const current = band[index]!;
            if (reference.label && current.label) {
              const refLabel = toRect(reference.label.getBoundingClientRect());
              const curLabel = toRect(current.label.getBoundingClientRect());
              // Labels that wrap to different line counts share a bottom edge above aligned
              // controls; single-line labels must match on top. Either way, drift is rejected.
              const labelHeightsDiffer = Math.abs(curLabel.height - refLabel.height) > tolerance;
              const labelDrift = labelHeightsDiffer
                ? Math.abs(curLabel.bottom - refLabel.bottom)
                : Math.abs(curLabel.top - refLabel.top);
              if (labelDrift > tolerance) {
                addViolation(
                  labelHeightsDiffer ? 'label-bottom-mismatch' : 'label-top-mismatch',
                  `Field labels on one row differ in ${labelHeightsDiffer ? 'bottom' : 'top'} edge by ${labelDrift.toFixed(
                    1,
                  )}px (tolerance ${tolerance}px)`,
                  [reference.control!, current.control!],
                );
              }
            }
            const refControl = reference.control!;
            const curControl = current.control!;
            if (curControl.kind === 'single' && refControl.kind === 'single') {
              if (!mixedTouchPair(refControl, curControl)) {
                if (Math.abs(curControl.rect.top - refControl.rect.top) > tolerance) {
                  addViolation(
                    'field-control-top-mismatch',
                    `Field controls on one row differ in top edge by ${Math.abs(
                      curControl.rect.top - refControl.rect.top,
                    ).toFixed(1)}px (tolerance ${tolerance}px)`,
                    [refControl, curControl],
                  );
                }
                if (Math.abs(curControl.rect.bottom - refControl.rect.bottom) > tolerance) {
                  addViolation(
                    'field-control-bottom-mismatch',
                    `Field controls on one row differ in bottom edge by ${Math.abs(
                      curControl.rect.bottom - refControl.rect.bottom,
                    ).toFixed(1)}px (tolerance ${tolerance}px)`,
                    [refControl, curControl],
                  );
                }
              }
            }
          }
        }
      }

      return { violations, checkedControls: controls.length, checkedBands };
    },
    { rootSelector, includeChips, tolerance },
  );

  const detail = payload.violations
    .map((violation) => {
      const controls = violation.controls
        .map((control) => {
          const nameParts = [control.selector];
          if (control.testId) nameParts.push(`testid=${control.testId}`);
          if (control.ariaLabel) nameParts.push(`aria-label=${JSON.stringify(control.ariaLabel)}`);
          if (control.text) nameParts.push(`text=${JSON.stringify(control.text)}`);
          return `  - ${nameParts.join(' ')} rect=${JSON.stringify(control.rect)}`;
        })
        .join('\n');
      return `[${violation.rule}] ${violation.detail}\n${controls}\n`;
    })
    .join('\n');

  expect(
    payload.violations,
    `Control alignment audit failed for ${label} (${payload.checkedControls} controls, ${payload.checkedBands} bands):\n${detail}`,
  ).toEqual([]);
}
