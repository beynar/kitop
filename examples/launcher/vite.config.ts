import { sveltekit } from '@sveltejs/kit/vite';
import { desktop } from '@kitop/shell/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	// Its own port, apart from the other apps' 5173.
	server: { port: 5183 },
	plugins: [
		sveltekit({
			compilerOptions: {
				runes: ({ filename }: { filename: string }) => (filename.split(/[/\\]/).includes('node_modules') ? undefined : true)
			},
			experimental: { remoteFunctions: true }
		}),
		desktop({ website: false })
	]
});
