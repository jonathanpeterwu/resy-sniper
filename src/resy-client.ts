import { ResyCredentials, Slot } from "./types.js";
import { rfetch } from "./http.js";

const BASE = "https://api.resy.com";

// Minimal response shapes — Resy's API is undocumented and may change.
interface FindVenueSlot {
  config?: { token?: string; type?: string };
  date?: { start?: string };
}
interface FindVenue {
  slots?: FindVenueSlot[];
}
interface FindResponse {
  results?: { venues?: FindVenue[] };
}
interface DetailsResponse {
  book_token?: { value?: string };
}
interface BookResponse {
  reservation_id?: number;
  resy_token?: string;
}
interface LoginResponse {
  token?: string;
  payment_method_default?: { id: number };
  payment_methods?: Array<{ id: number }>;
}

/**
 * Thin wrapper over Resy's internal API.
 *
 * Endpoints are reverse-engineered and unofficial; they change without notice.
 * If a call starts returning 401/403, re-capture your token (see README).
 */
export class ResyClient {
  private apiKey: string;
  private authToken?: string;
  paymentMethodId?: number;

  constructor(creds: ResyCredentials) {
    this.apiKey = creds.apiKey;
    this.authToken = creds.authToken;
  }

  setAuthToken(token: string) {
    this.authToken = token;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = {
      Authorization: `ResyAPI api_key="${this.apiKey}"`,
      Origin: "https://resy.com",
      "X-Origin": "https://resy.com",
      Referer: "https://resy.com/",
      Accept: "application/json, text/plain, */*",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      ...extra,
    };
    if (this.authToken) {
      h["X-Resy-Auth-Token"] = this.authToken;
      h["X-Resy-Universal-Auth"] = this.authToken;
    }
    return h;
  }

  /**
   * Password login. Often blocked by MFA/captcha now — prefer capturing
   * X-Resy-Auth-Token from your browser and passing it via RESY_AUTH_TOKEN.
   */
  async login(email: string, password: string): Promise<void> {
    const body = new URLSearchParams({ email, password });
    const res = await rfetch(`${BASE}/3/auth/password`, {
      method: "POST",
      headers: this.headers({
        "Content-Type": "application/x-www-form-urlencoded",
      }),
      body,
      timeoutMs: 15_000,
    });
    if (!res.ok) {
      throw new Error(
        `Login failed (${res.status}). Resy likely requires MFA/captcha — ` +
          `capture the X-Resy-Auth-Token from browser devtools and set RESY_AUTH_TOKEN instead.`,
      );
    }
    const data = (await res.json()) as LoginResponse;
    this.authToken = data.token;
    this.paymentMethodId =
      data.payment_method_default?.id ?? data.payment_methods?.[0]?.id;
    if (!this.authToken) throw new Error("Login response had no token.");
  }

  /**
   * Low-level find that also returns the server's Date header (ms since epoch,
   * ~1s resolution) so callers can measure clock skew before a timed drop.
   */
  async findRaw(
    venueId: number,
    date: string,
    partySize: number,
  ): Promise<{ slots: Slot[]; serverDateMs: number | null }> {
    const body = JSON.stringify({
      lat: 0,
      long: 0,
      day: date,
      party_size: partySize,
      venue_id: venueId,
    });
    const res = await rfetch(`${BASE}/4/find`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body,
      timeoutMs: 8_000,
      retry: true,
      maxRetries: 2,
    });
    const dateHdr = res.headers.get("date");
    const serverDateMs = dateHdr ? Date.parse(dateHdr) : null;
    if (!res.ok) throw new Error(`find failed (${res.status})`);
    const data = (await res.json()) as FindResponse;

    const venues = data.results?.venues ?? [];
    const slots: Slot[] = [];
    for (const v of venues) {
      for (const s of v.slots ?? []) {
        const token = s.config?.token;
        if (!token) continue;
        const start = s.date?.start ?? "";
        const time = start.split(" ")[1]?.slice(0, 5) ?? "";
        slots.push({ configId: token, time, date, type: s.config?.type ?? "" });
      }
    }
    return { slots, serverDateMs };
  }

  /** Find bookable slots for a venue/date/party size. */
  async findSlots(
    venueId: number,
    date: string,
    partySize: number,
  ): Promise<Slot[]> {
    return (await this.findRaw(venueId, date, partySize)).slots;
  }

  /** Exchange a slot's config token for a book_token. */
  async getBookToken(
    configId: string,
    date: string,
    partySize: number,
  ): Promise<string> {
    const res = await rfetch(`${BASE}/3/details`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        commit: 1,
        config_id: configId,
        day: date,
        party_size: partySize,
      }),
      timeoutMs: 8_000,
    });
    if (!res.ok) throw new Error(`details failed (${res.status})`);
    const data = (await res.json()) as DetailsResponse;
    const token = data.book_token?.value;
    if (!token) throw new Error("No book_token in details response.");
    return token;
  }

  /** Commit the booking. Returns a reservation identifier. */
  async book(bookToken: string, paymentMethodId?: number): Promise<string> {
    const pm = paymentMethodId ?? this.paymentMethodId;
    const body = new URLSearchParams({
      book_token: bookToken,
      source_id: "resy.com-venue-details",
    });
    if (pm != null) {
      body.set("struct_payment_method", JSON.stringify({ id: pm }));
    }
    // NEVER retry book — not idempotent, could double-book.
    const res = await rfetch(`${BASE}/3/book`, {
      method: "POST",
      headers: this.headers({
        "Content-Type": "application/x-www-form-urlencoded",
      }),
      body,
      timeoutMs: 15_000,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`book failed (${res.status}): ${txt.slice(0, 200)}`);
    }
    const data = (await res.json()) as BookResponse;
    return String(data.reservation_id ?? data.resy_token ?? "booked");
  }
}
