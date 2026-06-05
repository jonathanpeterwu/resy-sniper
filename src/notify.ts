/**
 * Booking notification via AWS SES (email).
 *
 * Uses the AWS SDK v3 — dynamically imported so it's not required locally.
 * Set NOTIFY_EMAIL to enable; SES must be configured in the same region.
 */

import { WatchTarget } from "./types.js";

export interface NotifyConfig {
  email?: string; // recipient address (also used as sender for SES sandbox)
  region?: string; // AWS region, default us-east-1
}

export function createBookingNotifier(
  cfg: NotifyConfig,
): ((target: WatchTarget, reservationId: string) => Promise<void>) | undefined {
  if (!cfg.email) return undefined;

  return async (target, reservationId) => {
    const label = target.venueName ?? String(target.venueId);
    const subject = `Booked: ${label} ${target.date} ${target.preferredTimes[0] ?? ""}`;
    const body = [
      `Reservation confirmed.`,
      ``,
      `Venue:       ${label} (${target.venueId})`,
      `Date:        ${target.date}`,
      `Party size:  ${target.partySize}`,
      `Reservation: ${reservationId}`,
      ``,
      `— resy-sniper`,
    ].join("\n");

    try {
      const { SESClient, SendEmailCommand } = await import(
        "@aws-sdk/client-ses"
      );
      const ses = new SESClient({ region: cfg.region ?? "us-east-1" });
      await ses.send(
        new SendEmailCommand({
          Source: cfg.email,
          Destination: { ToAddresses: [cfg.email!] },
          Message: {
            Subject: { Data: subject },
            Body: { Text: { Data: body } },
          },
        }),
      );
      console.log(`[notify] email sent to ${cfg.email}`);
    } catch (err) {
      // Don't let notification failure kill the main flow.
      console.error(`[notify] email failed: ${(err as Error).message}`);
    }
  };
}
