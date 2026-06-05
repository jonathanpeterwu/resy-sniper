export interface ResyCredentials {
  /** Public web client key, found in the `Authorization: ResyAPI api_key="..."` header. */
  apiKey: string;
  /** X-Resy-Auth-Token captured from the browser, OR populated by login(). Preferred path. */
  authToken?: string;
  email?: string;
  password?: string;
}

export interface WatchTarget {
  id: string;
  venueId: number;
  venueName?: string;
  /** Reservation date, YYYY-MM-DD */
  date: string;
  partySize: number;
  /** Exact preferred times "HH:MM" in priority order. Empty = any time in window. */
  preferredTimes: string[];
  /** Optional acceptable window. */
  earliest?: string; // "HH:MM"
  latest?: string; // "HH:MM"
  enabled: boolean;
  bookedReservationId?: string;
}

export interface Slot {
  configId: string;
  time: string; // "HH:MM"
  date: string; // "YYYY-MM-DD"
  type: string; // e.g. "Dining Room", "Bar", "Patio"
}

/** One poll's worth of availability data, appended to the odds log. */
export interface Observation {
  ts: number; // epoch ms of the poll
  venueId: number;
  date: string; // reservation date, YYYY-MM-DD
  partySize: number;
  times: string[]; // every bookable slot time seen this poll, "HH:MM"
}
