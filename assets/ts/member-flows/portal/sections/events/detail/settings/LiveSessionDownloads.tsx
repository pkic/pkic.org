import { friendlyErrorMessage } from "../../../../../../shared/error-copy";
import { getBlob } from "../../../../../../shared/api-client";
import { downloadFile } from "../../../../../../shared/download-file";
import { DownloadAction } from "../../../../../../ui/DownloadAction";
import { Panel, PanelBody, PanelHeader } from "../../../../../../ui/Panel";
import { toast } from "../../../../ui";

/**
 * Organizers download what the live sessions leave beside the chat: the
 * questions with their answers and the ratings, which stay, and who took part and
 * what they wrote with their rating, which the rooms erase. A failed download stays on this page.
 */
export function LiveSessionDownloads({ slug }: { slug: string }) {
  async function download(resource: "questions" | "ratings" | "participation") {
    try {
      downloadFile(
        await getBlob(`/api/v1/events/${encodeURIComponent(slug)}/agenda/${resource}/exports`),
        "text/csv",
        `${slug}-live-${resource}.csv`,
      );
    } catch (error) {
      toast(friendlyErrorMessage(error), "error");
    }
  }

  return (
    <>
      <Panel aria-label="Questions">
        <PanelHeader title="Questions">
          <DownloadAction label="Download questions (CSV)" onDownload={() => download("questions")} />
        </PanelHeader>
        <PanelBody>
          <p class="pk-small pk-muted">
            Download every question asked in the live sessions, with its answers and votes. Anonymous questions stay
            anonymous.
          </p>
        </PanelBody>
      </Panel>
      <Panel aria-label="Ratings">
        <PanelHeader title="Ratings">
          <DownloadAction label="Download ratings (CSV)" onDownload={() => download("ratings")} />
        </PanelHeader>
        <PanelBody>
          <p class="pk-small pk-muted">
            Download each session’s star ratings and the comments attendees sent with them, without names. Download it
            before the live session data is erased: the ratings stay, the comments do not.
          </p>
        </PanelBody>
      </Panel>
      <Panel aria-label="Participation">
        <PanelHeader title="Participation">
          <DownloadAction label="Download participation (CSV)" onDownload={() => download("participation")} />
        </PanelHeader>
        <PanelBody>
          <p class="pk-small pk-muted">
            Download who took part in each live session, with counts of their messages, reactions, questions, votes, and
            poll answers. Download it before the live session data is erased.
          </p>
        </PanelBody>
      </Panel>
    </>
  );
}
