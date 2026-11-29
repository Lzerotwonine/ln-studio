# LN-Studio

**LN-Studio** là nền tảng biên dịch và hiệu đính Light Novel / Web Novel đa ngôn ngữ (**Tiếng Nhật · Tiếng Trung · Tiếng Hàn → Tiếng Việt**) chạy hoàn toàn cục bộ trên máy cá nhân với FastAPI, SQLite (WAL) và React + TypeScript.

Ứng dụng được thiết kế cho quy trình dịch truyện dài nhiều tập: tự động giữ đồng nhất **Kho thuật ngữ**, khóa chặt **Xưng hô hai chiều** giữa các nhân vật xuyên suốt nhiều tập, hỗ trợ cả **Dịch tự động qua Gemini API** lẫn **Dịch qua Web** (Gemini Web / Google AI Studio), và cung cấp không gian **Hiệu đính kiểu VS Code** kèm xuất **Word (.docx)** và **EPUB (.epub)** hoàn chỉnh có ảnh minh họa.

---

## Tính năng nổi bật

- **Quản lý truyện & Tập trực quan**: Phân màu nhận diện theo ngôn ngữ gốc (Nhật / Trung / Hàn), theo dõi tiến độ dịch tổng thể và từng tập, nhập sách `.epub`, `.txt`, `.docx` giữ nguyên ảnh bìa, ảnh minh họa, phiên âm *furigana* và tự chia nhỏ chương dài theo ranh giới đoạn văn.
- **Kho chương độc lập**: Dán thêm chương mới, đổi tên trực tiếp, xem trước bản gốc, tách chương tại vị trí con trỏ, gộp hai chương kề nhau và xóa lẻ tự đánh lại số thứ tự.
- **Kho thuật ngữ xuyên suốt Series**: Tách từ tự động bằng SudachiPy (Nhật), jieba (Trung), kiwipiepy (Hàn); lọc riêng theo **Chỉ tập này** hoặc **Toàn bộ truyện**; chọn đa dòng kiểu bảng tính (`Shift+Click`, `Ctrl+Click`); nhập/xuất TSV/CSV có xem trước ánh xạ cột (giữ đủ cột Hán-Việt và Nghĩa tiếng Anh).
- **Nhân vật & Xưng hô hai chiều**: Quy trình 2 bước *Phân tích từng chương* → *Tổng hợp cả tập*, tự động kế thừa 100% các cặp xưng hô đã khóa sang các tập tiếp theo, cảnh báo cặp thiếu chiều ngược và xuất tệp `volN_continuity_pack.xml`.
- **Dịch thuật đa chế độ (API & Web)**:
  - 3 chế độ: **Chuẩn xuất bản**, **Tùy chọn linh hoạt**, và **Dịch tự do**.
  - **Chỉnh Prompt mẫu 3 phần** (*Vai trò · Nhiệm vụ · Văn phong*) với 6 Prompt mẫu dựng sẵn theo triết lý dịch và thể loại.
  - **Dịch qua API**: Xoay vòng nhiều khóa API, theo dõi nhật ký trực tiếp (SSE), hỗ trợ 2 mức dừng an toàn (**Dừng sau chương này** và **Dừng ngay**).
  - **Dịch qua Web**: Tự ghép gói 3 khối kèm `<CHAPTER_TITLE>` và khung đánh dấu `===TITLE=== / ===CONTENT=== / ===END===`, bảo vệ vị trí ảnh minh họa `[[IMAGE_NNN]]`, tự cắt bỏ lời chào thừa của AI và khôi phục ảnh khi dán kết quả về.
  - **Kho từ nhạy cảm & Chế độ 18+**: Quản lý từ nhạy cảm đa ngôn ngữ có chọn/sửa/xóa hàng loạt, tự che trước khi gửi AI mà vẫn giữ nguyên bản gốc.
- **Hiệu đính kiểu VS Code & Đối chiếu đoạn (Diff Checker)**:
  - Cột **Bản gốc** có chế độ *Bản đọc* hiển thị giống sách điện tử (giữ phiên âm trên đầu chữ, ảnh minh họa và tô sáng thuật ngữ khi rê chuột).
  - Cột **Bản dịch tiếng Việt** dùng trình soạn thảo **CodeMirror 6**: tự tô sáng cụm trùng khi bôi đen, sửa đa con trỏ với `Ctrl + D`, thanh Tìm & Thay thế chuẩn VS Code (`Aa`, `ab`, `.*`, `AB` Preserve Case), chuyển nhanh *Soạn thảo ↔ Xem trước Markdown* và tự lưu sau 1,5 giây.
  - **Đối chiếu đoạn (Diff Checker)**: Căn chỉnh từng đoạn Bản gốc – Bản dịch, chèn ô gạch chéo kiểu VS Code Diff tại điểm thiếu/gộp đoạn, cảnh báo lệch độ dài/thoại và cho sửa/tách/gộp trực tiếp.
- **Hồ sơ Phân bổ Model theo 6 tác vụ**: Quản lý riêng biệt các hồ sơ (*Tiết kiệm hạn mức*, *Chất lượng tối đa*, *Cấu hình của tôi* và hồ sơ tự tạo), chuyển đổi linh hoạt không làm mất cấu hình cá nhân.

---

## Yêu cầu môi trường

- **Python**: `3.12` trở lên
- **Node.js**: `20` trở lên (kèm `npm`)
- **Trình duyệt hiện đại**: Chrome, Edge, Firefox hoặc Safari (hỗ trợ cả Desktop và Mobile)

---

## Cài đặt & Chạy nhanh

### 1. Cài đặt Backend (Python)

```powershell
# Tạo và kích hoạt môi trường ảo tại thư mục gốc dự án
python -m venv .venv
.\.venv\Scripts\Activate.ps1

# Cài đặt toàn bộ thư viện Backend
pip install -r backend\requirements.txt
```

### 2. Cài đặt & Build Frontend (React / Vite)

```powershell
cd frontend
npm install
npm run build
cd ..
```

### 3. Khởi chạy ứng dụng

- **Chạy chế độ gọn (1 cổng duy nhất, phục vụ sẵn bản build Frontend):**
  ```powershell
  .\.venv\Scripts\uvicorn.exe app.main:app --app-dir backend --host 127.0.0.1 --port 8000
  ```
  Sau đó mở trình duyệt tại: `http://127.0.0.1:8000`

- **Chạy chế độ phát triển (Hot Reload cho Frontend):**
  - Terminal 1 (Backend):
    ```powershell
    .\.venv\Scripts\uvicorn.exe app.main:app --app-dir backend --host 127.0.0.1 --port 8000 --reload
    ```
  - Terminal 2 (Frontend):
    ```powershell
    cd frontend
    npm run dev -- --host 127.0.0.1 --port 5173
    ```
  Mở trình duyệt tại: `http://127.0.0.1:5173`

### 4. Chạy kiểm thử tự động

```powershell
.\.venv\Scripts\pytest.exe backend/tests -q
```

---

## Hướng dẫn nạp bộ quy tắc `LN-VN-Translator` của `thangdam97`

Chế độ **Chuẩn xuất bản** sử dụng bộ quy tắc dịch Light Novel từ **Hệ thống LN-VN-Translator của `thangdam97` (`master_prompt_vn.xml`)** cùng các tài liệu tham chiếu đính kèm:

1. Đặt tệp `master_prompt_vn.xml` vào thư mục:
   ```text
   data/prompts/ln_vn/master_prompt_vn.xml
   ```
2. Đặt các tệp tài liệu tham chiếu (`.xml`, `.txt`, `.md`) vào thư mục:
   ```text
   data/prompts/ln_vn/references/
   ```
3. Mở **Cài đặt → Tài liệu tham chiếu** trong giao diện web để đồng bộ từ ổ đĩa hoặc tải tệp lên trực tiếp, sau đó bật/tắt từng tệp cho bước phân tích hoặc bước dịch theo nhu cầu token.

> **Lưu ý:** Với truyện **Tiếng Trung** hoặc **Tiếng Hàn**, khuyến nghị sử dụng chế độ **Tùy chọn linh hoạt** kèm các **Prompt mẫu** phù hợp thay vì chế độ *Chuẩn xuất bản* (vốn tối ưu riêng cho Light Novel Nhật).

---

## Cấu trúc thư mục dự án

```text
ln-studio/
├── backend/
│   ├── app/
│   │   ├── api/            # Các REST endpoint (series, chapters, glossary, continuity, translate, proofread, masks, presets, settings, references)
│   │   ├── core/           # Kết nối SQLite WAL, migration tự động, GeminiPool xoay vòng khóa & hạn mức
│   │   ├── models/         # Pydantic schemas
│   │   ├── services/       # Xử lý EPUB/DOCX/TXT, NLP thuật ngữ, Continuity Map-Reduce, Engine dịch & xuất Word/EPUB
│   │   └── main.py         # Khởi tạo FastAPI + phục vụ static SPA & media
│   ├── tests/              # Bộ kiểm thử tự động pytest
│   └── requirements.txt    # Danh sách thư viện Python 3.12+
├── frontend/
│   ├── src/
│   │   ├── components/     # Sidebar, TopHeader, CodeMirror 6 Editor, Diff Checker, SensitiveMasksManager, HelpDrawer...
│   │   ├── data/           # Dữ liệu hệ thống Hướng dẫn
│   │   ├── lib/            # Client API & cài đặt giao diện hiển thị
│   │   ├── pages/          # Dashboard, Chapters, Glossary, Continuity, Translate, Proofread, Settings, Guide
│   │   └── types/          # Kiểu TypeScript & hàm chuẩn hóa hiển thị
│   └── package.json
├── data/                   # Dữ liệu cục bộ: app.db (SQLite), media ảnh trích xuất từ EPUB, prompts/ln_vn
└── docs/                   # Lược đồ SQL (schema.sql) và tài liệu tham khảo
```

---

## Giấy phép & Ghi công

- Dự án phục vụ mục đích biên dịch, học tập và lưu trữ cá nhân.
- Ghi công bộ quy tắc dịch Light Novel chuẩn xuất bản (`master_prompt_vn.xml`) thuộc **Hệ thống LN-VN-Translator** của tác giả **`thangdam97`**.
