import { app } from "./app.js";
import { connectDatabase } from "./config/database.js";
import { env, validateEnvironment } from "./config/env.js";
import mongoose from "mongoose";
import { processWebhookRetries } from "./services/outboundWebhookService.js";
import { processCampaignQueue } from "./services/campaignService.js";
import { processPendingCallFinalizations } from "./services/callRecordService.js";
import { recoverDeferredTerminalCallFinalizations } from "./services/callFinalizationRecoveryService.js";
import { closeDashboardCache } from "./services/dashboardCacheService.js";
import { warmConfiguredModelCatalog } from "./services/modelCatalog.js";
import { processIntegrationRetries } from "./services/integrationService.js";
import { attachExotelVoicebotServer } from "./services/exotelVoicebotService.js";
import { processDueWhiteLabelDomains, processDueWhiteLabelSubscriptions } from "./services/whiteLabelService.js";
import { processWhiteLabelPartnerBilling } from "./services/whiteLabelPartnerBillingService.js";
import { processWhiteLabelCustomerBilling } from "./services/whiteLabelCustomerBillingService.js";
import { processInactivityNudges } from "./services/emailAutomationService.js";
import { processScheduledCallbacks } from "./services/scheduledCallbackService.js";
import { processAutomationRuns } from "./services/automationRuntimeService.js";
import { processAutomationTriggers } from "./services/automationTriggerService.js";
import { processScheduledWhatsAppCampaigns, processWhatsAppCaseSlaEscalations } from "./services/whatsappProductionService.js";
import { processDueWhatsAppFlowDelays, processDueWhatsAppInactivityFollowUps } from "./services/whatsappWebhookService.js";
import { processPhoneNumberRenewalsAndReleases } from "./services/phoneNumberLifecycleService.js";
import { processDueBookingFollowUps } from "./services/followUpSchedulerService.js";

async function bootstrap() {
  validateEnvironment();
  await connectDatabase();

  const server = app.listen(env.port, () => {
    console.log(`Backend running on http://localhost:${env.port}`);
  });
  const exotelVoicebot = attachExotelVoicebotServer(server);
  // Warm read-only provider metadata without delaying readiness. The provider
  // helpers have bounded timeouts and fail open to the built-in catalog.
  void warmConfiguredModelCatalog().catch((error) => {
    console.warn("Dashboard provider catalog warmup failed.", error);
  });
  const retryTimer = setInterval(() => {
    void processWebhookRetries().catch((error) => console.error("Webhook retry worker failed.", error));
  }, 30000);
  retryTimer.unref();
  const integrationRetryTimer = setInterval(() => {
    void processIntegrationRetries().catch((error) => console.error("Integration retry worker failed.", error));
  }, 30000);
  integrationRetryTimer.unref();
  void processIntegrationRetries().catch((error) => console.error("Integration retry worker startup failed.", error));
  let callFinalizationWorkerRunning = false;
  const runCallFinalizationWorker = async () => {
    if (callFinalizationWorkerRunning) return;
    callFinalizationWorkerRunning = true;
    try {
      await recoverDeferredTerminalCallFinalizations();
      await processPendingCallFinalizations(200);
    } catch (error) {
      console.error("Call finalization retry worker failed.", error);
    } finally {
      callFinalizationWorkerRunning = false;
    }
  };
  const callFinalizationTimer = setInterval(() => {
    void runCallFinalizationWorker();
  }, 5_000);
  callFinalizationTimer.unref();
  const campaignTimer = setInterval(() => {
    void processCampaignQueue().catch((error) => console.error("Campaign worker failed.", error));
    void processScheduledWhatsAppCampaigns().catch((error) => console.error("WhatsApp scheduled campaign worker failed.", error));
  }, 5000);
  campaignTimer.unref();
  void processCampaignQueue().catch((error) => console.error("Campaign worker startup failed.", error));
  void processScheduledWhatsAppCampaigns().catch((error) => console.error("WhatsApp scheduled campaign startup failed.", error));
  const caseSlaTimer = setInterval(() => {
    void processWhatsAppCaseSlaEscalations().catch((error) => console.error("WhatsApp case SLA worker failed.", error));
  }, 60_000);
  caseSlaTimer.unref();
  void processWhatsAppCaseSlaEscalations().catch((error) => console.error("WhatsApp case SLA startup check failed.", error));
  const callbackTimer = setInterval(() => {
    void processScheduledCallbacks().catch((error) => console.error("Scheduled callback worker failed.", error));
  }, 5000);
  callbackTimer.unref();
  void processScheduledCallbacks().catch((error) => console.error("Scheduled callback worker startup failed.", error));
  const automationTimer = setInterval(() => {
    void processAutomationTriggers()
      .then(() => processAutomationRuns())
      .catch((error) => console.error("Automation worker failed.", error));
  }, 5000);
  automationTimer.unref();
  void processAutomationTriggers()
    .then(() => processAutomationRuns())
    .catch((error) => console.error("Automation worker startup failed.", error));
  void runCallFinalizationWorker();
  const whiteLabelDomainTimer = setInterval(() => {
    void Promise.all([
      processDueWhiteLabelDomains(),
      processDueWhiteLabelSubscriptions(),
      processWhiteLabelPartnerBilling(),
      processWhiteLabelCustomerBilling(),
    ])
      .catch((error) => console.error("White-label lifecycle worker failed.", error));
  }, 60_000);
  whiteLabelDomainTimer.unref();
  void processDueWhiteLabelDomains().catch((error) => console.error("White-label domain startup verification failed.", error));
  void processDueWhiteLabelSubscriptions().catch((error) => console.error("White-label subscription startup check failed.", error));
  void processWhiteLabelPartnerBilling().catch((error) => console.error("White-label partner billing startup check failed.", error));
  void processWhiteLabelCustomerBilling().catch((error) => console.error("White-label customer billing startup check failed.", error));
  const inactivityNudgeTimer = setInterval(() => {
    void processInactivityNudges().catch((error) => console.error("Inactivity nudge worker failed.", error));
  }, 60 * 60 * 1000);
  inactivityNudgeTimer.unref();
  const waFlowDelayTimer = setInterval(() => {
    void processDueWhatsAppFlowDelays().catch((error) => console.error("WhatsApp flow delay worker failed.", error));
  }, 15_000);
  waFlowDelayTimer.unref();
  const waFollowUpTimer = setInterval(() => {
    void processDueWhatsAppInactivityFollowUps().catch((error) => console.error("WhatsApp inactivity follow-up worker failed.", error));
  }, 60_000);
  waFollowUpTimer.unref();
  const phoneLifecycleTimer = setInterval(() => {
    void processPhoneNumberRenewalsAndReleases().catch((error) => console.error("Phone number lifecycle worker failed.", error));
  }, 15 * 60_000);
  phoneLifecycleTimer.unref();
  void processPhoneNumberRenewalsAndReleases().catch((error) => console.error("Phone number lifecycle startup check failed.", error));
  const bookingFollowUpTimer = setInterval(() => {
    void processDueBookingFollowUps().catch((error) => console.error("Booking follow-up worker failed.", error));
  }, 30_000);
  bookingFollowUpTimer.unref();
  void processDueBookingFollowUps().catch((error) => console.error("Booking follow-up startup check failed.", error));

  let shuttingDown = false;
  async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received. Closing backend gracefully.`);
    clearInterval(retryTimer);
    clearInterval(integrationRetryTimer);
    clearInterval(callFinalizationTimer);
    clearInterval(campaignTimer);
    clearInterval(caseSlaTimer);
    clearInterval(callbackTimer);
    clearInterval(automationTimer);
    clearInterval(whiteLabelDomainTimer);
    clearInterval(inactivityNudgeTimer);
    clearInterval(waFlowDelayTimer);
    clearInterval(waFollowUpTimer);
    clearInterval(phoneLifecycleTimer);
    clearInterval(bookingFollowUpTimer);
    await exotelVoicebot.close().catch((error) => {
      console.error("Exotel Voicebot shutdown failed.", error);
    });
    server.close(async () => {
      await Promise.allSettled([
        mongoose.disconnect(),
        closeDashboardCache(),
      ]);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  }

  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled promise rejection in backend process.", reason);
  });
  process.once("uncaughtException", (error) => {
    console.error("Uncaught exception in backend process; shutting down.", error);
    void shutdown("uncaughtException");
  });
}

void bootstrap().catch(async (error) => {
  console.error("Backend startup failed.", error);
  await Promise.allSettled([
    mongoose.disconnect(),
    closeDashboardCache(),
  ]);
  process.exit(1);
});
