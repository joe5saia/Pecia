import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import ControlWorker, { McpBypass } from "./src/worker.ts";

// Pecia's own state stores, which no other Alchemy project uses (AGENTS.md,
// "Alchemy state store"): `pecia-state` for staging, prod and local
// development, and `pecia-preview-state` for the pr-<n> previews, chosen by
// ALCHEMY_STATE_STORE=preview, which only the preview tasks set. A preview of
// an Alchemy update upgrades its store for good, so it must not be main's.
// Each store is pinned to the account of CLOUDFLARE_ACCOUNT_ID, which every
// Alchemy task requires, so credentials that reach another account fail
// instead of reading or creating the store there.
const state = Layer.unwrap(
  Effect.orDie(
    Effect.gen(function* () {
      const store = yield* Config.withDefault(Config.Literals(["main", "preview"], "ALCHEMY_STATE_STORE"), "main");
      const accountId = yield* Config.String("CLOUDFLARE_ACCOUNT_ID");
      const workerName = store === "preview" ? "pecia-preview-state" : "pecia-state";
      return Cloudflare.state({ workerName, accountId });
    }),
  ),
);

export default Alchemy.Stack(
  "pecia",
  {
    providers: Cloudflare.providers(),
    state,
  },
  Effect.gen(function* () {
    const worker = yield* ControlWorker;
    // The MCP and OAuth paths of every hostname of the Worker, open past Access (docs/mcp.md).
    yield* McpBypass(worker.urls);
    return { url: worker.url };
  }),
);
