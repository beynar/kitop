import { query } from '$app/server';
import { searchFiles } from '#lib/server/files.ts';

// Runs in the app's Bun server: the panel's page calls it like a function.
export const search = query('unchecked', (text: unknown) => searchFiles(String(text ?? '')));
