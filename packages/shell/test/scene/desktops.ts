// The desktops of Mission Control, which AppKit doesn't name: only for test/scene.
import { dlopen, FFIType, ptr, toArrayBuffer } from "bun:ffi";

const { i32, i64, ptr: p, void: none, u64 } = FFIType;

export async function moveToOtherDesktop(): Promise<unknown> {
	const cg = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", {
		CGSMainConnectionID: { args: [], returns: i32 },
		CGSCopyManagedDisplaySpaces: { args: [i32], returns: p },
		CGSMoveWindowsToManagedSpace: { args: [i32, p, u64], returns: none },
		CGWindowListCopyWindowInfo: { args: [i32, i32], returns: p },
	}).symbols;
	const cf = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", {
		CFPropertyListCreateData: { args: [p, p, i64, u64, p], returns: p },
		CFDataGetBytePtr: { args: [p], returns: p },
		CFDataGetLength: { args: [p], returns: i64 },
		CFNumberCreate: { args: [p, i64, p], returns: p },
		CFArrayCreate: { args: [p, p, i64, p], returns: p },
	}).symbols;
	const json = async (list: any) => {
		const data = cf.CFPropertyListCreateData(null, list, 100 as any, 0 as any, null)!; // XML
		const xml = Buffer.from(toArrayBuffer(cf.CFDataGetBytePtr(data)!, 0, Number(cf.CFDataGetLength(data))));
		const out = Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", "-"], { stdin: xml });
		return JSON.parse(out.stdout.toString());
	};
	const connection = cg.CGSMainConnectionID();
	const [display] = await json(cg.CGSCopyManagedDisplaySpaces(connection));
	const now = display["Current Space"].id64;
	const other = display.Spaces.find((s: any) => s.type === 0 && s.id64 !== now)?.id64;
	const mine = (await json(cg.CGWindowListCopyWindowInfo(17, 0))).find((w: any) => w.kCGWindowOwnerPID === process.pid && w.kCGWindowLayer === 0);
	if (!other || !mine) return { now, other, mine };
	const number = cf.CFNumberCreate(null, 4 as any, ptr(new BigInt64Array([BigInt(mine.kCGWindowNumber)])));
	cg.CGSMoveWindowsToManagedSpace(connection, cf.CFArrayCreate(null, ptr(new BigUint64Array([BigInt(number as any)])), 1 as any, null), BigInt(other) as any);
	return { now, other };
}
