import { GST_RATE_BPS, rechargePricing } from "../utils/rechargePricing.js";

export type CallingPlanId =
  | "free"
  | "calling_starter"
  | "calling_growth"
  | "calling_business"
  | "calling_pack_1500"
  | "calling_custom";

export type WhatsAppPlanId = "wa_starter" | "wa_growth" | "wa_pro";

export type PurchasablePlanId = Exclude<CallingPlanId, "free" | "calling_custom"> | WhatsAppPlanId;

export type BillingMode = "default" | "per_minute" | "per_call";

export type CallingPlanDefinition = {
  id: CallingPlanId;
  kind: "calling";
  name: string;
  tagline: string;
  badge?: string;
  priceInr: number;
  gstInr: number;
  totalPayableInr: number;
  gstRateBps: number;
  billingCycle: "monthly" | "pack" | "pay_as_you_go" | "custom";
  dailyCallMin: number | null;
  dailyCallLimit: number | null;
  includedCalls: number | null;
  includedConcurrency: number | null;
  unlimitedMessaging: boolean;
  inboundAndOutboundShared: boolean;
  features: string[];
};

export type ConcurrencyPackId = "conc_1" | "conc_3" | "conc_5" | "conc_10";

export type ConcurrencyPackDefinition = {
  id: ConcurrencyPackId;
  kind: "concurrency";
  name: string;
  tagline: string;
  badge?: string;
  slots: number;
  priceInr: number;
  gstInr: number;
  totalPayableInr: number;
  gstRateBps: number;
  billingCycle: "monthly";
  features: string[];
};

export type WhatsAppPlanDefinition = {
  id: WhatsAppPlanId;
  kind: "whatsapp";
  name: string;
  tagline: string;
  badge?: string;
  priceInr: number;
  gstInr: number;
  totalPayableInr: number;
  gstRateBps: number;
  billingCycle: "monthly";
  teamSeats: number;
  razorpayIntegration: boolean;
  broadcastEnabled: boolean;
  broadcastRateInr: number;
  scheduleCampaigns: boolean;
  failedMessageRetry: boolean;
  features: string[];
};

function withGst(priceInr: number) {
  const pricing = rechargePricing(priceInr, 1);
  return {
    priceInr,
    gstInr: Math.round((pricing.taxMinor / 100) * 100) / 100,
    totalPayableInr: Math.round((pricing.totalMinor / 100) * 100) / 100,
    gstRateBps: GST_RATE_BPS,
  };
}

export const DEFAULT_FREE_CONCURRENCY = 3;
export const CONCURRENCY_SLOT_PRICE_INR = 500;

export const callingPlans: Record<CallingPlanId, CallingPlanDefinition> = {
  free: {
    id: "free",
    kind: "calling",
    name: "Pay as you go",
    tagline: "Standard prepaid wallet billing based on call duration and provider usage.",
    ...withGst(0),
    billingCycle: "pay_as_you_go",
    dailyCallMin: null,
    dailyCallLimit: null,
    includedCalls: null,
    includedConcurrency: DEFAULT_FREE_CONCURRENCY,
    unlimitedMessaging: true,
    inboundAndOutboundShared: true,
    features: [
      "Prepaid wallet credits",
      "Pay per minute / usage",
      "3 concurrent call slots included free",
      "Inbound & outbound calling",
    ],
  },
  calling_starter: {
    id: "calling_starter",
    kind: "calling",
    name: "Starter",
    tagline: "20–50 total calls / day (inbound + outbound combined)",
    ...withGst(4_000),
    billingCycle: "monthly",
    dailyCallMin: 20,
    dailyCallLimit: 50,
    includedCalls: null,
    includedConcurrency: DEFAULT_FREE_CONCURRENCY,
    unlimitedMessaging: true,
    inboundAndOutboundShared: true,
    features: [
      "Up to 50 connected calls / day (resets daily)",
      "3 concurrent call slots included (free default)",
      "Inbound + outbound calls share daily ceiling",
      "Unlimited messaging included",
      "Monthly subscription",
    ],
  },
  calling_growth: {
    id: "calling_growth",
    kind: "calling",
    name: "Growth",
    tagline: "51–100 total calls / day (inbound + outbound combined)",
    ...withGst(7_000),
    billingCycle: "monthly",
    dailyCallMin: 51,
    dailyCallLimit: 100,
    includedCalls: null,
    includedConcurrency: 5,
    unlimitedMessaging: true,
    inboundAndOutboundShared: true,
    features: [
      "Up to 100 connected calls / day (resets daily)",
      "5 concurrent call slots included",
      "Inbound + outbound calls share daily ceiling",
      "Unlimited messaging included",
      "Monthly subscription",
    ],
  },
  calling_business: {
    id: "calling_business",
    kind: "calling",
    name: "Business",
    tagline: "101–200 total calls / day (inbound + outbound combined)",
    badge: "Business",
    ...withGst(13_000),
    billingCycle: "monthly",
    dailyCallMin: 101,
    dailyCallLimit: 200,
    includedCalls: null,
    includedConcurrency: 10,
    unlimitedMessaging: true,
    inboundAndOutboundShared: true,
    features: [
      "Up to 200 connected calls / day (resets daily)",
      "10 concurrent call slots included",
      "Inbound + outbound calls share daily ceiling",
      "Unlimited messaging included",
      "Monthly subscription",
    ],
  },
  calling_pack_1500: {
    id: "calling_pack_1500",
    kind: "calling",
    name: "1,500 Connected Calls Pack",
    tagline: "Prepaid bundle of 1,500 connected calls — only connected calls are charged.",
    badge: "Popular Pack",
    ...withGst(6_000),
    billingCycle: "pack",
    dailyCallMin: null,
    dailyCallLimit: null,
    includedCalls: 1_500,
    includedConcurrency: 3,
    unlimitedMessaging: true,
    inboundAndOutboundShared: true,
    features: [
      "1,500 connected calls included (₹4 / connected call)",
      "3 concurrent call slots included",
      "Unanswered / failed calls are not deducted",
      "Inbound + outbound calls supported",
      "Recharge anytime when calls exhaust",
    ],
  },
  calling_custom: {
    id: "calling_custom",
    kind: "calling",
    name: "Custom Enterprise",
    tagline: "Above 200 calls / day or custom negotiated per-call / per-minute pricing.",
    ...withGst(0),
    billingCycle: "custom",
    dailyCallMin: 201,
    dailyCallLimit: null,
    includedCalls: null,
    includedConcurrency: null,
    unlimitedMessaging: true,
    inboundAndOutboundShared: true,
    features: [
      "Custom daily or monthly call allowance",
      "Sales-negotiated per-minute or per-call rates",
      "Dedicated onboarding & support",
    ],
  },
};

export const whatsappPlans: Record<WhatsAppPlanId, WhatsAppPlanDefinition> = {
  wa_starter: {
    id: "wa_starter",
    kind: "whatsapp",
    name: "WhatsApp Starter",
    tagline: "Everything you need to put your first WhatsApp chatbot live.",
    ...withGst(999),
    billingCycle: "monthly",
    teamSeats: 2,
    razorpayIntegration: false,
    broadcastEnabled: false,
    broadcastRateInr: 0,
    scheduleCampaigns: false,
    failedMessageRetry: false,
    features: [
      "Case-based chatbot",
      "Complete chatbot setup",
      "Flow builder & Shopify integration",
      "Unlimited auto replies",
      "Shared team inbox — 2 users",
    ],
  },
  wa_growth: {
    id: "wa_growth",
    kind: "whatsapp",
    name: "WhatsApp Growth",
    tagline: "Add payments, broadcasts and scheduled campaigns to your chatbot.",
    badge: "Most Popular",
    ...withGst(1_499),
    billingCycle: "monthly",
    teamSeats: 3,
    razorpayIntegration: true,
    broadcastEnabled: true,
    broadcastRateInr: 1.5,
    scheduleCampaigns: true,
    failedMessageRetry: false,
    features: [
      "Everything in Starter",
      "Razorpay integration",
      "Broadcast — ₹1.5 per broadcast",
      "Schedule campaigns",
      "Shared team inbox — 3 users",
    ],
  },
  wa_pro: {
    id: "wa_pro",
    kind: "whatsapp",
    name: "WhatsApp Pro",
    tagline: "For bigger teams that need delivery reliability and more seats.",
    ...withGst(1_999),
    billingCycle: "monthly",
    teamSeats: 5,
    razorpayIntegration: true,
    broadcastEnabled: true,
    broadcastRateInr: 1.5,
    scheduleCampaigns: true,
    failedMessageRetry: true,
    features: [
      "Everything in Growth",
      "Failed message retry",
      "Shared team inbox — 5 users",
      "Razorpay, broadcast (₹1.5/broadcast) & scheduling included",
    ],
  },
};

export const publicCallingPlans: CallingPlanDefinition[] = [
  callingPlans.calling_starter,
  callingPlans.calling_growth,
  callingPlans.calling_business,
  callingPlans.calling_pack_1500,
  callingPlans.calling_custom,
];

export const publicWhatsAppPlans: WhatsAppPlanDefinition[] = [
  whatsappPlans.wa_starter,
  whatsappPlans.wa_growth,
  whatsappPlans.wa_pro,
];

export function findPurchasablePlan(planId: string): CallingPlanDefinition | WhatsAppPlanDefinition | null {
  if (
    planId === "calling_starter"
    || planId === "calling_growth"
    || planId === "calling_business"
    || planId === "calling_pack_1500"
  ) {
    return callingPlans[planId];
  }
  if (planId === "wa_starter" || planId === "wa_growth" || planId === "wa_pro") {
    return whatsappPlans[planId];
  }
  return null;
}

export function isCallingPlanId(value: string): value is CallingPlanId {
  return value in callingPlans;
}

export const concurrencyPacks: Record<ConcurrencyPackId, ConcurrencyPackDefinition> = {
  conc_1: {
    id: "conc_1",
    kind: "concurrency",
    name: "+1 Concurrent Call Slot",
    tagline: "Add 1 simultaneous inbound/outbound call channel.",
    slots: 1,
    ...withGst(500),
    billingCycle: "monthly",
    features: [
      "+1 live simultaneous call channel",
      "Works for inbound, outbound & campaigns",
      "Instant activation via Razorpay",
    ],
  },
  conc_3: {
    id: "conc_3",
    kind: "concurrency",
    name: "+3 Concurrent Call Slots",
    tagline: "Scale parallel calling for active sales/support teams.",
    badge: "Popular",
    slots: 3,
    ...withGst(1_350),
    billingCycle: "monthly",
    features: [
      "+3 live simultaneous call channels",
      "10% volume discount vs single slot",
      "Instant activation via Razorpay",
    ],
  },
  conc_5: {
    id: "conc_5",
    kind: "concurrency",
    name: "+5 Concurrent Call Slots",
    tagline: "Run high-volume outbound campaigns without queueing.",
    slots: 5,
    ...withGst(2_000),
    billingCycle: "monthly",
    features: [
      "+5 live simultaneous call channels",
      "20% volume discount vs single slot",
      "Instant activation via Razorpay",
    ],
  },
  conc_10: {
    id: "conc_10",
    kind: "concurrency",
    name: "+10 Concurrent Call Slots",
    tagline: "Dedicated high-concurrency capacity for enterprise dialing.",
    slots: 10,
    ...withGst(3_500),
    billingCycle: "monthly",
    features: [
      "+10 live simultaneous call channels",
      "30% volume discount vs single slot",
      "Instant activation via Razorpay",
    ],
  },
};

export const publicConcurrencyPacks: ConcurrencyPackDefinition[] = [
  concurrencyPacks.conc_1,
  concurrencyPacks.conc_3,
  concurrencyPacks.conc_5,
  concurrencyPacks.conc_10,
];

export function findConcurrencyPack(packId: string): ConcurrencyPackDefinition | null {
  return packId in concurrencyPacks ? concurrencyPacks[packId as ConcurrencyPackId] : null;
}

export function isWhatsAppPlanId(value: string): value is WhatsAppPlanId {
  return value in whatsappPlans;
}
