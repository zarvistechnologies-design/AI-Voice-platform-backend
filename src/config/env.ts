import dotenv from "dotenv";

dotenv.config();

function positiveIntegerEnv(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function nonNegativeIntegerEnv(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function boundedNumberEnv(name: string, fallback: number, minimum: number, maximum: number) {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback;
}

function choiceEnv<T extends string>(name: string, choices: readonly T[], fallback: T): T {
  const value = process.env[name]?.trim().toLowerCase() as T | undefined;
  return value && choices.includes(value) ? value : fallback;
}

const configuredKnowledgeEmbeddingProvider = process.env.KNOWLEDGE_EMBEDDING_PROVIDER?.trim().toLowerCase();
const knowledgeEmbeddingProvider = configuredKnowledgeEmbeddingProvider === "openai" || configuredKnowledgeEmbeddingProvider === "google"
  ? configuredKnowledgeEmbeddingProvider
  : (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY ? "google" : "openai");
const renderRuntime = process.env.RENDER === "true";
const nodeEnv = process.env.NODE_ENV ?? (renderRuntime ? "production" : "development");
const hostedRuntime = nodeEnv === "production" || renderRuntime;
const defaultBackendPublicUrl = process.env.RENDER_EXTERNAL_URL?.trim()
  || (hostedRuntime ? "https://www.vozon.ai" : `http://localhost:${process.env.PORT ?? 5000}`);
const defaultDigitalBotApiUrl = hostedRuntime
  ? "https://digital-api-46ss.onrender.com"
  : "http://localhost:4002";
const defaultDigitalBotWebhookBaseUrl = "https://mcp-server-61zc.onrender.com";

function isLoopbackUrl(value: string) {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  } catch {
    return false;
  }
}

const configuredBackendPublicUrl = process.env.BACKEND_PUBLIC_URL?.trim() || "";
const configuredDigitalBotApiUrl = process.env.DIGITALBOT_API_URL?.trim() || "";
const configuredDigitalBotWebhookBaseUrl = process.env.DIGITALBOT_WEBHOOK_BASE_URL?.trim() || "";
const backendPublicUrl = hostedRuntime && isLoopbackUrl(configuredBackendPublicUrl)
  ? defaultBackendPublicUrl
  : configuredBackendPublicUrl || defaultBackendPublicUrl;
// Claude must see the same public MCP URL in the 401 challenge, resource metadata,
// and dashboard. Render's internal hostname and the frontend hostname are not MCP endpoints.
const configuredMcpServerUrl = process.env.MCP_SERVER_URL?.trim() || "";
const defaultMcpServerUrl = hostedRuntime
  ? "https://api.vozon.ai/mcp"
  : `${backendPublicUrl.replace(/\/$/, "")}/mcp`;
function publicMcpServerUrl() {
  const value = configuredMcpServerUrl || defaultMcpServerUrl;
  if (hostedRuntime) {
    try {
      const url = new URL(value);
      if (["vozon.onrender.com", "www.vozon.ai", "vozon.ai"].includes(url.hostname.toLowerCase()) && url.pathname.replace(/\/$/, "") === "/mcp") {
        return "https://api.vozon.ai/mcp";
      }
    } catch {
      // getMcpServerUrl validates the configured URL when MCP routes initialize.
    }
  }
  return value.replace(/\/$/, "");
}
const digitalbotApiUrl = hostedRuntime && isLoopbackUrl(configuredDigitalBotApiUrl)
  ? defaultDigitalBotApiUrl
  : configuredDigitalBotApiUrl || defaultDigitalBotApiUrl;
const digitalbotWebhookBaseUrl = hostedRuntime && isLoopbackUrl(configuredDigitalBotWebhookBaseUrl)
  ? defaultDigitalBotWebhookBaseUrl
  : configuredDigitalBotWebhookBaseUrl || defaultDigitalBotWebhookBaseUrl;
const clientUrl = (process.env.CLIENT_URL ?? "http://localhost:3000").replace(/\/$/, "");
const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(",").map((origin) => origin.trim().replace(/\/$/, "")).filter(Boolean)
  ?? [clientUrl];

function hostnameFromUrl(value: string) {
  try {
    return new URL(value).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  } catch {
    return "";
  }
}

const platformHosts = Array.from(new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  hostnameFromUrl(clientUrl),
  ...allowedOrigins.map(hostnameFromUrl),
  ...(process.env.PLATFORM_HOSTS ?? "").split(",").map((hostname) => hostname.trim().toLowerCase().replace(/\.$/, "")),
].filter(Boolean)));

export const env = {
  port: Number(process.env.PORT ?? 5000),
  nodeEnv,
  redisUrl: process.env.REDIS_URL?.trim() ?? "",
  redisKeyPrefix: process.env.REDIS_KEY_PREFIX?.trim() || "ai-voice-platform",
  dashboardCacheTtlSeconds: Math.floor(
    boundedNumberEnv("DASHBOARD_CACHE_TTL_SECONDS", 10, 1, 15),
  ),
  redisCommandTimeoutMs: Math.floor(
    boundedNumberEnv("REDIS_COMMAND_TIMEOUT_MS", 250, 50, 2_000),
  ),
  redisFailureBackoffMs: Math.floor(
    boundedNumberEnv("REDIS_FAILURE_BACKOFF_MS", 5_000, 1_000, 60_000),
  ),
  clientUrl,
  backendPublicUrl: backendPublicUrl.replace(/\/$/, ""),
  mcpServerUrl: publicMcpServerUrl(),
  digitalbotApiUrl: digitalbotApiUrl.replace(/\/$/, ""),
  digitalbotWebhookBaseUrl: digitalbotWebhookBaseUrl.replace(/\/$/, ""),
  allowedOrigins,
  platformHosts,
  platformAdminEmails:
    process.env.PLATFORM_ADMIN_EMAILS?.split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean) ?? [],
  whiteLabelEnabled: process.env.WHITE_LABEL_ENABLED === "true",
  vercelApiToken: process.env.VERCEL_API_TOKEN?.trim() ?? "",
  vercelProjectId: process.env.VERCEL_PROJECT_ID?.trim() ?? "",
  vercelTeamId: process.env.VERCEL_TEAM_ID?.trim() ?? "",
  vercelCnameTarget: process.env.VERCEL_CNAME_TARGET?.trim().toLowerCase().replace(/\.$/, "") ?? "",
  cloudinaryCloudName: process.env.CLOUDINARY_CLOUD_NAME?.trim() ?? "",
  cloudinaryApiKey: process.env.CLOUDINARY_API_KEY?.trim() ?? "",
  cloudinaryApiSecret: process.env.CLOUDINARY_API_SECRET?.trim() ?? "",
  cloudinaryFolder: process.env.CLOUDINARY_FOLDER?.trim().replace(/^\/+|\/+$/g, "") || "vozon/white-label",
  mongodbUri:
    process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017/ai-voice-platform",
  dnsServers:
    process.env.DNS_SERVERS?.split(",")
      .map((server: string) => server.trim())
      .filter(Boolean) ?? [],
  jwtSecret: process.env.JWT_SECRET ?? "development-only-secret-change-me",
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "7d",
  authCookieName: process.env.AUTH_COOKIE_NAME ?? "ai_voice_session",
  authRefreshCookieName: process.env.AUTH_REFRESH_COOKIE_NAME ?? "ai_voice_refresh",
  livekitUrl: process.env.LIVEKIT_URL ?? "",
  livekitApiKey: process.env.LIVEKIT_API_KEY ?? "",
  livekitApiSecret: process.env.LIVEKIT_API_SECRET ?? "",
  livekitAgentName:
    process.env.LIVEKIT_AGENT_NAME ?? process.env.AGENT_NAME ?? "voice-platform-agent",
  livekitAgentIdleProcesses: nonNegativeIntegerEnv("LIVEKIT_AGENT_IDLE_PROCESSES", 2),
  livekitAgentInitializeTimeoutMs: positiveIntegerEnv("LIVEKIT_AGENT_INITIALIZE_TIMEOUT_MS", 60000),
  livekitAgentShutdownTimeoutMs: positiveIntegerEnv("LIVEKIT_AGENT_SHUTDOWN_TIMEOUT_MS", 60000),
  livekitSipInboundTrunkId: process.env.LIVEKIT_SIP_INBOUND_TRUNK_ID ?? "",
  livekitSipOutboundTrunkId: process.env.LIVEKIT_SIP_OUTBOUND_TRUNK_ID ?? "",
  exotelSipOutboundTrunkId: process.env.EXOTEL_SIP_OUTBOUND_TRUNK_ID ?? "",
  exotelSipTrunkSid: process.env.EXOTEL_SIP_TRUNK_SID?.trim() ?? "",
  twilioSipOutboundTrunkId: process.env.TWILIO_SIP_OUTBOUND_TRUNK_ID ?? "",
  twilioSipTrunkSid: process.env.TWILIO_SIP_TRUNK_SID?.trim() ?? "",
  twilioSipTerminationUri: process.env.TWILIO_SIP_TERMINATION_URI?.trim() ?? "",
  twilioSipAuthUsername: process.env.TWILIO_SIP_AUTH_USERNAME?.trim() ?? "",
  twilioSipAuthPassword: process.env.TWILIO_SIP_AUTH_PASSWORD?.trim() ?? "",
  plivoSipOutboundTrunkId: process.env.PLIVO_SIP_OUTBOUND_TRUNK_ID ?? "",
  plivoSipInboundTrunkId: process.env.PLIVO_SIP_INBOUND_TRUNK_ID ?? process.env.PLIVO_INBOUND_TRUNK_ID ?? "",
  plivoSipTerminationUri: process.env.PLIVO_SIP_TERMINATION_URI?.trim() ?? "",
  plivoSipAuthUsername: process.env.PLIVO_SIP_AUTH_USERNAME?.trim() ?? "",
  plivoSipAuthPassword: process.env.PLIVO_SIP_AUTH_PASSWORD?.trim() ?? "",
  livekitSipUri: process.env.LIVEKIT_SIP_URI ?? "",
  livekitRecordingPrefix:
    process.env.AWS_RECORDING_S3_PREFIX ??
    process.env.RECORDING_S3_PREFIX ??
    process.env.LIVEKIT_RECORDING_PREFIX ??
    "recordings",
  livekitRecordingPublicBaseUrl:
    process.env.AWS_RECORDING_S3_PUBLIC_BASE_URL ??
    process.env.RECORDING_S3_PUBLIC_BASE_URL ??
    process.env.LIVEKIT_RECORDING_PUBLIC_BASE_URL ??
    "",
  livekitRecordingS3Bucket:
    process.env.AWS_RECORDING_S3_BUCKET ??
    process.env.RECORDING_S3_BUCKET ??
    process.env.LIVEKIT_RECORDING_S3_BUCKET ??
    "",
  livekitRecordingS3Region:
    process.env.AWS_RECORDING_S3_REGION ??
    process.env.RECORDING_S3_REGION ??
    process.env.AWS_REGION ??
    process.env.LIVEKIT_RECORDING_S3_REGION ??
    "",
  livekitRecordingS3Endpoint:
    process.env.AWS_RECORDING_S3_ENDPOINT ??
    process.env.RECORDING_S3_ENDPOINT ??
    process.env.LIVEKIT_RECORDING_S3_ENDPOINT ??
    "",
  livekitRecordingS3AccessKey:
    process.env.AWS_RECORDING_S3_ACCESS_KEY_ID ??
    process.env.RECORDING_S3_ACCESS_KEY_ID ??
    process.env.AWS_ACCESS_KEY_ID ??
    process.env.LIVEKIT_RECORDING_S3_ACCESS_KEY ??
    "",
  livekitRecordingS3Secret:
    process.env.AWS_RECORDING_S3_SECRET_ACCESS_KEY ??
    process.env.RECORDING_S3_SECRET_ACCESS_KEY ??
    process.env.AWS_SECRET_ACCESS_KEY ??
    process.env.LIVEKIT_RECORDING_S3_SECRET ??
    "",
  livekitRecordingS3ForcePathStyle:
    process.env.AWS_RECORDING_S3_FORCE_PATH_STYLE === "true" ||
    process.env.RECORDING_S3_FORCE_PATH_STYLE === "true" ||
    process.env.LIVEKIT_RECORDING_S3_FORCE_PATH_STYLE === "true",
  recordingUrlSigningSecret:
    process.env.RECORDING_URL_SIGNING_SECRET?.trim() ||
    process.env.JWT_SECRET ||
    "development-only-secret-change-me",
  recordingUrlTtlSeconds: Math.floor(
    boundedNumberEnv("RECORDING_URL_TTL_SECONDS", 60 * 24 * 60 * 60, 60, 365 * 24 * 60 * 60),
  ),
  webRecordingStorageDir: process.env.WEB_RECORDING_STORAGE_DIR ?? "recordings",
  vobizBaseUrl: process.env.VOBIZ_BASE_URL ?? "https://api.vobiz.ai/api",
  vobizInboundTrunkId: process.env.VOBIZ_INBOUND_TRUNK_ID ?? "",
  vobizInboundTrunkName: process.env.VOBIZ_INBOUND_TRUNK_NAME?.trim() || "Vozon Inbound",
  vobizOutboundTrunkName: process.env.VOBIZ_OUTBOUND_TRUNK_NAME?.trim() || "Vozon Outbound",
  vobizMasterAuthId: process.env.VOBIZ_MASTER_AUTH_ID?.trim() ?? "",
  vobizMasterAuthToken: process.env.VOBIZ_MASTER_AUTH_TOKEN?.trim() ?? "",
  vobizMasterSipUsername: process.env.VOBIZ_MASTER_SIP_USERNAME?.trim() ?? "",
  vobizMasterSipPassword: process.env.VOBIZ_MASTER_SIP_PASSWORD ?? "",
  vobizMasterSipCredentialId: process.env.VOBIZ_MASTER_SIP_CREDENTIAL_ID?.trim() ?? "",
  vobizDefaultNumberPriceInr: boundedNumberEnv("VOBIZ_DEFAULT_NUMBER_PRICE_INR", 0, 0, 1_000_000),
  exotelResolverPath: process.env.EXOTEL_RESOLVER_PATH?.trim() || "/api/exotel/voicebot",
  exotelStreamPath: process.env.EXOTEL_STREAM_PATH?.trim() || "/api/exotel/voicebot/stream",
  exotelPublicBaseUrl: process.env.EXOTEL_PUBLIC_BASE_URL?.trim().replace(/\/$/, "") || "",
  exotelStreamSecret: process.env.EXOTEL_STREAM_SECRET?.trim() || "",
  exotelStreamUsername: process.env.EXOTEL_STREAM_USERNAME?.trim() || "",
  exotelStreamPassword: process.env.EXOTEL_STREAM_PASSWORD ?? "",
  exotelStreamConfigured: Boolean(
    process.env.EXOTEL_STREAM_SECRET?.trim()
      || (process.env.EXOTEL_STREAM_USERNAME?.trim() && process.env.EXOTEL_STREAM_PASSWORD),
  ),
  exotelStreamMaxConnections: Math.floor(
    boundedNumberEnv("EXOTEL_STREAM_MAX_CONNECTIONS", 100, 1, 1_000),
  ),
  telephonyProviderTimeoutMs: Math.floor(
    boundedNumberEnv("TELEPHONY_PROVIDER_TIMEOUT_MS", 12_000, 3_000, 30_000),
  ),
  callFinalizationSettleMs: Math.floor(
    boundedNumberEnv("CALL_FINALIZATION_SETTLE_MS", 10_000, 1_000, 60_000),
  ),
  callRecordingFinalizationWaitMs: Math.floor(
    boundedNumberEnv("CALL_RECORDING_FINALIZATION_WAIT_MS", 10 * 60_000, 30_000, 60 * 60_000),
  ),
  callRuntimeFinalizationWaitMs: Math.floor(
    boundedNumberEnv("CALL_RUNTIME_FINALIZATION_WAIT_MS", 60_000, 10_000, 10 * 60_000),
  ),
  callFinalizationConcurrency: Math.floor(
    boundedNumberEnv("CALL_FINALIZATION_CONCURRENCY", 4, 1, 10),
  ),
  integrationEncryptionKey:
    process.env.INTEGRATION_ENCRYPTION_KEY ?? process.env.JWT_SECRET ?? "development-only-secret-change-me",
  openaiApiKey: process.env.OPENAI_API_KEY ?? "",
  openaiBaseUrl: (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, ""),
  openaiVoiceUseResponses: process.env.OPENAI_VOICE_USE_RESPONSES !== "false",
  openaiVoiceReasoningEffort: choiceEnv(
    "OPENAI_VOICE_REASONING_EFFORT",
    ["auto", "none", "minimal", "low", "medium", "high"] as const,
    "auto",
  ),
  // `auto` leaves OpenAI's normal tier selection untouched. Faster paid tiers
  // stay explicitly opt-in because they can materially change API cost.
  openaiVoiceServiceTier: choiceEnv(
    "OPENAI_VOICE_SERVICE_TIER",
    ["auto", "default", "priority", "fast", "flex"] as const,
    "auto",
  ),
  inceptionApiKey: process.env.INCEPTION_API_KEY?.trim() ?? "",
  inceptionBaseUrl: (process.env.INCEPTION_BASE_URL?.trim() || "https://api.inceptionlabs.ai/v1").replace(/\/$/, ""),
  // Low is supported by both Mercury 2.5 and the enterprise Mercury Voice
  // model, and keeps spoken turns responsive while retaining tool reasoning.
  inceptionVoiceReasoningEffort: choiceEnv(
    "INCEPTION_VOICE_REASONING_EFFORT",
    ["instant", "low", "medium", "high"] as const,
    "low",
  ),
  knowledgeEmbeddingProvider,
  knowledgeEmbeddingModel: process.env.KNOWLEDGE_EMBEDDING_MODEL ?? (knowledgeEmbeddingProvider === "google" ? "gemini-embedding-001" : "text-embedding-3-small"),
  knowledgeEmbeddingDimensions: positiveIntegerEnv("KNOWLEDGE_EMBEDDING_DIMENSIONS", 1536),
  knowledgeEmbeddingBatchSize: positiveIntegerEnv("KNOWLEDGE_EMBEDDING_BATCH_SIZE", 64),
  knowledgeEmbeddingTimeoutMs: positiveIntegerEnv("KNOWLEDGE_EMBEDDING_TIMEOUT_MS", 30000),
  // Give live price questions time for a query embedding and hybrid retrieval,
  // while keeping the total wait bounded for voice turns.
  voiceKnowledgeEmbeddingTimeoutMs: Math.floor(
    boundedNumberEnv("VOICE_KNOWLEDGE_EMBEDDING_TIMEOUT_MS", 900, 100, 1_000),
  ),
  voiceKnowledgeMaxWaitMs: Math.floor(
    boundedNumberEnv("VOICE_KNOWLEDGE_MAX_WAIT_MS", 1_500, 200, 3_000),
  ),
  knowledgeVectorIndex: process.env.KNOWLEDGE_VECTOR_INDEX ?? "knowledge_chunks_vector",
  knowledgeTopK: positiveIntegerEnv("KNOWLEDGE_TOP_K", 5),
  knowledgeMinimumScore: boundedNumberEnv("KNOWLEDGE_MINIMUM_SCORE", 0.28, 0, 1),
  knowledgeMaxContextCharacters: positiveIntegerEnv("KNOWLEDGE_MAX_CONTEXT_CHARACTERS", 9000),
  voiceKnowledgeMaxContextCharacters: Math.floor(
    boundedNumberEnv("VOICE_KNOWLEDGE_MAX_CONTEXT_CHARACTERS", 4_500, 1_000, 9_000),
  ),
  voiceKnowledgeFallbackMaxChunks: Math.floor(
    boundedNumberEnv("VOICE_KNOWLEDGE_FALLBACK_MAX_CHUNKS", 2_000, 50, 5_000),
  ),
  googleApiKey: process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY ?? "",
  leadAnalyzerModel: process.env.LEAD_ANALYZER_MODEL?.trim() || "gemini-2.5-flash-lite",
  // Priority is a paid Gemini inference tier, so normal traffic remains the
  // default unless the deployment explicitly opts in.
  geminiVoiceServiceTier: choiceEnv(
    "GEMINI_VOICE_SERVICE_TIER",
    ["auto", "standard", "priority"] as const,
    "auto",
  ),
  // Cache large, repeated per-call instructions and tool schemas explicitly.
  // Cache creation happens during the greeting and safely falls back to the
  // normal streaming request if the selected model/account does not support it.
  geminiVoiceContextCacheEnabled:
    process.env.GEMINI_VOICE_CONTEXT_CACHE_ENABLED !== "false",
  geminiVoiceContextCacheMinCharacters: Math.floor(
    boundedNumberEnv("GEMINI_VOICE_CONTEXT_CACHE_MIN_CHARACTERS", 8_000, 4_000, 100_000),
  ),
  geminiVoiceContextCacheTtlSeconds: Math.floor(
    boundedNumberEnv("GEMINI_VOICE_CONTEXT_CACHE_TTL_SECONDS", 900, 60, 3_600),
  ),
  geminiVoiceContextCacheTimeoutMs: Math.floor(
    boundedNumberEnv("GEMINI_VOICE_CONTEXT_CACHE_TIMEOUT_MS", 5_000, 1_000, 15_000),
  ),
  googleClientId: process.env.GOOGLE_CLIENT_ID ?? "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
  googleOAuthRedirectUri: process.env.GOOGLE_OAUTH_REDIRECT_URI
    ?? `http://localhost:${process.env.PORT ?? 5000}/api/integrations/google/callback`,
  zohoClientId: process.env.ZOHO_CLIENT_ID ?? "",
  zohoClientSecret: process.env.ZOHO_CLIENT_SECRET ?? "",
  zohoOAuthRedirectUri: process.env.ZOHO_OAUTH_REDIRECT_URI
    ?? `http://localhost:${process.env.PORT ?? 5000}/api/integrations/zoho/callback`,
  salesforceClientId: process.env.SALESFORCE_CLIENT_ID ?? "",
  salesforceClientSecret: process.env.SALESFORCE_CLIENT_SECRET ?? "",
  salesforceOAuthRedirectUri: process.env.SALESFORCE_OAUTH_REDIRECT_URI
    ?? `http://localhost:${process.env.PORT ?? 5000}/api/integrations/salesforce/callback`,
  razorpayOAuthClientId: process.env.RAZORPAY_OAUTH_CLIENT_ID ?? "",
  razorpayOAuthClientSecret: process.env.RAZORPAY_OAUTH_CLIENT_SECRET ?? "",
  razorpayOAuthTestClientId: process.env.RAZORPAY_OAUTH_TEST_CLIENT_ID ?? "",
  razorpayOAuthTestClientSecret: process.env.RAZORPAY_OAUTH_TEST_CLIENT_SECRET ?? "",
  razorpayOAuthRedirectUri: process.env.RAZORPAY_OAUTH_REDIRECT_URI
    ?? `http://localhost:${process.env.PORT ?? 5000}/api/integrations/razorpay_oauth/callback`,
  shopifyClientId: process.env.SHOPIFY_CLIENT_ID ?? "",
  shopifyClientSecret: process.env.SHOPIFY_CLIENT_SECRET ?? "",
  shopifyOAuthRedirectUri: process.env.SHOPIFY_OAUTH_REDIRECT_URI
    ?? `http://localhost:${process.env.PORT ?? 5000}/api/integrations/shopify/callback`,
  shopifyApiVersion: process.env.SHOPIFY_API_VERSION?.trim() || "2026-07",
  sarvamApiKey: process.env.SARVAM_API_KEY ?? "",
  sarvamRealtimeSttEnabled: process.env.SARVAM_REALTIME_STT_ENABLED !== "false",
  sarvamRealtimeSttConnectTimeoutMs: Math.floor(
    boundedNumberEnv("SARVAM_REALTIME_STT_CONNECT_TIMEOUT_MS", 1_500, 500, 10_000),
  ),
  sarvamTtsMinBufferSize: Math.floor(
    boundedNumberEnv("SARVAM_TTS_MIN_BUFFER_SIZE", 30, 30, 200),
  ),
  sarvamTtsMaxChunkLength: Math.floor(
    boundedNumberEnv("SARVAM_TTS_MAX_CHUNK_LENGTH", 120, 50, 500),
  ),
  elevenLabsApiKey: process.env.ELEVENLABS_API_KEY ?? process.env.ELEVEN_API_KEY ?? "",
  deepgramApiKey: process.env.DEEPGRAM_API_KEY ?? "",
  azureSpeechKey: process.env.AZURE_SPEECH_KEY?.trim() ?? process.env.AZURE_SPEECH_API_KEY?.trim() ?? "",
  azureSpeechRegion: process.env.AZURE_SPEECH_REGION?.trim() || "eastus",
  azureOpenAiApiKey: process.env.AZURE_OPENAI_API_KEY?.trim() ?? process.env.AZURE_OPENAI_KEY?.trim() ?? "",
  azureOpenAiEndpoint: process.env.AZURE_OPENAI_ENDPOINT?.trim() ?? "",
  azureOpenAiDeployment: process.env.AZURE_OPENAI_DEPLOYMENT?.trim() ?? "",
  azureOpenAiApiVersion: process.env.AZURE_OPENAI_API_VERSION?.trim() || "2024-10-21",
  cartesiaApiKey: process.env.CARTESIA_API_KEY ?? "",
  cartesiaUsdPerMillionCredits: boundedNumberEnv(
    "CARTESIA_USD_PER_MILLION_CREDITS",
    50,
    0.01,
    10_000,
  ),
  murfApiKey: process.env.MURF_API_KEY?.trim() ?? process.env.MURF_AI_API_KEY?.trim() ?? "",
  murfApiRegion: process.env.MURF_API_REGION?.trim() || "global",
  razorpayKeyId: process.env.RAZORPAY_KEY_ID ?? "",
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET ?? "",
  razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? "",
  razorpayEnterpriseMonthlyUsd: boundedNumberEnv("RAZORPAY_ENTERPRISE_MONTHLY_USD", 500, 1, 10_000),
  resendApiKey: process.env.RESEND_API_KEY ?? "",
  emailUser: process.env.EMAIL_USER?.trim() ?? "",
  emailPass: process.env.EMAIL_PASS?.trim() ?? "",
  emailFrom: process.env.EMAIL_FROM?.trim() || "AI Voice Platform <noreply@example.com>",
  supportInbox: process.env.SUPPORT_INBOX?.trim() || "hello@vozon.ai",
  invoiceBusinessName: process.env.INVOICE_BUSINESS_NAME?.trim() || "Zarvis Technologies Pvt. Ltd.",
  invoiceBusinessAddress: process.env.INVOICE_BUSINESS_ADDRESS?.trim()
    || "No 250, Padmamba Nilaya, 7th C Main Road, 3rd Stage, 4th Block, Basaveshwara Nagar, Bengaluru, Karnataka - 560079",
  invoicePhone: process.env.INVOICE_PHONE?.trim() || "+91 78925 18414",
  invoiceGstin: process.env.INVOICE_GSTIN?.trim().toUpperCase() || "29AABCZ0830H1ZC",
  invoiceSac: process.env.INVOICE_SAC?.trim() || "998315",
  // Keep invoice branding independent from CLIENT_URL. In local development the
  // client may use an untrusted HTTPS certificate, which makes the image fail
  // inside the printable invoice document.
  invoiceLogoUrl: process.env.INVOICE_LOGO_URL?.trim() || "https://www.vozon.ai/images/logo_2.svg",
  invoiceAccountName: process.env.INVOICE_ACCOUNT_NAME?.trim() || "Zarvis Technologies Pvt. Ltd.",
  invoiceAccountNumber: process.env.INVOICE_ACCOUNT_NUMBER?.trim() || "001102000011580",
  invoiceBankName: process.env.INVOICE_BANK_NAME?.trim() || "Indian Overseas Bank",
  invoiceIfsc: process.env.INVOICE_IFSC?.trim().toUpperCase() || "IOBA0000011",
  invoiceMicr: process.env.INVOICE_MICR?.trim() || "560020003",
  invoiceBankBranch: process.env.INVOICE_BANK_BRANCH?.trim() || "Gandhi Nagar, Bengaluru - 560009",
  contactEmail: process.env.CONTACT_EMAIL?.trim() || "hello@vozon.ai",
  requireEmailVerification:
    process.env.REQUIRE_EMAIL_VERIFICATION === "true" || process.env.NODE_ENV === "production",
  enablePostCallAiAnalysis: process.env.ENABLE_POST_CALL_AI_ANALYSIS === "true",
  costRates: {
    telephonyPerMinute: Number(process.env.COST_TELEPHONY_PER_MINUTE ?? 0),
    inrPerUsd: Number(process.env.COST_INR_PER_USD ?? 96.5),
    platformFeeInrPerMinute: Number(process.env.PLATFORM_FEE_INR_PER_MINUTE ?? 1.5),
  },
  billing: {
    initialCredits: Number(process.env.INITIAL_CREDITS ?? 1),
    minimumCallStartCredits: Number(process.env.MINIMUM_CALL_START_CREDITS ?? 0.05),
    markupMultiplier: Number(process.env.BILLING_MARKUP_MULTIPLIER ?? 1),
  },
  metaAppId: process.env.META_APP_ID?.trim() || "",
  metaAppSecret: process.env.META_APP_SECRET?.trim() || "",
  whatsappWebhookVerifyToken: process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN?.trim() || "vozon_whatsapp_verify_token_2026",
  whatsappApiVersion: process.env.WHATSAPP_API_VERSION?.trim() || "v22.0",
};

export function validateEnvironment() {
  if (env.nodeEnv !== "production") return;
  const missing = [
    ["MONGODB_URI", env.mongodbUri],
    ["JWT_SECRET", env.jwtSecret],
    ["CLIENT_URL", env.clientUrl],
    ["INTEGRATION_ENCRYPTION_KEY", env.integrationEncryptionKey],
    ["RAZORPAY_KEY_ID", env.razorpayKeyId],
    ["RAZORPAY_KEY_SECRET", env.razorpayKeySecret],
    ["RAZORPAY_WEBHOOK_SECRET", env.razorpayWebhookSecret],
  ].filter(([, value]) => !value || value.includes("development-only"));
  if (missing.length) throw new Error(`Missing production environment values: ${missing.map(([name]) => name).join(", ")}`);
  const productionOrigins = [
    ["CLIENT_URL", env.clientUrl],
    ["BACKEND_PUBLIC_URL", env.backendPublicUrl],
    ...env.allowedOrigins.map((origin, index) => [`ALLOWED_ORIGINS[${index}]`, origin]),
  ] as Array<[string, string]>;
  const invalidOrigins = productionOrigins.flatMap(([name, value]) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:"
        && !url.username
        && !url.password
        && url.pathname === "/"
        && !url.search
        && !url.hash
        ? []
        : [name];
    } catch {
      return [name];
    }
  });
  if (invalidOrigins.length) {
    throw new Error(`Production origins must be credential-free HTTPS origins: ${invalidOrigins.join(", ")}`);
  }
  if (env.jwtSecret.length < 32 || env.integrationEncryptionKey.length < 32) {
    throw new Error("JWT_SECRET and INTEGRATION_ENCRYPTION_KEY must each contain at least 32 characters in production.");
  }
  if (env.jwtSecret === env.integrationEncryptionKey) {
    throw new Error("JWT_SECRET and INTEGRATION_ENCRYPTION_KEY must be different production secrets.");
  }
  if (env.metaAppId && (!env.metaAppSecret || env.metaAppSecret.length < 16
    || !env.whatsappWebhookVerifyToken || env.whatsappWebhookVerifyToken === "vozon_whatsapp_verify_token_2026")) {
    throw new Error("WhatsApp production setup requires META_APP_SECRET and a custom WHATSAPP_WEBHOOK_VERIFY_TOKEN.");
  }
  if (env.whiteLabelEnabled) {
    const whiteLabelMissing = [
      ["VERCEL_API_TOKEN", env.vercelApiToken],
      ["VERCEL_PROJECT_ID", env.vercelProjectId],
      ["VERCEL_CNAME_TARGET", env.vercelCnameTarget],
      ["CLOUDINARY_CLOUD_NAME", env.cloudinaryCloudName],
      ["CLOUDINARY_API_KEY", env.cloudinaryApiKey],
      ["CLOUDINARY_API_SECRET", env.cloudinaryApiSecret],
      ["PLATFORM_ADMIN_EMAILS", env.platformAdminEmails.join(",")],
      ["RESEND_API_KEY", env.resendApiKey],
      ["EMAIL_FROM", env.emailUser && env.emailPass ? env.emailUser : (env.emailFrom.includes("noreply@example.com") ? "" : env.emailFrom)],
    ].filter(([, value]) => !value);
    if (whiteLabelMissing.length) {
      throw new Error(
        `Missing production white-label values: ${whiteLabelMissing.map(([name]) => name).join(", ")}`,
      );
    }
    const cname = env.vercelCnameTarget;
    const cnameLabels = cname.split(".");
    if (
      cname.length > 253
      || cnameLabels.length < 2
      || cnameLabels.some((label) => !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
      || env.platformHosts.includes(cname)
    ) {
      throw new Error("VERCEL_CNAME_TARGET must be the valid project-specific CNAME target shown by Vercel.");
    }
  }
}


