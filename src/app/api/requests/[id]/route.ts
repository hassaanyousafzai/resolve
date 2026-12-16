import { endpoint, routeId, reviewer, reply, type IdRoute } from "@/http/base";
import { detail } from "@/http/queries";
export const GET = endpoint<IdRoute>(async (req, ctx) => {
  reviewer(req);
  return reply(await detail(await routeId(ctx)));
});
