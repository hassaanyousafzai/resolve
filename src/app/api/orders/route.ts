import { endpoint, customer, reply } from "@/http/base";
import { ownedOrders } from "@/http/queries";
export const GET = endpoint(async (req) =>
  reply({ orders: await ownedOrders(await customer(req)) }),
);
