import axios from 'axios'
import type {
  ApiKeyItem,
  ApplyMasksResponse,
  ChapterDetail,
  ChapterProofreadData,
  ChapterSummary,
  CharacterAppearance,
  CharacterWithState,
  ContinuityStatus,
  DebugContextResponse,
  FindReplaceResponse,
  GlossaryExtractResponse,
  GlossaryImportResponse,
  GlossaryListResponse,
  GlossaryStatus,
  GlossaryTerm,
  HealthInfo,
  HybridConfig,
  ModelConfig,
  PromptPreset,
  PromptPresetPayload,
  QuotaStatusResponse,
  RelationshipItem,
  RetranslateSelectionResponse,
  SensitiveMaskItem,
  SensitiveScanResponse,
  Series,
  SeriesPayload,
  SplitMode,
  TranslateStatusResponse,
  TranslationMode,
  Volume,
  VolumeImportResponse,
  VolumePayload,
} from '../types'

const baseURL = import.meta.env.VITE_API_BASE_URL || ''

export const http = axios.create({
  baseURL,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
})

export function isRequestCanceled(err: unknown): boolean {
  if (axios.isCancel(err)) return true
  if (err && typeof err === 'object') {
    const e = err as { name?: string; code?: string }
    if (e.name === 'CanceledError' || e.name === 'AbortError' || e.code === 'ERR_CANCELED') {
      return true
    }
  }
  return false
}

export function extractErrorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const detail = err.response?.data?.detail
    if (typeof detail === 'string') return detail
    if (Array.isArray(detail) && detail.length > 0) {
      const first = detail[0] as { msg?: string }
      if (first?.msg) return first.msg
    }
    return err.message || 'Lỗi kết nối máy chủ.'
  }
  if (err instanceof Error) return err.message
  return 'Đã xảy ra lỗi không xác định.'
}

// ---------- Health ----------

export async function fetchHealth(): Promise<HealthInfo> {
  const { data } = await http.get<HealthInfo>('/api/health')
  return data
}

// ---------- Series & Volumes ----------

export async function fetchSeriesList(): Promise<Series[]> {
  const { data } = await http.get<Series[]>('/api/series')
  return data
}

export async function createSeries(payload: SeriesPayload): Promise<Series> {
  const { data } = await http.post<Series>('/api/series', payload)
  return data
}

export async function updateSeries(
  id: number,
  payload: Partial<SeriesPayload>,
): Promise<Series> {
  const { data } = await http.put<Series>(`/api/series/${id}`, payload)
  return data
}

export async function deleteSeries(id: number): Promise<void> {
  await http.delete(`/api/series/${id}`)
}

export async function fetchVolumes(seriesId: number): Promise<Volume[]> {
  const { data } = await http.get<Volume[]>(`/api/series/${seriesId}/volumes`)
  return data
}

export async function createVolume(
  seriesId: number,
  payload: VolumePayload,
): Promise<Volume> {
  const { data } = await http.post<Volume>(
    `/api/series/${seriesId}/volumes`,
    payload,
  )
  return data
}

export async function updateVolume(
  volumeId: number,
  payload: Partial<VolumePayload>,
): Promise<Volume> {
  const { data } = await http.put<Volume>(`/api/volumes/${volumeId}`, payload)
  return data
}

export async function deleteVolume(volumeId: number): Promise<void> {
  await http.delete(`/api/volumes/${volumeId}`)
}

// ---------- Settings: API Keys ----------

export async function fetchApiKeys(): Promise<ApiKeyItem[]> {
  const { data } = await http.get<ApiKeyItem[]>('/api/settings/api-keys')
  return data
}

export async function createApiKey(payload: {
  name: string
  api_key: string
  is_active?: boolean
}): Promise<ApiKeyItem> {
  const { data } = await http.post<ApiKeyItem>('/api/settings/api-keys', payload)
  return data
}

export async function updateApiKey(
  id: number,
  payload: { name?: string; api_key?: string; is_active?: boolean },
): Promise<ApiKeyItem> {
  const { data } = await http.patch<ApiKeyItem>(
    `/api/settings/api-keys/${id}`,
    payload,
  )
  return data
}

export async function deleteApiKey(id: number): Promise<void> {
  await http.delete(`/api/settings/api-keys/${id}`)
}

// ---------- Settings: Models ----------

export async function fetchModelConfig(): Promise<ModelConfig> {
  const { data } = await http.get<ModelConfig>('/api/settings/models')
  return data
}

export async function updateModelConfig(
  payload: Partial<ModelConfig> & { models: string[] },
): Promise<ModelConfig> {
  const { data } = await http.put<ModelConfig>('/api/settings/models', payload)
  return data
}

export async function fetchModelThinkingOverrides(): Promise<
  import('../types').ModelThinkingOverridesResponse
> {
  const { data } = await http.get<
    import('../types').ModelThinkingOverridesResponse
  >('/api/settings/model-thinking')
  return data
}

export async function updateModelThinkingOverrides(
  overrides: Record<string, string[]>,
): Promise<import('../types').ModelThinkingOverridesResponse> {
  const { data } = await http.put<
    import('../types').ModelThinkingOverridesResponse
  >('/api/settings/model-thinking', { overrides })
  return data
}

// ---------- Settings: Quota ----------

export async function fetchQuotaStatus(): Promise<QuotaStatusResponse> {
  const { data } = await http.get<QuotaStatusResponse>('/api/settings/quota')
  return data
}

export async function resetQuota(slotId?: string): Promise<void> {
  await http.post('/api/settings/quota/reset', {
    slot_id: slotId ?? null,
  })
}

// ---------- Prompt Presets ----------

export async function fetchPresets(): Promise<PromptPreset[]> {
  const { data } = await http.get<PromptPreset[]>('/api/presets')
  return data
}

export async function createPreset(
  payload: PromptPresetPayload,
): Promise<PromptPreset> {
  const { data } = await http.post<PromptPreset>('/api/presets', payload)
  return data
}

export async function updatePreset(
  id: number,
  payload: Partial<PromptPresetPayload>,
): Promise<PromptPreset> {
  const { data } = await http.put<PromptPreset>(`/api/presets/${id}`, payload)
  return data
}

export async function deletePreset(id: number): Promise<void> {
  await http.delete(`/api/presets/${id}`)
}

export async function seedDefaultPresets(): Promise<{
  inserted: number
  presets: PromptPreset[]
}> {
  const { data } = await http.post<{
    inserted: number
    presets: PromptPreset[]
  }>('/api/presets/seed-defaults')
  return data
}

// ---------- Phase 2: Chapters & Book Import ----------

export async function importVolumeBook(
  volumeId: number,
  file: File,
  options: {
    split_mode: SplitMode
    keep_furigana: boolean
    chunk_min?: number
    chunk_max?: number
    replace_existing?: boolean
    auto_split_long?: boolean
    long_chapter_threshold?: number
  },
): Promise<VolumeImportResponse> {
  const form = new FormData()
  form.append('file', file)
  form.append('split_mode', options.split_mode)
  form.append('keep_furigana', String(options.keep_furigana))
  form.append('chunk_min', String(options.chunk_min ?? 4000))
  form.append('chunk_max', String(options.chunk_max ?? 5000))
  form.append('replace_existing', String(options.replace_existing ?? true))
  form.append('auto_split_long', String(options.auto_split_long ?? true))
  form.append(
    'long_chapter_threshold',
    String(options.long_chapter_threshold ?? 5000),
  )

  const { data } = await http.post<VolumeImportResponse>(
    `/api/volumes/${volumeId}/import`,
    form,
    { headers: { 'Content-Type': 'multipart/form-data' } },
  )
  return data
}

export async function fetchVolumeChapters(
  volumeId: number,
  options?: { signal?: AbortSignal },
): Promise<ChapterSummary[]> {
  const { data } = await http.get<ChapterSummary[]>(
    `/api/volumes/${volumeId}/chapters`,
    { signal: options?.signal },
  )
  return data
}

export async function fetchChapterDetail(
  chapterId: number,
): Promise<ChapterDetail> {
  const { data } = await http.get<ChapterDetail>(`/api/chapters/${chapterId}`)
  return data
}

export async function createManualChapter(
  volumeId: number,
  payload: {
    title?: string
    raw_text: string
    insert_after_index?: number | null
  },
): Promise<ChapterSummary> {
  const { data } = await http.post<ChapterSummary>(
    `/api/volumes/${volumeId}/chapters`,
    payload,
  )
  return data
}

export async function updateChapter(
  chapterId: number,
  payload: {
    title?: string
    translated_title?: string
    is_continuation?: boolean
    include_in_toc?: boolean
    raw_text?: string
  },
): Promise<ChapterSummary> {
  const { data } = await http.patch<ChapterSummary>(
    `/api/chapters/${chapterId}`,
    payload,
  )
  return data
}

export async function deleteSingleChapter(
  chapterId: number,
): Promise<{ deleted_chapter_id: number; remaining_chapters: number }> {
  const { data } = await http.delete<{
    deleted_chapter_id: number
    remaining_chapters: number
  }>(`/api/chapters/${chapterId}`)
  return data
}

export async function mergeChapterNext(chapterId: number): Promise<{
  merged_chapter_id: number
  deleted_chapter_id: number
  chapter_index: number
  title: string
  raw_chars: number
  translated_chars?: number
  total_chapters: number
}> {
  const { data } = await http.post(`/api/chapters/${chapterId}/merge-next`)
  return data
}

export async function splitChapterAtOffset(
  chapterId: number,
  payload: {
    split_offset: number
    second_title?: string
    translated_split_offset?: number | null
    mark_continuation?: boolean
  },
): Promise<{
  first_chapter_id: number
  second_chapter_id: number
  first_chapter_index: number
  second_chapter_index: number
  total_chapters: number
}> {
  const { data } = await http.post(`/api/chapters/${chapterId}/split`, payload)
  return data
}

export async function translateVolumeChapterTitles(
  volumeId: number,
  options?: {
    overwrite?: boolean
    model_override?: string | null
    thinking_level?: import('../types').ThinkingLevel | null
  },
): Promise<import('../types').TranslateTitlesResponse> {
  const { data } = await http.post<import('../types').TranslateTitlesResponse>(
    `/api/volumes/${volumeId}/translate-titles`,
    {
      overwrite: Boolean(options?.overwrite),
      model_override: options?.model_override || null,
      thinking_level: options?.thinking_level || null,
    },
  )
  return data
}

// ---------- Phase 2: Master Glossary ----------

export async function extractVolumeGlossary(
  volumeId: number,
  minFreq = 1,
): Promise<GlossaryExtractResponse> {
  const { data } = await http.post<GlossaryExtractResponse>(
    `/api/volumes/${volumeId}/glossary/extract`,
    { min_freq: minFreq },
  )
  return data
}

export async function translateNewGlossaryTerms(
  seriesId: number,
  options?: {
    volume_id?: number | null
    batch_size?: number
    max_rounds?: number
    model_override?: string | null
    thinking_level?: import('../types').ThinkingLevel | null
  },
): Promise<import('../types').BackgroundJobItem> {
  const { data } = await http.post<import('../types').BackgroundJobItem>(
    `/api/series/${seriesId}/glossary/translate-new`,
    {
      volume_id: options?.volume_id ?? null,
      batch_size: options?.batch_size ?? 400,
      max_rounds: options?.max_rounds ?? 3,
      model_override: options?.model_override || null,
      thinking_level: options?.thinking_level || null,
    },
  )
  return data
}

export async function fixSeriesHanVietApi(
  seriesId: number,
  modelOverride?: string | null,
  thinkingLevel?: import('../types').ThinkingLevel | null,
): Promise<import('../types').BackgroundJobItem> {
  const { data } = await http.post<import('../types').BackgroundJobItem>(
    `/api/series/${seriesId}/glossary/fix-han-viet`,
    { model_override: modelOverride || null, thinking_level: thinkingLevel || null },
  )
  return data
}

export async function fetchGlossary(
  seriesId: number,
  params?: {
    volume_id?: number | null
    status?: GlossaryStatus | null
    term_type?: string | null
    min_freq?: number | null
    max_freq?: number | null
    missing_vi?: boolean
    missing_han_viet?: boolean
    first_seen_vol?: number | null
    search?: string
    sort_by?: import('../types').GlossarySortBy
    sort_dir?: import('../types').SortDir
    limit?: number
    offset?: number
    signal?: AbortSignal
  },
): Promise<GlossaryListResponse> {
  const query: Record<string, string | number | boolean> = {}
  if (params?.volume_id) query.volume_id = params.volume_id
  if (params?.status) query.status = params.status
  if (params?.term_type) query.term_type = params.term_type
  if (params?.min_freq && params.min_freq > 1) query.min_freq = params.min_freq
  if (params?.max_freq && params.max_freq >= 1) query.max_freq = params.max_freq
  if (params?.missing_vi) query.missing_vi = true
  if (params?.missing_han_viet) query.missing_han_viet = true
  if (
    params?.first_seen_vol !== undefined &&
    params?.first_seen_vol !== null
  ) {
    query.first_seen_vol = params.first_seen_vol
  }
  if (params?.search?.trim()) query.search = params.search.trim()
  if (params?.sort_by) query.sort_by = params.sort_by
  if (params?.sort_dir) query.sort_dir = params.sort_dir
  if (params?.limit !== undefined) query.limit = params.limit
  if (params?.offset && params.offset > 0) query.offset = params.offset

  const { data } = await http.get<GlossaryListResponse>(
    `/api/series/${seriesId}/glossary`,
    { params: query, signal: params?.signal },
  )
  return data
}

export async function createGlossaryTerm(
  seriesId: number,
  payload: {
    source_term: string
    vi_term?: string
    reading?: string
    han_viet?: string
    english_meaning?: string
    term_type?: string
    status?: GlossaryStatus
    first_seen_vol?: number
  },
): Promise<GlossaryTerm> {
  const { data } = await http.post<GlossaryTerm>(
    `/api/series/${seriesId}/glossary`,
    payload,
  )
  return data
}

export async function updateGlossaryTerm(
  termId: number,
  payload: Partial<
    Pick<
      GlossaryTerm,
      | 'vi_term'
      | 'reading'
      | 'han_viet'
      | 'english_meaning'
      | 'term_type'
      | 'status'
    >
  > & { sync_character?: boolean },
): Promise<GlossaryTerm> {
  const { data } = await http.patch<GlossaryTerm>(
    `/api/glossary/${termId}`,
    payload,
  )
  return data
}

export async function deleteGlossaryTerm(termId: number): Promise<void> {
  await http.delete(`/api/glossary/${termId}`)
}

export async function bulkUpdateGlossaryStatus(
  selection: import('../types').GlossaryBulkSelectionPayload,
  status: GlossaryStatus,
): Promise<{ updated: number; undo_token?: string | null }> {
  const { data } = await http.post<{ updated: number; undo_token?: string | null }>(
    '/api/glossary/bulk-status',
    { ...selection, status },
  )
  return data
}

export async function bulkUpdateGlossaryType(
  selection: import('../types').GlossaryBulkSelectionPayload,
  termType: string,
): Promise<{ updated: number; undo_token?: string | null }> {
  const { data } = await http.post<{ updated: number; undo_token?: string | null }>(
    '/api/glossary/bulk-type',
    { ...selection, term_type: termType },
  )
  return data
}

export async function bulkDeleteGlossaryTerms(
  selection: import('../types').GlossaryBulkSelectionPayload,
): Promise<{ deleted: number; undo_token?: string | null }> {
  const { data } = await http.post<{ deleted: number; undo_token?: string | null }>(
    '/api/glossary/bulk-delete',
    selection,
  )
  return data
}

export async function undoGlossaryAction(
  undoToken: string,
): Promise<import('../types').GlossaryUndoResponse> {
  const { data } = await http.post<import('../types').GlossaryUndoResponse>(
    `/api/glossary/undo/${encodeURIComponent(undoToken)}`,
  )
  return data
}

export async function fetchNlpDict(
  lang: import('../types').SourceLang,
  seriesId?: number | null,
): Promise<import('../types').NlpDictStateResponse> {
  const params: Record<string, unknown> = { lang }
  if (seriesId !== undefined && seriesId !== null) params.series_id = seriesId
  const { data } = await http.get<import('../types').NlpDictStateResponse>(
    '/api/nlp-dict',
    { params },
  )
  return data
}

export async function saveNlpDict(payload: {
  lang: import('../types').SourceLang
  series_id?: number | null
  custom_heads: string[]
  custom_stopwords: string[]
  note?: string
}): Promise<import('../types').NlpDictStateResponse> {
  const { data } = await http.put<import('../types').NlpDictStateResponse>(
    '/api/nlp-dict',
    payload,
  )
  return data
}

export async function rollbackNlpDict(payload: {
  lang: import('../types').SourceLang
  series_id?: number | null
  version_id?: number | null
  to_default?: boolean
}): Promise<import('../types').NlpDictStateResponse> {
  const { data } = await http.post<import('../types').NlpDictStateResponse>(
    '/api/nlp-dict/rollback',
    payload,
  )
  return data
}

export async function translateSelectedGlossaryTerms(
  seriesId: number,
  payload: {
    term_ids?: number[]
    apply_to_filter?: boolean
    filter?: import('../types').GlossaryFilterCriteria | null
    exclude_ids?: number[]
    batch_size?: number
    max_rounds?: number
    model_override?: string | null
    thinking_level?: import('../types').ThinkingLevel | null
  },
): Promise<import('../types').BackgroundJobItem> {
  const { data } = await http.post<import('../types').BackgroundJobItem>(
    `/api/series/${seriesId}/glossary/translate-selected`,
    {
      term_ids: payload.term_ids ?? [],
      apply_to_filter: payload.apply_to_filter ?? false,
      filter: payload.filter ?? null,
      exclude_ids: payload.exclude_ids ?? [],
      batch_size: payload.batch_size ?? 400,
      max_rounds: payload.max_rounds ?? 3,
      model_override: payload.model_override || null,
      thinking_level: payload.thinking_level || null,
    },
  )
  return data
}

export async function previewGlossaryImport(
  seriesId: number,
  file: File,
): Promise<import('../types').GlossaryImportPreviewResponse> {
  const form = new FormData()
  form.append('file', file)
  const { data } = await http.post<
    import('../types').GlossaryImportPreviewResponse
  >(`/api/series/${seriesId}/glossary/import-preview`, form, {
    headers: { 'Content-Type': 'multipart/form-data' },
  })
  return data
}

export async function importGlossaryFile(
  seriesId: number,
  file: File,
  options?: {
    default_status?: GlossaryStatus | 'keep'
    duplicate_mode?: import('../types').GlossaryDuplicateMode
    default_first_seen_vol?: number
    force_default_status?: boolean
    preserve_file_status?: boolean
    column_mapping?: Record<string, number | null> | null
    has_header?: boolean
  },
): Promise<GlossaryImportResponse> {
  const form = new FormData()
  form.append('file', file)
  form.append('default_status', options?.default_status ?? 'approved')
  form.append('duplicate_mode', options?.duplicate_mode ?? 'upsert')
  form.append(
    'default_first_seen_vol',
    String(options?.default_first_seen_vol ?? 0),
  )
  form.append(
    'force_default_status',
    String(options?.force_default_status ?? true),
  )
  form.append(
    'preserve_file_status',
    String(options?.preserve_file_status ?? false),
  )
  if (options?.column_mapping) {
    form.append('column_mapping_json', JSON.stringify(options.column_mapping))
  }
  if (options?.has_header !== undefined) {
    form.append('has_header', String(options.has_header))
  }
  const { data } = await http.post<GlossaryImportResponse>(
    `/api/series/${seriesId}/glossary/import`,
    form,
    { headers: { 'Content-Type': 'multipart/form-data' } },
  )
  return data
}

export function getGlossaryExportUrl(
  seriesId: number,
  fmt: 'tsv' | 'csv',
  filter?: import('../types').GlossaryFilterCriteria | null,
): string {
  const sp = new URLSearchParams({ format: fmt })
  if (filter?.volume_id) sp.set('volume_id', String(filter.volume_id))
  if (filter?.status) sp.set('status', filter.status)
  if (filter?.term_type) sp.set('term_type', filter.term_type)
  if (filter?.min_freq && filter.min_freq > 1) {
    sp.set('min_freq', String(filter.min_freq))
  }
  if (filter?.max_freq && filter.max_freq >= 1) {
    sp.set('max_freq', String(filter.max_freq))
  }
  if (filter?.missing_vi) sp.set('missing_vi', 'true')
  if (filter?.missing_han_viet) sp.set('missing_han_viet', 'true')
  if (
    filter?.first_seen_vol !== undefined &&
    filter?.first_seen_vol !== null
  ) {
    sp.set('first_seen_vol', String(filter.first_seen_vol))
  }
  if (filter?.search?.trim()) sp.set('search', filter.search.trim())
  return `${baseURL}/api/series/${seriesId}/glossary/export?${sp.toString()}`
}

// ---------- Phase 3: Continuity, Characters & Relationships ----------

export async function fetchContinuityStatus(
  volumeId: number,
  options?: { signal?: AbortSignal },
): Promise<ContinuityStatus> {
  const { data } = await http.get<ContinuityStatus>(
    `/api/volumes/${volumeId}/continuity/status`,
    { signal: options?.signal },
  )
  return data
}

export async function runMapPhaseApi(
  volumeId: number,
  forceRerun = false,
  modelOverride?: string | null,
  thinkingLevel?: import('../types').ThinkingLevel | null,
): Promise<import('../types').BackgroundJobItem> {
  const { data } = await http.post<import('../types').BackgroundJobItem>(
    `/api/volumes/${volumeId}/continuity/map`,
    {
      force_rerun: forceRerun,
      model_override: modelOverride || null,
      thinking_level: thinkingLevel || null,
    },
  )
  return data
}

export async function runReducePhaseApi(
  volumeId: number,
  skipAiSummary = false,
  modelOverride?: string | null,
  thinkingLevel?: import('../types').ThinkingLevel | null,
): Promise<import('../types').BackgroundJobItem> {
  const { data } = await http.post<import('../types').BackgroundJobItem>(
    `/api/volumes/${volumeId}/continuity/reduce`,
    {
      skip_ai_summary: skipAiSummary,
      model_override: modelOverride || null,
      thinking_level: thinkingLevel || null,
    },
  )
  return data
}

// ---------- Batch H: Centralized Background Jobs ----------

export async function fetchActiveJobs(): Promise<
  import('../types').ActiveJobsResponse
> {
  const { data } = await http.get<import('../types').ActiveJobsResponse>(
    '/api/jobs/active',
  )
  return data
}

export async function fetchAiLogs(params?: {
  category?: 'all' | import('../types').AiLogCategory
  series_id?: number | null
  volume_id?: number | null
}): Promise<import('../types').AiLogsResponse> {
  const query: Record<string, unknown> = {}
  if (params?.category) query.category = params.category
  if (params?.series_id) query.series_id = params.series_id
  if (params?.volume_id) query.volume_id = params.volume_id
  const { data } = await http.get<import('../types').AiLogsResponse>(
    '/api/jobs/logs',
    { params: query },
  )
  return data
}

export async function clearAiLogsApi(params?: {
  category?: 'all' | import('../types').AiLogCategory
  volume_id?: number | null
}): Promise<{ ok: boolean; cleared: number }> {
  const query: Record<string, unknown> = {}
  if (params?.category) query.category = params.category
  if (params?.volume_id) query.volume_id = params.volume_id
  const { data } = await http.post<{ ok: boolean; cleared: number }>(
    '/api/jobs/clear-logs',
    undefined,
    { params: query },
  )
  return data
}

export async function fetchJobDetail(
  jobId: string,
): Promise<import('../types').BackgroundJobItem> {
  const { data } = await http.get<import('../types').BackgroundJobItem>(
    `/api/jobs/${jobId}`,
  )
  return data
}

export async function fetchVolumeCharacters(
  volumeId: number,
  options?: { signal?: AbortSignal },
): Promise<CharacterWithState[]> {
  const { data } = await http.get<CharacterWithState[]>(
    `/api/volumes/${volumeId}/characters`,
    { signal: options?.signal },
  )
  return data
}

export async function createCharacter(
  seriesId: number,
  payload: {
    canonical_name: string
    display_name: string
    aliases: string[]
    archetype?: string
    default_pair?: string
    rtas_baseline?: number
    volume_id?: number
    appearance?: CharacterAppearance
  },
): Promise<CharacterWithState> {
  const { data } = await http.post<CharacterWithState>(
    `/api/series/${seriesId}/characters`,
    payload,
  )
  return data
}

export async function updateCharacter(
  characterId: number,
  payload: {
    canonical_name?: string
    display_name?: string
    aliases?: string[]
    archetype?: string
    default_pair?: string
    rtas_baseline?: number
    sync_glossary?: boolean
  },
): Promise<{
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
  synced_glossary_count?: number
}> {
  const { data } = await http.patch(`/api/characters/${characterId}`, payload)
  return data
}

export async function syncCharactersFromGlossary(
  seriesId: number,
): Promise<{ updated: number; total_characters: number }> {
  const { data } = await http.post<{
    updated: number
    total_characters: number
  }>(`/api/series/${seriesId}/characters/sync-from-glossary`)
  return data
}

export async function deleteCharacter(characterId: number): Promise<void> {
  await http.delete(`/api/characters/${characterId}`)
}

export async function upsertVolumeCharacterState(
  volumeId: number,
  characterId: number,
  payload: {
    appearance?: CharacterAppearance
    subarc?: string
    current_state?: string
    notes?: string
  },
): Promise<void> {
  await http.put(
    `/api/volumes/${volumeId}/characters/${characterId}/state`,
    payload,
  )
}

export async function fetchRelationships(
  seriesId: number,
  options?: { volumeNumber?: number; signal?: AbortSignal },
): Promise<RelationshipItem[]> {
  const params: Record<string, unknown> = {}
  if (options?.volumeNumber !== undefined) {
    params.volume_number = options.volumeNumber
  }
  const { data } = await http.get<RelationshipItem[]>(
    `/api/series/${seriesId}/relationships`,
    { params, signal: options?.signal },
  )
  return data
}

export async function createRelationship(
  seriesId: number,
  payload: {
    source_char_id: number
    target_char_id: number
    valid_from_vol?: number
    pair_pronoun: string
    narrative_pronoun?: string
    condition_note?: string
    rtas_score?: number
    notes?: string
    evidence_quote?: string
    needs_review?: boolean
    is_locked?: boolean
    last_updated_vol?: number
  },
): Promise<RelationshipItem> {
  const { data } = await http.post<RelationshipItem>(
    `/api/series/${seriesId}/relationships`,
    payload,
  )
  return data
}

export async function updateRelationship(
  relId: number,
  payload: {
    pair_pronoun?: string
    narrative_pronoun?: string
    condition_note?: string
    rtas_score?: number
    notes?: string
    evidence_quote?: string
    needs_review?: boolean
    is_locked?: boolean
  },
): Promise<RelationshipItem> {
  const { data } = await http.patch<RelationshipItem>(
    `/api/relationships/${relId}`,
    payload,
  )
  return data
}

export async function approveRelationship(
  relId: number,
  payload: {
    pair_pronoun?: string
    narrative_pronoun?: string
    condition_note?: string
    notes?: string
    is_locked?: boolean
  },
): Promise<RelationshipItem> {
  const { data } = await http.post<RelationshipItem>(
    `/api/relationships/${relId}/approve`,
    payload,
  )
  return data
}

export async function resolveRelationshipProposal(
  relId: number,
  payload: {
    action: 'apply_from_vol' | 'update_all' | 'keep_old'
    pair_pronoun?: string
    narrative_pronoun?: string
    condition_note?: string
    rtas_score?: number
    notes?: string
    is_locked?: boolean
  },
): Promise<RelationshipItem> {
  const { data } = await http.post<RelationshipItem>(
    `/api/relationships/${relId}/resolve-proposal`,
    payload,
  )
  return data
}

export async function deleteRelationship(relId: number): Promise<void> {
  await http.delete(`/api/relationships/${relId}`)
}

export async function fetchContinuityXml(
  volumeId: number,
  options?: { signal?: AbortSignal },
): Promise<string> {
  const { data } = await http.get<string>(
    `/api/volumes/${volumeId}/continuity/xml`,
    { responseType: 'text', signal: options?.signal },
  )
  return data
}

export function getContinuityXmlDownloadUrl(volumeId: number): string {
  return `${baseURL}/api/volumes/${volumeId}/continuity/xml?download=true`
}

// ---------- Phase 4: Translation Engine & Sensitive Masks ----------

export async function fetchTranslateStatus(
  volumeId: number,
  options?: { signal?: AbortSignal },
): Promise<TranslateStatusResponse> {
  const { data } = await http.get<TranslateStatusResponse>(
    `/api/volumes/${volumeId}/translate/status`,
    { signal: options?.signal },
  )
  return data
}

export async function startTranslationJob(
  volumeId: number,
  payload: {
    start_chapter?: number | null
    end_chapter?: number | null
    chapter_ids?: number[] | null
    mode?: TranslationMode
    temperature?: number
    hybrid_config?: HybridConfig
    system_prompt_override?: string | null
    pre_mask?: boolean
    mature_mode?: boolean
    model_override?: string | null
    thinking_level?: import('../types').ThinkingLevel | null
    provider_override?: import('../types').ActiveAiProvider | null
    only_uncompleted?: boolean
    only_failed_or_blocked?: boolean
  },
): Promise<TranslateStatusResponse> {
  const { data } = await http.post<TranslateStatusResponse>(
    `/api/volumes/${volumeId}/translate/start`,
    payload,
  )
  return data
}

export async function clearTranslationLogs(
  volumeId: number,
): Promise<{ volume_id: number; cleared: boolean }> {
  const { data } = await http.post<{ volume_id: number; cleared: boolean }>(
    `/api/volumes/${volumeId}/translate/clear-logs`,
  )
  return data
}

export async function pauseTranslationJob(
  volumeId: number,
): Promise<TranslateStatusResponse> {
  const { data } = await http.post<TranslateStatusResponse>(
    `/api/volumes/${volumeId}/translate/pause`,
  )
  return data
}

export async function resumeTranslationJob(
  volumeId: number,
): Promise<TranslateStatusResponse> {
  const { data } = await http.post<TranslateStatusResponse>(
    `/api/volumes/${volumeId}/translate/resume`,
  )
  return data
}

export async function stopTranslationJob(
  volumeId: number,
  force = false,
): Promise<TranslateStatusResponse> {
  const { data } = await http.post<TranslateStatusResponse>(
    `/api/volumes/${volumeId}/translate/stop`,
    { force },
  )
  return data
}

export function getTranslateEventsUrl(volumeId: number): string {
  return `${baseURL}/api/volumes/${volumeId}/translate/events`
}

export async function retranslateSingleChapter(
  chapterId: number,
  payload?: {
    mode?: TranslationMode
    temperature?: number
    hybrid_config?: HybridConfig
    system_prompt_override?: string | null
    pre_mask?: boolean
    mature_mode?: boolean
    model_override?: string | null
    thinking_level?: import('../types').ThinkingLevel | null
    provider_override?: import('../types').ActiveAiProvider | null
  },
): Promise<{
  chapter_id: number
  chapter_index: number
  status: string
  used_slot: string | null
  char_ratio: number
  retried_with_fiction_context: boolean
  error_message: string | null
}> {
  const { data } = await http.post(
    `/api/chapters/${chapterId}/retranslate`,
    payload ?? {},
  )
  return data
}

export async function fetchChapterDebugContext(
  chapterId: number,
  params?: {
    mode?: TranslationMode
    use_glossary?: boolean
    use_characters?: boolean
    use_relationships?: boolean
    use_subarc?: boolean
    rolling_context_lines?: number
  },
): Promise<DebugContextResponse> {
  const { data } = await http.get<DebugContextResponse>(
    `/api/chapters/${chapterId}/debug-context`,
    { params },
  )
  return data
}

export async function fetchSensitiveMasks(
  seriesId: number,
): Promise<SensitiveMaskItem[]> {
  const { data } = await http.get<SensitiveMaskItem[]>('/api/masks', {
    params: { series_id: seriesId, include_global: true },
  })
  return data
}

export async function deleteSensitiveMask(maskId: number): Promise<void> {
  await http.delete(`/api/masks/${maskId}`)
}

export async function scanChapterSensitive(
  chapterId: number,
): Promise<SensitiveScanResponse> {
  const { data } = await http.post<SensitiveScanResponse>(
    `/api/chapters/${chapterId}/scan-sensitive`,
  )
  return data
}

export async function applyChapterMasks(
  chapterId: number,
  payload: {
    extra_masks: Array<{ raw_phrase: string; safe_replacement: string }>
    save_to_db: boolean
    scope: 'series' | 'global'
    clear_mask?: boolean
  },
): Promise<ApplyMasksResponse> {
  const { data } = await http.post<ApplyMasksResponse>(
    `/api/chapters/${chapterId}/apply-masks`,
    payload,
  )
  return data
}

// ---------- Phase 5: Proofreading & Publication Export ----------

export async function fetchChapterProofread(
  chapterId: number,
  options?: { signal?: AbortSignal; includeUnapproved?: boolean },
): Promise<ChapterProofreadData> {
  const { data } = await http.get<ChapterProofreadData>(
    `/api/chapters/${chapterId}/proofread`,
    {
      signal: options?.signal,
      params: options?.includeUnapproved
        ? { include_unapproved: true }
        : undefined,
    },
  )
  return data
}

export async function saveChapterTranslation(
  chapterId: number,
  translatedText: string,
  expectedUpdatedAt?: string | null,
  translatedTitle?: string | null,
): Promise<{
  chapter_id: number
  status: string
  char_ratio: number
  translated_chars: number
  translated_title?: string
  updated_at: string
}> {
  const payload: Record<string, unknown> = {
    translated_text: translatedText,
    expected_updated_at: expectedUpdatedAt ?? null,
  }
  if (translatedTitle !== undefined) {
    payload.translated_title = translatedTitle
  }
  const { data } = await http.patch(
    `/api/chapters/${chapterId}/translation`,
    payload,
  )
  return data
}

export async function searchVolumeChapters(
  volumeId: number,
  payload: {
    query: string
    scope: import('../types').SearchScope
    use_regex: boolean
    case_sensitive: boolean
    whole_word: boolean
    max_matches_per_chapter?: number
  },
  options?: { signal?: AbortSignal },
): Promise<import('../types').VolumeSearchResponse> {
  const { data } = await http.post<import('../types').VolumeSearchResponse>(
    `/api/volumes/${volumeId}/search`,
    payload,
    { signal: options?.signal },
  )
  return data
}

export async function searchSingleChapterApi(
  chapterId: number,
  payload: {
    query: string
    scope: import('../types').SearchScope
    use_regex: boolean
    case_sensitive: boolean
    whole_word: boolean
    max_matches_per_chapter?: number
  },
  options?: { signal?: AbortSignal },
): Promise<import('../types').VolumeSearchChapterGroup> {
  const { data } = await http.post<import('../types').VolumeSearchChapterGroup>(
    `/api/chapters/${chapterId}/search`,
    payload,
    { signal: options?.signal },
  )
  return data
}

export async function findReplaceVolume(
  volumeId: number,
  payload: {
    find_text: string
    replace_text: string
    scope?: import('../types').SearchScope
    use_regex: boolean
    case_sensitive: boolean
    whole_word?: boolean
    preserve_case?: boolean
    dry_run: boolean
  },
): Promise<FindReplaceResponse> {
  const { data } = await http.post<FindReplaceResponse>(
    `/api/volumes/${volumeId}/find-replace`,
    payload,
  )
  return data
}

export async function fetchReplaceHistory(
  volumeId: number,
): Promise<import('../types').ReplaceHistoryListResponse> {
  const { data } = await http.get<import('../types').ReplaceHistoryListResponse>(
    `/api/volumes/${volumeId}/replace-history`,
  )
  return data
}

export async function undoReplaceHistory(
  volumeId: number,
  historyId: number,
): Promise<import('../types').ReplaceUndoResponse> {
  const { data } = await http.post<import('../types').ReplaceUndoResponse>(
    `/api/volumes/${volumeId}/replace-history/${historyId}/undo`,
  )
  return data
}

export async function previewDocxTranslationImport(
  volumeId: number,
  file: File,
  options?: { keepPreamble?: boolean },
): Promise<import('../types').DocxTranslationPreviewResponse> {
  const form = new FormData()
  form.append('file', file)
  form.append('keep_preamble', String(Boolean(options?.keepPreamble)))
  const { data } = await http.post<import('../types').DocxTranslationPreviewResponse>(
    `/api/volumes/${volumeId}/import-translations/preview`,
    form,
    { headers: { 'Content-Type': 'multipart/form-data' } },
  )
  return data
}

export async function commitDocxTranslationImport(
  volumeId: number,
  items: Array<{
    chapter_id: number
    translated_text: string
    translated_title?: string
  }>,
  options?: { prependTitleToBody?: boolean },
): Promise<import('../types').DocxTranslationCommitResponse> {
  const { data } = await http.post<import('../types').DocxTranslationCommitResponse>(
    `/api/volumes/${volumeId}/import-translations/commit`,
    {
      items,
      prepend_title_to_body: Boolean(options?.prependTitleToBody),
    },
  )
  return data
}

export async function transformQuotesBulk(payload: {
  scope: import('../types').BulkQuoteTransformScope
  kind: import('../types').QuoteTransformKind
  volume_id?: number
  series_id?: number
}): Promise<import('../types').BulkQuoteTransformResponse> {
  const { data } = await http.post<import('../types').BulkQuoteTransformResponse>(
    '/api/proofread/transform-quotes',
    payload,
  )
  return data
}

export async function retranslateChapterSelection(
  chapterId: number,
  payload: {
    selected_text: string
    source_side: 'raw' | 'translated'
    instruction?: string
    temperature?: number
    model_override?: string | null
    thinking_level?: import('../types').ThinkingLevel | null
  },
): Promise<RetranslateSelectionResponse> {
  const { data } = await http.post<RetranslateSelectionResponse>(
    `/api/chapters/${chapterId}/retranslate-selection`,
    payload,
  )
  return data
}

export function getVolumeDocxExportUrl(
  volumeId: number,
  font: 'Times New Roman' | 'Cambria' = 'Times New Roman',
): string {
  const sp = new URLSearchParams({ font })
  return `${baseURL}/api/volumes/${volumeId}/export/docx?${sp.toString()}`
}

export function getVolumeEpubExportUrl(volumeId: number): string {
  return `${baseURL}/api/volumes/${volumeId}/export/epub`
}

// ---------- Batch C: Task Models, Sensitive Masks Manager & Reference Packs ----------

export async function fetchTaskModels(): Promise<
  import('../types').TaskModelsResponse
> {
  const { data } = await http.get<import('../types').TaskModelsResponse>(
    '/api/settings/task-models',
  )
  return data
}

export async function updateTaskModels(
  tasks: Record<string, import('../types').TaskModelAssignment>,
): Promise<import('../types').TaskModelsResponse> {
  const { data } = await http.put<import('../types').TaskModelsResponse>(
    '/api/settings/task-models',
    { tasks },
  )
  return data
}

export async function fetchTaskModelProfiles(): Promise<
  import('../types').TaskModelProfilesResponse
> {
  const { data } = await http.get<import('../types').TaskModelProfilesResponse>(
    '/api/settings/task-model-profiles',
  )
  return data
}

export async function createTaskModelProfile(payload: {
  name: string
  tasks?: Record<string, import('../types').TaskModelAssignment>
  clone_from_profile_id?: string | null
}): Promise<import('../types').TaskModelProfilesResponse> {
  const { data } = await http.post<import('../types').TaskModelProfilesResponse>(
    '/api/settings/task-model-profiles',
    payload,
  )
  return data
}

export async function updateTaskModelProfile(
  profileId: string,
  payload: {
    name?: string
    tasks?: Record<string, import('../types').TaskModelAssignment>
  },
): Promise<import('../types').TaskModelProfilesResponse> {
  const { data } = await http.put<import('../types').TaskModelProfilesResponse>(
    `/api/settings/task-model-profiles/${encodeURIComponent(profileId)}`,
    payload,
  )
  return data
}

export async function activateTaskModelProfile(
  profileId: string,
): Promise<import('../types').TaskModelProfilesResponse> {
  const { data } = await http.post<import('../types').TaskModelProfilesResponse>(
    `/api/settings/task-model-profiles/${encodeURIComponent(profileId)}/activate`,
  )
  return data
}

export async function deleteTaskModelProfile(
  profileId: string,
): Promise<import('../types').TaskModelProfilesResponse> {
  const { data } = await http.delete<
    import('../types').TaskModelProfilesResponse
  >(`/api/settings/task-model-profiles/${encodeURIComponent(profileId)}`)
  return data
}

export async function bulkDeleteSensitiveMasks(
  maskIds: number[],
): Promise<{ deleted: number }> {
  const { data } = await http.post<{ deleted: number }>(
    '/api/masks/bulk-delete',
    { mask_ids: maskIds },
  )
  return data
}

export async function bulkUpdateSensitiveMasks(payload: {
  mask_ids: number[]
  source_lang?: import('../types').MaskSourceLang | null
  update_scope?: boolean
  series_id?: number | null
}): Promise<{ updated: number; merged: number }> {
  const { data } = await http.post<{ updated: number; merged: number }>(
    '/api/masks/bulk-update',
    payload,
  )
  return data
}

export async function fetchAllSensitiveMasks(params?: {
  series_id?: number | null
  include_global?: boolean
  only_global?: boolean
  source_lang?: import('../types').MaskSourceLang | null
  search?: string
}): Promise<SensitiveMaskItem[]> {
  const query: Record<string, string | number | boolean> = {}
  if (params?.series_id) query.series_id = params.series_id
  if (params?.include_global !== undefined) {
    query.include_global = params.include_global
  }
  if (params?.only_global) query.only_global = true
  if (params?.source_lang && params.source_lang !== 'all') {
    query.source_lang = params.source_lang
  }
  if (params?.search?.trim()) query.search = params.search.trim()
  const { data } = await http.get<SensitiveMaskItem[]>('/api/masks', {
    params: query,
  })
  return data
}

export async function createSensitiveMask(payload: {
  series_id: number | null
  source_lang: import('../types').MaskSourceLang
  raw_phrase: string
  safe_replacement: string
}): Promise<SensitiveMaskItem> {
  const { data } = await http.post<SensitiveMaskItem>('/api/masks', payload)
  return data
}

export async function updateSensitiveMask(
  maskId: number,
  payload: {
    source_lang?: import('../types').MaskSourceLang
    raw_phrase?: string
    safe_replacement?: string
  },
): Promise<SensitiveMaskItem> {
  const { data } = await http.patch<SensitiveMaskItem>(
    `/api/masks/${maskId}`,
    payload,
  )
  return data
}

export async function bulkImportSensitiveMasks(payload: {
  text: string
  series_id: number | null
  source_lang: import('../types').MaskSourceLang
}): Promise<import('../types').SensitiveMaskBulkImportResponse> {
  const { data } = await http.post<
    import('../types').SensitiveMaskBulkImportResponse
  >('/api/masks/bulk-import', payload)
  return data
}

export async function seedDefaultSensitiveMasks(): Promise<
  import('../types').SensitiveMaskBulkImportResponse
> {
  const { data } = await http.post<
    import('../types').SensitiveMaskBulkImportResponse
  >('/api/masks/seed-default')
  return data
}

export async function fetchReferenceFiles(): Promise<
  import('../types').ReferenceFileItem[]
> {
  const { data } = await http.get<import('../types').ReferenceFileItem[]>(
    '/api/references',
  )
  return data
}

export async function fetchReferenceFileDetail(
  refId: number,
): Promise<import('../types').ReferenceFileDetail> {
  const { data } = await http.get<import('../types').ReferenceFileDetail>(
    `/api/references/${refId}`,
  )
  return data
}

export async function uploadReferenceFile(
  file: File,
  options?: {
    pack_name?: string
    use_in_summary?: boolean
    use_in_translate?: boolean
    is_active?: boolean
  },
): Promise<import('../types').ReferenceFileItem> {
  const form = new FormData()
  form.append('file', file)
  form.append('pack_name', options?.pack_name || 'LN-VN Core')
  form.append('use_in_summary', String(options?.use_in_summary ?? false))
  form.append('use_in_translate', String(options?.use_in_translate ?? true))
  form.append('is_active', String(options?.is_active ?? true))
  const { data } = await http.post<import('../types').ReferenceFileItem>(
    '/api/references/upload',
    form,
    { headers: { 'Content-Type': 'multipart/form-data' } },
  )
  return data
}

export async function updateReferenceFile(
  refId: number,
  payload: {
    pack_name?: string
    use_in_summary?: boolean
    use_in_translate?: boolean
    is_active?: boolean
    content?: string
  },
): Promise<import('../types').ReferenceFileItem> {
  const { data } = await http.patch<import('../types').ReferenceFileItem>(
    `/api/references/${refId}`,
    payload,
  )
  return data
}

export async function deleteReferenceFile(refId: number): Promise<void> {
  await http.delete(`/api/references/${refId}`)
}

export async function syncReferenceFilesDisk(): Promise<{
  inserted: number
  total: number
}> {
  const { data } = await http.post<{ inserted: number; total: number }>(
    '/api/references/sync-disk',
  )
  return data
}

// ---------- Batch D: Model Discovery, Live Probe & Web Translation ----------

export async function discoverLiveModels(
  keyId?: number | null,
): Promise<import('../types').ModelDiscoverResponse> {
  const { data } = await http.post<import('../types').ModelDiscoverResponse>(
    '/api/settings/models/discover',
    keyId ? { key_id: keyId } : {},
  )
  return data
}

export async function testLiveModel(
  model: string,
  keyId?: number | null,
): Promise<import('../types').ModelTestResponse> {
  const { data } = await http.post<import('../types').ModelTestResponse>(
    '/api/settings/models/test',
    { model, key_id: keyId ?? null },
  )
  return data
}

export async function buildChapterWebPrompt(
  chapterId: number,
  payload?: {
    mode?: TranslationMode
    hybrid_config?: HybridConfig
    system_prompt_override?: string | null
    pre_mask?: boolean
    mature_mode?: boolean
    split_part?: 'A' | 'B' | null
    include_drift_reminder?: boolean
  },
): Promise<import('../types').WebPromptResponse> {
  const { data } = await http.post<import('../types').WebPromptResponse>(
    `/api/chapters/${chapterId}/web-prompt`,
    payload ?? {},
  )
  return data
}

export async function importChapterWebTranslation(
  chapterId: number,
  payload: {
    translated_text: string
    protected_images?: string[] | null
    update_title?: boolean
  },
): Promise<import('../types').WebImportTranslationResponse> {
  const { data } = await http.post<
    import('../types').WebImportTranslationResponse
  >(`/api/chapters/${chapterId}/web-import`, payload)
  return data
}

// ---------- Batch S: AI Sources, Antigravity CLI, Prompt Suggest, LAN & Global SSE ----------

export async function fetchAiSources(): Promise<
  import('../types').AiSourcesConfig
> {
  const { data } = await http.get<import('../types').AiSourcesConfig>(
    '/api/settings/ai-sources',
  )
  return data
}

export async function updateAiSources(
  payload: import('../types').AiSourcesConfig,
): Promise<import('../types').AiSourcesConfig> {
  const { data } = await http.put<import('../types').AiSourcesConfig>(
    '/api/settings/ai-sources',
    payload,
  )
  return data
}

export async function fetchAgyStatus(
  customPath?: string,
): Promise<import('../types').AgyStatusResponse> {
  const { data } = await http.get<import('../types').AgyStatusResponse>(
    '/api/settings/agy/status',
    { params: customPath !== undefined ? { custom_path: customPath } : undefined },
  )
  return data
}

export async function suggestPromptFromSampleApi(
  payload: import('../types').PromptSuggestRequest,
): Promise<import('../types').PromptSuggestResponse> {
  const { data } = await http.post<import('../types').PromptSuggestResponse>(
    '/api/presets/suggest',
    payload,
  )
  return data
}

export async function suggestPromptFromSampleBackgroundApi(
  payload: import('../types').PromptSuggestRequest,
): Promise<import('../types').BackgroundJobItem> {
  const { data } = await http.post<import('../types').BackgroundJobItem>(
    '/api/presets/suggest',
    payload,
    { params: { background: true } },
  )
  return data
}

export async function fetchLanSettings(): Promise<
  import('../types').LanSettingsResponse
> {
  const { data } = await http.get<import('../types').LanSettingsResponse>(
    '/api/settings/lan',
  )
  return data
}

export async function updateLanSettings(payload: {
  enabled?: boolean
  pin?: string
  regenerate_pin?: boolean
}): Promise<import('../types').LanSettingsResponse> {
  const { data } = await http.put<import('../types').LanSettingsResponse>(
    '/api/settings/lan',
    payload,
  )
  return data
}

export async function fetchLanAuthStatus(): Promise<
  import('../types').LanAuthStatusResponse
> {
  const { data } = await http.get<import('../types').LanAuthStatusResponse>(
    '/api/auth/lan/status',
  )
  return data
}

export async function verifyLanPinApi(
  pin: string,
): Promise<import('../types').LanAuthStatusResponse> {
  const { data } = await http.post<import('../types').LanAuthStatusResponse>(
    '/api/auth/lan/verify',
    { pin },
  )
  return data
}

export async function logoutLanSessionApi(): Promise<void> {
  await http.post('/api/auth/lan/logout')
}

export function getGlobalEventsUrl(): string {
  return `${baseURL}/api/events/stream`
}

// ---------- Batch W: Volume Image Shelf ----------

export async function fetchVolumeImages(
  volumeId: number,
  params?: {
    side?: 'all' | 'raw' | 'translated'
    q?: string
    chapter_id?: number | null
    unused_only?: boolean
    signal?: AbortSignal
  },
): Promise<import('../types').VolumeImageListResponse> {
  const query: Record<string, string | number | boolean> = {}
  if (params?.side && params.side !== 'all') query.side = params.side
  if (params?.q?.trim()) query.q = params.q.trim()
  if (params?.chapter_id) query.chapter_id = params.chapter_id
  if (params?.unused_only) query.unused_only = true
  const { data } = await http.get<import('../types').VolumeImageListResponse>(
    `/api/volumes/${volumeId}/images`,
    { params: query, signal: params?.signal },
  )
  return data
}

export async function uploadVolumeImagesApi(
  volumeId: number,
  files: File[],
  options?: {
    side?: import('../types').ImageSide
    chapter_id?: number | null
    caption?: string
  },
): Promise<import('../types').VolumeImageItem[]> {
  const form = new FormData()
  for (const f of files) {
    form.append('files', f)
  }
  form.append('side', options?.side ?? 'translated')
  if (options?.chapter_id) {
    form.append('chapter_id', String(options.chapter_id))
  }
  if (options?.caption) {
    form.append('caption', options.caption)
  }
  const { data } = await http.post<import('../types').VolumeImageItem[]>(
    `/api/volumes/${volumeId}/images`,
    form,
    { headers: { 'Content-Type': 'multipart/form-data' } },
  )
  return data
}

export async function updateVolumeImageApi(
  imageId: number,
  payload: {
    caption?: string
    side?: import('../types').ImageSide
    chapter_id?: number | null
  },
): Promise<import('../types').VolumeImageItem> {
  const { data } = await http.patch<import('../types').VolumeImageItem>(
    `/api/images/${imageId}`,
    payload,
  )
  return data
}

export async function deleteVolumeImageApi(
  imageId: number,
  force = false,
): Promise<import('../types').VolumeImageDeleteResponse> {
  const { data } = await http.delete<
    import('../types').VolumeImageDeleteResponse
  >(`/api/images/${imageId}`, { params: force ? { force: true } : undefined })
  return data
}
