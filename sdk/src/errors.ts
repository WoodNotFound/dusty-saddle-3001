/** A request that a provider cannot be asked in its own format. */
export class ConvertError extends Error {
  constructor(
    public readonly code:
      | "append_only_tools"
      | "web_search"
      | "unsupported_provider_capability"
      | "invalid_request",
    message: string,
  ) {
    super(message);
    this.name = "ConvertError";
  }
}

export const PLUGIN_SETTINGS_ERRORS = [
  "key_rejected",
  "address_unreachable",
  "vendor_unavailable",
  "vendor_refused",
] as const;

/** Why settings were not saved. The host knows it by its `code`. */
export class PluginSettingsError extends Error {
  readonly code: (typeof PLUGIN_SETTINGS_ERRORS)[number];
  /** The vendor's own words. The host shortens them and takes any key out. */
  readonly detail?: string;
  constructor(code: PluginSettingsError["code"], detail?: string) {
    super(code);
    this.name = "PluginSettingsError";
    this.code = code;
    if (detail) this.detail = detail;
  }
}

/**
 * Thrown by a data source when the service no longer takes what the account was
 * connected with: Athena asks the person to sign in again.
 */
export class SourceSignInNeeded extends Error {
  constructor(message = "the account has to sign in again") {
    super(message);
    this.name = "SourceSignInNeeded";
  }
}

/**
 * Whether an error is of the class with this name. Athena and every plugin
 * carry their own copy of these classes, so `instanceof` says nothing about an
 * error from the other side.
 */
export function isErrorNamed<E extends Error>(error: unknown, name: string): error is E {
  return error instanceof Error && error.name === name;
}
