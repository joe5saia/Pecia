import {
  AnchorMismatch,
  AnchorRequest,
  anchorAt,
  ArtifactsUnavailable,
  Anchor as AnchorSchema,
  Author,
  CommentId,
  CommitSha,
  FilePath,
  findQuote,
  NotYourComment,
  sameAuthor,
  Thread as ThreadSchema,
  ThreadId,
  ThreadState,
  EditResponse as EditResponseSchema,
  PageRefused,
  ForkTooLarge,
  NotFound,
  RemoteUrl,
  SessionId,
  SessionNotActive,
  SessionState,
  timestampOf,
  Unauthorized,
  WorkspaceName,
  Conflict,
  NotYourSession,
  IdempotencyKeyReuse,
  SessionStarted as SessionStartedSchema,
  tokenSecret,
  workspaceOfSession,
  PrincipalId,
} from "@pecia/wiki-api";
import type {
  BlobSha,
  Anchor,
  CreateThreadRequest,
  EditCommentRequest,
  MoveThreadsRequest,
  MoveThreadsResponse,
  ReplyRequest,
  SetThreadStateRequest,
  Thread,
  ThreadFilter,
  ThreadList,
  CreateSessionRequest,
  SessionCreated,
  CreateWorkspaceResponse,
  EditRequest,
  EditResponse,
  PageSessions,
  ThreadChanges,
  UploadQuery,
  EndSessionResponse,
  LandResponse,
  ListSessionsResponse,
  Timestamp,
  TokenResponse,
  SessionStarted,
  SessionDetail,
  WorkloadBinding,
  GitRemote,
  IdempotencyKey,
} from "@pecia/wiki-api";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Number_ from "effect/Number";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Edit from "./Edit.ts";
import * as Git from "./Git.ts";
import { ForkName, forkOf, GrantId, Repos, TokenId } from "./Repos.ts";
import type { RepoName, RepoToken, TokenHash, TokenScope, TreeSha } from "./Repos.ts";
import { randomHex, sameText, sha256Hex, sha256HexOf } from "./Secrets.ts";
import { schema, Sql } from "./Sql.ts";
import type { SqlValue } from "./Sql.ts";

// One workspace: its main repo, its sessions and its lands (docs/mvp.md,
// "Session lifecycle", "Workspace Durable Object" and "Landing"). The Durable
// Object in WorkspaceObject.ts hosts one of these per workspace name.

/** The errors a workspace call can fail with. The Durable Object declares them so they survive RPC. */
export const WorkspaceErrors = [
  Unauthorized,
  NotFound,
  SessionNotActive,
  ForkTooLarge,
  AnchorMismatch,
  NotYourComment,
  ArtifactsUnavailable,
  Conflict,
  NotYourSession,
  IdempotencyKeyReuse,
  PageRefused,
] as const;

/**
 * A non-idempotent MCP write's key (docs/mcp.md, "Writes"): the same key with
 * the same input answers the kept result, with other input `IdempotencyKeyReuse`.
 */
export interface Once {
  readonly principal: PrincipalId;
  readonly tool: string;
  readonly key: IdempotencyKey;
  readonly inputHash: string;
}

/** Who publishes an edit: the name the commit goes under and the address beside it. */
export interface PageEditor {
  readonly principal: PrincipalId;
  readonly email: string;
  /** The name the edit's comments go under, as the person's other comments do (docs/comments.md, "Who writes"). */
  readonly reader: string;
}

/** Who starts a session over MCP, and which executor may run its git. */
export interface StartBinding {
  readonly principal: PrincipalId;
  readonly grantId: GrantId;
  readonly workload: WorkloadBinding | null;
}

/**
 * Who asks the token exchange for a session's git (docs/mcp.md, "Git"): the
 * workload the session is bound to, or, for a session started without one,
 * the grant that started it.
 */
export type GitHolder = Data.TaggedEnum<{
  Workload: WorkloadBinding & { readonly principal: PrincipalId };
  Grant: { readonly principal: PrincipalId; readonly grantId: GrantId };
}>;
export const GitHolder = Data.taggedEnum<GitHolder>();

/** An Artifacts token for one remote of a session, handed to git by `pecia-git-credential`. */
export interface GitCredential {
  readonly password: string;
  readonly expiresAt: Timestamp;
  readonly principal: PrincipalId;
  readonly grantId: GrantId;
}

/** What a workspace does. It is also the Durable Object's RPC contract, so its values are plain data. */
export interface WorkspaceService {
  /** Create the main repo and its first commit. Safe to repeat. */
  readonly create: (name: WorkspaceName) => Effect.Effect<CreateWorkspaceResponse, ArtifactsUnavailable>;
  /**
   * A workspace learns its name when it is created, so these two take the name
   * the caller asked for: it is what `NotFound` reports when nothing was created.
   */
  readonly createSession: (
    name: WorkspaceName,
    request: CreateSessionRequest,
  ) => Effect.Effect<SessionCreated, NotFound | ArtifactsUnavailable>;
  readonly listSessions: (name: WorkspaceName) => Effect.Effect<ListSessionsResponse, NotFound>;
  readonly endSession: (
    sessionId: SessionId,
  ) => Effect.Effect<EndSessionResponse, NotFound | SessionNotActive | ArtifactsUnavailable>;
  /** End a session over MCP, as the principal that started it. A repeat answers the state it ended in. */
  readonly endSessionAs: (
    sessionId: SessionId,
    principal: PrincipalId,
  ) => Effect.Effect<EndSessionResponse, NotFound | NotYourSession | ArtifactsUnavailable>;
  /** A session started over MCP for `binding`'s principal, once per idempotency key. */
  readonly startSession: (
    name: WorkspaceName,
    request: CreateSessionRequest,
    binding: StartBinding,
    once: Once,
  ) => Effect.Effect<SessionStarted, NotFound | IdempotencyKeyReuse | ArtifactsUnavailable>;
  readonly getSession: (sessionId: SessionId) => Effect.Effect<SessionDetail, NotFound | ArtifactsUnavailable>;
  /**
   * Keep the hash of a wiki:git token the token exchange issues for an active
   * session bound to this holder (docs/mcp.md, "The token exchange"): its
   * workload, or its grant when it was started without one.
   * Answers the grant the session was started with, for the Worker to check.
   */
  readonly issueGitToken: (
    sessionId: SessionId,
    holder: GitHolder,
    tokenHash: TokenHash,
    // A `Timestamp`, not a `DateTime`: the call crosses Durable Object RPC.
    expiresAt: Timestamp,
  ) => Effect.Effect<{ readonly grantId: GrantId }, NotFound | SessionNotActive | NotYourSession>;
  /** An Artifacts token for one remote of the session, for a wiki:git token. Counts as activity. */
  readonly gitCredential: (
    sessionId: SessionId,
    tokenHash: TokenHash,
    remote: GitRemote,
  ) => Effect.Effect<GitCredential, Unauthorized | NotFound | SessionNotActive | ArtifactsUnavailable>;
  /** The principal and grant a session started over MCP is bound to, or `undefined` for one an orchestrator started. */
  readonly bindingOf: (sessionId: SessionId) => Effect.Effect<StartBinding | undefined, NotFound>;
  /**
   * The session's tokens: the ones handed out before until shortly before they
   * expire, then new ones. A sandbox asks on every git operation.
   */
  // The session key is text in this interface because it is the Durable Object's RPC contract, which a
  // `Redacted` does not survive. `mintTokens`, `land` and `sessionAuthor` make it `Redacted` where it arrives.
  readonly mintTokens: (
    sessionId: SessionId,
    sessionKey: string,
  ) => Effect.Effect<TokenResponse, Unauthorized | NotFound | SessionNotActive | ArtifactsUnavailable>;
  readonly land: (
    sessionId: SessionId,
    sessionKey: string,
  ) => Effect.Effect<
    LandResponse,
    Unauthorized | NotFound | SessionNotActive | ForkTooLarge | PageRefused | ArtifactsUnavailable
  >;
  /** Land over MCP, as the principal that started the session, only if the fork's head is `expectedForkHead`. */
  readonly landAs: (
    sessionId: SessionId,
    principal: PrincipalId,
    expectedForkHead: CommitSha,
  ) => Effect.Effect<
    LandResponse,
    NotFound | SessionNotActive | NotYourSession | ForkTooLarge | PageRefused | Conflict | ArtifactsUnavailable
  >;
  /**
   * Commit a person's edit on top of main and move main to it (docs/editing.md).
   * Each change names the version of its page the person read; a page that is
   * no longer at it fails with `Conflict`, and nothing is committed.
   */
  readonly edit: (
    name: WorkspaceName,
    editor: PageEditor,
    request: EditRequest,
  ) => Effect.Effect<
    EditResponse,
    NotFound | Conflict | PageRefused | AnchorMismatch | IdempotencyKeyReuse | ArtifactsUnavailable
  >;
  /** Commit one file of any kind on top of main, like an edit of one page (docs/editing.md, "Uploads"). */
  readonly upload: (
    name: WorkspaceName,
    editor: PageEditor,
    request: UploadQuery,
    bytes: Uint8Array<ArrayBuffer>,
  ) => Effect.Effect<EditResponse, NotFound | Conflict | PageRefused | IdempotencyKeyReuse | ArtifactsUnavailable>;
  /**
   * The active sessions whose fork has another version of the page at `path` than main, changed
   * since the fork's own work began (docs/editing.md, "Sessions that have the page").
   */
  readonly pageSessions: (
    name: WorkspaceName,
    path: FilePath,
  ) => Effect.Effect<PageSessions, NotFound | ArtifactsUnavailable>;
  /**
   * End every session idle longer than the timeout, and delete or park every
   * closed fork whose settle period is over. The Durable Object's alarm calls it.
   */
  readonly sweep: () => Effect.Effect<void>;

  // Comment threads (docs/comments.md). The Worker passes who writes: a person
  // by the email Access verified, an agent by `sessionAuthor`.

  /** The agent of an active session, for a sandbox presenting its session key. Counts as activity. */
  readonly sessionAuthor: (
    sessionId: SessionId,
    sessionKey: string,
  ) => Effect.Effect<Author, Unauthorized | NotFound | SessionNotActive>;
  /** The agent of an active session started over MCP, for the principal that started it. Counts as activity. */
  readonly sessionAuthorAs: (
    sessionId: SessionId,
    principal: PrincipalId,
  ) => Effect.Effect<Author, NotFound | SessionNotActive | NotYourSession>;
  readonly listThreads: (name: WorkspaceName, filter: ThreadFilter) => Effect.Effect<ThreadList, NotFound>;
  readonly createThread: (
    name: WorkspaceName,
    author: Author,
    request: CreateThreadRequest,
    once?: Once,
  ) => Effect.Effect<Thread, NotFound | AnchorMismatch | IdempotencyKeyReuse | ArtifactsUnavailable>;
  /** Over MCP, only if the thread is at `expectedRevision`. */
  readonly reply: (
    name: WorkspaceName,
    author: Author,
    threadId: ThreadId,
    request: ReplyRequest,
    expectedRevision?: number,
    once?: Once,
  ) => Effect.Effect<Thread, NotFound | AnchorMismatch | Conflict | IdempotencyKeyReuse | ArtifactsUnavailable>;
  readonly setThreadState: (
    name: WorkspaceName,
    author: Author,
    threadId: ThreadId,
    request: SetThreadStateRequest,
    expectedRevision?: number,
  ) => Effect.Effect<Thread, NotFound | Conflict>;
  /** Change a comment's text. Only the person who wrote it may; an agent never edits. */
  readonly editComment: (
    name: WorkspaceName,
    author: Author,
    commentId: CommentId,
    request: EditCommentRequest,
  ) => Effect.Effect<Thread, NotFound | NotYourComment>;
  /** Delete a comment, leaving its place in the thread. Only its writer may: a person by name, an agent by session. */
  readonly deleteComment: (
    name: WorkspaceName,
    author: Author,
    commentId: CommentId,
    expectedRevision?: number,
  ) => Effect.Effect<Thread, NotFound | NotYourComment | Conflict>;
  /**
   * Point every thread on the page `from` at the page `to`, after a page was
   * renamed. Over MCP, only if the page's threads are exactly `expectedThreads`.
   */
  readonly moveThreads: (
    name: WorkspaceName,
    request: MoveThreadsRequest,
    expectedThreads?: ReadonlyArray<{ readonly id: ThreadId; readonly revision: number }>,
  ) => Effect.Effect<MoveThreadsResponse & { readonly threadIds: ReadonlyArray<ThreadId> }, NotFound | Conflict>;
}

export class Workspace extends Context.Service<Workspace, WorkspaceService>()("pecia/Workspace") {}

export class WorkspaceConfig extends Context.Service<
  WorkspaceConfig,
  {
    /** A session with no token request or land for this long is ended. */
    readonly idleTimeoutMs: number;
    /**
     * How long a closed fork is kept before it is looked at again and deleted.
     * Revoking a fork's tokens stops new pushes, but Artifacts does not say what
     * happens to a push that was already authorized, and it has no way to make a
     * repo read-only or to delete it only if its head is unchanged. So a fork is
     * never deleted on the strength of a head read while such a push could still
     * finish. The default, ten minutes, is far longer than a push within
     * Artifacts' 64 MiB limit should take.
     */
    readonly forkSettleMs: number;
    /** A sweep that could not end or settle a session tries again after this long. */
    readonly sweepRetryMs: number;
    /**
     * Fork and main tokens handed to a sandbox live this long. A sandbox is
     * handed new ones in the last twelfth of it (five minutes of the default
     * hour), so none expires mid-push.
     */
    readonly sandboxTokenTtlSeconds: number;
    /** Artifacts tokens handed to `pecia-git-credential` live this long (`PECIA_GIT_TOKEN_TTL`). */
    readonly gitTokenTtlSeconds: number;
    /** Ask for `sweep` to run at this time, replacing any earlier request; `undefined` cancels it. */
    readonly wakeAt: (time: DateTime.DateTime | undefined) => Effect.Effect<void>;
  }
>()("pecia/WorkspaceConfig") {}

/** The tokens a land uses are revoked when it finishes; this bounds them if that fails. */
const landTokenTtlSeconds = 300;

const WorkspaceRow = Schema.Struct({
  name: WorkspaceName,
  main_remote: RemoteUrl,
  base_sha: CommitSha,
});
interface WorkspaceRow extends Schema.Schema.Type<typeof WorkspaceRow> {}

const SessionRow = Schema.Struct({
  session_id: SessionId,
  fork_name: ForkName,
  // Empty between the session's row and its fork being created (`createSession`).
  fork_remote: RemoteUrl,
  session_key_hash: Schema.String,
  agent: Schema.String,
  model: Schema.String,
  state: SessionState,
  created_at: Schema.Number,
  last_active_at: Schema.Number,
  ended_at: Schema.NullOr(Schema.Number),
});
interface SessionRow extends Schema.Schema.Type<typeof SessionRow> {}

// The tokens are text in the table and redacted everywhere between it and the answer to the sandbox.
const TokensRow = Schema.Struct({
  fork_write_token: Schema.RedactedFromValue(Schema.String),
  main_read_token: Schema.RedactedFromValue(Schema.String),
  expires_at: Schema.Number,
});
interface TokensRow extends Schema.Schema.Type<typeof TokensRow> {}

const NextRow = Schema.Struct({ next: Schema.NullOr(Schema.DateTimeUtcFromMillis) });

const BindingRow = Schema.Struct({
  session_id: SessionId,
  principal: PrincipalId,
  grant_id: GrantId,
  issuer: Schema.NullOr(Schema.String),
  subject: Schema.NullOr(Schema.String),
});
interface BindingRow extends Schema.Schema.Type<typeof BindingRow> {}

const GitTokenRow = Schema.Struct({ session_id: SessionId, expires_at: Schema.Number });
const TokenIdRow = Schema.Struct({ token_id: TokenId });
const OnceRow = Schema.Struct({ input_hash: Schema.String, result: Schema.String });
const EditRow = Schema.Struct({ sha: CommitSha, from_sha: CommitSha, input_hash: Schema.String });
const RevisionRow = Schema.Struct({ thread_id: ThreadId, path: FilePath, revision: Schema.Number });

/** How long an idempotency key keeps its answer. */
const onceTtlMs = 24 * 60 * 60 * 1000;

const bindingOf = (row: BindingRow): StartBinding => ({
  principal: row.principal,
  grantId: row.grant_id,
  workload: row.issuer === null || row.subject === null ? null : { issuer: row.issuer, subject: row.subject },
});

const ThreadRow = Schema.Struct({
  thread_id: ThreadId,
  path: FilePath,
  anchor: Schema.NullOr(Schema.fromJsonString(AnchorSchema)),
  state: ThreadState,
  revision: Schema.Number,
  created_at: Schema.Number,
  resolved_at: Schema.NullOr(Schema.Number),
  resolved_by: Schema.NullOr(Schema.fromJsonString(Author)),
});
interface ThreadRow extends Schema.Schema.Type<typeof ThreadRow> {}

const CommentRow = Schema.Struct({
  comment_id: CommentId,
  thread_id: ThreadId,
  author: Schema.fromJsonString(Author),
  body: Schema.String,
  created_at: Schema.Number,
  edited_at: Schema.NullOr(Schema.Number),
  deleted_at: Schema.NullOr(Schema.Number),
});
interface CommentRow extends Schema.Schema.Type<typeof CommentRow> {}

const timeOf = (ms: number) => timestampOf(DateTime.makeUnsafe(ms));

const threadOf = (row: ThreadRow, comments: ReadonlyArray<CommentRow>): Thread => ({
  id: row.thread_id,
  path: row.path,
  anchor: row.anchor,
  state: row.state,
  revision: row.revision,
  createdAt: timeOf(row.created_at),
  resolvedAt: row.resolved_at === null ? null : timeOf(row.resolved_at),
  resolvedBy: row.resolved_by,
  comments: comments.map((comment) => ({
    id: comment.comment_id,
    author: comment.author,
    body: comment.body,
    createdAt: timeOf(comment.created_at),
    editedAt: comment.edited_at === null ? null : timeOf(comment.edited_at),
    deletedAt: comment.deleted_at === null ? null : timeOf(comment.deleted_at),
  })),
});

/** The fields of an event about a comment or thread: who wrote it. */
type ByAuthor = { readonly author: "person" } | { readonly author: "agent"; readonly sessionId: string };

/** Who wrote something, for usage events: a person's name stays out of the logs. */
const authorField = (author: Author): ByAuthor =>
  Author.match(author, {
    Person: (): ByAuthor => ({ author: "person" }),
    Agent: ({ sessionId }): ByAuthor => ({ author: "agent", sessionId }),
  });

/** The fields of an event about a session. */
interface OfSession {
  readonly workspace: string;
  readonly sessionId: string;
  readonly agent: string;
  readonly model: string;
}

/** The fields of an event about a person's edit. */
interface OfEdit {
  readonly workspace: string;
  readonly principal: string;
  readonly changes: number;
}

/** The fields of a published edit: its commit, and how many threads it re-pinned and resolved. */
interface Published {
  readonly status: "published";
  readonly mainSha: string;
  readonly sha: string;
  readonly repinned: number;
  readonly resolved: number;
}

/**
 * The usage events, by name, with the fields each one is logged with. It is the table in
 * docs/operations.md, "Monitor usage": an event or field added here is added there too.
 */
interface UsageEvents {
  readonly "workspace.created": { readonly workspace: string; readonly baseSha: string };
  readonly "session.created": OfSession;
  readonly "tokens.minted": {
    readonly workspace: string;
    readonly sessionId: string;
    readonly remote?: GitRemote;
  };
  readonly land: OfSession & {
    readonly status: "landed" | "behind" | "nothing_to_land";
    readonly mainSha: string;
    /** `undefined` for a fork with no main branch, which has nothing to land. */
    readonly forkHead: string | undefined;
    readonly packBytes?: number;
    readonly objects?: number;
    readonly inflatedBytes?: number;
  };
  /** Over a landing limit, or with a name no page may be beside (`Git.land`). */
  readonly "land.refused": OfSession & {
    readonly mainSha: string;
    readonly forkHead: string;
  } & (
      | { readonly limit: ForkTooLarge["limit"]; readonly max: number }
      | { readonly reason: PageRefused["reason"]; readonly path: string }
    );
  readonly "session.ended": OfSession & {
    readonly state: "closed" | "parked";
    readonly reason: "closed" | "idle";
    readonly forkHead: string | undefined;
  };
  readonly "session.settled": OfSession & {
    readonly state: "deleted" | "parked";
    readonly forkHead: string | undefined;
  };
  readonly "page.edit": OfEdit &
    (
      | (Published & { readonly packBytes: number })
      | (Published & { readonly recovered: true })
      | { readonly status: "unchanged"; readonly mainSha: string }
      | { readonly status: "conflict"; readonly path: string }
      | {
          readonly status: "refused";
          readonly path: string;
          readonly reason: PageRefused["reason"] | AnchorMismatch["reason"];
        }
    );
  readonly "git.token_issued": { readonly workspace: string; readonly sessionId: string } & (
    | { readonly via: "workload"; readonly issuer: string }
    | { readonly via: "grant" }
  );
  readonly "thread.created": ByAuthor & {
    readonly workspace: string;
    readonly threadId: string;
    readonly path: string;
    readonly anchored: boolean;
  };
  readonly "thread.replied": ByAuthor & {
    readonly workspace: string;
    readonly threadId: string;
    readonly repinned: boolean;
  };
  readonly "thread.resolved": ByAuthor & { readonly workspace: string; readonly threadId: string };
  readonly "thread.reopened": ByAuthor & { readonly workspace: string; readonly threadId: string };
  readonly "threads.moved": {
    readonly workspace: string;
    readonly from: string;
    readonly to: string;
    readonly moved: number;
  };
  readonly "comment.edited": ByAuthor & {
    readonly workspace: string;
    readonly threadId: string;
    readonly commentId: string;
  };
  readonly "comment.deleted": ByAuthor & {
    readonly workspace: string;
    readonly threadId: string;
    readonly commentId: string;
  };
}

/** One log line per event, with the fields usage is measured by. */
const record = <Name extends keyof UsageEvents>(event: Name, fields: UsageEvents[Name]): Effect.Effect<void> =>
  Effect.annotateLogs(Effect.logInfo(event), { event, ...fields });

const landNote = (session: SessionRow): string =>
  [`pecia-session: ${session.session_id}`, `pecia-agent: ${session.agent}`, `pecia-model: ${session.model}`].join("\n");

const unavailable = (error: Git.GitError) => new ArtifactsUnavailable({ message: error.message });

interface Found {
  readonly session: SessionRow;
  readonly base: WorkspaceRow;
}

/** An edit as the workspace makes it: a person's changes, or the one change of an upload. */
interface EditInput {
  readonly changes: ReadonlyArray<Edit.Change>;
  readonly message: string | undefined;
  readonly threads: ThreadChanges | undefined;
}

/** The message of an edit that names none. */
const messageOf = (changes: ReadonlyArray<Edit.Change>): string => {
  const [first] = changes;
  if (changes.length !== 1 || first === undefined) {
    return `Edit ${changes.length} pages`;
  }
  return Match.valueTags(first, {
    Write: ({ path, expected }) => `${expected === null ? "Add" : "Edit"} ${path}`,
    Upload: ({ path, expected }) => `${expected === null ? "Add" : "Replace"} ${path}`,
    Move: ({ from, to }) => `Rename ${from} to ${to}`,
    Delete: ({ path }) => `Delete ${path}`,
  });
};

/** The text each page an edit writes gets, by path: what a re-pinned thread's passage is found in. */
const writtenBy = (changes: ReadonlyArray<Edit.Change>): ReadonlyMap<string, string> =>
  new Map(changes.flatMap((change) => (change._tag === "Write" ? [[change.path, change.content] as const] : [])));

/** At most this many active sessions, the ones active last, are looked at for a page. */
const pageSessionsLimit = 10;

/** How far back a fork's commits are read to find where its own work began. */
const forkLogLimit = 30;

const requireActive = (session: SessionRow): Effect.Effect<void, SessionNotActive> =>
  session.state === "active"
    ? Effect.void
    : Effect.fail(new SessionNotActive({ sessionId: session.session_id, state: session.state }));

/** A write over MCP names the revision it read; another one fails with `Conflict`. */
const requireRevision = (thread: Thread, expected: number | undefined): Effect.Effect<void, Conflict> =>
  expected === undefined || thread.revision === expected
    ? Effect.void
    : Effect.fail(
        new Conflict({
          resource: "thread",
          id: thread.id,
          expected: String(expected),
          actual: String(thread.revision),
        }),
      );

/** Threads and their revisions as one comparable string. */
const describeRevisions = (threads: ReadonlyArray<{ readonly id: string; readonly revision: number }>) =>
  threads
    .map((thread) => `${thread.id}@${thread.revision}`)
    .toSorted()
    .join(",");

export const layer: Layer.Layer<Workspace, never, Sql | Repos | WorkspaceConfig> = Layer.effect(
  Workspace,
  Effect.gen(function* () {
    const sql = yield* Sql;
    const repos = yield* Repos;
    const config = yield* WorkspaceConfig;
    // Anything that reads main's head and then acts on it runs under this lock,
    // so only one land moves main at a time and a session doesn't end mid-land.
    const lock = yield* Semaphore.make(1);
    // Handing a sandbox its tokens and cutting a sandbox off exclude each other,
    // so a token is never issued to a session that is ending: the mint finishes
    // first and its token is revoked with the rest, or it starts afterwards and
    // finds the session ended. It is a lock of its own so that a mint does not
    // wait for another session's land. Where both are held, `lock` is taken first.
    const access = yield* Semaphore.make(1);

    const applySchema = Effect.forEach(schema, (statement) => sql.exec(statement), { discard: true });
    /** Whether the workspace was created. An object nobody created has no tables, and looking must not create them. */
    const isCreated = Effect.map(
      sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace'"),
      (tables) => tables.length > 0,
    );
    // A workspace created before a table was added gets it here.
    if (yield* isCreated) {
      yield* applySchema;
    }

    /** Run a query and decode its rows. SQLite returns them untyped; one that doesn't match its table is a defect. */
    const select = <S extends Schema.Top>(row: S, query: string, ...bindings: ReadonlyArray<SqlValue>) =>
      sql.exec(query, ...bindings).pipe(
        Effect.flatMap((rows) => Schema.decodeUnknownEffect(Schema.Array(row))(rows)),
        Effect.orDie,
      );

    const workspace: Effect.Effect<WorkspaceRow | undefined> = Effect.gen(function* () {
      if (!(yield* isCreated)) {
        return undefined;
      }
      const rows = yield* select(WorkspaceRow, "SELECT name, main_remote, base_sha FROM workspace");
      return rows[0];
    });

    const requireWorkspace = (name: WorkspaceName): Effect.Effect<WorkspaceRow, NotFound> =>
      Effect.flatMap(workspace, (row) =>
        row === undefined ? Effect.fail(new NotFound({ resource: "workspace", id: name })) : Effect.succeed(row),
      );

    /** The session and its workspace, whatever the session's state. */
    const findSession = Effect.fn("Workspace.findSession")(function* (
      sessionId: SessionId,
    ): Effect.fn.Return<Found, NotFound> {
      const unknown = new NotFound({ resource: "session", id: sessionId });
      const base = yield* workspace;
      if (base === undefined) {
        return yield* unknown;
      }
      const rows = yield* select(SessionRow, "SELECT * FROM sessions WHERE session_id = ?", sessionId);
      const session = rows[0];
      if (session === undefined) {
        return yield* unknown;
      }
      return { session, base };
    });

    /** The session and its workspace, for a sandbox presenting its session key. */
    const authorize = Effect.fn("Workspace.authorize")(function* (
      sessionId: SessionId,
      sessionKey: Redacted.Redacted,
    ): Effect.fn.Return<Found, Unauthorized | NotFound | SessionNotActive> {
      const found = yield* findSession(sessionId);
      // The key is checked first: only its holder learns that the session has ended. Only its hash is kept.
      if (!sameText(yield* sha256Hex(Redacted.value(sessionKey)), found.session.session_key_hash)) {
        return yield* new Unauthorized();
      }
      yield* requireActive(found.session);
      return found;
    });

    /** The binding of a session started over MCP, if it has one. */
    const bindingRow = Effect.fn("Workspace.bindingRow")(function* (sessionId: SessionId) {
      const [row] = yield* select(BindingRow, "SELECT * FROM session_bindings WHERE session_id = ?", sessionId);
      return row;
    });

    /** The session and its workspace, for the principal that started it over MCP. */
    const authorizeAs = Effect.fn("Workspace.authorizeAs")(function* (
      sessionId: SessionId,
      principal: PrincipalId,
    ): Effect.fn.Return<Found & { readonly binding: BindingRow }, NotFound | NotYourSession> {
      const found = yield* findSession(sessionId);
      const binding = yield* bindingRow(sessionId);
      // A session an orchestrator started has no binding: MCP reads it but does not change it.
      if (binding === undefined || binding.principal !== principal) {
        return yield* new NotYourSession({ sessionId });
      }
      return { ...found, binding };
    });

    // Two calls with one idempotency key run one at a time, so the second finds the first's answer.
    const onceLock = yield* Semaphore.make(1);

    /**
     * Run `write` once per idempotency key (docs/mcp.md, "Writes"). The answer is
     * kept as JSON of `result` for a day; it is an MCP projection, so it holds no secret.
     */
    const withOnce = <S extends Schema.Codec<unknown, unknown>, E>(
      once: Once | undefined,
      result: S,
      write: Effect.Effect<S["Type"], E>,
    ): Effect.Effect<S["Type"], E | IdempotencyKeyReuse> =>
      once === undefined ? write : writeOnce(once, result, write);

    /** `write` the first time `once`'s key is used; its kept answer after that, for the same input. */
    const writeOnce = Effect.fn("Workspace.writeOnce")(
      function* <S extends Schema.Codec<unknown, unknown>, E>(
        once: Once,
        result: S,
        write: Effect.Effect<S["Type"], E>,
      ): Effect.fn.Return<S["Type"], E | IdempotencyKeyReuse> {
        const codec = Schema.fromJsonString(result);
        const now = yield* Clock.currentTimeMillis;
        yield* sql.exec("DELETE FROM idempotency_keys WHERE created_at <= ?", now - onceTtlMs);
        const [kept] = yield* select(
          OnceRow,
          "SELECT input_hash, result FROM idempotency_keys WHERE principal = ? AND tool = ? AND key = ?",
          once.principal,
          once.tool,
          once.key,
        );
        if (kept !== undefined) {
          if (kept.input_hash !== once.inputHash) {
            return yield* new IdempotencyKeyReuse({ key: once.key });
          }
          return yield* Effect.orDie(Schema.decodeUnknownEffect(codec)(kept.result));
        }
        const answer = yield* write;
        yield* sql.exec(
          "INSERT INTO idempotency_keys (principal, tool, key, input_hash, result, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          once.principal,
          once.tool,
          once.key,
          once.inputHash,
          yield* Effect.orDie(Schema.encodeUnknownEffect(codec)(answer)),
          now,
        );
        return answer;
      },
      (effect) => onceLock.withPermit(effect),
    );

    const touch = (sessionId: SessionId): Effect.Effect<void> =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        sql.exec("UPDATE sessions SET last_active_at = ? WHERE session_id = ?", now, sessionId),
      );

    /** Ask to be woken when the first active session reaches the idle timeout or the first closed fork has settled. */
    const scheduleSweep = Effect.fn("Workspace.scheduleSweep")(function* (
      notBefore?: DateTime.DateTime,
    ): Effect.fn.Return<void> {
      const rows = yield* select(
        NextRow,
        `SELECT MIN(CASE state WHEN 'active' THEN last_active_at + ? ELSE ended_at + ? END) AS next
        FROM sessions WHERE state IN ('active', 'closed')`,
        config.idleTimeoutMs,
        config.forkSettleMs,
      );
      const next = rows[0]?.next ?? null;
      if (next === null || notBefore === undefined) {
        return yield* config.wakeAt(next ?? undefined);
      }
      return yield* config.wakeAt(DateTime.max(next, notBefore));
    });

    /** A token for the service's own git calls, revoked when the enclosing scope closes. */
    const scopedToken = (
      repo: RepoName,
      scope: TokenScope,
    ): Effect.Effect<RepoToken, ArtifactsUnavailable, Scope.Scope> =>
      Effect.acquireRelease(repos.mintToken(repo, scope, landTokenTtlSeconds), (token) =>
        // The token expires by itself, so a failed revoke is worth a log line and no more.
        Effect.catch(repos.revokeToken(repo, token.id), (error) =>
          Effect.logWarning("service token not revoked", { repo, scope, error: error.message }),
        ),
      );

    /**
     * A new repo is empty. Give main a first commit, so every fork has a `main`
     * to clone and `git merge upstream/main` has something to merge.
     */
    const seedMain = Effect.fn("Workspace.seedMain")(
      function* (
        name: WorkspaceName,
        mainRemote: RemoteUrl,
      ): Effect.fn.Return<CommitSha, Git.GitError | ArtifactsUnavailable, Scope.Scope> {
        const token = yield* scopedToken(name, "write");
        return yield* Git.seed(
          { url: mainRemote, token: token.token },
          { "README.md": `# ${name}\n\nA shared wiki for agents.\n` },
        );
      },
      (effect) => Effect.scoped(effect),
      (effect) => Effect.catchTag(effect, "GitError", (error) => Effect.fail(unavailable(error))),
    );

    /** Fast-forward main to the session's fork, with tokens that live only for this call. */
    const publish = Effect.fn("Workspace.publish")(
      function* (
        session: SessionRow,
        base: WorkspaceRow,
        mainHead: CommitSha,
        expectedForkHead: CommitSha | undefined,
      ): Effect.fn.Return<
        Git.LandOutcome,
        ForkTooLarge | PageRefused | Git.GitError | ArtifactsUnavailable,
        Scope.Scope
      > {
        const forkToken = yield* scopedToken(session.fork_name, "read");
        const mainToken = yield* scopedToken(base.name, "write");
        return yield* Git.land({
          fork: { url: session.fork_remote, token: forkToken.token },
          main: { url: base.main_remote, token: mainToken.token },
          mainHead,
          expectedForkHead,
          note: landNote(session),
          limits: Git.landLimits,
        });
      },
      (effect) => Effect.scoped(effect),
      (effect) => Effect.catchTag(effect, "GitError", (error) => Effect.fail(unavailable(error))),
    );

    /**
     * Whether main has everything a fork with this head has. Main only ever
     * points at its first commit, at a landed head or at the commit of a
     * person's edit, so a fork whose head is one of those has nothing unlanded.
     * So does a fork that does not exist.
     */
    const isLanded = (forkHead: CommitSha | undefined, base: WorkspaceRow): Effect.Effect<boolean> =>
      forkHead === undefined || forkHead === base.base_sha
        ? Effect.succeed(true)
        : Effect.map(
            sql.exec(
              "SELECT 1 FROM lands WHERE to_sha = ? UNION ALL SELECT 1 FROM edits WHERE sha = ? LIMIT 1",
              forkHead,
              forkHead,
            ),
            (rows) => rows.length > 0,
          );

    /**
     * End an active session: cut the sandbox off, then park the fork if it has
     * unlanded commits and close it otherwise.
     *
     * The tokens are revoked before the fork is looked at, so no push that starts
     * afterwards is accepted. Nothing is deleted here: a push that was already
     * under way can still finish after the head was read, and `settle` looks
     * again once it must have.
     */
    const end = Effect.fn("Workspace.end")(
      function* (
        session: SessionRow,
        base: WorkspaceRow,
        reason: "closed" | "idle",
      ): Effect.fn.Return<EndSessionResponse, ArtifactsUnavailable> {
        yield* repos.revokeAllTokens(session.fork_name);
        yield* sql.exec("DELETE FROM session_tokens WHERE session_id = ?", session.session_id);
        // A wiki:git token stops at once; the main read tokens handed out for git are revoked by ID.
        yield* sql.exec("DELETE FROM git_tokens WHERE session_id = ?", session.session_id);
        // One that expired a minute ago or more needs no call: Artifacts no longer accepts it.
        const mainTokens = yield* select(
          TokenIdRow,
          "SELECT token_id FROM main_read_tokens WHERE session_id = ? AND expires_at > ?",
          session.session_id,
          (yield* Clock.currentTimeMillis) - 60_000,
        );
        yield* Effect.forEach(mainTokens, (row) => repos.revokeToken(base.name, row.token_id), { discard: true });
        yield* sql.exec("DELETE FROM main_read_tokens WHERE session_id = ?", session.session_id);
        const forkHead = yield* repos.head(session.fork_name);
        const state = (yield* isLanded(forkHead, base)) ? "closed" : "parked";
        yield* sql.exec(
          "UPDATE sessions SET state = ?, ended_at = ? WHERE session_id = ?",
          state,
          yield* Clock.currentTimeMillis,
          session.session_id,
        );
        yield* record("session.ended", {
          workspace: base.name,
          sessionId: session.session_id,
          agent: session.agent,
          model: session.model,
          state,
          reason,
          forkHead,
        });
        return { state };
      },
      (effect) => access.withPermit(effect),
    );

    /**
     * Finish a closed session whose settle period is over: delete the fork if
     * main still has everything in it, park it if a late push brought commits.
     */
    const settle = Effect.fn("Workspace.settle")(function* (
      session: SessionRow,
      base: WorkspaceRow,
    ): Effect.fn.Return<void, ArtifactsUnavailable> {
      const forkHead = yield* repos.head(session.fork_name);
      const landed = yield* isLanded(forkHead, base);
      if (landed) {
        yield* repos.delete(session.fork_name);
      }
      const state = landed ? "deleted" : "parked";
      yield* sql.exec("UPDATE sessions SET state = ? WHERE session_id = ?", state, session.session_id);
      yield* record("session.settled", {
        workspace: base.name,
        sessionId: session.session_id,
        agent: session.agent,
        model: session.model,
        state,
        forkHead,
      });
    });

    const create: WorkspaceService["create"] = Effect.fn("Workspace.create")(
      function* (name: WorkspaceName) {
        const mainRemote = yield* repos.ensure(name);
        const existing = yield* repos.head(name);
        const baseSha = existing ?? (yield* seedMain(name, mainRemote));
        yield* applySchema;
        const inserted = yield* sql.exec(
          "INSERT INTO workspace (name, main_remote, base_sha, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING name",
          name,
          mainRemote,
          baseSha,
          yield* Clock.currentTimeMillis,
        );
        if (inserted.length > 0) {
          yield* record("workspace.created", { workspace: name, baseSha });
        }
        return { workspace: name, mainRemote };
      },
      (effect) => lock.withPermit(effect),
    );

    const createSession: WorkspaceService["createSession"] = Effect.fn("Workspace.createSession")(function* (
      name: WorkspaceName,
      request: CreateSessionRequest,
    ) {
      const base = yield* requireWorkspace(name);
      const sessionId = SessionId.make(`${base.name}.${yield* randomHex(8)}`);
      const sessionKey = Redacted.make(yield* randomHex(32));
      const forkName = forkOf(sessionId);
      const now = yield* Clock.currentTimeMillis;
      // The row goes in before the fork exists, so a fork is never without a
      // session: whatever happens next, ending the session deletes it.
      yield* sql.exec(
        `INSERT INTO sessions
        (session_id, fork_name, fork_remote, session_key_hash, agent, model, state, created_at, last_active_at)
        VALUES (?, ?, '', ?, ?, ?, 'active', ?, ?)`,
        sessionId,
        forkName,
        // Only the key's hash is kept.
        yield* sha256Hex(Redacted.value(sessionKey)),
        request.agent,
        request.model,
        now,
        now,
      );
      yield* scheduleSweep();
      // The fork may exist even though the call failed. Forget the session
      // only once the fork is known to be gone; otherwise the sweep ends it.
      const forget = Effect.gen(function* () {
        yield* repos.delete(forkName);
        yield* sql.exec("DELETE FROM sessions WHERE session_id = ?", sessionId);
        yield* scheduleSweep();
      });
      const forkRemote = yield* Effect.tapError(repos.fork(base.name, forkName), () =>
        Effect.catch(forget, (error) =>
          Effect.logWarning("session.create: fork not cleaned up", { sessionId, error: error.message }),
        ),
      );
      yield* sql.exec("UPDATE sessions SET fork_remote = ? WHERE session_id = ?", forkRemote, sessionId);
      yield* record("session.created", { workspace: base.name, sessionId, agent: request.agent, model: request.model });
      // Where the key leaves the program: the answer to the orchestrator that created the session.
      return { sessionId, sessionKey: Redacted.value(sessionKey), forkRemote, mainRemote: base.main_remote };
    });

    const listSessions: WorkspaceService["listSessions"] = Effect.fn("Workspace.listSessions")(function* (
      name: WorkspaceName,
    ) {
      yield* requireWorkspace(name);
      const rows = yield* select(SessionRow, "SELECT * FROM sessions ORDER BY created_at, session_id");
      return rows.map((row) => ({
        sessionId: row.session_id,
        agent: row.agent,
        state: row.state,
        createdAt: timestampOf(DateTime.makeUnsafe(row.created_at)),
        lastActiveAt: timestampOf(DateTime.makeUnsafe(row.last_active_at)),
      }));
    });

    const endSession: WorkspaceService["endSession"] = Effect.fn("Workspace.endSession")(
      function* (sessionId: SessionId) {
        const { session, base } = yield* findSession(sessionId);
        yield* requireActive(session);
        const result = yield* end(session, base, "closed");
        yield* scheduleSweep();
        return result;
      },
      (effect) => lock.withPermit(effect),
    );

    /** New tokens for a session's sandbox, stored to be handed out until shortly before they expire. */
    const mintSandboxTokens = Effect.fn("Workspace.mintSandboxTokens")(function* (
      session: SessionRow,
      base: WorkspaceRow,
    ): Effect.fn.Return<TokensRow, ArtifactsUnavailable> {
      // The only tokens a sandbox ever holds: write to its fork, read from main.
      const [fork, main] = yield* Effect.all(
        [
          repos.mintToken(session.fork_name, "write", config.sandboxTokenTtlSeconds),
          repos.mintToken(base.name, "read", config.sandboxTokenTtlSeconds),
        ],
        { concurrency: 2 },
      );
      const tokens = {
        fork_write_token: fork.token,
        main_read_token: main.token,
        // By the service's clock, which also decides when to replace them; the
        // replacement margin covers a difference from Artifacts' clock.
        expires_at: (yield* Clock.currentTimeMillis) + config.sandboxTokenTtlSeconds * 1000,
      };
      yield* sql.exec(
        `INSERT INTO session_tokens (session_id, fork_write_token, main_read_token, expires_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (session_id) DO UPDATE SET fork_write_token = excluded.fork_write_token,
          main_read_token = excluded.main_read_token, expires_at = excluded.expires_at`,
        session.session_id,
        Redacted.value(tokens.fork_write_token),
        Redacted.value(tokens.main_read_token),
        tokens.expires_at,
      );
      yield* record("tokens.minted", { workspace: base.name, sessionId: session.session_id });
      return tokens;
    });

    const mintTokens: WorkspaceService["mintTokens"] = Effect.fn("Workspace.mintTokens")(
      function* (sessionId: SessionId, sessionKey: string) {
        const { session, base } = yield* authorize(sessionId, Redacted.make(sessionKey));
        yield* touch(sessionId);
        const now = yield* Clock.currentTimeMillis;
        const [stored] = yield* select(
          TokensRow,
          "SELECT fork_write_token, main_read_token, expires_at FROM session_tokens WHERE session_id = ?",
          sessionId,
        );
        const tokens =
          stored !== undefined && stored.expires_at - (config.sandboxTokenTtlSeconds * 1000) / 12 > now
            ? stored
            : yield* mintSandboxTokens(session, base);
        return {
          // In the clear from here on: the answer crosses the Durable Object's RPC and then the wire.
          forkWriteToken: Redacted.value(tokens.fork_write_token),
          mainReadToken: Redacted.value(tokens.main_read_token),
          expiresAt: timestampOf(DateTime.makeUnsafe(tokens.expires_at)),
        };
      },
      // The session is checked and its tokens are read or created in one step
      // that `end` cannot interleave with, so a session that has ended is never
      // handed a token: `end` deletes the stored ones with the revoke.
      (effect) => access.withPermit(effect),
    );

    /** Land an active session's fork, only if its head is `expectedForkHead` when that is given. Runs under `lock`. */
    const landFound = Effect.fn("Workspace.landFound")(function* (
      { session, base }: Found,
      expectedForkHead: CommitSha | undefined,
    ): Effect.fn.Return<LandResponse, SessionNotActive | ForkTooLarge | PageRefused | Conflict | ArtifactsUnavailable> {
      const sessionId = session.session_id;
      yield* requireActive(session);
      yield* touch(sessionId);
      const [mainHead, forkHead] = yield* Effect.all([repos.head(base.name), repos.head(session.fork_name)], {
        concurrency: 2,
      });
      if (mainHead === undefined) {
        return yield* new ArtifactsUnavailable({ message: `main repo '${base.name}' has no commits` });
      }
      const moved = (actual: CommitSha | undefined) =>
        new Conflict({ resource: "fork", id: sessionId, expected: expectedForkHead ?? "", actual: actual ?? "none" });
      if (expectedForkHead !== undefined && forkHead !== expectedForkHead) {
        return yield* moved(forkHead);
      }
      const who = { workspace: base.name, sessionId, agent: session.agent, model: session.model };
      const outcome: Git.LandOutcome =
        forkHead === undefined || forkHead === mainHead
          ? { _tag: "NothingToLand" }
          : yield* publish(session, base, mainHead, expectedForkHead).pipe(
              // Worth an event of its own: it says a wiki is reaching what a Worker can land.
              Effect.tapErrorTag("ForkTooLarge", (error) =>
                record("land.refused", { ...who, limit: error.limit, max: error.max, mainSha: mainHead, forkHead }),
              ),
              Effect.tapErrorTag("PageRefused", (error) =>
                record("land.refused", { ...who, reason: error.reason, path: error.path, mainSha: mainHead, forkHead }),
              ),
            );
      // The agent pushed again between the head read above and the land's own read.
      if (outcome._tag === "ForkMoved") {
        return yield* moved(outcome.head);
      }

      // `fetched` is how much the land fetched and held in memory, to compare with `Git.landLimits`.
      const { response, fetched } = yield* Match.valueTags(outcome, {
        Landed: Effect.fnUntraced(function* ({ sha, fetched: landed }) {
          yield* sql.exec(
            "INSERT INTO lands (session_id, from_sha, to_sha, landed_at) VALUES (?, ?, ?, ?)",
            sessionId,
            mainHead,
            sha,
            yield* Clock.currentTimeMillis,
          );
          const answer: LandResponse = { status: "landed", sha };
          return { response: answer, fetched: landed };
        }),
        Behind: ({ fetched: behind }) =>
          Effect.succeed({ response: { status: "behind", mainSha: mainHead } satisfies LandResponse, fetched: behind }),
        NothingToLand: () =>
          Effect.succeed({ response: { status: "nothing_to_land" } satisfies LandResponse, fetched: undefined }),
      });
      yield* record("land", {
        ...who,
        status: response.status,
        // Where main was before the call, and what the session asked to land.
        mainSha: mainHead,
        forkHead,
        ...fetched,
      });
      return response;
    });

    const land: WorkspaceService["land"] = Effect.fn("Workspace.land")(
      function* (sessionId: SessionId, sessionKey: string) {
        const found = yield* authorize(sessionId, Redacted.make(sessionKey));
        // A sandbox names no head; `Conflict` comes only from a head it named.
        return yield* Effect.catchTag(landFound(found, undefined), "Conflict", (error) => Effect.die(error));
      },
      (effect) => lock.withPermit(effect),
    );

    const landAs: WorkspaceService["landAs"] = Effect.fn("Workspace.landAs")(
      function* (sessionId: SessionId, principal: PrincipalId, expectedForkHead: CommitSha) {
        return yield* landFound(yield* authorizeAs(sessionId, principal), expectedForkHead);
      },
      (effect) => lock.withPermit(effect),
    );

    /**
     * Whether main ever pointed at `sha`: it does now, or a land or an edit started from it. A commit
     * of an edit reaches main only by the push that moves main to it.
     */
    const wasMain = (sha: CommitSha, mainHead: CommitSha): Effect.Effect<boolean> =>
      sha === mainHead
        ? Effect.succeed(true)
        : Effect.map(
            sql.exec(
              "SELECT 1 FROM lands WHERE from_sha = ? UNION ALL SELECT 1 FROM edits WHERE from_sha = ? LIMIT 1",
              sha,
              sha,
            ),
            (rows) => rows.length > 0,
          );

    /**
     * The commit an earlier call with `once`'s key pushed, if that call never kept its answer: the
     * push went through and its answer was lost, or the object restarted after it.
     */
    const publishedBefore = Effect.fn("Workspace.publishedBefore")(function* (once: Once, mainHead: CommitSha) {
      const rows = yield* select(
        EditRow,
        "SELECT sha, from_sha, input_hash FROM edits WHERE principal = ? AND key = ? AND edited_at > ? ORDER BY edited_at",
        once.principal,
        once.key,
        (yield* Clock.currentTimeMillis) - onceTtlMs,
      );
      const reached = yield* Effect.forEach(rows, (row) =>
        Effect.map(wasMain(row.sha, mainHead), (published) => ({ row, published })),
      );
      return reached.find(({ published }) => published)?.row;
    });

    /** The commit of an edit on top of main's head, built and not yet pushed. */
    const buildEdit = Effect.fn("Workspace.buildEdit")(function* (
      base: WorkspaceRow,
      editor: PageEditor,
      input: EditInput,
      head: { readonly sha: CommitSha; readonly treeSha: TreeSha },
    ): Effect.fn.Return<Git.BuiltCommit, Conflict | PageRefused | Git.GitError | ArtifactsUnavailable> {
      const entries = yield* repos.readTree(base.name, head.treeSha);
      if (entries === undefined) {
        return yield* new ArtifactsUnavailable({ message: `main repo '${base.name}' could not be read` });
      }
      const tree = yield* Edit.plan(entries, input.changes, (sha) => repos.readTree(base.name, sha));
      return yield* Git.buildCommit({
        parent: head.sha,
        root: { sha: head.treeSha, entries },
        tree,
        author: { name: editor.principal, email: editor.email },
        message: input.message ?? messageOf(input.changes),
        at: yield* DateTime.now,
      });
    });

    /** Push a built commit to main, with a token for main that lives only for the push. */
    const pushEdit = Effect.fn("Workspace.pushEdit")(
      function* (
        base: WorkspaceRow,
        parent: CommitSha,
        built: { readonly sha: CommitSha; readonly pack: Uint8Array<ArrayBuffer> },
      ): Effect.fn.Return<Git.PushedCommit, Git.GitError | ArtifactsUnavailable, Scope.Scope> {
        const token = yield* scopedToken(base.name, "write");
        return yield* Git.pushCommit({ url: base.main_remote, token: token.token }, parent, built);
      },
      (effect) => Effect.scoped(effect),
    );

    /** A thread an edit re-pins has to be on a page the edit writes, at a range of that page's new text. */
    const checkRepin = Effect.fn("Workspace.checkRepin")(function* (
      pin: { readonly thread: ThreadId; readonly start: number; readonly end: number },
      written: ReadonlyMap<string, string>,
      at: CommitSha,
    ): Effect.fn.Return<void, NotFound | AnchorMismatch> {
      const thread = yield* requireThread(pin.thread);
      const content = written.get(thread.path);
      if (content === undefined) {
        return yield* new AnchorMismatch({ path: thread.path, reason: "page_not_edited" });
      }
      if (anchorAt(content, at, pin.start, pin.end) === undefined) {
        return yield* new AnchorMismatch({ path: thread.path, reason: "out_of_range" });
      }
      return undefined;
    });

    /** What an edit asks of comment threads, checked before anything is built: nothing is published if it cannot be done. */
    const checkThreads = Effect.fn("Workspace.checkThreads")(function* (
      input: EditInput,
      at: CommitSha,
    ): Effect.fn.Return<void, NotFound | AnchorMismatch> {
      const written = writtenBy(input.changes);
      yield* Effect.forEach(input.threads?.repin ?? [], (pin) => checkRepin(pin, written, at), { discard: true });
      yield* Effect.forEach(input.threads?.resolve ?? [], (threadId) => requireThread(threadId), { discard: true });
    });

    /** Point one thread at where the edit says its passage is, in the page as the commit `sha` has it. */
    const repin = Effect.fn("Workspace.repin")(function* (
      pin: { readonly thread: ThreadId; readonly start: number; readonly end: number },
      written: ReadonlyMap<string, string>,
      sha: CommitSha,
    ): Effect.fn.Return<number> {
      const [thread] = yield* threadsWhere("thread_id = ?", pin.thread);
      const content = thread === undefined ? undefined : written.get(thread.path);
      const anchor = content === undefined ? undefined : anchorAt(content, sha, pin.start, pin.end);
      // `checkThreads` saw the thread on a page of the edit. Only a call repeated after the thread was moved finds otherwise.
      if (anchor === undefined) {
        return 0;
      }
      yield* sql.exec("UPDATE threads SET anchor = ? WHERE thread_id = ?", JSON.stringify(anchor), pin.thread);
      yield* bumpRevisions([pin.thread]);
      return 1;
    });

    /** Resolve one thread with a comment that names the edit's commit, under the person's name. */
    const resolveWith = Effect.fn("Workspace.resolveWith")(function* (
      base: WorkspaceRow,
      editor: PageEditor,
      threadId: ThreadId,
      sha: CommitSha,
    ): Effect.fn.Return<number> {
      const [thread] = yield* threadsWhere("thread_id = ?", threadId);
      if (thread === undefined || thread.state === "resolved") {
        return 0;
      }
      yield* Effect.orDie(
        setThreadState(
          base.name,
          { _tag: "Person", name: editor.reader },
          threadId,
          // Plain text, as every comment body is: the viewer renders no markdown.
          { state: "resolved", body: `Done in ${sha}` },
          undefined,
        ),
      );
      return 1;
    });

    /**
     * What a published edit does to comment threads (docs/editing.md, "Comments"): the threads of a
     * renamed page go with it, then the re-pins, then the resolves. It is done once for a commit,
     * after the commit is on main, and calls nothing outside the object: a call that died after its
     * push is finished here by its repeat.
     */
    const applyThreads = Effect.fn("Workspace.applyThreads")(function* (
      base: WorkspaceRow,
      editor: PageEditor,
      input: EditInput,
      sha: CommitSha,
    ): Effect.fn.Return<{ readonly repinned: number; readonly resolved: number }> {
      const moves = input.changes.flatMap((change) => (change._tag === "Move" ? [change] : []));
      const pins = input.threads?.repin ?? [];
      const resolves = input.threads?.resolve ?? [];
      if (moves.length + pins.length + resolves.length === 0) {
        return { repinned: 0, resolved: 0 };
      }
      const done = yield* sql.exec("SELECT 1 FROM edit_threads WHERE sha = ?", sha);
      if (done.length > 0) {
        return { repinned: 0, resolved: 0 };
      }
      yield* sql.exec("INSERT INTO edit_threads (sha) VALUES (?)", sha);
      yield* Effect.forEach(moves, (move) => relocateThreads(base, move.from, move.to), { discard: true });
      const written = writtenBy(input.changes);
      const repinned = yield* Effect.forEach(pins, (pin) => repin(pin, written, sha));
      const resolved = yield* Effect.forEach(resolves, (threadId) => resolveWith(base, editor, threadId, sha));
      return { repinned: Number_.sumAll(repinned), resolved: Number_.sumAll(resolved) };
    });

    /** One edit, as it is made the first time its idempotency key gets an answer. Runs under `lock`. */
    const editNow = Effect.fn("Workspace.editNow")(function* (
      base: WorkspaceRow,
      editor: PageEditor,
      input: EditInput,
      once: Once,
    ): Effect.fn.Return<
      EditResponse,
      NotFound | Conflict | PageRefused | AnchorMismatch | IdempotencyKeyReuse | ArtifactsUnavailable
    > {
      const who = { workspace: base.name, principal: editor.principal, changes: input.changes.length };
      const [head] = yield* repos.log(base.name, { ref: "main", limit: 1 });
      if (head === undefined) {
        return yield* new ArtifactsUnavailable({ message: `main repo '${base.name}' has no commits` });
      }
      const mainSha = head.sha;
      // A call with this key may have published already and failed before it could say so.
      const earlier = yield* publishedBefore(once, mainSha);
      if (earlier !== undefined) {
        if (earlier.input_hash !== once.inputHash) {
          return yield* new IdempotencyKeyReuse({ key: once.key });
        }
        const threads = yield* applyThreads(base, editor, input, earlier.sha);
        yield* record("page.edit", {
          ...who,
          status: "published",
          mainSha: earlier.from_sha,
          sha: earlier.sha,
          ...threads,
          recovered: true,
        });
        return { status: "published", sha: earlier.sha };
      }
      const refuse = (path: string, reason: PageRefused["reason"]) =>
        record("page.edit", { ...who, status: "refused", path, reason });
      // A re-pin that does not fit is counted with the pages that are refused, under its own reason.
      yield* Effect.tapErrorTag(checkThreads(input, mainSha), "AnchorMismatch", (error) =>
        record("page.edit", { ...who, status: "refused", path: error.path, reason: error.reason }),
      );
      const built = yield* buildEdit(base, editor, input, head).pipe(
        Effect.catchTag("GitError", (error) => Effect.fail(unavailable(error))),
        // How often a person's edit meets someone else's change of the same page, and how often one is refused.
        Effect.tapErrorTag("Conflict", (error) => record("page.edit", { ...who, status: "conflict", path: error.id })),
        Effect.tapErrorTag("PageRefused", (error) => refuse(error.path, error.reason)),
      );
      return yield* Git.BuiltCommit.$match(built, {
        Unchanged: () =>
          Effect.as(record("page.edit", { ...who, status: "unchanged", mainSha }), { status: "unchanged" } as const),
        Unreadable: Effect.fnUntraced(function* ({ directory }) {
          const within = input.changes
            .flatMap((change) => Edit.pathsOf(change))
            .find((path) => directory === "" || path.startsWith(`${directory}/`));
          const path = within ?? directory;
          yield* refuse(path, "unwritable_directory");
          return yield* new PageRefused({ path, reason: "unwritable_directory" });
        }),
        Built: Effect.fnUntraced(function* ({ sha, pack }) {
          // Recorded before the push: if the push goes through and this call does not live to say so,
          // the row is how the commit is known to be an edit's (`isLanded`, `publishedBefore`).
          yield* sql.exec(
            "INSERT OR REPLACE INTO edits (sha, from_sha, principal, key, input_hash, edited_at) VALUES (?, ?, ?, ?, ?, ?)",
            sha,
            mainSha,
            editor.principal,
            once.key,
            once.inputHash,
            yield* Clock.currentTimeMillis,
          );
          const pushed = yield* Effect.catchTag(pushEdit(base, mainSha, { sha, pack }), "GitError", (error) =>
            Effect.fail(unavailable(error)),
          );
          return yield* Git.PushedCommit.$match(pushed, {
            Committed: Effect.fnUntraced(function* () {
              // The threads change only now: one that pointed at a commit that never reached main would be wrong for good.
              const threads = yield* applyThreads(base, editor, input, sha);
              yield* record("page.edit", {
                ...who,
                status: "published",
                mainSha,
                sha,
                ...threads,
                packBytes: pack.byteLength,
              });
              return { status: "published", sha } as const;
            }),
            // Under `lock` nothing of this service moves main between the read and the push.
            Rejected: ({ reason }) =>
              Effect.fail(new ArtifactsUnavailable({ message: `main was moved by something else: ${reason}` })),
          });
        }),
      });
    });

    const edit: WorkspaceService["edit"] = Effect.fn("Workspace.edit")(
      function* (name: WorkspaceName, editor: PageEditor, request: EditRequest) {
        const base = yield* requireWorkspace(name);
        const { idempotencyKey, ...input } = request;
        const once = {
          principal: editor.principal,
          tool: "edit",
          key: idempotencyKey,
          inputHash: yield* sha256Hex(JSON.stringify(input)),
        };
        return yield* withOnce(
          once,
          EditResponseSchema,
          editNow(base, editor, { changes: request.changes, message: request.message, threads: request.threads }, once),
        );
      },
      (effect) => lock.withPermit(effect),
    );

    const upload: WorkspaceService["upload"] = Effect.fn("Workspace.upload")(
      function* (name: WorkspaceName, editor: PageEditor, request: UploadQuery, bytes: Uint8Array<ArrayBuffer>) {
        const base = yield* requireWorkspace(name);
        const expected = request.expected ?? null;
        // An upload shares its keys with the edits: the commit of either is found by its key.
        const once = {
          principal: editor.principal,
          tool: "edit",
          key: request.idempotencyKey,
          inputHash: yield* sha256Hex(
            JSON.stringify({
              upload: request.path,
              expected,
              message: request.message ?? null,
              content: yield* sha256HexOf(bytes),
            }),
          ),
        };
        const change = { _tag: "Upload", path: request.path, expected, bytes } as const;
        return yield* withOnce(
          once,
          EditResponseSchema,
          // An upload names no thread, so neither thread check can refuse it.
          Effect.catchTag(
            editNow(base, editor, { changes: [change], message: request.message, threads: undefined }, once),
            "AnchorMismatch",
            (error) => Effect.die(error),
          ),
        );
      },
      (effect) => lock.withPermit(effect),
    );

    /** The hash of the file at `path` in a tree of `repo`, or `undefined` if no file is there. */
    const blobAt = (
      repo: RepoName,
      treeSha: TreeSha,
      path: FilePath,
    ): Effect.Effect<BlobSha | undefined, ArtifactsUnavailable> => {
      const walk: (
        tree: TreeSha,
        segments: ReadonlyArray<string>,
      ) => Effect.Effect<BlobSha | undefined, ArtifactsUnavailable> = Effect.fnUntraced(function* (tree, segments) {
        const [name, ...rest] = segments;
        const entries = yield* repos.readTree(repo, tree);
        const entry = entries?.find((candidate) => candidate.name === name);
        if (entry === undefined) {
          return undefined;
        }
        if (entry.type === "tree") {
          return rest.length === 0 ? undefined : yield* walk(entry.sha, rest);
        }
        return rest.length === 0 && entry.type !== "gitlink" ? entry.sha : undefined;
      });
      return walk(treeSha, path.split("/"));
    };

    /** Whether an active session's fork has its own version of the page: not main's, and not the one its work began from. */
    const hasOwnVersion = Effect.fn("Workspace.hasOwnVersion")(function* (
      session: SessionRow,
      base: WorkspaceRow,
      path: FilePath,
      main: { readonly sha: CommitSha; readonly blob: BlobSha | undefined },
    ): Effect.fn.Return<boolean, ArtifactsUnavailable> {
      const commits = yield* repos.log(session.fork_name, { ref: "main", limit: forkLogLimit });
      const [forkHead] = commits;
      if (forkHead === undefined || forkHead.sha === main.sha) {
        return false;
      }
      // The fork's newest commit that main once pointed at: the session's own work is what follows it.
      const landed = yield* Effect.forEach(commits, (commit) => isLanded(commit.sha, base));
      const began = landed.indexOf(true);
      if (began === 0) {
        return false;
      }
      const inFork = yield* blobAt(session.fork_name, forkHead.treeSha, path);
      if (inFork === main.blob) {
        return false;
      }
      const from = commits[began];
      // A fork whose own work is longer than was read is taken to have changed the page.
      return from === undefined || inFork !== (yield* blobAt(session.fork_name, from.treeSha, path));
    });

    const pageSessions: WorkspaceService["pageSessions"] = Effect.fn("Workspace.pageSessions")(function* (
      name: WorkspaceName,
      path: FilePath,
    ) {
      const base = yield* requireWorkspace(name);
      const sessions = yield* select(
        SessionRow,
        "SELECT * FROM sessions WHERE state = 'active' AND fork_remote != '' ORDER BY last_active_at DESC, session_id LIMIT ?",
        pageSessionsLimit,
      );
      const [head] = sessions.length === 0 ? [] : yield* repos.log(base.name, { ref: "main", limit: 1 });
      if (head === undefined) {
        return [];
      }
      const main = { sha: head.sha, blob: yield* blobAt(base.name, head.treeSha, path) };
      const found = yield* Effect.forEach(
        sessions,
        (session) => Effect.map(hasOwnVersion(session, base, path, main), (own) => (own ? [session] : [])),
        { concurrency: 4 },
      );
      return found.flat().map((session) => ({
        sessionId: session.session_id,
        agent: session.agent,
        model: session.model,
        lastActiveAt: timeOf(session.last_active_at),
      }));
    });

    const sweep: WorkspaceService["sweep"] = Effect.fn("Workspace.sweep")(
      function* () {
        const base = yield* workspace;
        // A workspace nobody created has no sessions to end.
        if (base === undefined) {
          return;
        }
        const now = yield* Clock.currentTimeMillis;
        // Each session reports whether its step was done; one that failed is tried again later.
        const attempt = (step: string, session: SessionRow, effect: Effect.Effect<unknown, ArtifactsUnavailable>) =>
          effect.pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.as(
                Effect.logWarning(`sweep: session not ${step}`, {
                  sessionId: session.session_id,
                  error: error.message,
                }),
                false,
              ),
            ),
          );
        const closed = yield* select(
          SessionRow,
          "SELECT * FROM sessions WHERE state = 'closed' AND ended_at <= ? ORDER BY ended_at, session_id",
          now - config.forkSettleMs,
        );
        const settled = yield* Effect.forEach(closed, (session) => attempt("settled", session, settle(session, base)));
        const idle = yield* select(
          SessionRow,
          "SELECT * FROM sessions WHERE state = 'active' AND last_active_at <= ?",
          now - config.idleTimeoutMs,
        );
        const ended = yield* Effect.forEach(idle, (session) => attempt("ended", session, end(session, base, "idle")));
        yield* scheduleSweep(
          [...settled, ...ended].includes(false)
            ? DateTime.add(DateTime.makeUnsafe(now), { milliseconds: config.sweepRetryMs })
            : undefined,
        );
      },
      (effect) => lock.withPermit(effect),
    );

    const endSessionAs: WorkspaceService["endSessionAs"] = Effect.fn("Workspace.endSessionAs")(
      function* (sessionId: SessionId, principal: PrincipalId) {
        const { session, base } = yield* authorizeAs(sessionId, principal);
        // A repeat answers the state the session ended in; a deleted fork was closed with nothing unlanded.
        if (session.state !== "active") {
          return Match.value(session.state).pipe(
            Match.when("parked", () => ({ state: "parked" }) as const),
            Match.whenOr("closed", "deleted", () => ({ state: "closed" }) as const),
            Match.exhaustive,
          );
        }
        const result = yield* end(session, base, "closed");
        yield* scheduleSweep();
        return result;
      },
      (effect) => lock.withPermit(effect),
    );

    const startSession: WorkspaceService["startSession"] = Effect.fn("Workspace.startSession")(function* (
      name: WorkspaceName,
      request: CreateSessionRequest,
      binding: StartBinding,
      once: Once,
    ) {
      return yield* withOnce(
        once,
        SessionStartedSchema,
        Effect.gen(function* () {
          // An MCP session has no session key: the one made here is dropped, so its hash matches nothing.
          const created = yield* createSession(name, request);
          yield* sql.exec(
            "INSERT INTO session_bindings (session_id, principal, grant_id, issuer, subject) VALUES (?, ?, ?, ?, ?)",
            created.sessionId,
            binding.principal,
            binding.grantId,
            binding.workload?.issuer ?? null,
            binding.workload?.subject ?? null,
          );
          return { sessionId: created.sessionId, forkRemote: created.forkRemote, mainRemote: created.mainRemote };
        }),
      );
    });

    const getSession: WorkspaceService["getSession"] = Effect.fn("Workspace.getSession")(function* (
      sessionId: SessionId,
    ) {
      const { session, base } = yield* findSession(sessionId);
      const forkHead = session.state === "deleted" ? undefined : yield* repos.head(session.fork_name);
      const binding = yield* bindingRow(sessionId);
      return {
        sessionId,
        agent: session.agent,
        model: session.model,
        state: session.state,
        createdAt: timeOf(session.created_at),
        lastActiveAt: timeOf(session.last_active_at),
        forkRemote: session.fork_remote,
        mainRemote: base.main_remote,
        forkHead: forkHead ?? null,
        unlanded: !(yield* isLanded(forkHead, base)),
        binding: binding === undefined ? null : { principal: binding.principal, workload: bindingOf(binding).workload },
      };
    });

    const bindingOfSession: WorkspaceService["bindingOf"] = Effect.fn("Workspace.bindingOf")(function* (
      sessionId: SessionId,
    ) {
      yield* findSession(sessionId);
      const row = yield* bindingRow(sessionId);
      return row === undefined ? undefined : bindingOf(row);
    });

    const issueGitToken: WorkspaceService["issueGitToken"] = Effect.fn("Workspace.issueGitToken")(
      function* (sessionId: SessionId, holder: GitHolder, tokenHash: TokenHash, expiresAt: Timestamp) {
        const { session } = yield* findSession(sessionId);
        const binding = yield* bindingRow(sessionId);
        // A session bound to a workload answers only that workload, and one started without a workload only
        // the grant that started it: neither kind of holder reaches the other kind of session.
        const bound =
          binding !== undefined &&
          binding.principal === holder.principal &&
          GitHolder.$match(holder, {
            Workload: (workload) => binding.issuer === workload.issuer && binding.subject === workload.subject,
            Grant: (grant) => binding.issuer === null && binding.subject === null && binding.grant_id === grant.grantId,
          });
        if (binding === undefined || !bound) {
          return yield* new NotYourSession({ sessionId });
        }
        yield* requireActive(session);
        const now = yield* Clock.currentTimeMillis;
        yield* sql.exec("DELETE FROM git_tokens WHERE expires_at <= ?", now);
        yield* sql.exec(
          "INSERT INTO git_tokens (token_hash, session_id, expires_at) VALUES (?, ?, ?)",
          tokenHash,
          sessionId,
          // The table keeps times as epoch milliseconds.
          DateTime.toEpochMillis(DateTime.makeUnsafe(expiresAt)),
        );
        const name = workspaceOfSession(sessionId);
        yield* record(
          "git.token_issued",
          GitHolder.$match(holder, {
            Workload: (workload) => ({ workspace: name, sessionId, via: "workload" as const, issuer: workload.issuer }),
            Grant: () => ({ workspace: name, sessionId, via: "grant" as const }),
          }),
        );
        return { grantId: binding.grant_id };
      },
      // Under the same lock as `end`, so no token is issued to a session that is ending.
      (effect) => access.withPermit(effect),
    );

    const gitCredential: WorkspaceService["gitCredential"] = Effect.fn("Workspace.gitCredential")(
      function* (sessionId: SessionId, tokenHash: TokenHash, remote: GitRemote) {
        const { session, base } = yield* findSession(sessionId);
        const now = yield* Clock.currentTimeMillis;
        const [token] = yield* select(
          GitTokenRow,
          "SELECT session_id, expires_at FROM git_tokens WHERE token_hash = ?",
          tokenHash,
        );
        // The token is checked first: only its holder learns that the session has ended.
        if (token === undefined || token.session_id !== sessionId || token.expires_at <= now) {
          return yield* new Unauthorized();
        }
        yield* requireActive(session);
        const binding = yield* bindingRow(sessionId);
        if (binding === undefined) {
          return yield* Effect.die(new Error(`session '${sessionId}' has a git token and no binding`));
        }
        yield* touch(sessionId);
        const minted = yield* Match.value(remote).pipe(
          Match.when("fork", () => repos.mintToken(session.fork_name, "write", config.gitTokenTtlSeconds)),
          Match.when("main", () =>
            Effect.tap(repos.mintToken(base.name, "read", config.gitTokenTtlSeconds), (mainToken) =>
              // A main read token is not revoked with the fork's, so it is kept to be revoked when the session ends.
              sql.exec(
                "INSERT INTO main_read_tokens (token_id, session_id, expires_at) VALUES (?, ?, ?)",
                mainToken.id,
                sessionId,
                now + config.gitTokenTtlSeconds * 1000,
              ),
            ),
          ),
          Match.exhaustive,
        );
        yield* record("tokens.minted", { workspace: base.name, sessionId, remote });
        return {
          // In the clear from here on: git sends it to Artifacts as the Basic password.
          password: Redacted.value(tokenSecret(minted.token)),
          expiresAt: timestampOf(DateTime.makeUnsafe(now + config.gitTokenTtlSeconds * 1000)),
          principal: binding.principal,
          grantId: binding.grant_id,
        };
      },
      (effect) => access.withPermit(effect),
    );

    const sessionAuthorAs: WorkspaceService["sessionAuthorAs"] = Effect.fn("Workspace.sessionAuthorAs")(function* (
      sessionId: SessionId,
      principal: PrincipalId,
    ) {
      const { session } = yield* authorizeAs(sessionId, principal);
      yield* requireActive(session);
      yield* touch(sessionId);
      return { _tag: "Agent", sessionId, agent: session.agent, model: session.model } as const;
    });

    const sessionAuthor: WorkspaceService["sessionAuthor"] = Effect.fn("Workspace.sessionAuthor")(function* (
      sessionId: SessionId,
      sessionKey: string,
    ) {
      const { session } = yield* authorize(sessionId, Redacted.make(sessionKey));
      yield* touch(sessionId);
      return { _tag: "Agent", sessionId, agent: session.agent, model: session.model } as const;
    });

    /** The threads `condition` selects, each with its comments. Its bindings are used once in each of two queries. */
    const threadsWhere = Effect.fn("Workspace.threadsWhere")(function* (
      condition: string,
      ...bindings: ReadonlyArray<SqlValue>
    ) {
      const threads = yield* select(
        ThreadRow,
        // A thread with no row in thread_revisions is at revision 0.
        `SELECT threads.*, COALESCE(thread_revisions.revision, 0) AS revision
        FROM threads LEFT JOIN thread_revisions USING (thread_id)
        WHERE ${condition} ORDER BY path, created_at, thread_id`,
        ...bindings,
      );
      const comments = yield* select(
        CommentRow,
        `SELECT comment_id, thread_id, author, body, created_at, edited_at, deleted_at FROM comments
        WHERE thread_id IN (SELECT thread_id FROM threads WHERE ${condition}) ORDER BY seq`,
        ...bindings,
      );
      const byThread = Map.groupBy(comments, (comment) => comment.thread_id);
      return threads.map((row) => threadOf(row, byThread.get(row.thread_id) ?? []));
    });

    const requireThread = Effect.fn("Workspace.requireThread")(function* (
      threadId: ThreadId,
    ): Effect.fn.Return<Thread, NotFound> {
      const [thread] = yield* threadsWhere("thread_id = ?", threadId);
      if (thread === undefined) {
        return yield* new NotFound({ resource: "thread", id: threadId });
      }
      return thread;
    });

    /** The anchor a request names, made from the page as it is at the request's commit. */
    const resolveAnchor = Effect.fn("Workspace.resolveAnchor")(function* (
      base: WorkspaceRow,
      path: FilePath,
      request: AnchorRequest,
    ): Effect.fn.Return<Anchor, NotFound | AnchorMismatch | ArtifactsUnavailable> {
      const ref = request.ref ?? "main";
      const [commit] = yield* repos.log(base.name, { ref, limit: 1 });
      if (commit === undefined) {
        return yield* new NotFound({ resource: "commit", id: ref });
      }
      const bytes = yield* repos.readFile(base.name, commit.sha, path);
      if (bytes === undefined) {
        return yield* new NotFound({ resource: "file", id: path });
      }
      const text = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => new AnchorMismatch({ path, reason: "not_text" }),
      });
      const range = AnchorRequest.match(request, {
        Range: (selected) => ({ start: selected.start, end: selected.end }),
        Quote: ({ quote }) => findQuote(text, quote),
      });
      if (range === "not_found") {
        return yield* new AnchorMismatch({ path, reason: "quote_not_found" });
      }
      if (range === "ambiguous") {
        return yield* new AnchorMismatch({ path, reason: "quote_ambiguous" });
      }
      const anchor = anchorAt(text, commit.sha, range.start, range.end);
      if (anchor === undefined) {
        return yield* new AnchorMismatch({ path, reason: "out_of_range" });
      }
      return anchor;
    });

    /** One more revision of each of the threads, for a change a reader of them should see (docs/mcp.md, "Writes"). */
    const bumpRevisions = (threadIds: ReadonlyArray<ThreadId>): Effect.Effect<void> =>
      Effect.forEach(
        threadIds,
        (threadId) =>
          sql.exec(
            `INSERT INTO thread_revisions (thread_id, revision) VALUES (?, 1)
            ON CONFLICT (thread_id) DO UPDATE SET revision = revision + 1`,
            threadId,
          ),
        { discard: true },
      );

    const insertComment = Effect.fn("Workspace.insertComment")(function* (
      threadId: ThreadId,
      author: Author,
      body: string,
      at: DateTime.DateTime,
    ) {
      yield* sql.exec(
        "INSERT INTO comments (comment_id, thread_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)",
        CommentId.make(yield* randomHex(6)),
        threadId,
        JSON.stringify(author),
        body,
        DateTime.toEpochMillis(at),
      );
    });

    const listThreads: WorkspaceService["listThreads"] = Effect.fn("Workspace.listThreads")(function* (
      name: WorkspaceName,
      filter: ThreadFilter,
    ) {
      yield* requireWorkspace(name);
      const state = filter.state ?? "open";
      const conditions: Array<readonly [string, SqlValue]> = [
        ...(filter.path === undefined ? [] : [["path = ?", filter.path] as const]),
        ...(state === "all" ? [] : [["state = ?", state] as const]),
      ];
      return yield* threadsWhere(
        conditions.length === 0 ? "1" : conditions.map(([condition]) => condition).join(" AND "),
        ...conditions.map(([, binding]) => binding),
      );
    });

    const createThread: WorkspaceService["createThread"] = Effect.fn("Workspace.createThread")(function* (
      name: WorkspaceName,
      author: Author,
      request: CreateThreadRequest,
      once?: Once,
    ) {
      return yield* withOnce(once, ThreadSchema, createThreadNow(name, author, request));
    });

    const createThreadNow = Effect.fn("Workspace.createThreadNow")(function* (
      name: WorkspaceName,
      author: Author,
      request: CreateThreadRequest,
    ): Effect.fn.Return<Thread, NotFound | AnchorMismatch | ArtifactsUnavailable> {
      const base = yield* requireWorkspace(name);
      const anchor = request.anchor === undefined ? null : yield* resolveAnchor(base, request.path, request.anchor);
      const threadId = ThreadId.make(yield* randomHex(6));
      const now = yield* DateTime.now;
      yield* sql.exec(
        "INSERT INTO threads (thread_id, path, anchor, state, created_at) VALUES (?, ?, ?, 'open', ?)",
        threadId,
        request.path,
        anchor === null ? null : JSON.stringify(anchor),
        DateTime.toEpochMillis(now),
      );
      yield* insertComment(threadId, author, request.body, now);
      yield* record("thread.created", {
        workspace: base.name,
        threadId,
        path: request.path,
        anchored: anchor !== null,
        ...authorField(author),
      });
      return yield* requireThread(threadId);
    });

    const reply: WorkspaceService["reply"] = Effect.fn("Workspace.reply")(function* (
      name: WorkspaceName,
      author: Author,
      threadId: ThreadId,
      request: ReplyRequest,
      expectedRevision?: number,
      once?: Once,
    ) {
      return yield* withOnce(once, ThreadSchema, replyNow(name, author, threadId, request, expectedRevision));
    });

    const replyNow = Effect.fn("Workspace.replyNow")(function* (
      name: WorkspaceName,
      author: Author,
      threadId: ThreadId,
      request: ReplyRequest,
      expectedRevision: number | undefined,
    ): Effect.fn.Return<Thread, NotFound | AnchorMismatch | Conflict | ArtifactsUnavailable> {
      const base = yield* requireWorkspace(name);
      const thread = yield* requireThread(threadId);
      yield* requireRevision(thread, expectedRevision);
      // A reply can say where the thread's passage is now, so the anchor follows the page (re-pinning).
      if (request.anchor !== undefined) {
        const anchor = yield* resolveAnchor(base, thread.path, request.anchor);
        // The object served other calls while Artifacts answered: check again, with no I/O before the writes.
        yield* requireRevision(yield* requireThread(threadId), expectedRevision);
        yield* sql.exec("UPDATE threads SET anchor = ? WHERE thread_id = ?", JSON.stringify(anchor), threadId);
      }
      yield* insertComment(threadId, author, request.body, yield* DateTime.now);
      yield* bumpRevisions([threadId]);
      yield* record("thread.replied", {
        workspace: base.name,
        threadId,
        repinned: request.anchor !== undefined,
        ...authorField(author),
      });
      return yield* requireThread(threadId);
    });

    const setThreadState: WorkspaceService["setThreadState"] = Effect.fn("Workspace.setThreadState")(function* (
      name: WorkspaceName,
      author: Author,
      threadId: ThreadId,
      request: SetThreadStateRequest,
      expectedRevision?: number,
    ) {
      const base = yield* requireWorkspace(name);
      const thread = yield* requireThread(threadId);
      // A thread already in the state, with nothing to add, is answered as it is: repeating the call changes nothing.
      if (request.body === undefined && thread.state === request.state) {
        return thread;
      }
      yield* requireRevision(thread, expectedRevision);
      const now = yield* DateTime.now;
      if (request.body !== undefined) {
        yield* insertComment(threadId, author, request.body, now);
      }
      if (request.body !== undefined || thread.state !== request.state) {
        yield* bumpRevisions([threadId]);
      }
      if (thread.state !== request.state) {
        const fields = { workspace: base.name, threadId, ...authorField(author) };
        yield* Match.value(request.state).pipe(
          Match.when("resolved", () =>
            Effect.andThen(
              sql.exec(
                "UPDATE threads SET state = 'resolved', resolved_at = ?, resolved_by = ? WHERE thread_id = ?",
                DateTime.toEpochMillis(now),
                JSON.stringify(author),
                threadId,
              ),
              record("thread.resolved", fields),
            ),
          ),
          Match.when("open", () =>
            Effect.andThen(
              sql.exec(
                "UPDATE threads SET state = 'open', resolved_at = NULL, resolved_by = NULL WHERE thread_id = ?",
                threadId,
              ),
              record("thread.reopened", fields),
            ),
          ),
          Match.exhaustive,
        );
      }
      return yield* requireThread(threadId);
    });

    const moveThreads: WorkspaceService["moveThreads"] = Effect.fn("Workspace.moveThreads")(function* (
      name: WorkspaceName,
      request: MoveThreadsRequest,
      expectedThreads?: ReadonlyArray<{ readonly id: ThreadId; readonly revision: number }>,
    ) {
      const base = yield* requireWorkspace(name);
      if (expectedThreads !== undefined) {
        const revisions = (path: FilePath) =>
          select(
            RevisionRow,
            `SELECT thread_id, path, COALESCE(thread_revisions.revision, 0) AS revision
            FROM threads LEFT JOIN thread_revisions USING (thread_id) WHERE path = ?`,
            path,
          );
        const expected = describeRevisions(expectedThreads);
        const actual = describeRevisions(
          (yield* revisions(request.from)).map((row) => ({ id: row.thread_id, revision: row.revision })),
        );
        if (actual !== expected) {
          // A repeat of a move that went through: every thread is at the new path, one revision on.
          const atTarget = new Map((yield* revisions(request.to)).map((row) => [row.thread_id, row.revision]));
          if (actual === "" && expectedThreads.every((thread) => atTarget.get(thread.id) === thread.revision + 1)) {
            return { moved: 0, threadIds: expectedThreads.map((thread) => thread.id).slice(0, 25) };
          }
          return yield* new Conflict({ resource: "threads", id: request.from, expected, actual: actual || "none" });
        }
      }
      const threadIds = yield* relocateThreads(base, request.from, request.to);
      return { moved: threadIds.length, threadIds: threadIds.slice(0, 25) };
    });

    /** Point every thread on the page `from` at the page `to`, and answer which they were. */
    const relocateThreads = Effect.fn("Workspace.relocateThreads")(function* (
      base: WorkspaceRow,
      from: FilePath,
      to: FilePath,
    ) {
      const moved = yield* select(
        Schema.Struct({ thread_id: ThreadId }),
        "UPDATE threads SET path = ? WHERE path = ? RETURNING thread_id",
        to,
        from,
      );
      const threadIds = moved.map((row) => row.thread_id);
      yield* bumpRevisions(threadIds);
      yield* record("threads.moved", { workspace: base.name, from, to, moved: moved.length });
      return threadIds;
    });

    /** A comment that is not deleted, if `author` may do `action` to it. */
    const ownComment = Effect.fn("Workspace.ownComment")(function* (
      author: Author,
      commentId: CommentId,
      action: "edit" | "delete",
    ): Effect.fn.Return<CommentRow, NotFound | NotYourComment> {
      const [comment] = yield* select(
        CommentRow,
        "SELECT comment_id, thread_id, author, body, created_at, edited_at, deleted_at FROM comments WHERE comment_id = ?",
        commentId,
      );
      if (comment === undefined || comment.deleted_at !== null) {
        return yield* new NotFound({ resource: "comment", id: commentId });
      }
      // An agent never edits a comment, its own included: what a person read stays what the agent said.
      if ((action === "edit" && author._tag === "Agent") || !sameAuthor(author, comment.author)) {
        return yield* new NotYourComment({ commentId, action });
      }
      return comment;
    });

    const editComment: WorkspaceService["editComment"] = Effect.fn("Workspace.editComment")(function* (
      name: WorkspaceName,
      author: Author,
      commentId: CommentId,
      request: EditCommentRequest,
    ) {
      const base = yield* requireWorkspace(name);
      const comment = yield* ownComment(author, commentId, "edit");
      yield* sql.exec(
        "UPDATE comments SET body = ?, edited_at = ? WHERE comment_id = ?",
        request.body,
        yield* Clock.currentTimeMillis,
        commentId,
      );
      yield* bumpRevisions([comment.thread_id]);
      yield* record("comment.edited", {
        workspace: base.name,
        threadId: comment.thread_id,
        commentId,
        ...authorField(author),
      });
      return yield* requireThread(comment.thread_id);
    });

    const deleteComment: WorkspaceService["deleteComment"] = Effect.fn("Workspace.deleteComment")(function* (
      name: WorkspaceName,
      author: Author,
      commentId: CommentId,
      expectedRevision?: number,
    ) {
      const base = yield* requireWorkspace(name);
      if (expectedRevision !== undefined) {
        // Over MCP a repeat of a delete that went through answers the thread, as the first call did.
        const [done] = yield* select(
          CommentRow,
          "SELECT comment_id, thread_id, author, body, created_at, edited_at, deleted_at FROM comments WHERE comment_id = ?",
          commentId,
        );
        if (done !== undefined && done.deleted_at !== null && sameAuthor(author, done.author)) {
          return yield* requireThread(done.thread_id);
        }
      }
      const comment = yield* ownComment(author, commentId, "delete");
      yield* requireRevision(yield* requireThread(comment.thread_id), expectedRevision);
      yield* sql.exec(
        "UPDATE comments SET body = '', deleted_at = ? WHERE comment_id = ?",
        yield* Clock.currentTimeMillis,
        commentId,
      );
      yield* bumpRevisions([comment.thread_id]);
      yield* record("comment.deleted", {
        workspace: base.name,
        threadId: comment.thread_id,
        commentId,
        ...authorField(author),
      });
      return yield* requireThread(comment.thread_id);
    });

    return Workspace.of({
      editComment,
      deleteComment,
      create,
      createSession,
      listSessions,
      endSession,
      endSessionAs,
      startSession,
      getSession,
      bindingOf: bindingOfSession,
      issueGitToken,
      gitCredential,
      sessionAuthorAs,
      landAs,
      mintTokens,
      land,
      edit,
      upload,
      pageSessions,
      sweep,
      sessionAuthor,
      listThreads,
      createThread,
      reply,
      setThreadState,
      moveThreads,
    });
  }),
);
