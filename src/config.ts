import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  APP_BASE_URL: z.string().url(),
  VOW_BASE_URL: z.string().url().default("https://homes.rayrealestate.ca"),
  PORT: z.coerce.number().default(3000),
  LOG_LEVEL: z.string().default("info"),

  ADMIN_USER: z.string().min(1),
  ADMIN_PASSWORD: z.string().min(1),
  APPROVAL_TOKEN_SECRET: z.string().min(8),
  // Optional dedicated secret for dashboard cookies. Existing deployments can
  // safely fall back to APPROVAL_TOKEN_SECRET until the next secret rotation.
  DASHBOARD_SESSION_SECRET: z.string().default(""),

  ANTHROPIC_API_KEY: z.string().default(""),
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-5"),
  MOCK_ANTHROPIC: z.string().optional(),
  AGENT_MAX_ITERATIONS: z.coerce.number().int().min(2).max(20).default(10),
  AGENT_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(256).max(8192).default(4096),

  GOOGLE_CLIENT_ID: z.string().default(""),
  GOOGLE_CLIENT_SECRET: z.string().default(""),
  GOOGLE_REFRESH_TOKEN: z.string().default(""),
  GOOGLE_CALENDAR_NAME: z.string().default("Real Estate"),
  GOOGLE_CALENDAR_ID: z.string().optional(),
  GMAIL_ADDRESS: z.string().default(""),
  GMAIL_MODE: z.enum(["label", "all"]).default("label"),
  GMAIL_LABEL: z.string().default("AI-Handle"),

  BOOSEND_API_KEY: z.string().default(""),
  BOOSEND_WEBHOOK_SECRET: z.string().default(""),
  BOOSEND_API_BASE: z.string().default("https://api.boosend.com/v1"),

  HIGHLEVEL_API_TOKEN: z.string().default(""),
  HIGHLEVEL_LOCATION_ID: z.string().default(""),
  // Shared secret the HighLevel workflow sends as x-webhook-secret to POST /webhooks/highlevel.
  HIGHLEVEL_WEBHOOK_SECRET: z.string().default(""),
  // This agent's own WhatsApp number in HighLevel. Messages to other numbers are left alone.
  HIGHLEVEL_WHATSAPP_NUMBER: z.string().default(""),
  // The agent's own HighLevel user, so notes carry its name (optional).
  HIGHLEVEL_AGENT_USER_ID: z.string().default(""),
  // The paperwork agent's own WhatsApp number, and the Claude scheduled task that answers it.
  PAPERWORK_WHATSAPP_NUMBER: z.string().default(""),
  PAPERWORK_TASK_ID: z.string().default(""),
  PAPERWORK_TASK_TOKEN: z.string().default(""),

  TELEGRAM_BOT_TOKEN: z.string().default(""),
  TELEGRAM_WEBHOOK_SECRET: z.string().default(""),
  // --- Showing bot (@showing_ray_bot): Ray's own Telegram bot, separate from the lead bot ---
  SHOWING_BOT_TOKEN: z.string().default(""),
  // poll = long-polling (works on a laptop, no public URL); webhook = server with HTTPS.
  SHOWING_BOT_TRANSPORT: z.enum(["poll", "webhook"]).default("poll"),
  SHOWING_BOT_WEBHOOK_SECRET: z.string().default(""),
  // Telegram user ids allowed to use the showing bot (comma-separated). Send /whoami to the bot to see yours.
  ALLOWED_TELEGRAM_USER_IDS: z.string().default(""),
  // Ray's own WhatsApp number(s), messaging the agent's number through HighLevel or Boosend (comma-separated).
  ALLOWED_WHATSAPP_NUMBERS: z.string().default(""),
  // Where the bot reaches Ray first: whatsapp or telegram (the other, then email, are fallbacks).
  OPERATOR_PRIMARY_CHANNEL: z.enum(["whatsapp", "telegram"]).default("whatsapp"),

  // --- BrokerBay (Honeywell/Supra SSO login, done by hand once with `npm run brokerbay:login`) ---
  // mock = in-memory BrokerBay (dev/tests), live = real browser session.
  BROKERBAY_MODE: z.enum(["mock", "live"]).default("mock"),
  BROKERBAY_URL: z.string().default("https://edge.brokerbay.com"),
  // Honeywell sign-in (email + password) so the bot can sign itself back in. Server .env only.
  BROKERBAY_EMAIL: z.string().default(""),
  BROKERBAY_PASSWORD: z.string().default(""),
  // Shared secret for POST /webhooks/login-code (e.g. an iPhone Shortcut forwarding a texted code).
  BROKERBAY_LOGIN_CODE_SECRET: z.string().default(""),
  // Optional JSON of section routes, e.g. {"showings_seller":"#/my_business/showings/seller"}.
  BROKERBAY_ROUTES_JSON: z.string().default(""),
  // Saved login (storage state), discovery recordings, and failure screenshots live here.
  BROKERBAY_DATA_DIR: z.string().default("./data/brokerbay"),
  // Hosts treated as BrokerBay's own API when analysing a discovery recording.
  BROKERBAY_API_HOSTS: z.string().default("brokerbay.com,brokerbay.ca"),
  // URL pattern that means "we were sent to a sign-in page" (session expired).
  BROKERBAY_LOGIN_URL_PATTERN: z
    .string()
    .default("(^|\\.)auth\\.|login|signin|sign-in|\\bsso\\b|oauth2?/|/authorize|honeywell|okta|microsoftonline|b2clogin|auth0"),
  // Optional JSON overriding the UI-fallback locators (see src/channels/brokerbay/live.ts).
  BROKERBAY_SELECTORS_JSON: z.string().default(""),
  // How BrokerBay should notify about a booking request: leave empty to keep BrokerBay's default.
  BROKERBAY_NOTIFY: z.string().default(""),
  // Browser: an explicit executable, or a Playwright channel ("chrome" uses the Mac's Google Chrome).
  BROWSER_EXECUTABLE_PATH: z.string().default(""),
  BROWSER_CHANNEL: z.string().default(""),
  BROWSER_HEADLESS: z.enum(["true", "false"]).default("true"),

  // --- Showing scheduling rules ---
  SHOWING_DEFAULT_DURATION_MIN: z.coerce.number().int().min(15).max(60).default(30),
  SHOWING_MIN_DURATION_MIN: z.coerce.number().int().min(5).max(60).default(15),
  SHOWING_MAX_DURATION_MIN: z.coerce.number().int().min(15).max(120).default(30),
  SHOWING_BUFFER_MIN: z.coerce.number().int().min(0).max(60).default(5),
  // confirm = Ray confirms every booking (button or "yes"); auto = book as soon as the plan is built.
  SHOWING_AGENT_BOOKING: z.enum(["confirm", "auto"]).default("confirm"),
  ELEVENLABS_API_KEY: z.string().default(""),
  ELEVENLABS_AGENT_ID: z.string().default(""),
  ELEVENLABS_NURTURE_AGENT_ID: z.string().default(""),
  ELEVENLABS_FEEDBACK_AGENT_ID: z.string().default(""),
  ELEVENLABS_BOOKING_AGENT_ID: z.string().default(""),
  ELEVENLABS_PHONE_NUMBER_ID: z.string().default(""),
  ELEVENLABS_WEBHOOK_SECRET: z.string().default(""),
  VAPI_WEBHOOK_SECRET: z.string().default(""),
  LOFTY_API_KEY: z.string().default(""),
  VOICE_CALLS_ENABLED: z.enum(["false", "true"]).default("false"),
  VOICE_RECORDING_ENABLED: z.enum(["false", "true"]).default("false"),

  PROPTX_RESO_API_URL: z.string().default(""),
  PROPTX_RESO_ACCESS_TOKEN: z.string().default(""),
  PROPTX_RESO_RESOURCE: z.string().default("Property"),

  // Review-before-send training wheels: 'all' = every reply needs approval
  // (unless the lead is marked auto-approve), 'off' = full auto.
  APPROVAL_MODE: z.enum(["all", "off"]).default("all"),
  MAPS_API_KEY: z.string().default(""),
  OFFICE_ADDRESS: z.string().default("8600 Keele St Unit 3, Concord, ON L4K 2N2"),

  REALTOR_NAME: z.string().default("Ray"),
  REALTOR_BROKERAGE: z.string().default("eXp Realty"),
  REALTOR_EMAIL: z.string().default(""),
  REALTOR_PHONE: z.string().default(""),

  WORKING_HOURS: z
    .string()
    .regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/)
    .default("09:00-20:00"),
  TZ: z.string().default("America/Toronto"),
});

export type Config = z.infer<typeof envSchema> & {
  workingHours: { start: string; end: string };
  gmailEnabled: boolean;
  boosendEnabled: boolean;
  telegramEnabled: boolean;
  mapsEnabled: boolean;
  mlsEnabled: boolean;
  voiceEnabled: boolean;
  highLevelEnabled: boolean;
  paperworkEnabled: boolean;
  brokerbayLive: boolean;
  showingBotEnabled: boolean;
  allowedTelegramUserIds: string[];
  allowedWhatsappNumbers: string[];
  brokerbayAutoLogin: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration (.env):\n${issues}`);
  }
  const c = parsed.data;
  const [start, end] = c.WORKING_HOURS.split("-") as [string, string];
  return {
    ...c,
    workingHours: { start, end },
    gmailEnabled: Boolean(c.GOOGLE_CLIENT_ID && c.GOOGLE_REFRESH_TOKEN && c.GMAIL_ADDRESS),
    boosendEnabled: Boolean(c.BOOSEND_API_KEY),
    telegramEnabled: Boolean(c.TELEGRAM_BOT_TOKEN),
    mapsEnabled: Boolean(c.MAPS_API_KEY),
    mlsEnabled: Boolean(c.PROPTX_RESO_API_URL && c.PROPTX_RESO_ACCESS_TOKEN),
    voiceEnabled: Boolean(
      c.VOICE_CALLS_ENABLED === "true" &&
      c.ELEVENLABS_API_KEY &&
      c.ELEVENLABS_AGENT_ID &&
      c.ELEVENLABS_PHONE_NUMBER_ID,
    ),
    highLevelEnabled: Boolean(c.HIGHLEVEL_API_TOKEN && c.HIGHLEVEL_LOCATION_ID),
    paperworkEnabled: Boolean(c.PAPERWORK_WHATSAPP_NUMBER && c.PAPERWORK_TASK_ID && c.PAPERWORK_TASK_TOKEN),
    brokerbayLive: c.BROKERBAY_MODE === "live",
    showingBotEnabled: Boolean(c.SHOWING_BOT_TOKEN),
    allowedTelegramUserIds: c.ALLOWED_TELEGRAM_USER_IDS.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    allowedWhatsappNumbers: c.ALLOWED_WHATSAPP_NUMBERS.split(",")
      .map((s) => s.replace(/\D/g, ""))
      .filter((s) => s.length >= 10),
    brokerbayAutoLogin: Boolean(c.BROKERBAY_EMAIL && c.BROKERBAY_PASSWORD),
  };
}

let cached: Config | undefined;
export function config(): Config {
  if (!cached) cached = loadConfig();
  return cached;
}
