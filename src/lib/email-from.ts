// ─── The From header on email a subscriber's CUSTOMER receives ──────────────────
//
// Dec 19, 2026. Customer email went out from a bare address ("invoices@...") with no
// display name, so a customer saw a stranger's address, not their shop. The business
// name was already fetched (profiles.business_name) and used in the subject and body -
// just not in From. Resend and nodemailer both accept "Display Name <address>" on the
// verified domain with no further verification.
//
// senderFrom(businessName, address):
//   * a usable name -> `Display Name <address>`;
//   * no usable name -> the bare address. NEVER "Your service provider" (or any other
//     stand-in) in a From header: a stand-in is for the body, where it reads as prose.
//
// SANITIZED, because the name is typed by a subscriber and lands in a mail header:
//   * CR and LF stripped (header injection), whitespace collapsed, trimmed;
//   * double quotes and backslashes stripped (they would end or escape a quoted-string);
//   * a name holding an RFC 5322 special - , ; : < > @ ( ) [ ] . - is wrapped in double
//     quotes, so "Smith, Jones & Co" is one display name, not two addresses.
//
// NEVER TRUNCATED. The 40-character cap in normalizeBusinessName (lib/hd/sms-templates)
// is the SMS segment budget; reusing it for email printed a cut name in a subject line on
// Nov 11. An email header has no such budget.
//
// cleanEmailName is the one whitespace cleaner for an email-bound name: emailBusinessName
// (lib/hd/sms-templates, subject and body, with its deliberate stand-in) calls it too.
//
// CUSTOMER MAIL ONLY. Internal mail - to Brock, to NWI, to the subscriber themself - keeps
// its own sender. scripts/verify-email-from.ts lists every send site and how it is classed.

/** An email-bound name: line breaks gone, whitespace collapsed, trimmed. '' when empty. */
export function cleanEmailName(name: string | null | undefined): string {
  return String(name ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
}

/** Stand-ins used in bodies when a subscriber has not set a name - never a display name. */
const STAND_INS = new Set(['your service provider', 'your technician', 'your service shop', 'your mechanic', 'your shop'])

/** The bare address out of "Name <a@b>" or "a@b". */
export function bareAddress(from: string): string {
  const m = String(from ?? '').match(/<\s*([^<>\s]+@[^<>\s]+)\s*>/)
  return (m ? m[1] : String(from ?? '')).replace(/[\r\n]/g, '').trim()
}

const RFC_SPECIALS = /[,;:<>@()[\].]/

/** `Display Name <address>` for a usable business name, the bare address otherwise. */
export function senderFrom(businessName: string | null | undefined, address: string): string {
  const addr = bareAddress(address)
  const name = cleanEmailName(String(businessName ?? '').replace(/["\\]/g, ''))
  if (!name || STAND_INS.has(name.toLowerCase())) return addr
  return RFC_SPECIALS.test(name) ? `"${name}" <${addr}>` : `${name} <${addr}>`
}
