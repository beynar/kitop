// A sidebar its user reorders, and a page with folders, with Pragmatic drag and drop: put in the app's page by
// tests/link-drag.test.ts. `preventUnhandled`, as its documentation advises for a link: every event of the drag
// is prevented, wherever the pointer is, so a drop nobody takes doesn't open the link.
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import { draggable, dropTargetForElements } from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import { preventUnhandled } from '@atlaskit/pragmatic-drag-and-drop/prevent-unhandled';

const heard: string[] = [];
Object.assign(globalThis, {
	__pragmatic: {
		heard,
		start(link: HTMLElement, targets: Record<string, HTMLElement>) {
			heard.length = 0;
			return combine(
				draggable({
					element: link,
					onDragStart: () => preventUnhandled.start(),
					onDrop: ({ location }) => {
						preventUnhandled.stop();
						heard.push(`dropped on ${location.current.dropTargets.map((t) => t.data.name).join() || 'nothing'}`);
					},
				}),
				...Object.entries(targets).map(([name, element]) => dropTargetForElements({ element, getData: () => ({ name }), onDragEnter: () => heard.push(`over ${name}`) })),
			);
		},
	},
});
