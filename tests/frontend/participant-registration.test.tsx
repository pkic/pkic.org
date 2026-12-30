// @vitest-environment jsdom
/** The attendee's registration summary, editing, day changes, and cancellation. */
import { act } from "preact/test-utils";
import { describe, expect, it, vi } from "vitest";
import { eventFormsResponseSchema } from "../../assets/shared/schemas/forms";
import { registrationManageSchema } from "../../assets/shared/schemas/registration";
import { readResponse, FORMS } from "./helpers/participant-registration-fixtures";
import { installApi, mount, click, button, facts, settle } from "./helpers/participant-registration-harness";
import { confirmationButton, openConfirmation } from "./helpers/confirm-dialog";

describe("ParticipantRegistration", () => {
  it.each([
    { status: "registered", reason: null, labels: ["Cancel my registration…", "I did not request this registration…"] },
    {
      status: "pending_email_confirmation",
      reason: null,
      labels: ["Resend confirmation email", "Cancel my registration…", "I did not request this registration…"],
    },
    { status: "cancelled", reason: "self", labels: ["Restore registration"] },
    { status: "cancelled", reason: "unauthorized_registration", labels: [] },
  ] as const)("offers only applicable record commands for $status/$reason", async ({ status, reason, labels }) => {
    installApi(
      readResponse({ registration: { ...readResponse().registration, status, cancellation_reason_code: reason } }),
    );
    const container = await mount();
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Registration actions"]');
    if (labels.length === 0) {
      expect(trigger).toBeNull();
      return;
    }
    await click(trigger);
    expect([...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim())).toEqual(
      labels,
    );
  });

  it("places the unauthorized-registration action in the record menu", async () => {
    installApi();
    const container = await mount();
    expect(button(container, "I did not request this registration…")).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Registration actions"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.closest(".pk-panel__header")).not.toBeNull();
    await click(trigger);
    const report = button(container, "I did not request this registration…");
    expect(report?.getAttribute("role")).toBe("menuitem");
  });

  it("opens read-only, with the registration's details as a description list", async () => {
    installApi(readResponse({ shareUrl: "https://example.test/r/SHARE1" }));
    const container = await mount();

    expect(container.querySelectorAll("input:not([type=file]), select, textarea")).toHaveLength(0);
    expect(container.querySelector(".pk-panel__header")?.textContent).toContain("Registration");
    expect(facts(container)).toMatchObject({
      Name: "Ada Lovelace",
      "Email address": expect.stringContaining("ada@example.test"),
      Representation: "Analytical Engines · Engineer",
      "Dietary requirements": "Vegetarian",
    });
    // A confirmed address carries a tick after it instead of a separate "Email confirmed" line.
    expect(container.querySelector(".pk-verified-value__mark")?.textContent).toBe("confirmed");
    expect(container.textContent).not.toContain("Email confirmed");
    // A normal registration needs no "Registered" badge: the days below already say it.
    expect(container.textContent).not.toContain("Registered");
    // The confirmed-days summary already states each day; the fact list does not repeat it.
    expect(facts(container)).not.toHaveProperty("Day 1");
    expect(button(container, "Edit details")?.classList.contains("pk-btn--primary")).toBe(true);
    expect(button(container, "Save changes")).toBeNull();
    // Each day is a card with its state in words and the change it allows.
    // The shared day summary states the days in words, grouped by what they amount to.
    const summary = container.querySelector('[aria-label="Your registration, day by day"]');
    expect(summary?.textContent).toContain("In-person");
    expect(button(container, "Change my days")).not.toBeNull();
    expect(button(container, "Can't make it in person?")).toBeNull();
    // The personal link and colleague invitations live together on Share & Invite.
    expect(button(container, "Copy link")).toBeNull();
    expect(button(container, "Cancel my registration…")).toBeNull();
  });

  it("swaps the read view for the form on Edit, and Discard resets the draft and returns", async () => {
    const requests = installApi();
    const container = await mount();

    await click(button(container, "Edit details"));
    const lastName = container.querySelector<HTMLInputElement>('input[name="lastName"]');
    expect(lastName?.value).toBe("Lovelace");
    expect(button(container, "Save changes")?.type).toBe("submit");
    expect(button(container, "Save changes")?.classList.contains("pk-btn--primary")).toBe(true);
    expect(button(container, "Discard changes")).not.toBeNull();
    expect(button(container, "Cancel my registration…")).toBeNull();

    await act(async () => {
      lastName!.value = "Byron";
      lastName!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button(container, "Discard changes"));

    await vi.waitFor(() => expect(button(container, "Edit details")).not.toBeNull());
    expect(container.querySelectorAll("input:not([type=file]), select, textarea")).toHaveLength(0);
    expect(facts(container)["Name"]).toBe("Ada Lovelace");
    await click(button(container, "Edit details"));
    expect(container.querySelector<HTMLInputElement>('input[name="lastName"]')?.value).toBe("Lovelace");
    expect(requests.some(({ method }) => method === "PATCH")).toBe(false);
  });

  it("shows organization and job title read-only from the identity, with where to manage them", async () => {
    installApi(readResponse({ canChangeIdentity: false }));
    const container = await mount();

    await click(button(container, "Edit details"));
    expect(container.querySelector('input[name="organizationName"], input[name="jobTitle"]')).toBeNull();
    expect(facts(container)).toMatchObject({ Representation: "Analytical Engines · Engineer" });
    const manage = Array.from(container.querySelectorAll("a")).find((link) => link.textContent === "Manage identities");
    expect(manage?.getAttribute("href")).toBe("/portal/#/users/current");
  });

  it("names an organization awaiting staff review instead of showing Personal", async () => {
    installApi(
      readResponse({
        user: { ...readResponse().user, organization_name: null, job_title: "Engineer" },
        pendingOrganizationName: "Analytical Engines",
      }),
    );
    const container = await mount();

    expect(facts(container)).toMatchObject({ Representation: "Analytical Engines · Engineer · awaiting review" });
  });

  it("preserves the registration update draft through browser Back and Forward", async () => {
    const requests = installApi();
    const container = await mount();
    await click(button(container, "Edit details"));
    const lastName = container.querySelector<HTMLInputElement>('input[name="lastName"]')!;
    await act(() => {
      lastName.value = "Draft name";
      lastName.dispatchEvent(new Event("input", { bubbles: true }));
      history.back();
    });
    await vi.waitFor(() => expect(button(container, "Edit details")).not.toBeNull());
    await act(() => history.forward());
    await vi.waitFor(() => expect(button(container, "Save changes")).not.toBeNull());
    expect(container.querySelector<HTMLInputElement>('input[name="lastName"]')!.value).toBe("Draft name");
    expect(requests.some(({ method }) => method === "PATCH")).toBe(false);
    await click(button(container, "Discard changes"));
    await vi.waitFor(() => expect(button(container, "Edit details")).not.toBeNull());
  });

  it("saves through the shared contract and returns to the read view with the outcome", async () => {
    const requests = installApi();
    const container = await mount();

    await click(button(container, "Edit details"));
    const lastName = container.querySelector<HTMLInputElement>('input[name="lastName"]');
    await act(async () => {
      lastName!.value = "Byron";
      lastName!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle();
    await settle();

    const patch = requests.find(({ method }) => method === "PATCH");
    expect(registrationManageSchema.parse(patch?.body)).toMatchObject({
      action: "update",
      lastName: "Byron",
      dayAttendance: [{ dayDate: "2026-12-01", attendanceType: "in_person" }],
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Registration updated."));
    expect(container.querySelectorAll("input:not([type=file]), select, textarea")).toHaveLength(0);
  });

  it.each(["on_demand", "in_person"])(
    "cancels unlimited %s attendance only after confirmation without promising a waiting-list handoff",
    async (attendanceType) => {
      const data = readResponse();
      data.eventDays[0]!.inPersonCapacity = null;
      data.eventDays[0]!.attendanceOptions = data.eventDays[0]!.attendanceOptions.map((option) => ({
        ...option,
        spotsRemainingPercent: null,
      }));
      data.dayAttendance[0]!.attendanceType = attendanceType;
      const requests = installApi(data);
      const container = await mount();

      await click(await recordAction(container, "Cancel my registration…"));
      expect(openConfirmation()?.textContent).toContain("Cancel your registration?");
      expect(openConfirmation()?.textContent).toContain("restore");
      expect(openConfirmation()?.textContent).not.toContain("waiting list");
      expect(container.textContent).not.toContain("goes to someone on the waiting list");
      await click(confirmationButton("Keep registration"));
      expect(openConfirmation()).toBeNull();
      expect(requests.some(({ method }) => method === "PATCH")).toBe(false);

      await click(await recordAction(container, "Cancel my registration…"));
      await click(confirmationButton("Cancel registration"));
      await settle();

      const patches = requests.filter(({ method }) => method === "PATCH");
      expect(patches).toHaveLength(1);
      expect(registrationManageSchema.parse(patches[0]?.body)).toEqual({ action: "cancel" });
    },
  );

  it("offers restore in the record menu for a cancelled registration and nothing to edit or cancel", async () => {
    const requests = installApi(
      readResponse({
        registration: { ...readResponse().registration, status: "cancelled", cancellation_reason_code: "self" },
      }),
    );
    const container = await mount();

    expect(button(container, "Edit details")).toBeNull();
    expect(button(container, "Cancel my registration…")).toBeNull();
    expect(button(container, "Can't make it in person?")).toBeNull();
    expect(button(container, "I did not request this registration…")).toBeNull();
    const restore = await recordAction(container, "Restore registration");
    expect(restore?.getAttribute("role")).toBe("menuitem");
    await click(restore);
    expect(registrationManageSchema.parse(requests.find(({ method }) => method === "PATCH")?.body)).toEqual({
      action: "update",
    });
  });

  it("claims offered day spots from the read view", async () => {
    const requests = installApi(
      readResponse({
        dayWaitlist: [
          {
            dayDate: "2026-12-01",
            status: "offered",
            priorityLane: "general",
            offerExpiresAt: "2026-12-02T10:00:00.000Z",
          },
        ],
      }),
    );
    const container = await mount();

    await click(button(container, "Claim place"));
    expect(registrationManageSchema.parse(requests.find(({ method }) => method === "PATCH")?.body)).toEqual({
      action: "update",
      dayAttendance: [{ dayDate: "2026-12-01", attendanceType: "in_person" }],
      claimDayWaitlistOffers: ["2026-12-01"],
    });
  });
  it("keeps the offered day available for recovery when a claim is refused", async () => {
    const requests = installApi(
      readResponse({
        dayWaitlist: [
          {
            dayDate: "2026-12-01",
            status: "offered",
            priorityLane: "general",
            offerExpiresAt: "2026-12-02T10:00:00.000Z",
          },
        ],
      }),
      {
        refusePatch: {
          error: { code: "DAY_OFFER_EXPIRED", message: "This offer has expired. Refresh your registration." },
        },
      },
    );
    const container = await mount();
    await click(button(container, "Claim place"));
    expect(container.textContent).toContain("This offer has expired");
    expect(container.textContent).not.toContain("The seat is yours");
    expect(button(container, "Claim place")).not.toBeNull();
    expect(
      registrationManageSchema.parse(requests.find(({ method }) => method === "PATCH")?.body).claimDayWaitlistOffers,
    ).toEqual(["2026-12-01"]);
  });

  it("reports an unauthorized registration only after confirmation", async () => {
    const requests = installApi();
    const container = await mount();
    await click(await recordAction(container, "I did not request this registration…"));
    await vi.waitFor(() => expect(openConfirmation()?.textContent).toContain("Notify the event organizer"));
    expect(requests.some(({ method }) => method === "PATCH")).toBe(false);
    await click(confirmationButton("Keep registration"));
    expect(requests.some(({ method }) => method === "PATCH")).toBe(false);
    await click(await recordAction(container, "I did not request this registration…"));
    await click(confirmationButton("Report unauthorized registration"));
    expect(registrationManageSchema.parse(requests.find(({ method }) => method === "PATCH")?.body).action).toBe(
      "report_unauthorized",
    );
    expect(container.textContent).toContain("Report received");
  });

  it("groups identical confirmed days into one line and marks a waiting day apart", async () => {
    const day = readResponse().eventDays[0]!;
    installApi(
      readResponse({
        eventDays: [day, { ...day, dayDate: "2026-12-02" }, { ...day, dayDate: "2026-12-03" }],
        dayAttendance: [
          { dayDate: "2026-12-01", attendanceType: "in_person", label: null },
          { dayDate: "2026-12-02", attendanceType: "in_person", label: null },
          { dayDate: "2026-12-03", attendanceType: "in_person", label: null },
        ],
        dayWaitlist: [{ dayDate: "2026-12-03", status: "waiting", priorityLane: "general", offerExpiresAt: null }],
      }),
    );
    const container = await mount();
    const rows = [...container.querySelectorAll<HTMLElement>(".pk-day-status__row")];
    expect(rows.map((row) => row.dataset.kind)).toEqual(["waiting", "confirmed"]);
    expect(rows[0]!.textContent).toContain("On the waiting list: In-person");
  });

  it("keeps a waiting day in the queue when the days are saved unchanged", async () => {
    const day = readResponse().eventDays[0]!;
    const requests = installApi(
      readResponse({
        eventDays: [day, { ...day, dayDate: "2026-12-02" }],
        dayAttendance: [
          { dayDate: "2026-12-01", attendanceType: "in_person", label: null },
          { dayDate: "2026-12-02", attendanceType: "in_person", label: null },
        ],
        dayWaitlist: [{ dayDate: "2026-12-02", status: "waiting", priorityLane: "general", offerExpiresAt: null }],
      }),
    );
    const container = await mount();
    await click(button(container, "Change my days"));
    await act(async () => {
      container
        .querySelector("form.pk-reg-days__form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle();
    // In-person stays selected for the waiting day, which the server keeps at its queue position.
    expect(registrationManageSchema.parse(requests.find(({ method }) => method === "PATCH")?.body)).toMatchObject({
      dayAttendance: [
        { dayDate: "2026-12-01", attendanceType: "in_person" },
        { dayDate: "2026-12-02", attendanceType: "in_person" },
      ],
    });
  });

  it("confirms released seats once, preserves the draft on refusal, and keeps other days", async () => {
    const day = readResponse().eventDays[0]!;
    const requests = installApi(
      readResponse({
        eventDays: [day, { ...day, dayDate: "2026-12-02" }],
        dayAttendance: [
          { dayDate: "2026-12-01", attendanceType: "in_person", label: null },
          { dayDate: "2026-12-02", attendanceType: "in_person", label: null },
        ],
      }),
    );
    const container = await mount();
    await click(button(container, "Change my days"));
    await click(container.querySelector('input[name="dayAttendance.2026-12-01"][value="on_demand"]'));
    await click(button(container, "Save my days"));
    expect(openConfirmation()?.textContent).toContain("waiting list");
    expect(openConfirmation()?.textContent).toContain("Dec 1");
    expect(requests.some(({ method }) => method === "PATCH")).toBe(false);
    await click(confirmationButton("Keep editing"));
    expect(
      container.querySelector<HTMLInputElement>('input[name="dayAttendance.2026-12-01"][value="on_demand"]')?.checked,
    ).toBe(true);
    await click(button(container, "Save my days"));
    await click(confirmationButton("Release seats and save"));
    await settle();
    expect(registrationManageSchema.parse(requests.find(({ method }) => method === "PATCH")?.body)).toEqual({
      action: "update",
      dayAttendance: [
        { dayDate: "2026-12-01", attendanceType: "on_demand" },
        { dayDate: "2026-12-02", attendanceType: "in_person" },
      ],
    });
    expect(requests.filter(({ method }) => method === "PATCH")).toHaveLength(1);
  });

  it("uses the same seat-release confirmation when attendance changes in the full editor", async () => {
    const requests = installApi();
    const container = await mount();
    await click(button(container, "Edit details"));
    await click(container.querySelector('input[name="dayAttendance.2026-12-01"][value="on_demand"]'));
    await click(button(container, "Save changes"));
    expect(openConfirmation()?.textContent).toContain("waiting list");
    await click(confirmationButton("Keep editing"));
    expect(requests.some(({ method }) => method === "PATCH")).toBe(false);
    expect(container.querySelector<HTMLInputElement>('input[value="on_demand"]')?.checked).toBe(true);
    await click(button(container, "Save changes"));
    await click(confirmationButton("Release seats and save"));
    expect(
      registrationManageSchema.parse(requests.find(({ method }) => method === "PATCH")?.body).dayAttendance,
    ).toEqual([{ dayDate: "2026-12-01", attendanceType: "on_demand" }]);
  });

  it("updates unlimited in-person attendance without a seat-release warning", async () => {
    const data = readResponse();
    data.eventDays[0]!.inPersonCapacity = null;
    data.eventDays[0]!.attendanceOptions[0]!.spotsRemainingPercent = null;
    const requests = installApi(data);
    const container = await mount();
    await click(button(container, "Change my days"));
    await click(container.querySelector('input[name="dayAttendance.2026-12-01"][value="on_demand"]'));
    expect(container.textContent).not.toContain("next person on the waiting list");
    await click(button(container, "Save my days"));
    expect(openConfirmation()).toBeNull();
    expect(registrationManageSchema.parse(requests.find(({ method }) => method === "PATCH")?.body)).toEqual({
      action: "update",
      dayAttendance: [{ dayDate: "2026-12-01", attendanceType: "on_demand" }],
    });
  });

  it("confirms releasing a custom physical option", async () => {
    const day = readResponse().eventDays[0]!;
    const requests = installApi(
      readResponse({
        eventDays: [
          {
            ...day,
            attendanceOptions: [
              { value: "moon_base", label: "Moon base", accessMode: "physical", spotsRemainingPercent: 100 },
              { value: "live_lounge", label: "Live lounge", accessMode: "remote" },
            ],
          },
        ],
        dayAttendance: [{ dayDate: "2026-12-01", attendanceType: "moon_base", optionLabel: "Moon base", label: null }],
      }),
    );
    const container = await mount();
    await click(button(container, "Change my days"));
    await click(container.querySelector('input[name="dayAttendance.2026-12-01"][value="live_lounge"]'));
    await click(button(container, "Save my days"));
    expect(openConfirmation()?.textContent).toContain("waiting list");
    await click(confirmationButton("Release seats and save"));
    await settle();
    expect(registrationManageSchema.parse(requests.find(({ method }) => method === "PATCH")?.body)).toEqual({
      action: "update",
      dayAttendance: [{ dayDate: "2026-12-01", attendanceType: "live_lounge" }],
    });
  });

  it.each(["days", "details"])(
    "treats giving up the only day as cancelling from the %s editor, behind the same confirmation",
    async (editor) => {
      const data = readResponse();
      const requests = installApi(data, {
        forms: eventFormsResponseSchema.parse({ ...FORMS, eventDays: data.eventDays }),
      });
      const container = await mount();

      if (editor === "days") {
        await click(button(container, "Change my days"));
        await click(container.querySelector('input[name="dayAttendance.2026-12-01"][value=""]'));
        await click(button(container, "Save my days"));
      } else {
        await click(button(container, "Edit details"));
        await click(container.querySelector<HTMLInputElement>('input[name^="dayAttendance."][value=""]'));
        await act(() => {
          container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        });
      }
      await settle();
      expect(openConfirmation()?.textContent).toContain("Cancel your registration?");
      await click(confirmationButton("Keep registration"));
      expect(requests.some(({ method }) => method === "PATCH")).toBe(false);
    },
  );

  // A speaker whose registration the talk's acceptance created has answered
  // none of the event's questions. Saving the details asks them, on the
  // question itself, rather than failing with a request-level 400.
  const countryQuestion = eventFormsResponseSchema.parse({
    ...FORMS,
    form: {
      ...FORMS.form,
      fields: [{ ...FORMS.form!.fields[0], key: "country", label: "Country", required: true }],
    },
  });

  async function submitDetails(container: HTMLElement): Promise<void> {
    await click(button(container, "Edit details"));
    await act(async () => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle();
  }

  it("marks an unanswered required question on the question and sends nothing", async () => {
    const requests = installApi(
      readResponse({ registration: { ...readResponse().registration, custom_answers: null } }),
      {
        forms: countryQuestion,
      },
    );
    const container = await mount();

    await submitDetails(container);

    expect(container.querySelector('[data-field-error="country"]')?.textContent).toBe("Country is required");
    expect(container.querySelector("#custom-country")?.getAttribute("aria-invalid")).toBe("true");
    expect(requests.some(({ method }) => method === "PATCH")).toBe(false);
  });

  it("puts the server's refusal of a question on that question, with its sentence above the form", async () => {
    installApi(readResponse({ registration: { ...readResponse().registration, custom_answers: { country: "NL" } } }), {
      forms: countryQuestion,
      refusePatch: {
        error: {
          code: "VALIDATION_ERROR",
          message: "Answer the highlighted questions.",
          details: { fieldErrors: { country: ["Country must be a country code"] } },
        },
      },
    });
    const container = await mount();

    await submitDetails(container);
    await settle();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Answer the highlighted questions.");
    expect(container.querySelector('[data-field-error="country"]')?.textContent).toBe("Country must be a country code");
  });
});

async function recordAction(container: HTMLElement, label: string): Promise<HTMLButtonElement | null> {
  await click(container.querySelector<HTMLButtonElement>('button[aria-label="Registration actions"]'));
  return button(container, label);
}
