// Helper for links.ts (not a suite of its own): an app asked to quit, and another launch of it meanwhile, for a
// link. QUIT: what the first one's guard answers, after a while; not set, this is the other launch. Each says the
// links it gets, on stdout.
import type { Harness } from "../harness-worker.ts";

export default async (t: Harness) => {
  const decision = process.env.QUIT;
  if (decision) {
    const guard = { token: "guard", phase: "quitRequested" };
    await t.call("app", "subscribeQuit", guard);
    const asked = t.waitEvent("quitRequested", 5000);
    await t.call("app", "quit");
    const { requestId } = (await asked)!;
    console.log("QUITTING");
    await t.sleep(1500);
    await t.call("app", "replyQuit", { ...guard, requestId, decision });
    await t.call("app", "unsubscribeQuit", guard);
  }
  for (let i = 0; i < 100 && !t.events.get("openUrls")?.length; i++) await t.sleep(30);
  console.log(`OPENED ${JSON.stringify((t.events.get("openUrls") ?? []).flatMap((e) => e.urls))}`);
};
