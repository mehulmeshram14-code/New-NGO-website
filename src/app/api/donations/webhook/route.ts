import { NextRequest, NextResponse } from "next/server";
import { getDonationStore, type DonationUpdate } from "@/lib/donationStore";
import { captureAuthorizedPayment, getRazorpayCredentials, verifyRazorpayWebhookSignature } from "@/lib/razorpay";

const ok = (body: Record<string, unknown> = {}) => NextResponse.json({ success: true, ...body });

export async function POST(req: NextRequest) {
  try {
    // 1. Verify the signature against the raw body before trusting anything in it.
    const rawBody = await req.text();
    const signature = req.headers.get("x-razorpay-signature");
    const { webhookSecret, isConfigured } = getRazorpayCredentials();

    if (!webhookSecret || !signature) {
      console.warn("Webhook rejected: missing signature or webhook secret configuration.");
      return NextResponse.json({ success: false, error: "Unauthorized webhook request." }, { status: 401 });
    }
    if (!verifyRazorpayWebhookSignature(rawBody, signature, webhookSecret)) {
      console.warn("Webhook signature mismatch detected. Request rejected.");
      return NextResponse.json({ success: false, error: "Invalid cryptographic webhook signature." }, { status: 400 });
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ success: false, error: "Invalid JSON webhook payload." }, { status: 400 });
    }

    const event: string = payload.event;
    const paymentEntity = payload.payload?.payment?.entity;
    const orderEntity = payload.payload?.order?.entity;
    const refundEntity = payload.payload?.refund?.entity;

    const orderId: string | undefined = paymentEntity?.order_id || orderEntity?.id;
    const paymentId: string | undefined = paymentEntity?.id || refundEntity?.payment_id;
    const amountInPaise: number | undefined = paymentEntity?.amount ?? orderEntity?.amount;
    // Receipt reference: the order's `receipt`, or the notes the checkout attached.
    const reference: string | undefined =
      orderEntity?.receipt || paymentEntity?.notes?.donationReference || orderEntity?.notes?.donationReference;

    // 2. Deduplicate. Razorpay sends the unique event ID in the `x-razorpay-event-id`
    // header (it is not in the body). The fallback is deterministic so that retries
    // of the same event still deduplicate.
    const eventId =
      req.headers.get("x-razorpay-event-id") ||
      payload.event_id ||
      `evt_${event}_${paymentId || orderId || "unknown"}_${payload.created_at ?? ""}`;

    // Throws (=> 500 => Razorpay retries later) if the database is unavailable.
    const store = getDonationStore();
    if (await store.hasEvent(eventId)) {
      return ok({ status: "already_processed", message: "Event already processed." });
    }

    // 3. Apply the event to the donation it belongs to.
    const donation = await store.find({ reference, orderId, paymentId });
    if (donation) {
      const isCaptured = donation.status === "captured";
      const isRefunded = donation.status === "refunded";
      const set = (patch: DonationUpdate) => store.update(donation.reference, patch);
      const markCaptured = (verifiedBy: string) =>
        set({
          status: "captured",
          razorpayPaymentId: paymentId || donation.razorpayPaymentId,
          capturedAt:
            donation.capturedAt ||
            (paymentEntity?.created_at ? new Date(paymentEntity.created_at * 1000) : new Date()).toISOString(),
          verifiedBy,
        });

      switch (event) {
        case "payment.captured":
        case "order.paid":
          // A refund is final: a late or retried capture event must not resurrect it.
          if (!isRefunded && !isCaptured) await markCaptured(`Razorpay webhook (${event})`);
          break;

        case "payment.authorized":
          if (!isCaptured && !isRefunded) {
            // Covers donors who closed the browser before /verify-payment ran:
            // capture here so the payment is not auto-refunded.
            if (isConfigured && paymentId && Number(amountInPaise) === donation.amountPaise) {
              const status = await captureAuthorizedPayment(paymentId, donation.amountPaise);
              if (status === "captured") {
                await markCaptured("Razorpay webhook (payment.authorized → captured)");
                break;
              }
            }
            await set({ status: "authorized", razorpayPaymentId: paymentId || donation.razorpayPaymentId });
          }
          break;

        case "payment.failed":
          // A delayed failure for an earlier attempt must not overwrite a capture.
          if (!isCaptured && !isRefunded) {
            await set({ status: "failed", razorpayPaymentId: paymentId || donation.razorpayPaymentId });
          }
          break;

        case "refund.processed": {
          // Only a full refund marks the donation refunded; partial refunds keep it captured.
          const refundedPaise = Number(paymentEntity?.amount_refunded ?? refundEntity?.amount ?? 0);
          if (refundedPaise >= donation.amountPaise) await set({ status: "refunded" });
          break;
        }
      }
    }

    // 4. Record the event so redeliveries are acknowledged without reprocessing.
    // recordEvent returns false if two deliveries raced; the updates above are idempotent.
    await store.recordEvent({ eventId, eventType: event, razorpayOrderId: orderId, razorpayPaymentId: paymentId });

    return ok({ received: true });
  } catch (error) {
    console.error("Critical error in Razorpay webhook handler:", error);
    return NextResponse.json({ success: false, error: "Internal webhook processing error." }, { status: 500 });
  }
}
