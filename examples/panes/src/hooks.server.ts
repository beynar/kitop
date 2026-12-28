import type { Handle } from '@sveltejs/kit/hooks';

// Who is signed in, for the tests of the tabs kept for a user (tests/restore.test.ts).
export const handle: Handle = ({ event, resolve }) => resolve(event, { transformPageChunk: ({ html }) => html.replace('%account%', process.env.PANES_ACCOUNT ?? '') });
