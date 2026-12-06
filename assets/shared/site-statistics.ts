import { formatNumber } from "./format-number";
import type { PortalLoginFact } from "./schemas/portal-login-copy";

/** The same consortium figures appear on the home page and portal sign-in. */
export function siteStatistics(
  workingGroupCount: number,
  memberCount?: number,
): Array<PortalLoginFact & { href: string }> {
  return [
    {
      value: memberCount === undefined ? "—" : formatNumber(memberCount),
      label: "Members",
      memberCount: "all",
      href: "/members/",
    },
    { value: "~1K", label: "Representatives", href: "/members/" },
    { value: formatNumber(workingGroupCount), label: "Working Groups", href: "/wg/" },
  ];
}
