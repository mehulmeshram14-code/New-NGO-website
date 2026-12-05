import { NextRequest, NextResponse } from "next/server";
import { VerifyPaymentSchema } from "@/lib/validation";
import { checkRateLimit, getClientIp } from "@/lib/rateLimit";
import { getDonationStore, type Donation } from "@/lib/donationStore";
import {
  captureAuthorizedPayment,
  getRazorpayCredentials,
  getRazorpayClient,
  isPaymentSimulationAllowed,
  verifyRazorpayPaymentSignature,
} from "@/lib/razorpay";
import { getCampaign } from "@/data/campaigns";

const THANK_YOU_MESSAGE = "Thank you for supporting Deep Roots Foundation. Your donation has been successfully received.";

/** Receipt fields for the thank-you page, from the stored record (never from the request). */
function receiptFields(donation: Donation) {
  const campaign = getCampaign(donation.campaignId);
  return {
    donationReference: donation.reference,
    amount: donation.amount,
    amountPaise: donation.amountPaise,
    currency: donation.currency || "INR",
    donorName: donation.donorName,
    campaignId: campaign.id,
    campaign: campaign.name,
  };
}

export async function POST(req: NextRequest) {
  try {
    // 1. IP Rate Limiting (20 verification attempts per minute per IP)
    const ip = getClientIp(req.headers);
    const { allowed } = checkRateLimit(ip, 20, 60 * 1000);
    if (!allowed) {
      return NextResponse.json(
        { success: false, error: "Too many verification attempts. Please wait a moment." },
        { status: 429 }
      );
    }

    // 2. Parse & Validate Payload
    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return NextResponse.json({ success: false, error: "Malformed JSON payload in request." }, { status: 400 });
    }

    const parsed = VerifyPaymentSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: "Invalid payment verification parameters.", details: parsed.error.issues[0]?.message },
        { status: 400 }
      );
    }

    const { donationReference, internalId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = parsed.data;

    // 3. Find the donation created by create-order.
    const store = getDonationStore();
    const donation = await store.find({ reference: donationReference || internalId, orderId: razorpay_order_id });
    if (!donation) {
      return NextResponse.json({ success: false, error: "No matching donation record found for this order." }, { status: 404 });
    }

    // 4. The Razorpay order must be the one created for this donation.
    if (donation.razorpayOrderId !== razorpay_order_id) {
      console.warn(`Order mismatch: donation expects ${donation.razorpayOrderId}, received ${razorpay_order_id}`);
      return NextResponse.json({ success: false, error: "Payment verification failed: order ID mismatch." }, { status: 400 });
    }

    // 5. Cryptographic signature check. Must run before anything returns donation details,
    // otherwise anyone who knows an order ID could read the donor's name and payment information.
    const { keySecret, isConfigured } = getRazorpayCredentials();
    let isSignatureValid = false;
    if (isConfigured && keySecret) {
      isSignatureValid = verifyRazorpayPaymentSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature, keySecret);
    } else if (isPaymentSimulationAllowed()) {
      isSignatureValid = razorpay_signature === `sig_test_${razorpay_order_id.slice(-6)}`;
    }
    if (!isSignatureValid) {
      console.warn(`Invalid Razorpay payment signature for order ${razorpay_order_id}`);
      return NextResponse.json(
        { success: false, error: "Invalid cryptographic payment signature. Transaction could not be verified." },
        { status: 400 }
      );
    }

    // 6. Idempotency: a repeat of an already-verified payment returns the confirmation.
    if (donation.status === "captured") {
      return NextResponse.json({
        success: true,
        alreadyVerified: true,
        status: "captured",
        orderId: razorpay_order_id,
        paymentId: donation.razorpayPaymentId || razorpay_payment_id,
        ...receiptFields(donation),
        capturedAt: donation.capturedAt ?? undefined,
        message: THANK_YOU_MESSAGE,
      });
    }

    // 7. Confirm the payment with Razorpay's API: right order, currency and amount.
    let gatewayStatus = "captured"; // simulation mode only
    if (isConfigured) {
      try {
        const razorpay = getRazorpayClient();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const payment: any = await razorpay.payments.fetch(razorpay_payment_id);
        if (!payment) throw new Error("Unable to retrieve payment details from Razorpay API.");

        if (payment.order_id && payment.order_id !== razorpay_order_id) {
          return NextResponse.json(
            { success: false, error: "Payment does not match the expected order on the gateway." },
            { status: 400 }
          );
        }
        if (payment.currency && payment.currency.toUpperCase() !== "INR") {
          return NextResponse.json({ success: false, error: "Payment currency mismatch." }, { status: 400 });
        }
        if (Number(payment.amount) !== donation.amountPaise) {
          console.warn(`Amount mismatch: expected ${donation.amountPaise} paise, received ${payment.amount} paise`);
          return NextResponse.json(
            { success: false, error: "Payment amount does not match expected donation amount." },
            { status: 400 }
          );
        }

        gatewayStatus = payment.status; // 'captured' | 'authorized' | 'failed' …
        // Capture it ourselves rather than relying on the account's auto-capture
        // setting; uncaptured payments are auto-refunded by Razorpay.
        if (gatewayStatus === "authorized") {
          gatewayStatus = await captureAuthorizedPayment(razorpay_payment_id, donation.amountPaise);
        }
      } catch (apiErr: unknown) {
        console.error("Razorpay payments.fetch error:", (apiErr as Error)?.message || apiErr);
        return NextResponse.json(
          { success: false, error: "Unable to confirm payment status with gateway. Please contact support." },
          { status: 502 }
        );
      }
    }

    // 8. Record the outcome.
    if (gatewayStatus === "captured") {
      const capturedAt = new Date().toISOString();
      await store.update(donation.reference, {
        status: "captured",
        razorpayPaymentId: razorpay_payment_id,
        capturedAt,
        verifiedBy: "Razorpay signature + payments API",
      });
      return NextResponse.json({
        success: true,
        status: "captured",
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
        ...receiptFields(donation),
        capturedAt,
        message: THANK_YOU_MESSAGE,
      });
    }

    if (gatewayStatus === "authorized") {
      await store.update(donation.reference, { status: "authorized", razorpayPaymentId: razorpay_payment_id });
      return NextResponse.json({
        success: false,
        pending: true,
        status: "authorized",
        ...receiptFields(donation),
        message:
          "Your payment has been authorized by your bank, but confirmation is pending settlement. Please check back shortly.",
      });
    }

    await store.update(donation.reference, { status: "failed", razorpayPaymentId: razorpay_payment_id });
    return NextResponse.json(
      { success: false, status: "failed", error: "Payment could not be completed or was declined by the bank." },
      { status: 400 }
    );
  } catch (error) {
    console.error("Critical error in verify-payment API:", error);
    return NextResponse.json(
      { success: false, error: "An unexpected server error occurred during payment verification." },
      { status: 500 }
    );
  }
}
