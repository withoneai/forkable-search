// Pod mode (SEARCH_POD=1): Search running as a One cloud agent, one pod per person.
//
// The person approved the Search Connect app on One's Connect screen before the pod
// existed; One's dashboard saved the result as a pod secret, mounted read-only at
// /secrets/<secret>/<NAME>. So there is no Sign in with One inside the pod: the pod
// has exactly one owner, already connected, and the pod's gate (port 9119, password
// for people, OAuth pass-through for MCP and the CLI) decides who reaches it.
//
// Calls stay the normal key mode (the Connect key plus the owner's connect user id),
// through the same createConnect and one.ts every other Search uses.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { parseUserReference } from "@withone/connect/server";
import { dbSchema } from "@search/core";
import type { ServerEnv } from "./config.js";
import type { Deps, UserRow } from "./deps.js";

const { users, connectUsers } = dbSchema;

/** The one account a pod serves. Stable, so a restarted pod finds its index again. */
export const POD_OWNER_ID = "usr_pod_owner";

/** What One's dashboard writes into the pod secret. */
const POD_NAMES = ["ONE_CLIENT_ID", "ONE_CONNECT_KEY", "ONE_CONNECT_USER_REFERENCE", "SEARCH_PUBLIC_URL"] as const;
type PodName = (typeof POD_NAMES)[number];

export interface PodConfig {
  clientId: string;
  connectKey: string;
  /** `cu_…`, plus `;org=` / `;project=` when the grant was made from a shared space. */
  reference: string;
  publicUrl?: string;
}

export const isPod = (): boolean => process.env.SEARCH_POD === "1";

/** Reads every mounted secret folder (`/secrets/<secret>/<NAME>`) for the Search names. */
export function readPodSecrets(dir: string = process.env.SEARCH_SECRETS_DIR ?? "/secrets"): Partial<Record<PodName, string>> {
  const found: Partial<Record<PodName, string>> = {};
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir)) {
    const folder = join(dir, entry);
    try { if (!statSync(folder).isDirectory()) continue; } catch { continue; }
    for (const name of POD_NAMES) {
      const file = join(folder, name);
      if (found[name] || !existsSync(file)) continue;
      const value = readFileSync(file, "utf8").trim();
      if (value) found[name] = value;
    }
  }
  return found;
}

export function readPodConfig(dir?: string): PodConfig {
  const s = readPodSecrets(dir);
  const missing = (["ONE_CLIENT_ID", "ONE_CONNECT_KEY", "ONE_CONNECT_USER_REFERENCE"] as const).filter((n) => !s[n]);
  if (missing.length) throw new Error(`pod mode: the pod secret is missing ${missing.join(", ")}. One's dashboard writes it when Search is set up.`);
  if (!parseUserReference(s.ONE_CONNECT_USER_REFERENCE!)) throw new Error("pod mode: ONE_CONNECT_USER_REFERENCE is not a connect user reference (cu_…).");
  return { clientId: s.ONE_CLIENT_ID!, connectKey: s.ONE_CONNECT_KEY!, reference: s.ONE_CONNECT_USER_REFERENCE!, publicUrl: s.SEARCH_PUBLIC_URL };
}

/** Writes the pod's Connect app into the server env. The client secret stays unset: a pod never exchanges a code. */
export function applyPodConnect(env: ServerEnv, pod: PodConfig): void {
  env.POD = true;
  env.ONE_CLIENT_ID = pod.clientId;
  env.ONE_CONNECT_KEY = pod.connectKey;
  env.ONE_CLIENT_SECRET = undefined;
  if (pod.publicUrl) env.PUBLIC_URL = pod.publicUrl.replace(/\/$/, "");
  env.ONE_REDIRECT_URI = `${env.PUBLIC_URL}/api/one/callback`;
}

/** The owner's row and its connect user reference, created or refreshed on every boot. */
export async function ensurePodOwner(deps: Deps, pod: PodConfig): Promise<void> {
  const { db } = deps;
  await db.insert(users).values({ id: POD_OWNER_ID }).onConflictDoNothing();
  const connectUserId = parseUserReference(pod.reference)!.connectUserId;
  await db.insert(connectUsers).values({ userId: POD_OWNER_ID, reference: pod.reference, connectUserId, updatedAt: new Date() })
    .onConflictDoUpdate({ target: connectUsers.userId, set: { reference: pod.reference, connectUserId, updatedAt: new Date() } });
}

export async function podOwner(deps: Deps): Promise<UserRow | null> {
  const [row] = await deps.db.select().from(users).where(eq(users.id, POD_OWNER_ID)).limit(1);
  return row ?? null;
}

/** True when the bearer is the pod's internal token (One's own calls through its proxy). */
export function isInternalBearer(env: ServerEnv, header: string | undefined): boolean {
  const token = env.INTERNAL_TOKEN;
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  if (!env.POD || !token || !m) return false;
  const a = Buffer.from(m[1]!);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
