let layoutLoads = 0;

// With `retain` only (tests/retain.test.ts). Run again by invalidateAll(): the layout is one, and so is its data,
// whichever tab asked.
export const load = import.meta.env.VITE_PANES_RETAIN === '1' ? () => ({ layoutLoads: ++layoutLoads }) : undefined;
