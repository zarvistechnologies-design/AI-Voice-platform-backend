import { randomBytes } from "node:crypto";
import { env } from "../config/env.js";
import { ProviderIntegrationModel } from "../models/ProviderIntegration.js";
import { VoiceAgentModel } from "../models/VoiceAgent.js";
import { HttpError } from "../utils/httpError.js";
import { assertSafePublicUrl } from "../utils/safePublicUrl.js";
import { decryptSecret, encryptSecret } from "../utils/secretCrypto.js";
import { invalidateDashboardCache } from "./dashboardCacheService.js";
import { normalizeShopifyDomain, previewShopifyStore } from "./shopifyIntegrationService.js";

export const ecommerceProviders = ["shopify", "woocommerce", "custom_ecommerce"] as const;
export type EcommerceProvider = (typeof ecommerceProviders)[number];

export type NormalizedEcommerceProduct = {
  id: string;
  title: string;
  price: string;
  currency: string;
  status: string;
  url: string;
  imageUrl?: string;
  inStock?: boolean;
};

export type NormalizedEcommerceOrder = {
  id: string;
  orderNumber: string;
  createdAt: string;
  financialStatus: string;
  fulfillmentStatus: string;
  total: string;
  currency: string;
  customerName?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  itemsSummary?: string;
};

export type EcommerceStoreSummary = {
  provider: EcommerceProvider;
  connected: boolean;
  storeName: string;
  storeUrl: string;
  platformLabel: string;
  authMode: string;
  platformConfigured: boolean;
  lastVerifiedAt: string | null;
};

type WooCredentials = {
  storeUrl: string;
  consumerKey: string;
  consumerSecret: string;
};

type CustomStoreCredentials = {
  storeUrl: string;
  apiKey: string;
  authHeaderName: string;
  productsEndpoint: string;
  ordersEndpoint: string;
  webhookSecret: string;
  mode: "api" | "webhook";
};

function sanitizeHeaderName(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return "Authorization";
  if (!/^[A-Za-z0-9-]{1,64}$/.test(cleaned)) {
    throw new HttpError(400, "Enter a valid HTTP header name (letters, numbers, and hyphens only).");
  }
  return cleaned;
}

function sanitizeRelativeEndpoint(raw: string, fallback: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return fallback;
  if (/^https?:\/\//i.test(cleaned)) {
    throw new HttpError(400, "Endpoint paths must be relative to your store base URL (for example /api/orders).");
  }
  return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
}

async function fetchStoreJson<T>(url: string, init: RequestInit): Promise<T> {
  let response: globalThis.Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, "Could not reach the e-commerce store. Verify the store URL and TLS certificate.");
  }
  if (response.status === 401 || response.status === 403) {
    throw new HttpError(400, "The store rejected these API credentials. Check permissions and try again.");
  }
  if (!response.ok) {
    throw new HttpError(502, `The store returned HTTP ${response.status}.`);
  }
  const data = (await response.json().catch(() => null)) as T | null;
  if (!data || typeof data !== "object") {
    throw new HttpError(502, "The store returned an invalid JSON response.");
  }
  return data;
}

async function shopifyGraphqlDirect<T>(shop: string, accessToken: string, query: string, variables?: Record<string, unknown>): Promise<T> {
  const endpoint = `https://${shop}/admin/api/${encodeURIComponent(env.shopifyApiVersion)}/graphql.json`;
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": accessToken,
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new HttpError(502, "Shopify store could not be reached.");
  });
  if (response.status === 401 || response.status === 403) {
    throw new HttpError(400, "Shopify rejected the Admin API access token. Confirm read_products and read_orders scopes.");
  }
  const payload = (await response.json().catch(() => ({}))) as { data?: T; errors?: Array<{ message?: string }> };
  if (!response.ok || payload.errors?.length || !payload.data) {
    throw new HttpError(502, payload.errors?.[0]?.message || "Shopify could not return store data.");
  }
  return payload.data;
}

async function getShopifyToken(ownerId: string): Promise<{ shop: string; accessToken: string } | null> {
  const integration = await ProviderIntegrationModel.findOne({ ownerId, provider: "shopify", status: "connected" }).select("+secretEncrypted");
  if (!integration?.secretEncrypted) return null;
  const shop = normalizeShopifyDomain(integration.accountId);
  const meta = (integration.metadata ?? {}) as Record<string, unknown>;
  try {
    const parsed = JSON.parse(decryptSecret(integration.secretEncrypted)) as { accessToken?: string; expiresAt?: number };
    if (meta.authMode === "token" && parsed.accessToken) {
      return { shop, accessToken: parsed.accessToken };
    }
    if (parsed.accessToken && (!parsed.expiresAt || parsed.expiresAt > Date.now() + 30_000)) {
      return { shop, accessToken: parsed.accessToken };
    }
  } catch {
    return null;
  }
  // Fall back to refreshing OAuth token via preview path if expired
  const preview = await previewShopifyStore(ownerId).catch(() => null);
  if (!preview) return null;
  const refreshed = await ProviderIntegrationModel.findOne({ ownerId, provider: "shopify", status: "connected" }).select("+secretEncrypted");
  if (!refreshed?.secretEncrypted) return null;
  const parsed = JSON.parse(decryptSecret(refreshed.secretEncrypted)) as { accessToken?: string };
  return parsed.accessToken ? { shop, accessToken: parsed.accessToken } : null;
}

export async function listConnectedEcommerceStores(ownerId: string): Promise<EcommerceStoreSummary[]> {
  const docs = await ProviderIntegrationModel.find({
    ownerId,
    provider: { $in: [...ecommerceProviders] },
  }).lean();

  return ecommerceProviders.map((provider) => {
    const doc = docs.find((item) => item.provider === provider && item.status === "connected");
    const meta = (doc?.metadata ?? {}) as Record<string, unknown>;
    return {
      provider,
      connected: Boolean(doc),
      storeName: String(meta.storeName || meta.shopDomain || doc?.accountId || ""),
      storeUrl: String(meta.storeUrl || (meta.shopDomain ? `https://${String(meta.shopDomain)}` : "")),
      platformLabel: String(
        meta.platformLabel ||
        (provider === "shopify" ? "Shopify" : provider === "woocommerce" ? "WooCommerce" : "Custom Store API"),
      ),
      authMode: String(meta.authMode || (provider === "shopify" ? "oauth" : "api_key")),
      platformConfigured: provider === "shopify"
        ? Boolean(env.shopifyClientId && env.shopifyClientSecret)
        : true,
      lastVerifiedAt: doc?.lastVerifiedAt ? new Date(doc.lastVerifiedAt).toISOString() : null,
    };
  });
}

export async function connectEcommerceStore(
  ownerId: string,
  input: {
    provider: EcommerceProvider;
    storeName?: string;
    storeUrl?: string;
    accessToken?: string;
    consumerKey?: string;
    consumerSecret?: string;
    platformLabel?: string;
    authHeaderName?: string;
    productsEndpoint?: string;
    ordersEndpoint?: string;
    mode?: "api" | "webhook";
  },
): Promise<EcommerceStoreSummary> {
  if (input.provider === "shopify") {
    const shop = normalizeShopifyDomain(String(input.storeUrl || ""));
    const adminToken = String(input.accessToken || "").trim();
    if (!adminToken || adminToken.length < 10 || adminToken.length > 1024) {
      throw new HttpError(400, "Enter your Shopify Admin API access token (or use OAuth Connect Shopify).");
    }
    const shopInfo = await shopifyGraphqlDirect<{
      shop: { name: string; myshopifyDomain: string; primaryDomain: { url: string }; currencyCode?: string };
    }>(shop, adminToken, `query VozonShopifyVerify { shop { name myshopifyDomain primaryDomain { url } currencyCode } }`);

    const secretPayload = JSON.stringify({
      accessToken: adminToken,
      refreshToken: "",
      expiresAt: Number.MAX_SAFE_INTEGER,
      refreshTokenExpiresAt: Number.MAX_SAFE_INTEGER,
    });
    const doc = await ProviderIntegrationModel.findOneAndUpdate(
      { ownerId, provider: "shopify" },
      {
        ownerId,
        provider: "shopify",
        accountId: shop,
        secretEncrypted: encryptSecret(secretPayload),
        status: "connected",
        lastVerifiedAt: new Date(),
        metadata: {
          authMode: "token",
          shopDomain: shop,
          storeName: shopInfo.shop.name || input.storeName?.trim() || shop,
          storeUrl: shopInfo.shop.primaryDomain?.url || `https://${shop}`,
          currencyCode: shopInfo.shop.currencyCode || "INR",
          platformLabel: "Shopify",
        },
      },
      { upsert: true, new: true, runValidators: true },
    );
    await invalidateDashboardCache(ownerId);
    return {
      provider: "shopify",
      connected: true,
      storeName: String((doc.metadata as Record<string, unknown>)?.storeName || shop),
      storeUrl: String((doc.metadata as Record<string, unknown>)?.storeUrl || `https://${shop}`),
      platformLabel: "Shopify",
      authMode: "token",
      platformConfigured: true,
      lastVerifiedAt: doc.lastVerifiedAt.toISOString(),
    };
  }

  if (input.provider === "woocommerce") {
    const parsedUrl = await assertSafePublicUrl(String(input.storeUrl || ""), {
      requireHttps: true,
      fieldLabel: "WooCommerce store URL",
    });
    const origin = parsedUrl.origin;
    const consumerKey = String(input.consumerKey || "").trim();
    const consumerSecret = String(input.consumerSecret || "").trim();
    if (!consumerKey || !consumerSecret || consumerKey.length > 512 || consumerSecret.length > 512) {
      throw new HttpError(400, "Enter both your WooCommerce REST Consumer Key and Consumer Secret.");
    }
    const authHeader = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`, "utf8").toString("base64")}`;
    await fetchStoreJson<unknown[]>(`${origin}/wp-json/wc/v3/products?per_page=1`, {
      headers: { Authorization: authHeader, Accept: "application/json" },
    });

    const storeName = input.storeName?.trim() || parsedUrl.hostname;
    const creds: WooCredentials = { storeUrl: origin, consumerKey, consumerSecret };
    const doc = await ProviderIntegrationModel.findOneAndUpdate(
      { ownerId, provider: "woocommerce" },
      {
        ownerId,
        provider: "woocommerce",
        accountId: parsedUrl.hostname,
        secretEncrypted: encryptSecret(JSON.stringify(creds)),
        status: "connected",
        lastVerifiedAt: new Date(),
        metadata: {
          authMode: "api_key",
          storeName,
          storeUrl: origin,
          platformLabel: "WooCommerce",
        },
      },
      { upsert: true, new: true, runValidators: true },
    );
    await invalidateDashboardCache(ownerId);
    return {
      provider: "woocommerce",
      connected: true,
      storeName,
      storeUrl: origin,
      platformLabel: "WooCommerce",
      authMode: "api_key",
      platformConfigured: true,
      lastVerifiedAt: doc.lastVerifiedAt.toISOString(),
    };
  }

  const mode = input.mode === "webhook" ? "webhook" : "api";
  const platformLabel = (input.platformLabel?.trim() || "Custom Store API").slice(0, 60);
  const webhookSecret = randomBytes(18).toString("hex");
  let storeOrigin = "";
  let hostname = "webhook-store";
  let productsEndpoint = sanitizeRelativeEndpoint(input.productsEndpoint || "", "/api/products");
  let ordersEndpoint = sanitizeRelativeEndpoint(input.ordersEndpoint || "", "/api/orders");
  const authHeaderName = sanitizeHeaderName(input.authHeaderName || "Authorization");
  const apiKey = String(input.accessToken || "").trim();

  if (mode === "api" || String(input.storeUrl || "").trim()) {
    const parsedUrl = await assertSafePublicUrl(String(input.storeUrl || ""), {
      requireHttps: true,
      fieldLabel: "Store API URL",
    });
    storeOrigin = parsedUrl.origin;
    hostname = parsedUrl.hostname;
    if (mode === "api") {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (apiKey) {
        headers[authHeaderName] = authHeaderName.toLowerCase() === "authorization" && !apiKey.includes(" ")
          ? `Bearer ${apiKey}`
          : apiKey;
      }
      await fetchStoreJson<unknown>(`${storeOrigin}${ordersEndpoint}`, { headers });
    }
  } else {
    productsEndpoint = "";
    ordersEndpoint = "";
  }

  const storeName = input.storeName?.trim() || `${platformLabel} (${hostname})`;
  const creds: CustomStoreCredentials = {
    storeUrl: storeOrigin,
    apiKey,
    authHeaderName,
    productsEndpoint,
    ordersEndpoint,
    webhookSecret,
    mode,
  };
  const doc = await ProviderIntegrationModel.findOneAndUpdate(
    { ownerId, provider: "custom_ecommerce" },
    {
      ownerId,
      provider: "custom_ecommerce",
      accountId: storeName,
      secretEncrypted: encryptSecret(JSON.stringify(creds)),
      status: "connected",
      lastVerifiedAt: new Date(),
      metadata: {
        authMode: mode,
        storeName,
        storeUrl: storeOrigin,
        platformLabel,
        productsEndpoint,
        ordersEndpoint,
      },
    },
    { upsert: true, new: true, runValidators: true },
  );
  await invalidateDashboardCache(ownerId);
  return {
    provider: "custom_ecommerce",
    connected: true,
    storeName,
    storeUrl: storeOrigin,
    platformLabel,
    authMode: mode,
    platformConfigured: true,
    lastVerifiedAt: doc.lastVerifiedAt.toISOString(),
  };
}

export async function disconnectEcommerceStore(ownerId: string, provider: EcommerceProvider) {
  await ProviderIntegrationModel.deleteOne({ ownerId, provider });
  if (provider === "shopify") {
    await VoiceAgentModel.updateMany({ ownerId }, { $pull: { integrationReadProviders: "shopify" } });
  }
  await invalidateDashboardCache(ownerId);
}

function normalizeCustomItems(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) return raw.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    for (const key of ["products", "orders", "items", "data", "results"]) {
      if (Array.isArray(record[key])) {
        return (record[key] as unknown[]).filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
      }
    }
  }
  return [];
}

async function fetchWooPreview(creds: WooCredentials, limit = 8): Promise<{
  storeName: string;
  storeUrl: string;
  products: NormalizedEcommerceProduct[];
  orders: NormalizedEcommerceOrder[];
}> {
  const origin = (await assertSafePublicUrl(creds.storeUrl, { requireHttps: true, fieldLabel: "WooCommerce store URL" })).origin;
  const authHeader = `Basic ${Buffer.from(`${creds.consumerKey}:${creds.consumerSecret}`, "utf8").toString("base64")}`;
  const headers = { Authorization: authHeader, Accept: "application/json" };
  const [rawProducts, rawOrders] = await Promise.all([
    fetchStoreJson<Array<Record<string, unknown>>>(`${origin}/wp-json/wc/v3/products?per_page=${limit}`, { headers }),
    fetchStoreJson<Array<Record<string, unknown>>>(`${origin}/wp-json/wc/v3/orders?per_page=${limit}`, { headers }).catch(() => []),
  ]);

  const products: NormalizedEcommerceProduct[] = (Array.isArray(rawProducts) ? rawProducts : []).map((p) => {
    const images = Array.isArray(p.images) ? (p.images as Array<{ src?: string }>) : [];
    return {
      id: String(p.id ?? ""),
      title: String(p.name ?? "Product"),
      price: String(p.price ?? p.regular_price ?? "0"),
      currency: String(p.currency ?? "INR"),
      status: String(p.status ?? "publish"),
      url: String(p.permalink ?? origin),
      imageUrl: images[0]?.src ? String(images[0].src) : undefined,
      inStock: p.stock_status !== "outofstock",
    };
  });

  const orders: NormalizedEcommerceOrder[] = (Array.isArray(rawOrders) ? rawOrders : []).map((o) => {
    const billing = (o.billing && typeof o.billing === "object" ? o.billing : {}) as Record<string, unknown>;
    const lineItems = Array.isArray(o.line_items) ? (o.line_items as Array<{ name?: string; quantity?: number }>) : [];
    return {
      id: String(o.id ?? ""),
      orderNumber: `#${String(o.number ?? o.id ?? "")}`,
      createdAt: String(o.date_created ?? new Date().toISOString()),
      financialStatus: String(o.payment_method_title || (o.date_paid ? "paid" : "pending")),
      fulfillmentStatus: String(o.status ?? "processing"),
      total: String(o.total ?? "0"),
      currency: String(o.currency ?? "INR"),
      customerName: [billing.first_name, billing.last_name].filter(Boolean).join(" ") || undefined,
      itemsSummary: lineItems.slice(0, 3).map((item) => `${item.name || "Item"} x${item.quantity || 1}`).join(", "),
    };
  });

  return { storeName: new URL(origin).hostname, storeUrl: origin, products, orders };
}

export async function previewEcommerceStore(ownerId: string, provider: EcommerceProvider) {
  if (provider === "shopify") {
    const creds = await getShopifyToken(ownerId);
    if (!creds) throw new HttpError(409, "Connect a Shopify store first.");
    const data = await shopifyGraphqlDirect<{
      shop: { name: string; myshopifyDomain: string; primaryDomain: { url: string }; currencyCode?: string };
      products: {
        edges: Array<{
          node: {
            id: string;
            title: string;
            handle: string;
            status: string;
            featuredImage?: { url?: string } | null;
            priceRangeV2?: { minVariantPrice?: { amount?: string; currencyCode?: string } };
          };
        }>;
      };
      orders: {
        edges: Array<{
          node: {
            id: string;
            name: string;
            createdAt: string;
            displayFinancialStatus: string | null;
            displayFulfillmentStatus: string | null;
            currentTotalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
            customer?: { displayName?: string } | null;
            fulfillments?: Array<{ trackingInfo?: Array<{ number?: string; url?: string }> }>;
          };
        }>;
      };
    }>(creds.shop, creds.accessToken, `query VozonShopifyCatalogPreview {
      shop { name myshopifyDomain primaryDomain { url } currencyCode }
      products(first: 8, sortKey: UPDATED_AT, reverse: true) {
        edges {
          node {
            id title handle status
            featuredImage { url }
            priceRangeV2 { minVariantPrice { amount currencyCode } }
          }
        }
      }
      orders(first: 8, sortKey: CREATED_AT, reverse: true) {
        edges {
          node {
            id name createdAt displayFinancialStatus displayFulfillmentStatus
            currentTotalPriceSet { shopMoney { amount currencyCode } }
            customer { displayName }
            fulfillments(first: 1) { trackingInfo(first: 1) { number url } }
          }
        }
      }
    }`);

    const storeUrl = data.shop.primaryDomain?.url || `https://${data.shop.myshopifyDomain}`;
    return {
      provider: "shopify" as const,
      storeName: data.shop.name,
      storeUrl,
      products: data.products.edges.map(({ node }) => ({
        id: node.id,
        title: node.title,
        price: node.priceRangeV2?.minVariantPrice?.amount || "0",
        currency: node.priceRangeV2?.minVariantPrice?.currencyCode || data.shop.currencyCode || "INR",
        status: node.status,
        url: `${storeUrl.replace(/\/$/, "")}/products/${node.handle}`,
        imageUrl: node.featuredImage?.url,
        inStock: node.status === "ACTIVE",
      })),
      orders: data.orders.edges.map(({ node }) => ({
        id: node.id,
        orderNumber: node.name,
        createdAt: node.createdAt,
        financialStatus: node.displayFinancialStatus || "PENDING",
        fulfillmentStatus: node.displayFulfillmentStatus || "UNFULFILLED",
        total: node.currentTotalPriceSet.shopMoney.amount,
        currency: node.currentTotalPriceSet.shopMoney.currencyCode,
        customerName: node.customer?.displayName || undefined,
        trackingNumber: node.fulfillments?.[0]?.trackingInfo?.[0]?.number,
        trackingUrl: node.fulfillments?.[0]?.trackingInfo?.[0]?.url,
      })),
    };
  }

  const integration = await ProviderIntegrationModel.findOne({ ownerId, provider, status: "connected" }).select("+secretEncrypted");
  if (!integration?.secretEncrypted) {
    throw new HttpError(409, `Connect ${provider === "woocommerce" ? "WooCommerce" : "your custom store"} first.`);
  }

  if (provider === "woocommerce") {
    const creds = JSON.parse(decryptSecret(integration.secretEncrypted)) as WooCredentials;
    const preview = await fetchWooPreview(creds, 8);
    return { provider: "woocommerce" as const, ...preview };
  }

  const creds = JSON.parse(decryptSecret(integration.secretEncrypted)) as CustomStoreCredentials;
  const meta = (integration.metadata ?? {}) as Record<string, unknown>;
  if (creds.mode === "webhook" || !creds.storeUrl) {
    return {
      provider: "custom_ecommerce" as const,
      storeName: String(meta.storeName || integration.accountId),
      storeUrl: creds.storeUrl || "",
      products: [] as NormalizedEcommerceProduct[],
      orders: [] as NormalizedEcommerceOrder[],
    };
  }
  const origin = (await assertSafePublicUrl(creds.storeUrl, { requireHttps: true, fieldLabel: "Store API URL" })).origin;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (creds.apiKey) {
    headers[creds.authHeaderName || "Authorization"] =
      (creds.authHeaderName || "Authorization").toLowerCase() === "authorization" && !creds.apiKey.includes(" ")
        ? `Bearer ${creds.apiKey}`
        : creds.apiKey;
  }
  const [rawProd, rawOrd] = await Promise.all([
    creds.productsEndpoint ? fetchStoreJson<unknown>(`${origin}${creds.productsEndpoint}`, { headers }).catch(() => []) : Promise.resolve([]),
    creds.ordersEndpoint ? fetchStoreJson<unknown>(`${origin}${creds.ordersEndpoint}`, { headers }).catch(() => []) : Promise.resolve([]),
  ]);
  const products = normalizeCustomItems(rawProd).slice(0, 8).map((p, idx) => ({
    id: String(p.id ?? p._id ?? idx + 1),
    title: String(p.title ?? p.name ?? "Product"),
    price: String(p.price ?? p.amount ?? "0"),
    currency: String(p.currency ?? "INR"),
    status: String(p.status ?? "active"),
    url: String(p.url ?? p.permalink ?? origin),
    imageUrl: typeof p.image === "string" ? p.image : typeof p.imageUrl === "string" ? p.imageUrl : undefined,
    inStock: p.inStock !== false,
  }));
  const orders = normalizeCustomItems(rawOrd).slice(0, 8).map((o, idx) => ({
    id: String(o.id ?? o._id ?? idx + 1),
    orderNumber: String(o.orderNumber ?? o.name ?? o.number ?? `#${o.id ?? idx + 1}`),
    createdAt: String(o.createdAt ?? o.date ?? new Date().toISOString()),
    financialStatus: String(o.financialStatus ?? o.paymentStatus ?? "paid"),
    fulfillmentStatus: String(o.fulfillmentStatus ?? o.status ?? "processing"),
    total: String(o.total ?? o.amount ?? "0"),
    currency: String(o.currency ?? "INR"),
    customerName: typeof o.customerName === "string" ? o.customerName : undefined,
    trackingNumber: typeof o.trackingNumber === "string" ? o.trackingNumber : undefined,
    trackingUrl: typeof o.trackingUrl === "string" ? o.trackingUrl : undefined,
  }));
  return {
    provider: "custom_ecommerce" as const,
    storeName: String(meta.storeName || integration.accountId),
    storeUrl: origin,
    products,
    orders,
  };
}

async function resolveTargetEcommerceProvider(ownerId: string, preferredProvider?: string): Promise<EcommerceProvider | null> {
  if (preferredProvider && ecommerceProviders.includes(preferredProvider as EcommerceProvider)) {
    const exists = await ProviderIntegrationModel.exists({ ownerId, provider: preferredProvider, status: "connected" });
    if (exists) return preferredProvider as EcommerceProvider;
  }
  const connected = await ProviderIntegrationModel.find({
    ownerId,
    provider: { $in: [...ecommerceProviders] },
    status: "connected",
  }).sort({ updatedAt: -1 }).lean();
  const first = connected[0]?.provider;
  return first && ecommerceProviders.includes(first as EcommerceProvider) ? (first as EcommerceProvider) : null;
}

export async function fetchEcommerceCatalog(
  ownerId: string,
  options: { provider?: string; query?: string; limit?: number } = {},
): Promise<{
  provider: EcommerceProvider | null;
  storeName: string;
  products: NormalizedEcommerceProduct[];
}> {
  const target = await resolveTargetEcommerceProvider(ownerId, options.provider);
  if (!target) {
    return { provider: null, storeName: "", products: [] };
  }
  const preview = await previewEcommerceStore(ownerId, target).catch(() => null);
  if (!preview) {
    return { provider: target, storeName: "", products: [] };
  }
  const q = (options.query || "").trim().toLowerCase();
  const filtered = q
    ? preview.products.filter((p) => p.title.toLowerCase().includes(q))
    : preview.products;
  const limit = Math.min(8, Math.max(1, options.limit || 4));
  return {
    provider: target,
    storeName: preview.storeName,
    products: (filtered.length > 0 ? filtered : preview.products).slice(0, limit),
  };
}

export async function lookupEcommerceOrder(
  ownerId: string,
  options: { provider?: string; orderNumber?: string; customerPhone?: string },
): Promise<{
  provider: EcommerceProvider | null;
  storeName: string;
  order: NormalizedEcommerceOrder | null;
}> {
  const target = await resolveTargetEcommerceProvider(ownerId, options.provider);
  if (!target) return { provider: null, storeName: "", order: null };

  const cleanOrderNum = (options.orderNumber || "").replace(/^#/, "").trim().toLowerCase();
  const phoneDigits = (options.customerPhone || "").replace(/\D/g, "").slice(-10);

  if (target === "shopify") {
    const creds = await getShopifyToken(ownerId);
    if (!creds) return { provider: "shopify", storeName: "", order: null };
    const searchQuery = cleanOrderNum
      ? `name:#${cleanOrderNum} OR name:${cleanOrderNum}`
      : phoneDigits
        ? `phone:*${phoneDigits}`
        : "";
    const data = await shopifyGraphqlDirect<{
      shop: { name: string };
      orders: {
        edges: Array<{
          node: {
            id: string;
            name: string;
            createdAt: string;
            displayFinancialStatus: string | null;
            displayFulfillmentStatus: string | null;
            currentTotalPriceSet: { shopMoney: { amount: string; currencyCode: string } };
            customer?: { displayName?: string; phone?: string } | null;
            lineItems?: { edges: Array<{ node: { title: string; quantity: number } }> };
            fulfillments?: Array<{ trackingInfo?: Array<{ number?: string; url?: string }> }>;
          };
        }>;
      };
    }>(
      creds.shop,
      creds.accessToken,
      `query VozonShopifyOrderLookup($q: String!) {
        shop { name }
        orders(first: 3, query: $q, sortKey: CREATED_AT, reverse: true) {
          edges {
            node {
              id name createdAt displayFinancialStatus displayFulfillmentStatus
              currentTotalPriceSet { shopMoney { amount currencyCode } }
              customer { displayName phone }
              lineItems(first: 3) { edges { node { title quantity } } }
              fulfillments(first: 1) { trackingInfo(first: 1) { number url } }
            }
          }
        }
      }`,
      { q: searchQuery || "*" },
    ).catch(() => null);

    const node = data?.orders?.edges?.[0]?.node;
    if (!node) return { provider: "shopify", storeName: data?.shop?.name || creds.shop, order: null };
    return {
      provider: "shopify",
      storeName: data?.shop?.name || creds.shop,
      order: {
        id: node.id,
        orderNumber: node.name,
        createdAt: node.createdAt,
        financialStatus: node.displayFinancialStatus || "PENDING",
        fulfillmentStatus: node.displayFulfillmentStatus || "UNFULFILLED",
        total: node.currentTotalPriceSet.shopMoney.amount,
        currency: node.currentTotalPriceSet.shopMoney.currencyCode,
        customerName: node.customer?.displayName || undefined,
        trackingNumber: node.fulfillments?.[0]?.trackingInfo?.[0]?.number,
        trackingUrl: node.fulfillments?.[0]?.trackingInfo?.[0]?.url,
        itemsSummary: node.lineItems?.edges.map((e) => `${e.node.title} x${e.node.quantity}`).join(", "),
      },
    };
  }

  const preview = await previewEcommerceStore(ownerId, target).catch(() => null);
  if (!preview) return { provider: target, storeName: "", order: null };
  const matched = cleanOrderNum
    ? preview.orders.find((o) => o.orderNumber.replace(/^#/, "").toLowerCase() === cleanOrderNum || o.id.toLowerCase() === cleanOrderNum)
    : preview.orders[0];
  return {
    provider: target,
    storeName: preview.storeName,
    order: matched || null,
  };
}

export async function registerStoreWebhooksForFlow(
  ownerId: string,
  options: {
    provider?: string;
    webhookUrl: string;
    topics?: string[];
  },
): Promise<{
  provider: EcommerceProvider;
  storeName: string;
  registered: Array<{ topic: string; id: string }>;
  failed: Array<{ topic: string; reason: string }>;
}> {
  const target = await resolveTargetEcommerceProvider(ownerId, options.provider);
  if (!target) {
    throw new HttpError(400, "Connect Shopify or WooCommerce first before auto-registering webhooks.");
  }
  const safeTarget = await assertSafePublicUrl(options.webhookUrl, {
    requireHttps: true,
    fieldLabel: "Public Flow Webhook URL",
  });
  const callbackUrl = safeTarget.toString();

  if (target === "shopify") {
    const creds = await getShopifyToken(ownerId);
    if (!creds) throw new HttpError(400, "Shopify store token unavailable. Reconnect Shopify and retry.");
    const defaultTopics = ["ORDERS_CREATE", "CHECKOUTS_CREATE", "ORDERS_FULFILLED"];
    const topicList = (options.topics && options.topics.length > 0 ? options.topics : defaultTopics)
      .map((t) => t.trim().toUpperCase())
      .filter((t) => ["ORDERS_CREATE", "CHECKOUTS_CREATE", "ORDERS_FULFILLED", "ORDERS_CANCELLED"].includes(t));

    const registered: Array<{ topic: string; id: string }> = [];
    const failed: Array<{ topic: string; reason: string }> = [];

    for (const topic of topicList) {
      try {
        const res = await shopifyGraphqlDirect<{
          webhookSubscriptionCreate: {
            webhookSubscription?: { id?: string } | null;
            userErrors?: Array<{ field?: string[]; message?: string }>;
          };
        }>(
          creds.shop,
          creds.accessToken,
          `mutation VozonRegisterWebhook($topic: WebhookSubscriptionTopic!, $callbackUrl: URL!) {
            webhookSubscriptionCreate(topic: $topic, webhookSubscription: { callbackUrl: $callbackUrl, format: JSON }) {
              webhookSubscription { id }
              userErrors { field message }
            }
          }`,
          { topic, callbackUrl },
        );
        const err = res.webhookSubscriptionCreate?.userErrors?.[0]?.message;
        const subId = res.webhookSubscriptionCreate?.webhookSubscription?.id;
        if (err) {
          failed.push({ topic, reason: err });
        } else {
          registered.push({ topic, id: String(subId || "created") });
        }
      } catch (err) {
        failed.push({ topic, reason: err instanceof Error ? err.message : "Could not register Shopify webhook." });
      }
    }

    return {
      provider: "shopify",
      storeName: creds.shop,
      registered,
      failed,
    };
  }

  if (target === "woocommerce") {
    const wooDoc = await ProviderIntegrationModel.findOne({ ownerId, provider: "woocommerce", status: "connected" }).select("+secretEncrypted");
    if (!wooDoc?.secretEncrypted) throw new HttpError(400, "WooCommerce store credentials unavailable. Reconnect WooCommerce and retry.");
    let creds: WooCredentials;
    try {
      creds = JSON.parse(decryptSecret(wooDoc.secretEncrypted)) as WooCredentials;
    } catch {
      throw new HttpError(400, "WooCommerce credentials could not be decrypted. Reconnect WooCommerce and retry.");
    }
    const origin = (await assertSafePublicUrl(creds.storeUrl, { requireHttps: true, fieldLabel: "WooCommerce store URL" })).origin;
    const wooTopics = options.topics && options.topics.length > 0
      ? options.topics
      : ["order.created", "order.updated"];
    const registered: Array<{ topic: string; id: string }> = [];
    const failed: Array<{ topic: string; reason: string }> = [];

    for (const topic of wooTopics.slice(0, 4)) {
      try {
        const created = await fetchStoreJson<{ id?: number }>(
          `${origin}/wp-json/wc/v3/webhooks`,
          {
            method: "POST",
            headers: {
              Authorization: `Basic ${Buffer.from(`${creds.consumerKey}:${creds.consumerSecret}`, "utf8").toString("base64")}`,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              name: `Vozon WhatsApp Flow (${topic})`,
              topic,
              delivery_url: callbackUrl,
              status: "active",
            }),
          },
        );
        registered.push({ topic, id: String(created.id || "created") });
      } catch (err) {
        failed.push({ topic, reason: err instanceof Error ? err.message : "Could not register WooCommerce webhook." });
      }
    }

    return {
      provider: "woocommerce",
      storeName: origin,
      registered,
      failed,
    };
  }

  throw new HttpError(400, "Auto-registration is supported for Shopify and WooCommerce stores. Copy the webhook URL directly for Custom Stores.");
}
