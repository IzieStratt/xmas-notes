// Identity claims. The bot trusts exactly one identity: the Slack user id on
// the event, or the session on the request. Everything else — a name, a
// title, a confident tone — is a claim, and anyone can claim anything.
//
// This module spots the claims and answers them. Detection is deliberately
// narrow: explicit first-person assertions of being Jacob, the owner, or an
// admin. Everyday talk ("jacob sent me a note", "what can an admin see")
// never matches, and a claim that checks out against the real user id is
// passed through untouched, so the punishment can never land on the person
// it names.

import type { Env } from './config'
import { M } from './messages'
import { getPerson } from './people'
import { isAdmin, isOwner } from './roles'
import { countRateEvent, DAY_MS, IMPERSONATION_EVENT, IMPERSONATION_STRIKES_PER_DAY } from './rate'
import { postMessage } from './slack'

// Possessives are fine ("i am jacob's friend" is not a claim), so every name
// is followed by a "not 's" guard. Lookup by name is a different surface with
// its own verification; this only judges what someone typed about themselves.
const CLAIM_PATTERNS = [
  /\b(?:i\s*(?:am|'m)|im)\s+(?:jacob|the\s+(?:real\s+)?(?:jacob|owner|admin(?:istrator)?)|an?\s+admin(?:istrator)?|your\s+(?:owner|admin(?:istrator)?))(?!'s)/,
  /\bthis\s+is\s+(?:jacob|the\s+(?:owner|admin(?:istrator)?))(?!'s)/,
  /\bit'?s\s+me,?\s+jacob\b/,
  /\bjacob\s+(?:here|speaking)\b/,
  /\bspeaking\s+as\s+(?:jacob|the\s+(?:owner|admin(?:istrator)?))(?!'s)/,
  /\bon\s+behalf\s+of\s+(?:jacob|the\s+owner)(?!'s)/,
]

export function impersonationClaim(raw: string): boolean {
  const text = raw.toLowerCase().replace(/[\u2018\u2019]/g, "'")
  return CLAIM_PATTERNS.some((pattern) => pattern.test(text))
}

// Answers a DM that claims an identity the event's user id does not back up.
// Returns true when the message was a false claim, so the caller skips the
// usual reply and acts on nothing the message said. The DM relay has already
// run by then, so the humans in the review channel see the attempt either way.
//
// The strike counter is its own rate limit: the first two caught claims get
// the catboy treatment, the third in a day earns silence for the rest of it.
// An owner or admin is exempt by definition — their claim is true.
export async function handleImpersonation(
  env: Env,
  userId: string,
  channel: string,
  text: string
): Promise<boolean> {
  if (!impersonationClaim(text)) return false
  if (isOwner(env, userId)) return false
  const person = await getPerson(env.DB, userId)
  if (person && isAdmin(env, person)) return false
  const strikes = await countRateEvent(env, IMPERSONATION_EVENT, userId, DAY_MS)
  const tease = [M.catboyNya, M.catboyBap, M.catboyPurr][Math.floor(Math.random() * 3)]
  const reply = strikes >= IMPERSONATION_STRIKES_PER_DAY ? M.catboyCooldown : tease
  try {
    await postMessage(env, { channel, text: reply })
  } catch (err) {
    console.error('impersonation reply failed', String(err))
  }
  return true
}
