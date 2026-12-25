import { slice, startsWith } from "../native_methods";

export function getGrantCandidates(grant: string): string[] {
  if (startsWith(grant, "GM.")) {
    return [grant, `GM_${slice(grant, 3)}`];
  }
  if (startsWith(grant, "GM_")) {
    return [grant, `GM.${slice(grant, 3)}`];
  }
  return [grant];
}
