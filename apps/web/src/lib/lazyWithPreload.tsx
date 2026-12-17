import { createElement, lazy, type ComponentType, type ReactNode } from 'react';

/**
 * Lazy component wrapper that renders synchronously once preloaded.
 *
 * Bare `React.lazy(loader)` still throws a Promise on first render even after `loader()` has
 * already resolved, which commits `<Suspense fallback>` and arms React 19's 300ms minimum
 * fallback throttle. Caching the resolved component bypasses suspension completely whenever
 * the chunk finished preloading before mount.
 */
export function lazyWithPreload<M, P extends object>(
  loadModule: () => Promise<M>,
  select: (mod: M) => ComponentType<P>,
): { Component: (props: P) => ReactNode; preload: () => Promise<void> } {
  let resolved: ComponentType<P> | null = null;
  let pending: Promise<{ default: ComponentType<P> }> | null = null;
  const load = (): Promise<{ default: ComponentType<P> }> => {
    if (!pending) {
      pending = loadModule().then(
        (mod) => {
          const component = select(mod);
          resolved = component;
          return { default: component };
        },
        (error) => {
          pending = null;
          throw error;
        },
      );
    }
    return pending;
  };
  const Lazy = lazy(load);
  function Preloadable(props: P): ReactNode {
    return createElement(resolved ?? Lazy, props);
  }
  return {
    Component: Preloadable,
    preload: () => load().then(() => undefined, () => undefined),
  };
}
