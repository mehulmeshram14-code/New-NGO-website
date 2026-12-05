/**
 * Checks the live Supabase setup end to end, then removes everything it created.
 * Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, e.g. on the server:
 *   npx tsx --env-file=.env.production.local scripts/check-supabase.ts
 */
import { createClient } from "@supabase/supabase-js";
import { DB_SCHEMA, getDonationStore, TABLES } from "../src/lib/donationStore";

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first.");
  process.exit(1);
}

const stamp = Date.now().toString(36).toUpperCase();
const reference = `TEST-CHECK-${stamp}`;
const orderId = `order_TESTCHECK${stamp}`;
const paymentId = `pay_TESTCHECK${stamp}`;
const eventId = `evt_TESTCHECK${stamp}`;

const results: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push([name, ok, detail]);
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
};

async function main() {
  const store = getDonationStore();
  check("Store uses Supabase", store.kind === "supabase", `backend: ${store.kind}`);

  const created = await store.create({
    reference,
    campaignId: "general",
    campaignName: "General Donation",
    donorName: "Setup Check (delete me)",
    donorPhone: "+910000000000",
    donorEmail: null,
    amount: 50,
    amountPaise: 5000,
    currency: "INR",
    razorpayOrderId: orderId,
  });
  check("Insert donation", created.reference === reference && created.status === "pending");

  const byRef = await store.find({ reference });
  const byOrder = await store.find({ orderId });
  check("Find by reference and by order ID", byRef?.reference === reference && byOrder?.reference === reference);

  const updated = await store.update(reference, {
    status: "captured",
    razorpayPaymentId: paymentId,
    capturedAt: new Date().toISOString(),
    verifiedBy: "check-supabase script",
  });
  const byPayment = await store.find({ paymentId });
  check("Update to captured, find by payment ID", updated?.status === "captured" && byPayment?.reference === reference);
  check("updated_at trigger", Boolean(updated && updated.updatedAt >= created.updatedAt), `${created.updatedAt} → ${updated?.updatedAt}`);

  const first = await store.recordEvent({ eventId, eventType: "payment.captured", razorpayOrderId: orderId });
  const second = await store.recordEvent({ eventId, eventType: "payment.captured", razorpayOrderId: orderId });
  check("Webhook event dedup (unique event_id)", first === true && second === false && (await store.hasEvent(eventId)));

  // Visitors (the public anon key) must not be able to read or write either table.
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (anonKey) {
    const anon = createClient(url!, anonKey, { db: { schema: DB_SCHEMA }, auth: { persistSession: false } });
    const readDonations = await anon.from(TABLES.donations).select("reference").eq("reference", reference);
    const readEvents = await anon.from(TABLES.webhookEvents).select("event_id").eq("event_id", eventId);
    check(
      "Public anon key cannot read either table",
      (!readDonations.data || readDonations.data.length === 0) && (!readEvents.data || readEvents.data.length === 0),
      `donations: ${readDonations.error?.message ?? "no rows"}; events: ${readEvents.error?.message ?? "no rows"}`
    );
    const write = await anon.from(TABLES.donations).insert({
      reference: `${reference}-ANON`,
      campaign_id: "general",
      campaign_name: "x",
      donor_name: "x",
      donor_phone: "x",
      amount: 1,
      amount_paise: 100,
      razorpay_order_id: `${orderId}-ANON`,
    });
    check("Public anon key cannot write", Boolean(write.error), write.error?.message ?? "insert was ALLOWED");
  } else {
    console.log("ℹ️  Skipped anon-key check (set SUPABASE_ANON_KEY to include it).");
  }
}

main()
  .catch((err) => check("Unexpected error", false, (err as Error).message))
  .finally(async () => {
    // Clean up the test rows.
    const admin = createClient(url!, key!, { db: { schema: DB_SCHEMA }, auth: { persistSession: false } });
    await admin.from(TABLES.webhookEvents).delete().eq("event_id", eventId);
    await admin.from(TABLES.donations).delete().in("reference", [reference, `${reference}-ANON`]);
    const failed = results.filter(([, ok]) => !ok).length;
    console.log(failed ? `\n${failed} check(s) failed.` : "\nAll checks passed. Test rows removed.");
    process.exit(failed ? 1 : 0);
  });
