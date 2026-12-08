import { fromHono } from "chanfana";
import { Hono } from "hono";
import type { RequestDbContext } from "../../../../../../_lib/db/context";
import { EventFormDelete, EventFormGet, EventFormPatch } from "./index";
import { EventFormSubmissionStatsGet } from "./submission-stats";
import { EventFormSubmissionsGet } from "./submissions";

import { EventFormResponsesExportGet } from "./exports";
import { EventFormCommentsGet } from "./comments";
import { EventFormWindowGet, EventFormWindowPatch } from "./window";

const app = new Hono<RequestDbContext>();
export const openapi = fromHono(app);
openapi.get("/", EventFormGet);
openapi.patch("/", EventFormPatch);
openapi.delete("/", EventFormDelete);
openapi.get("/submissions/exports", EventFormResponsesExportGet);
openapi.get("/submissions", EventFormSubmissionsGet);
openapi.get("/submissions/stats", EventFormSubmissionStatsGet);
openapi.get("/submissions/comments", EventFormCommentsGet);
openapi.get("/window", EventFormWindowGet);
openapi.patch("/window", EventFormWindowPatch);
export default openapi;
