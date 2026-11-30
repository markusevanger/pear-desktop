// Two YTM methods force a synchronous layout once per list item while a page is being built
// (write, read, write, read...). On a big page like Home that was several seconds of frozen
// UI. They live on shared component prototypes, so they're patched once, as soon as a
// component of each kind exists.

type Proto = Record<string, unknown>;

// The prototype (somewhere up the chain of an element's component instance) that owns `name`.
const ownerOf = (el: Element, name: string): Proto | null => {
  const holder = el as unknown as { inst?: object; polymerController?: object };
  let proto: object | null = holder.polymerController ?? holder.inst ?? null;
  while (proto && !Object.prototype.hasOwnProperty.call(proto, name)) proto = Object.getPrototypeOf(proto);
  return proto as Proto | null;
};

// Cards: `updateInlineBadgesWidth` reads the badge width, then writes it as a CSS var on the
// card. Same result, batched: all reads, then all writes, once per frame.
const batchBadgeWidths = (proto: Proto) => {
  const pending = new Set<{ hostElement?: HTMLElement }>();
  const flush = () => {
    const items = [...pending];
    pending.clear();
    const widths = items.map((item) => item.hostElement?.querySelector('#inline-badges')?.getBoundingClientRect().width);
    items.forEach((item, i) => {
      if (widths[i] !== undefined) item.hostElement?.style.setProperty('--ytmusic-two-row-item-inline-badges-width', `${widths[i]}px`);
    });
  };
  proto.updateInlineBadgesWidth = function (this: { hostElement?: HTMLElement }) {
    if (!pending.size) requestAnimationFrame(flush);
    pending.add(this);
  };
};

// Rows: `computeShouldAddPaddingToMenu` is "has an RSS badge AND the menu buttons have no
// width", but reads the width (a forced layout) first, for every row. Answer the cheap half
// first; only podcast rows (RSS badge) still need the original.
const skipLayoutReadWithoutRss = (proto: Proto) => {
  const original = proto.computeShouldAddPaddingToMenu as (this: unknown, data: { badges?: unknown[] }) => boolean;
  proto.computeShouldAddPaddingToMenu = function (this: unknown, data: { badges?: unknown[] }) {
    if (!data?.badges?.some((badge) => JSON.stringify(badge).includes('"RSS"'))) return false;
    return original.call(this, data);
  };
};

const PATCHES: [tag: string, method: string, patch: (proto: Proto) => void][] = [
  ['ytmusic-two-row-item-renderer', 'updateInlineBadgesWidth', batchBadgeWidths],
  ['ytmusic-responsive-list-item-renderer', 'computeShouldAddPaddingToMenu', skipLayoutReadWithoutRss],
];

export const injectLayoutThrashFixes = () => {
  const todo = new Set(PATCHES);
  const tryPatch = () => {
    for (const entry of todo) {
      const [tag, method, patch] = entry;
      const el = document.querySelector(tag) as (Element & { inst?: object; polymerController?: object }) | null;
      if (!el?.inst && !el?.polymerController) continue; // not there or not upgraded yet
      const proto = ownerOf(el, method);
      // Not found means YTM changed: leave it alone rather than guess.
      if (proto && typeof proto[method] === 'function') patch(proto);
      todo.delete(entry);
    }
    if (!todo.size) observer.disconnect();
  };
  const observer = new MutationObserver(tryPatch);
  observer.observe(document, { childList: true, subtree: true });
  tryPatch();
};
