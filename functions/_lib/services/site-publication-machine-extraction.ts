import { prepareAuthorizationGuard } from "../db/authorization-guard";
import { first } from "../db/queries";
import type { DatabaseLike } from "../types";
import { PUBLICATION_HIGHWATER_SQL } from "./site-publication-snapshot";
import { readPublicationAttempt } from "./site-publication-coordinator";
import {
  sitePublicationMachineContextSchema,
  sitePublicationCoordinatorConfigSchema,
} from "../../../assets/shared/schemas/site-publication-coordinator";
import { sitePublicationCiIdentitySchema } from "../../../assets/shared/schemas/site-publication-provider";

/** Native CI credentials reach D1 directly; no member-facing machine authorization endpoint exists. */
export async function assertPublicationMachineExtraction(db: DatabaseLike, env: Record<string, string | undefined>) {
  if (!env.SITE_PUBLICATION_COORDINATOR_CONFIG) return null;
  const config = sitePublicationCoordinatorConfigSchema.parse(JSON.parse(env.SITE_PUBLICATION_COORDINATOR_CONFIG));
  if (!config.enabled || !config.exclusiveActivationOwner) return null;
  const identity = sitePublicationCiIdentitySchema.parse(env);
  const context = sitePublicationMachineContextSchema.parse({
    identityType: "native_build_machine",
    attemptId: env.PKIC_PUBLICATION_ATTEMPT_ID,
    buildId: identity.WORKERS_CI_BUILD_UUID,
  });
  const attempt = await readPublicationAttempt(db, context.attemptId);
  if (
    !attempt ||
    attempt.phase !== "build_attested" ||
    attempt.buildId !== context.buildId ||
    config.environment !== env.CLOUDFLARE_ENV ||
    attempt.environment !== config.environment ||
    attempt.publicOrigin !== config.publicOrigin ||
    JSON.stringify(attempt.provider) !== JSON.stringify(config.provider) ||
    identity.WORKERS_CI_BRANCH !== attempt.provider.branch ||
    identity.WORKERS_CI_COMMIT_SHA.toLowerCase() !== attempt.provider.commitHash.toLowerCase()
  )
    throw new Error("PUBLICATION_EXTRACTION_AUTHORITY_CHANGED");
  const owned = await first<{ id: number }>(
    db,
    "SELECT f.id FROM site_publication_pipeline_fence f JOIN site_publication_provider_attempts a ON a.id=f.attempt_id JOIN site_publication_delivery_state s ON s.id=1 WHERE f.id=1 AND a.id=? AND f.lease_token=a.lease_token AND a.phase='build_attested' AND s.desired_sequence=a.source_sequence",
    [attempt.id],
  );
  if (!owned) throw new Error("PUBLICATION_EXTRACTION_AUTHORITY_CHANGED");
  return { ...context, sourceSequence: attempt.sourceSequence };
}

/**
 * The build a manifest belongs to: the attested coordinator build, or an ordinary deploy
 * build's own identifier. Local builds publish nothing remote and record no manifest.
 */
export function publicationManifestBuildId(
  machine: Awaited<ReturnType<typeof assertPublicationMachineExtraction>>,
  env: Record<string, string | undefined>,
): string | null {
  if (machine) return machine.buildId;
  if (env.CLOUDFLARE_ENV !== "preview" && env.CLOUDFLARE_ENV !== "production") return null;
  const buildId = env.WORKERS_CI_BUILD_UUID ?? env.PKIC_PUBLICATION_BUILD_ID;
  if (!buildId || !/^[a-f0-9-]{36}$/iu.test(buildId)) throw new Error("PUBLICATION_BUILD_IDENTIFIER_MISSING");
  return buildId;
}

/**
 * Recheck inside the recording transaction that nothing changed since the snapshot was read:
 * the coordinator's build still owns its attempt, or no newer publication request arrived
 * during an ordinary deploy build. A withdrawal in between then fails the build instead of publishing.
 */
export function preparePublicationExtractionGuard(
  db: DatabaseLike,
  machine: Awaited<ReturnType<typeof assertPublicationMachineExtraction>>,
  sourceSequence: number | null,
) {
  if (machine)
    return prepareAuthorizationGuard(db, {
      sql: `SELECT 1 FROM site_publication_pipeline_fence fence JOIN site_publication_provider_attempts attempt ON attempt.id=fence.attempt_id JOIN site_publication_delivery_state state ON state.id=1 WHERE fence.id=1 AND attempt.id=? AND attempt.build_id=? AND attempt.phase='build_attested' AND fence.lease_token=attempt.lease_token AND state.desired_sequence=?`,
      bindings: [machine.attemptId, machine.buildId, machine.sourceSequence],
    });
  if (sourceSequence === null) throw new Error("PUBLICATION_EXTRACTION_SOURCE_UNTRACKED");
  return prepareAuthorizationGuard(db, {
    sql: `SELECT 1 WHERE ${PUBLICATION_HIGHWATER_SQL}=?`,
    bindings: [sourceSequence],
  });
}
