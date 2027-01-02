import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ConflictError,
  ValidationError,
  type AgentNotePage,
  type AgentNoteRecord,
  type MemoryToolWriteBinding,
  type ToolExecutionTrustLevel,
} from "@goatcitadel/contracts";
import type { DatabaseClient } from "./db.js";
import { MEMORY_NOTE_LIMITS } from "./memory-note-repo.js";
import { memorySessionScope } from "./memory-session-scope.js";

/**
 * Notes that belong to one agent, in one workspace and one project. They have their own table, so no search, context,
 * learning or maintenance that reads shared memory can reach them. Every read here needs the agent.
 *
 * `agent_note_chats` lists the chats in which an agent saw its notes. What it says there is ordinary chat text, so the
 * Gateway keeps those chats out of shared memory and out of other chats' searches.
 */
export const AGENT_NOTES_SQL = `
CREATE TABLE IF NOT EXISTS agent_notes (
  note_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  trust_level TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_notes_owner ON agent_notes(agent_id, workspace_id, project_id);
CREATE TABLE IF NOT EXISTS agent_note_chats (
  session_id TEXT NOT NULL REFERENCES chat_session_meta(session_id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  PRIMARY KEY (session_id, agent_id, project_id)
);
`;

/** The chats `hasUsedNotes` is true for, as a subquery. */
export const AGENT_NOTE_CHATS_SQL = `WITH RECURSIVE below(session_id) AS (
  SELECT session_id FROM agent_note_chats
  UNION SELECT side.child_session_id FROM chat_side_chats AS side
    JOIN below ON side.parent_session_id = below.session_id
) SELECT session_id FROM below`;

/** The project of a chat outside every project. Notes made there stay outside every project too. */
const NO_PROJECT = "";
/** How many notes the operator's list reads at a time. */
export const NOTES_PER_PAGE = 20;
const CURSOR_BREAK = "~";

interface NoteRow {
  note_id: string;
  agent_id: string;
  workspace_id: string;
  project_id: string;
  namespace: string;
  title: string;
  content: string;
  trust_level: string;
  source_session_id: string;
  created_at: string;
  updated_at: string;
}

interface NoteScope {
  agentId: string;
  sessionId: string;
  workspaceId?: string;
}

export class AgentNoteRepository {
  public constructor(private readonly db: DatabaseClient) {}

  /** Fixes the owner and the exact note to replace before anyone approves the write. */
  public prepareWrite(
    input: NoteScope & {
      namespace: string;
      title: string;
      upsert: boolean;
      trustLevel: ToolExecutionTrustLevel;
      expectedItemId?: string;
      expectedSourceHash?: string;
    },
  ): MemoryToolWriteBinding {
    return this.db.transaction("immediate", () => {
      const scope = this.scope(input);
      const { agentId, projectId, ...session } = scope;
      const binding: MemoryToolWriteBinding = {
        ...session,
        trustLevel: input.trustLevel,
        upsertKey: sha256([agentId, scope.workspaceId, projectId, input.namespace, input.title]),
        agentNote: { agentId, projectId },
      };
      if (!input.upsert) return binding;
      const matches = this.db
        .prepare(
          `SELECT * FROM agent_notes WHERE agent_id = ? AND workspace_id = ? AND project_id = ? AND namespace = ?
             AND title = ? ORDER BY note_id LIMIT 2${this.forUpdate}`,
        )
        .all<NoteRow>(agentId, scope.workspaceId, projectId, input.namespace, input.title);
      const [current] = matches;
      if (
        matches.length > 1 ||
        input.expectedItemId !== current?.note_id ||
        input.expectedSourceHash !== (current && noteHash(current))
      ) {
        throw new ConflictError({ message: "Read the current note and its source hash before replacing it." });
      }
      return current ? { ...binding, expectedItemId: current.note_id, expectedSourceHash: noteHash(current) } : binding;
    });
  }

  public write(input: {
    binding: MemoryToolWriteBinding;
    namespace: string;
    title: string;
    content: string;
    upsert: boolean;
  }): AgentNoteRecord {
    assertNoteSize(input);
    return this.db.transaction("immediate", () => {
      const { agentNote, ...session } = input.binding;
      if (!agentNote) throw new ConflictError({ message: "This note has no agent." });
      // One save at a time for each agent, so the check below still holds when the note is written.
      const agent = this.db
        .prepare(`SELECT agent_id FROM agent_profiles WHERE agent_id = ?${this.forUpdate}`)
        .get(agentNote.agentId);
      if (!agent) throw new ConflictError({ message: "The agent this note belongs to no longer exists." });
      const current = this.prepareWrite({ ...session, ...agentNote, ...input });
      // An approval reads its saved target back with the fields in another order.
      if (!isDeepStrictEqual(current, input.binding)) {
        throw new ConflictError({ message: "The chat, project or note changed after review." });
      }
      const noteId = current.expectedItemId ?? randomUUID();
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO agent_notes (
             note_id, agent_id, workspace_id, project_id, namespace, title, content, trust_level, source_session_id,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (note_id) DO UPDATE SET content = excluded.content, trust_level = excluded.trust_level,
             source_session_id = excluded.source_session_id, updated_at = excluded.updated_at`,
        )
        .run(
          noteId,
          agentNote.agentId,
          current.workspaceId,
          agentNote.projectId,
          input.namespace,
          input.title,
          input.content,
          current.trustLevel,
          current.sessionId,
          now,
          now,
        );
      this.markChat(current.sessionId, agentNote.agentId, agentNote.projectId);
      return toNote(this.db.prepare("SELECT * FROM agent_notes WHERE note_id = ?").get<NoteRow>(noteId)!);
    });
  }

  /** The agent's own notes for this chat's workspace and project, best match first, newest first without a query. */
  public search(input: NoteScope & { query?: string; namespace?: string; limit: number }): AgentNoteRecord[] {
    return this.db.transaction("immediate", () => {
      const { agentId, workspaceId, projectId, sessionId } = this.scope(input);
      const rows = this.db
        .prepare(
          `SELECT * FROM agent_notes WHERE agent_id = ? AND workspace_id = ? AND project_id = ?
           ORDER BY updated_at DESC, note_id`,
        )
        .all<NoteRow>(agentId, workspaceId, projectId)
        .filter((row) => input.namespace === undefined || row.namespace === input.namespace);
      const words = wordsOf(input.query ?? "");
      const found = words.length
        ? rows
            .map((row) => ({ row, score: matchScore(row, words) }))
            .filter(({ score }) => score > 0)
            .sort((left, right) => right.score - left.score)
            .map(({ row }) => row)
        : rows;
      const notes = found.slice(0, input.limit).map(toNote);
      if (notes.length) this.markChat(sessionId, agentId, projectId);
      return notes;
    });
  }

  /** One page for the operator, who may see every agent's notes in a workspace. Never hand this to a model. */
  public listForOperator(workspaceId: string, agentId: string, before?: string): AgentNotePage<AgentNoteRecord> {
    const [updatedAt, noteId] = before?.split(CURSOR_BREAK) ?? [];
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_notes WHERE agent_id = ? AND workspace_id = ?
           ${before === undefined ? "" : "AND (updated_at < ? OR (updated_at = ? AND note_id < ?))"}
         ORDER BY updated_at DESC, note_id DESC LIMIT ${NOTES_PER_PAGE + 1}`,
      )
      .all<NoteRow>(
        agentId,
        workspaceId,
        ...(before === undefined ? [] : [updatedAt ?? "", updatedAt ?? "", noteId ?? ""]),
      );
    const items = rows.slice(0, NOTES_PER_PAGE).map(toNote);
    const last = items.at(-1);
    return {
      items,
      ...(last && rows.length > items.length ? { nextBefore: `${last.updatedAt}${CURSOR_BREAK}${last.noteId}` } : {}),
    };
  }

  public delete(workspaceId: string, agentId: string, noteId: string): boolean {
    return (
      this.db
        .prepare("DELETE FROM agent_notes WHERE note_id = ? AND agent_id = ? AND workspace_id = ?")
        .run(noteId, agentId, workspaceId).changes > 0
    );
  }

  /** Whether an agent saw its notes in this chat, or in a chat it is a side chat of. */
  public hasUsedNotes(sessionId: string): boolean {
    return this.marks(sessionId).length > 0;
  }

  /**
   * Whether this chat holds notes that whoever answers now doesn't own: another agent's, or the same agent's from
   * another project. They could then save what they read there.
   */
  public holdsOthersNotes(sessionId: string, agentId: string | undefined): boolean {
    const projectId = this.projectOf(sessionId);
    return this.marks(sessionId).some((mark) => mark.agent_id !== agentId || mark.project_id !== projectId);
  }

  /** A copied chat holds the same text, so it gets the same marks. */
  public copyChatMarks(fromSessionId: string, toSessionId: string): void {
    for (const mark of this.marks(fromSessionId)) this.markChat(toSessionId, mark.agent_id, mark.project_id);
  }

  /** SQLite's immediate transactions already keep other writers out. */
  private get forUpdate(): string {
    return this.db.dialect === "postgres" ? " FOR UPDATE" : "";
  }

  private marks(sessionId: string): Array<{ agent_id: string; project_id: string }> {
    return this.db
      .prepare(
        `WITH RECURSIVE above(session_id) AS (
           SELECT CAST(? AS TEXT)
           UNION SELECT side.parent_session_id FROM chat_side_chats AS side
             JOIN above ON side.child_session_id = above.session_id
         )
         SELECT DISTINCT agent_id, project_id FROM agent_note_chats WHERE session_id IN (SELECT session_id FROM above)`,
      )
      .all<{ agent_id: string; project_id: string }>(sessionId);
  }

  private markChat(sessionId: string, agentId: string, projectId: string): void {
    this.db
      .prepare(
        "INSERT INTO agent_note_chats (session_id, agent_id, project_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      )
      .run(sessionId, agentId, projectId);
  }

  /** The chat decides the workspace and project, never the model or the caller. */
  private scope(input: NoteScope) {
    const session = memorySessionScope(this.db, input.sessionId, input.workspaceId);
    if (session.visibility !== "workspace") {
      throw new ConflictError({ message: "An agent's own notes can't be used in a conversation with someone else." });
    }
    return { ...session, agentId: input.agentId, projectId: this.projectOf(input.sessionId) };
  }

  private projectOf(sessionId: string): string {
    return (
      this.db
        .prepare("SELECT project_id FROM chat_session_projects WHERE session_id = ?")
        .get<{ project_id: string }>(sessionId)?.project_id ?? NO_PROJECT
    );
  }
}

/** Call it before asking anyone to approve, so nobody approves a note that can't be saved. */
export function assertNoteSize(note: { namespace: string; title: string; content: string }): void {
  const tooLong = (["namespace", "title", "content"] as const).find(
    (key) => note[key].length > MEMORY_NOTE_LIMITS[key],
  );
  if (tooLong)
    throw new ValidationError({
      message: `The note's ${tooLong} is too long. It can have up to ${MEMORY_NOTE_LIMITS[tooLong]} characters.`,
    });
  if (!note.content.trim()) throw new ValidationError({ message: "The note has no text." });
}

function toNote(row: NoteRow): AgentNoteRecord {
  return {
    noteId: row.note_id,
    agentId: row.agent_id,
    workspaceId: row.workspace_id,
    ...(row.project_id === NO_PROJECT ? {} : { projectId: row.project_id }),
    namespace: row.namespace,
    title: row.title,
    content: row.content,
    sourceHash: noteHash(row),
    trustLevel: row.trust_level as ToolExecutionTrustLevel,
    sourceSessionId: row.source_session_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const noteHash = (row: NoteRow): string => sha256([row.note_id, row.title, row.content, row.trust_level]);

function wordsOf(text: string): string[] {
  return [
    ...new Set(
      text
        .normalize("NFKC")
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? [],
    ),
  ];
}

/** How many of the words the note has. One in the title counts twice. */
function matchScore(row: NoteRow, words: readonly string[]): number {
  const title = new Set(wordsOf(row.title));
  const content = new Set(wordsOf(row.content));
  return words.reduce((score, word) => score + (title.has(word) ? 2 : 0) + (content.has(word) ? 1 : 0), 0);
}
