import { localDev } from "eve/channels/auth";
import { type EveAuthFn, eveChannel } from "eve/channels/eve";

/**
 * eve's HTTP API. Under `eve dev` and `eve eval`, local callers get in and may stub tools.
 */
const local = localDev();
const localWithStubs: EveAuthFn = async (request) => {
  const caller = await local(request);
  return caller ? { ...caller, allowToolStubs: true } : null;
};

export default eveChannel({ auth: [localWithStubs] });
