import { analyzeTemplateReferences } from "../functions/_lib/email/template-references";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { formatDateTimeInZone } from "../assets/shared/format-date";
import { emailInstant, emailMarkdownText } from "../functions/_lib/email/plain-text";
import {
  EMAIL_TEMPLATE_RENDER_MAX_EXPANSIONS,
  compileSimpleTemplate,
  renderEmail,
  renderSubject,
  unresolvedTemplateTokens,
} from "../functions/_lib/email/render";

function expectRenderLimit(action: () => unknown): void {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toMatchObject({ code: "EMAIL_TEMPLATE_RENDER_LIMIT_EXCEEDED", status: 422 });
}

describe("meeting email clock", () => {
  const toLocaleString = Date.prototype.toLocaleString;
  beforeEach(() => {
    vi.spyOn(Date.prototype, "toLocaleString").mockImplementation(function (this: Date, locales, options) {
      return toLocaleString.call(this, locales ?? "en-US", options);
    });
  });
  afterEach(() => vi.restoreAllMocks());
  it.each([
    ["2026-03-28T08:00:00.000Z", "09:00"],
    ["2026-03-29T07:00:00.000Z", "09:00"],
  ])("renders the named meeting clock across daylight saving for %s", async (instant, time) => {
    const data = JSON.parse(JSON.stringify({ startsAt: emailInstant(instant, "Europe/Amsterdam") }));
    for (const mode of ["markdown", "html", "text"] as const) {
      const result = await renderEmail("Meeting: {{startsAt}}", data, "{{{body_html}}}", mode);
      expect(result.text).toContain(`${time} Amsterdam time`);
      expect(result.text).not.toContain(instant);
      expect(result.html).not.toContain("[object Object]");
    }
    expect(renderSubject("Meeting: {{startsAt}}", "Meeting", data)).toContain(`${time} Amsterdam time`);
    expect(data.startsAt).toEqual(emailInstant(instant, "Europe/Amsterdam"));
  });
  it.each([
    ["2026-03-28T00:30:00.000Z", "17:30", "01:30", "08:30", "11:30"],
    ["2026-03-29T00:30:00.000Z", "17:30", "01:30", "08:30", "11:30"],
    ["2026-03-30T00:30:00.000Z", "17:30", "02:30", "08:30", "11:30"],
    ["2026-06-01T00:30:00.000Z", "17:30", "02:30", "08:30", "10:30"],
  ])("renders regional clocks and calendar dates from %s", async (instant, pacific, europe, asia, sydney) => {
    const data = { startsAt: emailInstant(instant, "Europe/Amsterdam") };
    const result = await renderEmail("{{startsAt}}", data, "{{{body_html}}}", "text");
    for (const [zone, time] of [
      ["America/Los_Angeles", pacific],
      ["Europe/Amsterdam", europe],
      ["Asia/Singapore", asia],
      ["Australia/Sydney", sydney],
    ]) {
      const clock = formatDateTimeInZone(instant, zone!);
      expect(clock).toContain(time);
      expect(result.text).toContain(clock);
    }
    expect(result.text.match(/Amsterdam time/g)).toHaveLength(1);
    expect(result.text).toContain(formatDateTimeInZone(instant, "America/New_York"));
    // Pacific is on the previous calendar day, while Asia-Pacific is on the UTC day.
    expect(result.text).not.toContain(instant);
  });
  it("renders an explicitly known recipient zone before the scheduled zone", () => {
    const instant = "2026-12-01T00:30:00.000Z";
    const subject = renderSubject("{{startsAt}}", "Meeting", {
      startsAt: emailInstant(instant, "Europe/Amsterdam", "Asia/Tokyo"),
    });
    expect(subject).toBe(
      `${formatDateTimeInZone(instant, "Asia/Tokyo")} / ${formatDateTimeInZone(instant, "Europe/Amsterdam")}`,
    );
  });
});

describe("email template engine (compileSimpleTemplate)", () => {
  it("finds long unresolved loop tokens and deduplicates them across rendered outputs", () => {
    const token = `{{${"missing".repeat(100)}}}`;
    const output = compileSimpleTemplate(`{{#each rows}}${token}{{/each}}`, { rows: [{}, {}] });
    expect(unresolvedTemplateTokens(output, token, "{{short}}", "{{short}}")).toEqual([token, "{{short}}"]);
    expect(unresolvedTemplateTokens("No placeholders", "{unclosed")).toEqual([]);
  });

  it("collects condition operands and loop-scoped expressions from branches that may never run", () => {
    const analysis = analyzeTemplateReferences(
      '{{#if eq missing "literal words"}}Yes{{/if}}{{#unless absent}}No{{/unless}}{{#each customAnswerRows}}{{#if and label firstName}}{{this.missing}}{{@index}}{{/if}}{{/each}}',
    );
    expect(analysis.invalidTokens).toEqual([]);
    expect(analysis.references.map(({ name, collection }) => [name, collection])).toEqual([
      ["missing", null],
      ["absent", null],
      ["customAnswerRows", null],
      ["label", "customAnswerRows"],
      ["firstName", "customAnswerRows"],
      ["this.missing", "customAnswerRows"],
      ["@index", "customAnswerRows"],
    ]);
    expect(analyzeTemplateReferences("{{#if firstName}}{{#unless lastName}}x{{/if}}").invalidTokens).not.toHaveLength(
      0,
    );
  });

  describe("variable substitution", () => {
    it("continues fragment blockquotes only in Markdown mode", () => {
      const template = "> **{{author}}:** {{body}}";
      const data = { author: "Reviewer", body: "First concern\r\n\r\nSecond paragraph" };
      expect(compileSimpleTemplate(template, data, "markdown")).toBe(
        "> **Reviewer:** First concern\n> \n> Second paragraph",
      );
      const literal = "> **Reviewer:** First concern\r\n\r\nSecond paragraph";
      expect(compileSimpleTemplate(template, data)).toBe(literal);
      expect(compileSimpleTemplate(template, data, "text")).toBe(literal);
      expect(compileSimpleTemplate(template, data, "html")).toBe(literal);
    });

    it("replaces simple variables", () => {
      const result = compileSimpleTemplate("Hello {{name}}", { name: "Alice" });
      expect(result).toBe("Hello Alice");
    });

    it("replaces multiple variables", () => {
      const result = compileSimpleTemplate("{{greeting}} {{name}}, welcome to {{event}}", {
        greeting: "Welcome",
        name: "Bob",
        event: "PKI Summit",
      });
      expect(result).toBe("Welcome Bob, welcome to PKI Summit");
    });

    it("leaves unresolved placeholders as-is", () => {
      const result = compileSimpleTemplate("Hello {{name}}, your code is {{code}}", { name: "Charlie" });
      expect(result).toBe("Hello Charlie, your code is {{code}}");
    });

    it("handles null/undefined variables gracefully", () => {
      const result = compileSimpleTemplate("Value: {{missing}}", { missing: null });
      expect(result).toBe("Value: {{missing}}");
    });

    it("converts non-string values to strings", () => {
      const result = compileSimpleTemplate("Count: {{num}}, Active: {{bool}}", {
        num: 42,
        bool: true,
      });
      expect(result).toBe("Count: 42, Active: true");
    });
  });

  describe("if conditionals (truthy check)", () => {
    it("renders if block when variable is truthy", () => {
      const result = compileSimpleTemplate("{{#if confirmed}}You are confirmed{{/if}}", {
        confirmed: true,
      });
      expect(result).toBe("You are confirmed");
    });

    it("skips if block when variable is falsy", () => {
      const result = compileSimpleTemplate("{{#if confirmed}}Confirmed{{/if}}", {
        confirmed: false,
      });
      expect(result).toBe("");
    });

    it("treats empty string as falsy", () => {
      const result = compileSimpleTemplate("{{#if status}}Active{{/if}}", { status: "" });
      expect(result).toBe("");
    });

    it("treats '0' as falsy", () => {
      const result = compileSimpleTemplate("{{#if count}}Has items{{/if}}", { count: "0" });
      expect(result).toBe("");
    });

    it("treats 'false' string as falsy", () => {
      const result = compileSimpleTemplate("{{#if flag}}True{{/if}}", { flag: "false" });
      expect(result).toBe("");
    });

    it("supports else block", () => {
      const result = compileSimpleTemplate("{{#if vip}}VIP access{{else}}Standard access{{/if}}", {
        vip: false,
      });
      expect(result).toBe("Standard access");
    });

    it("prefers if block over else when truthy", () => {
      const result = compileSimpleTemplate("{{#if attending}}Will attend{{else}}Cannot attend{{/if}}", {
        attending: true,
      });
      expect(result).toBe("Will attend");
    });
  });

  describe("unless conditional", () => {
    it("renders unless block when variable is falsy", () => {
      const result = compileSimpleTemplate("{{#unless cancelled}}Event is happening{{/unless}}", {
        cancelled: false,
      });
      expect(result).toBe("Event is happening");
    });

    it("skips unless block when variable is truthy", () => {
      const result = compileSimpleTemplate("{{#unless cancelled}}Event on{{/unless}}", {
        cancelled: true,
      });
      expect(result).toBe("");
    });
  });

  describe("comparison operators", () => {
    describe("eq (equal)", () => {
      it("renders if strings match", () => {
        const result = compileSimpleTemplate('{{#if eq status "confirmed"}}Confirmed{{/if}}', {
          status: "confirmed",
        });
        expect(result).toBe("Confirmed");
      });

      it("does not render if strings differ", () => {
        const result = compileSimpleTemplate('{{#if eq status "confirmed"}}Yes{{/if}}', {
          status: "pending",
        });
        expect(result).toBe("");
      });

      it("supports else block", () => {
        const result = compileSimpleTemplate('{{#if eq attendance "remote"}}Online{{else}}In-person{{/if}}', {
          attendance: "remote",
        });
        expect(result).toBe("Online");
      });
    });

    describe("ne (not equal)", () => {
      it("renders when strings differ", () => {
        const result = compileSimpleTemplate('{{#if ne status "cancelled"}}Still active{{/if}}', {
          status: "confirmed",
        });
        expect(result).toBe("Still active");
      });

      it("does not render when strings match", () => {
        const result = compileSimpleTemplate('{{#if ne status "cancelled"}}Active{{/if}}', {
          status: "cancelled",
        });
        expect(result).toBe("");
      });
    });

    describe("numeric comparisons (gt, gte, lt, lte)", () => {
      it("gt: renders when value > literal", () => {
        const result = compileSimpleTemplate('{{#if gt count "5"}}Many{{/if}}', { count: "10" });
        expect(result).toBe("Many");
      });

      it("gt: does not render when value <= literal", () => {
        const result = compileSimpleTemplate('{{#if gt count "5"}}Many{{/if}}', { count: "3" });
        expect(result).toBe("");
      });

      it("gte: renders when value >= literal", () => {
        const result = compileSimpleTemplate('{{#if gte rating "4.5"}}Good{{/if}}', { rating: "4.5" });
        expect(result).toBe("Good");
      });

      it("lt: renders when value < literal", () => {
        const result = compileSimpleTemplate('{{#if lt daysLeft "3"}}Hurry{{/if}}', { daysLeft: "1" });
        expect(result).toBe("Hurry");
      });

      it("lte: renders when value <= literal", () => {
        const result = compileSimpleTemplate('{{#if lte slots "0"}}Sold out{{/if}}', { slots: "0" });
        expect(result).toBe("Sold out");
      });

      it("handles decimal numbers", () => {
        const result = compileSimpleTemplate('{{#if gt discount "0.25"}}High discount{{/if}}', { discount: "0.5" });
        expect(result).toBe("High discount");
      });

      it("does not render if strings cannot parse as numbers", () => {
        const result = compileSimpleTemplate('{{#if gt score "100"}}Perfect{{/if}}', {
          score: "abc",
        });
        expect(result).toBe("");
      });
    });
  });

  describe("each loops", () => {
    it("iterates over array items", () => {
      const result = compileSimpleTemplate("{{#each items}}{{this}} {{/each}}", {
        items: ["apple", "banana", "cherry"],
      });
      expect(result).toBe("apple banana cherry ");
    });

    it("supports {{this}} to reference current item", () => {
      const result = compileSimpleTemplate("{{#each names}}Hello {{this}}, {{/each}}", {
        names: ["Alice", "Bob"],
      });
      expect(result).toBe("Hello Alice, Hello Bob, ");
    });

    it("supports {{.}} as alias for {{this}}", () => {
      const result = compileSimpleTemplate("{{#each days}}Day: {{.}} {{/each}}", {
        days: ["Mon", "Tue"],
      });
      expect(result).toBe("Day: Mon Day: Tue ");
    });

    it("provides {{@index}} (0-based)", () => {
      const result = compileSimpleTemplate("{{#each items}}[{{@index}}]={{this}} {{/each}}", {
        items: ["x", "y", "z"],
      });
      expect(result).toBe("[0]=x [1]=y [2]=z ");
    });

    it("provides {{@first}} for first iteration", () => {
      const result = compileSimpleTemplate("{{#each items}}{{#if @first}}FIRST:{{/if}}{{this}} {{/each}}", {
        items: ["a", "b"],
      });
      expect(result).toBe("FIRST:a b ");
    });

    it("helps resolve last iteration properly in conditionals", () => {
      const result = compileSimpleTemplate("{{#each items}}{{this}}{{#if @last}} <-- END{{/if}} {{/each}}", {
        items: ["a", "b", "c"],
      });
      expect(result).toBe("a b c <-- END ");
    });

    it("skips loop if variable is not an array", () => {
      const result = compileSimpleTemplate("{{#each notArray}}Item{{/each}}", { notArray: "string" });
      expect(result).toBe("");
    });

    it("handles empty arrays", () => {
      const result = compileSimpleTemplate("{{#each items}}Item{{/each}}", { items: [] });
      expect(result).toBe("");
    });

    it("can access array of objects", () => {
      const result = compileSimpleTemplate("{{#each attendees}}Name: {{name}}, {{/each}}", {
        attendees: [{ name: "Alice" }, { name: "Bob" }],
      });
      expect(result).toBe("Name: Alice, Name: Bob, ");
    });

    it("keeps normal high-cardinality server-owned loops within the shared budget", () => {
      const items = Array.from({ length: 50 }, (_, index) => `item-${index}`);
      const result = compileSimpleTemplate("{{#each items}}{{this}}\n{{/each}}", { items });
      expect(result.split("\n").filter(Boolean)).toEqual(items);
    });

    it("rejects excessive loop work even when every iteration renders empty output", () => {
      expectRenderLimit(() =>
        compileSimpleTemplate("{{#each items}}{{/each}}", {
          items: Array.from({ length: EMAIL_TEMPLATE_RENDER_MAX_EXPANSIONS + 1 }, () => null),
        }),
      );
    });

    it("rejects bounded input whose loop would amplify beyond the output budget", () => {
      expectRenderLimit(() =>
        compileSimpleTemplate(`{{#each items}}${"x".repeat(2_001)}{{/each}}`, {
          items: Array.from({ length: EMAIL_TEMPLATE_RENDER_MAX_EXPANSIONS }, () => null),
        }),
      );
    });

    it("rejects cumulative loop work when a near-500K false conditional is repeated", () => {
      const falseConditionalBody = `{{#if neverTrue}}${"x".repeat(499_000)}{{/if}}`;
      expectRenderLimit(() =>
        compileSimpleTemplate(`{{#each items}}${falseConditionalBody}{{/each}}`, {
          neverTrue: false,
          items: Array.from({ length: EMAIL_TEMPLATE_RENDER_MAX_EXPANSIONS }, () => null),
        }),
      );
    });

    it("shares the expansion budget with loops inside partials", () => {
      expectRenderLimit(() =>
        compileSimpleTemplate("{{> list}}", {
          _partials: { list: { content: "{{#each items}}{{/each}}", contentType: "markdown" } },
          items: Array.from({ length: EMAIL_TEMPLATE_RENDER_MAX_EXPANSIONS }, () => null),
        }),
      );
    });

    it("applies the same loop budget to subjects", () => {
      expectRenderLimit(() =>
        renderSubject("{{#each items}}{{this}}{{/each}}", "Fallback", {
          items: Array.from({ length: EMAIL_TEMPLATE_RENDER_MAX_EXPANSIONS + 1 }, () => "x"),
        }),
      );
    });
  });

  describe("logical operators (and/or)", () => {
    describe("and operator", () => {
      it("renders when all variables are truthy", () => {
        const result = compileSimpleTemplate("{{#if and flagA flagB}}Both true{{/if}}", {
          flagA: true,
          flagB: true,
        });
        expect(result).toBe("Both true");
      });

      it("does not render when any variable is falsy", () => {
        const result = compileSimpleTemplate("{{#if and flagA flagB}}Both true{{/if}}", {
          flagA: true,
          flagB: false,
        });
        expect(result).toBe("");
      });

      it("supports more than 2 conditions", () => {
        const result = compileSimpleTemplate("{{#if and a b c}}All three{{/if}}", { a: true, b: true, c: true });
        expect(result).toBe("All three");
      });

      it("fails if any of 3+ conditions is falsy", () => {
        const result = compileSimpleTemplate("{{#if and a b c}}All three{{/if}}", { a: true, b: true, c: false });
        expect(result).toBe("");
      });

      it("supports else block", () => {
        const result = compileSimpleTemplate("{{#if and admin confirmed}}Approve{{else}}No access{{/if}}", {
          admin: true,
          confirmed: false,
        });
        expect(result).toBe("No access");
      });
    });

    describe("or operator", () => {
      it("renders when at least one variable is truthy", () => {
        const result = compileSimpleTemplate("{{#if or flagA flagB}}At least one{{/if}}", {
          flagA: false,
          flagB: true,
        });
        expect(result).toBe("At least one");
      });

      it("does not render when all variables are falsy", () => {
        const result = compileSimpleTemplate("{{#if or flagA flagB}}Any true{{/if}}", {
          flagA: false,
          flagB: false,
        });
        expect(result).toBe("");
      });

      it("supports multiple conditions", () => {
        const result = compileSimpleTemplate("{{#if or x y z}}Any true{{/if}}", { x: false, y: false, z: true });
        expect(result).toBe("Any true");
      });

      it("supports else block", () => {
        const result = compileSimpleTemplate("{{#if or premium vip}}Special rates{{else}}Regular price{{/if}}", {
          premium: false,
          vip: false,
        });
        expect(result).toBe("Regular price");
      });
    });
  });

  describe("complex real-world scenarios", () => {
    it("email with event details and conditional venue info", () => {
      const template = `Dear {{attendeeName}},

Your registration for {{eventName}} is confirmed.

**Event Details:**
- Date: {{eventDate}}
- Time: {{eventTime}}

{{#if eq attendance "remote"}}
**Join Online:**
Zoom Link: {{zoomUrl}}
{{else}}
**Venue:**
{{venueName}}
{{address}}
{{/if}}

Best regards,
PKI Consortium`;

      const result = compileSimpleTemplate(template, {
        attendeeName: "Alice",
        eventName: "PQC Summit 2026",
        eventDate: "March 15, 2026",
        eventTime: "09:00 AM",
        attendance: "remote",
        zoomUrl: "https://zoom.us/meeting/123",
        venueName: "Convention Center",
        address: "123 Main St",
      });

      expect(result).toContain("Dear Alice");
      expect(result).toContain("PQC Summit 2026");
      expect(result).toContain("Zoom Link: https://zoom.us/meeting/123");
      expect(result).not.toContain("Convention Center");
    });

    it("email with loop over attendance days and nested conditionals", () => {
      const template = `You are attending:
{{#each days}}
- Day {{@index}}: {{this}}{{#if @last}} (final day){{/if}}
{{/each}}

See you there!`;

      const result = compileSimpleTemplate(template, {
        days: ["Monday", "Tuesday", "Wednesday"],
      });

      expect(result).toContain("- Day 0: Monday");
      expect(result).toContain("- Day 2: Wednesday (final day)");
      expect(result).not.toContain("- Day 1: Tuesday (final day)");
    });

    it("email with multiple attendees and conditional message", () => {
      const template = `Invitation for {{eventName}}

{{#each attendees}}
Attendee {{@index}}: {{name}} ({{email}})
{{/each}}

{{#if and confirmAll isRemote}}
All attendees confirmed for remote attendance via {{zoomLink}}
{{else}}
Please confirm your attendance.
{{/if}}`;

      const result = compileSimpleTemplate(template, {
        eventName: "Security Workshop",
        attendees: [
          { name: "Alice", email: "alice@example.com" },
          { name: "Bob", email: "bob@example.com" },
        ],
        confirmAll: true,
        isRemote: true,
        zoomLink: "https://zoom.us/j/456",
      });

      expect(result).toContain("Attendee 0: Alice");
      expect(result).toContain("Attendee 1: Bob");
      expect(result).toContain("All attendees confirmed for remote attendance");
    });

    it("email with dietary restrictions loop", () => {
      const template = `Dietary requirements registered:
{{#each dietary}}
- {{this}}
{{/each}}

{{#if gt dietary_count "0"}}Special accommodations will be arranged.{{/if}}`;

      const result = compileSimpleTemplate(template, {
        dietary: ["Vegetarian", "Gluten-free"],
        dietary_count: "2",
      });

      expect(result).toContain("- Vegetarian");
      expect(result).toContain("- Gluten-free");
      expect(result).toContain("Special accommodations will be arranged.");
    });
  });

  describe("edge cases and robustness", () => {
    it("handles empty template", () => {
      const result = compileSimpleTemplate("", { foo: "bar" });
      expect(result).toBe("");
    });

    it("handles template with no variables", () => {
      const result = compileSimpleTemplate("Static text only", { foo: "bar" });
      expect(result).toBe("Static text only");
    });

    it("handles whitespace in conditionals", () => {
      const result = compileSimpleTemplate("{{#if   confirmed  }}OK{{/if}}", { confirmed: true });
      expect(result).toBe("OK");
    });

    it("handles multiline blocks", () => {
      const result = compileSimpleTemplate(
        `{{#if active}}
Line 1
Line 2
{{/if}}`,
        { active: true },
      );
      expect(result).toContain("Line 1");
      expect(result).toContain("Line 2");
    });

    it("does not interfere with HTML entities", () => {
      const result = compileSimpleTemplate("Price: {{price}} &copy; 2026", { price: "$50" });
      expect(result).toBe("Price: $50 &copy; 2026");
    });

    it("preserves special characters in variable values", () => {
      const result = compileSimpleTemplate("{{email}}", { email: "user+test@example.com" });
      expect(result).toBe("user+test@example.com");
    });

    it("handles variable names case-sensitively", () => {
      const result = compileSimpleTemplate("{{name}} vs {{Name}}", {
        name: "lowercase",
        Name: "Uppercase",
      });
      expect(result).toBe("lowercase vs Uppercase");
    });

    it("leaves malformed placeholders as-is", () => {
      const result = compileSimpleTemplate("{{name}} {name} {{ name }} {{name", { name: "test" });
      expect(result).toContain("test");
      expect(result).toContain("{name}");
      expect(result).toContain("{{ name }}");
      expect(result).toContain("{{name");
    });
  });

  describe("subject rendering (renderSubject)", () => {
    it("renders conditional subject templates", () => {
      const subject = renderSubject(
        '{{#if isReminder}}{{#if lte daysUntilExpiry "2"}}Last chance{{else}}Friendly reminder{{/if}}{{else}}Welcome{{/if}}',
        "Fallback Subject",
        { isReminder: true, daysUntilExpiry: "1" },
      );
      expect(subject).toBe("Last chance");
    });

    it("resolves outer {{else}} when condition is false and inner blocks have their own {{else}}", () => {
      // Regression: findElseAtDepth0 had a bug where encountering a nested {{else}} at depth>0
      // caused it to fall through to the wrong branch, setting pos = nextClose + len where
      // nextClose was -1 (no more {{/if}} remaining), resulting in pos = 6 (backward jump) → infinite loop.
      const TEMPLATE =
        '{{#if isReminder}}{{#if lte daysUntilDeadline "1"}}Final call{{else}}{{#if lte daysUntilDeadline "3"}}Urgent{{else}}Reminder{{/if}}{{/if}}{{else}}Please upload{{/if}}';
      expect(renderSubject(TEMPLATE, "Fallback", { isReminder: false })).toBe("Please upload");
      expect(renderSubject(TEMPLATE, "Fallback", { isReminder: true, daysUntilDeadline: "1" })).toBe("Final call");
      expect(renderSubject(TEMPLATE, "Fallback", { isReminder: true, daysUntilDeadline: "2" })).toBe("Urgent");
      expect(renderSubject(TEMPLATE, "Fallback", { isReminder: true, daysUntilDeadline: "5" })).toBe("Reminder");
    });

    it("falls back when template is null", () => {
      const subject = renderSubject(null, "Default Subject", { isReminder: true });
      expect(subject).toBe("Default Subject");
    });

    it("honors explicit subject override", () => {
      const subject = renderSubject("{{#if isReminder}}Reminder{{else}}Welcome{{/if}}", "Fallback", {
        isReminder: true,
        __subjectOverride: "Custom subject variant",
      });
      expect(subject).toBe("Custom subject variant");
    });

    it("keeps a resolved subject literal while compiling an authored override", () => {
      expect(
        renderSubject("Ignored", "Fallback", {
          reminderCount: "2",
          __resolvedSubject: "Summit {{reminderCount}}",
        }),
      ).toBe("Summit {{reminderCount}}");
      expect(
        renderSubject("Ignored", "Fallback", {
          reminderCount: "2",
          __subjectOverride: "Reminder {{reminderCount}}",
        }),
      ).toBe("Reminder 2");
    });

    it("rejects an oversized explicit subject override", () => {
      expectRenderLimit(() =>
        renderSubject("Ignored {{eventName}}", "Fallback", {
          __subjectOverride: "x".repeat(8_193),
        }),
      );
    });
  });
});

describe("email renderer", () => {
  const layout = "<!doctype html><html><body>{{{body_html}}}</body></html>";

  it("renders markdown links with resolved URLs in the text fallback", async () => {
    const rendered = await renderEmail(
      "Please [check your registration]({{manageUrl}}).",
      {
        manageUrl: "https://app.test/events/pqc/register/manage/?token=abc",
      },
      layout,
    );

    expect(rendered.html).toContain('href="https://app.test/events/pqc/register/manage/?token=abc"');
    expect(rendered.text).toBe(
      "Please check your registration <https://app.test/events/pqc/register/manage/?token=abc>.",
    );
  });

  it("strips raw HTML tags without corrupting the text fallback", async () => {
    const rendered = await renderEmail(
      '<div class="notice notice-info"><strong>Note:</strong> Dietary details are shared with the venue.</div>',
      {},
      layout,
    );

    expect(rendered.text).toBe("Note: Dietary details are shared with the venue.");
  });

  it("reads character references and inline marks as plain text in the text fallback", async () => {
    const rendered = await renderEmail(
      "<p>Requested for the <strong>PKI Consortium portal</strong>.</p><p>&rarr; Open it &bull; R&amp;D &amp;lt; &#9888;&#65039;&zwnj;&nbsp;done</p>",
      {},
      layout,
    );

    const [arrow, bullet, warning] = [[0x2192], [0x2022], [0x26a0, 0xfe0f]].map((points) =>
      String.fromCodePoint(...points),
    );
    expect(rendered.text).toBe(
      `Requested for the PKI Consortium portal.\n${arrow} Open it ${bullet} R&D &lt; ${warning} done`,
    );
  });

  it("keeps local action links while using reachable branding and inline CTA styles", async () => {
    const rendered = await renderEmail(
      '<div class="cta-navy"><a href="{{magicLinkUrl}}">Sign in</a></div>',
      {
        magicLinkUrl: "http://localhost:8788/portal/#/verify?token=secret",
      },
      '<img src="{{brandBaseUrl}}/img/logo-white.png" alt="PKI Consortium">{{{body_html}}}',
      "markdown",
      "http://localhost:8788",
    );

    expect(rendered.html).toContain('src="https://pkic.org/img/logo-white.png"');
    expect(rendered.html).toContain('href="http://localhost:8788/portal/#/verify?token=secret"');
    expect(rendered.html).toContain("background:#198754");
    expect(rendered.html).toContain("color:#ffffff!important");
  });
});

describe("Markdown callout interpolation", () => {
  it("preserves nested quote markers without repeating the author label", async () => {
    const { html } = await renderEmail(
      "> > **{{author}}:** {{body}}\n\nAfter the objection.",
      { author: "Example Reviewer", body: "First concern.\n\nSecond paragraph." },
      "{{{body_html}}}",
    );
    const quote = html.match(/<blockquote[^>]*>\s*<blockquote[^>]*>([\s\S]*?)<\/blockquote>/)?.[1];
    expect(quote).toContain("First concern.");
    expect(quote).toContain("Second paragraph.");
    expect(quote).not.toContain("After the objection.");
    expect(html.match(/<strong>Example Reviewer:<\/strong>/g)).toHaveLength(1);
  });

  it("keeps paragraphs and lists inside the committee note", async () => {
    const { html } = await renderEmail(
      "Note:\n\n> {{note}}\n\nAfter the note.",
      { note: "Sorry, that was an **error!**\n\nYour talk is accepted.\n\n- Give a great talk\n- Have fun" },
      "{{{body_html}}}",
    );
    const quote = html.match(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/)?.[1];
    expect(quote).toContain("<strong>error!</strong>");
    expect(quote).toContain("Your talk is accepted.");
    expect(quote).toContain("<li>Have fun</li>");
    expect(quote).not.toContain("After the note.");
  });
});

describe("independent embedded email templates", () => {
  const layout = "<main>{{{body_html}}}</main>";
  const fragments = [
    { contentType: "markdown", content: "## Details\n\n**Agreement**\n\n- First\n- Second\n\n> A callout" },
    { contentType: "html", content: "<section><h2>Details</h2><ul><li>First</li><li>Second</li></ul></section>" },
    { contentType: "text", content: "## Literal heading\n<literal>\n- Literal bullet" },
  ] as const;
  for (const fragment of fragments) {
    it.each(["markdown", "html", "text"] as const)(
      `renders ${fragment.contentType} partials like direct rendering inside %s messages`,
      async (contentType) => {
        const direct = await renderEmail(fragment.content, {}, "", fragment.contentType);
        const embedded = await renderEmail(
          "Before\n\n{{> details}}\n\nAfter",
          { _partials: { details: fragment } },
          layout,
          contentType,
        );
        expect(embedded.html).toContain(direct.html);
        expect(embedded.html.match(/<main>/g)).toHaveLength(1);
        expect(embedded.text).toContain(direct.text);
      },
    );
  }
  it.each(["markdown", "html", "text"] as const)(
    "preserves digits immediately after partials in %s messages",
    async (contentType) => {
      const embedded = await renderEmail(
        "{{> first}}2026{{> second}}0",
        {
          _partials: {
            first: { content: "## First fragment", contentType: "markdown" },
            second: { content: "<strong>Second fragment</strong>", contentType: "html" },
          },
        },
        "",
        contentType,
      );
      expect(embedded.html).toContain("<h2>First fragment</h2>");
      expect(embedded.html).toContain("<strong>Second fragment</strong>");
      expect(embedded.text).toContain("2026");
      expect(embedded.text).toContain("0");
      expect(embedded.html).not.toContain("PKIC_EMAIL_FRAGMENT_");
    },
  );
  it("does not let surrounding Markdown reinterpret a partial's blocks", async () => {
    const fragment = fragments[0];
    const direct = await renderEmail(fragment.content, {}, "", "markdown");
    const embedded = await renderEmail(
      "> {{> details}}\n\nAfter",
      { _partials: { details: fragment } },
      "",
      "markdown",
    );
    expect(embedded.html).toContain(direct.html);
    expect(embedded.html).not.toContain("&gt; -");
  });
  it("keeps partial output independent inside a surrounding code fence", async () => {
    const fragment = fragments[0];
    const direct = await renderEmail(fragment.content, {}, "", "markdown");
    const embedded = await renderEmail("```\n{{> details}}\n```", { _partials: { details: fragment } }, "", "markdown");
    expect(embedded.html).toContain(direct.html);
    expect(embedded.html).not.toContain("PKIC_EMAIL_FRAGMENT_");
  });
  it("renders long Markdown values and nested partials once without adding another layout", async () => {
    const data = {
      note: emailMarkdownText("**Agreed**\n\n- First\n- Second\n\n> Note"),
      _partials: {
        outer: { content: "# Details\n\n{{> inner}}", contentType: "markdown" as const },
        inner: { content: "{{note}}", contentType: "markdown" as const },
      },
    };
    const direct = await renderEmail("{{note}}", data, "", "markdown");
    const embedded = await renderEmail("{{> outer}}", data, layout, "markdown");
    expect(embedded.html).toContain(direct.html);
    expect(embedded.html.match(/<main>/g)).toHaveLength(1);
    expect(embedded.html.match(/<li>/g)).toHaveLength(2);
    const references = analyzeTemplateReferences("{{> outer}}", data._partials);
    expect(references.references.map((reference) => reference.name)).toContain("note");
    expect(references.includedPartials).toEqual(["outer", "inner"]);
  });
  it("renders partials in the current loop scope without compiling their output again", async () => {
    const result = await renderEmail(
      "{{#each people}}{{> person}}{{/each}}",
      {
        people: [{ name: "First" }, { name: "Second" }],
        _partials: { person: { content: "## {{name}}", contentType: "markdown" } },
      },
      "",
      "markdown",
    );
    expect(result.html).toContain("<h2>First</h2>");
    expect(result.html).toContain("<h2>Second</h2>");
    expect(result.html).not.toContain("{{name}}");
  });
  it("refuses recursive partials through the shared depth budget", async () => {
    const data = { _partials: { recursive: { content: "{{> recursive}}", contentType: "markdown" as const } } };
    await expect(renderEmail("{{> recursive}}", data, layout)).rejects.toMatchObject({
      code: "EMAIL_TEMPLATE_RENDER_LIMIT_EXCEEDED",
    });
    expect(analyzeTemplateReferences("{{> recursive}}", data._partials).invalidTokens).toContain("{{> recursive}}");
  });
});
