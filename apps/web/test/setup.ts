import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.location.hash = '';
});

/**
 * jsdom has no layout, and a virtualiser is nothing but layout.
 *
 * `@tanstack/react-virtual` asks its scroll element how tall it is and renders zero rows when the
 * answer is zero — which would make every tree assertion vacuously pass. Giving the scroll
 * container a real size is the smallest honest fix. The alternative, mocking the virtualiser,
 * would test the mock and would hide exactly the bug worth catching: a tree that renders nothing.
 */
const TREE_HEIGHT = 600;
const TREE_WIDTH = 400;

/**
 * Which elements pretend to have a size.
 *
 * Two of them now: the tree and the lens result list, the app's two virtualised scrollers. Each
 * is matched by its own markup rather than by a test-only hook, so a component that stopped being
 * the scroll container would stop being sized here as well — and fail loudly rather than quietly
 * measure the wrong box.
 */
function isScroller(element: Element): boolean {
  return (
    element.getAttribute('role') === 'tree' ||
    element.getAttribute('data-testid') === 'lens-results'
  );
}

for (const [property, value] of [
  ['clientHeight', TREE_HEIGHT],
  ['offsetHeight', TREE_HEIGHT],
  ['clientWidth', TREE_WIDTH],
  ['offsetWidth', TREE_WIDTH],
] as const) {
  Object.defineProperty(HTMLElement.prototype, property, {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) ? value : 0;
    },
  });
}

const realRect = Element.prototype.getBoundingClientRect;
Element.prototype.getBoundingClientRect = function getBoundingClientRect(this: Element): DOMRect {
  if (!isScroller(this)) return realRect.call(this);
  return {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: TREE_WIDTH,
    bottom: TREE_HEIGHT,
    width: TREE_WIDTH,
    height: TREE_HEIGHT,
    toJSON: () => ({}),
  } as DOMRect;
};

if (!('ResizeObserver' in globalThis)) {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
}

// jsdom does not implement scrolling; the tree and the palette both keep a cursor in view.
HTMLElement.prototype.scrollIntoView = function scrollIntoView(): void {};
