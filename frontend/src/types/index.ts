export type SourceLang = 'ja' | 'zh' | 'ko' | 'en'
export type PresetSourceLang = SourceLang | 'any'
export type TranslationMode = 'ln_vn' | 'freeform' | 'hybrid'
export type VolumeStatus =
  | 'imported'
  | 'glossary_done'
  | 'continuity_done'
  | 'translating'
  | 'completed'

export type NavSection =
  | 'dashboard'
  | 'chapters'
  | 'glossary'
  | 'characters'
  | 'translate'
  | 'proofread'
  | 'settings'
  | 'guide'

export interface HybridConfig {
  use_glossary: boolean
  use_characters: boolean
  use_relationships: boolean
  use_subarc: boolean
  rolling_context_lines: number
  en_han_viet_mode?: boolean
  use_chapter_tone?: boolean
  style_sample?: string
  web_drift_reminder?: boolean
  use_full_master_xml?: boolean
}

export interface Series {
  id: number
  title: string
  source_lang: SourceLang
  translation_mode: TranslationMode
  system_prompt: string
  role_prompt: string
  task_prompt: string
  style_prompt: string
  master_prompt_file: string
  hybrid_config: HybridConfig
  hybrid_config_json: string
  created_at: string
  volume_count: number
  total_chapters: number
  completed_chapters: number
  approved_glossary_count: number
  pending_relationships_count: number
}

export interface SeriesPayload {
  title: string
  source_lang: SourceLang
  translation_mode: TranslationMode
  system_prompt?: string
  role_prompt?: string
  task_prompt?: string
  style_prompt?: string
  master_prompt_file?: string
  hybrid_config?: HybridConfig
}

export interface Volume {
  id: number
  series_id: number
  volume_number: number
  title: string
  volume_summary: string
  rtas_baseline: number
  rtas_current_avg: number
  rtas_drift: string
  status: VolumeStatus
  created_at: string
  total_chapters: number
  completed_chapters: number
  glossary_count: number
}

export interface VolumePayload {
  volume_number: number
  title: string
  volume_summary: string
  rtas_baseline: number
  status?: VolumeStatus
}

export interface ApiKeyItem {
  id: number
  name: string
  masked_key: string
  is_active: boolean
}

export interface ModelLimitItem {
  rpm: number
  rpd: number
}

export interface ModelConfig {
  models: string[]
  model_limits: Record<string, ModelLimitItem>
  display_names?: Record<string, string>
  model_thinking_support?: Record<string, ThinkingLevel[]>
}

export interface ModelThinkingOverridesResponse {
  overrides: Record<string, ThinkingLevel[]>
  merged: Record<string, ThinkingLevel[]>
}

export type QuotaSlotState =
  | 'ready'
  | 'cooldown'
  | 'daily_exhausted'
  | 'session_disabled'

export interface QuotaSlot {
  slot_id: string
  key_name: string
  model_id: string
  requests_today: number
  quota_date: string
  last_request_ts: number
  cooldown_until: number
  cooldown_remaining_sec: number
  is_daily_exhausted: boolean
  is_session_disabled: boolean
  rpm_used: number
  rpm_limit: number
  rpd_limit: number
  status: QuotaSlotState
  is_active_slot: boolean
  last_error: string | null
}

export interface QuotaSummary {
  total: number
  active: number
  ready: number
  cooldown: number
  daily_exhausted: number
  session_disabled: number
}

export interface QuotaStatusResponse {
  slots: QuotaSlot[]
  summary: QuotaSummary
}

export interface PromptPreset {
  id: number
  name: string
  source_lang: PresetSourceLang
  mode: TranslationMode
  description: string
  content: string
  role_prompt: string
  task_prompt: string
  style_prompt: string
}

export interface PromptPresetPayload {
  name: string
  source_lang: PresetSourceLang
  mode: TranslationMode
  description?: string
  content?: string
  role_prompt?: string
  task_prompt?: string
  style_prompt?: string
}

export interface RecommendedModelItem {
  id: string
  label: string
  tier: 'flagship' | 'balanced' | 'lite' | 'auto'
}

export const RECOMMENDED_MODELS: RecommendedModelItem[] = [
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', tier: 'flagship' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', tier: 'balanced' },
  { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', tier: 'balanced' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', tier: 'lite' },
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', tier: 'lite' },
  { id: 'gemini-3-flash', label: 'Gemini 3 Flash', tier: 'balanced' },
  {
    id: 'gemini-flash-latest',
    label: 'Gemini Flash',
    tier: 'auto',
  },
  {
    id: 'gemini-flash-lite-latest',
    label: 'Gemini Flash-Lite',
    tier: 'auto',
  },
]

export const RECOMMENDED_MODEL_IDS: string[] = RECOMMENDED_MODELS.map(
  (m) => m.id,
)

function humanizeModelId(modelId: string): string {
  const cleaned = (modelId || '').trim()
  if (!cleaned) return ''
  // Normalize common aliases like "gemini-flash-latest" -> "Gemini Flash"
  const rawTokens = cleaned.split(/[-_]+/).filter(Boolean)
  const tokens =
    rawTokens.length > 1 && rawTokens[rawTokens.length - 1].toLowerCase() === 'latest'
      ? rawTokens.slice(0, -1)
      : rawTokens
  const formatted: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    const lower = t.toLowerCase()
    if (lower === 'lite' && formatted.length > 0 && formatted[formatted.length - 1] === 'Flash') {
      formatted[formatted.length - 1] = 'Flash-Lite'
      continue
    }
    if (lower === 'exp') {
      formatted.push('Exp')
      continue
    }
    if (/^\d+(?:\.\d+)*$/.test(t)) {
      formatted.push(t)
      continue
    }
    formatted.push(t.charAt(0).toUpperCase() + t.slice(1))
  }
  return formatted.join(' ') || cleaned
}

export function formatModelDisplayName(
  modelId: string,
  customDisplayNames?: Record<string, string> | null,
): string {
  const cleaned = (modelId || '').trim()
  if (!cleaned) return ''
  const custom = customDisplayNames?.[cleaned]?.trim()
  if (custom && custom.toLowerCase() !== cleaned.toLowerCase()) {
    return custom
  }
  const found = RECOMMENDED_MODELS.find((m) => m.id === cleaned)
  if (found) return found.label
  return humanizeModelId(cleaned)
}

export function formatModelOptionLabel(
  modelId: string,
  customDisplayNames?: Record<string, string> | null,
): string {
  const cleaned = (modelId || '').trim()
  if (!cleaned) return ''
  const display = formatModelDisplayName(cleaned, customDisplayNames)
  return display && display.toLowerCase() !== cleaned.toLowerCase()
    ? `${display} · ${cleaned}`
    : cleaned
}

export interface HealthInfo {
  status: string
  db_path: string
  journal_mode: string
  foreign_keys: string
}

export const LANG_META: Record<
  SourceLang,
  { label: string; short: string; badgeClass: string }
> = {
  ja: {
    label: 'Tiếng Nhật',
    short: 'Nhật',
    badgeClass:
      'bg-rose-100 text-rose-700 border-rose-200 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/30',
  },
  zh: {
    label: 'Tiếng Trung',
    short: 'Trung',
    badgeClass:
      'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30',
  },
  ko: {
    label: 'Tiếng Hàn',
    short: 'Hàn',
    badgeClass:
      'bg-sky-100 text-sky-700 border-sky-200 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/30',
  },
  en: {
    label: 'Tiếng Anh',
    short: 'Anh',
    badgeClass:
      'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30',
  },
}

export const MODE_META: Record<
  TranslationMode,
  { label: string; desc: string; badgeClass: string }
> = {
  ln_vn: {
    label: 'Chuẩn xuất bản',
    desc: 'Quy trình đầy đủ với tài liệu tham chiếu và hồ sơ ngữ cảnh tập truyện',
    badgeClass:
      'bg-indigo-100 text-indigo-700 border-indigo-200 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-500/30',
  },
  freeform: {
    label: 'Dịch tự do',
    desc: 'Dịch linh hoạt theo lệnh dịch tùy chỉnh kèm thuật ngữ gọn nhẹ',
    badgeClass:
      'bg-emerald-100 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30',
  },
  hybrid: {
    label: 'Tùy chọn linh hoạt',
    desc: 'Kết hợp lệnh dịch tự do với từng khối thuật ngữ, nhân vật và xưng hô chọn lọc',
    badgeClass:
      'bg-violet-100 text-violet-700 border-violet-200 dark:bg-violet-500/15 dark:text-violet-300 dark:border-violet-500/30',
  },
}

export const VOLUME_STATUS_META: Record<
  VolumeStatus,
  { label: string; badgeClass: string }
> = {
  imported: {
    label: 'Đã nhập bản gốc',
    badgeClass:
      'bg-slate-100 text-slate-700 dark:bg-zinc-800 dark:text-zinc-300',
  },
  glossary_done: {
    label: 'Xong thuật ngữ',
    badgeClass:
      'bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300',
  },
  continuity_done: {
    label: 'Xong nhân vật và xưng hô',
    badgeClass:
      'bg-violet-100 text-violet-700 dark:bg-violet-500/15 dark:text-violet-300',
  },
  translating: {
    label: 'Đang dịch',
    badgeClass:
      'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
  },
  completed: {
    label: 'Hoàn thành',
    badgeClass:
      'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300',
  },
}

// ---------- Phase 2: Import & Master Glossary ----------

export type SplitMode = 'epub_chapters' | 'chunk_chars'
export type GlossaryStatus = 'new' | 'translated' | 'approved' | 'ignored'

export const TERM_TYPES = [
  'Character',
  'Place',
  'Skill',
  'Item',
  'Title',
  'Organization',
  'Race',
  'Creature',
  'Rank',
  'Event',
  'Concept',
  'Language',
  'Currency',
] as const

export const GLOSSARY_STATUS_META: Record<
  GlossaryStatus,
  { label: string; badgeClass: string }
> = {
  new: {
    label: 'Chưa dịch',
    badgeClass:
      'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
  },
  translated: {
    label: 'Đã dịch',
    badgeClass:
      'bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300',
  },
  approved: {
    label: 'Đã duyệt',
    badgeClass:
      'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300',
  },
  ignored: {
    label: 'Bỏ qua',
    badgeClass:
      'bg-slate-200 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400',
  },
}

export interface ImportedChapterItem {
  id: number
  volume_id: number
  chapter_index: number
  title: string
  char_count: number
  status: string
}

export interface VolumeImportResponse {
  volume_id: number
  filename: string
  split_mode: SplitMode
  keep_furigana: boolean
  chapters_imported: number
  total_chars: number
  chapters: ImportedChapterItem[]
}

export interface ChapterSummary {
  id: number
  volume_id: number
  chapter_index: number
  title: string
  translated_title?: string
  is_continuation?: boolean
  include_in_toc?: boolean
  char_count: number
  raw_chars: number
  translated_chars: number
  has_mask: boolean
  char_ratio: number
  preview: string
  status: string
  updated_at: string
}

export interface ChapterDetail {
  id: number
  volume_id: number
  chapter_index: number
  title: string
  translated_title?: string
  is_continuation?: boolean
  include_in_toc?: boolean
  raw_text: string
  translated_text: string
  status: string
  updated_at: string
}

export function formatVolumeLabel(vol: Volume): string {
  const label = (vol.title || '').trim()
  if (!label) return `Tập ${vol.volume_number}`
  return label
}

export interface ChapterLabelInput {
  chapter_index: number
  title?: string | null
  translated_title?: string | null
}

/**
 * Unified chapter display label across Translate, Proofread, and Global Search.
 * Always renders `#{chapter_index} {translated_title || title}` (or `#{chapter_index}` when both are empty),
 * NEVER auto-prepending `Chương {chapter_index}`.
 */
export function formatChapterDisplayLabel(ch: ChapterLabelInput): string {
  const display = ((ch.translated_title ?? '') || (ch.title ?? '')).trim()
  return display ? `#${ch.chapter_index} ${display}` : `#${ch.chapter_index}`
}

export function formatChapterDisplayTitle(
  chapterIndex: number,
  rawTitle?: string | null,
  translatedTitle?: string | null,
): string {
  return formatChapterDisplayLabel({
    chapter_index: chapterIndex,
    title: rawTitle,
    translated_title: translatedTitle,
  })
}

export interface GlossaryTerm {
  id: number
  series_id: number
  source_term: string
  normalized_key: string
  vi_term: string
  reading: string
  han_viet: string
  english_meaning: string
  source_note?: string
  term_type: string
  status: GlossaryStatus
  first_seen_vol: number
  total_freq: number
  volume_freq: number | null
}

export type GlossarySortBy =
  | 'source_term'
  | 'vi_term'
  | 'freq'
  | 'first_seen_vol'
  | 'term_type'
  | 'status'
export type SortDir = 'asc' | 'desc'
export type GlossaryDuplicateMode =
  | 'skip'
  | 'update_unapproved'
  | 'overwrite_all'
  | 'upsert'

export function formatFirstSeenVol(volNum: number): string {
  return volNum <= 0 ? 'Gốc' : `Tập ${volNum}`
}

export interface GlossaryFilterCriteria {
  volume_id?: number | null
  status?: GlossaryStatus | null
  term_type?: string | null
  min_freq?: number | null
  max_freq?: number | null
  missing_vi?: boolean
  missing_han_viet?: boolean
  first_seen_vol?: number | null
  search?: string | null
}

export interface GlossaryBulkSelectionPayload {
  series_id?: number | null
  term_ids?: number[]
  apply_to_filter?: boolean
  filter?: GlossaryFilterCriteria | null
  exclude_ids?: number[]
}

export interface GlossaryListResponse {
  items: GlossaryTerm[]
  total_count: number
  total_filtered: number
  total_in_scope: number
  status_counts: Record<GlossaryStatus, number>
  distinct_first_seen_vols: number[]
}

export interface GlossaryExtractResponse {
  volume_id: number
  series_id: number
  source_lang: string
  total_extracted: number
  new_terms: number
  existing_terms: number
}

export interface GlossaryTranslateResponse {
  series_id: number
  volume_id: number | null
  total_new_found: number
  translated_count: number
  missing_count: number
  missing_terms: string[]
  batches_processed: number
  rounds_used: number
  used_slots: string[]
}

export interface GlossaryImportResponse {
  imported: number
  updated: number
  skipped: number
}

export interface GlossaryImportPreviewResponse {
  filename: string
  delimiter: string
  has_header: boolean
  headers: string[]
  suggested_mapping: Record<string, number | null>
  sample_rows: string[][]
  total_rows: number
}

// ---------- Phase 3: Continuity, Characters & Relationships ----------

export type CharacterAppearance = 'ACTUAL' | 'MENTIONED'

export const COMMON_PRONOUN_PAIRS = [
  'Tôi-Cậu',
  'Anh-Em',
  'Em-Anh',
  'Ta-Ngươi',
  'Ta-Nhóc',
  'Con-Cha',
  'Con-Mẹ',
  'Cha-Con',
  'Mẹ-Con',
  'Em-Sư phụ',
  'Ta-Con',
  'Chị-Em',
  'Em-Chị',
  'Cháu-Bác',
  'Cô-Cháu',
  'Tôi-Chị',
  'Tôi-Anh',
  'Tôi-Cô',
  'Ta-Cô',
  'Tôi-Cậu chủ',
  'Tại hạ-Đạo hữu',
  'Vãn bối-Tiền bối',
  'Tiền bối-Vãn bối',
  'Bản tọa-Ngươi',
] as const

export const CHARACTER_ARCHETYPES = [
  'NORMAL',
  'PRAGMATIC',
  'MENTOR',
  'ELDER',
  'ANTAGONIST',
  'NOBLE',
  'MERCHANT',
  'WARRIOR',
  'DELINQ',
  'KUUDERE',
  'TSUNDERE',
  'ONEE',
  'GYARU',
  'CHUUNI',
  'OJOU',
  'KANSAI',
  'SAMURAI',
  'BOKUKKO',
  'LOLIBABA',
] as const

export const ARCHETYPE_LABELS: Record<string, string> = {
  NORMAL: 'NORMAL — Bình thường',
  PRAGMATIC: 'PRAGMATIC — Thực dụng / Lì lợm',
  MENTOR: 'MENTOR — Sư phụ / Huấn luyện viên',
  ELDER: 'ELDER — Trưởng bối / Gia đình',
  ANTAGONIST: 'ANTAGONIST — Phản diện / Đe dọa',
  NOBLE: 'NOBLE — Quý tộc / Quyền thế',
  MERCHANT: 'MERCHANT — Thương nhân / Tính toán',
  WARRIOR: 'WARRIOR — Chiến binh / Cổ trang',
  DELINQ: 'DELINQ — Ngổ ngáo / Bất hảo',
  KUUDERE: 'KUUDERE — Lạnh lùng / Ít nói',
  TSUNDERE: 'TSUNDERE — Ngoài lạnh trong nóng',
  ONEE: 'ONEE — Chị đại / Dịu dàng trưởng thành',
  GYARU: 'GYARU — Năng động / Phóng khoáng',
  CHUUNI: 'CHUUNI — Kịch tính / Hoa mỹ',
  OJOU: 'OJOU — Tiểu thư / Quý phái',
  KANSAI: 'KANSAI — Chất phác / Thẳng thắn',
  SAMURAI: 'SAMURAI — Kiếm sĩ / Cổ phong',
  BOKUKKO: 'BOKUKKO — Nữ mạnh mẽ (xưng boku)',
  LOLIBABA: 'LOLIBABA — Cổ xưa / Già dặn',
  VILLAIN: 'ANTAGONIST — Phản diện / Đe dọa',
}

export interface ContinuityStatus {
  volume_id: number
  series_id: number
  volume_number: number
  status: string
  total_chapters: number
  summarized_chapters: number
  characters_count: number
  relationships_total: number
  relationships_needs_review: number
  relationships_locked: number
  relationships_missing_reverse: number
  volume_summary: string
  rtas_baseline: number
  rtas_current_avg: number
  rtas_drift: string
}

export interface MapPhaseResponse {
  volume_id: number
  total_chapters: number
  processed_chapters: number
  skipped_cached: number
  used_slots: string[]
}

export interface ReducePhaseResponse {
  volume_id: number
  series_id: number
  chapters_reduced: number
  actual_characters: number
  mentioned_characters: number
  relationships_added: number
  relationships_updated: number
  locked_preserved: number
  missing_reverse_created: number
  sub_arc_updated: number
  volume_summary: string
  rtas_current_avg: number
  rtas_drift: string
  used_slot: string | null
}

export interface CharacterWithState {
  id: number
  series_id: number
  canonical_name: string
  display_name: string
  ai_display_name: string
  ai_canonical_name: string
  aliases: string[]
  archetype: string
  default_pair: string
  rtas_baseline: number
  first_seen_vol: number
  appearance: CharacterAppearance
  subarc: string
  current_state: string
  state_notes: string
  in_volume: boolean
}

export interface RelationshipItem {
  id: number
  series_id: number
  source_char_id: number
  target_char_id: number
  valid_from_vol: number
  source_name: string
  source_canonical: string
  target_name: string
  target_canonical: string
  pair_pronoun: string
  narrative_pronoun?: string
  condition_note?: string
  rtas_score: number
  notes: string
  evidence_quote: string
  needs_review: boolean
  is_locked: boolean
  is_missing_reverse: boolean
  last_updated_vol: number
  proposed_pair: string
  proposed_rtas: number | null
  proposed_reason: string
  proposed_vol: number | null
}

// ---------- Phase 4: Translation Engine & Sensitive Masks ----------

export type ChapterStatus =
  | 'pending'
  | 'summarized'
  | 'translating'
  | 'completed'
  | 'failed'
  | 'blocked'

export const CHAPTER_STATUS_META: Record<
  ChapterStatus,
  { label: string; badgeClass: string }
> = {
  pending: {
    label: 'Chờ dịch',
    badgeClass:
      'bg-slate-100 text-slate-700 dark:bg-zinc-800 dark:text-zinc-300',
  },
  summarized: {
    label: 'Đã phân tích',
    badgeClass:
      'bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300',
  },
  translating: {
    label: 'Đang dịch...',
    badgeClass:
      'bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300 animate-pulse',
  },
  completed: {
    label: 'Hoàn thành',
    badgeClass:
      'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300',
  },
  blocked: {
    label: 'Bị chặn bộ lọc',
    badgeClass:
      'bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300 font-semibold',
  },
  failed: {
    label: 'Bị lỗi',
    badgeClass:
      'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300',
  },
}

export interface TranslateChapterRow {
  id: number
  volume_id: number
  chapter_index: number
  title: string
  translated_title?: string
  raw_chars: number
  translated_chars: number
  has_mask: boolean
  status: ChapterStatus
  used_slot: string | null
  char_ratio: number
  error_message: string | null
  updated_at: string
}

export interface TranslateLogEvent {
  type: string
  ts?: string
  level?: 'info' | 'warn' | 'error' | 'success'
  message?: string
  chapter_id?: number
  chapter_index?: number
  status?: ChapterStatus
  char_ratio?: number
  used_slot?: string | null
  error_message?: string | null
  state?: string
  done_in_run?: number
  total_targets?: number
  is_initial?: boolean
}

export interface ProofreadSearchSnapshot {
  rawOpen: boolean
  rawQuery: string
  rawCase: boolean
  rawWholeWord: boolean
  rawRegex: boolean
  trOpen: boolean
  trReplaceExpanded: boolean
  trFind: string
  trReplace: string
  trCase: boolean
  trWholeWord: boolean
  trRegex: boolean
  trPreserveCase: boolean
}

export interface ProofreadReturnContext {
  volumeId: number
  chapterId: number | null
  layoutMode: 'split' | 'raw' | 'translated' | 'interleaved'
  rawViewMode: 'reader' | 'markdown'
  viewMode?: 'edit' | 'preview'
  rawScrollTop: number
  trScrollTop: number
  anchorParaIdx?: number | null
  anchorOffsetPx?: number
  searchTerm: string
  searchState?: ProofreadSearchSnapshot
}

export interface TranslateStatusResponse {
  volume_id: number
  series_id: number
  job_state: string
  total_targets: number
  done_in_run: number
  current_chapter_index: number | null
  counts: {
    total: number
    pending: number
    translating: number
    completed: number
    blocked: number
    failed: number
  }
  chapters: TranslateChapterRow[]
  recent_logs: TranslateLogEvent[]
}

export interface DebugContextResponse {
  chapter_id: number
  chapter_index: number
  chapter_title: string
  mode: string
  using_masked_text: boolean
  glossary_included?: boolean
  source_char_count: number
  system_instruction_length: number
  system_instruction_preview: string
  user_prompt: string
  rolling_context: string
  matched_characters: Array<{
    id: number
    canonical_name: string
    display_name: string
    matched_aliases: string[]
  }>
  matched_relationships: Array<{
    source_name: string
    target_name: string
    pair_pronoun: string
  }>
  matched_glossary: Array<{
    source_term: string
    vi_term: string
    term_type: string
  }>
  ignored_shared_parts: string[]
}

export type MaskSourceLang = 'all' | 'ja' | 'zh' | 'ko' | 'en'

export interface SensitiveMaskItem {
  id: number
  series_id: number | null
  source_lang: string
  raw_phrase: string
  safe_replacement: string
  created_at: string
}

export interface SensitiveMaskBulkImportResponse {
  imported: number
  updated: number
  skipped: number
  invalid_lines: string[]
}

export interface SensitiveSuggestion {
  raw_phrase: string
  safe_replacement: string
  reason: string
}

export interface SensitiveScanResponse {
  chapter_id: number
  series_id: number
  suggestions: SensitiveSuggestion[]
  existing_masks: SensitiveMaskItem[]
  used_slot: string
}

export interface ApplyMasksResponse {
  chapter_id: number
  masked_raw_text: string | null
  applied_count: number
  applied_masks: Array<{
    raw_phrase: string
    safe_replacement: string
    occurrences: number
  }>
  saved_masks_count: number
}

// ---------- Phase 5: Proofreading & Publication Export ----------

export interface GlossaryHighlightItem {
  id: number
  source_term: string
  vi_term: string
  reading: string
  han_viet: string
  english_meaning: string
  source_note?: string
  term_type: string
  status: string
}

export interface ChapterProofreadData {
  id: number
  volume_id: number
  series_id: number
  chapter_index: number
  title: string
  translated_title?: string
  is_continuation?: boolean
  include_in_toc?: boolean
  raw_text: string
  source_html?: string
  masked_raw_text: string | null
  translated_text: string
  status: ChapterStatus
  used_slot: string | null
  char_ratio: number
  error_message: string | null
  updated_at: string
  glossary_highlights: GlossaryHighlightItem[]
}

export interface FindReplaceResponse {
  volume_id: number
  dry_run: boolean
  use_regex: boolean
  case_sensitive: boolean
  total_matches: number
  chapters_affected: number
  affected_chapters: Array<{
    chapter_id: number
    chapter_index: number
    title: string
    matches: number
    sample_snippet: string
  }>
  history_id?: number | null
}

export interface RetranslateSelectionResponse {
  chapter_id: number
  original_selection: string
  retranslated_text: string
  used_slot: string
}

// ---------- Batch C: Task Models & LN-VN Reference Packs ----------

export type TaskModelKey =
  | 'glossary_translate'
  | 'continuity_map'
  | 'continuity_reduce'
  | 'translate_main'
  | 'sensitive_scan'
  | 'proofread_retranslate'

export type ThinkingLevel = 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'
export type AiProviderChoice = 'auto' | 'gemini_api' | 'agy_cli'
export type ActiveAiProvider = 'gemini_api' | 'agy_cli'

export const MODEL_THINKING_SUPPORT: Record<
  string,
  { levels: ThinkingLevel[]; defaultLevel: ThinkingLevel }
> = {
  'gemini-4-hydrogen': {
    levels: ['auto', 'low', 'medium', 'high', 'xhigh'],
    defaultLevel: 'high',
  },
  'gemini-3.8-flash': {
    levels: ['auto', 'low', 'medium', 'high'],
    defaultLevel: 'medium',
  },
  'gemini-3.6-flash': {
    levels: ['auto', 'minimal', 'low', 'medium', 'high'],
    defaultLevel: 'medium',
  },
}

export const THINKING_LEVEL_META: Record<
  ThinkingLevel,
  { label: string; short: string; desc: string }
> = {
  auto: { label: 'Tự động', short: 'TĐ', desc: 'Để model tự quyết định độ sâu suy luận' },
  minimal: { label: 'Tối thiểu', short: 'Min', desc: 'Nhanh nhất, gần như không suy nghĩ thêm' },
  low: { label: 'Thấp', short: 'Thấp', desc: 'Suy nghĩ nhẹ, cân bằng tốc độ' },
  medium: { label: 'Trung bình', short: 'Vừa', desc: 'Cân bằng chất lượng văn phong và tốc độ' },
  high: { label: 'Cao', short: 'Cao', desc: 'Phân tích sâu ngữ cảnh, xưng hô và văn phong' },
  xhigh: { label: 'Rất cao', short: 'R.Cao', desc: 'Suy luận tối đa cho đoạn khó (chỉ model hỗ trợ)' },
}

export function getSupportedThinkingLevels(
  modelId: string | null | undefined,
  customThinkingSupport?: Record<string, string[] | ThinkingLevel[]> | null,
): ThinkingLevel[] {
  const key = (modelId || '').trim().toLowerCase()
  if (!key) return ['auto']
  if (customThinkingSupport && Object.prototype.hasOwnProperty.call(customThinkingSupport, key)) {
    const rawList = customThinkingSupport[key] || []
    const validNonAuto: ThinkingLevel[] = ['minimal', 'low', 'medium', 'high', 'xhigh']
    const filtered = validNonAuto.filter((lvl) => rawList.includes(lvl))
    return ['auto', ...filtered]
  }
  const entry = MODEL_THINKING_SUPPORT[key]
  return entry ? entry.levels : ['auto']
}

export interface TaskModelAssignment {
  primary: string
  fallbacks: string[]
  thinking_level?: ThinkingLevel
  provider?: AiProviderChoice
}

export interface TaskModelsResponse {
  tasks: Record<TaskModelKey, TaskModelAssignment>
  available_models: string[]
  display_names?: Record<string, string>
  model_thinking_support?: Record<string, ThinkingLevel[]>
}

export interface TaskModelProfile {
  id: string
  name: string
  is_builtin: boolean
  is_protected: boolean
  tasks: Record<TaskModelKey, TaskModelAssignment>
}

export interface TaskModelProfilesResponse {
  active_profile_id: string
  profiles: TaskModelProfile[]
  available_models: string[]
  display_names?: Record<string, string>
  model_thinking_support?: Record<string, ThinkingLevel[]>
}

export interface TranslateTitlesResponse {
  volume_id: number
  updated_count: number
  skipped_count: number
  used_slot: string | null
  items: Array<{
    chapter_id: number
    chapter_index: number
    title: string
    translated_title: string
  }>
}

export const TASK_MODEL_META: Array<{
  key: TaskModelKey
  label: string
  desc: string
}> = [
  {
    key: 'translate_main',
    label: 'Dịch chương chính',
    desc: 'Tác vụ trọng tâm cần văn phong mượt mà (nên chọn Model mạnh)',
  },
  {
    key: 'glossary_translate',
    label: 'Dịch kho thuật ngữ',
    desc: 'Dịch hàng loạt từng đợt từ mới có đối soát thiếu từ',
  },
  {
    key: 'continuity_map',
    label: 'Phân tích từng chương',
    desc: 'Đọc từng chương để nhận diện nhân vật và cách xưng hô',
  },
  {
    key: 'continuity_reduce',
    label: 'Tổng hợp cả tập',
    desc: 'Gom dữ liệu toàn tập, tóm tắt cốt truyện và tiến triển quan hệ',
  },
  {
    key: 'sensitive_scan',
    label: 'Quét từ nhạy cảm',
    desc: 'Tìm các cụm từ dễ bị bộ lọc an toàn chặn để thay thế nhẹ nhàng',
  },
  {
    key: 'proofread_retranslate',
    label: 'Dịch lại đoạn bôi đen',
    desc: 'Trau chuốt đoạn ngắn khi hiệu đính bản dịch',
  },
]

export interface ReferenceFileItem {
  id: number
  pack_name: string
  filename: string
  size_bytes: number
  estimated_tokens: number
  use_in_summary: boolean
  use_in_translate: boolean
  is_active: boolean
  created_at: string
  updated_at: string
}

export interface ReferenceFileDetail extends ReferenceFileItem {
  content: string
}

// ---------- Batch D: Model Discovery, Live Probe & Web Translation ----------

export interface DiscoveredModelItem {
  id: string
  display_name: string
  description: string
  input_token_limit: number | null
  output_token_limit: number | null
}

export interface ModelDiscoverResponse {
  key_used: string
  models: DiscoveredModelItem[]
}

export interface ModelTestResponse {
  ok: boolean
  model: string
  key_used: string
  latency_ms: number
  reply_preview: string
  error: string | null
}

export interface WebPromptTokenBreakdown {
  core_xml_tokens: number
  reference_tokens: number
  book_context_tokens: number
  chapter_tokens: number
  overhead_tokens: number
  reference_files_used: string[]
  core_profile: string
}

export interface WebPromptResponse {
  chapter_id: number
  chapter_index: number
  chapter_title: string
  mode: string
  system_instruction: string
  user_prompt: string
  combined_prompt: string
  protected_images: string[]
  using_masked_text: boolean
  pre_masked_count: number
  source_chars: number
  estimated_tokens: number
  split_part?: string
  total_paragraphs?: number
  token_breakdown?: WebPromptTokenBreakdown
}

export interface WebImportTranslationResponse {
  chapter_id: number
  chapter_index: number
  status: string
  char_ratio: number
  translated_chars: number
  restored_images_count: number
  missing_images_count: number
  extracted_title?: string
  title_updated?: boolean
  marker_parsed?: boolean
}

// ---------- Batch H: Centralized Background Jobs & Hán-Việt Standardization ----------

export type BackgroundJobType =
  | 'glossary_translate'
  | 'glossary_translate_selected'
  | 'glossary_fix_han_viet'
  | 'continuity_map'
  | 'continuity_reduce'
  | 'translate_volume'
  | 'prompt_suggest'

export type BackgroundJobStatus = 'running' | 'completed' | 'failed' | 'stopped'

export interface BackgroundJobItem {
  job_id: string
  job_type: BackgroundJobType
  title: string
  series_id: number | null
  volume_id: number | null
  status: BackgroundJobStatus
  progress_current: number
  progress_total: number
  message: string
  started_at: number
  finished_at: number | null
  error: string | null
  result: Record<string, unknown> | null
}

export interface ActiveJobsResponse {
  running: BackgroundJobItem[]
  recent: BackgroundJobItem[]
  total_running: number
}

export interface FixHanVietResponse {
  series_id: number
  total_scanned: number
  title_cased_count: number
  cjk_found_count: number
  cjk_fixed_count: number
  cjk_cleared_count: number
  used_slots: string[]
}

// ---------- Batch O: Unified Shell, Global Search, AI Logs & Notification Center ----------

export type SearchScope = 'translated' | 'raw' | 'both'

export interface VolumeSearchMatch {
  side: 'translated' | 'raw'
  line_number: number
  col_start: number
  col_end: number
  match_start: number
  match_end: number
  line_text: string
  matched_text: string
}

export interface VolumeSearchChapterGroup {
  chapter_id: number
  chapter_index: number
  title: string
  translated_title?: string
  match_count: number
  truncated: boolean
  matches: VolumeSearchMatch[]
}

export interface VolumeSearchResponse {
  volume_id: number
  query: string
  scope: SearchScope
  total_matches: number
  chapters_matched: number
  chapters: VolumeSearchChapterGroup[]
}

export interface ProofreadJumpTarget {
  chapterId: number
  side: 'translated' | 'raw'
  lineNumber: number
  colStart?: number
  colEnd?: number
  matchStart: number
  matchEnd: number
  imageFilename?: string
  token: number
}

export interface ProofreadGlobalSearchSeed {
  side: 'translated' | 'raw'
  text: string
  nonce: number
}

export type BulkQuoteTransformScope = 'volume' | 'series'
export type QuoteTransformKind =
  | 'double_to_curly'
  | 'curly_to_double'
  | 'single_to_curly'
  | 'curly_to_single'
  | 'jp_to_curly'

export interface BulkQuoteTransformResponse {
  scope: BulkQuoteTransformScope
  kind: QuoteTransformKind
  chapters_scanned: number
  chapters_modified: number
  replacements_count: number
}

export type AiLogCategory = 'translate' | 'glossary' | 'continuity'

export interface AiLogEntry {
  id: string
  ts: string
  epoch: number
  category: AiLogCategory
  level: 'info' | 'success' | 'warn' | 'error'
  message: string
  job_id: string | null
  job_type: string | null
  series_id: number | null
  volume_id: number | null
  chapter_index: number | null
  slot: string | null
}

export interface AiLogsResponse {
  logs: AiLogEntry[]
  total: number
}

export interface GlobalSaveState {
  status: 'idle' | 'saved' | 'saving' | 'dirty' | 'error'
  label?: string
  onSaveNow?: () => void
}

export interface AppNotification {
  id: string
  dedupeKey?: string
  level: 'info' | 'success' | 'warning' | 'error'
  title: string
  message: string
  createdAt: number
  read: boolean
  actionLabel?: string
  onAction?: () => void
}

export const TAB_HEADER_META: Record<
  NavSection,
  { title: string; subtitle: string }
> = {
  dashboard: {
    title: 'Quản lý truyện',
    subtitle: 'Quản lý bộ truyện, tập truyện, nhập bản gốc và theo dõi tiến độ.',
  },
  chapters: {
    title: 'Kho chương',
    subtitle: 'Quản lý danh sách chương, kho ảnh, tách gộp và nhập bản dịch có sẵn.',
  },
  glossary: {
    title: 'Thuật ngữ',
    subtitle: 'Đếm từ theo tập, dịch thuật ngữ và duyệt nhất quán toàn truyện.',
  },
  characters: {
    title: 'Nhân vật và Xưng hô',
    subtitle: 'Phân tích nhân vật, duyệt xưng hô và theo dõi biến động quan hệ.',
  },
  translate: {
    title: 'Dịch thuật',
    subtitle: 'Dịch hàng loạt tự động hoặc tạo gói ngữ cảnh để dịch qua Web.',
  },
  proofread: {
    title: 'Hiệu đính',
    subtitle: 'Đối chiếu song song Bản gốc – Bản dịch, biên tập và xuất bản.',
  },
  guide: {
    title: 'Hướng dẫn',
    subtitle: 'Hướng dẫn quy trình dịch, phím tắt và giải thích các chế độ.',
  },
  settings: {
    title: 'Cài đặt',
    subtitle: 'Thiết lập giao diện, Model & API, Prompt mẫu và tài liệu tham chiếu.',
  },
}

// ---------- Batch S: AI Sources, Antigravity CLI, Prompt Suggest & LAN ----------

export interface AiSourcesConfig {
  default_provider: ActiveAiProvider
  gemini_max_output_tokens: number
  agy_path: string
  agy_reasoning: 'auto' | 'low' | 'medium' | 'high'
  agy_timeout_sec: number
  agy_retries: number
  web_ai_url: string
  web_file_threshold_chars: number
  web_file_attach_instruction: string
}

export interface AgyStatusResponse {
  installed: boolean
  binary_path: string
  version: string
  authenticated: boolean
  models: string[]
  error: string | null
}

export interface PromptSuggestRequest {
  volume_id?: number | null
  sample_text?: string | null
  source_lang?: SourceLang | null
  genre_hint?: string
  model_override?: string | null
  thinking_level?: ThinkingLevel | null
  provider_override?: ActiveAiProvider | null
}

export interface PromptSuggestResponse {
  suggested_name: string
  description: string
  role_prompt: string
  task_prompt: string
  style_prompt: string
  used_slot: string
  sample_chapters_used?: Array<{
    chapter_index: number
    title: string
    pure_chars: number
    reason: string
  }>
}

// ---------- Batch V: Undo, NLP Dict, Replace History & .docx Translation Import ----------

export interface GlossaryUndoResponse {
  action: string
  restored: number
}

export interface NlpDictVersionItem {
  id: number
  custom_heads: string[]
  custom_stopwords: string[]
  note: string
  created_at: string
}

export interface NlpDictStateResponse {
  lang: SourceLang
  scope_key: string
  series_id: number | null
  custom_heads: string[]
  custom_stopwords: string[]
  current_version_id: number | null
  versions: NlpDictVersionItem[]
}

export interface ReplaceHistoryItem {
  id: number
  volume_id: number
  scope: SearchScope
  find_text: string
  replace_text: string
  chapters_affected: number
  total_matches: number
  created_at: string
}

export interface ReplaceHistoryListResponse {
  volume_id: number
  items: ReplaceHistoryItem[]
}

export interface ReplaceUndoResponse {
  history_id: number
  volume_id: number
  restored_chapters: number
}

export interface DocxTranslationSectionItem {
  section_index: number
  title: string
  char_count: number
  preview: string
  content: string
  is_preamble?: boolean
}

export interface DocxTranslationRawChapterItem {
  chapter_id: number
  chapter_index: number
  title: string
  raw_text_chars: number
  is_image_only: boolean
  is_continuation?: boolean
  include_in_toc?: boolean
  is_auxiliary?: boolean
  group_id?: number
  group_size?: number
  part_in_group?: number
  has_existing_translation: boolean
}

export interface DocxTranslationPairSuggestion {
  chapter_id: number
  chapter_index: number
  section_index: number | null
  split_part: string
  translated_title?: string
  translated_text: string
  translated_chars: number
  char_ratio?: number
  note: string
}

export interface DocxTranslationPreviewResponse {
  volume_id: number
  filename: string
  source_lang?: SourceLang | string
  file_format?: string
  keep_preamble?: boolean
  sections: DocxTranslationSectionItem[]
  raw_chapters: DocxTranslationRawChapterItem[]
  suggested_pairs: DocxTranslationPairSuggestion[]
  skipped_image_chapters: number
  used_proportional_split: boolean
}

export interface DocxTranslationCommitResponse {
  volume_id: number
  updated_chapters: number
  skipped_empty: number
}

// ---------- Batch W: Volume Image Shelf ----------

export type ImageSide = 'raw' | 'translated'
export type ImageOrientation = 'portrait' | 'landscape' | 'square'

export interface VolumeImageItem {
  id: number
  volume_id: number
  chapter_id: number | null
  chapter_index: number | null
  volume_number: number
  image_seq_in_chapter: number
  display_label: string
  side: ImageSide
  filename: string
  original_name: string
  url: string
  markdown_tag: string
  display_order: number
  width: number
  height: number
  orientation: ImageOrientation
  mime_type: string
  file_size: number
  caption: string
  used_in_chapters: number[]
  used_in_raw_chapters?: number[]
  used_in_tr_chapters?: number[]
  created_at: string
}

export interface VolumeImageListResponse {
  volume_id: number
  volume_number: number
  total: number
  raw_count: number
  translated_count: number
  unused_count: number
  items: VolumeImageItem[]
}

export interface VolumeImageDeleteResponse {
  deleted_id: number
  filename: string
  volume_id: number
}

export interface LanSettingsResponse {
  enabled: boolean
  pin: string
  lan_urls: string[]
  primary_url: string
  qr_svg: string
  port: number
}

export interface LanAuthStatusResponse {
  is_loopback: boolean
  lan_enabled: boolean
  authenticated: boolean
  requires_pin: boolean
}
