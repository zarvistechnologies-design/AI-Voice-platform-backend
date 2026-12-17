import { Schema, model, type HydratedDocument, type InferSchemaType } from "mongoose";

export const providerModels = [
  "openai-realtime",
  "gemini-live",
  "gemini-realtime",
  "sarvam-gemini",
] as const;

export const voiceAgentLimits = {
  prompt: 60000,
  firstMessage: 2000,
} as const;

const toolParameterSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    type: {
      type: String,
      enum: ["string", "number", "boolean", "object"],
      default: "string",
    },
    description: { type: String, trim: true, maxlength: 500, default: "" },
    required: { type: Boolean, default: false },
  },
  { _id: true },
);

const extractionFieldSchema = new Schema(
  {
    key: { type: String, required: true, trim: true, maxlength: 80 },
    label: { type: String, required: true, trim: true, maxlength: 120 },
    type: {
      type: String,
      enum: ["string", "number", "boolean", "date", "enum"],
      default: "string",
    },
    description: { type: String, trim: true, maxlength: 500, default: "" },
    required: { type: Boolean, default: false },
    options: { type: [String], default: [] },
  },
  { _id: true },
);

const voiceAgentSchema = new Schema(
  {
    ownerId: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    team: { type: String, required: true, trim: true, maxlength: 120 },
    status: {
      type: String,
      enum: ["Live", "Draft", "Paused"],
      default: "Draft",
    },
    phone: { type: String, trim: true, default: "" },
    language: { type: String, trim: true, default: "English" },
    multilingualEnabled: { type: Boolean, default: false },
    languageSwitchingEnabled: { type: Boolean, default: false },
    supportedLanguages: { type: [String], default: ["English"] },
    voice: { type: String, trim: true, default: "Puck" },
    pipelineMode: {
      type: String,
      enum: ["realtime", "pipeline"],
      default: "realtime",
    },
    realtimeProvider: {
      type: String,
      enum: ["openai", "gemini"],
      default: "gemini",
    },
    realtimeModel: { type: String, trim: true, default: "gemini-3.1-flash-live-preview" },
    llmProvider: {
      type: String,
      enum: ["openai", "gemini", "sarvam", "inception", "azure"],
      default: "openai",
    },
    llmModel: { type: String, trim: true, default: "gpt-4.1-mini" },
    sttProvider: {
      type: String,
      enum: ["openai", "sarvam", "elevenlabs", "deepgram", "cartesia", "azure", "murf"],
      default: "openai",
    },
    sttModel: { type: String, trim: true, default: "gpt-4o-mini-transcribe" },
    ttsProvider: {
      type: String,
      enum: ["openai", "gemini", "sarvam", "elevenlabs", "cartesia", "deepgram", "azure", "murf"],
      default: "openai",
    },
    ttsModel: { type: String, trim: true, default: "gpt-4o-mini-tts" },
    temperature: { type: Number, min: 0, max: 2, default: 0.35 },
    maxConcurrentCalls: { type: Number, min: 1, max: 100, default: 5 },
    voiceSpeed: { type: Number, min: 0.5, max: 2, default: 1 },
    voicePitch: { type: Number, min: -10, max: 10, default: 0 },
    interruptionSensitivity: { type: String, enum: ["low", "medium", "high"], default: "medium" },
    backgroundNoise: { type: String, enum: ["none", "office", "cafe", "street"], default: "none" },
    callbackEmail: { type: String, trim: true, default: "", maxlength: 160 },
    businessHoursEnabled: { type: Boolean, default: false },
    businessHours: {
      timezone: { type: String, trim: true, default: "UTC" },
      schedule: {
        type: [
          new Schema(
            {
              day: { type: String, enum: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], required: true },
              enabled: { type: Boolean, default: true },
              start: { type: String, default: "09:00" },
              end: { type: String, default: "17:00" },
            },
            { _id: false },
          ),
        ],
        default: [],
      },
    },
    providerModel: {
      type: String,
      enum: providerModels,
      default: "openai-realtime",
    },
    prompt: { type: String, required: true, maxlength: voiceAgentLimits.prompt },
    firstMessage: { type: String, required: true, maxlength: voiceAgentLimits.firstMessage },
    guidedSetup: {
      templateId: { type: String, trim: true, default: "" },
      integrationMode: { type: String, enum: ["requests", "native", "collect", "external", "digitalbot", "google_workspace", ""], default: "" },
      answers: { type: Schema.Types.Mixed, default: {} },
    },
    nativeAppointments: {
      enabled: { type: Boolean, default: false },
      timezone: { type: String, trim: true, default: "Asia/Kolkata", maxlength: 100 },
      durationMinutes: { type: Number, min: 5, max: 240, default: 30 },
      providers: { type: [String], default: [] },
      weekdays: { type: [Number], default: [1, 2, 3, 4, 5, 6] },
      startTime: { type: String, default: "09:00" },
      endTime: { type: String, default: "17:00" },
    },
    autoFollowUp: {
      enabled: { type: Boolean, default: false },
      triggerOn: {
        type: String,
        enum: ["confirmed_booking", "hot_or_booking"],
        default: "confirmed_booking",
      },
      scheduleMode: {
        type: String,
        enum: ["booking_day_time", "minutes_before", "days_after"],
        default: "booking_day_time",
      },
      reminderTime: { type: String, trim: true, default: "08:00", maxlength: 10 },
      offsetValue: { type: Number, min: 0, max: 43200, default: 60 },
      timezone: { type: String, trim: true, default: "Asia/Kolkata", maxlength: 100 },
      targetAgentId: { type: String, trim: true, default: "", maxlength: 80 },
      goalPrompt: { type: String, trim: true, maxlength: 1000, default: "" },
      maxRetries: { type: Number, min: 0, max: 3, default: 1 },
      retryDelayMinutes: { type: Number, min: 5, max: 180, default: 20 },
    },
    firstMessageMode: {
      type: String,
      enum: ["assistant-speaks-first", "user-speaks-first", "model-generated"],
      default: "assistant-speaks-first",
    },
    behavior: {
      interruptions: { type: Boolean, default: true },
      userStartsFirst: { type: Boolean, default: false },
      autoFillResponses: { type: Boolean, default: true },
      agentCanTerminate: { type: Boolean, default: true },
      voicemailHandling: { type: Boolean, default: true },
      voicemailAction: {
        type: String,
        enum: ["leave-message", "hangup"],
        default: "hangup",
      },
      dtmfDial: { type: Boolean, default: false },
      dtmfSequence: { type: String, trim: true, maxlength: 80, default: "" },
      endpointingMode: {
        type: String,
        enum: ["fast", "balanced", "patient"],
        default: "fast",
      },
      responseDelayMs: { type: Number, min: 0, max: 5000, default: 0 },
      maxCallDurationSeconds: { type: Number, min: 30, max: 7200, default: 1200 },
      maxIdleSeconds: { type: Number, min: 5, max: 600, default: 60 },
      transferPhone: { type: String, trim: true, default: "" },
      transferMessage: {
        type: String,
        trim: true,
        maxlength: 2000,
        default: "Please hold while I transfer your call.",
      },
      timezone: { type: String, trim: true, default: "UTC" },
      voicemailMessage: {
        type: String,
        trim: true,
        maxlength: 2000,
        default: "Sorry we missed you. Please leave a message after the tone.",
      },
    },
    callSettings: {
      recordingEnabled: { type: Boolean, default: false },
      doNotCallDetection: { type: Boolean, default: true },
      sessionContinuation: { type: Boolean, default: true },
      memoryEnabled: { type: Boolean, default: true },
    },
    tools: {
      type: [
        new Schema(
          {
            name: { type: String, required: true, trim: true, maxlength: 80 },
            description: { type: String, trim: true, maxlength: 500, default: "" },
            method: {
              type: String,
              enum: ["GET", "POST", "PUT", "PATCH", "DELETE"],
              default: "POST",
            },
            url: { type: String, required: true, trim: true, maxlength: 2000 },
            headers: { type: Schema.Types.Mixed, default: {} },
            timeoutSeconds: { type: Number, min: 1, max: 30, default: 8 },
            enabled: { type: Boolean, default: true },
            parameters: { type: [toolParameterSchema], default: [] },
            runAfterCall: { type: Boolean, default: false },
            triggerOnCallerIntent: { type: String, enum: ["", "whatsapp_details"], default: "" },
            executeAfterMessage: { type: Boolean, default: false },
            excludeSessionId: { type: Boolean, default: true },
            messages: { type: [String], default: [] },
            managedBy: { type: String, trim: true, maxlength: 80, default: "" },
          },
          { _id: true },
        ),
      ],
      default: [],
    },
    knowledgeDocuments: {
      type: [
        new Schema(
          {
            name: { type: String, required: true, trim: true, maxlength: 160 },
            content: { type: String, required: true, maxlength: 100000 },
            status: { type: String, enum: ["ready", "disabled"], default: "ready" },
          },
          { _id: true, timestamps: true },
        ),
      ],
      default: [],
    },
    knowledgeSourceCount: { type: Number, min: 0, default: 0 },
    dynamicVariables: { type: [String], default: ["FromPhone", "ToPhone"] },
    prefetchWebhook: { type: String, trim: true, default: "", maxlength: 2000 },
    endOfCallWebhook: { type: String, trim: true, default: "", maxlength: 2000 },
    googleCalendar: {
      enabled: { type: Boolean, default: false },
      calendarId: { type: String, trim: true, default: "", maxlength: 500 },
      calendarName: { type: String, trim: true, default: "", maxlength: 200 },
      timezone: { type: String, trim: true, default: "Asia/Kolkata", maxlength: 100 },
      appointmentDurationMinutes: { type: Number, min: 5, max: 480, default: 30 },
    },
    googleSheets: {
      enabled: { type: Boolean, default: false },
      spreadsheetId: { type: String, trim: true, default: "", maxlength: 500 },
      spreadsheetName: { type: String, trim: true, default: "", maxlength: 200 },
      sheetName: { type: String, trim: true, default: "Sheet1", maxlength: 200 },
    },
    integrationReadProviders: { type: [String], default: [] },
    analysisPlan: {
      enabled: { type: Boolean, default: true },
      fields: {
        type: [extractionFieldSchema],
        default: [
          { key: "outcome", label: "Outcome", type: "enum", options: ["qualified", "follow_up", "resolved", "missed", "not_interested"] },
          { key: "caller_name", label: "Caller name", type: "string" },
          { key: "intent", label: "Intent", type: "string" },
          { key: "priority", label: "Priority", type: "enum", options: ["low", "medium", "high", "urgent"] },
          { key: "next_step", label: "Next step", type: "string" },
        ],
      },
    },
    leadAnalyzer: {
      enabled: { type: Boolean, default: true },
      systemPrompt: { type: String, trim: true, maxlength: 8000, default: "" },
    },
    widget: {
      enabled: { type: Boolean, default: false },
      publicKey: { type: String, trim: true, default: "" },
      allowedDomains: { type: [String], default: [] },
      theme: { type: String, enum: ["light", "dark", "auto"], default: "auto" },
      position: {
        type: String,
        enum: ["bottom-right", "bottom-left", "inline"],
        default: "bottom-right",
      },
      buttonText: { type: String, trim: true, maxlength: 60, default: "Talk to us" },
      accentColor: { type: String, trim: true, default: "#1438f5" },
    },
    version: { type: Number, min: 1, default: 1 },
    latencyMetrics: {
      latestMs: { type: Number, min: 0 },
      averageMs: { type: Number, min: 0 },
      sampleCount: { type: Number, min: 0, default: 0 },
      recentSamplesMs: { type: [Number], default: [], select: false },
      minMs: { type: Number, min: 0 },
      p50Ms: { type: Number, min: 0 },
      p90Ms: { type: Number, min: 0 },
      p95Ms: { type: Number, min: 0 },
      p99Ms: { type: Number, min: 0 },
      maxMs: { type: Number, min: 0 },
      lastMeasuredAt: { type: Date },
    },
  },
  // Reject overlapping saves from separate browser tabs or API replicas
  // instead of allowing the slower request to overwrite the newer agent.
  { timestamps: true, optimisticConcurrency: true },
);

voiceAgentSchema.index({ ownerId: 1, status: 1 });
voiceAgentSchema.index({ ownerId: 1, createdAt: 1 });
voiceAgentSchema.index({ ownerId: 1, createdAt: -1 });

export type VoiceAgent = InferSchemaType<typeof voiceAgentSchema>;
export type VoiceAgentDocument = HydratedDocument<VoiceAgent>;

export const VoiceAgentModel = model<VoiceAgent>("VoiceAgent", voiceAgentSchema);
