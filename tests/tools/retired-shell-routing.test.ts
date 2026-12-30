import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

import { describe, expect, it } from "vitest";

const configPath = resolve(import.meta.dirname, "../../wrangler.jsonc");
const parsed = ts.parseConfigFileTextToJson(configPath, readFileSync(configPath, "utf8"));
if (parsed.error) throw new Error(ts.flattenDiagnosticMessageText(parsed.error.messageText, "\n"));

describe("static public routing", () => {
  it("limits Worker-first routing to APIs and runtime actions in every environment", () => {
    for (const environment of Object.values(parsed.config.env) as { assets: { run_worker_first: string[] } }[]) {
      const rules = environment.assets.run_worker_first;
      const workerFirst = (path: string) =>
        rules.some((rule) =>
          new RegExp(
            `^${rule
              .split("*")
              .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
              .join(".*")}$`,
          ).test(path),
        );
      for (const path of [
        "/api/v1/openapi.json",
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/api/v1/mcp",
        "/r/example",
        "/donate/r/example",
        "/events/2026/example/register/manage",
        "/events/2026/example/register/manage/",
        "/events/example/register/manage/",
      ]) {
        expect(workerFirst(path), path).toBe(true);
      }
      for (const path of [
        "/",
        "/join/",
        "/events/2026/example/",
        "/events/2026/example/register/",
        "/events/register/",
        "/portal/",
        "/members/example/",
        "/sitemap.xml",
        "/robots.txt",
        "/.well-known/security.txt",
        "/pagefind/pagefind.js",
        "/_published/media/example.webp",
        "/og/example/og.jpg",
        "/_published/social/example.jpg",
      ]) {
        expect(workerFirst(path), path).toBe(false);
      }
    }
  });
});
