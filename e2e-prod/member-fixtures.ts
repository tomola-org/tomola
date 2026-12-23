import { EMBED_OWNER, EMBED_READER } from "./village-embed-fixtures";
import { ARTICLE_AUTHOR, ARTICLE_OPERATOR, ARTICLE_RESTRICTED, ARTICLE_SUSPENDED, ARTICLE_UNCONSENTED } from "./article-reading-fixtures";
import type { SeedMember } from "../e2e/member-fixtures";
import { EARLY_MEMBERS } from "../e2e/early-members";

export const FRENCH_DRAFT = "Nous avons une place pour les personnes qui veulent partager leurs idées avec les autres.";
export const YOUTUBE_CARD_AUTHOR = "video_card_author@example.com";
export const YOUTUBE_CARD_READER = "video_card_reader@example.com";
export const GOOGLE_CONNECT_NAVIGATION_MEMBER = "google_connect_navigation@example.com";
export const INVITATION_SETTINGS_MEMBER = "invitation_settings@example.com";

export const PROD_MEMBERS: readonly SeedMember[] = [
  { email: "production_operator@example.com", handle: "production_operator", homeArea: "en", uiLocale: "en" },
  ...[EMBED_OWNER, EMBED_READER].map(email => ({ email, handle: email.split("@")[0], homeArea: "en" as const, uiLocale: "en" as const })),
  { email: YOUTUBE_CARD_AUTHOR, handle: "video_card_author", homeArea: "ja", readLangs: ["ja"], uiLocale: "en" },
  { email: YOUTUBE_CARD_READER, handle: "video_card_reader", homeArea: "en", readLangs: ["en"], uiLocale: "en" },
  { email: "motion_prod@example.com", handle: "motion_prod", homeArea: "en", uiLocale: "en" },
  { email: "motion_reduced_prod@example.com", handle: "motion_reduced_prod", homeArea: "en", uiLocale: "en" },
  { email: "motion_figure_author@example.com", handle: "motion_figure_author", homeArea: "en", uiLocale: "en" },
  { email: "motion_figure_reader@example.com", handle: "motion_figure_reader", homeArea: "ja", readLangs: ["ja"], uiLocale: "en" },
  { email: "google_controls@example.com", handle: "google_controls", homeArea: "en", uiLocale: "en" },
  { email: GOOGLE_CONNECT_NAVIGATION_MEMBER, handle: "google_connect_navigation", homeArea: "en", uiLocale: "en" },
  { email: "google_reauthentication@example.com", handle: "google_reauthentication", homeArea: "en", uiLocale: "en" },
  { email: "google_disconnect@example.com", handle: "google_disconnect", homeArea: "en", uiLocale: "en" },
  { email: "zask_prod@example.com", handle: "zask_prod", homeArea: "en", readLangs: ["en"], uiLocale: "en" },
  { email: "scribe_other_prod@example.com", handle: "scribe_other_prod", homeArea: "en", uiLocale: "en" },
  { email: "older_keep_prod@example.com", handle: "older_keep_prod", homeArea: "en", uiLocale: "en" },
  { email: "style_preloads_reader@example.com", handle: "style_preloads_reader", homeArea: "en", uiLocale: "en" },
  ...[ARTICLE_AUTHOR, ARTICLE_OPERATOR, ARTICLE_SUSPENDED, ARTICLE_UNCONSENTED, ARTICLE_RESTRICTED].map(email => ({
    email, handle: email.split("@")[0], homeArea: "en" as const, uiLocale: "en" as const,
  })),
  ...EARLY_MEMBERS,
  { email: "pat@example.com", handle: "member_page_pat", homeArea: "en", uiLocale: "en" },
  { email: "kai@example.com", handle: "earlywriter", homeArea: "en", uiLocale: "en" },
  { email: "reading_type@example.com", handle: "reading_type", homeArea: "en", readLangs: ["ja", "en"], uiLocale: "en" },
  { email: "editor_default_prod@example.com", handle: "editor_default_prod", homeArea: "en", uiLocale: "en" },
  { email: "media_prod@example.com", handle: "media_prod", homeArea: "en", uiLocale: "en" },
  { email: "upload_client_prod@example.com", handle: "upload_client_prod", homeArea: "en", uiLocale: "en" },
  { email: "upload_ticket_prod@example.com", handle: "upload_ticket_prod", homeArea: "en", uiLocale: "en" },
  { email: "language_fallback_prod@example.com", handle: "language_fallback", homeArea: "ja", uiLocale: "en" },
];
