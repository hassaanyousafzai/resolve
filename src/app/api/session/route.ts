import { endpoint, login, reply, session } from "@/http/base";
export const POST = endpoint(login);
export const GET = endpoint(async (req) => {
  const { persona, expires } = session(req);
  return reply({ persona, expires });
});
