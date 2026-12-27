import type { Harness } from "../harness-worker.ts";
import { menuKey } from "../objc.ts";

export default async (t: Harness) => {
  const set = await t.call("menu", "setAppMenu", {
    menus: [
      { name: "Harness", items: [{ role: "about" }, { type: "separator" }, { role: "quit" }] },
      { name: "File", items: [{ id: "new", label: "New", accelerator: "CmdOrCtrl+N" }, { id: "recent", label: "Recent", submenu: [{ id: "r1", label: "One" }] }] },
      { name: "Edit", items: [{ role: "editMenu" }] },
      { name: "View", items: [{ role: "viewMenu" }] },
      { name: "Window", items: [{ role: "windowMenu" }] },
    ],
  });
  t.check("setAppMenu", set.ok, set);
  const items = (await t.call("menu", "items")).value;
  t.check("items snapshot", items.length === 5 && items[1].text === "File", items.map((i: any) => i.text));
  const g = (await t.call("menu", "get", { id: "new" })).value;
  t.check("get item", g?.id === "new" && g.text === "New" && g.enabled === true, g);
  t.check("get nested", (await t.call("menu", "get", { id: "r1" })).value?.text === "One");
  t.check("get unknown → null", (await t.call("menu", "get", { id: "zzz" })).value === null);
  t.check("update", (await t.call("menu", "update", { id: "new", text: "New…", enabled: false, checked: true, accelerator: "Cmd+Shift+N" })).ok);
  const u = (await t.call("menu", "get", { id: "new" })).value;
  t.check("update applied", u.text === "New…" && u.enabled === false && u.checked === true, u);
  t.check("update unknown → invalid_args", (await t.call("menu", "update", { id: "zzz", text: "x" })).error?.code === "invalid_args");
  t.check("insert submenu before Window", (await t.call("menu", "insert", { name: "Tools", items: [{ id: "t1", label: "Tool" }] })).ok);
  const after = (await t.call("menu", "items")).value.map((i: any) => i.text);
  t.check("insert position", after.indexOf("Tools") === after.indexOf("Window") - 1, after);
  t.check("insert replaces same name", (await t.call("menu", "insert", { name: "Tools", items: [] })).ok && (await t.call("menu", "items")).value.filter((i: any) => i.text === "Tools").length === 1);
  t.check("remove", (await t.call("menu", "remove", { name: "Tools" })).value?.removed === true);
  t.check("remove unknown", (await t.call("menu", "remove", { name: "Tools" })).value?.removed === false);
  // One ⌘R: the tab's while <WindowTabs>' menu is there, the window's otherwise.
  const tab = { name: "Tab", items: [{ id: "tabs:reload", label: "Reload Tab", accelerator: "CmdOrCtrl+R" }] };
  const keys = () => [menuKey("View", "View", "Reload"), menuKey("Tab", "Reload Tab")];
  const alone = keys();
  await t.call("menu", "insert", tab);
  const both = keys();
  await t.call("menu", "insert", tab);
  t.check("⌘R: View > Reload's, then the tab's", JSON.stringify([alone, both, keys()]) === '[["r",null],["","r"],["","r"]]', [alone, both, keys()]);
  await t.call("menu", "update", { id: "tabs:reload", accelerator: "Cmd+Alt+R" });
  const apart = keys();
  await t.call("menu", "update", { id: "tabs:reload", accelerator: "CmdOrCtrl+R" });
  t.check("... each its own once the tab's is another key", JSON.stringify([apart, keys()]) === '[["r","r"],["","r"]]', [apart, keys()]);
  await t.call("menu", "update", { id: "tabs:reload", visible: false });
  const hidden = keys()[0];
  await t.call("menu", "update", { id: "tabs:reload", visible: true });
  t.check("... the window's while the tab's is hidden", JSON.stringify([hidden, keys()]) === '["r",["","r"]]', [hidden, keys()]);
  await t.call("menu", "remove", { name: "Tab" });
  t.check("... and View > Reload's again", menuKey("View", "View", "Reload") === "r");
  // ⌘W too, and each its own by window: the tab's where the page has <WindowTabs>, the window's elsewhere.
  await t.call("menu", "insert", { name: "File", items: [{ role: "close", accelerator: "CmdOrCtrl+W" }] });
  const withClose = { name: "Tab", items: [{ id: "tabs:close", label: "Close Tab", accelerator: "CmdOrCtrl+W" }, ...tab.items] };
  const all = () => JSON.stringify([menuKey("File", "Close Window"), menuKey("Tab", "Close Tab"), ...keys()]);
  const [OF_TAB, OF_WINDOW] = ['["⇧w","w","","r"]', '["w","","r",""]'];
  const becomes = async (what: string, keys: string) => {
    for (let i = 0; i < 30 && all() !== keys; i++) await t.sleep(100);
    t.check(what, all() === keys, all());
  };
  await t.call("menu", "insert", withClose);
  await becomes("⌘W: the tab's, ⇧⌘W closes the window", OF_TAB);
  await t.call("window", "focus");
  await t.pageCall("menu", "insert", { ...withClose, tabs: true });
  await becomes("... in a window whose page has tabs", OF_TAB);
  t.check("... getAppMenu gives it as it was", (await t.call("menu", "getAppMenu")).value.at(-1).tabs === undefined);
  const plain = (await t.call("window", "create", { label: "plain", path: "/?plain", width: 300, height: 200 })).value.windowId;
  await t.call("window", "focus", { windowId: plain });
  await becomes("... the window's in one without", OF_WINDOW);
  await t.call("window", "close", { windowId: plain });
  await t.call("window", "focus", { windowId: 0 });
  await becomes("... and back", OF_TAB);
  await t.pageCall("menu", "insert", { name: "Tab", tabs: false });
  await becomes("... the window's once the page has none", OF_WINDOW);
  await t.pageCall("menu", "insert", { ...withClose, tabs: true });
  await becomes("... has some again", OF_TAB);
  await t.page("setTimeout(() => location.reload(), 50); return 1");
  await becomes("... or once another page took its place", OF_WINDOW);
  t.check("bad role → invalid_args", (await t.call("menu", "setAppMenu", { menus: [{ name: "X", items: [{ role: "teleport" }] }] })).error?.code === "invalid_args");
  t.check("native icon", (await t.call("menu", "insert", { name: "Icons", items: [{ id: "i1", label: "Add", icon: { native: "add" } }] })).ok);
  t.check("setDockMenu", (await t.call("menu", "setDockMenu", { items: [{ id: "dock-new", label: "New Window" }] })).ok);
  t.check("page bridge: menu.items", (await t.pageCall("menu", "items") as any).ok);
  t.skip("popup / clicking an item (menuAction)", "needs a human click; popup tracks until dismissed");
};
