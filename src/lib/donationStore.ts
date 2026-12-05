import { createClient } from "@supabase/supabase-js";

/**
 * Where donation records live. Every payment route goes through getDonationStore().
 *
 * - Supabase (Postgres) when SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set.
 *   Tables are defined in supabase/schema.sql.
 * - In-memory otherwise, but only in development/tests, or in production with
 *   ALLOW_MEMORY_STORE=true. Memory is wiped on every restart and not shared between
 *   processes, so production without a database (and without that opt-in) throws
 *   instead of silently losing donations.
 */

export type DonationStatus = "pending" | "authorized" | "captured" | "failed" | "refunded";

export interface Donation {
  reference: string;
  campaignId: string;
  campaignName: string;
  donorName: string;
  donorPhone: string;
  donorEmail: string | null;
  amount: number; // rupees
  amountPaise: number;
  currency: string;
  razorpayOrderId: string;
  razorpayPaymentId: string | null;
  status: DonationStatus;
  verifiedBy: string | null;
  capturedAt: string | null; // ISO
  createdAt: string; // ISO
  updatedAt: string; // ISO
}

export type NewDonation = Pick<
  Donation,
  | "reference"
  | "campaignId"
  | "campaignName"
  | "donorName"
  | "donorPhone"
  | "donorEmail"
  | "amount"
  | "amountPaise"
  | "currency"
  | "razorpayOrderId"
> &
  Partial<Pick<Donation, "status" | "razorpayPaymentId">>;

export type DonationUpdate = Partial<Pick<Donation, "status" | "razorpayPaymentId" | "verifiedBy" | "capturedAt">>;

export interface WebhookEventRecord {
  eventId: string;
  eventType: string;
  razorpayOrderId?: string | null;
  razorpayPaymentId?: string | null;
}

export interface DonationStore {
  readonly kind: "supabase" | "memory";
  create(donation: NewDonation): Promise<Donation>;
  /** Looks up by receipt reference, then Razorpay order ID, then payment ID (each an exact match). */
  find(by: { reference?: string | null; orderId?: string | null; paymentId?: string | null }): Promise<Donation | null>;
  update(reference: string, patch: DonationUpdate): Promise<Donation | null>;
  hasEvent(eventId: string): Promise<boolean>;
  /** Records a processed webhook event; returns false if it was already recorded. */
  recordEvent(event: WebhookEventRecord): Promise<boolean>;
}

/** True when production may keep donations in memory instead of a database. */
export function isMemoryStoreAllowed(): boolean {
  return process.env.NODE_ENV !== "production" || process.env.ALLOW_MEMORY_STORE === "true";
}

function supabaseConfig() {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return url && key ? { url, key } : null;
}

export function getDonationStore(): DonationStore {
  if (typeof window !== "undefined") {
    throw new Error("The donation store is server-only.");
  }
  const config = supabaseConfig();
  if (config) return getSupabaseStore(config.url, config.key);
  if (!isMemoryStoreAllowed()) {
    throw new Error(
      "No database configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or ALLOW_MEMORY_STORE=true to keep donations in memory."
    );
  }
  return getMemoryStore();
}

// ---------------------------------------------------------------------------
// Supabase
// ---------------------------------------------------------------------------

/**
 * Where the tables live in Supabase (see supabase/schema.sql). The project is shared with
 * other websites, so DeepRoots keeps its tables in its own "drf" schema, which must be
 * listed under Project Settings → Data API → Exposed schemas.
 */
export const DB_SCHEMA = "drf";
export const TABLES = {
  donations: "donations",
  webhookEvents: "webhook_events",
} as const;

interface DonationRow {
  reference: string;
  campaign_id: string;
  campaign_name: string;
  donor_name: string;
  donor_phone: string;
  donor_email: string | null;
  amount: number;
  amount_paise: number;
  currency: string;
  razorpay_order_id: string;
  razorpay_payment_id: string | null;
  status: DonationStatus;
  verified_by: string | null;
  captured_at: string | null;
  created_at: string;
  updated_at: string;
}

const DONATION_COLUMNS =
  "reference, campaign_id, campaign_name, donor_name, donor_phone, donor_email, amount, amount_paise, currency, razorpay_order_id, razorpay_payment_id, status, verified_by, captured_at, created_at, updated_at";

const fromRow = (r: DonationRow): Donation => ({
  reference: r.reference,
  campaignId: r.campaign_id,
  campaignName: r.campaign_name,
  donorName: r.donor_name,
  donorPhone: r.donor_phone,
  donorEmail: r.donor_email,
  amount: r.amount,
  amountPaise: r.amount_paise,
  currency: r.currency,
  razorpayOrderId: r.razorpay_order_id,
  razorpayPaymentId: r.razorpay_payment_id,
  status: r.status,
  verifiedBy: r.verified_by,
  capturedAt: r.captured_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const updateToRow = (patch: DonationUpdate) => {
  const row: Partial<DonationRow> = {};
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.razorpayPaymentId !== undefined) row.razorpay_payment_id = patch.razorpayPaymentId;
  if (patch.verifiedBy !== undefined) row.verified_by = patch.verifiedBy;
  if (patch.capturedAt !== undefined) row.captured_at = patch.capturedAt;
  return row;
};

/** Postgres "unique_violation". */
const UNIQUE_VIOLATION = "23505";

let supabaseStore: { key: string; store: DonationStore } | null = null;

function getSupabaseStore(url: string, serviceRoleKey: string): DonationStore {
  const cacheKey = `${url}|${serviceRoleKey.slice(-8)}`;
  if (supabaseStore?.key === cacheKey) return supabaseStore.store;

  const client = createClient(url, serviceRoleKey, {
    db: { schema: DB_SCHEMA },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const fail = (action: string, error: { message: string; code?: string }) => {
    // Log the detail on the server; callers return a generic error to the browser.
    console.error(`Supabase ${action} failed:`, error.code, error.message);
    if (error.code === "PGRST106") {
      console.error(`Add "${DB_SCHEMA}" under Supabase → Project Settings → Data API → Exposed schemas.`);
    }
    return new Error(`Database ${action} failed.`);
  };

  const findOne = async (column: string, value: string) => {
    const { data, error } = await client.from(TABLES.donations).select(DONATION_COLUMNS).eq(column, value).maybeSingle<DonationRow>();
    if (error) throw fail("lookup", error);
    return data ? fromRow(data) : null;
  };

  const store: DonationStore = {
    kind: "supabase",

    async create(d) {
      const { data, error } = await client
        .from(TABLES.donations)
        .insert({
          reference: d.reference,
          campaign_id: d.campaignId,
          campaign_name: d.campaignName,
          donor_name: d.donorName,
          donor_phone: d.donorPhone,
          donor_email: d.donorEmail || null,
          amount: d.amount,
          amount_paise: d.amountPaise,
          currency: d.currency,
          razorpay_order_id: d.razorpayOrderId,
          razorpay_payment_id: d.razorpayPaymentId ?? null,
          status: d.status ?? "pending",
        })
        .select(DONATION_COLUMNS)
        .single<DonationRow>();
      if (error) throw fail("insert", error);
      return fromRow(data);
    },

    async find({ reference, orderId, paymentId }) {
      // Separate exact-match queries (never a combined filter string), so IDs that arrive
      // in requests cannot change the shape of the query.
      if (reference) {
        const hit = await findOne("reference", reference);
        if (hit) return hit;
      }
      if (orderId) {
        const hit = await findOne("razorpay_order_id", orderId);
        if (hit) return hit;
      }
      if (paymentId) return findOne("razorpay_payment_id", paymentId);
      return null;
    },

    async update(reference, patch) {
      const { data, error } = await client
        .from(TABLES.donations)
        .update(updateToRow(patch))
        .eq("reference", reference)
        .select(DONATION_COLUMNS)
        .maybeSingle<DonationRow>();
      if (error) throw fail("update", error);
      return data ? fromRow(data) : null;
    },

    async hasEvent(eventId) {
      const { data, error } = await client.from(TABLES.webhookEvents).select("event_id").eq("event_id", eventId).maybeSingle();
      if (error) throw fail("event lookup", error);
      return Boolean(data);
    },

    async recordEvent(e) {
      const { error } = await client.from(TABLES.webhookEvents).insert({
        event_id: e.eventId,
        event_type: e.eventType,
        razorpay_order_id: e.razorpayOrderId ?? null,
        razorpay_payment_id: e.razorpayPaymentId ?? null,
      });
      if (!error) return true;
      if (error.code === UNIQUE_VIOLATION) return false; // two deliveries of the same event raced
      throw fail("event insert", error);
    },
  };

  supabaseStore = { key: cacheKey, store };
  return store;
}

// ---------------------------------------------------------------------------
// In-memory (development, tests, or production with ALLOW_MEMORY_STORE=true)
// ---------------------------------------------------------------------------

interface MemoryState {
  donations: Map<string, Donation>;
  events: Set<string>;
}

// Kept on globalThis so it survives Next.js dev hot reloads.
const globalMemory = globalThis as unknown as { __deeprootsDonationMemory?: MemoryState };

function getMemoryStore(): DonationStore {
  const state = (globalMemory.__deeprootsDonationMemory ??= { donations: new Map(), events: new Set() });
  const now = () => new Date().toISOString();
  const copy = (d: Donation | undefined | null) => (d ? { ...d } : null);

  return {
    kind: "memory",

    async create(d) {
      if (state.donations.has(d.reference)) throw new Error("Database insert failed.");
      const record: Donation = {
        ...d,
        donorEmail: d.donorEmail || null,
        razorpayPaymentId: d.razorpayPaymentId ?? null,
        status: d.status ?? "pending",
        verifiedBy: null,
        capturedAt: null,
        createdAt: now(),
        updatedAt: now(),
      };
      state.donations.set(d.reference, record);
      return { ...record };
    },

    async find({ reference, orderId, paymentId }) {
      if (reference && state.donations.has(reference)) return copy(state.donations.get(reference));
      const all = [...state.donations.values()];
      if (orderId) {
        const hit = all.find((d) => d.razorpayOrderId === orderId);
        if (hit) return copy(hit);
      }
      if (paymentId) return copy(all.find((d) => d.razorpayPaymentId === paymentId));
      return null;
    },

    async update(reference, patch) {
      const existing = state.donations.get(reference);
      if (!existing) return null;
      const updated: Donation = { ...existing, ...patch, updatedAt: now() };
      state.donations.set(reference, updated);
      return { ...updated };
    },

    async hasEvent(eventId) {
      return state.events.has(eventId);
    },

    async recordEvent(e) {
      if (state.events.has(e.eventId)) return false;
      state.events.add(e.eventId);
      return true;
    },
  };
}
