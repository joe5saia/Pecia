import { tokenSecret } from "@pecia/wiki-api";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { loadSession, parseLines, printLine, runTool, sandboxClient } from "./Session.ts";

// wiki-credential: a git credential helper (docs/mvp.md, "Sandbox setup"). On
// `get` it answers for the session's fork and for main with tokens minted by
// the Control Worker, so no token is ever written into a URL or git config.

/** Compare remotes without caring about a trailing slash or `.git`. */
const normalize = (url: string): string => url.replace(/\/+$/, "").replace(/\.git$/, "");

/** The fields of git's credential request that name the remote (git-credential(1), "Input/Output Format"). */
const CredentialRequest = Schema.Struct({
  protocol: Schema.String,
  host: Schema.String,
  path: Schema.optional(Schema.String),
});

const get = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const lines = parseLines(yield* Stream.mkString(Stream.decodeText(stdio.stdin)));
  const request = Schema.decodeUnknownOption(CredentialRequest)(Object.fromEntries(lines));
  // A request without a protocol and host names no remote of ours: git moves on to its next helper.
  if (request._tag === "None") {
    return 0;
  }
  const { protocol, host, path } = request.value;
  const session = yield* loadSession;
  // `credential.<host>.useHttpPath` makes git send the repo path, which tells the fork from main.
  const asked = normalize(`${protocol}://${host}/${path ?? ""}`);
  const isFork = asked === normalize(session.forkRemote);
  if (!isFork && asked !== normalize(session.mainRemote)) {
    return 0;
  }

  // Nothing is cached here: the service hands out the session's current tokens,
  // and once the session has ended it says so, which git then shows.
  const client = yield* sandboxClient(session);
  const minted = yield* client.mintTokens({ params: { id: session.sessionId } });
  const token = Redacted.make(isFork ? minted.forkWriteToken : minted.mainReadToken);
  // Where the token leaves the program: git's credential answer.
  yield* printLine(`username=x\npassword=${Redacted.value(tokenSecret(token))}`);
  return 0;
});

runTool(
  "wiki-credential",
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    const [verb] = yield* stdio.args;
    return yield* Match.value(verb).pipe(
      Match.when("get", () => get),
      // `store`, `erase` and anything else git may add later need no action: the helper keeps nothing.
      Match.orElse(() => Effect.succeed(0)),
    );
  }),
);
