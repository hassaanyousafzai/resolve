import {
  endpoint,
  routeId,
  reviewer,
  reply,
  body,
  database,
  type IdRoute,
} from "@/http/base";
import { decide, decision } from "@/services/actions";
export const POST = endpoint<IdRoute>(async (req, ctx) => {
  const actor = reviewer(req);
  const id = await routeId(ctx);
  const cmd = decision.parse(await body(req));
  const state = await decide(database(), actor, id, cmd);
  return reply(state, state.conflict ? 409 : 200);
});
