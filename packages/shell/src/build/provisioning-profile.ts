// The provisioning profile of a signed macOS app (Apple's TN3125). It's what allows the restricted entitlements:
// push notifications, Associated Domains, the app's own identifier. macOS kills at launch an app that has one its
// profile doesn't allow, with nothing on screen, so what can be known of it is said by the build.
import { $ } from "bun";

export const ASSOCIATED_DOMAINS = "com.apple.developer.associated-domains";
export const APS_ENVIRONMENT = "com.apple.developer.aps-environment";
export const APPLICATION_IDENTIFIER = "com.apple.application-identifier";

export const isRestricted = (entitlement: string) =>
  entitlement.startsWith("com.apple.developer.") || entitlement === APPLICATION_IDENTIFIER || entitlement === "keychain-access-groups";

/** Known for sure to keep an app from starting without a profile that allows them. The build only warns of the others. */
export const NEEDS_PROFILE = [ASSOCIATED_DOMAINS, APS_ENVIRONMENT, APPLICATION_IDENTIFIER];

export interface ProvisioningProfile {
  name: string;
  expires: Date;
  /** SHA-1 of the certificates it goes with, as `security find-identity` prints them. */
  certificates: string[];
  /** What it allows. */
  entitlements: Record<string, unknown>;
}

const text = (xml: string, key: string, type: string) => new RegExp(`<key>${key}</key>\\s*<${type}>([^<]*)</${type}>`).exec(xml)?.[1];

/** `plist`: the profile without its signature. */
export function parseProfile(plist: string, entitlements: Record<string, unknown>): ProvisioningProfile {
  const certificates = /<key>DeveloperCertificates<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? "";
  return {
    name: text(plist, "Name", "string") ?? "",
    expires: new Date(text(plist, "ExpirationDate", "date") ?? NaN),
    certificates: [...certificates.matchAll(/<data>([^<]*)<\/data>/g)].map((m) =>
      new Bun.CryptoHasher("sha1").update(Buffer.from(m[1]!, "base64")).digest("hex").toUpperCase()),
    entitlements,
  };
}

/** `work`: a folder for the build's own files. */
export async function readProfile(file: string, work: string): Promise<ProvisioningProfile> {
  const run = async (...argv: string[]) => {
    const { exitCode, stdout, stderr } = await $`${argv}`.nothrow().quiet();
    // plutil says on stdout what it refuses.
    if (exitCode !== 0) throw new Error(`sign.provisioningProfile: ${file} isn't a provisioning profile, or can't be read: ${`${stderr}${stdout}`.trim()}`);
    return stdout.toString();
  };
  const plist = `${work}/profile.plist`, entitlements = `${work}/profile-entitlements.plist`;
  const decoded = await run("security", "cms", "-D", "-i", file);
  await Bun.write(plist, decoded);
  // On their own before JSON: macOS 15's plutil writes none from a file that has a date, even outside of what it extracts.
  await run("plutil", "-extract", "Entitlements", "xml1", "-o", entitlements, plist);
  return parseProfile(decoded, JSON.parse(await run("plutil", "-convert", "json", "-o", "-", entitlements)));
}

/** The profile's app identifier, for this app: `ABCDE12345.com.example.app`, a wildcard filled in. undefined: it's another app's. */
export function applicationIdentifier(profile: ProvisioningProfile, identifier: string): string | undefined {
  const allowed = profile.entitlements[APPLICATION_IDENTIFIER];
  if (typeof allowed !== "string") return;
  const dot = allowed.indexOf(".");
  const pattern = allowed.slice(dot + 1);
  const mine = pattern.endsWith("*") ? identifier.startsWith(pattern.slice(0, -1)) : identifier === pattern;
  return mine ? `${allowed.slice(0, dot)}.${identifier}` : undefined;
}

/** Why macOS would refuse to start `identifier` signed with this profile. `certificate`: the SHA-1 it's signed with, when it's known. */
export function profileProblem(profile: ProvisioningProfile, identifier: string, certificate?: string, now = new Date()): string | undefined {
  const named = `the provisioning profile "${profile.name}"`;
  if (profile.expires <= now) return `${named} expired on ${profile.expires.toISOString().slice(0, 10)}. Generate it again in your Apple developer account`;
  if (profile.entitlements[APPLICATION_IDENTIFIER] === undefined) return `${named} isn't for a Mac app`;
  if (!applicationIdentifier(profile, identifier)) return `${named} is for ${profile.entitlements[APPLICATION_IDENTIFIER]}, and this app is ${identifier}`;
  if (certificate && !profile.certificates.includes(certificate.toUpperCase()))
    return `${named} doesn't go with the certificate this app is signed with (${certificate}). Edit the profile in your Apple developer account to add it, or sign with the one it has`;
}
