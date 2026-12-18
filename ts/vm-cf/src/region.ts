/**
 * Edge geographic signals forwarded to context code.
 *
 * The Cloudflare edge tells a Worker whether the client's country is an EU
 * member state (`request.cf.isEUCountry`). We surface that to context code as a
 * request header so application logic can make its own decisions; the Worker
 * deliberately does not restrict requests by geography itself.
 */

/**
 * The request header the Worker adds when the edge reports the client's country
 * as an EU member state.
 *
 * The value is `"1"` when `request.cf.isEUCountry === "1"`. The header is
 * absent for non-EU clients, when the edge cannot determine a country, and on
 * runtimes without `request.cf` (local dev, tests, the Rust server), so absence
 * means "not EU or unknown".
 */
export const IS_EU_COUNTRY_HEADER = "x-vm-is-eu-country";

/**
 * Read `request.cf.isEUCountry`, tolerating runtimes where `cf` is absent.
 */
function isEuCountry(req: Request): boolean {
  const cf = (req as Request & { cf?: IncomingRequestCfProperties }).cf;
  return cf?.isEUCountry === "1";
}

/**
 * Return `headers` with {@link IS_EU_COUNTRY_HEADER} set authoritatively from
 * the request's edge geo data.
 *
 * The signal is derived from `cf` rather than the incoming headers, so any
 * client-supplied value of the same name is overwritten (when EU) or removed
 * (when not), and context code can rely on it without trusting the client.
 * Mutates and returns `headers`.
 */
export function withEuCountryHeader(
  headers: Record<string, string>,
  req: Request,
): Record<string, string> {
  if (isEuCountry(req)) {
    headers[IS_EU_COUNTRY_HEADER] = "1";
  } else {
    delete headers[IS_EU_COUNTRY_HEADER];
  }
  return headers;
}
