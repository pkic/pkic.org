import { useAgendaWorkspaceRoute } from "./useAgendaWorkspaceRoute";
import { useHashQueryParam } from "../../../../../../hooks/useHashQueryParam";
import { contractClock } from "../../../../../../../shared/event-clock";
import { AgendaEditingWarning, AgendaEditorControls } from "./AgendaEditingControl";
import { useAgendaSessionLocations } from "./useAgendaSessionLocations";
import { AgendaPointerPlacement } from "./AgendaPointerPlacement";
import { useAgendaRoomEditor } from "./useAgendaRoomEditor";
import { useAgendaInteractionLock } from "./useAgendaInteractionLock";
import { agendaSessionInteractions } from "./AgendaSessionInteractions";
import { AgendaWindowSelection, type AgendaSessionWindow } from "./AgendaWindowSelection";
import { AgendaWorkspaceActions } from "./AgendaWorkspaceActions";
import { AgendaRevisions } from "./AgendaRevisions";
import { AgendaRoomQuickEdit } from "./AgendaRoomQuickEdit";
import { AgendaSelectionStatus } from "./AgendaSelectionStatus";
import { AgendaPlacementRefusal } from "./AgendaPlacementRefusal";
import { AgendaPlanningSources } from "./AgendaPlanningSources";
import { useAcceptedProposalPlacement } from "./useAcceptedProposalPlacement";
import { AgendaBoardDropTarget } from "./AgendaBoardDropTarget";
import { AgendaWorkspaceHeader, AgendaWorkspacePanels } from "./AgendaWorkspaceHeader";
import { SessionDuplicate } from "./SessionDuplicate";
import { agendaOccurrenceRestorePatch } from "./agenda-undo";
import { agendaMovedSpeakers } from "../../../../../../../shared/event-agenda-rooms";
import {
  agendaScheduleProposalSchema,
  type AgendaScheduleProposal,
} from "../../../../../../../shared/schemas/event-agenda-schedule";
import { useAgendaScheduling } from "./useAgendaScheduling";
import { agendaSessionActions } from "./session-actions";
import { useAgendaTargetSelection } from "./useAgendaTargetSelection";
import { ContentLibrary, StaffingEditor, AgendaImport } from "./AgendaOptionalPanels";
import { AgendaCreationDialogs } from "./AgendaCreationDialogs";
import { AgendaSessionTable } from "./AgendaSessionTable";
import { SessionPromotionKit } from "./SessionPromotionKit";
import { SessionHistoryEditor } from "./SessionHistoryEditor";
import { lazy, Suspense } from "preact/compat";
import { useState } from "preact/hooks";
import {
  agendaOccurrencePatchSchema,
  agendaOccurrenceSchema,
  agendaSnapshotSchema,
  type AgendaOccurrence,
  type AgendaSnapshot,
} from "../../../../../../../shared/schemas/event-agenda";
import { AgendaDayNavigation } from "./AgendaDayNavigation";
import { useData } from "../../../../../../hooks/useData";
import { useUrlTableState } from "../../../../../../hooks/useUrlTableState";
import { getJson, patchJson } from "../../../../../../shared/api-client";
import { ContentAgenda } from "../../../../../../site/ContentAgenda";
import { CloseButton } from "../../../../../../ui/CloseButton";
import { Panel, PanelHeader, PanelBody } from "../../../../../../ui/Panel";
import { ErrorAlert } from "../../../../../../components/ErrorAlert";
import { EmptyState } from "../../../../../../ui/EmptyState";
import { Spinner } from "../../../../../../components/Spinner";
import { agendaPresenter } from "./presenter";
import { AgendaGeometry } from "./AgendaGeometry";
import { AgendaSettings } from "./AgendaSettings";
import { SessionMove } from "./SessionMove";
import { SessionSwap } from "./SessionSwap";
import { RoomEditor } from "./RoomEditor";
import "./AgendaEditor.css";
import { friendlyErrorMessage } from "../../../../../../shared/error-copy";
const Locations = lazy(() => import("./AgendaLocations").then((module) => ({ default: module.AgendaLocations })));

const SessionBookings = lazy(() =>
  import("../participation/SessionBookings").then((module) => ({ default: module.SessionBookings })),
);
export function AgendaEditor({
  slug,
  canEdit: hasEditPermission,
  canReviewAppearances = false,
  teamEligibilityPath,
  onOpenPromotion,
}: {
  slug: string;
  canEdit: boolean;
  canReviewAppearances?: boolean;
  teamEligibilityPath?: string;
  onOpenPromotion?: (userId: string, name?: string) => void;
}) {
  const source = useData(
    () => getJson(`/api/v1/events/${encodeURIComponent(slug)}/agenda`, agendaSnapshotSchema),
    [slug],
  );
  const [promotionSessionId, setPromotionSessionId] = useHashQueryParam("promotionSession", "");
  const [historySession, setHistorySession] = useState<AgendaOccurrence | null>(null);
  const [participation, setParticipation] = useState<AgendaOccurrence | null>(null);
  const [settings, setSettings] = useState(false);
  const [moving, setMoving] = useState<AgendaOccurrence | null>(null);
  const [undo, setUndo] = useState<
    | { id: string; body: ReturnType<typeof agendaOccurrencePatchSchema.parse> }
    | { schedule: true; body: AgendaScheduleProposal }
    | null
  >(null);
  const [importing, setImporting] = useState(false);
  const [sourcesDisplay, setSourcesDisplay] = useHashQueryParam("agendaSources", "closed", ["closed", "open"] as const);
  const sourcesOpen = sourcesDisplay === "open";
  const [addingBreak, setAddingBreak] = useState(false);
  const [importProposalIds, setImportProposalIds] = useState<string[] | undefined>();
  const [duplicating, setDuplicating] = useState<AgendaOccurrence | null>(null);
  const [swapping, setSwapping] = useState<AgendaOccurrence | null>(null);
  const roomEditor = useAgendaRoomEditor();
  const [snapshot, setSnapshot] = useState<AgendaSnapshot | null>(null);
  const [newWindow, setNewWindow] = useState<AgendaSessionWindow | undefined>();
  const [editing, setEditing] = useState<AgendaOccurrence | null | undefined>(undefined);
  function createSession(window?: AgendaSessionWindow) {
    setNewWindow(window);
    setEditing(null);
  }
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const data = snapshot?.eventSlug === slug ? snapshot : source.data;
  const promotionSession = data?.occurrences.find((occurrence) => occurrence.id === promotionSessionId) ?? null;
  const interactionLock = useAgendaInteractionLock(slug);
  // The lock only guards the interactive calendar (drag, resize, in-grid moves); every other
  // view and dialog follows the edit permission alone.
  const canEdit = hasEditPermission;
  const canArrange = hasEditPermission && !interactionLock.locked;
  const acceptedPlacement = useAcceptedProposalPlacement(slug, {
    snapshot: data,
    onSaved: accept,
    canEdit: canEdit && !interactionLock.locked,
  });
  const target = useAgendaTargetSelection(slug, busy, data?.occurrences, interactionLock.locked || !canEdit);
  const { resizing, dragged } = target;
  const scheduling = useAgendaScheduling(slug, data, busy, accept, target.cancel, setError);
  const roomSelection = useAgendaSessionLocations(data, scheduling);
  useUrlTableState("agenda");
  const days = data ? agendaPresenter(data, scheduling.timeStep) : [];
  const { view, day, setView, setDay } = useAgendaWorkspaceRoute(days);
  if (source.loading && !data) return <Spinner label="Loading agenda…" />;
  if (!data) return <ErrorAlert error={source.error ?? "Agenda unavailable"} />;
  const activeDay = days.find((value) => value.date === day) ?? days[0];
  const base = `/api/v1/events/${encodeURIComponent(slug)}/agenda`;
  function accept(next: AgendaSnapshot) {
    const changed = data!.occurrences.filter((previous) => {
      const current = next.occurrences.find((value) => value.id === previous.id);
      return current && JSON.stringify(current) !== JSON.stringify(previous);
    });
    const schedulingOnly =
      changed.length > 0 &&
      changed.every((previous) => {
        const current = next.occurrences.find((item) => item.id === previous.id)!;
        const stable = (item: AgendaOccurrence) =>
          agendaOccurrenceSchema.parse({
            ...item,
            startAt: null,
            endAt: null,
            roomId: null,
            additionalRoomIds: [],
            publicationStatus: undefined,
          });
        return (
          JSON.stringify(stable({ ...previous, speakers: agendaMovedSpeakers(previous, current.roomId) })) ===
            JSON.stringify(stable(current)) &&
          (previous.startAt !== current.startAt ||
            previous.endAt !== current.endAt ||
            previous.roomId !== current.roomId ||
            JSON.stringify(previous.additionalRoomIds) !== JSON.stringify(current.additionalRoomIds))
        );
      });
    if (schedulingOnly && next.occurrences.length === data!.occurrences.length) {
      setUndo({
        schedule: true,
        body: agendaScheduleProposalSchema.parse({
          expectedRevision: next.revision,
          changes: changed.map((previous) => ({
            id: previous.id,
            startAt: previous.startAt,
            endAt: previous.endAt,
            roomId: previous.roomId,
            additionalRoomIds: previous.additionalRoomIds ?? [],
            speakerPlacements: Object.fromEntries(
              previous.speakers.map((speaker) => [
                speaker.userId,
                { attendanceMode: speaker.attendanceMode ?? "physical", roomId: speaker.roomId ?? null },
              ]),
            ),
          })),
        }),
      });
    } else if (changed.length === 1 && next.occurrences.length === data!.occurrences.length) {
      const previous = changed[0];
      setUndo({
        id: previous.id,
        body: agendaOccurrenceRestorePatch(previous, next.revision),
      });
    } else setUndo(null);
    setSnapshot(next);
  }
  async function undoLastEdit() {
    if (!undo) return;
    if ("schedule" in undo) {
      void scheduling.apply(undo.body);
      setUndo(null);
      return;
    }
    setBusy(true);
    setError("");
    try {
      setSnapshot(
        await patchJson(`${base}/occurrences/${encodeURIComponent(undo.id)}`, undo.body, agendaSnapshotSchema),
      );
      setUndo(null);
    } catch (e) {
      setError(e instanceof Error ? friendlyErrorMessage(e) : "Unable to undo this edit");
      setSnapshot(null);
      setUndo(null);
      await source.reload();
    } finally {
      setBusy(false);
    }
  }
  const { move, resize } = scheduling;
  function invalidResizeTarget(startAt: string, roomId: string) {
    const occurrence = data!.occurrences.find((value) => value.id === resizing);
    return (
      !!resizing &&
      (!occurrence?.startAt ||
        occurrence.roomId !== (roomId || null) ||
        Date.parse(startAt) <= Date.parse(occurrence.startAt))
    );
  }
  function actions(occurrence: AgendaOccurrence, beforeSelect?: () => void) {
    return agendaSessionActions(
      occurrence,
      {
        canEdit,
        canInspect: hasEditPermission,
        canReviewAppearances,
        busy,
        scheduling,
        open: {
          duplicate: setDuplicating,
          history: setHistorySession,
          promotion: (occurrence) => setPromotionSessionId(occurrence.id),
          participation: setParticipation,
          move: setMoving,
          swap: setSwapping,
          edit: setEditing,
          locations: roomSelection.open,
        },
        select: (id, kind) => {
          setView("agenda");
          target.select(id, kind);
        },
        selectionLocked: interactionLock.locked,
      },
      beforeSelect,
    );
  }
  const workspaceActions = (
    <AgendaWorkspaceActions
      snapshot={data}
      canEdit={canEdit}
      busy={busy}
      onUndo={undo ? () => void undoLastEdit() : undefined}
      onNewSession={() => createSession()}
      onNewBreak={() => setAddingBreak(true)}
      onSettings={() => setSettings(true)}
      onReuseSession={() => setView("library")}
      onImport={() => {
        setImportProposalIds(undefined);
        setImporting(true);
      }}
      onPreview={() => setView("revisions", "preview")}
      onNewLocation={roomEditor.create}
      onEditLocation={roomEditor.edit}
      onPublication={() => setView("revisions")}
    />
  );
  const refusalNotice = (
    <AgendaPlacementRefusal refusal={scheduling.refusal} snapshot={data} onDismiss={scheduling.dismissRefusal} />
  );
  if (canEdit && scheduling.panel) return scheduling.panel;
  if (
    (canEdit && (participation || importing || roomEditor.open)) ||
    promotionSession ||
    (historySession && (hasEditPermission || canReviewAppearances))
  )
    return (
      <div class="pk-agenda-editor">
        {participation && canEdit && (
          <Panel>
            <PanelHeader title={`Participation · ${participation.title}`}>
              <CloseButton label="Close participation" onClick={() => setParticipation(null)} />
            </PanelHeader>
            <PanelBody>
              <Suspense fallback={<Spinner />}>
                <SessionBookings
                  slug={slug}
                  occurrenceId={participation.id}
                  onReviewRoom={(proposal) => {
                    const current = data.occurrences.find((item) => item.id === participation.id);
                    if (current)
                      setEditing({
                        ...current,
                        roomId: proposal.proposedRoomId,
                        additionalRoomIds: proposal.proposedAdditionalRoomIds,
                        capacity: proposal.proposedCapacity,
                      });
                  }}
                />
              </Suspense>
            </PanelBody>
          </Panel>
        )}

        {importing && canEdit && (
          <AgendaImport
            snapshot={data}
            initialProposalIds={importProposalIds}
            onSaved={accept}
            onClose={() => setImporting(false)}
          />
        )}

        {roomEditor.open && canEdit && (
          <RoomEditor
            key={roomEditor.room?.id ?? "new"}
            snapshot={data}
            room={roomEditor.room}
            onSaved={accept}
            onClose={roomEditor.close}
          />
        )}
        {promotionSession && (
          <SessionPromotionKit
            slug={slug}
            occurrence={promotionSession}
            onOpenPromotion={onOpenPromotion}
            onClose={() => setPromotionSessionId("")}
            snapshot={canEdit ? data : undefined}
            onSaved={setSnapshot}
          />
        )}
        {historySession && (hasEditPermission || canReviewAppearances) && (
          <SessionHistoryEditor
            canEdit={canEdit}
            snapshot={data}
            occurrence={historySession}
            onSaved={setSnapshot}
            onClose={() => setHistorySession(null)}
          />
        )}
      </div>
    );
  return (
    <div class={`pk-agenda-editor${target.native ? " pk-agenda-editor--native-drag" : ""}`}>
      {settings && canEdit && (
        <AgendaSettings
          snapshot={data}
          timeStep={scheduling.timeStep}
          onTimeStepChange={scheduling.setTimeStep}
          onSaved={accept}
          onClose={() => setSettings(false)}
        />
      )}
      {roomSelection.dialog}
      {moving && canEdit && (
        <SessionMove
          snapshot={data}
          session={moving}
          onApply={(proposal) => scheduling.apply(proposal, { quiet: true })}
          onClose={() => setMoving(null)}
        />
      )}
      {swapping && canEdit && (
        <SessionSwap
          snapshot={data}
          first={swapping}
          onApply={(proposal) => scheduling.apply(proposal, { quiet: true })}
          onClose={() => setSwapping(null)}
        />
      )}
      {duplicating && canEdit && (
        <SessionDuplicate snapshot={data} session={duplicating} onSaved={accept} onClose={() => setDuplicating(null)} />
      )}
      <AgendaCreationDialogs
        session={
          editing !== undefined && canEdit
            ? {
                snapshot: data,
                occurrence: editing ?? undefined,
                initialSchedule: editing === null ? newWindow : undefined,
                onSaved: accept,
                onClose: () => setEditing(undefined),
                onManageSlides: (occurrence) => {
                  setEditing(undefined);
                  setHistorySession(occurrence);
                },
              }
            : undefined
        }
        breaks={
          addingBreak && canEdit
            ? {
                snapshot: data,
                days,
                viewedDay: activeDay?.date,
                onSaved: accept,
                onClose: () => setAddingBreak(false),
              }
            : undefined
        }
      />
      <AgendaWorkspaceHeader view={view} onViewChange={setView} actions={workspaceActions} />
      <AgendaWorkspacePanels view={view}>
        {view === "agenda" && <AgendaDayNavigation days={days} activeDate={activeDay?.date} onSelect={setDay} />}
        {(error || acceptedPlacement.error || source.error) && (
          <ErrorAlert error={error || acceptedPlacement.error || source.error!} />
        )}
        <AgendaEditingWarning snapshot={data} enabled={canEdit} />
        {canArrange && view === "agenda" && scheduling.bar}
        {view === "agenda" && (
          <div class="pk-agenda-editor__planning">
            <AgendaPointerPlacement
              snapshot={data}
              timeStep={scheduling.timeStep}
              disabled={!canEdit || interactionLock.locked || busy || scheduling.applying || acceptedPlacement.busy}
              onMove={move}
              onResize={resize}
              onResizeStart={scheduling.resizeStart}
              onRoomResize={(id, roomIds) => void scheduling.setRooms(id, roomIds)}
            >
              <AgendaWindowSelection
                disabled={
                  !canEdit ||
                  interactionLock.locked ||
                  busy ||
                  scheduling.applying ||
                  acceptedPlacement.busy ||
                  Boolean(dragged || resizing || acceptedPlacement.selected)
                }
                onSelect={createSession}
              >
                <div class="pk-agenda-editor__calendar">
                  {(dragged || resizing) && (
                    <div class="pk-agenda-editor__selection-status">
                      <AgendaSelectionStatus
                        title={
                          data.occurrences.find((value) => value.id === (resizing || dragged))?.title ??
                          "selected session"
                        }
                        resizing={Boolean(resizing)}
                        busy={busy}
                        onCancel={target.cancel}
                      />
                    </div>
                  )}
                  {(scheduling.applying || acceptedPlacement.busy) && <Spinner label="Saving session placement…" />}
                  {activeDay && <AgendaGeometry day={activeDay} />}
                  {activeDay ? (
                    <ContentAgenda
                      days={[activeDay]}
                      speakers={[]}
                      timeZone={contractClock(data)}
                      editor={{
                        sidebar: view === "agenda" && (
                          <AgendaPlanningSources
                            snapshot={data}
                            canEdit={canEdit}
                            open={sourcesOpen}
                            onClose={() => setSourcesDisplay("closed")}
                            timeStep={scheduling.timeStep}
                            viewedDay={activeDay?.date}
                            placement={acceptedPlacement}
                            target={target}
                            onSaved={accept}
                            locked={interactionLock.locked}
                            busy={busy || scheduling.applying || acceptedPlacement.busy}
                            actions={actions}
                            onReview={(id) => {
                              setImportProposalIds([id]);
                              setImporting(true);
                            }}
                          />
                        ),
                        toolbarNotice: refusalNotice,
                        toolbarControls: (
                          <AgendaEditorControls
                            canEdit={hasEditPermission}
                            locked={interactionLock.locked}
                            onToggle={interactionLock.toggle}
                            eventSlug={data.eventSlug}
                            sourcesOpen={sourcesOpen}
                            onSourcesToggle={() => setSourcesDisplay(sourcesOpen ? "closed" : "open")}
                          />
                        ),
                        roomHeader: canEdit
                          ? (location) => (
                              <AgendaRoomQuickEdit
                                snapshot={data}
                                room={data.rooms.find((room) => room.id === location.id)}
                                onSaved={accept}
                                onEdit={roomEditor.edit}
                              />
                            )
                          : undefined,
                        addLocation: canEdit ? <AgendaRoomQuickEdit snapshot={data} onSaved={accept} /> : undefined,
                        session: (id) =>
                          agendaSessionInteractions({
                            occurrence: data.occurrences.find((value) => value.id === id)!,
                            canEdit,
                            canReview: hasEditPermission || canReviewAppearances,
                            locked: interactionLock.locked,
                            busy: busy || scheduling.applying || acceptedPlacement.busy,
                            target,
                            scheduling,
                            cancelProposal: acceptedPlacement.cancel,
                            actions: (close) =>
                              actions(
                                data.occurrences.find((value) => value.id === id)!,
                                close,
                              ),
                          }),
                        dropTarget: (startAt, roomId) =>
                          canEdit && !interactionLock.locked ? (
                            <AgendaBoardDropTarget
                              snapshot={data}
                              placement={acceptedPlacement}
                              instant={startAt}
                              roomId={roomId}
                              timeStep={scheduling.timeStep}
                              dragged={dragged}
                              resizing={resizing}
                              busy={busy || scheduling.applying || acceptedPlacement.busy}
                              invalidResize={invalidResizeTarget}
                              move={move}
                              resize={resize}
                            />
                          ) : null,
                      }}
                    />
                  ) : (
                    <Panel>
                      <PanelBody>
                        <EmptyState
                          title="No scheduled sessions yet"
                          body={
                            canEdit
                              ? "Set the event dates to plan on the calendar, or add sessions with New session or Import sessions in the agenda menu."
                              : undefined
                          }
                        />
                      </PanelBody>
                    </Panel>
                  )}
                </div>
              </AgendaWindowSelection>
            </AgendaPointerPlacement>
          </div>
        )}
        {view === "revisions" && <AgendaRevisions snapshot={data} canEdit={canEdit} onSaved={accept} />}
        {view === "sessions" && refusalNotice}
        {view === "sessions" && (
          <AgendaSessionTable
            retainUrlStateOnUnmount
            key={data.revision}
            data={data}
            days={days}
            canAct={hasEditPermission || canReviewAppearances}
            actions={actions}
            toolbar={canEdit ? scheduling.bar : undefined}
            onNewSession={canEdit ? () => createSession() : undefined}
            onEdit={canEdit ? setEditing : undefined}
            selection={canEdit ? scheduling.selection : undefined}
            onData={scheduling.onTableData}
          />
        )}
        {view === "locations" && (
          <Suspense fallback={<Spinner label="Loading locations…" />}>
            <Locations snapshot={data} canEdit={canEdit} onEdit={roomEditor.edit} onNew={roomEditor.create} />
          </Suspense>
        )}
        {view === "library" && (
          <ContentLibrary snapshot={data} canEdit={canEdit} onSaved={accept} onClose={() => setView("agenda")} />
        )}
        {view === "staffing" && (
          <StaffingEditor
            snapshot={data}
            canEdit={canEdit}
            onSaved={accept}
            teamEligibilityPath={teamEligibilityPath}
          />
        )}
      </AgendaWorkspacePanels>
    </div>
  );
}
