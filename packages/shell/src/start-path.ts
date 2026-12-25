// Where a window opens: where its tabs were — the `start` path <WindowTabs> saves with them, in
// userData/tabs-app.json for the main one — so a launch lands on the restored tab instead of jumping to it.
import { join } from "node:path";
import { appDirs } from "./os.ts";

export async function startPath(file: string, fallback: string): Promise<string> {
  try {
    const saved = (await Bun.file(file).json()) as { start?: unknown };
    return typeof saved.start === "string" && saved.start.startsWith("/") && !saved.start.startsWith("//") ? saved.start : fallback;
  } catch {
    return fallback;
  }
}

export const mainStartPath = (identifier: string) => startPath(join(appDirs(identifier).data, "tabs-app.json"), "/");
