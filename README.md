# LN-Studio

**LN-Studio** là ứng dụng web chạy cục bộ để quản lý, dịch và hiệu đính Light Novel / Web Novel dài tập từ **Tiếng Nhật · Tiếng Trung · Tiếng Hàn · Tiếng Anh → Tiếng Việt** (FastAPI, SQLite WAL, React + TypeScript).

Ứng dụng giữ nhất quán **Kho thuật ngữ** và **Xưng hô hai chiều** xuyên suốt nhiều tập, hỗ trợ đa nguồn AI (**Gemini API**, **Antigravity CLI**, **Dịch qua Web**), kèm trình **Hiệu đính** đồng bộ hai khung, **Tìm trong truyện**, xuất **Word (.docx) / EPUB (.epub)** có ảnh minh họa và truy cập từ điện thoại cùng Wi-Fi.

---

## Tính năng chính

- **Quản lý truyện & Kho chương**: Tạo bộ truyện theo 4 ngôn ngữ gốc (Nhật, Trung, Hàn, Anh), đặt nhãn tập tự do (tự gợi ý khoảng chương kế tiếp), nhập `.epub` / `.txt` / `.docx` giữ ảnh bìa, ảnh minh họa và *furigana*; tự chia nhỏ chương dài; dán, đổi tên, tách, gộp, xóa lẻ chương và **nhập bản dịch có sẵn từ `.docx`** (tự tách theo Heading Word, bỏ qua chương ảnh, xem trước ghép cặp 2 cột).
- **Kho thuật ngữ xuyên suốt bộ truyện**: Tách từ offline bằng **SudachiPy** (Nhật), **jieba** (Trung), **kiwipiepy** (Hàn — hỗ trợ cụm có khoảng trắng, kỹ năng trong ngoặc, chú thích Hán tự gốc của tác giả) và **spaCy** (Anh); tùy chỉnh **Từ điển đếm từ (NLP)** (Toàn cục / Riêng truyện) kèm khôi phục phiên bản; lọc theo tập hoặc toàn truyện; nhập/xuất TSV/CSV có xem trước ánh xạ cột; hỗ trợ chọn nhiều dòng, chuẩn hóa Hán-Việt, sửa hàng loạt kèm **Hoàn tác nhanh**.
- **Nhân vật & Xưng hô theo dòng thời gian**: Quy trình *Phân tích từng chương* (hỗ trợ tiếp tục khi gián đoạn) → *Tổng hợp cả tập*; phân biệt nhân vật mới / cũ, lưu mốc hiệu lực xưng hô theo tập (`valid_from_vol`), bổ sung **xưng hô dẫn truyện** & **điều kiện chuyển**, đề xuất biến động quan hệ trên cặp đã khóa và xuất `volN_continuity_pack.xml`.
- **Dịch thuật đa chế độ & Đa nguồn AI**:
  - 3 chế độ: *Chuẩn xuất bản* (hỗ trợ `LN-VN-Translator` của `thangdam97`), *Tùy chọn linh hoạt*, *Dịch tự do*.
  - Prompt mẫu 3 phần (*Vai trò · Nhiệm vụ · Văn phong*), 11 mẫu dựng sẵn, công cụ *Gợi ý Prompt từ chương mẫu* (chạy nền, chọn chương tiêu biểu, lưu nháp riêng theo truyện), *Tự bắt nhịp sắc thái chương*, *Đoạn văn phong mẫu* và nạp thuật ngữ theo nguyên tắc ưu tiên cụm dài nhất (*Maximal-Match*).
  - Hỗ trợ **Gemini API** (xoay vòng nhiều khóa, cấu hình *Mức suy nghĩ*, 2 chế độ dừng), **Antigravity CLI (`agy`)**, và **Dịch qua Web** (tự bảo vệ ảnh, hỗ trợ tải `prompt.md`, tạm **Chia đôi Web A/B**, *Nhắc chống lệch* và tách sạch tiêu đề/thân bài).
  - Quản lý **Kho từ nhạy cảm** đa ngôn ngữ, *Tự che từ nhạy cảm* và *Chế độ 18+*.
- **Hiệu đính & Tìm trong truyện**:
  - Bố cục *Song song* (tách riêng cuộn độc lập và *Đồng bộ cuộn* thẳng hàng từng đoạn), *Bản gốc* (Markdown / Bản đọc EPUB) và *Bản dịch* (**CodeMirror 6** với đa con trỏ, tìm/thay thế nâng cao, *Đổi kiểu chữ*, *Đổi dấu ngoặc*, bảo vệ dấu `*` kỹ thuật).
  - **Tìm trong truyện** theo phạm vi *Bản dịch / Bản gốc / Cả hai* với xem trước thay thế trực tiếp, cập nhật tức thì khi lưu chương và **Hoàn tác thay thế toàn tập** (lưu 10 lượt gần nhất).
  - Xuất **Docx** (phông Times New Roman) và **Epub** kèm mục lục và ảnh minh họa.
- **Truy cập LAN & Di động**: Giao diện thích ứng chuẩn Material Design 3 (thanh điều hướng đáy trên điện thoại, *Navigation Rail* trên màn hình xoay ngang / gập / tablet, chế độ *Đan xen* từng đoạn trên Android). Hỗ trợ mở trên điện thoại cùng Wi-Fi bằng mã **PIN**, **QR** và đồng bộ thời gian thực qua **SSE**.

---

## Yêu cầu môi trường

- **Python** `3.12+`
- **Node.js** `20+` (kèm `npm`)
- *(Tùy chọn)* **Antigravity CLI (`agy`)** nếu dùng nguồn AI từ gói đăng nhập CLI trên máy
- *(Tùy chọn)* Mô hình `en_core_web_sm` của `spaCy` để tối ưu trích xuất thuật ngữ tiếng Anh (app vẫn có bộ lọc dự phòng nếu chưa tải)

---

## Cài đặt & Chạy nhanh

### 1. Cài đặt Backend

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r backend\requirements.txt

# Tùy chọn: tải mô hình spaCy nhẹ cho tiếng Anh
python -m spacy download en_core_web_sm
```

### 2. Cài đặt & Build Frontend

```powershell
cd frontend
npm install
npm run build
cd ..
```

### 3. Khởi chạy

- **Chế độ gọn (1 cổng duy nhất, phục vụ sẵn bản build Frontend):**
  ```powershell
  .\.venv\Scripts\uvicorn.exe app.main:app --app-dir backend --host 0.0.0.0 --port 8000
  ```
  Mở `http://127.0.0.1:8000` trên máy tính. *(Truy cập từ thiết bị khác trong mạng LAN bị chặn mặc định cho tới khi bạn bật **Cài đặt → Điện thoại (LAN)** và nhập đúng mã PIN.)*

- **Chế độ phát triển (Hot Reload):**
  ```powershell
  # Terminal 1 — Backend
  .\.venv\Scripts\uvicorn.exe app.main:app --app-dir backend --host 127.0.0.1 --port 8000 --reload

  # Terminal 2 — Frontend
  cd frontend
  npm run dev -- --host 127.0.0.1 --port 5173
  ```

### 4. Kiểm thử

```powershell
.\.venv\Scripts\pytest.exe backend/tests -q
```

---

## Nạp bộ quy tắc `LN-VN-Translator` (`thangdam97`)

Chế độ *Chuẩn xuất bản* (cho Light Novel Nhật) sử dụng bộ quy tắc từ **LN-VN-Translator** của `thangdam97`:

1. Đặt `master_prompt_vn.xml` vào `data/prompts/ln_vn/master_prompt_vn.xml`.
2. Đặt các tài liệu tham chiếu (`.xml`, `.md`, `.txt`) vào `data/prompts/ln_vn/references/`.
3. Vào **Cài đặt → Tài liệu tham chiếu**, đồng bộ từ thư mục và bật/tắt từng tệp cho bước phân tích hoặc bước dịch.

Với truyện **Tiếng Trung**, **Tiếng Hàn** hoặc **Tiếng Anh**, nên chọn chế độ *Tùy chọn linh hoạt* kèm các Prompt mẫu tương ứng.

---

## Cấu trúc thư mục

```text
ln-studio/
├── backend/
│   ├── app/
│   │   ├── api/            # REST & SSE endpoints
│   │   ├── core/           # SQLite WAL, GeminiPool, Antigravity CLI, AI Router, LAN Auth, QR SVG, Event Bus
│   │   ├── models/         # Pydantic schemas
│   │   ├── services/       # EPUB/DOCX/TXT, NLP (JA/ZH/KO/EN), Glossary, Continuity, Translator, Export
│   │   └── main.py         # Entrypoint FastAPI + static SPA & media
│   ├── tests/              # Kiểm thử tự động pytest
│   └── requirements.txt
├── frontend/
│   ├── src/
│   │   ├── components/     # Sidebar, NavigationRail, MobileBottomNav, TopHeader, CodeMirror 6 Editor, Drawer...
│   │   ├── data/           # Dữ liệu Hướng dẫn
│   │   ├── lib/            # API client, viewCache, alignment, appearance, viewport layout
│   │   ├── pages/          # Quản lý truyện, Kho chương, Thuật ngữ, Nhân vật, Dịch thuật, Hiệu đính, Cài đặt, Hướng dẫn
│   │   └── types/
│   └── package.json
├── data/                   # Dữ liệu cục bộ (gitignored): app.db, media/, prompts/ln_vn/
└── docs/                   # schema.sql, guide_style_standard.md và tài liệu tham chiếu
```

---

## Ghi công

- Dự án phục vụ mục đích biên dịch, học tập và lưu trữ cá nhân.
- Ghi công bộ quy tắc dịch Light Novel *LN-VN-Translator* (`master_prompt_vn.xml`) của tác giả **`thangdam97`**.