"""Pydantic schemas for LN-Studio Phase 1 REST APIs."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, field_validator

SourceLang = Literal["ja", "zh", "ko", "en"]
PresetSourceLang = Literal["ja", "zh", "ko", "en", "any"]
TranslationMode = Literal["ln_vn", "freeform", "hybrid"]
VolumeStatus = Literal[
    "imported",
    "glossary_done",
    "continuity_done",
    "translating",
    "completed",
]


class HybridConfig(BaseModel):
    use_glossary: bool = True
    use_characters: bool = True
    use_relationships: bool = True
    use_subarc: bool = False
    rolling_context_lines: int = Field(default=5, ge=0, le=50)
    en_han_viet_mode: bool = False
    use_chapter_tone: bool = False
    style_sample: str = ""
    web_drift_reminder: bool = False
    use_full_master_xml: bool = False


# ---------- Series ----------

class SeriesBase(BaseModel):
    title: str = Field(..., min_length=1, max_length=255)
    source_lang: SourceLang = "ja"
    translation_mode: TranslationMode = "ln_vn"
    system_prompt: str = ""
    role_prompt: str = ""
    task_prompt: str = ""
    style_prompt: str = ""
    master_prompt_file: str = "master_prompt_vn.xml"
    hybrid_config: HybridConfig = Field(default_factory=HybridConfig)

    @field_validator("title")
    @classmethod
    def strip_title(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Tên bộ truyện không được để trống.")
        return cleaned


class SeriesCreate(SeriesBase):
    pass


class SeriesUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=255)
    source_lang: SourceLang | None = None
    translation_mode: TranslationMode | None = None
    system_prompt: str | None = None
    role_prompt: str | None = None
    task_prompt: str | None = None
    style_prompt: str | None = None
    master_prompt_file: str | None = None
    hybrid_config: HybridConfig | None = None

    @field_validator("title")
    @classmethod
    def strip_optional_title(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Tên bộ truyện không được để trống.")
        return cleaned


class SeriesResponse(SeriesBase):
    id: int
    hybrid_config_json: str
    created_at: str
    volume_count: int = 0
    total_chapters: int = 0
    completed_chapters: int = 0
    approved_glossary_count: int = 0
    pending_relationships_count: int = 0


# ---------- Volumes ----------

class VolumeCreate(BaseModel):
    volume_number: int = Field(..., ge=1)
    title: str = Field(default="", max_length=255)
    volume_summary: str = ""
    rtas_baseline: float = Field(default=3.0, ge=1.0, le=5.0)
    status: VolumeStatus = "imported"

    @field_validator("title")
    @classmethod
    def strip_title(cls, v: str) -> str:
        return (v or "").strip()


class VolumeUpdate(BaseModel):
    volume_number: int | None = Field(default=None, ge=1)
    title: str | None = Field(default=None, max_length=255)
    volume_summary: str | None = None
    rtas_baseline: float | None = Field(default=None, ge=1.0, le=5.0)
    rtas_current_avg: float | None = Field(default=None, ge=1.0, le=5.0)
    rtas_drift: str | None = None
    status: VolumeStatus | None = None

    @field_validator("title")
    @classmethod
    def strip_optional_title(cls, v: str | None) -> str | None:
        if v is None:
            return None
        return v.strip()


class VolumeResponse(BaseModel):
    id: int
    series_id: int
    volume_number: int
    title: str
    volume_summary: str
    rtas_baseline: float
    rtas_current_avg: float
    rtas_drift: str
    status: VolumeStatus
    created_at: str
    total_chapters: int = 0
    completed_chapters: int = 0
    glossary_count: int = 0


# ---------- API Keys ----------

class ApiKeyCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    api_key: str = Field(..., min_length=1, max_length=512)
    is_active: bool = True

    @field_validator("name", "api_key")
    @classmethod
    def strip_required(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Không được để trống.")
        return cleaned


class ApiKeyUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    api_key: str | None = Field(default=None, min_length=1, max_length=512)
    is_active: bool | None = None

    @field_validator("name", "api_key")
    @classmethod
    def strip_optional(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Không được để trống.")
        return cleaned


class ApiKeyResponse(BaseModel):
    id: int
    name: str
    masked_key: str
    is_active: bool


# ---------- Model Config & Quota ----------

class ModelLimitItem(BaseModel):
    rpm: int = Field(default=10, ge=1, le=10000)
    rpd: int = Field(default=250, ge=1, le=1000000)


class ModelConfigPayload(BaseModel):
    models: list[str] = Field(default_factory=list)
    model_limits: dict[str, ModelLimitItem] | None = None


class ModelConfigResponse(BaseModel):
    models: list[str]
    model_limits: dict[str, ModelLimitItem]
    display_names: dict[str, str] = Field(default_factory=dict)
    model_thinking_support: dict[str, list[str]] = Field(default_factory=dict)


class ModelThinkingOverridesPayload(BaseModel):
    overrides: dict[str, list[str]] = Field(default_factory=dict)


class ModelThinkingOverridesResponse(BaseModel):
    overrides: dict[str, list[str]] = Field(default_factory=dict)
    merged: dict[str, list[str]] = Field(default_factory=dict)


TaskModelKey = Literal[
    "glossary_translate",
    "continuity_map",
    "continuity_reduce",
    "translate_main",
    "sensitive_scan",
    "proofread_retranslate",
]


ThinkingLevel = Literal["auto", "minimal", "low", "medium", "high", "xhigh"]
AiProviderChoice = Literal["auto", "gemini_api", "agy_cli"]
ActiveAiProvider = Literal["gemini_api", "agy_cli"]


class TaskModelAssignment(BaseModel):
    primary: str = Field(..., min_length=1, max_length=100)
    fallbacks: list[str] = Field(default_factory=list)
    thinking_level: ThinkingLevel = "auto"
    provider: AiProviderChoice = "auto"


class TaskModelsResponse(BaseModel):
    tasks: dict[str, TaskModelAssignment]
    available_models: list[str] = Field(default_factory=list)
    display_names: dict[str, str] = Field(default_factory=dict)
    model_thinking_support: dict[str, list[str]] = Field(default_factory=dict)


class TaskModelsUpdatePayload(BaseModel):
    tasks: dict[str, TaskModelAssignment]


class TaskModelProfileItem(BaseModel):
    id: str
    name: str
    is_builtin: bool = False
    is_protected: bool = False
    tasks: dict[str, TaskModelAssignment]


class TaskModelProfilesResponse(BaseModel):
    active_profile_id: str
    profiles: list[TaskModelProfileItem]
    available_models: list[str] = Field(default_factory=list)
    display_names: dict[str, str] = Field(default_factory=dict)
    model_thinking_support: dict[str, list[str]] = Field(default_factory=dict)


class TaskModelProfileCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    tasks: dict[str, TaskModelAssignment] | None = None
    clone_from_profile_id: str | None = None

    @field_validator("name")
    @classmethod
    def strip_profile_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Tên hồ sơ không được để trống.")
        return cleaned


class TaskModelProfileUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    tasks: dict[str, TaskModelAssignment] | None = None

    @field_validator("name")
    @classmethod
    def strip_optional_profile_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Tên hồ sơ không được để trống.")
        return cleaned


class DiscoveredModelItem(BaseModel):
    id: str
    display_name: str = ""
    description: str = ""
    input_token_limit: int | None = None
    output_token_limit: int | None = None


class ModelDiscoverRequest(BaseModel):
    key_id: int | None = None


class ModelDiscoverResponse(BaseModel):
    key_used: str
    models: list[DiscoveredModelItem]


class ModelTestRequest(BaseModel):
    model: str = Field(..., min_length=1, max_length=120)
    key_id: int | None = None


class ModelTestResponse(BaseModel):
    ok: bool
    model: str
    key_used: str = ""
    latency_ms: int = 0
    reply_preview: str = ""
    error: str | None = None


class QuotaSlotResponse(BaseModel):
    slot_id: str
    key_name: str
    model_id: str
    requests_today: int
    quota_date: str
    last_request_ts: float
    cooldown_until: float
    cooldown_remaining_sec: float
    is_daily_exhausted: bool
    is_session_disabled: bool
    rpm_used: int
    rpm_limit: int
    rpd_limit: int
    status: Literal["ready", "cooldown", "daily_exhausted", "session_disabled"]
    is_active_slot: bool
    last_error: str | None = None


class QuotaSummary(BaseModel):
    total: int
    active: int
    ready: int
    cooldown: int
    daily_exhausted: int
    session_disabled: int


class QuotaStatusResponse(BaseModel):
    slots: list[QuotaSlotResponse]
    summary: QuotaSummary


class QuotaResetRequest(BaseModel):
    slot_id: str | None = None


class QuotaResetResponse(BaseModel):
    reset_count: int
    slots: list[QuotaSlotResponse]


# ---------- Prompt Presets ----------

class PromptPresetCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=150)
    source_lang: PresetSourceLang = "ja"
    mode: TranslationMode = "ln_vn"
    description: str = ""
    content: str = ""
    role_prompt: str = ""
    task_prompt: str = ""
    style_prompt: str = ""

    @field_validator("name")
    @classmethod
    def strip_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Không được để trống.")
        return cleaned


class PromptPresetUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=150)
    source_lang: PresetSourceLang | None = None
    mode: TranslationMode | None = None
    description: str | None = None
    content: str | None = None
    role_prompt: str | None = None
    task_prompt: str | None = None
    style_prompt: str | None = None

    @field_validator("name")
    @classmethod
    def strip_optional_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Không được để trống.")
        return cleaned


class PromptPresetResponse(BaseModel):
    id: int
    name: str
    source_lang: PresetSourceLang
    mode: TranslationMode
    description: str = ""
    content: str
    role_prompt: str = ""
    task_prompt: str = ""
    style_prompt: str = ""


# ---------- Phase 2: Chapters & Import ----------

SplitMode = Literal["epub_chapters", "chunk_chars"]
GlossaryStatus = Literal["new", "translated", "approved", "ignored"]


class ImportedChapterItem(BaseModel):
    id: int
    volume_id: int
    chapter_index: int
    title: str
    char_count: int
    status: str


class VolumeImportResponse(BaseModel):
    volume_id: int
    filename: str
    split_mode: SplitMode
    keep_furigana: bool
    chapters_imported: int
    total_chars: int
    chapters: list[ImportedChapterItem]


class ChapterSummaryResponse(BaseModel):
    id: int
    volume_id: int
    chapter_index: int
    title: str
    translated_title: str = ""
    is_continuation: bool = False
    include_in_toc: bool = True
    char_count: int
    raw_chars: int = 0
    translated_chars: int = 0
    has_mask: bool = False
    char_ratio: float = 0.0
    preview: str
    status: str
    updated_at: str


class ChapterCreateRequest(BaseModel):
    title: str = Field(default="", max_length=255)
    raw_text: str = Field(..., min_length=1)
    insert_after_index: int | None = Field(default=None, ge=0)
    include_in_toc: bool = True


class ChapterUpdateRequest(BaseModel):
    title: str | None = Field(default=None, max_length=255)
    translated_title: str | None = Field(default=None, max_length=255)
    is_continuation: bool | None = None
    include_in_toc: bool | None = None
    raw_text: str | None = None


class ChapterSplitRequest(BaseModel):
    split_offset: int = Field(..., ge=1)
    second_title: str = Field(default="", max_length=255)
    translated_split_offset: int | None = Field(default=None, ge=0)
    mark_continuation: bool = True


class ChapterMergeResponse(BaseModel):
    merged_chapter_id: int
    deleted_chapter_id: int
    chapter_index: int
    title: str
    raw_chars: int
    translated_chars: int = 0
    total_chapters: int


class ChapterSplitResponse(BaseModel):
    first_chapter_id: int
    second_chapter_id: int
    first_chapter_index: int
    second_chapter_index: int
    total_chapters: int


class TranslateTitlesRequest(BaseModel):
    overwrite: bool = False
    model_override: str | None = None
    thinking_level: str | None = None
    provider_override: str | None = None


class TranslatedTitleItem(BaseModel):
    chapter_id: int
    chapter_index: int
    title: str
    translated_title: str


class TranslateTitlesResponse(BaseModel):
    volume_id: int
    updated_count: int
    skipped_count: int
    used_slot: str | None = None
    items: list[TranslatedTitleItem] = Field(default_factory=list)


class ChapterDetailResponse(BaseModel):
    id: int
    volume_id: int
    chapter_index: int
    title: str
    translated_title: str = ""
    is_continuation: bool = False
    include_in_toc: bool = True
    raw_text: str
    source_html: str = ""
    translated_text: str
    status: str
    updated_at: str


# ---------- Phase 2: Master Glossary ----------

GlossarySortBy = Literal[
    "source_term", "vi_term", "freq", "first_seen_vol", "term_type", "status"
]
SortDir = Literal["asc", "desc"]
GlossaryDuplicateMode = Literal["skip", "update_unapproved", "overwrite_all", "upsert"]


class GlossaryTermCreate(BaseModel):
    source_term: str = Field(..., min_length=1, max_length=120)
    vi_term: str = ""
    reading: str = ""
    han_viet: str = ""
    english_meaning: str = ""
    term_type: str = "Concept"
    status: GlossaryStatus = "new"
    first_seen_vol: int = Field(default=1, ge=0)
    total_freq: int = Field(default=1, ge=1)

    @field_validator("source_term")
    @classmethod
    def strip_source_term(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Thuật ngữ gốc không được để trống.")
        return cleaned


class GlossaryTermUpdate(BaseModel):
    vi_term: str | None = None
    reading: str | None = None
    han_viet: str | None = None
    english_meaning: str | None = None
    source_note: str | None = None
    term_type: str | None = None
    status: GlossaryStatus | None = None
    sync_character: bool = False


class GlossaryTermResponse(BaseModel):
    id: int
    series_id: int
    source_term: str
    normalized_key: str
    vi_term: str
    reading: str
    han_viet: str
    english_meaning: str
    source_note: str = ""
    term_type: str
    status: GlossaryStatus
    first_seen_vol: int
    total_freq: int
    volume_freq: int | None = None


class GlossaryListResponse(BaseModel):
    items: list[GlossaryTermResponse]
    total_count: int
    total_filtered: int
    total_in_scope: int
    status_counts: dict[str, int]
    distinct_first_seen_vols: list[int] = Field(default_factory=list)


class GlossaryFilterCriteria(BaseModel):
    volume_id: int | None = None
    status: GlossaryStatus | None = None
    term_type: str | None = None
    min_freq: int | None = Field(default=None, ge=1)
    max_freq: int | None = Field(default=None, ge=1)
    missing_vi: bool = False
    missing_han_viet: bool = False
    first_seen_vol: int | None = Field(default=None, ge=0)
    search: str | None = None


class GlossaryExtractRequest(BaseModel):
    min_freq: int = Field(default=1, ge=1, le=100)


class GlossaryExtractResponse(BaseModel):
    volume_id: int
    series_id: int
    source_lang: str
    total_extracted: int
    new_terms: int
    existing_terms: int


class GlossaryTranslateRequest(BaseModel):
    volume_id: int | None = None
    batch_size: int = Field(default=400, ge=1, le=500)
    max_rounds: int = Field(default=3, ge=1, le=5)
    model_override: str | None = None
    thinking_level: ThinkingLevel | None = None


class GlossaryTranslateSelectedRequest(BaseModel):
    term_ids: list[int] = Field(default_factory=list)
    apply_to_filter: bool = False
    filter: GlossaryFilterCriteria | None = None
    exclude_ids: list[int] = Field(default_factory=list)
    batch_size: int = Field(default=400, ge=1, le=500)
    max_rounds: int = Field(default=3, ge=1, le=5)
    model_override: str | None = None
    thinking_level: ThinkingLevel | None = None


class GlossaryTranslateResponse(BaseModel):
    series_id: int
    volume_id: int | None = None
    total_new_found: int
    translated_count: int
    missing_count: int
    missing_terms: list[str]
    batches_processed: int
    rounds_used: int
    used_slots: list[str]


class GlossaryBulkStatusRequest(BaseModel):
    series_id: int | None = None
    term_ids: list[int] = Field(default_factory=list)
    apply_to_filter: bool = False
    filter: GlossaryFilterCriteria | None = None
    exclude_ids: list[int] = Field(default_factory=list)
    status: GlossaryStatus


class GlossaryBulkTypeRequest(BaseModel):
    series_id: int | None = None
    term_ids: list[int] = Field(default_factory=list)
    apply_to_filter: bool = False
    filter: GlossaryFilterCriteria | None = None
    exclude_ids: list[int] = Field(default_factory=list)
    term_type: str = Field(..., min_length=1, max_length=64)


class GlossaryBulkDeleteRequest(BaseModel):
    series_id: int | None = None
    term_ids: list[int] = Field(default_factory=list)
    apply_to_filter: bool = False
    filter: GlossaryFilterCriteria | None = None
    exclude_ids: list[int] = Field(default_factory=list)


class GlossaryImportResponse(BaseModel):
    imported: int
    updated: int
    skipped: int


class GlossaryImportPreviewResponse(BaseModel):
    filename: str
    delimiter: str
    has_header: bool
    headers: list[str]
    suggested_mapping: dict[str, int | None]
    sample_rows: list[list[str]]
    total_rows: int


# ---------- Phase 3: Continuity, Characters & Relationships ----------

CharacterAppearance = Literal["ACTUAL", "MENTIONED"]


class ContinuityStatusResponse(BaseModel):
    volume_id: int
    series_id: int
    volume_number: int
    status: str
    total_chapters: int
    summarized_chapters: int
    characters_count: int
    relationships_total: int
    relationships_needs_review: int
    relationships_locked: int
    relationships_missing_reverse: int
    volume_summary: str
    rtas_baseline: float
    rtas_current_avg: float
    rtas_drift: str


class MapPhaseRequest(BaseModel):
    force_rerun: bool = False
    chapter_ids: list[int] | None = None
    model_override: str | None = None
    thinking_level: ThinkingLevel | None = None


class MapChapterSummaryItem(BaseModel):
    chapter_id: int
    chapter_index: int
    title: str
    cached: bool
    events_count: int
    interactions_count: int


class MapPhaseResponse(BaseModel):
    volume_id: int
    total_chapters: int
    processed_chapters: int
    skipped_cached: int
    used_slots: list[str]
    chapters: list[MapChapterSummaryItem]


class ReducePhaseRequest(BaseModel):
    skip_ai_summary: bool = False
    model_override: str | None = None
    thinking_level: ThinkingLevel | None = None


class ReducePhaseResponse(BaseModel):
    volume_id: int
    series_id: int
    chapters_reduced: int
    actual_characters: int
    mentioned_characters: int
    relationships_added: int
    relationships_updated: int
    locked_preserved: int
    missing_reverse_created: int
    sub_arc_updated: int
    volume_summary: str
    rtas_current_avg: float
    rtas_drift: str
    used_slot: str | None = None


class CharacterCreate(BaseModel):
    canonical_name: str = Field(..., min_length=1, max_length=150)
    display_name: str = Field(..., min_length=1, max_length=150)
    aliases: list[str] = Field(default_factory=list)
    archetype: str = "NORMAL"
    default_pair: str = "Tôi-Cậu"
    rtas_baseline: float = Field(default=3.5, ge=1.0, le=5.0)
    volume_id: int | None = None
    appearance: CharacterAppearance = "ACTUAL"


class CharacterUpdate(BaseModel):
    canonical_name: str | None = Field(default=None, min_length=1, max_length=150)
    display_name: str | None = Field(default=None, min_length=1, max_length=150)
    aliases: list[str] | None = None
    archetype: str | None = None
    default_pair: str | None = None
    rtas_baseline: float | None = Field(default=None, ge=1.0, le=5.0)
    sync_glossary: bool = False


class VolumeCharacterStateUpdate(BaseModel):
    appearance: CharacterAppearance | None = None
    subarc: str | None = None
    current_state: str | None = None
    notes: str | None = None


class CharacterWithStateResponse(BaseModel):
    id: int
    series_id: int
    canonical_name: str
    display_name: str
    ai_display_name: str = ""
    ai_canonical_name: str = ""
    aliases: list[str]
    archetype: str
    default_pair: str
    rtas_baseline: float
    first_seen_vol: int = 1
    appearance: CharacterAppearance
    subarc: str
    current_state: str
    state_notes: str
    in_volume: bool


class RelationshipCreate(BaseModel):
    source_char_id: int
    target_char_id: int
    valid_from_vol: int = Field(default=1, ge=1)
    pair_pronoun: str = ""
    narrative_pronoun: str = ""
    condition_note: str = ""
    rtas_score: float = Field(default=3.5, ge=1.0, le=5.0)
    notes: str = ""
    evidence_quote: str = ""
    needs_review: bool = True
    is_locked: bool = False
    last_updated_vol: int = Field(default=1, ge=1)


class RelationshipUpdate(BaseModel):
    pair_pronoun: str | None = None
    narrative_pronoun: str | None = None
    condition_note: str | None = None
    rtas_score: float | None = Field(default=None, ge=1.0, le=5.0)
    notes: str | None = None
    evidence_quote: str | None = None
    needs_review: bool | None = None
    is_locked: bool | None = None


class RelationshipResponse(BaseModel):
    id: int
    series_id: int
    source_char_id: int
    target_char_id: int
    valid_from_vol: int = 1
    source_name: str
    source_canonical: str
    target_name: str
    target_canonical: str
    pair_pronoun: str
    narrative_pronoun: str = ""
    condition_note: str = ""
    rtas_score: float
    notes: str
    evidence_quote: str
    needs_review: bool
    is_locked: bool
    is_missing_reverse: bool
    last_updated_vol: int
    proposed_pair: str = ""
    proposed_rtas: float | None = None
    proposed_reason: str = ""
    proposed_vol: int | None = None


class RelationshipResolveProposalRequest(BaseModel):
    action: Literal["apply_from_vol", "update_all", "keep_old"]
    pair_pronoun: str | None = None
    narrative_pronoun: str | None = None
    condition_note: str | None = None
    rtas_score: float | None = Field(default=None, ge=1.0, le=5.0)
    notes: str | None = None
    is_locked: bool = True


class RelationshipApproveRequest(BaseModel):
    pair_pronoun: str | None = None
    narrative_pronoun: str | None = None
    condition_note: str | None = None
    notes: str | None = None
    is_locked: bool = False


class RelationshipBulkApproveRequest(BaseModel):
    relationship_ids: list[int] = Field(default_factory=list)
    is_locked: bool = False


class RelevantContextRequest(BaseModel):
    chapter_text: str


class RelevantContextResponse(BaseModel):
    volume_id: int
    matched_characters: list[dict]
    matched_relationships: list[dict]
    matched_glossary: list[dict]
    ignored_shared_parts: list[str]


# ---------- Phase 4: Translation Engine & Sensitive Masks ----------

class TranslateStartRequest(BaseModel):
    start_chapter: int | None = Field(default=None, ge=1)
    end_chapter: int | None = Field(default=None, ge=1)
    chapter_ids: list[int] | None = None
    mode: TranslationMode | None = None
    temperature: float = Field(default=0.3, ge=0.0, le=2.0)
    hybrid_config: HybridConfig | None = None
    system_prompt_override: str | None = None
    pre_mask: bool = False
    mature_mode: bool = False
    model_override: str | None = None
    thinking_level: ThinkingLevel | None = None
    provider_override: ActiveAiProvider | None = None
    only_uncompleted: bool = True
    only_failed_or_blocked: bool = False


class TranslateStopRequest(BaseModel):
    force: bool = False


class RetranslateChapterRequest(BaseModel):
    mode: TranslationMode | None = None
    temperature: float = Field(default=0.3, ge=0.0, le=2.0)
    hybrid_config: HybridConfig | None = None
    system_prompt_override: str | None = None
    pre_mask: bool = False
    mature_mode: bool = False
    model_override: str | None = None
    thinking_level: ThinkingLevel | None = None
    provider_override: ActiveAiProvider | None = None


class TranslateChapterRow(BaseModel):
    id: int
    volume_id: int
    chapter_index: int
    title: str
    translated_title: str = ""
    raw_chars: int
    translated_chars: int
    has_mask: bool
    status: str
    used_slot: str | None = None
    char_ratio: float
    error_message: str | None = None
    updated_at: str


class TranslateStatusResponse(BaseModel):
    volume_id: int
    series_id: int
    job_state: str
    total_targets: int
    done_in_run: int
    current_chapter_index: int | None = None
    counts: dict[str, int]
    chapters: list[TranslateChapterRow]
    recent_logs: list[dict]


class SingleTranslateResultResponse(BaseModel):
    chapter_id: int
    chapter_index: int
    status: str
    used_slot: str | None = None
    char_ratio: float
    retried_with_fiction_context: bool
    error_message: str | None = None


class DebugContextResponse(BaseModel):
    chapter_id: int
    chapter_index: int
    chapter_title: str
    mode: str
    using_masked_text: bool
    glossary_included: bool = True
    source_char_count: int
    system_instruction_length: int
    system_instruction_preview: str
    user_prompt: str
    rolling_context: str
    matched_characters: list[dict]
    matched_relationships: list[dict]
    matched_glossary: list[dict]
    ignored_shared_parts: list[str]


class WebPromptRequest(BaseModel):
    mode: TranslationMode | None = None
    hybrid_config: HybridConfig | None = None
    system_prompt_override: str | None = None
    pre_mask: bool = False
    mature_mode: bool = False
    split_part: Literal["A", "B"] | None = None
    include_drift_reminder: bool = False


class WebPromptTokenBreakdown(BaseModel):
    core_xml_tokens: int = 0
    reference_tokens: int = 0
    book_context_tokens: int = 0
    chapter_tokens: int = 0
    overhead_tokens: int = 0
    reference_files_used: list[str] = Field(default_factory=list)
    core_profile: str = "compact"


class WebPromptResponse(BaseModel):
    chapter_id: int
    chapter_index: int
    chapter_title: str
    mode: str
    system_instruction: str
    user_prompt: str
    combined_prompt: str
    protected_images: list[str] = Field(default_factory=list)
    using_masked_text: bool = False
    pre_masked_count: int = 0
    source_chars: int = 0
    estimated_tokens: int = 0
    split_part: str = ""
    total_paragraphs: int = 0
    token_breakdown: WebPromptTokenBreakdown = Field(
        default_factory=WebPromptTokenBreakdown
    )


class WebImportTranslationRequest(BaseModel):
    translated_text: str = Field(..., min_length=1)
    protected_images: list[str] | None = None
    update_title: bool = True


class WebImportTranslationResponse(BaseModel):
    chapter_id: int
    chapter_index: int
    status: str
    char_ratio: float
    translated_chars: int
    restored_images_count: int = 0
    missing_images_count: int = 0
    extracted_title: str = ""
    title_updated: bool = False
    marker_parsed: bool = False


MaskSourceLang = Literal["all", "ja", "zh", "ko", "en"]


class SensitiveMaskCreate(BaseModel):
    series_id: int | None = None
    source_lang: MaskSourceLang = "all"
    raw_phrase: str = Field(..., min_length=1, max_length=255)
    safe_replacement: str = Field(..., min_length=1, max_length=255)


class SensitiveMaskUpdate(BaseModel):
    source_lang: MaskSourceLang | None = None
    raw_phrase: str | None = Field(default=None, min_length=1, max_length=255)
    safe_replacement: str | None = Field(default=None, min_length=1, max_length=255)


class SensitiveMaskBulkDeleteRequest(BaseModel):
    mask_ids: list[int] = Field(default_factory=list)


class SensitiveMaskBulkUpdateRequest(BaseModel):
    mask_ids: list[int] = Field(default_factory=list)
    source_lang: MaskSourceLang | None = None
    update_scope: bool = False
    series_id: int | None = None


class SensitiveMaskBulkUpdateResponse(BaseModel):
    updated: int
    merged: int = 0


class SensitiveMaskResponse(BaseModel):
    id: int
    series_id: int | None = None
    source_lang: str = "all"
    raw_phrase: str
    safe_replacement: str
    created_at: str


class SensitiveMaskBulkImportRequest(BaseModel):
    text: str = Field(..., min_length=1)
    series_id: int | None = None
    source_lang: MaskSourceLang = "all"


class SensitiveMaskBulkImportResponse(BaseModel):
    imported: int
    updated: int
    skipped: int
    invalid_lines: list[str] = Field(default_factory=list)


class SensitiveScanResponse(BaseModel):
    chapter_id: int
    series_id: int
    suggestions: list[dict]
    existing_masks: list[SensitiveMaskResponse]
    used_slot: str


class MaskPairItem(BaseModel):
    raw_phrase: str
    safe_replacement: str


class ApplyMasksRequest(BaseModel):
    extra_masks: list[MaskPairItem] = Field(default_factory=list)
    save_to_db: bool = True
    scope: Literal["series", "global"] = "series"
    clear_mask: bool = False


class ApplyMasksResponse(BaseModel):
    chapter_id: int
    masked_raw_text: str | None = None
    applied_count: int
    applied_masks: list[dict]
    saved_masks_count: int


# ---------- Phase 5: Proofreading & Publication Export ----------

class GlossaryHighlightItem(BaseModel):
    id: int
    source_term: str
    vi_term: str
    reading: str
    han_viet: str
    english_meaning: str
    term_type: str
    status: str


class ChapterProofreadResponse(BaseModel):
    id: int
    volume_id: int
    series_id: int
    chapter_index: int
    title: str
    translated_title: str = ""
    is_continuation: bool = False
    include_in_toc: bool = True
    raw_text: str
    source_html: str = ""
    masked_raw_text: str | None = None
    translated_text: str
    status: str
    used_slot: str | None = None
    char_ratio: float
    error_message: str | None = None
    updated_at: str
    glossary_highlights: list[GlossaryHighlightItem]


class SaveTranslationRequest(BaseModel):
    translated_text: str
    translated_title: str | None = None
    expected_updated_at: str | None = None


class SaveTranslationResponse(BaseModel):
    chapter_id: int
    status: str
    char_ratio: float
    translated_chars: int
    translated_title: str = ""
    updated_at: str


SearchScope = Literal["translated", "raw", "both"]


class VolumeSearchRequest(BaseModel):
    query: str = Field(..., min_length=1)
    scope: SearchScope = "translated"
    use_regex: bool = False
    case_sensitive: bool = False
    whole_word: bool = False
    max_matches_per_chapter: int = Field(default=150, ge=1, le=500)


class VolumeSearchMatchItem(BaseModel):
    side: Literal["translated", "raw"]
    line_number: int
    col_start: int
    col_end: int
    match_start: int
    match_end: int
    line_text: str
    matched_text: str


class VolumeSearchChapterGroup(BaseModel):
    chapter_id: int
    chapter_index: int
    title: str
    translated_title: str = ""
    match_count: int
    truncated: bool = False
    matches: list[VolumeSearchMatchItem] = Field(default_factory=list)


class VolumeSearchResponse(BaseModel):
    volume_id: int
    query: str
    scope: SearchScope
    total_matches: int
    chapters_matched: int
    chapters: list[VolumeSearchChapterGroup] = Field(default_factory=list)


class FindReplaceRequest(BaseModel):
    find_text: str = Field(..., min_length=1)
    replace_text: str = ""
    scope: SearchScope = "translated"
    use_regex: bool = False
    case_sensitive: bool = True
    whole_word: bool = False
    preserve_case: bool = False
    dry_run: bool = False


class FindReplaceAffectedItem(BaseModel):
    chapter_id: int
    chapter_index: int
    title: str
    matches: int
    sample_snippet: str


class FindReplaceResponse(BaseModel):
    volume_id: int
    dry_run: bool
    use_regex: bool
    case_sensitive: bool
    total_matches: int
    chapters_affected: int
    affected_chapters: list[FindReplaceAffectedItem]
    history_id: int | None = None


class ReplaceHistoryItem(BaseModel):
    id: int
    volume_id: int
    scope: SearchScope
    find_text: str
    replace_text: str
    chapters_affected: int
    total_matches: int
    created_at: str


class ReplaceHistoryListResponse(BaseModel):
    volume_id: int
    items: list[ReplaceHistoryItem] = Field(default_factory=list)


class ReplaceUndoResponse(BaseModel):
    history_id: int
    volume_id: int
    restored_chapters: int


class GlossaryUndoResponse(BaseModel):
    action: str
    restored: int


class NlpDictVersionItem(BaseModel):
    id: int
    custom_heads: list[str] = Field(default_factory=list)
    custom_stopwords: list[str] = Field(default_factory=list)
    note: str = ""
    created_at: str = ""


class NlpDictStateResponse(BaseModel):
    lang: str
    scope_key: str
    series_id: int | None = None
    custom_heads: list[str] = Field(default_factory=list)
    custom_stopwords: list[str] = Field(default_factory=list)
    current_version_id: int | None = None
    versions: list[NlpDictVersionItem] = Field(default_factory=list)


class NlpDictSaveRequest(BaseModel):
    lang: SourceLang
    series_id: int | None = None
    custom_heads: list[str] = Field(default_factory=list)
    custom_stopwords: list[str] = Field(default_factory=list)
    note: str = ""


class NlpDictRollbackRequest(BaseModel):
    lang: SourceLang
    series_id: int | None = None
    version_id: int | None = None
    to_default: bool = False


class DocxTranslationSectionItem(BaseModel):
    section_index: int
    title: str
    char_count: int
    preview: str
    content: str
    is_preamble: bool = False


class DocxTranslationRawChapterItem(BaseModel):
    chapter_id: int
    chapter_index: int
    title: str
    raw_text_chars: int
    is_image_only: bool = False
    is_continuation: bool = False
    include_in_toc: bool = True
    is_auxiliary: bool = False
    group_id: int = 0
    group_size: int = 1
    part_in_group: int = 1
    has_existing_translation: bool = False


class DocxTranslationPairSuggestion(BaseModel):
    chapter_id: int
    chapter_index: int
    section_index: int | None = None
    split_part: str = ""
    translated_title: str = ""
    translated_text: str = ""
    translated_chars: int = 0
    char_ratio: float = 0.0
    note: str = ""


class DocxTranslationPreviewResponse(BaseModel):
    volume_id: int
    filename: str
    source_lang: str = "ja"
    file_format: str = "docx"
    keep_preamble: bool = False
    sections: list[DocxTranslationSectionItem] = Field(default_factory=list)
    raw_chapters: list[DocxTranslationRawChapterItem] = Field(default_factory=list)
    suggested_pairs: list[DocxTranslationPairSuggestion] = Field(default_factory=list)
    skipped_image_chapters: int = 0
    used_proportional_split: bool = False


class DocxTranslationCommitItem(BaseModel):
    chapter_id: int
    translated_text: str
    translated_title: str | None = None


class DocxTranslationCommitRequest(BaseModel):
    items: list[DocxTranslationCommitItem] = Field(default_factory=list)
    prepend_title_to_body: bool = False


class DocxTranslationCommitResponse(BaseModel):
    volume_id: int
    updated_chapters: int
    skipped_empty: int


class RetranslateSelectionRequest(BaseModel):
    selected_text: str = Field(..., min_length=1)
    source_side: Literal["raw", "translated"] = "translated"
    instruction: str = ""
    temperature: float = Field(default=0.5, ge=0.0, le=1.5)
    model_override: str | None = None
    thinking_level: ThinkingLevel | None = None


class RetranslateSelectionResponse(BaseModel):
    chapter_id: int
    original_selection: str
    retranslated_text: str
    used_slot: str


QuoteTransformKind = Literal[
    "double_to_curly",
    "curly_to_double",
    "single_to_curly",
    "curly_to_single",
    "jp_to_curly",
]


class QuoteTransformRequest(BaseModel):
    scope: Literal["volume", "series"]
    kind: QuoteTransformKind
    volume_id: int | None = None
    series_id: int | None = None


class QuoteTransformResponse(BaseModel):
    scope: Literal["volume", "series"]
    kind: QuoteTransformKind
    chapters_scanned: int
    chapters_modified: int
    replacements_count: int


# ---------- Batch C: Reference Packs & Media ----------

class ReferenceFileResponse(BaseModel):
    id: int
    pack_name: str
    filename: str
    size_bytes: int
    estimated_tokens: int
    use_in_summary: bool
    use_in_translate: bool
    is_active: bool
    created_at: str
    updated_at: str


class ReferenceFileDetailResponse(ReferenceFileResponse):
    content: str


class ReferenceFileUpdate(BaseModel):
    pack_name: str | None = None
    use_in_summary: bool | None = None
    use_in_translate: bool | None = None
    is_active: bool | None = None
    content: str | None = None


class VolumeMediaItem(BaseModel):
    filename: str
    url: str
    size_bytes: int


ImageSide = Literal["raw", "translated"]
ImageOrientation = Literal["portrait", "landscape", "square"]


class VolumeImageItem(BaseModel):
    id: int
    volume_id: int
    chapter_id: int | None = None
    chapter_index: int | None = None
    volume_number: int = 1
    image_seq_in_chapter: int = 0
    display_label: str = ""
    side: ImageSide = "raw"
    filename: str
    original_name: str = ""
    url: str
    markdown_tag: str
    display_order: int = 0
    width: int = 0
    height: int = 0
    orientation: ImageOrientation = "portrait"
    mime_type: str = "image/jpeg"
    file_size: int = 0
    caption: str = ""
    used_in_chapters: list[int] = Field(default_factory=list)
    used_in_raw_chapters: list[int] = Field(default_factory=list)
    used_in_tr_chapters: list[int] = Field(default_factory=list)
    created_at: str = ""


class VolumeImageListResponse(BaseModel):
    volume_id: int
    volume_number: int = 1
    total: int = 0
    raw_count: int = 0
    translated_count: int = 0
    unused_count: int = 0
    items: list[VolumeImageItem] = Field(default_factory=list)


class VolumeImageUpdateRequest(BaseModel):
    caption: str | None = Field(default=None, max_length=300)
    side: ImageSide | None = None
    chapter_id: int | None = None


class VolumeImageDeleteResponse(BaseModel):
    deleted_id: int
    filename: str
    volume_id: int


# ---------- Batch H: Centralized Background Jobs & Hán-Việt Fix ----------

BackgroundJobType = Literal[
    "glossary_translate",
    "glossary_translate_selected",
    "glossary_fix_han_viet",
    "continuity_map",
    "continuity_reduce",
    "translate_volume",
    "prompt_suggest",
]

BackgroundJobStatus = Literal["running", "completed", "failed", "stopped"]


class BackgroundJobResponse(BaseModel):
    job_id: str
    job_type: BackgroundJobType
    title: str
    series_id: int | None = None
    volume_id: int | None = None
    status: BackgroundJobStatus
    progress_current: int = 0
    progress_total: int = 0
    message: str = ""
    started_at: float
    finished_at: float | None = None
    error: str | None = None
    result: dict | None = None


class ActiveJobsResponse(BaseModel):
    running: list[BackgroundJobResponse] = Field(default_factory=list)
    recent: list[BackgroundJobResponse] = Field(default_factory=list)
    total_running: int = 0


AiLogCategory = Literal["translate", "glossary", "continuity"]


class AiLogEntryResponse(BaseModel):
    id: str
    ts: str
    epoch: float
    category: AiLogCategory
    level: Literal["info", "success", "warn", "error"] = "info"
    message: str
    job_id: str | None = None
    job_type: str | None = None
    series_id: int | None = None
    volume_id: int | None = None
    chapter_index: int | None = None
    slot: str | None = None


class AiLogsResponse(BaseModel):
    logs: list[AiLogEntryResponse] = Field(default_factory=list)
    total: int = 0


class FixHanVietRequest(BaseModel):
    model_override: str | None = None
    thinking_level: ThinkingLevel | None = None


class FixHanVietResponse(BaseModel):
    series_id: int
    total_scanned: int
    title_cased_count: int
    cjk_found_count: int
    cjk_fixed_count: int
    cjk_cleared_count: int
    used_slots: list[str] = Field(default_factory=list)


# ---------- Batch S: AI Sources, Antigravity CLI, Prompt Suggest & LAN ----------

class AiSourcesConfig(BaseModel):
    default_provider: ActiveAiProvider = "gemini_api"
    gemini_max_output_tokens: int = Field(default=65536, ge=0, le=65536)
    agy_path: str = ""
    agy_reasoning: Literal["auto", "low", "medium", "high"] = "auto"
    agy_timeout_sec: int = Field(default=600, ge=30, le=3600)
    agy_retries: int = Field(default=2, ge=0, le=5)
    web_ai_url: str = "https://gemini.google.com/app"
    web_file_threshold_chars: int = Field(default=18000, ge=2000, le=200000)
    web_file_attach_instruction: str = (
        "Hãy đọc toàn bộ hướng dẫn và nguyên tác trong tệp prompt.md đính kèm, "
        "sau đó dịch đầy đủ sang tiếng Việt theo đúng yêu cầu trình bày ở cuối tệp."
    )


class AgyStatusResponse(BaseModel):
    installed: bool
    binary_path: str = ""
    version: str = ""
    authenticated: bool = False
    models: list[str] = Field(default_factory=list)
    error: str | None = None


class PromptSuggestRequest(BaseModel):
    volume_id: int | None = None
    sample_text: str | None = None
    source_lang: SourceLang | None = None
    genre_hint: str = ""
    model_override: str | None = None
    thinking_level: ThinkingLevel | None = None
    provider_override: ActiveAiProvider | None = None


class PromptSuggestResponse(BaseModel):
    suggested_name: str
    description: str = ""
    role_prompt: str
    task_prompt: str
    style_prompt: str
    used_slot: str = ""
    sample_chapters_used: list[dict] = Field(default_factory=list)


class LanSettingsResponse(BaseModel):
    enabled: bool
    pin: str
    lan_urls: list[str] = Field(default_factory=list)
    primary_url: str = ""
    qr_svg: str = ""
    port: int = 8000


class LanSettingsUpdate(BaseModel):
    enabled: bool | None = None
    pin: str | None = None
    regenerate_pin: bool = False


class LanAuthStatusResponse(BaseModel):
    is_loopback: bool
    lan_enabled: bool
    authenticated: bool
    requires_pin: bool


class LanPinVerifyRequest(BaseModel):
    pin: str = Field(..., min_length=4, max_length=20)
