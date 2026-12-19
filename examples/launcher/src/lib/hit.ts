export type Hit = {
	path: string;
	name: string;
	/** The folder it's in, with ~ for the home folder. */
	where: string;
	kind: 'app' | 'folder' | 'file';
};
