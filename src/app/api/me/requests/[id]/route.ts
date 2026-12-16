import { endpoint, routeId, customer, reply, type IdRoute } from "@/http/base";
import { ownedStatus } from "@/http/queries";
export const GET = endpoint<IdRoute>(async (req, ctx) =>
  reply(await ownedStatus(await customer(req), await routeId(ctx))),
);
