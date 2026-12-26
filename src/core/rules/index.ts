import { rules as access } from "./access.ts";
import { rules as cspHeaders } from "./csp-headers.ts";
import { rules as env } from "./env.ts";
import { rules as expressions } from "./expressions.ts";
import { rules as misc } from "./misc.ts";
import { rules as modules } from "./modules.ts";
import { rules as options } from "./options.ts";
import { rules as paths } from "./paths.ts";
import { rules as phase } from "./phase.ts";
import { rules as rewrite } from "./rewrite.ts";
import { rules as setenvif } from "./setenvif.ts";
import { rules as structure } from "./structure.ts";
import { rules as tls } from "./tls.ts";
import type { Rule } from "./types.ts";
import { rules as vhostListen } from "./vhost-listen.ts";

/** Every rule, in the order they run. */
export const allRules: readonly Rule[] = [
  ...structure,
  ...modules,
  ...options,
  ...setenvif,
  ...env,
  ...phase,
  ...cspHeaders,
  ...rewrite,
  ...vhostListen,
  ...tls,
  ...access,
  ...paths,
  ...misc,
  ...expressions,
];
