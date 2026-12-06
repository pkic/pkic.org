import { z } from "zod";
import { parseEventFlowPath } from "../event-flow-paths";

/** A published event path whose registration and proposal shells can be resolved. */
export const eventBasePathUpdateSchema = z
  .string()
  .trim()
  .regex(/^\/events\/(?:[A-Za-z0-9._-]+\/)+$/, "Enter an event path beginning with /events/ and ending with /.")
  .max(300)
  .refine((path) => parseEventFlowPath(`${path}register/`)?.eventBasePath === path, {
    message: "Use /events/slug/ or /events/year/slug/ for the event path.",
  })
  .nullable()
  .optional();
