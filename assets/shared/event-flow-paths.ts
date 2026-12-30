import { slugPattern } from "./schemas/api-common";

export const EVENT_FLOW_SUFFIXES = {
  registration: "register",
  registrationConfirm: "register/confirm",
  proposal: "propose",
  proposalManage: "propose/manage",
  speakerManage: "propose/speaker",
  speakerPresentation: "propose/presentation",
  inviteDecline: "invite/decline",
} as const;

export type EventFlowKind = keyof typeof EVENT_FLOW_SUFFIXES;

const flowBySuffix = new Map<string, EventFlowKind>(
  Object.entries(EVENT_FLOW_SUFFIXES).map(([flow, suffix]) => [suffix, flow as EventFlowKind]),
);

export interface EventFlowPathContext {
  eventSlug: string;
  eventBasePath: string;
  flow: EventFlowKind;
}

/** An event's site path: its own base path, else `/events/{year}/{slug}/` from its start date. */
export function deriveEventBasePath(event: {
  slug: string;
  base_path?: string | null;
  starts_at?: string | null;
}): string {
  if (event.base_path) return event.base_path;
  if (event.starts_at) {
    const year = event.starts_at.substring(0, 4);
    if (/^\d{4}$/.test(year)) return `/events/${year}/${event.slug}/`;
  }
  return `/events/${event.slug}/`;
}

/** Builds one canonical event-flow path from the shared suffix registry. */
export function buildEventFlowPath(eventBasePath: string, flow: EventFlowKind): string {
  const base = eventBasePath.endsWith("/") ? eventBasePath : `${eventBasePath}/`;
  return `${base}${EVENT_FLOW_SUFFIXES[flow]}/`;
}

/**
 * Parses only the canonical event-flow paths owned by the platform. Both the
 * current year-scoped form and the legacy yearless form are supported. Other
 * event pages deliberately remain outside this parser and the Worker fallback.
 */
export function parseEventFlowPath(pathname: string): EventFlowPathContext | null {
  if (pathname.includes("%") || pathname.includes("\\")) return null;
  const segments = pathname.split("/").filter(Boolean);
  if (segments[0] !== "events") return null;

  // Try the yearless grammar first so a valid four-digit slug remains
  // reachable at /events/2026/register/. A year-scoped path has an extra
  // segment and therefore cannot accidentally match a known flow suffix.
  for (const slugIndex of [1, 2]) {
    if (slugIndex === 2 && !/^\d{4}$/.test(segments[1] ?? "")) continue;
    const eventSlug = segments[slugIndex];
    if (!eventSlug || !slugPattern.test(eventSlug)) continue;

    const suffix = segments.slice(slugIndex + 1).join("/");
    const flow = flowBySuffix.get(suffix);
    if (!flow) continue;

    return {
      eventSlug,
      eventBasePath: `/${segments.slice(0, slugIndex + 1).join("/")}/`,
      flow,
    };
  }
  return null;
}

/** Capability and management pages are private; the two public entry forms remain revalidatable. */
export function isPrivateEventFlowPath(pathname: string): boolean {
  if (legacyRegistrationManagePath(pathname)) return true;
  const flow = parseEventFlowPath(pathname)?.flow;
  return flow !== undefined && flow !== "registration" && flow !== "proposal";
}

export const EVENT_FLOW_SHELL_PATHS: Readonly<Record<EventFlowKind, string>> = {
  registration: "/_event-flow-shells/registration/",
  registrationConfirm: "/_event-flow-shells/registration-confirm/",
  proposal: "/_event-flow-shells/proposal/",
  proposalManage: "/_event-flow-shells/proposal-manage/",
  speakerManage: "/_event-flow-shells/speaker-manage/",
  speakerPresentation: "/_event-flow-shells/speaker-presentation/",
  inviteDecline: "/_event-flow-shells/invite-decline/",
};

/** Only the retired canonical management URL is retained, as a redirect entry point. */
export function legacyRegistrationManagePath(pathname: string): EventFlowPathContext | null {
  if (!/\/register\/manage\/?$/.test(pathname)) return null;
  const context = parseEventFlowPath(pathname.replace(/\/manage\/?$/, "/"));
  return context?.flow === "registration" ? context : null;
}
