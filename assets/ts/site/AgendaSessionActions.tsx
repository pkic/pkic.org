import type { ContentAgendaDay } from "../../shared/site-agenda";
import { ButtonLink } from "../ui/Button";
import { IconDownload, IconRemote, IconSlides, IconVideo } from "../ui/MediaIcons";
import { AgendaParticipationControls, type AgendaPersonalSession } from "./AgendaParticipationControls";
import { ExternalLink } from "../ui/ExternalLink";
import { ShareActionHost } from "../ui/ShareAction";

/**
 * Only actual published capabilities or authenticated portal intent become actions. In the session
 * details these are the media actions; participation follows the abstract and speakers.
 */
export function AgendaSessionActions({
  session,
  editor = false,
  detail = false,
  recordingUrl,
  sessionPage,
  onlineAccessUrl,
  dialogId,
  personal,
}: {
  session: ContentAgendaDay["slots"][number]["sessions"][number];
  editor?: boolean;
  detail?: boolean;
  recordingUrl?: string;
  /** The talk's own page, which the card's media actions open when it has released media. */
  sessionPage?: string;
  onlineAccessUrl?: string;
  dialogId: string;
  /** Portal-only viewer marks; public and organizer agendas omit it. */
  personal?: AgendaPersonalSession;
}) {
  // The session's own page: the address people share, so Share sends them there rather than to the agenda.
  const ownPage = !editor ? session.sessionUrl : undefined;
  const recording =
    recordingUrl ??
    (session.youtube ? `https://www.youtube.com/watch?v=${encodeURIComponent(session.youtube)}` : undefined);
  if (detail && !(recordingUrl || session.youtube || session.presentationUrl || onlineAccessUrl || ownPage))
    return null;
  if (detail)
    return (
      <>
        <div class="session-modal__actions">
          {(recordingUrl || session.youtube) && (
            <ButtonLink
              href={recording!}
              external
              data-agenda-media-recording={session.recordingApproved || session.youtube ? "" : undefined}
            >
              Watch recording
            </ButtonLink>
          )}
          {session.presentationUrl ? (
            <ButtonLink
              href={session.presentationUrl}
              data-legacy-download-url={session.legacyPresentationUrl}
              variant="primary"
              download
            >
              Download Slides
            </ButtonLink>
          ) : null}
          {onlineAccessUrl && (
            <ButtonLink href={onlineAccessUrl} data-agenda-media-during hidden>
              <IconRemote />
              Join online
            </ButtonLink>
          )}
          {ownPage ? (
            <>
              <ButtonLink href={ownPage}>Open session page</ButtonLink>
              <ShareActionHost url={ownPage} text={session.title} />
            </>
          ) : null}
        </div>
      </>
    );
  return (
    <>
      {session.youtube ||
      recordingUrl ||
      session.presentationUrl ||
      onlineAccessUrl ||
      (!editor && session.participation) ? (
        <div class="pk-content-agenda__actions">
          {!editor && session.participation && (
            <AgendaParticipationControls
              participation={session.participation}
              title={session.title}
              personal={personal}
              dialogId={dialogId}
            />
          )}
          {onlineAccessUrl && (
            <a
              class="pk-content-agenda__media-action"
              href={onlineAccessUrl}
              aria-label="Join online"
              title="Join online"
              data-agenda-media-during
              hidden
            >
              <IconRemote />
              <span class="pk-sr-only">Join online</span>
            </a>
          )}
          {sessionPage ? (
            <>
              {recording ? (
                <a
                  class="pk-content-agenda__media-action"
                  href={sessionPage}
                  aria-label="Watch recording"
                  title="Watch recording"
                  data-agenda-media-recording={session.recordingApproved || session.youtube ? "" : undefined}
                >
                  <IconVideo />
                  <span>Recording</span>
                </a>
              ) : null}
              {session.presentationUrl ? (
                <a
                  class="pk-content-agenda__media-action"
                  href={sessionPage}
                  aria-label="View slides"
                  title="View slides"
                >
                  <IconSlides />
                  <span class="pk-sr-only">View slides</span>
                </a>
              ) : null}
            </>
          ) : (
            <>
              {recording ? (
                <ExternalLink
                  class="pk-content-agenda__media-action"
                  href={recording}
                  aria-label="Watch recording"
                  title="Watch recording"
                  data-agenda-media-recording={session.recordingApproved || session.youtube ? "" : undefined}
                >
                  <IconVideo />
                  <span>Recording</span>
                </ExternalLink>
              ) : null}
              {session.presentationUrl ? (
                <a
                  class="pk-content-agenda__media-action"
                  href={session.presentationUrl}
                  data-legacy-download-url={session.legacyPresentationUrl}
                  aria-label="Download slides"
                  title="Download slides"
                  download
                >
                  <IconDownload />
                  <span class="pk-sr-only">Download slides</span>
                </a>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </>
  );
}
