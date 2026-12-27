import type { ChatWorkOverlap } from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";

/** A turn at work: its chat and the durable run that carries it. */
export interface ChatWorkCaller {
  sessionId: string;
  runId: string;
}

export interface ClaimChatSearchInput extends ChatWorkCaller {
  /** Chosen by the caller, so a claim whose answer came too late can still be taken back. */
  claimId: string;
  workKey: string;
  at: string;
}

export type ChatSearchClaim =
  /** Search, then answer or release the claim. */
  | { state: "mine" }
  /** Another chat is running this search. The claim marks this chat as waiting until it is released. */
  | { state: "theirs"; searchId: string }
  /** Nothing to share with. No claim was made. */
  | { state: "alone" };

export type ChatSearchFollow = "running" | "answered" | "gone";

export interface NoteChatWorkInput extends ChatWorkCaller {
  claimId: string;
  kind: "file" | "topic";
  workKey: string;
  label?: string;
  at: string;
}

interface OpenSearchRow {
  claim_id: string;
  session_id: string;
  live: number;
}

interface OverlapRow {
  kind: ChatWorkOverlap["kind"];
  work_key: string;
  label: string | null;
  session_id: string;
  title: string | null;
}

/** The chats a person sees in the chat list. Archived, hidden, side and outside chats take no part. */
const visibleChat = (chat: string, session: string): string =>
  `${chat}.lifecycle_status = 'active' AND ${chat}.include_in_history <> 0 AND ${chat}.deletion_intent_id IS NULL
   AND ${session}.channel = 'mission'`;

/**
 * What running chats are searching for or changing. A row counts only while its turn holds a live durable lease and its
 * chat is visible, both read when asked, so nothing here is renewed or expired. A search row names the lease it was made
 * under: when another worker takes the turn over, the old worker's row is free and only its own id can remove it.
 */
export class ChatWorkClaimRepository {
  private readonly callerStmt;
  private readonly openSearchStmt;
  private readonly insertSearchStmt;
  private readonly insertWaitStmt;
  private readonly insertNoteStmt;
  private readonly answerStmt;
  private readonly releaseStmt;
  private readonly followStmt;
  private readonly overlapsStmt;
  private readonly pruneStmt;

  public constructor(private readonly db: DatabaseClient) {
    const postgres = db.dialect === "postgres";
    const live = (run: string): string =>
      `${run}.status = 'running' AND ${
        postgres
          ? `gc_try_parse_timestamptz(${run}.lease_expires_at) > clock_timestamp()`
          : `julianday(${run}.lease_expires_at) > julianday('now')`
      }`;
    /** The worker that made the claim still has the turn. Notes name no worker: what a turn changed stays true. */
    const held = (claim: string, run: string): string =>
      `${live(run)} AND COALESCE(${claim}.lease_owner_id, ${run}.lease_owner_id) = ${run}.lease_owner_id`;
    // A helper's chat works under its parent's run, so its own chat is not the one the run is for.
    const runIsForChat = `run.workflow_key = 'chat.turn.execute' AND chat.session_id = ${
      postgres
        ? "(gc_try_parse_jsonb(run.payload_json) ->> 'sessionId')"
        : "json_extract(run.payload_json, '$.sessionId')"
    }`;
    // Archiving locks the chat's row before it deletes the claims, so a claim made at that moment is either deleted
    // with the rest or refused here.
    const lockChat = postgres ? "FOR SHARE OF chat" : "";

    this.callerStmt = db.prepare(`
      SELECT chat.workspace_id, run.lease_owner_id
      FROM durable_runs run
      JOIN chat_session_meta chat ON chat.session_id = @sessionId
      JOIN sessions session ON session.session_id = chat.session_id
      WHERE run.run_id = @runId AND ${runIsForChat} AND ${live("run")} AND ${visibleChat("chat", "session")}
      ${lockChat}
    `);
    this.openSearchStmt = db.prepare(`
      SELECT claim.claim_id, claim.session_id,
        CASE WHEN EXISTS (
          SELECT 1 FROM durable_runs run
          JOIN chat_session_meta chat ON chat.session_id = claim.session_id
          JOIN sessions session ON session.session_id = chat.session_id
          WHERE run.run_id = claim.run_id AND ${held("claim", "run")} AND ${visibleChat("chat", "session")}
        ) THEN 1 ELSE 0 END AS live
      FROM chat_work_claims claim
      WHERE claim.workspace_id = @workspaceId AND claim.work_key = @workKey
        AND claim.kind = 'search' AND claim.answered_at IS NULL
      ${postgres ? "FOR UPDATE OF claim" : ""}
    `);
    const insert = (kind: string, conflict = ""): string => `
      INSERT INTO chat_work_claims (
        claim_id, workspace_id, session_id, run_id, lease_owner_id, kind, work_key, created_at
      ) VALUES (@claimId, @workspaceId, @sessionId, @runId, @leaseOwnerId, '${kind}', @workKey, @at)
      ${conflict}`;
    this.insertSearchStmt = db.prepare(insert("search", "ON CONFLICT DO NOTHING"));
    this.insertWaitStmt = db.prepare(insert("search_wait"));
    // An approved file change runs while its turn waits for the approval to land, so any turn that has not ended counts.
    this.insertNoteStmt = db.prepare(`
      INSERT INTO chat_work_claims (claim_id, workspace_id, session_id, run_id, kind, work_key, label, created_at)
      SELECT CAST(@claimId AS TEXT), chat.workspace_id, chat.session_id, run.run_id, CAST(@kind AS TEXT),
        CAST(@workKey AS TEXT), CAST(@label AS TEXT), CAST(@at AS TEXT)
      FROM durable_runs run
      JOIN chat_session_meta chat ON chat.session_id = @sessionId
      JOIN sessions session ON session.session_id = chat.session_id
      WHERE run.run_id = @runId AND ${runIsForChat} AND run.status IN ('queued', 'running', 'waiting', 'paused')
        AND ${visibleChat("chat", "session")}
      ${lockChat}
      ON CONFLICT DO NOTHING
    `);
    this.answerStmt = db.prepare(`
      UPDATE chat_work_claims SET answered_at = @at
      WHERE claim_id = @claimId AND kind = 'search' AND answered_at IS NULL AND EXISTS (
        SELECT 1 FROM durable_runs run
        WHERE run.run_id = chat_work_claims.run_id AND ${held("chat_work_claims", "run")}
      )
    `);
    this.releaseStmt = db.prepare("DELETE FROM chat_work_claims WHERE claim_id = ?");
    this.followStmt = db.prepare(`
      SELECT search.answered_at, CASE WHEN ${held("search", "run")} THEN 1 ELSE 0 END AS live
      FROM chat_work_claims wait
      JOIN durable_runs wait_run ON wait_run.run_id = wait.run_id
      JOIN chat_session_meta wait_chat ON wait_chat.session_id = wait.session_id
      JOIN sessions wait_session ON wait_session.session_id = wait.session_id
      JOIN chat_work_claims search ON search.claim_id = @searchId
        AND search.workspace_id = wait.workspace_id AND search.work_key = wait.work_key
      JOIN durable_runs run ON run.run_id = search.run_id
      JOIN chat_session_meta chat ON chat.session_id = search.session_id
      JOIN sessions session ON session.session_id = search.session_id
      WHERE wait.claim_id = @waitId AND wait.kind = 'search_wait' AND search.kind = 'search'
        AND ${held("wait", "wait_run")} AND ${visibleChat("wait_chat", "wait_session")}
        AND ${visibleChat("chat", "session")}
    `);
    this.overlapsStmt = db.prepare(`
      SELECT mine.kind, mine.work_key, mine.label, other.session_id, chat.title
      FROM chat_work_claims mine
      JOIN durable_runs my_run ON my_run.run_id = mine.run_id
      JOIN chat_session_meta my_chat ON my_chat.session_id = mine.session_id
      JOIN sessions my_session ON my_session.session_id = mine.session_id
      JOIN chat_work_claims other ON other.workspace_id = mine.workspace_id AND other.work_key = mine.work_key
        AND other.kind = CASE mine.kind WHEN 'search_wait' THEN 'search' ELSE mine.kind END
        AND other.session_id <> mine.session_id AND other.answered_at IS NULL
      JOIN durable_runs run ON run.run_id = other.run_id
      JOIN chat_session_meta chat ON chat.session_id = other.session_id
      JOIN sessions session ON session.session_id = other.session_id
      WHERE mine.session_id = @sessionId AND mine.kind <> 'search'
        AND ${held("mine", "my_run")} AND ${visibleChat("my_chat", "my_session")}
        AND ${held("other", "run")} AND ${visibleChat("chat", "session")}
      ORDER BY other.created_at DESC, other.claim_id
      LIMIT @limit
    `);
    this.pruneStmt = db.prepare(`
      DELETE FROM chat_work_claims WHERE NOT EXISTS (
        SELECT 1 FROM durable_runs run
        WHERE run.run_id = chat_work_claims.run_id AND run.status IN ('queued', 'running', 'waiting', 'paused')
      ) AND NOT EXISTS (
        SELECT 1 FROM chat_work_claims wait
        JOIN durable_runs run ON run.run_id = wait.run_id
        WHERE chat_work_claims.answered_at IS NOT NULL AND wait.kind = 'search_wait'
          AND wait.workspace_id = chat_work_claims.workspace_id AND wait.work_key = chat_work_claims.work_key
          AND run.status IN ('queued', 'running', 'waiting', 'paused')
      )
    `);
  }

  /** Starts this search for everyone in the workspace, or joins the chat that is already running it. */
  public claimSearch(input: ClaimChatSearchInput): ChatSearchClaim {
    const { claimId, sessionId, runId, workKey, at } = input;
    return this.db.transaction("immediate", () => {
      const caller = this.callerStmt.get<{ workspace_id: string; lease_owner_id: string }>({ sessionId, runId });
      if (!caller) return { state: "alone" };
      const row = {
        claimId,
        workspaceId: caller.workspace_id,
        sessionId,
        runId,
        leaseOwnerId: caller.lease_owner_id,
        workKey,
        at,
      };
      // On PostgreSQL another chat can insert between the read and the insert. The second look finds its row.
      for (let look = 0; look < 2; look += 1) {
        const open = this.openSearchStmt.get<OpenSearchRow>({ workspaceId: caller.workspace_id, workKey });
        if (open?.live) {
          if (open.session_id === sessionId) return { state: "alone" };
          this.insertWaitStmt.run(row);
          return { state: "theirs", searchId: open.claim_id };
        }
        if (open) this.releaseStmt.run(open.claim_id);
        if (this.insertSearchStmt.run(row).changes > 0) return { state: "mine" };
      }
      return { state: "alone" };
    });
  }

  /** Lets the chats that wait use this search's answer. False when the claim is gone or its worker lost the turn. */
  public answerSearch(claimId: string, at: string): boolean {
    return this.answerStmt.run({ claimId, at }).changes > 0;
  }

  /** What became of the search a chat waits for. Gone also covers a waiting chat that may no longer have the answer. */
  public followSearch(input: { waitId: string; searchId: string }): ChatSearchFollow {
    const row = this.followStmt.get<{ answered_at: string | null; live: number }>({
      waitId: input.waitId,
      searchId: input.searchId,
    });
    if (row?.answered_at) return "answered";
    return row?.live ? "running" : "gone";
  }

  /** Removes a search or a wait by its own id, which only its maker knows. */
  public release(claimId: string): void {
    this.releaseStmt.run(claimId);
  }

  /** Records that this turn changes a file or looks up a topic. Repeats change nothing. */
  public note(input: NoteChatWorkInput): boolean {
    const { claimId, sessionId, runId, kind, workKey, label = null, at } = input;
    return this.insertNoteStmt.run({ claimId, sessionId, runId, kind, workKey, label, at }).changes > 0;
  }

  /** Other chats at work on the same things as this chat, newest first. */
  public listOverlaps(sessionId: string, limit: number): ChatWorkOverlap[] {
    const seen = new Set<string>();
    return this.overlapsStmt.all<OverlapRow>({ sessionId, limit }).flatMap((row) => {
      const identity = JSON.stringify([row.kind, row.work_key, row.session_id]);
      if (seen.has(identity)) return [];
      seen.add(identity);
      return [
        {
          kind: row.kind,
          label: row.label ?? undefined,
          sessionId: row.session_id,
          title: row.title ?? undefined,
        },
      ];
    });
  }

  /** Removes rows whose turn has ended. They count for nothing, except an answer that another chat still waits for. */
  public prune(): number {
    return this.pruneStmt.run().changes;
  }
}
