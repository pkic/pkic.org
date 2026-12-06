/**
 * Public votes index (Public-facing pages). A Hugo
 * static shell that fetches GET /api/v1/votes (already filtered server-side
 * to visibility='public') and lists them grouped by status, mirroring the
 * member-directory-page.tsx pattern: one client-side fetch per page load,
 * no per-vote static page since D1 (not a build-time scan) is the source
 * of truth.
 *
 * Each of the two sections ("Open for voting" and "Closed") is its own
 * bounded, server-paginated query — not a single capped fetch grouped
 * client-side — so a "Load more" click, not silent truncation, is what
 * happens once a section's real total exceeds one page.
 *
 * Links to the detail page use a query-string slug
 * (`/votes/detail/?slug=`), not a real `/votes/:slug` path — Hugo can't
 * generate one static page per D1 vote at build time, the same reasoning
 * member-detail-page.tsx documents for `/members/profile/?id=`.
 */
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { getJson } from "../shared/api-client";
import { VoteCard } from "../site/PublicVoteCard";
import { Spinner } from "../components/Spinner";
import { ErrorAlert } from "../components/ErrorAlert";
import { EmptyState } from "../ui/EmptyState";
import { Button } from "../ui/Button";
import { publicVotesListResponseSchema, type PublicVotesListResponse } from "../../shared/schemas/votes";

import "../site/member-directory.css";
import { friendlyErrorMessage } from "../shared/error-copy";

const API_BASE_FALLBACK = "/api/v1";
const PAGE_SIZE = 20;

interface VoteSection {
  votes: PublicVotesListResponse["votes"];
  page: PublicVotesListResponse["page"];
}

type SectionKey = "open" | "closed";

const SECTION_STATUS_FILTER: Record<SectionKey, string> = {
  open: "open,scheduled",
  closed: "closed",
};

export function buildVotesSectionUrl(apiBase: string, section: SectionKey, offset: number): string {
  const status = SECTION_STATUS_FILTER[section];
  return `${apiBase}/votes?status=${status}&limit=${PAGE_SIZE}&offset=${offset}&sort=closes_at`;
}

export function mergeVotesSection(current: VoteSection, next: PublicVotesListResponse): VoteSection {
  return { votes: [...current.votes, ...next.votes], page: next.page };
}

async function fetchVotesSection(
  apiBase: string,
  section: SectionKey,
  offset: number,
): Promise<PublicVotesListResponse> {
  return getJson(buildVotesSectionUrl(apiBase, section, offset), publicVotesListResponseSchema);
}

function VoteSectionView({
  title,
  section,
  detailBase,
  loading,
  onLoadMore,
}: {
  title: string;
  section: VoteSection;
  detailBase: string;
  loading: boolean;
  onLoadMore: () => void;
}) {
  if (section.page.total === 0) return null;
  return (
    <section class="pk-stack">
      <h3 class="member-letter-heading">{title}</h3>
      <div class="members-grid">
        {section.votes.map((v) => (
          <VoteCard key={v.id} vote={v} detailBase={detailBase} />
        ))}
      </div>
      {section.page.hasMore && (
        <div class="pk-cluster pk-cluster--center">
          <Button variant="secondary" loading={loading} onClick={onLoadMore}>
            {loading ? "Loading…" : `Load more ${title.toLowerCase()}`}
          </Button>
        </div>
      )}
    </section>
  );
}

export function VotesIndex({ apiBase, detailBase }: { apiBase: string; detailBase: string }) {
  const [openSection, setOpenSection] = useState<VoteSection | null>(null);
  const [closedSection, setClosedSection] = useState<VoteSection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState<SectionKey | null>(null);

  useEffect(() => {
    Promise.all([fetchVotesSection(apiBase, "open", 0), fetchVotesSection(apiBase, "closed", 0)])
      .then(([open, closed]) => {
        setOpenSection({ votes: open.votes, page: open.page });
        setClosedSection({ votes: closed.votes, page: closed.page });
      })
      .catch((e) => setError(friendlyErrorMessage(e)));
  }, [apiBase]);

  async function loadMore(section: SectionKey) {
    const current = section === "open" ? openSection : closedSection;
    if (!current || !current.page.hasMore || loadingMore) return;
    setLoadingMore(section);
    try {
      const next = await fetchVotesSection(apiBase, section, current.votes.length);
      const merged = mergeVotesSection(current, next);
      if (section === "open") setOpenSection(merged);
      else setClosedSection(merged);
    } catch (e) {
      setError(friendlyErrorMessage(e));
    } finally {
      setLoadingMore(null);
    }
  }

  if (error) return <ErrorAlert error={error} />;
  if (!openSection || !closedSection) return <Spinner />;

  if (openSection.page.total === 0 && closedSection.page.total === 0) {
    return (
      <div class="pk">
        <EmptyState
          title="No public votes yet."
          body="Votes appear here once a group opens one to the public. Nothing is open or closed at the moment."
        />
      </div>
    );
  }

  return (
    /*
     * The layout utilities carry the measure and the rhythm, but `.pk` stays
     * off this root: the cards, the grid and the section headings are still
     * styled by `assets/scss`, and the base layer beats `legacy` — it would
     * resize `member-letter-heading` from a 0.65rem eyebrow to a full h3.
     * The primitives below bring their own styles either way.
     */
    <div class="pk-container pk-container--wide pk-section pk-stack pk-stack--loose">
      <VoteSectionView
        title="Open for voting"
        section={openSection}
        detailBase={detailBase}
        loading={loadingMore === "open"}
        onLoadMore={() => {
          void loadMore("open").catch((error: unknown) =>
            setError(error instanceof Error ? friendlyErrorMessage(error) : "Could not load votes."),
          );
        }}
      />
      <VoteSectionView
        title="Closed"
        section={closedSection}
        detailBase={detailBase}
        loading={loadingMore === "closed"}
        onLoadMore={() => {
          void loadMore("closed").catch((error: unknown) =>
            setError(error instanceof Error ? friendlyErrorMessage(error) : "Could not load votes."),
          );
        }}
      />
    </div>
  );
}

function main(): void {
  const root = document.querySelector<HTMLElement>("[data-votes-index]");
  if (!root) return;
  const apiBase = root.dataset.apiBase ?? API_BASE_FALLBACK;
  const detailBase = root.dataset.detailBase ?? "/votes/detail/";
  render(<VotesIndex apiBase={apiBase} detailBase={detailBase} />, root);
}

main();
