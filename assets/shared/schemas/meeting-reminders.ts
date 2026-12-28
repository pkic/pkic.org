import { z } from "zod";

export const MEETING_REMINDER_TEMPLATE_KEY = "meeting-starting-soon";
export const meetingReminderPolicySchema = z.object({
  enabled: z.boolean(),
  minutesBefore: z.number().int().min(1).max(1440),
  delivery: z.enum(["personal", "bcc"]),
});
export type MeetingReminderPolicy = z.infer<typeof meetingReminderPolicySchema>;
export const DEFAULT_MEETING_REMINDER_POLICY: MeetingReminderPolicy = {
  enabled: true,
  minutesBefore: 15,
  delivery: "personal",
};

export function meetingReminderPolicyFromSettings(settings: Record<string, unknown>): MeetingReminderPolicy {
  const parsed = meetingReminderPolicySchema.safeParse(settings.meetingReminderPolicy);
  return parsed.success ? parsed.data : DEFAULT_MEETING_REMINDER_POLICY;
}
