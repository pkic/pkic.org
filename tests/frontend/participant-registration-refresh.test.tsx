import { afterEach, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import { render } from "preact";
import { ParticipantRegistration } from "../../assets/ts/components/events/ParticipantRegistration";
import { REGISTRATION_ID, EVENT } from "./helpers/participant-registration-fixtures";
import { FORMS, readResponse } from "./helpers/participant-registration-fixtures";

const editor = vi.hoisted(() => ({ refresh: null as null | (() => Promise<void>) }));
vi.mock("../../assets/ts/components/events/RegistrationFlow", () => ({
  RegistrationFlow: ({
    onProfileUpdated,
    data,
  }: {
    onProfileUpdated: () => Promise<void>;
    data: ReturnType<typeof readResponse>;
  }) => {
    editor.refresh = onProfileUpdated;
    return <p>{data.user.job_title}</p>;
  },
}));

afterEach(() => {
  render(null, document.body);
  document.body.innerHTML = "";
  window.history.replaceState({}, "", "/");
  window.dispatchEvent(new PopStateEvent("popstate"));
  vi.unstubAllGlobals();
  editor.refresh = null;
});

it("keeps the latest saved profile in the manage summary when refreshes finish out of order", async () => {
  vi.resetModules();
  window.history.replaceState(
    {},
    "",
    "/portal/#/events/pqc-2026/registrations/00000000-0000-4000-8000-000000000001?editRegistration=1",
  );

  const pending: Array<(response: Response) => void> = [];
  let initialRead = true;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes("/forms/placements/")) return Promise.resolve(Response.json(FORMS));
      if (initialRead) {
        initialRead = false;
        return Promise.resolve(Response.json(readResponse()));
      }
      return new Promise<Response>((resolve) => pending.push(resolve));
    }),
  );
  await act(async () => {
    render(
      <ParticipantRegistration registrationId={REGISTRATION_ID} eventId={EVENT.id} slug={EVENT.slug} />,
      document.body,
    );
  });
  await vi.waitFor(() => expect(editor.refresh).toBeTypeOf("function"));

  const older = editor.refresh!();
  const latest = editor.refresh!();
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  const response = (title: string) => {
    const data = readResponse();
    data.user.job_title = title;
    return Response.json(data);
  };
  const summary = document.body;
  await act(async () => {
    pending[1]!(response("Latest saved title"));
    await latest;
  });
  expect(summary.textContent).toContain("Latest saved title");
  await act(async () => {
    pending[0]!(response("Older saved title"));
    await older;
  });
  expect(summary.textContent).toContain("Latest saved title");
  expect(summary.textContent).not.toContain("Older saved title");
});

it("shows a payment under review without a confirmed place or another payment action", async () => {
  vi.resetModules();
  window.history.replaceState({}, "", "/events/2026/pqc-2026/manage/?token=manage-token");

  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) =>
      Promise.resolve(
        Response.json(
          String(input).includes("/forms/placements/")
            ? FORMS
            : readResponse({
                paymentUnderReview: true,
                dayWaitlist: [
                  {
                    dayDate: "2026-12-01",
                    status: "offered",
                    priorityLane: "general",
                    offerExpiresAt: "2026-11-30T09:00:00.000Z",
                  },
                ],
              }),
        ),
      ),
    ),
  );
  await act(async () => {
    render(
      <ParticipantRegistration registrationId={REGISTRATION_ID} eventId={EVENT.id} slug={EVENT.slug} />,
      document.body,
    );
  });
  await vi.waitFor(() => expect(document.body.textContent).toContain("payment is under review"));
  expect(document.body.textContent).not.toContain("Your registration is active and confirmed");
  expect([...document.querySelectorAll("a")].some((link) => link.textContent?.includes("Pay now"))).toBe(false);
});
