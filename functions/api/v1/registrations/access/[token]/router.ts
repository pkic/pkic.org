import { Hono } from "hono";
import { fromHono } from "chanfana";
import { RegistrationsManageTokenHeadshotDelete, RegistrationsManageTokenHeadshotPut } from "./headshot";
import { RegistrationSurveyGet, RegistrationSurveyPut } from "./survey";

const app = new Hono();
export const openapi = fromHono(app);

openapi.put("/headshot", RegistrationsManageTokenHeadshotPut);
openapi.delete("/headshot", RegistrationsManageTokenHeadshotDelete);
openapi.get("/survey", RegistrationSurveyGet);
openapi.put("/survey", RegistrationSurveyPut);

export default openapi;
