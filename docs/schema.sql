PRAGMA foreign_keys = ON;

-- 1. Bộ truyện (Series)
CREATE TABLE IF NOT EXISTS series (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    source_lang TEXT NOT NULL DEFAULT 'ja' CHECK (source_lang IN ('ja', 'zh', 'ko', 'en')),
    translation_mode TEXT NOT NULL DEFAULT 'ln_vn' CHECK (translation_mode IN ('ln_vn', 'freeform', 'hybrid')),
    system_prompt TEXT DEFAULT '',          -- Prompt tổng hợp dùng trực tiếp khi dịch
    role_prompt TEXT DEFAULT '',            -- Vai trò (tự ghép vào system_prompt)
    task_prompt TEXT DEFAULT '',            -- Nhiệm vụ (tự ghép vào system_prompt)
    style_prompt TEXT DEFAULT '',           -- Văn phong (tự ghép vào system_prompt)
    master_prompt_file TEXT DEFAULT 'master_prompt_vn.xml',
    hybrid_config_json TEXT DEFAULT '{"use_glossary":true,"use_characters":true,"use_relationships":true,"use_subarc":false,"rolling_context_lines":5,"en_han_viet_mode":false}',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 2. Tập truyện (Volumes)
CREATE TABLE IF NOT EXISTS volumes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
    volume_number INTEGER NOT NULL,
    title TEXT NOT NULL,
    volume_summary TEXT DEFAULT '',
    rtas_baseline REAL DEFAULT 3.0,
    rtas_current_avg REAL DEFAULT 3.0,
    rtas_drift TEXT DEFAULT '',
    status TEXT DEFAULT 'imported',         -- imported | glossary_done | continuity_done | translating | completed
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(series_id, volume_number)
);

-- 3. Chương / Phần chia (Chapters/Chunks)
CREATE TABLE IF NOT EXISTS chapters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    volume_id INTEGER NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
    chapter_index INTEGER NOT NULL,
    title TEXT DEFAULT '',
    translated_title TEXT NOT NULL DEFAULT '',
    is_continuation INTEGER NOT NULL DEFAULT 0, -- 1 = phần nối tiếp (Phần 2..N), không tạo Heading 1 / ngắt trang khi xuất
    include_in_toc INTEGER NOT NULL DEFAULT 1,  -- 0 = mục bìa/ảnh/mục lục hoặc tiêu đề rỗng, không đưa vào Mục lục
    raw_text TEXT NOT NULL,
    source_html TEXT DEFAULT '',            -- Bản HTML đã làm sạch từ EPUB cho chế độ Bản đọc
    masked_raw_text TEXT,                   -- Bản đã che từ nhạy cảm (nếu từng bị chặn)
    translated_text TEXT DEFAULT '',
    summary_json TEXT,                      -- Kết quả MAP PHASE dạng JSON (có dialogue_interactions)
    status TEXT DEFAULT 'pending',          -- pending | summarized | translating | completed | failed | blocked
    used_slot TEXT,                         -- VD: API_KEY_1|gemini-2.5-flash
    char_ratio REAL DEFAULT 0.0,
    error_message TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(volume_id, chapter_index)
);

-- 4. Master Glossary xuyên suốt toàn bộ Series (thay thế Excel)
CREATE TABLE IF NOT EXISTS glossary_terms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
    source_term TEXT NOT NULL,
    normalized_key TEXT NOT NULL,           -- NFKC + strip
    vi_term TEXT DEFAULT '',
    reading TEXT DEFAULT '',                -- Romaji (JA) / Pinyin (ZH) / Romanization (KO)
    han_viet TEXT DEFAULT '',
    english_meaning TEXT DEFAULT '',
    source_note TEXT NOT NULL DEFAULT '',   -- Chú thích Hán tự / chú giải gốc của tác giả (VD: 垓埏, 武人)
    term_type TEXT DEFAULT 'Concept',       -- Character|Place|Skill|Item|Title|Organization|Race|Creature|Rank|Event|Concept|Language|Currency
    status TEXT DEFAULT 'new' CHECK (status IN ('new', 'translated', 'approved', 'ignored')),
    first_seen_vol INTEGER DEFAULT 1,
    total_freq INTEGER DEFAULT 1,
    UNIQUE(series_id, normalized_key)
);

-- Tần suất thuật ngữ riêng từng tập (để lọc đúng từ của tập đó)
CREATE TABLE IF NOT EXISTS volume_glossary_freq (
    volume_id INTEGER NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
    term_id INTEGER NOT NULL REFERENCES glossary_terms(id) ON DELETE CASCADE,
    freq INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (volume_id, term_id)
);

-- 5. Danh sách nhân vật (ROSTER) xuyên suốt Series
CREATE TABLE IF NOT EXISTS characters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
    canonical_name TEXT NOT NULL,           -- Tên gốc (JP/ZH/KO)
    display_name TEXT NOT NULL,             -- Romaji / Tên tiếng Việt
    ai_display_name TEXT DEFAULT '',        -- Tên hiển thị AI đề xuất để khôi phục
    ai_canonical_name TEXT DEFAULT '',      -- Tên gốc AI đề xuất để khôi phục
    aliases_json TEXT DEFAULT '[]',         -- JSON array các biệt danh ["ルディ", "泥沼のルーデウス"]
    archetype TEXT DEFAULT 'NORMAL',
    default_pair TEXT DEFAULT 'Tôi-Cậu',
    rtas_baseline REAL DEFAULT 3.5,
    first_seen_vol INTEGER NOT NULL DEFAULT 1,
    UNIQUE(series_id, canonical_name)
);

-- Trạng thái nhân vật theo từng tập (ACTUAL/MENTIONED + SUB_ARC_STATE)
CREATE TABLE IF NOT EXISTS volume_character_states (
    volume_id INTEGER NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
    character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    appearance TEXT NOT NULL DEFAULT 'ACTUAL' CHECK (appearance IN ('ACTUAL', 'MENTIONED')),
    subarc TEXT DEFAULT '',
    current_state TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    PRIMARY KEY (volume_id, character_id)
);

-- 6. Quan hệ & Xưng hô có hướng (A -> B) — Hỗ trợ tiến hóa theo mốc tập (valid_from_vol)
CREATE TABLE IF NOT EXISTS relationships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
    source_char_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    target_char_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    valid_from_vol INTEGER NOT NULL DEFAULT 1,
    pair_pronoun TEXT NOT NULL DEFAULT '',  -- VD: "Anh-Em", "Ta-Nhóc"
    narrative_pronoun TEXT NOT NULL DEFAULT '', -- Xưng hô nội tâm / văn kể (VD: "Hắn", "Gã", "Cậu ta")
    condition_note TEXT NOT NULL DEFAULT '',    -- Điều kiện đổi sắc thái / mặt nạ / tác động kỹ năng
    rtas_score REAL DEFAULT 3.5,
    notes TEXT DEFAULT '',
    evidence_quote TEXT DEFAULT '',         -- Trích thoại gốc AI bắt được từ MAP PHASE
    needs_review INTEGER DEFAULT 1,         -- 1 = hiện trong Review Queue, 0 = đã duyệt
    is_locked INTEGER DEFAULT 0,            -- 1 = AI không được tự ý sửa lại ở các tập sau
    last_updated_vol INTEGER DEFAULT 1,
    proposed_pair TEXT DEFAULT '',
    proposed_rtas REAL,
    proposed_reason TEXT DEFAULT '',
    proposed_vol INTEGER,
    UNIQUE(series_id, source_char_id, target_char_id, valid_from_vol)
);

-- 7. Từ điển che từ nhạy cảm (thay thế text_cleaner.py hardcode)
CREATE TABLE IF NOT EXISTS sensitive_masks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id INTEGER REFERENCES series(id) ON DELETE CASCADE, -- NULL = áp dụng toàn cục
    source_lang TEXT NOT NULL DEFAULT 'all', -- all | ja | zh | ko | en
    raw_phrase TEXT NOT NULL,
    safe_replacement TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 8. Quản lý API Keys & Quota Slot
CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    api_key TEXT NOT NULL,
    is_active INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS quota_slots (
    slot_id TEXT PRIMARY KEY,               -- Format: "KEY_NAME|model-id"
    key_name TEXT NOT NULL,
    model_id TEXT NOT NULL,
    requests_today INTEGER DEFAULT 0,
    quota_date TEXT NOT NULL,
    last_request_ts REAL DEFAULT 0,
    cooldown_until REAL DEFAULT 0,
    is_daily_exhausted INTEGER DEFAULT 0,
    last_error TEXT
);

-- 9. Prompt Presets (cho chế độ Dịch Tự Do/Freeform & đa ngôn ngữ)
CREATE TABLE IF NOT EXISTS prompt_presets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    source_lang TEXT NOT NULL,              -- ja | zh | ko | en | any
    mode TEXT NOT NULL,                     -- ln_vn | freeform | hybrid
    description TEXT DEFAULT '',
    content TEXT NOT NULL,
    role_prompt TEXT DEFAULT '',
    task_prompt TEXT DEFAULT '',
    style_prompt TEXT DEFAULT ''
);

-- 10. LN-VN Reference Packs (tài liệu tham chiếu nạp tự động theo pha)
CREATE TABLE IF NOT EXISTS reference_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pack_name TEXT NOT NULL DEFAULT 'LN-VN Core',
    filename TEXT NOT NULL,
    content TEXT NOT NULL,
    use_in_summary INTEGER NOT NULL DEFAULT 0,
    use_in_translate INTEGER NOT NULL DEFAULT 1,
    is_active INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(pack_name, filename)
);

-- 11. Lịch sử Thay thế toàn tập (Hoàn tác an toàn tối đa 10 lần gần nhất mỗi tập — Đợt V)
CREATE TABLE IF NOT EXISTS replace_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    volume_id INTEGER NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
    scope TEXT NOT NULL DEFAULT 'translated',
    find_text TEXT NOT NULL,
    replace_text TEXT NOT NULL,
    chapters_affected INTEGER NOT NULL DEFAULT 0,
    total_matches INTEGER NOT NULL DEFAULT 0,
    snapshot_json TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 12. Lịch sử phiên bản Từ điển NLP mở rộng có kiểm soát (Toàn cục / Riêng truyện — Đợt V)
CREATE TABLE IF NOT EXISTS nlp_dict_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_key TEXT NOT NULL,                -- 'global' hoặc 'series:<id>'
    lang TEXT NOT NULL,                     -- 'ko' | 'ja' | 'zh' | 'en'
    custom_heads_json TEXT NOT NULL DEFAULT '[]',
    custom_stopwords_json TEXT NOT NULL DEFAULT '[]',
    note TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- 13. Kho ảnh theo Tập (Đợt W)
CREATE TABLE IF NOT EXISTS volume_images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    volume_id INTEGER NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
    chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
    side TEXT NOT NULL DEFAULT 'raw' CHECK (side IN ('raw', 'translated')),
    filename TEXT NOT NULL,
    original_name TEXT NOT NULL DEFAULT '',
    display_order INTEGER NOT NULL DEFAULT 0,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    orientation TEXT NOT NULL DEFAULT 'portrait' CHECK (orientation IN ('portrait', 'landscape', 'square')),
    mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
    file_size INTEGER NOT NULL DEFAULT 0,
    caption TEXT NOT NULL DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(volume_id, filename)
);

-- 14. Composite Indexes tối ưu truy vấn lọc/sắp xếp nặng (Đợt P, Đợt V & Đợt W)
-- Lưu ý: idx_relationships_series_valid_vol được tạo trong init_db() sau bước migration valid_from_vol để tương thích DB cũ.
CREATE INDEX IF NOT EXISTS idx_glossary_terms_series_status
    ON glossary_terms(series_id, status);
CREATE INDEX IF NOT EXISTS idx_volume_glossary_freq_vol_term
    ON volume_glossary_freq(volume_id, term_id);
CREATE INDEX IF NOT EXISTS idx_chapters_volume_index
    ON chapters(volume_id, chapter_index);
CREATE INDEX IF NOT EXISTS idx_replace_history_vol_id
    ON replace_history(volume_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_nlp_dict_versions_scope
    ON nlp_dict_versions(scope_key, lang, id DESC);
CREATE INDEX IF NOT EXISTS idx_volume_images_vol_order
    ON volume_images(volume_id, display_order ASC, id ASC);