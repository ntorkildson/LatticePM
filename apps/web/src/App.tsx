import { useEffect, useState } from 'react';
import { useNode } from './api/queries.js';
import { AuthGate } from './components/AuthGate.js';
import { ConnectionBadge } from './components/ConnectionBadge.js';
import { Identity } from './components/Identity.js';
import { RegistryPage } from './components/admin/RegistryPage.js';
import { MentionWatch } from './components/channel/MentionWatch.js';
import { NodePage } from './components/node/NodePage.js';
import { ProposalWatch } from './components/node/ProposalWatch.js';
import { PinnedLenses } from './components/lens/PinnedLenses.js';
import { SearchPalette } from './components/search/SearchPalette.js';
import { TreeView } from './components/tree/TreeView.js';
import { useRoute } from './lib/router.js';

/**
 * The shell.
 *
 * Two panes and a palette. The tree is always mounted — it is the spine of the product and
 * remounting it would throw away scroll position, expansion, and every loaded level — so the
 * route only changes what is beside it.
 */
export function App(): React.JSX.Element {
  const route = useRoute();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false);

  // Cmd/Ctrl+K is the palette everywhere; `/` opens it too, but only when nothing else has the
  // keyboard, so typing a path into a form does not hijack the slash.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const typing =
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen(true);
        return;
      }
      if (event.key === '/' && !typing) {
        event.preventDefault();
        setPaletteOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const nodeRef = route.name === 'node' ? route.ref : null;
  const selected = useNode(nodeRef);

  return (
    <AuthGate>
      <div className="flex h-full flex-col">
        <Header
          onOpenPalette={() => setPaletteOpen(true)}
          includeArchived={includeArchived}
          onToggleArchived={() => setIncludeArchived((current) => !current)}
        />

        <main className="grid min-h-0 flex-1 grid-cols-[minmax(260px,32%)_minmax(0,1fr)]">
          <div className="flex min-h-0 flex-col border-r border-line">
            {/*
              Above the tree, and small. A pinned lens is a cross-cutting concern that by
              definition has no home in the hierarchy below it — "all UI work" is in five
              branches — so it needs somewhere reachable that is not a place in the tree. It
              renders nothing at all when nothing is pinned, which is why this is a section and
              not a redesign of the pane.
            */}
            <PinnedLenses selectedNodeId={selected.data?.node.id ?? null} />
            <div className="min-h-0 flex-1">
              <TreeView
                selectedNodeId={selected.data?.node.id}
                selectedPath={selected.data?.node.path}
                includeArchived={includeArchived}
              />
            </div>
          </div>

          <div className="min-h-0 overflow-hidden">
            {route.name === 'node' && (
              <NodePage
                // Keyed on the ref alone: switching between a node's channel, its mentions and
                // its digest must not remount the page, or the details above them would reload
                // and every draft in the composer would be thrown away.
                key={route.ref}
                nodeRef={route.ref}
                // Passed through undefined on purpose: what "no view" means depends on the
                // node's kind, and only `NodePage` has fetched the node.
                view={route.view}
                highlightMessageId={route.message ?? null}
              />
            )}
            {route.name === 'admin' && <RegistryPage section={route.section} />}
            {route.name === 'tree' && <Welcome onOpenPalette={() => setPaletteOpen(true)} />}
            {route.name === 'not-found' && (
              <div className="p-6 text-ink-dim">
                Nothing at <code>{route.hash}</code>.
              </div>
            )}
          </div>
        </main>
      </div>

      {paletteOpen && <SearchPalette onClose={() => setPaletteOpen(false)} />}

      {/* A `#path` mention anywhere in the tree, arriving on the one socket. */}
      <MentionWatch currentNodeId={selected.data?.node.id ?? null} />

      {/* An agent stopping at the gate, anywhere in the tree, on the same socket. */}
      <ProposalWatch currentNodeId={selected.data?.node.id ?? null} />
    </AuthGate>
  );
}

function Header({
  onOpenPalette,
  includeArchived,
  onToggleArchived,
}: {
  onOpenPalette: () => void;
  includeArchived: boolean;
  onToggleArchived: () => void;
}): React.JSX.Element {
  return (
    <header className="flex shrink-0 items-center gap-4 border-b border-line px-3 py-2">
      <a href="#/" className="font-semibold tracking-tight">
        Lattice
      </a>

      <button
        type="button"
        data-testid="open-palette"
        onClick={onOpenPalette}
        className="flex min-w-0 flex-1 items-center justify-between rounded border border-line bg-surface-1 px-3 py-1 text-left text-ink-faint hover:border-accent-dim"
      >
        <span>Search everything…</span>
        <kbd className="rounded bg-surface-3 px-1.5 text-[10px]">⌘K</kbd>
      </button>

      <label className="flex shrink-0 items-center gap-1.5 text-[11px] text-ink-faint">
        <input type="checkbox" checked={includeArchived} onChange={onToggleArchived} />
        archived
      </label>

      <a href="#/admin/workflows" className="shrink-0 text-[12px] text-ink-dim hover:text-ink">
        Registry
      </a>

      <ConnectionBadge />

      <Identity />
    </header>
  );
}

function Welcome({ onOpenPalette }: { onOpenPalette: () => void }): React.JSX.Element {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center text-ink-dim">
      <p className="max-w-md">
        Pick a node on the left, or search. The whole node corpus is already in this browser, so
        results land on the first keystroke.
      </p>
      <button
        type="button"
        className="rounded border border-line bg-surface-2 px-3 py-1.5 hover:bg-surface-3"
        onClick={onOpenPalette}
      >
        Search (⌘K)
      </button>
      <p className="max-w-md text-[11px] text-ink-faint">
        In the tree: arrows move and open, Enter opens a node, <kbd>n</kbd> adds a child,{' '}
        <kbd>shift+N</kbd> adds a root, <kbd>r</kbd> renames, <kbd>⌫</kbd> archives. Drag a row onto
        another to reparent it, or onto the gap between two rows to reorder.
      </p>
    </div>
  );
}
