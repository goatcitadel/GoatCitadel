import { RefreshCw } from "lucide-react";
import { HeaderAction } from "../../ui/HeaderAction";
import { useQuery } from "@tanstack/react-query";
import type { CalendarAccountRecord, CommunicationsDashboardResponse, MailAccountRecord } from "@goatcitadel/contracts";
import { fetchCommunicationsDashboard } from "@goatcitadel/mission-control-shared/api/personal-ops";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import type { StatusPresentation } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import { useWorkspaceName } from "../../data/use-workspace-name";
import { Callout } from "../../ui/Callout";
import { StatusBadge } from "../../ui/StatusBadge";
import { TechnicalDetails } from "../../ui/TechnicalDetails";
import { LibraryMailCompose } from "./LibraryMailCompose";
import { useLibraryOperation } from "./use-library-operation";
import { TimeText } from "../../ui/TimeText";
import { mailProviderLabel, triageLabel } from "./library-vocabulary";
import { LIBRARY_SECTION_LABELS } from "./library-sections";
import { AreaHeader } from "../../ui/AreaHeader";
import { AREA_PAGE } from "../../ui/area-layout";

const SYNC_STATUS: Readonly<Record<MailAccountRecord["syncStatus"], StatusPresentation>> = {
  ready: { label: "Ready", tone: "done" },
  syncing: { label: "Syncing", tone: "running" },
  degraded: { label: "Degraded", tone: "waiting" },
  not_configured: { label: "Not configured", tone: "waiting" },
  failed: { label: "Failed", tone: "failed" },
};
// Flat regions (DESIGN.md › Page anatomy): hairline-separated, with hairline-separated rows inside.
const CARD =
  "grid min-w-0 grid-cols-1 content-start gap-3 border-t border-line-subtle pt-4 first:border-t-0 first:pt-0";
const ITEM = "min-w-0 py-3 wrap-anywhere";
const LIST = "min-w-0 divide-y divide-line-subtle";

const validTime = (iso?: string): iso is string => Boolean(iso && Number.isFinite(Date.parse(iso)));

/** Defense in depth: the Gateway already projects only unbound and same-workspace connections. */
function scopeDashboard(data: CommunicationsDashboardResponse, workspaceId: string): CommunicationsDashboardResponse {
  const mailAccounts = data.mailAccounts.filter((account) => account.workspaceId === workspaceId);
  const calendarAccounts = data.calendarAccounts.filter((account) => account.workspaceId === workspaceId);
  const mailIds = new Set(mailAccounts.map((account) => account.accountId)),
    calendarIds = new Set(calendarAccounts.map((account) => account.accountId));
  return {
    mailAccounts,
    calendarAccounts,
    messages: data.messages.filter((message) => mailIds.has(message.accountId)),
    events: data.events.filter((event) => calendarIds.has(event.accountId)),
    contacts: data.contacts.filter((contact) => contact.workspaceId === workspaceId),
  };
}

export function LibraryCommunications({ workspaceId }: { workspaceId: string }) {
  const access = useLibraryOperation(JSON.stringify(["communications", workspaceId]));
  const { activeCitadelId } = useUiPreferences();
  const workspaceName = useWorkspaceName(activeCitadelId, workspaceId);
  const query = useQuery({
    queryKey: ["library", "communications", workspaceId, access.identity],
    queryFn: () => fetchCommunicationsDashboard(workspaceId),
    staleTime: 0,
  });
  const data = query.data ? scopeDashboard(query.data, workspaceId) : undefined;
  const refresh = () => query.refetch();
  return (
    <div className={`${AREA_PAGE} min-w-0`}>
      <AreaHeader
        title={LIBRARY_SECTION_LABELS.communications}
        description={
          <>
            Inbox, agenda and contacts read through governed integrations for{" "}
            <span title={workspaceId}>{workspaceName ?? `workspace ${workspaceId}`}</span>. Sending is approval-gated:
            approving sends the exact reviewed message once.
          </>
        }
        actions={
          <HeaderAction
            icon={RefreshCw}
            label="Refresh communications"
            size="sm"
            disabled={query.isFetching}
            onClick={() => void refresh()}
          />
        }
      />
      {query.isPending ? <p role="status">Reading communications…</p> : null}
      {query.error ? (
        <Callout tone="error">{describeApiError(query.error).summary} Retry with Refresh communications.</Callout>
      ) : null}
      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="grid min-w-0 grid-cols-1 content-start gap-4">
          <section className={CARD} aria-label="Inbox">
            <h2 className="text-base font-semibold text-fg">Inbox</h2>
            {data && !data.messages.length ? (
              <p className="text-sm text-fg-muted">No inbox messages returned.</p>
            ) : null}
            <ul className={LIST}>
              {data?.messages.map((message) => (
                <li key={message.messageId} className={ITEM}>
                  <h3 className="font-medium">{message.subject || "Untitled message"}</h3>
                  <p className="text-sm text-fg-secondary">
                    {message.from ?? "Unknown sender"}
                    {validTime(message.receivedAt) ? (
                      <>
                        {" · "}
                        <TimeText value={message.receivedAt} />
                      </>
                    ) : null}
                  </p>
                  {message.snippet ? <p className="text-sm">{message.snippet}</p> : null}
                  {message.triage ? (
                    <p className="text-sm text-fg-secondary">
                      Triage: {triageLabel(message.triage)}
                      {message.triage.summary ? ` · ${message.triage.summary}` : ""}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
          <section className={CARD} aria-label="Agenda">
            <h2 className="text-base font-semibold text-fg">Agenda</h2>
            {data && !data.events.length ? <p className="text-sm text-fg-muted">No agenda items returned.</p> : null}
            <ul className={LIST}>
              {data?.events.map((event) => (
                <li key={event.eventId} className={ITEM}>
                  <h3 className="font-medium">{event.title}</h3>
                  <p className="text-sm text-fg-secondary">
                    <TimeText value={event.startIso} absolute /> to <TimeText value={event.endIso} absolute />
                  </p>
                  {event.location ? <p className="text-sm">{event.location}</p> : null}
                  {event.description ? <p className="text-sm">{event.description}</p> : null}
                  <p className="text-sm text-fg-secondary">{plural(event.attendees.length, "attendee")}</p>
                </li>
              ))}
            </ul>
          </section>
          <section className={CARD} aria-label="Contacts">
            <h2 className="text-base font-semibold text-fg">Contacts</h2>
            {data && !data.contacts.length ? <p className="text-sm text-fg-muted">No contacts returned.</p> : null}
            <ul className={LIST}>
              {data?.contacts.map((contact) => (
                <li key={contact.contactId} className={ITEM}>
                  <h3 className="font-medium">{contact.displayName}</h3>
                  {contact.company || contact.role ? (
                    <p className="text-sm text-fg-secondary">
                      {[contact.role, contact.company].filter(Boolean).join(" · ")}
                    </p>
                  ) : null}
                  {contact.emailAddresses.length ? (
                    <p className="text-sm">{contact.emailAddresses.join(", ")}</p>
                  ) : null}
                  {contact.phoneNumbers.length ? <p className="text-sm">{contact.phoneNumbers.join(", ")}</p> : null}
                </li>
              ))}
            </ul>
          </section>
        </div>
        <div className="grid min-w-0 grid-cols-1 content-start gap-4">
          <section className={CARD} aria-label="Mail and calendar accounts">
            <h2 className="text-base font-semibold text-fg">Accounts</h2>
            {data && !data.mailAccounts.length && !data.calendarAccounts.length ? (
              <p className="text-sm text-fg-muted">No mail or calendar account is connected to this workspace.</p>
            ) : null}
            <ul className={LIST}>
              {[
                ...(data?.mailAccounts ?? []).map((account) => ["Mail", account] as const),
                ...(data?.calendarAccounts ?? []).map((account) => ["Calendar", account] as const),
              ].map(([kind, account]) => (
                <AccountItem key={kind + account.accountId} kind={kind} account={account} />
              ))}
            </ul>
          </section>
          <LibraryMailCompose
            workspaceId={workspaceId}
            accounts={data?.mailAccounts}
            loadFailed={!data && query.isError}
            available={Boolean(data) && !query.isError}
            onRefresh={refresh}
          />
        </div>
      </div>
    </div>
  );
}

function AccountItem({
  kind,
  account,
}: {
  kind: "Mail" | "Calendar";
  account: MailAccountRecord | CalendarAccountRecord;
}) {
  return (
    <li className={ITEM}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{account.label}</h3>
        <StatusBadge status={SYNC_STATUS[account.syncStatus] ?? { label: account.syncStatus, tone: "neutral" }} />
      </div>
      <p className="text-sm text-fg-secondary">
        {kind} · {mailProviderLabel(account.provider)}
        {"address" in account && account.address ? ` · ${account.address}` : ""}
      </p>
      {validTime(account.lastSyncedAt) ? (
        <p className="text-sm text-fg-secondary">
          <TimeText prefix="Last synced" value={account.lastSyncedAt} />
        </p>
      ) : null}
      <TechnicalDetails label="Account record">
        <p>Account {account.accountId}</p>
        <p>
          Credential custody stays with the connector
          {account.secretRef ? "; a reference is configured." : "; no reference is configured."}
        </p>
      </TechnicalDetails>
    </li>
  );
}
