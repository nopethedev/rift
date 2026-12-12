/**
 * A source URL as it may be shown: the path and query stay, the credential in the query becomes `***`.
 *
 * Every place that shows a source URL (a row note, the frame label, an error, a log line) goes through here, so the
 * owner's key can never leak into a screenshot and the endpoint is still readable: `…/api/v1/l?key=***`.
 */
const SECRET_PARAMS = ["key", "token", "api_key", "apikey", "auth", "password", "secret", "sig", "signature", "session"];

const isSecret = (name: string): boolean => SECRET_PARAMS.includes(name.toLowerCase());

/** Mask every credential in the query string. A string that is not a URL is masked by pattern instead. */
export function maskSourceUrl(raw: string): string {
  if (!raw) return "";
  try {
    const url = new URL(raw);
    for (const name of [...url.searchParams.keys()]) {
      if (isSecret(name)) url.searchParams.set(name, "***");
    }
    return url.toString();
  } catch {
    return raw.replace(/[?&]([a-z0-9_]+)=[^&#]*/gi, (m, name: string) => (isSecret(name) ? m.replace(/=.*$/, "=***") : m));
  }
}
