/** The destination of a navigation. A skeleton renders before the destination's load data exists. */
export interface SkeletonProps {
  route: { id: string };
  params: Record<string, string>;
  url: URL;
}

export interface SkeletonOptions {
  /** Show a route's skeleton after this many milliseconds. Default 100. */
  delay?: number;
  /** Once shown, leave it up for at least this many milliseconds. Default 0. */
  minDuration?: number;
}
