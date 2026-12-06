/**
 * Field names shared by the public-form guard (`@aquaminh/app-core/form-guard`,
 * server) and the app's form fields component (client). Kept in their own
 * entry point so a client bundle never pulls in the server's crypto module:
 * this file depends on nothing.
 *
 * The names are live contracts: open tabs post them and the guard reads them,
 * so they never change.
 */

/** Off-screen input people never see; a form-filling bot tends to fill it. Matches no autofill category. */
export const HONEYPOT_FIELD = 'fg_homepage';

/** Signed render time, so the server can tell a form filled faster than a person could. */
export const STAMP_FIELD = 'fg_stamp';

/** The hidden input Cloudflare Turnstile writes its token into (the widget's default name). */
export const TURNSTILE_FIELD = 'cf-turnstile-response';

/** Where the form fields fetch a fresh stamp from (the app's route that returns `stampResponse(req)`). */
export const STAMP_ENDPOINT = '/api/form-stamp';

/**
 * For forms that post JSON built from component state: the guard fields
 * (rendered as plain inputs) are read from the form element at submit and
 * merged into the body. Only string values are copied.
 */
export function readGuardFields(form: HTMLFormElement): Record<string, string> {
  const data = new FormData(form);
  const out: Record<string, string> = {};
  for (const name of [HONEYPOT_FIELD, STAMP_FIELD, TURNSTILE_FIELD]) {
    const value = data.get(name);
    if (typeof value === 'string') out[name] = value;
  }
  return out;
}
